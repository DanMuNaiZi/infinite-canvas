import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { constants, mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { extname } from "node:path";
import { open, readdir, readFile, realpath } from "node:fs/promises";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { channelsSchema, type ModelChannel } from "@infinite-canvas/shared/channels";
import { StorageError, type StorageChange } from "@infinite-canvas/shared/storage-data";
import { FsStorage, publicStorageCollections } from "../storage/fs-storage.js";
import { writeDiskJson } from "../storage/records.js";
import { hostedAssetBytes, mountStorage } from "./storage.js";
import { mountWorkspaceConfig } from "./workspace-config.js";
import { createStaticWeb } from "./web.js";
import { requestSignal } from "./request-signal.js";
import { createHostedBoards, type BoardImageArchiveOptions } from "./hosted-boards.js";

type HostedOptions = {
    dataDir: string;
    newApiOrigin: string;
    canvasOrigin: string;
    dashboardOrigin: string;
    additionalDashboardOrigins?: string[];
    webRoot: string;
    imageRelayOrigin?: string;
    galleryOrigin?: string;
    galleryRoot?: string;
    galleryPathPrefix?: string;
    galleryReferenceTtlDays?: number;
    ingressSecret?: string;
    internalSecret?: string;
    dashboardEntry?: string;
};

type GalleryConfig = {
    origin: string;
    root: string;
    pathPrefix: string;
    dataRoot: string;
    referenceTtlMs: number;
};

type ImageArchiveOptions = Partial<BoardImageArchiveOptions> & {
    gallery?: GalleryConfig;
    galleryPrefix?: string;
};

const storageRoute = /^\/api\/(?:archive|storage|storage-inspection|assets|workspace-config|channels)(?:\/|$)/;
const galleryRoute = /^\/api\/gallery\/images\/.+/;
const modelRoute = /^\/v1(?:beta)?\/.+/;
const hostedChannelsSchema = channelsSchema.length(1).refine((channels) => channels[0]?.groups.length === 1);
const channelWriteSchema = z.object({ channels: hostedChannelsSchema, clientId: z.string() });
const grantResponseSchema = z.object({
    success: z.literal(true),
    data: z.object({ user_id: z.number().int().safe().positive(), origin: z.string(), expires_at: z.number().int().safe() }),
});
const grantRevocationsSchema = z.record(z.string().regex(/^(?:grant|session):[a-f0-9]{64}$/), z.number().int().safe().positive());

function httpOrigin(value: string) {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
        url.href !== url.origin + "/" || !/^[a-z0-9.\[\]:_-]+$/i.test(url.host)) {
        throw new Error("Canvas origin settings must be HTTP or HTTPS origins.");
    }
    return url.origin;
}

function canonicalChannels(origin: string, channels?: ModelChannel[]): ModelChannel[] {
    const channel = channels?.[0];
    const group = channel?.groups[0];
    return [{
        id: "newapi", name: channel?.name ?? "New API", baseUrl: origin,
        groups: [{ id: "newapi", name: group?.name ?? "New API", apiKey: "newapi-workspace", models: group?.models ?? [] }],
    }];
}

function accountApp(storage: FsStorage, canvasOrigin: string) {
    const app = express();
    app.enable("case sensitive routing");
    mountStorage(app, storage, { hosted: true });
    app.use(["/api/workspace-config", "/api/channels"], express.json({ limit: "30mb" }));
    mountWorkspaceConfig(app, storage);
    app.get("/api/channels", async (_req, res) => {
        const saved = await storage.read("privateChannels", "channels");
        const channels = hostedChannelsSchema.safeParse(saved?.value);
        res.json({ channels: canonicalChannels(canvasOrigin, channels.data) });
    });
    app.put("/api/channels", async (req, res) => {
        const input = channelWriteSchema.safeParse(req.body);
        if (!input.success) throw new StorageError("STORAGE_INVALID");
        const channels = canonicalChannels(canvasOrigin, input.data.channels);
        await storage.save("privateChannels", "channels", channels, input.data.clientId);
        res.json({ channels });
    });
    return app;
}

// Archive inline raster results and remember HTTPS image links.
// An already-paid response remains deliverable if archiving is unavailable.
async function saveImageResponse(response: globalThis.Response, res: Response, storage: FsStorage, target?: [string, string, string], archive?: ImageArchiveOptions) {
    const reader = response.body!.getReader();
    const parts: Buffer[] = [];
    let size = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(Buffer.from(value));
        size += value.byteLength;
        if (size > hostedAssetBytes) {
            if (res.destroyed) { await reader.cancel(); return; }
            const remaining = async function* () {
                yield* parts;
                while (true) { const item = await reader.read(); if (item.done) return; yield item.value; }
            };
            try { await pipeline(Readable.from(remaining()), res); }
            finally { await reader.cancel().catch(() => undefined); }
            return;
        }
    }
    const original = Buffer.concat(parts, size);
    try {
        const body = await archiveImageResult(JSON.parse(original.toString("utf8")), storage, target, archive);
        if (!res.destroyed) res.json(body);
    } catch {
        console.warn("[canvas] Could not archive a generated image; returning the original model response.");
        if (!res.destroyed) res.end(original);
    }
}

