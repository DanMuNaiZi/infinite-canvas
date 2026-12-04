import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { channelsSchema, type ModelChannel } from "@infinite-canvas/shared/channels";
import { StorageError, type StorageChange } from "@infinite-canvas/shared/storage-data";
import { FsStorage, publicStorageCollections } from "../storage/fs-storage.js";
import { mountStorage } from "./storage.js";
import { mountWorkspaceConfig } from "./workspace-config.js";
import { createStaticWeb } from "./web.js";
import { requestSignal } from "./request-signal.js";

type HostedOptions = {
    dataDir: string;
    newApiOrigin: string;
    canvasOrigin: string;
    dashboardOrigin: string;
    webRoot: string;
};

const storageRoute = /^\/api\/(?:archive|storage|storage-inspection|assets|workspace-config|channels)(?:\/|$)/;
const modelRoute = /^\/v1(?:beta)?\/.+/;
const hostedChannelsSchema = channelsSchema.length(1).refine((channels) => channels[0]?.groups.length === 1);
const channelWriteSchema = z.object({ channels: hostedChannelsSchema, clientId: z.string() });
const grantResponseSchema = z.object({
    success: z.literal(true),
    data: z.object({ user_id: z.number().int().safe().positive(), origin: z.string(), expires_at: z.number().int().safe() }),
});

function httpOrigin(value: string) {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href !== url.origin + "/") {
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

async function relayModel(req: Request, res: Response, newApiOrigin: string, grant: string, signal: AbortSignal) {
    if (!["GET", "HEAD", "POST", "DELETE", "PUT", "PATCH"].includes(req.method)) {
        return void res.sendStatus(405);
    }
    const rawPath = req.originalUrl.split("?", 1)[0];
    const decoded = decodeURIComponent(rawPath);
    if (!modelRoute.test(rawPath) || /[\x00-\x20\x7f\\%?#]/.test(decoded) || /%2f/i.test(rawPath)
        || decoded.split("/").some((part) => part === "." || part === "..")) {
        return void res.sendStatus(400);
    }
    const target = new URL(req.originalUrl, newApiOrigin);
    if (target.origin !== newApiOrigin || !modelRoute.test(target.pathname)) return void res.sendStatus(400);
    for (const name of [...target.searchParams.keys()]) {
        if (!["alt", "pageSize", "pageToken"].includes(name)) target.searchParams.delete(name);
    }
    const headers = new Headers({ "x-canvas-grant": grant });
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
    const webRoot = realpathSync(options.webRoot);
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    const dataDir = realpathSync(options.dataDir);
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
    let stopping: Promise<void> | undefined;
    let active = 0;
    let drained: (() => void) | undefined;

    const close = () => stopping ??= (async () => {
        shutdown.abort();
        if (active) await new Promise<void>((resolve) => { drained = resolve; });
        for (const lease of leases.values()) await lease.closing;
    })();

    async function introspect(grant: string, signal: AbortSignal) {
        const response = await fetch(newApiOrigin + "/api/canvas/introspect", {
            method: "POST", redirect: "manual", headers: { authorization: "Bearer " + grant },
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) {
            await response.body?.cancel();
            if (response.status === 401 || response.status === 403) return null;
            throw new Error("Canvas authorization service is unavailable.");
        }
        const parsed = grantResponseSchema.safeParse(await response.json());
        if (!parsed.success || parsed.data.data.origin !== canvasOrigin || parsed.data.data.expires_at * 1000 <= Date.now()) return null;
        return parsed.data.data;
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
                const storage = await FsStorage.open(directory);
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

    function storageEvents(res: Response, storage: FsStorage, userId: number, expiresAt: number, grant: string, signal: AbortSignal) {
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
                    const session = await introspect(grant, signal);
                    if (!session || session.user_id !== userId) return void res.end();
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
        const expire = setTimeout(() => res.end(), Math.min(2 ** 31 - 1, expiresAt * 1000 - Date.now()));
        const stop = () => res.end();
        signal.addEventListener("abort", stop, { once: true });
        res.once("close", () => {
            clearTimeout(expire);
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
            "Content-Security-Policy": "frame-ancestors " + dashboardOrigin + "; object-src 'none'; base-uri 'none'",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
        });
        next();
    });
    app.get("/api/hosted/config", (_req, res) => res.json({ canvasOrigin, dashboardOrigin }));
    app.get("/health", (_req, res) => res.status(shutdown.signal.aborted ? 503 : 200).json({ ok: !shutdown.signal.aborted }));
    app.use(async (req, res, next) => {
        const pathname = req.path;
        const model = modelRoute.test(pathname);
        const storage = storageRoute.test(pathname);
        const identity = pathname === "/api/hosted/me" && req.method === "GET";
        if (!identity && !storage && !model) return next();
        if (shutdown.signal.aborted) return void res.sendStatus(503);
        const origin = req.get("origin");
        if (origin && origin !== canvasOrigin) return void res.sendStatus(403);
        const invalid = () => res.set("X-Canvas-Session-Invalid", "1").sendStatus(401);
        const grant = req.get("x-canvas-session");
        if (!grant || grant.length > 8192 || !/^[A-Za-z0-9_.-]+$/.test(grant)) return void invalid();
        const signal = AbortSignal.any([shutdown.signal, requestSignal(res)]);
        let lease: Lease | undefined;
        active++;
        const responseClosed = new Promise<void>((resolve) => res.once("close", resolve));
        const cancel = () => res.destroy();
        signal.addEventListener("abort", cancel, { once: true });
        let userId: number | undefined;
        try {
            const session = await introspect(grant, signal);
            if (signal.aborted) return;
            if (!session) return void invalid();
            userId = session.user_id;
            if (identity) return void res.json({ userId });
            if (model) {
                try { await relayModel(req, res, newApiOrigin, grant, signal); }
                catch (error) {
                    if (signal.aborted) return;
                    if (res.headersSent) res.destroy();
                    else res.sendStatus(error instanceof URIError ? 400 : 502);
                }
                return;
            }
            lease = await acquire(userId);
            const account = await lease.account;
            if (signal.aborted) return;
            if (session.expires_at * 1000 <= Date.now()) return void invalid();
            if (pathname === "/api/storage/events" && req.method === "GET") {
                storageEvents(res, account.storage, userId, session.expires_at, grant, signal);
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
        res.status(status === 400 || status === 413 ? status : 503).json({ error: { code: "STORAGE_UNAVAILABLE" } });
    });
    return { app, close };
}
