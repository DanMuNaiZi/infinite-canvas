import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createBoardImageBatch, getBoardPaymentPrompt, requestBoardImage, subscribeBoardPaymentQuotes, type BoardImageBatch, type BoardPaymentPrompt } from "../src/lib/board-generation";
import { beginHostedSession } from "../src/lib/hosted-session";
import { setHostedBoardScope } from "../src/lib/shared-boards";
import { canonicalHostedChannels, createHostedChannels, listHostedModelCatalog } from "../src/services/channels/hosted";

const origin = "https://canvas.example";
const dashboard = "https://dashboard.example";
const board = "board-a";
type ModelCall = { headers: Headers; body: Blob };
type Preference = { mode: "first" | "remind" | "automatic"; revision: string | null };

async function fixture(
    t: TestContext,
    generate: (call: ModelCall) => Response | Promise<Response>,
    preference: Preference = { mode: "first", revision: null },
    modelResponse?: (path: string) => Response | undefined,
) {
    const iframe = new EventTarget();
    const parent = {
        postMessage(message: { nonce: string }) {
            const grant = { type: "newapi.canvas.grant", nonce: message.nonce, token: "fixture", userId: 7, expiresAt: Math.floor(Date.now() / 1000) + 60 };
            queueMicrotask(() => iframe.dispatchEvent(Object.assign(new Event("message"), { source: parent, origin: dashboard, data: grant })));
        },
    };
    for (const [key, value] of Object.entries({ window: Object.assign(iframe, { parent }), location: { origin } })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, key, previous);
            else Reflect.deleteProperty(globalThis, key);
        });
    }
    const calls: ModelCall[] = [];
    const preferenceWrites: unknown[] = [];
    const modelPaths: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
        const target = new URL(input, origin);
        if (target.pathname === "/api/hosted/me") return Response.json({ userId: 7 });
        if (target.pathname === "/api/channels") {
            const [channel] = canonicalHostedChannels();
            channel.groups[0].models = [{ name: "private-image", capability: "image" }];
            return Response.json({ channels: [channel] });
        }
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("X-Canvas-Session"), "fixture");
        assert.equal(headers.has("Authorization"), false);
        if (target.pathname.endsWith("/payment-preference")) {
            if (init?.method === "PUT") {
                const update = JSON.parse(String(init.body));
                preferenceWrites.push(update);
                preference = { mode: update.mode, revision: crypto.randomUUID() };
            }
            return Response.json({ data: preference });
        }

        if (target.pathname.endsWith("/v1/models")) {
            modelPaths.push(target.pathname);
            const customResponse = modelResponse?.(target.pathname);
            if (customResponse) return customResponse;
            return Response.json({ object: "list", data: [{ id: target.pathname === "/v1/models" ? "private-image" : "shared-image" }] });
        }
        assert.match(target.pathname, /^\/api\/canvas\/boards\/board-a\/v1\/images\/(generations|edits)$/);
        assert.ok(init?.body instanceof Blob);
        const call = { headers, body: init.body };
        calls.push(call);
        return generate(call);
    });
    const hosted = beginHostedSession([dashboard], () => {});
    t.after(() => { hosted.close(); setHostedBoardScope(undefined, undefined); });
    assert.equal(await hosted.ready, "7");
    setHostedBoardScope(board, "7");
    return { calls, preferenceWrites, modelPaths, hosted };
}

test("共享画板一键配置合并普通模型与安全图片模型", async (t) => {
    await fixture(t, () => success(), { mode: "first", revision: null }, (path) => path === "/v1/models"
        ? Response.json({ data: [
            { id: "private-text", supported_endpoint_types: ["openai"] },
            { id: "private-video", supported_endpoint_types: ["openai-video"] },
        ] })
        : Response.json({ data: [{ id: "shared-image" }] }));

    const catalog = await listHostedModelCatalog(board);
    assert.deepEqual(catalog.names, ["private-text", "private-video", "shared-image"]);
    assert.equal(catalog.capabilities.get("private-text"), "text");
    assert.equal(catalog.capabilities.get("private-video"), "video");
    assert.equal(catalog.capabilities.get("shared-image"), "image");
});

