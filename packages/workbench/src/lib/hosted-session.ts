export const dashboardOrigin = import.meta.env?.VITE_CANVAS_DASHBOARD_ORIGIN?.trim() ?? "";
export const isHostedCanvas = Boolean(dashboardOrigin);
export const hostedModelKey = "newapi-workspace";

export function isHostedGrokVideo(scriptId: string) {
    return isHostedCanvas && (scriptId === "grok-video-generations" || scriptId === "grok2api-video");
}

type Grant = { token: string; userId: string | number; expiresAt: number };
type HostedBoardPermissions = {
    boardId: string;
    role: "owner" | "manager" | "editor" | "viewer";
    canEdit: boolean;
    canManage: boolean;
    siteAdmin?: boolean;
    canConfigureBilling: boolean;
    promptDraw: { enabled: boolean; revision: string; maxRisk: number };
    expiresAt: number;
};
let boardPermissions: HostedBoardPermissions | undefined;
const permissionListeners = new Set<() => void>();
export function getHostedBoardPermissions() { return boardPermissions; }
export function subscribeHostedPermissions(listener: () => void) {
    permissionListeners.add(listener);
    return () => { permissionListeners.delete(listener); };
}
function updateBoardPermissions(next: HostedBoardPermissions | undefined) {
    boardPermissions = next;
    for (const listener of permissionListeners) listener();
}
const dataRoute = /^\/api\/(?:canvas\/boards(?:\/|$)|gallery\/images\/|hosted\/(?:me|logout)$|(?:storage|assets|storage-inspection)(?:\/|$)|workspace-config$|channels$|archive\/install$)/;
const modelRoute = /^\/v1(?:beta)?\//;
let session: { signal: AbortSignal; request: typeof fetch } | undefined;

