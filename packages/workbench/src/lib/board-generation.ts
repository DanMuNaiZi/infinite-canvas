import { toast } from "sonner";
import { boardPaymentPreferenceSchema, type BoardPaymentPreference } from "@infinite-canvas/shared/model-http";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { fetchHosted, hostedSessionSignal } from "@workbench/lib/hosted-session";
import { acceptBoardImageVersion, boardEndpoint, boardData, boardJson, hostedBoardActor, hostedBoardScope } from "@workbench/lib/shared-boards";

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
type PaymentChoice = "cancel" | "once" | "remember";
export type BoardPaymentPrompt = {
    id: string;
    source: "wallet" | "subscription";
    maxQuota: number;
    mode: BoardPaymentPreference["mode"] | undefined;
    requoted: boolean;
    answer: (choice: PaymentChoice) => void;
};
const listeners = new Set<() => void>();
let prompt: BoardPaymentPrompt | undefined;
let paymentTurn = Promise.resolve();

export async function readPaymentPreference(board: string, signal: AbortSignal) {
    return boardPaymentPreferenceSchema.parse(await boardData(boardEndpoint(board) + "/payment-preference", { signal }));
}

export function savePaymentPreference(board: string, input: { mode: "remind" } | { mode: "remind" | "automatic"; requestId: string; revision: string | null }) {
    return boardData<BoardPaymentPreference>(boardEndpoint(board) + "/payment-preference", boardJson("PUT", input));
}

export const getBoardPaymentPrompt = () => prompt;
export function subscribeBoardPaymentQuotes(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

async function approveQuote(quote: Omit<BoardPaymentPrompt, "answer">, signal: AbortSignal) {
    signal.throwIfAborted();
    const decision = Promise.withResolvers<PaymentChoice>();
    const abort = () => decision.resolve("cancel");
    signal.addEventListener("abort", abort, { once: true });
    prompt = { ...quote, answer: decision.resolve };
    try {
        for (const listener of listeners) listener();
        return await decision.promise;
    } finally {
        signal.removeEventListener("abort", abort);
        prompt = undefined;
        for (const listener of listeners) listener();
    }
}

export async function requestBoardImage(board: string, input: RequestInfo | URL, init?: RequestInit) {
    const urlInput = input instanceof Request ? input : new URL(input, location.origin);
    const browserRequest = new Request(urlInput, init);
    const url = new URL(browserRequest.url);
    if (url.origin !== location.origin || !/^\/v1\/images\/(generations|edits)$/.test(url.pathname) || browserRequest.method !== "POST" || url.search) {
        return Response.json({ error: { message: "共享画板支持同步文生图和图片编辑。" } }, { status: 400 });
    }
    const actor = hostedBoardActor();
    const session = hostedSessionSignal();
    const signal = session ? AbortSignal.any([browserRequest.signal, session]) : browserRequest.signal;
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
        if (response.headers.get("X-Canvas-Request-ID") !== requestId || quote?.code !== "CANVAS_PAYMENT_CONFIRMATION_REQUIRED" ||
            !["wallet", "subscription"].includes(quote.source) || !Number.isSafeInteger(quote.max_quota) || quote.max_quota <= 0 ||
            typeof quote.confirmation !== "string" || !quote.confirmation ||
            headers.get("X-Canvas-Payment-Confirmation") === quote.confirmation) return response;
        await response.body?.cancel();

        // Batch requests wait for the first paid receipt before applying the user's choice.
        const previous = paymentTurn;
        const turn = Promise.withResolvers<void>();
        paymentTurn = turn.promise;
        await previous;
        try {
            const preference = await readPaymentPreference(board, signal).catch(() => undefined);
            signal.throwIfAborted();
            const requoted = headers.has("X-Canvas-Payment-Confirmation");
            const automatic = preference?.mode === "automatic" && !requoted;
            const choice = automatic ? "once" : await approveQuote({
                id: requestId, source: quote.source, maxQuota: quote.max_quota, mode: preference?.mode, requoted,
            }, signal);
            signal.throwIfAborted();
            if (choice === "cancel" || !actor || actor !== hostedBoardActor() || board !== hostedBoardScope()) {
                return Response.json({ error: { message: "本次生图已取消，未进行个人扣费。" } }, { status: 400 });
            }
            const saveChoice = preference && (preference.mode === "first" || choice === "remember");
            if (!saveChoice) turn.resolve();
            if (automatic) headers.set("X-Canvas-Automatic-Payment", preference.revision);
            else headers.delete("X-Canvas-Automatic-Payment");
            headers.set("X-Canvas-Payment-Confirmation", quote.confirmation);
            response = await submit();
            if (saveChoice && response.ok && !signal.aborted && actor === hostedBoardActor() && board === hostedBoardScope()) {
                try {
                    await savePaymentPreference(board, {
                        mode: choice === "remember" ? "automatic" : "remind", requestId, revision: preference.revision,
                    });
                } catch {
                    toast.warning("生图已完成，付费提醒设置保存失败。请在「生图额度与历史」中核对。", workbenchMessageOptions.warning);
                }
            }
        } finally {
            turn.resolve();
        }
    }
    if (response.ok) acceptBoardImageVersion(response.headers.get("X-Canvas-Document-Before"), response.headers.get("X-Canvas-Document-After"));
    return response;
}