test("共享画板一键配置允许任一模型接口暂时失败", async (t) => {
    await t.test("普通模型接口失败时保留安全图片模型", async (t) => {
        await fixture(t, () => success(), { mode: "first", revision: null }, (path) => path === "/v1/models"
            ? new Response(null, { status: 401 })
            : Response.json({ data: [{ id: "shared-image" }] }));
        const catalog = await listHostedModelCatalog(board);
        assert.deepEqual(catalog.names, ["shared-image"]);
        assert.equal(catalog.capabilities.get("shared-image"), "image");
    });

    await t.test("安全图片接口失败时保留普通模型", async (t) => {
        await fixture(t, () => success(), { mode: "first", revision: null }, (path) => path === "/v1/models"
            ? Response.json({ data: [{ id: "private-text", supported_endpoint_types: ["openai"] }] })
            : new Response(null, { status: 503 }));
        const catalog = await listHostedModelCatalog(board);
        assert.deepEqual(catalog.names, ["private-text"]);
        assert.equal(catalog.capabilities.get("private-text"), "text");
    });
});

function quote(call: ModelCall, values: { source?: "wallet" | "subscription"; max_quota?: number; confirmation?: string } = {}) {
    return Response.json({ error: {
        code: "CANVAS_PAYMENT_CONFIRMATION_REQUIRED", source: "wallet", max_quota: 300,
        confirmation: "quote-" + call.headers.get("Idempotency-Key"), ...values,
    } }, { status: 402, headers: { "X-Canvas-Request-ID": call.headers.get("Idempotency-Key")! } });
}

function nextPrompt(previous?: BoardPaymentPrompt) {
    return new Promise<BoardPaymentPrompt>((resolve) => {
        const current = getBoardPaymentPrompt();
        if (current && current !== previous) { resolve(current); return; }
        const unsubscribe = subscribeBoardPaymentQuotes(() => {
            const pending = getBoardPaymentPrompt();
            if (pending && pending !== previous) { unsubscribe(); resolve(pending); }
        });
    });
}

function request(slot: string, batch?: BoardImageBatch, signal?: AbortSignal) {
    return requestBoardImage(board, origin + "/v1/images/generations", {
        method: "POST", body: JSON.stringify({ model: "fixture", n: 1 }), signal,
        headers: { "Content-Type": "application/json", "X-Canvas-Image-Target": JSON.stringify([board, "node-a", slot]) },
    }, batch);
}

const success = () => Response.json({ data: [{ url: "/api/canvas/boards/board-a/assets/images/fixture" }] });

test("共享画板隔离模型列表，multipart 重报保持请求身份，上游 401 保留登录", async (t) => {
    let unauthorized = false;
    const state = await fixture(t, (call) => {
        if (unauthorized) return Response.json({ error: { message: "Provider rejected its credentials" } }, { status: 401 });
        const confirmation = call.headers.get("X-Canvas-Payment-Confirmation");
        if (!confirmation) return quote(call, { confirmation: "original" });
        if (confirmation === "original") return quote(call, { source: "subscription", max_quota: 350, confirmation: "revised" });
        assert.equal(confirmation, "revised");
        return success();
    });
    const boardChannels = createHostedChannels(board);
    const [boardChannel] = await boardChannels.load() ?? [];
    assert.deepEqual(boardChannel.groups[0].models, []);
    assert.deepEqual(await boardChannels.listModels(boardChannel, boardChannel.groups[0], "openai"), ["shared-image"]);
    boardChannel.groups[0].models.push({ name: "shared-image", capability: "image" });
    await boardChannels.save([boardChannel]);
    const personalChannels = createHostedChannels();
    const [personalChannel] = await personalChannels.load() ?? [];
    assert.deepEqual(personalChannel.groups[0].models, [{ name: "private-image", capability: "image" }]);
    assert.deepEqual(await personalChannels.listModels(personalChannel, personalChannel.groups[0], "openai"), ["private-image"]);
    assert.deepEqual(state.modelPaths, ["/api/canvas/boards/board-a/v1/models", "/v1/models"]);
    const form = new FormData();
    form.set("model", "fixture");
    form.set("image", new Blob(["fixture-image"], { type: "image/png" }), "ref.png");
    const requested = requestBoardImage(board, origin + "/v1/images/edits", { method: "POST", body: form, headers: { Authorization: "caller-credential" } });
    const first = await nextPrompt();
    assert.equal(first.maxQuota, 300);
    first.answer("once");
    const revised = await nextPrompt(first);
    assert.equal(revised.id, first.id);
    assert.equal(revised.source, "subscription");
    assert.equal(revised.maxQuota, 350);
    assert.equal(revised.requoted, true);
    revised.answer("once");
    assert.equal((await requested).status, 200);
    assert.equal(state.calls.length, 3);
    const firstBytes = Buffer.from(await state.calls[0].body.arrayBuffer());
    for (const call of state.calls) {
        assert.equal(call.headers.get("Idempotency-Key"), first.id);
        assert.match(call.headers.get("Content-Type")!, /^multipart\/form-data; boundary=/);
        assert.equal(call.headers.get("Content-Type"), state.calls[0].headers.get("Content-Type"));
        assert.deepEqual(Buffer.from(await call.body.arrayBuffer()), firstBytes);
    }
    unauthorized = true;
    assert.equal((await request("unauthorized")).status, 401);
    assert.equal(state.hosted.signal.aborted, false);
});

