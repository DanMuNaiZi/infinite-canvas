import express, { type Express, type Request, type Response } from "express";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { z } from "zod";
import { archiveThreadSchema } from "@infinite-canvas/shared/chat";
import { canvasDocumentSchema } from "@infinite-canvas/shared/canvas/schema/canvas";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { FsStorage } from "../storage/fs-storage.js";
import { hostedAssetBytes, mountStorage, videoConnectionSchema } from "./storage.js";
import { createPromptDrawService, PromptDrawError } from "./prompt-draw-service.js";
import { promptDrawConfigSchema, promptDrawImportSchema } from "@infinite-canvas/shared/prompt-draw-admin";

const prefix = "/api/canvas/boards";
const gatewayPrefix = "/api/canvas/internal/boards";
const idSchema = z.string().regex(/^[\w-]{1,128}$/);
const requestIdSchema = z.string().uuid();
const role = z.enum(["owner", "manager", "editor", "viewer"]);
const boardSchema = z.object({
    id: idSchema, ownerId: z.number().int().positive(), sourceProjectId: idSchema, title: z.string(), role,
    billingEnabled: z.boolean(), active: z.boolean(), state: z.enum(["pending", "active", "deleted"]).optional(),
    canConfigureBilling: z.boolean().optional(),
});
type Board = z.infer<typeof boardSchema> & {
    canManageSharing?: boolean;
    siteAdmin?: boolean;
    adminMembers?: Array<{ subjectKind: "user" | "group"; subject: string; role: "manager" | "editor" | "viewer" }>;
    adminGrants?: Array<{ userId: number; limit: number; used: number; reserved: number; expiresAt: number; enabled: boolean }>;
};
type BoardResolution = { board?: Board; failure?: { status: number; retryAfter: string | null } };
const boardResponse = z.object({ data: boardSchema, canManageSharing: z.boolean().optional() });
const boardList = boardResponse.extend({ data: z.array(boardSchema) });
const modelList = z.object({
    object: z.literal("list"),
    data: z.array(z.object({
        id: z.string().min(1), object: z.literal("model"), created: z.number().int(), owned_by: z.string(),
        supported_endpoint_types: z.array(z.string()).optional(),
    })),
});
const requestTarget = z.tuple([idSchema, idSchema, idSchema]);
export type BoardImageTarget = z.infer<typeof requestTarget>;
const versionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const documentWrite = z.object({ document: canvasDocumentSchema, version: versionSchema, clientId: z.string() }).strict();
const publication = z.object({ projectId: idSchema, title: z.string().trim().min(1).max(200).optional() }).strict();
const subject = z.object({ subjectKind: z.enum(["user", "group"]), subject: z.string().trim().min(1).max(128) }).strict();
const memberWrite = subject.extend({ role: z.enum(["manager", "editor", "viewer"]) });
const grantSubject = z.object({ userId: z.number().int().safe().positive() }).strict();
const grantWrite = grantSubject.extend({ limit: z.number().int().safe().nonnegative(), expiresAt: z.number().int().safe().positive() });
const adminResolveResponse = z.object({
    data: z.object({
        board: boardSchema,
        members: z.array(memberWrite),
        grants: z.array(z.object({
            userId: z.number().int().positive(), limit: z.number().int().safe().nonnegative(), used: z.number().int().safe().nonnegative(),
            reserved: z.number().int().safe().nonnegative(), expiresAt: z.number().int(), enabled: z.boolean(),
        })),
    }),
    siteAdmin: z.boolean().optional(),
}).passthrough();
const ownGrants = z.object({ data: z.object({ grants: z.array(z.object({
    userId: z.number().int().positive(), enabled: z.boolean(), expiresAt: z.number().int(),
})) }) });
const billingPatch = z.object({ enabled: z.boolean() }).strict();
const paymentPreference = z.union([
    z.object({ mode: z.literal("remind") }).strict(),
    z.object({ mode: z.enum(["remind", "automatic"]), requestId: requestIdSchema, revision: z.string().uuid().nullable() }).strict(),
]);
const generationResolution = grantSubject.extend({ requestId: requestIdSchema, resolution: z.enum(["release", "charge"]) });
const statusSchema = z.object({ data: z.object({
    requestId: requestIdSchema, actorId: z.number().int().positive(), status: z.string(),
    result: z.unknown().optional(), target: requestTarget.optional().nullable(),
    targetRevision: z.union([versionSchema, z.literal("")]).optional().nullable(),
}).passthrough() }).passthrough();
const scopedStorage = /^\/storage\/(?:chats|library|imageRecords|videoRecords|audioRecords|agentRecords)(?:\/|$)/;
const fileCollection = "(?:images|previews|media|plugin-files(?::|%3[Aa])[^/]+)";
const scopedAssets = new RegExp("^/assets/" + fileCollection + "/[^/]+$");
const scopedAssetRecords = new RegExp("^/storage/" + fileCollection + "(?:/[^/]+)?$");
const scopedInspection = new RegExp("^/storage-inspection/(?:" + fileCollection + "|references|images/[^/]+/preview)$");
const imageRoute = /^\/v1\/images\/(?:generations|edits)$/;
const historyRoute = /^\/generations(?:\/([^/]+))?$/;
const archiveResultsCollection = "boardImageResults";