function validGalleryPath(value: string) {
    if (!value || value.startsWith("/") || value.includes("\\") || value.split("/").some((part) => !part || part === "." || part === ".." || /[\x00-\x1f\x7f]/.test(part))) return undefined;
    return value;
}

function galleryPathFromUrl(value: string, gallery?: GalleryConfig) {
    if (!gallery) return undefined;
    let url: URL;
    try { url = new URL(value); } catch { return undefined; }
    if (url.origin !== gallery.origin || url.search || url.hash || !url.pathname.startsWith(gallery.pathPrefix)) return undefined;
    try { return validGalleryPath(decodeURIComponent(url.pathname.slice(gallery.pathPrefix.length))); }
    catch { return undefined; }
}

function galleryProxyUrl(galleryPath: string, prefix: string) {
    return prefix + galleryPath.split("/").map(encodeURIComponent).join("/");
}

function galleryMime(filePath: string) {
    switch (extname(filePath).toLowerCase()) {
        case ".png": return "image/png";
        case ".jpg":
        case ".jpeg": return "image/jpeg";
        case ".webp": return "image/webp";
        case ".gif": return "image/gif";
        case ".avif": return "image/avif";
        default: return "application/octet-stream";
    }
}

async function sendGalleryAsset(res: Response, gallery: GalleryConfig, rawPath: string) {
    let relative: string | undefined;
    try { relative = validGalleryPath(decodeURIComponent(rawPath)); } catch { return void res.sendStatus(400); }
    if (!relative) return void res.sendStatus(400);
    const filePath = path.resolve(gallery.root, relative);
    if (filePath !== gallery.root && !filePath.startsWith(gallery.root + path.sep)) return void res.sendStatus(404);
    let handle: import("node:fs/promises").FileHandle;
    let resolvedPath: string;
    try { resolvedPath = await realpath(filePath); }
    catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return void res.sendStatus(code === "ENOENT" ? 404 : 403);
    }
    if (resolvedPath !== gallery.root && !resolvedPath.startsWith(gallery.root + path.sep)) return void res.sendStatus(404);
    try { handle = await open(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return void res.sendStatus(code === "ENOENT" ? 404 : 403);
    }
    try {
        res.set({ "Content-Type": galleryMime(filePath), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
        await pipeline(handle.createReadStream({ autoClose: false }), res);
    } finally { await handle.close().catch(() => undefined); }
}

function galleryPathFromStoredUrl(value: string, gallery: GalleryConfig) {
    const internal = /^(?:\/api\/gallery\/images|\/api\/canvas\/boards\/[\w-]{1,128}\/gallery\/images)\/(.+)$/.exec(value);
    if (internal) {
        try { return validGalleryPath(decodeURIComponent(internal[1])); }
        catch { return undefined; }
    }
    return galleryPathFromUrl(value, gallery);
}

function collectGalleryPaths(value: unknown, gallery: GalleryConfig, paths: Set<string>, key?: string) {
    if (typeof value === "string") {
        if (key === "galleryPath" || key === "path") {
            const normalized = validGalleryPath(value);
            if (normalized) paths.add(normalized);
        } else if (key === "sourceUrl" || key === "content" || key === "dataUrl" || key === "coverUrl" || key === "url") {
            const normalized = galleryPathFromStoredUrl(value, gallery);
            if (normalized) paths.add(normalized);
        }
        return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
        for (const item of value) collectGalleryPaths(item, gallery, paths);
        return;
    }
    for (const [childKey, child] of Object.entries(value)) collectGalleryPaths(child, gallery, paths, childKey);
}

async function accountReferencesGalleryPath(storage: FsStorage, gallery: GalleryConfig, galleryPath: string) {
    const paths = new Set<string>();
    const library = await storage.read("library", "state");
    collectGalleryPaths(library?.value, gallery, paths);
    for (const record of await storage.list("projects")) collectGalleryPaths(record.value, gallery, paths);
    return paths.has(galleryPath);
}

async function collectProjectGalleryReferences(projectsDir: string, gallery: GalleryConfig, cutoff: number, references: Set<string>) {
    const entries = await readdir(projectsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
    await Promise.all(entries.filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(".json")).map(async (entry) => {
        let record: { updatedAt?: string; value?: unknown };
        try { record = JSON.parse(await readFile(path.join(projectsDir, entry.name), "utf8")) as { updatedAt?: string; value?: unknown }; }
        catch { return; }
        const updatedAt = Date.parse(typeof record.value === "object" && record.value && "updatedAt" in record.value
            ? String((record.value as { updatedAt?: unknown }).updatedAt ?? "")
            : String(record.updatedAt ?? ""));
        if (!Number.isFinite(updatedAt) || updatedAt < cutoff || !record.value) return;
        collectGalleryPaths(record.value, gallery, references);
    }));
}

async function collectLibraryGalleryReferences(libraryFile: string, gallery: GalleryConfig, cutoff: number, references: Set<string>) {
    let record: { updatedAt?: string; value?: unknown };
    try { record = JSON.parse(await readFile(libraryFile, "utf8")) as { updatedAt?: string; value?: unknown }; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        return;
    }
    const updatedAt = Date.parse(String(record.updatedAt ?? ""));
    if (Number.isFinite(updatedAt) && updatedAt >= cutoff && record.value) collectGalleryPaths(record.value, gallery, references);
}

async function galleryReferences(gallery: GalleryConfig) {
    const references = new Set<string>();
    const cutoff = Date.now() - gallery.referenceTtlMs;
    for (const collection of ["users", "boards"]) {
        const root = path.join(gallery.dataRoot, collection);
        const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
        });
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            await collectProjectGalleryReferences(path.join(root, entry.name, "projects"), gallery, cutoff, references);
            await collectLibraryGalleryReferences(path.join(root, entry.name, "library", "state.json"), gallery, cutoff, references);
        }
    }
    return [...references];
}