export function beginHostedSession(
    dashboardOrigins: readonly string[], onClose: () => void, onBusy?: () => void,
    resolveBoardId?: (userId: string, initial: boolean) => string | undefined,
) {
    if (window.parent === window || !dashboardOrigins.length || dashboardOrigins.some((origin) => new URL(origin).origin !== origin)) {
        throw new Error("CANVAS_PARENT_REQUIRED");
    }

    const lifetime = new AbortController();
    const ready = Promise.withResolvers<string>();
    let nonce: string | undefined;
    let active: Grant | undefined;
    let renewal: ReturnType<typeof setTimeout>;
    let expiry: ReturnType<typeof setTimeout>;
    let handshake: ReturnType<typeof setTimeout>;

    function close() {
        if (lifetime.signal.aborted) return;
        nonce = undefined;
        active = undefined;
        updateBoardPermissions(undefined);
        clearTimeout(renewal);
        clearTimeout(expiry);
        clearTimeout(handshake);
        lifetime.abort();
        ready.reject(lifetime.signal.reason);
        onClose();
    }

    function announceReady() {
        if (!nonce || lifetime.signal.aborted) return;
        for (const origin of dashboardOrigins) {
            window.parent.postMessage({ type: "newapi.canvas.ready", nonce }, origin);
        }
        handshake = setTimeout(announceReady, 3000);
    }

    function askParent() {
        clearTimeout(handshake);
        nonce = crypto.randomUUID();
        announceReady();
    }

    function tryLater(seconds?: number) {
        clearTimeout(handshake);
        nonce = undefined;
        if (!active) onBusy?.();
        const delay = Number.isFinite(seconds) && seconds! > 0 ? Math.min(seconds! * 1000, 2 ** 31 - 1) : 3000;
        handshake = setTimeout(askParent, delay);
    }

    async function requestWithGrant(grant: Grant, input: RequestInfo | URL, init?: RequestInit) {
        const source = input instanceof Request ? input : undefined;
        const url = new URL(source?.url ?? String(input), location.origin);
        if (url.origin !== location.origin || url.username || url.password || !(dataRoute.test(url.pathname) || modelRoute.test(url.pathname))) {
            throw new Error("CANVAS_REQUEST_FORBIDDEN");
        }
        const headers = new Headers(init?.headers ?? source?.headers);
        headers.set("X-Canvas-Session", grant.token);
        const signal = AbortSignal.any([lifetime.signal, init?.signal ?? source?.signal ?? lifetime.signal]);
        const response = await fetch(source ?? url, {
            ...init, headers, signal, credentials: "omit", redirect: "error", cache: "no-store",
        });
        if (response.status === 401 && response.headers.get("X-Canvas-Session-Invalid") === "1" &&
            (!active || active === grant || url.pathname === "/api/hosted/me")) close();
        signal.throwIfAborted();
        return response;
    }

    async function receive(event: MessageEvent) {
        if (event.source !== window.parent || !dashboardOrigins.includes(event.origin) || lifetime.signal.aborted) return;
        const message = event.data;
        if (message?.type === "newapi.canvas.logout") {
            if (active) void fetch("/api/hosted/logout", {
                method: "POST", headers: { "X-Canvas-Session": active.token },
                credentials: "omit", redirect: "error", keepalive: true,
            }).catch(() => undefined);
            close();
            return;
        }
        if (message?.type === "newapi.canvas.busy" && nonce && message.nonce === nonce) {
            tryLater(message.retryAfter);
            return;
        }
        if (message?.type !== "newapi.canvas.grant" || !nonce || nonce !== message.nonce) return;
        clearTimeout(handshake);
        nonce = undefined;
        const { token, userId, expiresAt } = message as Grant;
        if (typeof token !== "string" || !token || !((typeof userId === "number" && Number.isSafeInteger(userId) && userId > 0) || (typeof userId === "string" && userId)) ||
            !Number.isSafeInteger(expiresAt) || expiresAt * 1000 <= Date.now() ||
            (active && (String(active.userId) !== String(userId) || expiresAt <= active.expiresAt))) { close(); return; }
        const grant = { token, userId, expiresAt };
        try {
            const boardId = resolveBoardId?.(String(userId), !active);
            const response = await requestWithGrant(grant, "/api/hosted/me" + (boardId ? "?board=" + encodeURIComponent(boardId) : ""));
            if (response.status === 429 || response.status >= 500) {
                await response.body?.cancel();
                tryLater(Number(response.headers.get("retry-after")));
                return;
            }
            if (!response.ok && !(boardId && response.status === 403)) { close(); return; }
            const user = await response.json();
            const remaining = expiresAt * 1000 - Date.now();
            if (String(user?.userId) !== String(userId) || remaining <= 0) { close(); return; }
            if (user.boardAccess && (user.boardAccess.boardId !== boardId || user.boardAccess.expiresAt !== expiresAt)) {
                close();
                return;
            }
            lifetime.signal.throwIfAborted();
            active = grant;
            updateBoardPermissions(user.boardAccess ?? undefined);
            clearTimeout(renewal);
            clearTimeout(expiry);
            renewal = setTimeout(askParent, remaining * 0.8);
            expiry = setTimeout(close, remaining);
            ready.resolve(String(userId));
        } catch {
            if (!lifetime.signal.aborted) tryLater();
        }
    }

    session = {
        signal: lifetime.signal,
        request(input, init) {
            if (!active || active.expiresAt * 1000 <= Date.now()) {
                close();
                return Promise.reject(lifetime.signal.reason);
            }
            return requestWithGrant(active, input, init);
        },
    };
    window.addEventListener("message", (event) => void receive(event), { signal: lifetime.signal });
    window.addEventListener("pagehide", close, { once: true, signal: lifetime.signal });
    askParent();
    return { ready: ready.promise, signal: lifetime.signal, close };
}

export function fetchHosted(input: RequestInfo | URL, init?: RequestInit) {
    if (!session) return Promise.reject(new Error("CANVAS_SESSION_REQUIRED"));
    return session.request(input, init);
}

export function fetchHostedModel(input: RequestInfo | URL, init?: RequestInit) {
    const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
    if (!modelRoute.test(url.pathname)) return Promise.reject(new Error("CANVAS_MODEL_ROUTE_FORBIDDEN"));
    return fetchHosted(input, init);
}

export function hostedSessionSignal() {
    return session?.signal;
}