type BoardStore = { storage: FsStorage; app: Express };
type Lease = { store: Promise<BoardStore>; requests: number; closing?: Promise<void> };
export type BoardImageArchiveOptions = { path: string; key: string; nodeVersion?: string; version?: { before: string; after: string } };
type ArchivedGeneration = { result: unknown; version?: BoardImageArchiveOptions["version"] };

type BoardRequest = {
    userId: number;
    grant: string;
    ip: string;
    signal: AbortSignal;
    expiresAt: number;
    assertSession: () => void;
    privateStorage: () => Promise<FsStorage>;
    watch: (storage: FsStorage, stillAllowed: () => Promise<boolean>) => void;
};
type BoardIdentity = Pick<BoardRequest, "userId" | "grant" | "ip" | "signal" | "expiresAt" | "assertSession">;

function sendError(res: Response, status: number, code: string) {
    if (!res.destroyed) res.status(status).json({ error: { code } });
}

function decodeGateway<T>(schema: z.ZodType<T>, value: unknown) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error("Canvas gateway returned an invalid response.");
    return parsed.data;
}

async function readGenerationResult(response: globalThis.Response) {
    if (!response.body) throw new Error("Missing canvas generation response.");
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > hostedAssetBytes) throw new Error("Canvas generation response exceeds the upload limit.");
            chunks.push(Buffer.from(value));
        }
        return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as unknown;
    } finally { await reader.cancel().catch(() => undefined); }
}

function allowEdit(board: Board) {
    return board.role !== "viewer";
}

function allowMembers(board: Board) {
    return board.siteAdmin === true || (board.canManageSharing === true && (board.role === "manager" || board.role === "owner"));
}

function rewriteScopedStorage(app: Express, req: Request, res: Response, rest: string, next: (error?: unknown) => void) {
    const original = req.url;
    const query = original.indexOf("?");
    req.url = "/api" + rest + (query < 0 ? "" : original.slice(query));
    app(req, res, (error?: unknown) => {
        req.url = original;
        if (error) next(error);
        else res.sendStatus(404);
    });
}