test("批量三图确认总额后立即并发，逐张幂等且仅结算成功后保存提醒", async (t) => {
    const responses = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
    const allQuoted = Promise.withResolvers<void>();
    const allSubmitted = Promise.withResolvers<void>();
    let quoted = 0;
    let submitted = 0;
    const state = await fixture(t, (call) => {
        if (!call.headers.has("X-Canvas-Payment-Confirmation")) {
            if (++quoted === 3) allQuoted.resolve();
            return quote(call);
        }
        const pending = responses[submitted++];
        if (submitted === 3) allSubmitted.resolve();
        return pending.promise;
    });
    const batch = createBoardImageBatch(board, "node-a", ["a", "b", "c"]);
    const requested = ["a", "b", "c"].map((slot) => request(slot, batch));
    const prompt = await nextPrompt();
    await allQuoted.promise;
    assert.equal(prompt.imageCount, 3);
    assert.equal(prompt.maxQuota, 900);
    prompt.answer("remember");
    await allSubmitted.promise;
    assert.equal(state.preferenceWrites.length, 0);
    const ids = state.calls.slice(0, 3).map((call) => call.headers.get("Idempotency-Key"));
    assert.equal(new Set(ids).size, 3);
    for (const call of state.calls.slice(3)) {
        assert.ok(ids.includes(call.headers.get("Idempotency-Key")));
        assert.equal(call.headers.get("X-Canvas-Payment-Confirmation"), "quote-" + call.headers.get("Idempotency-Key"));
    }
    responses[0].resolve(Response.json({ error: { message: "Upstream failed" } }, { status: 503 }));
    responses[1].resolve(success());
    responses[2].resolve(success());
    assert.deepEqual((await Promise.all(requested)).map((response) => response.status), [503, 200, 200]);
    assert.equal(state.preferenceWrites.length, 1);
    assert.equal((state.preferenceWrites[0] as { mode: string }).mode, "automatic");
});

test("取消批次后其他图片不再弹窗或重提，新批次仍需确认", async (t) => {
    const state = await fixture(t, (call) => call.headers.has("X-Canvas-Payment-Confirmation") ? success() : quote(call));
    const batch = createBoardImageBatch(board, "node-a", ["a", "b", "c"]);
    const requested = ["a", "b", "c"].map((slot) => request(slot, batch));
    (await nextPrompt()).answer("cancel");
    assert.deepEqual((await Promise.all(requested)).map((response) => response.status), [400, 400, 400]);
    assert.equal(state.calls.length, 3);
    assert.equal(getBoardPaymentPrompt(), undefined);
    assert.equal(state.preferenceWrites.length, 0);
    const another = request("d", createBoardImageBatch(board, "node-a", ["d"]));
    const next = await nextPrompt();
    assert.equal(next.imageCount, 1);
    next.answer("once");
    assert.equal((await another).status, 200);
});