async function archiveImageResult(body: unknown, storage: FsStorage, target?: [string, string, string],
    archive?: ImageArchiveOptions) {
    if (!body || typeof body !== "object") return body;
    const imageResponse = body as { data?: unknown; images?: unknown; results?: unknown };
    const data = imageResponse.data ?? imageResponse.images ?? imageResponse.results;
    const assetKey = (index: number) => "generated-" + (archive?.key ? archive.key + "-" + index : randomUUID());
    for (const [index, item] of (Array.isArray(data) ? data : [data]).entries()) {
        if (!item || typeof item !== "object") continue;
        const encoded = item.b64_json || [item.dataUrl, item.url].find((s) => typeof s === "string" && s.startsWith("data:image/"));
        if (typeof encoded !== "string" || !encoded) {
            if (typeof item.url === "string" && /^https?:\/\//i.test(item.url)) {
                const url = new URL(item.url);
                if (url.username || url.password) continue;
                const galleryPath = galleryPathFromUrl(url.href, archive?.gallery);
                if (galleryPath) {
                    const galleryPrefix = archive?.galleryPrefix ?? "/api/gallery/images/";
                    const proxyUrl = galleryProxyUrl(galleryPath, galleryPrefix);
                    const stamp = new Date().toISOString();
                    await storage.editAssetLibrary({ remove: [], put: [{
                        id: assetKey(index), kind: "image", title: "画布生成图片", source: "图库", coverUrl: proxyUrl,
                        createdAt: stamp, updatedAt: stamp, metadata: { galleryPath, sourceUrl: url.href },
                        data: { dataUrl: proxyUrl, bytes: 0, width: 0, height: 0, mimeType: "" },
                    }] }, "canvas-generation");
                    if (target) {
                        const [projectId, nodeId, slotId] = target;
                        const version = await storage.attachGeneratedImage(projectId, nodeId, {
                            id: slotId, status: "success", content: proxyUrl, galleryPath, sourceUrl: url.href,
                            naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "",
                        }, archive?.nodeVersion);
                        if (archive) archive.version = version;
                        target = undefined;
                    }
                    item.url = proxyUrl;
                    continue;
                }
                const stamp = new Date().toISOString();
                await storage.editAssetLibrary({ remove: [], put: [{
                    id: assetKey(index), kind: "image", title: "画布生成图片", source: "生成", coverUrl: url.href,
                    createdAt: stamp, updatedAt: stamp, data: { dataUrl: url.href, bytes: 0, width: 0, height: 0, mimeType: "" },
                }] }, "canvas-generation");
                if (target) {
                    const [projectId, nodeId, slotId] = target;
                    const version = await storage.attachGeneratedImage(projectId, nodeId, {
                        id: slotId, status: "success", content: url.href, sourceUrl: url.href,
                        naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "",
                    }, archive?.nodeVersion);
                    if (archive) archive.version = version;
                    target = undefined;
                }
            }
            continue;
        }
        const bytes = Buffer.from(encoded.replace(/^data:image\/[\w.+-]+;base64,/i, ""), "base64");
        const png = bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
        const mimeType = png ? "image/png" : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? "image/jpeg"
            : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : undefined;
        if (!mimeType) continue;
        const key = assetKey(index);
        const stamp = new Date().toISOString();
        await storage.saveAsset("images", key, Readable.from([bytes]), mimeType, "canvas-generation");
        try {
            await storage.editAssetLibrary({ remove: [], put: [{
                id: key, kind: "image", title: "画布生成图片", source: "生成", coverUrl: "", createdAt: stamp, updatedAt: stamp,
                data: { storageKey: key, bytes: bytes.length, mimeType, width: png ? bytes.readUInt32BE(16) : 0, height: png ? bytes.readUInt32BE(20) : 0 },
            }] }, "canvas-generation");
        } catch (error) {
            await storage.removeAsset("images", key, "canvas-generation").catch(() => undefined);
            throw error;
        }
        item.url = (archive?.path ?? "/api/assets/images/") + key;
        delete item.b64_json;
        delete item.dataUrl;
        if (target) {
            const [projectId, nodeId, slotId] = target;
            const version = await storage.attachGeneratedImage(projectId, nodeId, { id: slotId, status: "success", content: "", storageKey: key,
                naturalWidth: png ? bytes.readUInt32BE(16) : 0, naturalHeight: png ? bytes.readUInt32BE(20) : 0, bytes: bytes.length, mimeType }, archive?.nodeVersion);
            if (archive) archive.version = version;
            target = undefined;
        }
    }
    return body;
}