export function createHostedBoards(options: {
    dataDir: string;
    gatewayOrigin: string;
    internalSecret: string;
    shutdown: AbortSignal;
    archiveImageResult: (result: unknown, storage: FsStorage, target: BoardImageTarget | undefined, options: BoardImageArchiveOptions) => Promise<unknown>;
    sendGalleryAsset?: (res: Response, storage: FsStorage, rawPath: string) => Promise<void>;
}) {
    const boardRoot = path.join(options.dataDir, "boards");
    mkdirSync(boardRoot, { recursive: true, mode: 0o700 });
    if (realpathSync(boardRoot) !== boardRoot) throw new Error("Canvas board directory cannot be a symbolic link.");

    const leases = new Map<string, Lease>();
    const archives = new Map<string, Promise<ArchivedGeneration>>();
    const uploadChecks = new WeakMap<Request, () => Promise<void>>();
    const parseJSON = express.json({ limit: "30mb", inflate: false });
    const promptDraw = createPromptDrawService(options.dataDir);
    const access = new Map<string, { result: BoardResolution; expiresAt: number }>();
    const resolving = new Map<string, ReturnType<typeof resolveBoard>>();

    async function acquire(boardId: string) {
        let lease = leases.get(boardId);
        while (lease?.closing) {
            await lease.closing;
            lease = leases.get(boardId);
        }
        if (!lease) {
            const store = (async () => {
                const directory = path.join(boardRoot, boardId);
                mkdirSync(directory, { recursive: true, mode: 0o700 });
                if (realpathSync(directory) !== directory) throw new StorageError("STORAGE_UNAVAILABLE");
                const storage = await FsStorage.open(directory, true);
                try {
                    const app = express();
                    app.enable("case sensitive routing");
                    mountStorage(app, storage, { hosted: true, authorizeAssetWrite: async (req) => {
                        const authorize = uploadChecks.get(req);
                        if (!authorize) throw new Error("Missing board authorization for asset upload.");
                        await authorize();
                    } });
                    return { storage, app };
                } catch (error) { await storage.close(); throw error; }
            })();
            lease = { store, requests: 0 };
            leases.set(boardId, lease);
        }
        lease.requests++;
        return lease;
    }

    function release(boardId: string, lease: Lease) {
        if (--lease.requests) return;
        lease.closing = (async () => {
            try { await (await lease.store).storage.close(); }
            catch { /* Failed opens already release the lock. */ }
            finally { leases.delete(boardId); }
        })();
    }

    function gatewayHeaders(auth: Pick<BoardRequest, "grant" | "ip">) {
        return new Headers({
            Authorization: "Bearer " + auth.grant, "X-Canvas-Internal-Secret": options.internalSecret,
            "X-Forwarded-For": auth.ip, "X-Real-IP": auth.ip,
        });
    }

    async function metadata(auth: Pick<BoardRequest, "grant" | "ip" | "signal">, body: Record<string, unknown>) {
        const headers = gatewayHeaders(auth);
        headers.set("Content-Type", "application/json");
        return fetch(options.gatewayOrigin + gatewayPrefix, {
            method: "POST", headers, body: JSON.stringify(body), redirect: "manual",
            signal: AbortSignal.any([auth.signal, AbortSignal.timeout(5000)]),
        });
    }

    function assertActive(auth: Pick<BoardRequest, "signal" | "expiresAt" | "assertSession">) {
        auth.signal.throwIfAborted();
        auth.assertSession();
        if (auth.expiresAt * 1000 <= Date.now()) throw Object.assign(new Error("Canvas Grant expired."), { status: 401 });
    }

    async function resolveBoard(auth: BoardIdentity, boardId: string): Promise<BoardResolution> {
        const response = await metadata(auth, { action: "resolve", id: boardId });
        if (!response.ok) {
            const failure = { status: response.status, retryAfter: response.headers.get("retry-after") };
            await response.body?.cancel();
            if (response.status === 403 || response.status === 404) {
                const admin = await metadata(auth, { action: "admin.resolve", id: boardId });
                if (admin.ok) {
                    const parsed = adminResolveResponse.safeParse(await admin.json());
                    if (parsed.success && parsed.data.data.board.id === boardId && parsed.data.data.board.active && parsed.data.siteAdmin === true) {
                        return {
                            board: {
                                ...parsed.data.data.board,
                                canManageSharing: true,
                                siteAdmin: true,
                                adminMembers: parsed.data.data.members,
                                adminGrants: parsed.data.data.grants,
                            },
                        };
                    }
                } else await admin.body?.cancel();
            }
            return { failure };
        }
        const { data: board, canManageSharing } = decodeGateway(boardResponse, await response.json());
        if (board.id !== boardId || !board.active) return {};
        if (canManageSharing === true && board.role !== "owner" && board.role !== "manager") {
            const admin = await metadata(auth, { action: "admin.resolve", id: boardId });
            if (admin.ok) {
                const parsed = adminResolveResponse.safeParse(await admin.json());
                if (parsed.success && parsed.data.data.board.id === boardId && parsed.data.data.board.active &&
                    parsed.data.siteAdmin === true) {
                    return {
                        board: {
                            ...parsed.data.data.board,
                            canManageSharing: true,
                            siteAdmin: true,
                            adminMembers: parsed.data.data.members,
                            adminGrants: parsed.data.data.grants,
                        },
                    };
                }
            } else await admin.body?.cancel();
        }
        return { board: { ...board, canManageSharing: canManageSharing === true } };
    }

    async function currentBoard(auth: BoardIdentity, boardId: string) {
        assertActive(auth);
        for (const [key, context] of access) {
            if (context.expiresAt * 1000 <= Date.now()) access.delete(key);
        }
        const key = createHash("sha256").update(auth.ip + "\n" + auth.grant + "\n" + boardId).digest("hex");
        let context = access.get(key)?.result;
        if (!context) {
            let pending = resolving.get(key);
            if (!pending) {
                pending = resolveBoard({ ...auth, signal: options.shutdown }, boardId).then(result => {
                    // A denied board stays unavailable for this Grant. Rate limits and outages are retryable.
                    const status = result.failure?.status;
                    if ((!status || status === 403 || status === 404) && auth.expiresAt * 1000 > Date.now()) {
                        access.set(key, { result, expiresAt: auth.expiresAt });
                    }
                    return result;
                }).finally(() => resolving.delete(key));
                resolving.set(key, pending);
            }
            context = await pending;
        }
        assertActive(auth);
        if (!context.failure) return { board: context.board };
        const { status, retryAfter } = context.failure;
        return { response: new globalThis.Response(JSON.stringify({ error: { code: "BOARD_ACCESS_DENIED" } }), {
            status, headers: { "Content-Type": "application/json", ...(retryAfter ? { "Retry-After": retryAfter } : {}) },
        }) };
    }

    async function lacksImageGrant(auth: BoardRequest, boardId: string) {
        const current = await currentBoard(auth, boardId);
        if (current.response) {
            await current.response.body?.cancel();
            return false;
        }
        if (!current.board || !allowEdit(current.board)) return false;
        const response = await metadata(auth, { action: "grant.self", id: boardId });
        if (!response.ok) {
            await response.body?.cancel();
            return false;
        }
        const parsed = ownGrants.safeParse(await response.json());
        return parsed.success && !parsed.data.data.grants.some((grant) =>
            grant.userId === auth.userId && grant.enabled && grant.expiresAt * 1000 > Date.now());
    }

    async function boardWithCurrentTitle(board: Board) {
        const lease = await acquire(board.id);
        try {
            const { storage } = await lease.store;
            const current = await storage.readBoardDocument(board.id);
            return current ? { ...board, title: current.document.title } : board;
        } finally { release(board.id, lease); }
    }

    async function sendGateway(res: Response, response: globalThis.Response, body?: unknown) {
        if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel();
            return sendError(res, 502, "BOARD_GATEWAY_UNAVAILABLE");
        }
        // A generation may relay an upstream credential error. Keep it distinct
        // from a rejected New API login grant.
        if (response.status === 401 && !response.headers.has("X-Canvas-Request-ID")) {
            res.set("X-Canvas-Session-Invalid", "1");
        }
        for (const name of ["X-Canvas-Request-ID", "Retry-After"]) {
            const value = response.headers.get(name);
            if (value) res.set(name, value);
        }
        if (response.status === 204) return void res.status(204).end();
        if (body !== undefined) return void res.status(response.status).json(body);
        const contentType = response.headers.get("Content-Type") ?? "";
        if (contentType.toLowerCase().includes("application/json")) {
            return void res.status(response.status).json(await response.json());
        }
        await response.body?.cancel();
        sendError(res, response.status < 400 ? 502 : response.status, "BOARD_GATEWAY_UNAVAILABLE");
    }

    function readBody(req: Request, res: Response) {
        return new Promise<void>((resolve, reject) => parseJSON(req, res, (error) => error ? reject(error) : resolve()));
    }

    async function activate(auth: BoardRequest, board: Board) {
        return metadata(auth, { action: "activate", id: board.id });
    }

    async function resumePublications(auth: BoardRequest, listed: Board[]) {
        const response = await metadata(auth, { action: "sources" });
        if (!response.ok) {
            await response.body?.cancel();
            return;
        }
        const sources = decodeGateway(boardList, await response.json());
        if (!sources.canManageSharing) return;
        const pending = sources.data.filter((board) => board.state === "pending" && board.ownerId === auth.userId);
        if (!pending.length) return;
        const source = await auth.privateStorage();
        for (const board of pending) {
            if ((await source.readPublication(board.sourceProjectId)).boardId !== board.id) continue;
            const lease = await acquire(board.id);
            try {
                const { storage } = await lease.store;
                if (!await storage.readBoardDocument(board.id)) continue;
                const retried = await activate(auth, board);
                if (retried.ok) {
                    const { data } = decodeGateway(boardResponse, await retried.json());
                    if (data.active && data.id === board.id && !listed.some((active) => active.id === data.id)) listed.push(data);
                } else await retried.body?.cancel();
            } finally { release(board.id, lease); }
        }
    }

    async function archive(storage: FsStorage, boardId: string, actorId: number, requestId: string, result: unknown,
        target: BoardImageTarget | undefined, nodeVersion: string | undefined) {
        const key = actorId + "-" + requestId;
        const archiveId = boardId + "/" + key;
        const existing = archives.get(archiveId);
        if (existing) return existing;
        const pending = (async () => {
            const saved = await storage.read<ArchivedGeneration>(archiveResultsCollection, key);
            if (saved?.value) return saved.value;
            const settings: BoardImageArchiveOptions = {
                key, path: prefix + "/" + boardId + "/assets/images/", nodeVersion,
            };
            const archived = { result: await options.archiveImageResult(result, storage, nodeVersion ? target : undefined, settings), version: settings.version };
            await storage.save(archiveResultsCollection, key, archived, "canvas-generation");
            return archived;
        })().finally(() => archives.delete(archiveId));
        archives.set(archiveId, pending);
        return pending;
    }

    async function generate(req: Request, res: Response, auth: BoardRequest, board: Board, storage: FsStorage, rest: string) {
        if (!allowEdit(board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
        const id = requestIdSchema.safeParse(req.get("Idempotency-Key"));
        if (!id.success) return sendError(res, 400, "INVALID_GENERATION_ID");
        let target: BoardImageTarget | undefined;
        const rawTarget = req.get("X-Canvas-Image-Target");
        if (rawTarget) {
            try { target = requestTarget.parse(JSON.parse(rawTarget)); }
            catch { return sendError(res, 400, "INVALID_GENERATION_TARGET"); }
            if (target[0] !== board.id) return sendError(res, 400, "INVALID_GENERATION_TARGET");
        }
        const headers = gatewayHeaders(auth);
        headers.set("Idempotency-Key", id.data);
        const confirmation = req.get("X-Canvas-Payment-Confirmation");
        if (confirmation) headers.set("X-Canvas-Payment-Confirmation", confirmation);
        const contentType = req.get("Content-Type");
        if (contentType) headers.set("Content-Type", contentType);
        if (target) headers.set("X-Canvas-Image-Target", JSON.stringify(target));
        const nodeVersion = await storage.rememberBoardImageTarget(auth.userId + "-" + id.data, target);
        if (nodeVersion) headers.set("X-Canvas-Target-Revision", nodeVersion);

        const automatic = req.get("X-Canvas-Automatic-Payment");
        if (automatic) {
            const preference = await (await auth.privateStorage()).readBoardPaymentPreference(board.id);
            if (!confirmation || preference.mode !== "automatic" || preference.revision !== automatic) {
                return void res.status(409).json({ error: { code: "BOARD_PAYMENT_CHANGED", message: "付费提醒设置已更改，请重新确认生图。" } });
            }
        }

        // Buffer the request body before forwarding so a browser disconnect does
        // not truncate the POST to the gateway.  The gateway owns idempotency and
        // charging; archiving is already protected by options.shutdown below.
        let bodyBuffer: Buffer;
        try {
            const reader = (Readable.toWeb(req) as ReadableStream<Uint8Array>).getReader();
            const chunks: Buffer[] = [];
            let total = 0;
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > hostedAssetBytes) {
                    await reader.cancel().catch(() => undefined);
                    return void res.status(413).json({ error: { code: "BOARD_REQUEST_TOO_LARGE" } });
                }
                chunks.push(Buffer.from(value));
            }
            bodyBuffer = Buffer.concat(chunks, total);
        } catch {
            if (!res.destroyed) sendError(res, 400, "BOARD_REQUEST_READ_FAILED");
            return;
        }

        // The gateway owns idempotency and charging. A browser disconnect does not cancel archiving.
        const response = await fetch(options.gatewayOrigin + gatewayPrefix + "/" + board.id + rest.slice("/v1".length), {
            method: "POST", headers, body: bodyBuffer,
            redirect: "manual", signal: options.shutdown,
        } as RequestInit);
        if (response.status !== 200) {
            if (res.destroyed) {
                await response.body?.cancel();
                return;
            }
            if (response.status === 404 && !response.headers.has("X-Canvas-Request-ID") &&
                (response.headers.get("Content-Type") ?? "").includes("application/json")) {
                const result = await response.json();
                if (result?.error?.code === "CANVAS_NOT_FOUND" && await lacksImageGrant(auth, board.id).catch(() => false)) {
                    return void res.status(403).json({ error: {
                        code: "BOARD_IMAGE_GRANT_REQUIRED",
                        message: `用户 ${auth.userId} 缺少有效的生图授权。请画板管理员在「共享设置 → 成员」中点「按 ID 授权生图」，填写额度和到期时间。板主也需授权。上限设为 0 时，仅可用本人的余额或普通订阅。`,
                    } });
                }
                return sendGateway(res, response, result);
            }
            return sendGateway(res, response);
        }
        const requestId = requestIdSchema.safeParse(response.headers.get("X-Canvas-Request-ID"));
        if (!requestId.success || requestId.data !== id.data || !(response.headers.get("Content-Type") ?? "").includes("application/json")) {
            await response.body?.cancel();
            if (!res.destroyed) sendError(res, 502, "BOARD_GENERATION_UNAVAILABLE");
            return;
        }
        const archived = await archive(storage, board.id, auth.userId, requestId.data, await readGenerationResult(response), target, nodeVersion);
        if (!res.destroyed) {
            // A completed operation is retained and billed, but revoked users cannot retrieve its output.
            const checked = await currentBoard(auth, board.id);
            if (checked.response) return sendGateway(res, checked.response);
            if (!checked.board) return sendError(res, 404, "BOARD_NOT_FOUND");
            if (archived.version) res.set({
                "X-Canvas-Document-Before": archived.version.before, "X-Canvas-Document-After": archived.version.after,
            });
            await sendGateway(res, response, archived.result);
        }
    }

    async function handlePaymentPreference(req: Request, res: Response, auth: BoardRequest, board: Board, method: string) {
        if (method !== "GET" && method !== "PUT") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
        const storage = await auth.privateStorage();
        if (method === "GET") return void res.json({ data: await storage.readBoardPaymentPreference(board.id) });

        await readBody(req, res);
        const input = paymentPreference.parse(req.body);
        if ("requestId" in input) {
            if (!allowEdit(board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
            // A package can become available between the quote and the confirmed submission.
            const response = await fetch(options.gatewayOrigin + gatewayPrefix + "/" + board.id + "/generations/" + input.requestId, {
                headers: gatewayHeaders(auth), redirect: "manual", signal: auth.signal,
            });
            if (!response.ok) return sendGateway(res, response);
            const receipt = decodeGateway(statusSchema, await readGenerationResult(response)).data;
            if (receipt.actorId !== auth.userId || receipt.requestId !== input.requestId || receipt.status !== "settled") {
                return sendError(res, 409, "BOARD_PAYMENT_NOT_SETTLED");
            }
            if (receipt.source !== "wallet" && receipt.source !== "subscription") {
                return void res.json({ data: await storage.readBoardPaymentPreference(board.id) });
            }
        }
        const saved = await storage.saveBoardPaymentPreference(board.id, input.mode, "revision" in input ? input.revision : undefined);
        if (!saved) return sendError(res, 409, "BOARD_PAYMENT_CHANGED");
        res.json({ data: saved });
    }

    async function history(res: Response, auth: BoardRequest, board: Board, storage: FsStorage, match: RegExpExecArray) {
        const requestId = match[1];
        if (requestId !== undefined && !requestIdSchema.safeParse(requestId).success) return sendError(res, 404, "BOARD_GENERATION_NOT_FOUND");
        const response = await fetch(options.gatewayOrigin + gatewayPrefix + "/" + board.id + match[0], {
            headers: gatewayHeaders(auth), redirect: "manual", signal: auth.signal,
        });
        if (!requestId || !response.ok) return sendGateway(res, response);
        const parsed = statusSchema.safeParse(await readGenerationResult(response));
        if (!parsed.success || parsed.data.data.actorId !== auth.userId || parsed.data.data.requestId !== requestId) {
            return sendError(res, 502, "BOARD_GENERATION_UNAVAILABLE");
        }
        const state = parsed.data.data;
        if (state.status === "settled" && state.result !== undefined) {
            const target = state.target?.[0] === board.id ? state.target : undefined;
            const archived = await archive(storage, board.id, state.actorId, requestId, state.result, target, state.targetRevision ?? undefined);
            Object.assign(state, { result: archived.result, documentBefore: archived.version?.before, documentAfter: archived.version?.after });
            const checked = await currentBoard(auth, board.id);
            if (checked.response) return sendGateway(res, checked.response);
            if (!checked.board) return sendError(res, 404, "BOARD_NOT_FOUND");
        }
        await sendGateway(res, response, parsed.data);
    }

    async function dispatch(req: Request, res: Response, auth: BoardRequest, next: (error?: unknown) => void) {
        const suffix = req.path.slice(prefix.length);
        const method = req.method === "HEAD" ? "GET" : req.method;
        if (suffix === "/admin") {
            if (method !== "GET") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
            return sendGateway(res, await metadata(auth, { action: "admin.list" }));
        }
        if (!suffix || suffix === "/") {
            if (method === "GET") {
                const response = await metadata(auth, { action: "list" });
                if (!response.ok) return sendGateway(res, response);
                const { data, canManageSharing } = decodeGateway(boardList, await response.json());
                const active = data.filter((board) => board.active);
                if (canManageSharing) await resumePublications(auth, active);
                res.json({ data: await Promise.all(active.map(boardWithCurrentTitle)), canManageSharing: canManageSharing === true });
                return;
            }
            if (method !== "POST") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
            await readBody(req, res);
            const input = publication.parse(req.body);
            const source = await auth.privateStorage();
            const existing = await source.readPublication(input.projectId);
            if (!existing.document) return sendError(res, 404, "BOARD_NOT_FOUND");
            const response = await metadata(auth, {
                action: "create", sourceProjectId: input.projectId, title: input.title ?? existing.document.title,
            });
            if (!response.ok) return sendGateway(res, response);
            const { data: board, canManageSharing } = decodeGateway(boardResponse, await response.json());
            if (!canManageSharing) return sendError(res, 403, "BOARD_ACCESS_DENIED");
            if (board.ownerId !== auth.userId || board.sourceProjectId !== input.projectId || board.state === "deleted" ||
                (existing.boardId && existing.boardId !== board.id)) {
                return sendError(res, 409, "BOARD_PUBLICATION_UNAVAILABLE");
            }
            const lease = await acquire(board.id);
            try {
                const { storage } = await lease.store;
                await source.publishProject(input.projectId, board.id, storage, board.title);
                if (board.active) return void res.json({ data: board, canManageSharing });
                const activated = await activate(auth, board);
                if (!activated.ok) return sendGateway(res, activated);
                const parsed = decodeGateway(boardResponse, await activated.json());
                if (!parsed.data.active || parsed.data.id !== board.id) return sendError(res, 502, "BOARD_GATEWAY_UNAVAILABLE");
                return void res.status(201).json(parsed);
            } finally { release(board.id, lease); }
            return;
        }

        const parts = /^\/([\w-]{1,128})(\/.*)?$/.exec(suffix);
        if (!parts) return sendError(res, 404, "BOARD_NOT_FOUND");
        const [, boardId, rest = ""] = parts;
        const resolved = await currentBoard(auth, boardId);
        if (resolved.response) return sendGateway(res, resolved.response);
        const { board } = resolved;
        if (!board) return sendError(res, 404, "BOARD_NOT_FOUND");
        if (rest === "/prompt-draw" || rest === "/prompt-draw/audit" ||
            rest === "/prompt-draw/catalog" || rest === "/prompt-draw/versions") {
            if (rest === "/prompt-draw") {
                if (method !== "GET") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
                const current = await promptDraw.pack(board.id);
                assertActive(auth);
                return void res.json({ data: { pack: current.pack, maxRisk: current.config.maxRisk, revision: current.config.revision } });
            }
            if (rest === "/prompt-draw/audit") {
                if (method !== "GET") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
                if (!allowMembers(board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
                assertActive(auth);
                return void res.json({ data: await promptDraw.audit(board.id) });
            }
            if (method === "GET" && rest === "/prompt-draw/catalog") {
                const catalog = await promptDraw.catalog(board.id);
                assertActive(auth);
                return void res.json({ data: catalog });
            }
            if (!allowMembers(board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
            if ((method !== "PUT" || rest !== "/prompt-draw/catalog") && (method !== "POST" || rest !== "/prompt-draw/versions")) {
                return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
            }
            await readBody(req, res);
            const beforeCommit = () => assertActive(auth);
            let catalog;
            if (method === "PUT") {
                catalog = await promptDraw.configure(board.id, promptDrawConfigSchema.parse(req.body), auth.userId, beforeCommit);
            } else {
                const input = promptDrawImportSchema.parse(req.body);
                catalog = await promptDraw.importPack(board.id, input.pack, input.revision, auth.userId, beforeCommit);
            }
            return void res.json({ data: catalog });
        }
        if (rest === "/payment-preference") return handlePaymentPreference(req, res, auth, board, method);
        if (rest === "/v1/models") {
            if (method !== "GET") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
            const response = await fetch(options.gatewayOrigin + gatewayPrefix + "/" + board.id + "/models", {
                headers: gatewayHeaders(auth), redirect: "manual", signal: auth.signal,
            });
            if (!response.ok) return sendGateway(res, response);
            return void res.json(decodeGateway(modelList, await response.json()));
        }
        if (!rest || rest === "/") {
            if (method === "GET") return void res.json({ data: await boardWithCurrentTitle(board) });
            if (method === "DELETE") {
                if (!board.canManageSharing || board.role !== "owner") return sendError(res, 403, "BOARD_ACCESS_DENIED");
                return sendGateway(res, await metadata(auth, { action: "delete", id: boardId }));
            }
            if (method !== "PATCH") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
            if (!allowMembers(board) || !board.canConfigureBilling) return sendError(res, 403, "BOARD_ACCESS_DENIED");
            await readBody(req, res);
            const { enabled } = billingPatch.parse(req.body);
            return sendGateway(res, await metadata(auth, { action: board.siteAdmin ? "admin.billing.set" : "billing.set", id: boardId, enabled }));
        }
        if (rest === "/generations/resolve") {
            if (method !== "POST") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
            if (!allowMembers(board) || !board.canConfigureBilling) return sendError(res, 403, "BOARD_ACCESS_DENIED");
            await readBody(req, res);
            const fields = generationResolution.parse(req.body);
            return sendGateway(res, await metadata(auth, { ...fields, action: "generation.resolve", id: boardId }));
        }
        if (rest === "/acl" || rest === "/generation-grants") {
            if (method === "GET" && rest === "/generation-grants") {
                if (board.siteAdmin) return sendGateway(res, await metadata(auth, { action: "admin.members.get", id: boardId }));
                return sendGateway(res, await metadata(auth, { action: "grant.self", id: boardId }));
            }
            if (!allowMembers(board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
            if (method === "GET") {
                return sendGateway(res, await metadata(auth, { action: board.siteAdmin ? "admin.members.get" : "members", id: boardId }));
            }
            if (method !== "PUT" && method !== "DELETE") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
            const expectedRevision = req.get("X-Canvas-Expected-Revision");
            if (expectedRevision && expectedRevision !== (await promptDraw.summary(board.id)).revision) {
                return sendError(res, 409, "BOARD_VERSION_CONFLICT");
            }
            await readBody(req, res);
            const fields = rest === "/acl" ? (method === "PUT" ? memberWrite : subject).parse(req.body)
                : (method === "PUT" ? grantWrite : grantSubject).parse(req.body);
            const action = board.siteAdmin
                ? "admin." + (rest === "/acl" ? "member." : "grant.") + (method === "PUT" ? "put" : "delete")
                : (rest === "/acl" ? "member." : "grant.") + (method === "PUT" ? "put" : "delete");
            return sendGateway(res, await metadata(auth, { ...fields, action, id: boardId }));
        }

        const lease = await acquire(boardId);
        const closed = res.destroyed ? Promise.resolve() : new Promise<void>((resolve) => res.once("close", resolve));
        try {
            const { storage, app } = await lease.store;
            if (auth.signal.aborted) return;
            const galleryMatch = /^\/gallery\/images\/(.+)$/.exec(rest);
            if (galleryMatch) {
                if (method !== "GET" || !options.sendGalleryAsset) return sendError(res, 404, "BOARD_NOT_FOUND");
                return options.sendGalleryAsset(res, storage, galleryMatch[1]);
            }
            if (rest === "/document") {
                if (method === "GET") {
                    const document = await storage.readBoardDocument(boardId);
                    if (!document) return sendError(res, 404, "BOARD_NOT_FOUND");
                    const draw = await promptDraw.summary(board.id);
                    assertActive(auth);
                    return void res.json({
                        ...document, role: board.role, canConfigureBilling: board.canConfigureBilling, canManageSharing: board.canManageSharing,
                        promptDraw: draw,
                    });
                }
                if (method !== "PUT") return sendError(res, 405, "BOARD_METHOD_NOT_ALLOWED");
                if (!allowEdit(board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
                await readBody(req, res);
                const { document, version, clientId } = documentWrite.parse(req.body);
                const checked = await currentBoard(auth, boardId);
                if (checked.response) return sendGateway(res, checked.response);
                if (!checked.board || !allowEdit(checked.board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
                const saved = await storage.saveBoardDocument(boardId, document, version, clientId, () => assertActive(auth));
                if (!saved.saved) return void res.status(409).json({ error: { code: "BOARD_VERSION_CONFLICT" }, version: saved.version });
                return void res.json({
                    document: saved.document, version: saved.version, role: checked.board.role,
                    canConfigureBilling: checked.board.canConfigureBilling, canManageSharing: checked.board.canManageSharing,
                    promptDraw: await promptDraw.summary(board.id),
                });
            }
            if (rest === "/video-connection" && method === "POST") {
                if (!allowEdit(board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
                await readBody(req, res);
                const input = videoConnectionSchema.parse(req.body);
                const checked = await currentBoard(auth, boardId);
                if (checked.response) return sendGateway(res, checked.response);
                if (!checked.board || !allowEdit(checked.board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
                return void res.json(await storage.canvasVideoConnection(boardId, input, auth.userId));
            }
            if (rest === "/storage/events" && method === "GET") {
                auth.watch(storage, async () => {
                    const check = await currentBoard(auth, boardId);
                    await check.response?.body?.cancel();
                    // Each connection is limited to the lifetime of its Grant.
                    return check.board?.role === board.role && check.board.canManageSharing === board.canManageSharing &&
                        check.board.canConfigureBilling === board.canConfigureBilling;
                });
                await closed;
                return;
            }
            if (imageRoute.test(rest) && method === "POST") return await generate(req, res, auth, board, storage, rest);
            const generateHistory = historyRoute.exec(rest);
            if (generateHistory && method === "GET") return await history(res, auth, board, storage, generateHistory);
            const scoped = scopedStorage.test(rest) || scopedAssets.test(rest) ||
                (method === "GET" && (scopedAssetRecords.test(rest) || scopedInspection.test(rest)));
            if (!scoped) return sendError(res, 404, "BOARD_NOT_FOUND");
            if (method !== "GET" && !allowEdit(board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
            if (method === "PUT" && rest.startsWith("/storage/chats/")) {
                await readBody(req, res);
                const thread = archiveThreadSchema.safeParse(req.body?.value);
                if (req.body?.value !== null && (!thread.success || thread.data.projectId !== boardId)) {
                    return sendError(res, 400, "BOARD_INVALID_CHAT");
                }
            }
            if (method === "POST" && rest.startsWith("/storage/chats/")) {
                await readBody(req, res);
                if (req.body?.next?.projectId !== boardId) return sendError(res, 400, "BOARD_INVALID_CHAT");
            }
            if (method === "PUT" && scopedAssets.test(rest)) {
                uploadChecks.set(req, async () => {
                    const checked = await currentBoard(auth, boardId);
                    await checked.response?.body?.cancel();
                    if (!checked.board || !allowEdit(checked.board)) {
                        throw Object.assign(new Error("Board access is unavailable."), { status: 403 });
                    }
                });
            } else if (method !== "GET") {
                if (["PUT", "POST", "PATCH"].includes(method)) await readBody(req, res);
                const checked = await currentBoard(auth, boardId);
                if (checked.response) return sendGateway(res, checked.response);
                if (!checked.board || !allowEdit(checked.board)) return sendError(res, 403, "BOARD_ACCESS_DENIED");
            }
            rewriteScopedStorage(app, req, res, rest, next);
            await closed;
        } finally {
            uploadChecks.delete(req);
            release(boardId, lease);
        }
    }

    return {
        async permissions(auth: BoardIdentity, boardId: string) {
            const current = await currentBoard(auth, boardId);
            if (current.response) {
                const status = current.response.status;
                await current.response.body?.cancel();
                if (status !== 401 && status !== 403 && status !== 404) throw new Error("Canvas board authorization unavailable.");
            }
            if (!current.board) return null;
            const draw = await promptDraw.summary(boardId);
            assertActive(auth);
            return {
                boardId, role: current.board.role, canEdit: allowEdit(current.board),
                canManage: allowMembers(current.board), canConfigureBilling: current.board.canConfigureBilling === true,
                siteAdmin: current.board.siteAdmin === true, promptDraw: draw, expiresAt: auth.expiresAt,
            };
        },
        async handle(req: Request, res: Response, auth: BoardRequest, next: (error?: unknown) => void) {
            try { await dispatch(req, res, auth, next); }
            catch (error) {
                if (error instanceof PromptDrawError) res.status(error.status).json({ error: { code: error.code, message: error.message } });
                else if ((error as { status?: number })?.status === 401) res.set("X-Canvas-Session-Invalid", "1").sendStatus(401);
                else if (error instanceof z.ZodError) sendError(res, 400, "BOARD_INVALID_REQUEST");
                else if ((error as { status?: number })?.status === 409) sendError(res, 409, "BOARD_PROJECT_BUSY");
                else next(error);
            }
        },
        async close() {
            for (const lease of leases.values()) await lease.closing;
        },
    };
}
