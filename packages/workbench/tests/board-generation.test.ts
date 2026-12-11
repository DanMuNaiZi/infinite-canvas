import assert from "node:assert/strict";
import { test } from "node:test";
import { answerBoardQuote, getBoardPaymentQuotes, requestBoardImage, subscribeBoardPaymentQuotes } from "../src/lib/board-generation";
import { beginHostedSession } from "../src/lib/hosted-session";
import { canonicalHostedChannels, createHostedChannels } from "../src/services/channels/hosted";

test("共享画板独立读取模型，确认个人扣费后使用原请求 ID 和 multipart 正文", async (t) => {
    const origin = "https://canvas.example";
    const dashboard = "https://dashboard.example";
    const iframe = new EventTarget();
    const parent = {
        postMessage(message: { nonce: string }) {
            const grant = { type: "newapi.canvas.grant", nonce: message.nonce, token: "fixture", userId: 7, expiresAt: Math.floor(Date.now() / 1000) + 60 };
            queueMicrotask(() => iframe.dispatchEvent(Object.assign(new Event("message"), { source: parent, origin: dashboard, data: grant })));
        },
    };
    const globals = { window: Object.assign(iframe, { parent }), location: { origin } };
    for (const [key, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, key, previous);
            else Reflect.deleteProperty(globalThis, key);
        });
    }
    const calls: { headers: Headers; body: Buffer }[] = [];
    const modelPaths: string[] = [];
    const privateModels = [{ name: "private-image", capability: "image" as const }];
    let failWithUnauthorized = false;
    t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
        const target = new URL(input, origin);
        if (target.pathname === "/api/hosted/me") return Response.json({ userId: 7 });
        if (target.pathname === "/api/channels") {
            assert.equal(init?.method, undefined);
            const [channel] = canonicalHostedChannels();
            channel.groups[0].models = privateModels;
            return Response.json({ channels: [channel] });
        }
        if (target.pathname.endsWith("/v1/models")) {
            const headers = new Headers(init?.headers);
            assert.equal(headers.get("X-Canvas-Session"), "fixture");
            assert.equal(headers.has("Authorization"), false);
            modelPaths.push(target.pathname);
            const id = target.pathname === "/v1/models" ? "private-image" : "shared-image";
            return Response.json({ object: "list", data: [{ id }] });
        }
        assert.equal(target.pathname, "/api/canvas/boards/board-a/v1/images/edits");
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("X-Canvas-Session"), "fixture");
        assert.equal(headers.has("Authorization"), false);
        assert.ok(init?.body instanceof Blob);
        calls.push({ headers, body: Buffer.from(await init.body.arrayBuffer()) });
        if (failWithUnauthorized) {
            return Response.json({ error: { message: "Provider rejected its credentials" } }, {
                status: 401, headers: { "X-Canvas-Request-ID": headers.get("Idempotency-Key") ?? "" },
            });
        }
        if (!headers.has("X-Canvas-Payment-Confirmation")) {
            return Response.json({ error: { code: "CANVAS_PAYMENT_CONFIRMATION_REQUIRED", source: "wallet", max_quota: 300, confirmation: "fixture-consent" } }, { status: 402 });
        }
        if (headers.get("X-Canvas-Payment-Confirmation") === "fixture-consent") {
            return Response.json({ error: { code: "CANVAS_PAYMENT_CONFIRMATION_REQUIRED", source: "subscription", max_quota: 350, confirmation: "updated-consent" } }, { status: 402 });
        }
        assert.equal(headers.get("X-Canvas-Payment-Confirmation"), "updated-consent");
        return Response.json({ data: [{ url: "/api/canvas/boards/board-a/assets/images/fixture" }] });
    });
    const hosted = beginHostedSession([dashboard], () => {});
    t.after(() => hosted.close());
    assert.equal(await hosted.ready, "7");

    const boardChannels = createHostedChannels("board-a");
    const [boardChannel] = await boardChannels.load() ?? [];
    assert.deepEqual(boardChannel.groups[0].models, []);
    assert.deepEqual(await boardChannels.listModels(boardChannel, boardChannel.groups[0], "openai"), ["shared-image"]);
    boardChannel.groups[0].models.push({ name: "shared-image", capability: "image" });
    await boardChannels.save([boardChannel]);
    const personalChannels = createHostedChannels();
    const [personalChannel] = await personalChannels.load() ?? [];
    assert.deepEqual(personalChannel.groups[0].models, privateModels);
    assert.deepEqual(await personalChannels.listModels(personalChannel, personalChannel.groups[0], "openai"), ["private-image"]);
    assert.deepEqual(modelPaths, ["/api/canvas/boards/board-a/v1/models", "/v1/models"]);

    const form = new FormData();
    form.set("model", "fixture");
    form.set("image", new Blob(["fixture-image"], { type: "image/png" }), "ref.png");
    const options = { method: "POST", body: form, headers: { Authorization: "caller-credential" } };
    const requested = () => requestBoardImage("board-a", origin + "/v1/images/edits", options);
    const nextQuote = () => new Promise<ReturnType<typeof getBoardPaymentQuotes>[number]>((resolve) => {
        const unsubscribe = subscribeBoardPaymentQuotes(() => {
            const quote = getBoardPaymentQuotes()[0];
            if (quote) { unsubscribe(); resolve(quote); }
        });
    });

    const cancelPrompt = nextQuote();
    const canceled = requested();
    const [cancelId, cancelledQuote] = await cancelPrompt;
    assert.equal(cancelledQuote.max_quota, 300);
    assert.equal(calls.length, 1);
    answerBoardQuote(cancelId, false);
    assert.equal((await canceled).status, 400);
    assert.equal(calls.length, 1);

    const approvePrompt = nextQuote();
    const approved = requested();
    const [approveId] = await approvePrompt;
    assert.notEqual(approveId, cancelId);
    assert.equal(calls.length, 2);
    const revisedPrompt = nextQuote();
    answerBoardQuote(approveId, true);
    const revised = await Promise.race([revisedPrompt, approved]);
    assert.ok(Array.isArray(revised), "a revised quote must prompt for approval again");
    assert.equal(revised[0], approveId);
    assert.deepEqual({ source: revised[1].source, max_quota: revised[1].max_quota }, { source: "subscription", max_quota: 350 });
    assert.equal(calls.length, 3);
    answerBoardQuote(approveId, true);
    assert.equal((await approved).status, 200);
    assert.equal(calls.length, 4);
    assert.equal(calls[1].headers.get("Idempotency-Key"), approveId);
    assert.equal(calls[2].headers.get("Idempotency-Key"), approveId);
    assert.equal(calls[3].headers.get("Idempotency-Key"), approveId);
    assert.match(calls[1].headers.get("Content-Type") ?? "", /^multipart\/form-data; boundary=/);
    assert.equal(calls[2].headers.get("Content-Type"), calls[1].headers.get("Content-Type"));
    assert.deepEqual(calls[2].body, calls[1].body);
    assert.deepEqual(calls[3].body, calls[1].body);

    failWithUnauthorized = true;
    assert.equal((await requested()).status, 401);
    assert.equal(hosted.signal.aborted, false, "a provider authentication error leaves the user's login active");
});
