import { createParser } from "eventsource-parser";
import { fetchHosted, hostedSessionSignal } from "./hosted-session";
import type { openLocalSocket } from "./local-socket";

export const openHostedEvents: typeof openLocalSocket = (path, onMessage, onClose) => {
    const controller = new AbortController();
    const session = hostedSessionSignal()!;
    const signal = AbortSignal.any([controller.signal, session]);
    let retry: ReturnType<typeof setTimeout>;
    signal.addEventListener("abort", () => clearTimeout(retry), { once: true });
    async function connect() {
        try {
            const response = await fetchHosted(path, { signal, headers: { Accept: "text/event-stream" } });
            if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("STORAGE_UNAVAILABLE");
            const decoder = new TextDecoder();
            const parser = createParser({ onEvent: ({ data }) => {
                const message = JSON.parse(data);
                onMessage(message.type, message.data);
            } });
            const reader = response.body.getReader();
            try {
                while (!signal.aborted) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    parser.feed(decoder.decode(value, { stream: true }));
                }
            } finally {
                await reader.cancel().catch(() => undefined);
                reader.releaseLock();
            }
        } catch {
            if (!signal.aborted && !path.startsWith("/api/canvas/boards/")) onClose();
        }
        if (!signal.aborted) {
            if (path.startsWith("/api/canvas/boards/")) onClose();
            retry = setTimeout(connect, 3000);
        }
    }
    void connect();
    return () => controller.abort();
};