test("批次授权按付款来源和单张上限约束，涨价及重新报价需再次确认", async (t) => {
    const state = await fixture(t, (call) => {
        const slot = JSON.parse(call.headers.get("X-Canvas-Image-Target")!)[2];
        const confirmation = call.headers.get("X-Canvas-Payment-Confirmation");
        if (slot === "c") return confirmation ? success() : quote(call, { source: "subscription" });
        if (slot === "b") return confirmation ? success() : quote(call, { max_quota: 400 });
        if (!confirmation) return quote(call);
        if (confirmation.startsWith("quote-")) return quote(call, { confirmation: "updated" });
        return success();
    }, { mode: "remind", revision: crypto.randomUUID() });
    const batch = createBoardImageBatch(board, "node-a", ["a", "b", "c"]);
    const first = request("a", batch);
    const initial = await nextPrompt();
    assert.equal(initial.maxQuota, 900);
    initial.answer("once");
    const revised = await nextPrompt(initial);
    assert.equal(revised.requoted, true);
    assert.equal(revised.imageCount, 1);
    revised.answer("once");
    assert.equal((await first).status, 200);
    for (const [slot, source, amount] of [["b", "wallet", 400], ["c", "subscription", 300]] as const) {
        const pending = request(slot, batch);
        const prompt = await nextPrompt();
        assert.equal(prompt.source, source);
        assert.equal(prompt.maxQuota, amount);
        assert.equal(prompt.imageCount, 1);
        prompt.answer("once");
        assert.equal((await pending).status, 200);
    }
    assert.equal(state.preferenceWrites.length, 0);
});

test("批次总额超出安全整数时逐张确认，无法静默授权整批", async (t) => {
    const state = await fixture(t, (call) => call.headers.has("X-Canvas-Payment-Confirmation") ? success() : quote(call, { max_quota: Number.MAX_SAFE_INTEGER }), { mode: "remind", revision: crypto.randomUUID() });
    const batch = createBoardImageBatch(board, "node-a", ["a", "b"]);
    for (const slot of ["a", "b"]) {
        const pending = request(slot, batch);
        const prompt = await nextPrompt();
        assert.equal(prompt.imageCount, 1);
        assert.equal(prompt.maxQuota, Number.MAX_SAFE_INTEGER);
        prompt.answer("once");
        assert.equal((await pending).status, 200);
    }
    assert.equal(state.calls.length, 4);
});

test("切换账号或画板后已展示的确认不能重新提交", async (t) => {
    for (const [nextBoard, nextActor] of [[board, "8"], ["board-b", "7"]]) {
        await t.test(nextBoard + "-" + nextActor, async (t) => {
            const state = await fixture(t, (call) => quote(call));
            const pending = request("a", createBoardImageBatch(board, "node-a", ["a"]));
            const prompt = await nextPrompt();
            setHostedBoardScope(nextBoard, nextActor);
            prompt.answer("once");
            assert.equal((await pending).status, 400);
            assert.equal(state.calls.length, 1);
        });
    }
});

test("中止首图确认会取消同批授权，后续图不再弹窗", async (t) => {
    const state = await fixture(t, (call) => quote(call));
    const batch = createBoardImageBatch(board, "node-a", ["a", "b"]);
    const controller = new AbortController();
    const first = request("a", batch, controller.signal);
    const rejected = assert.rejects(first, { name: "AbortError" });
    await nextPrompt();
    controller.abort();
    await rejected;
    assert.equal((await request("b", batch)).status, 400);
    assert.equal(state.calls.length, 2);
    assert.equal(getBoardPaymentPrompt(), undefined);
});

test("批次授权不跨槽位或跨新批次复用", async (t) => {
    const state = await fixture(t, (call) => call.headers.has("X-Canvas-Payment-Confirmation") ? success() : quote(call));
    const batch = createBoardImageBatch(board, "node-a", ["a"]);
    const first = request("a", batch);
    const firstPrompt = await nextPrompt();
    firstPrompt.answer("once");
    assert.equal((await first).status, 200);

    const duplicateSlot = request("a", batch);
    const duplicatePrompt = await nextPrompt(firstPrompt);
    assert.equal(duplicatePrompt.imageCount, 1);
    duplicatePrompt.answer("once");
    assert.equal((await duplicateSlot).status, 200);

    const separateBatch = request("a", createBoardImageBatch(board, "node-a", ["a"]));
    const separatePrompt = await nextPrompt(duplicatePrompt);
    assert.equal(separatePrompt.imageCount, 1);
    separatePrompt.answer("once");
    assert.equal((await separateBatch).status, 200);
    assert.equal(state.calls.length, 6);
});