function imageTarget(req: Request): [string, string, string] | undefined {
    let target: [string, string, string] | undefined;
    const raw = req.get("X-Canvas-Image-Target");
    if (raw && raw.length <= 400) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length === 3 && parsed.every((id) => typeof id === "string" && /^[\w-]{1,128}$/.test(id))) {
                target = [parsed[0], parsed[1], parsed[2]];
            }
        } catch { /* A standalone generation can still be saved to the library. */ }
    }
    return target;
}

async function relayModel(req: Request, res: Response, newApiOrigin: string, grant: string, ip: string, signal: AbortSignal,
    image?: { storage: FsStorage; relayOrigin?: string; ingress?: string; target?: [string, string, string]; archive?: ImageArchiveOptions }) {
    if (!["GET", "HEAD", "POST", "DELETE", "PUT", "PATCH"].includes(req.method)) {
        return void res.sendStatus(405);
    }
    const rawPath = req.originalUrl.split("?", 1)[0];
    const decoded = decodeURIComponent(rawPath);
    if (!modelRoute.test(rawPath) || /[\x00-\x20\x7f\\%?#]/.test(decoded) || /%2f/i.test(rawPath)
        || decoded.split("/").some((part) => part === "." || part === "..")) {
        return void res.sendStatus(400);
    }
    const upstream = image?.relayOrigin ?? newApiOrigin;
    const target = new URL(req.originalUrl, upstream);
    if (target.origin !== upstream || !modelRoute.test(target.pathname)) return void res.sendStatus(400);
    for (const name of [...target.searchParams.keys()]) {
        if (!["alt", "pageSize", "pageToken"].includes(name)) target.searchParams.delete(name);
    }
    const headers = new Headers({ "x-canvas-grant": grant, "X-Forwarded-For": ip, "X-Real-IP": ip });
    if (image?.relayOrigin) {
        headers.delete("x-canvas-grant");
        headers.set("X-Canvas-Session", grant);
        headers.set("X-Site-Ingress", image.ingress!);
    }
    for (const name of ["accept", "content-type", "anthropic-version", "anthropic-beta", "openai-beta"]) {
        const value = req.get(name);
        if (value) headers.set(name, value);
    }
    const outbound: RequestInit & { duplex?: "half" } = { method: req.method, headers, signal, redirect: "manual" };
    if (req.method !== "GET" && req.method !== "HEAD" && (req.headers["content-length"] || req.headers["transfer-encoding"])) {
        outbound.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        outbound.duplex = "half";
    }
    const response = await fetch(target, outbound);
    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return void res.sendStatus(502);
    }
    res.status(response.status);
    for (const name of ["content-type", "retry-after", "x-request-id"]) {
        const value = response.headers.get(name);
        if (value) res.set(name, value);
    }
    if (!response.body) return void res.end();
    if (image && response.ok && response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
        return saveImageResponse(response, res, image.storage, image.target, image.archive);
    }
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
        res.set("X-Accel-Buffering", "no").flushHeaders();
    }
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), res);
}

type Account = { storage: FsStorage; app: Express };
type Lease = { account: Promise<Account>; requests: number; closing?: Promise<void> };

