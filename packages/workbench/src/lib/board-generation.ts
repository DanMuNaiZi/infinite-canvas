import { fetchHosted } from "@workbench/lib/hosted-session";
import { acceptBoardImageVersion, boardEndpoint, boardData } from "@workbench/lib/shared-boards";

export function readBoardGeneration(board: string, request: string, signal?: AbortSignal) {
    return boardData<BoardGeneration>(boardEndpoint(board) + "/generations/" + encodeURIComponent(request), { signal });
}

export type BoardGeneration = {
    requestId: string;
    status: "submitted" | "settled" | "released" | "reconcile_required" | "confirmation_required";
    source?: "wallet" | "subscription" | "infinite_canvas";
    quota?: number;
    result?: unknown;
    documentBefore?: string;
    documentAfter?: string;
    actorId?: number;
    model?: string;
    createdAt?: number;
    canCharge?: boolean;
    reservedQuota?: number;
};
export type BoardPaymentQuote = { source: "wallet" | "subscription"; max_quota: number; confirmation: string };
const listeners = new Set<() => void>();
const pending = new Map<string, BoardPaymentQuote & { resolve: (allow: boolean) => void }>();
let quotes: readonly [string, BoardPaymentQuote][] = [];

function emit() {
    quotes = [...pending.entries()];
    for (const listener of listeners) listener();
}

export const getBoardPaymentQuotes = () => quotes;
export function subscribeBoardPaymentQuotes(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
export function answerBoardQuote(id: string, allow: boolean) { pending.get(id)?.resolve(allow); }

function approveQuote(id: string, quote: BoardPaymentQuote, signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<boolean>((resolve) => {
        const finish = (allow: boolean) => {
            pending.delete(id);
            signal.removeEventListener("abort", abort);
            emit();
            resolve(allow);
        };
        const abort = () => finish(false);
        signal.addEventListener("abort", abort, { once: true });
        pending.set(id, { ...quote, resolve: finish });
        emit();
    });
}

export async function requestBoardImage(board: string, input: RequestInfo | URL, init?: RequestInit) {
    const urlInput = input instanceof Request ? input : new URL(input, location.origin);
    const browserRequest = new Request(urlInput, init);
    const url = new URL(browserRequest.url);
    if (url.origin !== location.origin || !/^\/v1\/images\/(generations|edits)$/.test(url.pathname) || browserRequest.method !== "POST" || url.search) {
        return new Response(JSON.stringify({ error: { message: "共享画板的生图专包支持同步文生图和图片编辑。" } }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    const signal = browserRequest.signal;
    const requestId = crypto.randomUUID();
    const path = boardEndpoint(board) + url.pathname;
    const body = await browserRequest.blob();
    const headers = new Headers();
    for (const name of ["Content-Type", "X-Canvas-Image-Target"]) {
        const value = browserRequest.headers.get(name);
        if (value) headers.set(name, value);
    }
    headers.set("Idempotency-Key", requestId);

    async function submit() {
        try {
            return await fetchHosted(path, { method: "POST", headers, body, signal });
        } catch (error) {
            signal.throwIfAborted();
            const state = await fetchHosted(boardEndpoint(board) + "/generations/" + encodeURIComponent(requestId), { signal });
            if (!state.ok) throw error;
            const { data } = await state.json() as { data: BoardGeneration };
            if (data.status === "settled" && data.result) {
                acceptBoardImageVersion(data.documentBefore, data.documentAfter);
                return Response.json(data.result);
            }
            throw new Error("本次生图提交状态已记录，请在生图历史中查看结果。", { cause: error });
        }
    }

    let response = await submit();
    while (response.status === 402) {
        const quote = (await response.clone().json().catch(() => null))?.error;
        if (quote?.code !== "CANVAS_PAYMENT_CONFIRMATION_REQUIRED" || !["wallet", "subscription"].includes(quote.source) ||
            !Number.isSafeInteger(quote.max_quota) || quote.max_quota < 0 || typeof quote.confirmation !== "string" || !quote.confirmation ||
            headers.get("X-Canvas-Payment-Confirmation") === quote.confirmation) return response;
        await response.body?.cancel();
        if (!await approveQuote(requestId, quote, signal)) {
            signal.throwIfAborted();
            return new Response(JSON.stringify({ error: { message: "本次生图已取消，未进行常规扣费。" } }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        headers.set("X-Canvas-Payment-Confirmation", quote.confirmation);
        response = await submit();
    }
    if (response.ok) acceptBoardImageVersion(response.headers.get("X-Canvas-Document-Before"), response.headers.get("X-Canvas-Document-After"));
    return response;
}