export function createHostedCanvasApp(options: HostedOptions) {
    const newApiOrigin = httpOrigin(options.newApiOrigin);
    const canvasOrigin = httpOrigin(options.canvasOrigin);
    const dashboardOrigin = httpOrigin(options.dashboardOrigin);
    const dashboardOrigins = [...new Set([dashboardOrigin, ...(options.additionalDashboardOrigins ?? []).map(httpOrigin)])];
    const imageRelayOrigin = options.imageRelayOrigin ? httpOrigin(options.imageRelayOrigin) : undefined;
    const ingress = Buffer.from(options.ingressSecret ?? "");
    if (imageRelayOrigin && ingress.length < 32) throw new Error("The primary image relay requires a trusted ingress secret.");
    const webRoot = realpathSync(options.webRoot);
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    const dataDir = realpathSync(options.dataDir);
    const configuredGalleryOrigin = options.galleryOrigin?.trim();
    const configuredGalleryRoot = options.galleryRoot?.trim();
    if (Boolean(configuredGalleryOrigin) !== Boolean(configuredGalleryRoot)) {
        throw new Error("Canvas gallery origin and root must be configured together.");
    }
    const gallery = configuredGalleryOrigin && configuredGalleryRoot ? (() => {
        const pathPrefix = options.galleryPathPrefix?.trim() || "/images/";
        if (!pathPrefix.startsWith("/") || !pathPrefix.endsWith("/") || pathPrefix.includes("..")) throw new Error("Canvas gallery path prefix is invalid.");
        const root = realpathSync(configuredGalleryRoot);
        const ttlDays = Number.isFinite(options.galleryReferenceTtlDays) && (options.galleryReferenceTtlDays ?? 0) > 0
            ? options.galleryReferenceTtlDays! : 90;
        return {
            origin: httpOrigin(configuredGalleryOrigin), root, pathPrefix,
            dataRoot: dataDir,
            referenceTtlMs: ttlDays * 24 * 60 * 60 * 1000,
        };
    })() : undefined;
    const relativeDataDir = path.relative(webRoot, dataDir);
    if (!relativeDataDir || !path.isAbsolute(relativeDataDir) && relativeDataDir !== ".." && !relativeDataDir.startsWith(".." + path.sep)) {
        throw new Error("Canvas data directory must be outside the static web root.");
    }
    const usersDir = path.join(dataDir, "users");
    mkdirSync(usersDir, { recursive: true, mode: 0o700 });
    if (realpathSync(usersDir) !== usersDir) throw new Error("Canvas users directory cannot be a symbolic link.");

    const app = express();
    const leases = new Map<number, Lease>();
    const shutdown = new AbortController();
    if (options.internalSecret && Buffer.byteLength(options.internalSecret) < 32) throw new Error("Canvas internal secret must be at least 32 bytes.");
    const boards = options.internalSecret ? createHostedBoards({
        dataDir, gatewayOrigin: newApiOrigin, internalSecret: options.internalSecret, shutdown: shutdown.signal,
        archiveImageResult: async (result, storage, target, archive) => {
            const enriched = { ...archive, gallery, galleryPrefix: archive.path.replace(/assets\/images\/$/, "gallery/images/") };
            const archived = await archiveImageResult(result, storage, target, enriched);
            archive.version = enriched.version;
            return archived;
        },
        sendGalleryAsset: gallery ? async (res, storage, rawPath) => {
            let relative: string;
            try { relative = validGalleryPath(decodeURIComponent(rawPath)) ?? ""; }
            catch { return void res.sendStatus(400); }
            if (!relative || !await accountReferencesGalleryPath(storage, gallery, relative)) return void res.sendStatus(404);
            return sendGalleryAsset(res, gallery, relative);
        } : undefined,
    }) : undefined;
    let stopping: Promise<void> | undefined;
    let active = 0;
    let drained: (() => void) | undefined;

    const close = () => stopping ??= (async () => {
        shutdown.abort();
        if (active) await new Promise<void>((resolve) => { drained = resolve; });
        for (const lease of leases.values()) await lease.closing;
        await boards?.close();
    })();

    // Identity and permissions are bounded by the verified gateway Grant lifetime.
    const verifying = new Map<string, ReturnType<typeof verifyGrant>>();
    const verified = new Map<string, NonNullable<Awaited<ReturnType<typeof verifyGrant>>>>();
    const revocationsFile = path.join(dataDir, "grant-revocations.json");
    let revoked = new Map<string, number>();
    try {
        const stored = grantRevocationsSchema.parse(JSON.parse(readFileSync(revocationsFile, "utf8")));
        for (const [key, expiresAt] of Object.entries(stored)) {
            if (expiresAt * 1000 > Date.now()) revoked.set(key, expiresAt);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let revocationWrites: Promise<void> = Promise.resolve();
    function isRevoked(key: string | undefined) {
        const expiresAt = key && revoked.get(key);
        return Boolean(expiresAt && expiresAt * 1000 > Date.now());
    }
    function revokeGrant(tokenKey: string, session: NonNullable<Awaited<ReturnType<typeof verifyGrant>>>) {
        const written = revocationWrites.then(async () => {
            const previous = revoked;
            const now = Date.now();
            revoked = new Map([...previous].filter(([, expiresAt]) => expiresAt * 1000 > now));
            revoked.set(tokenKey, session.expires_at);
            if (session.sessionKey) {
                const expiresAt = session.expires_at + session.grantLifetime;
                revoked.set(session.sessionKey, Math.max(revoked.get(session.sessionKey) ?? 0, expiresAt));
            }
            try {
                await writeDiskJson(revocationsFile, Object.fromEntries(revoked));
            } catch (error) {
                revoked = previous;
                throw error;
            }
        });
        revocationWrites = written.catch(() => undefined);
        return written;
    }
    function introspect(grant: string, signal: AbortSignal, ip: string) {
        signal.throwIfAborted();
        const tokenKey = "grant:" + createHash("sha256").update(grant).digest("hex");
        if (isRevoked(tokenKey)) return Promise.resolve(null);
        for (const [key, session] of verified) {
            if (session.expires_at * 1000 <= Date.now()) verified.delete(key);
        }
        const key = createHash("sha256").update(ip + "\n" + grant).digest("hex");
        const cached = verified.get(key);
        if (cached) return Promise.resolve(isRevoked(cached.sessionKey) ? null : cached);
        const pending = verifying.get(key);
        if (pending) return pending;
        const result = verifyGrant(grant, ip).then((session) => {
            if (isRevoked(tokenKey) || isRevoked(session?.sessionKey)) return null;
            if (session) verified.set(key, session);
            return session;
        }).finally(() => verifying.delete(key));
        verifying.set(key, result);
        return result;
    }
    async function verifyGrant(grant: string, ip: string) {
        const response = await fetch(newApiOrigin + "/api/canvas/introspect", {
            method: "POST", redirect: "manual", headers: { authorization: "Bearer " + grant, "X-Forwarded-For": ip, "X-Real-IP": ip },
            signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) {
            await response.body?.cancel();
            if (response.status === 401 || response.status === 403) return null;
            if (response.status === 429) throw Object.assign(new Error("Canvas authorization is busy."), { status: 429, retryAfter: response.headers.get("retry-after") });
            throw new Error("Canvas authorization service is unavailable.");
        }
        const parsed = grantResponseSchema.safeParse(await response.json());
        if (!parsed.success || parsed.data.data.origin !== canvasOrigin || parsed.data.data.expires_at * 1000 <= Date.now()) return null;
        const identity = parsed.data.data;
        let sessionKey: string | undefined;
        let grantLifetime = 0;
        // Decode only after the gateway has authenticated this exact token.
        // The binding joins refreshed Grants for logout, never grants authority.
        if (grant.startsWith("canvas_grant_")) {
            try {
                const claims = z.object({
                    sid: z.string().min(1), sub: z.literal(String(identity.user_id)),
                    exp: z.literal(identity.expires_at), iat: z.number().int(),
                    token_use: z.literal("canvas_grant"),
                }).parse(JSON.parse(Buffer.from(grant.slice("canvas_grant_".length).split(".")[1], "base64url").toString("utf8")));
                sessionKey = "session:" + createHash("sha256").update(identity.user_id + "\n" + claims.sid).digest("hex");
                grantLifetime = Math.max(0, claims.exp - claims.iat);
            } catch {
                return null;
            }
        }
        return { ...identity, sessionKey, grantLifetime };
    }

    async function acquire(userId: number) {
        let lease = leases.get(userId);
        while (lease?.closing) {
            await lease.closing;
            lease = leases.get(userId);
        }
        if (!lease) {
            const directory = path.join(usersDir, String(userId));
            const account = (async () => {
                mkdirSync(directory, { mode: 0o700, recursive: true });
                if (realpathSync(directory) !== directory) throw new StorageError("STORAGE_UNAVAILABLE");
                const storage = await FsStorage.open(directory, true);
                try { return { storage, app: accountApp(storage, canvasOrigin) }; }
                catch (error) { await storage.close(); throw error; }
            })();
            lease = { account, requests: 0 };
            leases.set(userId, lease);
        }
        lease.requests++;
        return lease;
    }

    function release(userId: number, lease: Lease) {
        if (--lease.requests) return;
        lease.closing = (async () => {
            try { await (await lease.account).storage.close(); }
            catch { /* Failed opens already release the lock. */ }
            finally { leases.delete(userId); }
        })();
    }

    function storageEvents(res: Response, storage: FsStorage, userId: number, expiresAt: number, grant: string, signal: AbortSignal, ip: string,
        stillAllowed?: () => Promise<boolean>) {
        res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
        res.flushHeaders();
        let checking = false;
        let pending: StorageChange | null | undefined;
        const write = (event: StorageChange | null) => {
            const payload = event ? { type: "change", data: event } : { type: "ready", data: {} };
            if (!res.write("data: " + JSON.stringify(payload) + "\n\n")) res.end();
        };
        const notify = async () => {
            checking = true;
            try {
                while (pending !== undefined && !signal.aborted && !res.writableEnded) {
                    const session = await introspect(grant, signal, ip);
                    if (!session || session.user_id !== userId) return void res.end();
                    if (stillAllowed) {
                        if (!await stillAllowed()) return void res.end();
                    }
                    const change = pending;
                    pending = undefined;
                    if (!signal.aborted && !res.writableEnded) write(change);
                }
            } catch { if (!res.writableEnded) res.end(); }
            finally { checking = false; }
        };
        const unsubscribe = storage.subscribe((event) => {
            if (!publicStorageCollections.some((name) => name === event.collection)
                && !event.collection.startsWith("plugin:") && !event.collection.startsWith("plugin-files:")) return;
            pending = pending === undefined ? event : null;
            if (!checking) void notify();
        });
        // Recheck board permissions during idle streams as well as before each event.
        const permissionCheck = stillAllowed && setInterval(() => {
            if (res.writableEnded) return;
            void introspect(grant, signal, ip).then(session => session?.user_id === userId && stillAllowed()).then((allowed) => {
                if (!allowed && !res.writableEnded) res.end();
            }).catch(() => { if (!res.writableEnded) res.end(); });
        }, 15000);
        const expire = setTimeout(() => res.end(), Math.min(2 ** 31 - 1, expiresAt * 1000 - Date.now()));
        const stop = () => res.end();
        signal.addEventListener("abort", stop, { once: true });
        res.once("close", () => {
            clearTimeout(expire);
            clearInterval(permissionCheck);
            signal.removeEventListener("abort", stop);
            unsubscribe();
        });
        write(null);
    }

    app.disable("x-powered-by");
    app.enable("case sensitive routing");
    app.use((_req, res, next) => {
        res.set({
            "Cache-Control": "private, no-store",
            "Content-Security-Policy": "frame-ancestors " + dashboardOrigins.join(" ") + "; object-src 'none'; base-uri 'none'",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
        });
        next();
    });
    app.get("/config.js", (_req, res) => {
        res.type("application/javascript").send("window.__RUNTIME_CONFIG__ = " + JSON.stringify({ CANVAS_DASHBOARD_ORIGINS: dashboardOrigins }) + ";");
    });
    app.get("/api/hosted/config", (_req, res) => res.json({ canvasOrigin, dashboardOrigin, dashboardEntry: options.dashboardEntry }));
    app.get("/health", (_req, res) => res.status(shutdown.signal.aborted ? 503 : 200).json({ ok: !shutdown.signal.aborted }));
    app.get("/api/gallery/references", async (req, res) => {
        const secret = options.internalSecret;
        const authorization = req.get("authorization") ?? "";
        const headerSecret = req.get("x-canvas-internal-secret") ?? "";
        const expected = Buffer.from(secret ?? "");
        const matches = (value: string) => {
            const actual = Buffer.from(value);
            return expected.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected);
        };
        if (!secret || !matches(headerSecret) || !authorization.startsWith("Bearer ") || !matches(authorization.slice("Bearer ".length))) {
            return void res.sendStatus(401);
        }
        if (!gallery) return void res.status(404).json({ references: [] });
        try {
            const references = await galleryReferences(gallery);
            return void res.json({ references: references.map((path) => ({ path })) });
        } catch {
            return void res.status(503).json({ error: { code: "GALLERY_REFERENCES_UNAVAILABLE" } });
        }
    });
    app.use(async (req, res, next) => {
        const pathname = req.path;
        const model = modelRoute.test(pathname);
        const storage = storageRoute.test(pathname);
        const galleryRequest = galleryRoute.test(pathname);
        const boardRequest = /^\/api\/canvas\/boards(?:\/|$)/.test(pathname);
        const identity = pathname === "/api/hosted/me" && req.method === "GET";
        const logout = pathname === "/api/hosted/logout" && req.method === "POST";
        if (!identity && !logout && !storage && !galleryRequest && !model && !boardRequest) return next();
        if (boardRequest && !boards) return void res.sendStatus(404);
        if (shutdown.signal.aborted) return void res.sendStatus(503);
        const origin = req.get("origin");
        if (origin && origin !== canvasOrigin) return void res.sendStatus(403);
        const invalid = () => res.set("X-Canvas-Session-Invalid", "1").sendStatus(401);
        const grant = req.get("x-canvas-session");
        if (!grant || grant.length > 8192 || !/^[A-Za-z0-9_.-]+$/.test(grant)) return void invalid();
        const signal = AbortSignal.any([shutdown.signal, requestSignal(res)]);
        const proof = Buffer.from(req.get("x-site-ingress") ?? "");
        const forwarded = req.get("x-real-ip") ?? "";
        const trusted = ingress.length >= 32 && proof.length === ingress.length && timingSafeEqual(proof, ingress) && isIP(forwarded) > 0;
        const ip = trusted ? forwarded : req.socket.remoteAddress ?? "127.0.0.1";
        let lease: Lease | undefined;
        active++;
        const responseClosed = new Promise<void>((resolve) => res.once("close", resolve));
        const cancel = () => res.destroy();
        signal.addEventListener("abort", cancel, { once: true });
        let userId: number | undefined;
        try {
            const session = await introspect(grant, signal, ip);
            if (signal.aborted) return;
            if (!session) return void invalid();
            const tokenKey = "grant:" + createHash("sha256").update(grant).digest("hex");
            const assertSession = () => {
                signal.throwIfAborted();
                if (isRevoked(tokenKey) || isRevoked(session.sessionKey) || session.expires_at * 1000 <= Date.now()) {
                    throw Object.assign(new Error("Canvas Grant expired or revoked."), { status: 401 });
                }
            };
            assertSession();
            if (logout) {
                await revokeGrant(tokenKey, session);
                return void res.sendStatus(204);
            }
            userId = session.user_id;
            if (identity) {
                const boardId = req.query.board;
                if (boardId === undefined) return void res.json({ userId });
                if (typeof boardId !== "string" || !/^[\w-]{1,128}$/.test(boardId) || !boards) return void res.sendStatus(400);
                const boardAccess = await boards.permissions({ userId, grant, ip, signal, expiresAt: session.expires_at, assertSession }, boardId);
                if (!boardAccess) return void res.status(403).json({ userId, boardAccess: null });
                return void res.json({ userId, boardAccess });
            }
            if (boardRequest && boards) {
                const actorId = userId;
                await boards.handle(req, res, {
                    userId: actorId, grant, ip, signal, expiresAt: session.expires_at, assertSession,
                    privateStorage: async () => {
                        lease ??= await acquire(actorId);
                        return (await lease.account).storage;
                    },
                    watch: (storage, stillAllowed) => storageEvents(res, storage, actorId, session.expires_at, grant, signal, ip, stillAllowed),
                }, next);
                return;
            }
            if (model) {
                try {
                    const imageRequest = req.method === "POST" && (pathname === "/v1/images/generations" || pathname === "/v1/images/edits");
                    if (imageRequest) {
                        if (imageRelayOrigin && !trusted) return void res.sendStatus(403);
                        lease = await acquire(userId);
                        const { storage } = await lease.account;
                        signal.throwIfAborted();
                        const target = imageTarget(req);
                        const finish = target && await storage.trackPrivateImageGeneration(target);
                        try {
                            await relayModel(req, res, newApiOrigin, grant, ip, shutdown.signal, {
                                storage, relayOrigin: imageRelayOrigin, ingress: options.ingressSecret, target,
                                archive: gallery ? { gallery, galleryPrefix: "/api/gallery/images/" } : undefined,
                            });
                        } finally { finish?.(); }
                    } else await relayModel(req, res, newApiOrigin, grant, ip, signal);
                }
                catch (error) {
                    if (signal.aborted) return;
                    if (res.headersSent) res.destroy();
                    else if (error instanceof StorageError) next(error);
                    else res.sendStatus(error instanceof URIError ? 400 : 502);
                }
                return;
            }
            if (galleryRequest) {
                if (!gallery) return void res.sendStatus(404);
                const prefix = "/api/gallery/images/";
                let relative: string | undefined;
                try { relative = validGalleryPath(decodeURIComponent(pathname.slice(prefix.length))); }
                catch { return void res.sendStatus(400); }
                if (!relative) return void res.sendStatus(400);
                lease = await acquire(userId);
                const account = await lease.account;
                if (!await accountReferencesGalleryPath(account.storage, gallery, relative)) return void res.sendStatus(404);
                return void sendGalleryAsset(res, gallery, relative);
            }
            lease = await acquire(userId);
            const account = await lease.account;
            if (signal.aborted) return;
            if (session.expires_at * 1000 <= Date.now()) return void invalid();
            if (pathname === "/api/storage/events" && req.method === "GET") {
                storageEvents(res, account.storage, userId, session.expires_at, grant, signal, ip);
            } else {
                account.app(req, res, next);
            }
        } catch (error) {
            if (!signal.aborted) next(error);
        } finally {
            await responseClosed;
            signal.removeEventListener("abort", cancel);
            if (lease && userId !== undefined) release(userId, lease);
            if (!--active) drained?.();
        }
    });
    const web = createStaticWeb(webRoot, true);
    app.use((req, res, next) => /^\/(?:api|v1|v1beta|mcp|events)(?:\/|$)/i.test(req.path) ? next() : web(req, res, next));
    app.use((_req, res) => res.sendStatus(404));
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
        if (res.destroyed) return;
        if (res.headersSent) { res.destroy(); return; }
        if (error instanceof StorageError) {
            return void res.status(400).json({ error: { code: error.code, message: error.message } });
        }
        const status = (error as { status?: number })?.status;
        if (status === 401) return void res.set("X-Canvas-Session-Invalid", "1").sendStatus(401);
        if (status === 403) return void res.status(403).json({ error: { code: "BOARD_ACCESS_DENIED" } });
        if (status === 429) {
            const seconds = (error as { retryAfter?: string }).retryAfter;
            if (typeof seconds === "string" && /^\d+$/.test(seconds)) res.set("Retry-After", seconds);
            return void res.status(429).json({ error: { code: "AUTH_TEMPORARILY_LIMITED" } });
        }
        res.status(status === 400 || status === 413 ? status : 503).json({ error: { code: "STORAGE_UNAVAILABLE" } });
    });
    return { app, close };
}
