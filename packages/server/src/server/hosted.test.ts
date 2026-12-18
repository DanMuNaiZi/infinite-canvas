import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeArchiveInstall, encodeArchiveInstall } from "@infinite-canvas/shared/work-archive";
import { createHostedCanvasApp } from "./hosted.js";

const canvasOrigin = "https://canvas.example.test";
const dashboardOrigin = "https://dashboard.example.test";
const mainDashboardOrigin = "https://production.example.test";

async function listen(handler: RequestListener) {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return {
        base: "http://127.0.0.1:" + address.port,
        close: () => new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
        }),
    };
}

test("hosted Canvas isolates account data and relays models using its own grant", async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "canvas-hosted-"));
    const webRoot = path.join(root, "web");
    const dataDir = path.join(root, "data");
    const servers: Array<() => Promise<void>> = [];
    await mkdir(webRoot);
    await writeFile(path.join(webRoot, "index.html"), "canvas web");
    await mkdir(path.join(webRoot, "assets"));
    await writeFile(path.join(webRoot, "assets", "workbench-aB12_xZ9.js"), "/* public application code */");
    const issuedFormat = "canvas_grant_header.payload.signature";
    const ingressSecret = "canvas-test-ingress-only-12345678901234567890";
    const grants = new Map<string, number>([["alice", 7], ["alice-second", 7], ["bob", 22], ["expired", 22], [issuedFormat, 7]]);
    let upstreamStream: ServerResponse | undefined;
    let busy = false;
    let linkedImageRequests = 0;
    const linkedImageURL = "https://images.example.test/fixture.png";
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7uoAAAAASUVORK5CYII=", "base64");
    const gateway = await listen((req, res) => {
        const authorization = req.headers.authorization ?? "";
        if (req.url === "/api/canvas/introspect" && req.method === "POST") {
            if (busy) return void res.writeHead(429, { "Retry-After": "1" }).end();
            const grant = authorization.slice("Bearer ".length);
            if (!authorization.startsWith("Bearer ") || !grants.has(grant)) return void res.writeHead(401).end();
            return void res.setHeader("content-type", "application/json").end(JSON.stringify({
                success: true,
                data: { user_id: grants.get(grant), origin: canvasOrigin,
                    expires_at: Math.floor(Date.now() / 1000) + (grant === "expired" ? -1 : 60) },
            }));
        }
        if (req.url === "/v1/images/generations" && req.method === "POST") {
            return void res.setHeader("content-type", "application/json").end(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
        }
        if (req.url === "/v1/images/edits" && req.method === "POST") {
            linkedImageRequests++;
            return void res.setHeader("content-type", "application/json").end(JSON.stringify({ data: [{ url: linkedImageURL }] }));
        }
        if (req.url === "/v1/redirect") return void res.writeHead(302, { Location: "/api/canvas/introspect" }).end();
        if (req.url === "/v1/stream") {
            upstreamStream = res;
            return void res.writeHead(200, { "Content-Type": "text/event-stream" }).write("data: first source chunk\n\n");
        }
        if (req.url?.startsWith("/v1beta/")) {
            const chunks: Uint8Array[] = [];
            req.on("data", (chunk) => chunks.push(chunk));
            req.on("end", () => res.setHeader("content-type", "application/json").end(JSON.stringify({
                url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString(),
            })));
            return;
        }
        res.writeHead(404).end();
    });
    t.after(async () => {
        await Promise.all(servers.map((close) => close()));
        await gateway.close();
        await rm(root, { recursive: true, force: true });
    });
    assert.throws(() => createHostedCanvasApp({
        dataDir, webRoot, newApiOrigin: gateway.base, canvasOrigin, dashboardOrigin,
        additionalDashboardOrigins: ["https://*.example.test"],
    }), /Canvas origin settings/);
    const open = async () => {
        const hosted = createHostedCanvasApp({
            dataDir, webRoot, newApiOrigin: gateway.base, canvasOrigin, dashboardOrigin,
            additionalDashboardOrigins: [mainDashboardOrigin], ingressSecret,
        });
        const http = await listen(hosted.app);
        const close = async () => {
            await hosted.close();
            await http.close();
        };
        servers.push(close);
        return {
            http,
            close,
            call: (route: string, grant: string, init?: RequestInit) => {
                const headers = new Headers(init?.headers);
                if (grant) headers.set("x-canvas-session", grant);
                return fetch(http.base + route, { ...init, headers });
            },
        };
    };
    const first = await open();
    const { call } = first;
    assert.equal((await call("/api/canvas/boards", "alice")).status, 404, "board routes stay disabled without the internal secret");
    busy = true;
    const limited = await call("/api/hosted/me", "alice");
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "1");
    assert.equal(limited.headers.has("x-canvas-session-invalid"), false);
    busy = false;
    const started = new Date().toISOString();
    const pendingProject = { schemaVersion: 1, id: "paid", title: "Paid image", createdAt: started, updatedAt: started, connections: [], nodes: [{
        id: "node", type: "image", title: "Image", position: { x: 0, y: 0 }, width: 300, height: 300, metadata: { status: "loading", images: [{
            id: "slot", status: "loading", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "",
        }] },
    }] };
    for (const actor of ["alice", "bob"]) {
        assert.equal((await call("/api/storage/projects/paid", actor, {
            method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: pendingProject, clientId: "test" }),
        })).status, 200);
    }
    const generated = await call("/v1/images/generations", "alice", {
        method: "POST", headers: { "X-Canvas-Image-Target": '["paid","node","slot"]' },
    });
    assert.equal(generated.status, 200);
    const image = (await generated.json()).data[0];
    assert.match(image.url, /^\/api\/assets\/images\//);
    assert.equal(image.b64_json, undefined);
    assert.deepEqual(Buffer.from(await (await call(image.url, "alice-second")).arrayBuffer()), png);
    assert.equal((await call(image.url, "bob")).status, 404);
    const library = await (await call("/api/storage/library/state", "alice")).json();
    assert.equal(library.value.state.assets.length, 1);
    assert.equal(library.value.state.assets[0].data.storageKey, decodeURIComponent(image.url.split("/").at(-1)));
    assert.equal(await (await call("/api/storage/library/state", "bob")).json(), null);
    const revived = (await (await call("/api/storage/projects/paid", "alice-second")).json()).value.nodes[0].metadata;
    assert.equal(revived.status, "success");
    assert.equal(revived.storageKey, library.value.state.assets[0].data.storageKey);
    assert.equal(revived.images[0].storageKey, revived.storageKey);
    // An older tab can save its pending snapshot after the paid result was committed.
    const stale = structuredClone(pendingProject);
    stale.title = "An intervening user edit";
    assert.equal((await call("/api/storage/projects/paid", "alice-second", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: stale, clientId: "other-tab" }),
    })).status, 200);
    const reopened = (await (await call("/api/storage/projects/paid", "alice")).json()).value;
    assert.equal(reopened.title, stale.title);
    assert.equal(reopened.nodes[0].metadata.images[0].storageKey, revived.storageKey);
    assert.equal(reopened.nodes[0].metadata.images[0].status, "success");
    // A fast upstream can complete while the browser's first project PUT is in flight.
    const late = structuredClone(pendingProject);
    late.id = "saved-later";
    const early = await call("/v1/images/generations", "alice", { method: "POST", headers: { "X-Canvas-Image-Target": '["saved-later","node","slot"]' } });
    const earlyUrl = (await early.json()).data[0].url as string;
    const saveLate = (value: typeof late) => call("/api/storage/projects/saved-later", "alice", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value, clientId: "late" }),
    });
    assert.equal((await saveLate(late)).status, 200);
    const afterLate = (await (await call("/api/storage/projects/saved-later", "alice-second")).json()).value;
    assert.equal(afterLate.nodes[0].metadata.storageKey, earlyUrl.split("/").at(-1));
    late.nodes = [];
    assert.equal((await saveLate(late)).status, 200);
    assert.deepEqual((await (await call("/api/storage/projects/saved-later", "alice")).json()).value.nodes, []);
    assert.equal((await (await call("/api/storage/projects/paid", "bob")).json()).value.nodes[0].metadata.status, "loading");
    // The provider returned only a URL. The server must restore it even when no browser saves the response.
    const linked = { ...pendingProject, id: "linked" };
    const linkedProjectURL = "/api/storage/projects/linked";
    const saveLinkedProject = (actor: string) => call(linkedProjectURL, actor, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: linked, clientId: "linked" }),
    });
    assert.equal((await saveLinkedProject("alice")).status, 200);
    assert.equal((await saveLinkedProject("bob")).status, 200);
    const linkedResult = await call("/v1/images/edits", "alice", {
        method: "POST", headers: { "X-Canvas-Image-Target": '["linked","node","slot"]' },
    });
    assert.equal(linkedResult.status, 200);
    assert.equal((await linkedResult.json()).data[0].url, linkedImageURL);
    // A stale tab writes after completion, and a separate session then opens that same project.
    assert.equal((await saveLinkedProject("alice")).status, 200);
    const linkedNode = (await (await call(linkedProjectURL, "alice-second")).json()).value.nodes[0].metadata;
    assert.equal(linkedNode.status, "success");
    assert.equal(linkedNode.primaryImageId, "slot");
    assert.equal(linkedNode.content, linkedImageURL);
    assert.equal(linkedNode.images[0].status, "success");
    assert.equal(linkedNode.images[0].content, linkedImageURL);
    const linkedLibrary = (await (await call("/api/storage/library/state", "alice-second")).json()).value.state.assets;
    assert.equal(linkedLibrary.filter((asset: { coverUrl?: string }) => asset.coverUrl === linkedImageURL).length, 1);
    const otherLinkedNode = (await (await call(linkedProjectURL, "bob")).json()).value.nodes[0].metadata;
    assert.equal(otherLinkedNode.images[0].status, "loading");
    assert.equal(otherLinkedNode.images[0].content, "");
    assert.equal(await (await call("/api/storage/library/state", "bob")).json(), null);
    assert.equal(linkedImageRequests, 1);
    assert.match((await call("/assets/workbench-aB12_xZ9.js", "")).headers.get("cache-control") ?? "", /immutable/);
    for (const url of ["/canvas", "/api/hosted/me", "/api/assets/images/workbench-aB12_xZ9.js", "/assets/missing-aB12_xZ9.js"]) {
        assert.match((await call(url, "")).headers.get("cache-control") ?? "", /no-store/);
    }
    assert.equal(await (await call("/", "")).text(), "canvas web");
    assert.equal(await (await call("/canvas", "")).text(), "canvas web");
    assert.equal(await (await call("/canvas/project-alice", "")).text(), "canvas web");
    assert.deepEqual(await (await call("/api/hosted/me", issuedFormat)).json(), { userId: 7 });
    assert.equal((await call("/canvas", "")).headers.get("content-security-policy"),
        "frame-ancestors " + dashboardOrigin + " " + mainDashboardOrigin + "; object-src 'none'; base-uri 'none'");
    const browserConfig = await call("/config.js", "");
    assert.match(browserConfig.headers.get("content-type") ?? "", /javascript/);
    assert.equal(await browserConfig.text(),
        "window.__RUNTIME_CONFIG__ = " + JSON.stringify({ CANVAS_DASHBOARD_ORIGINS: [dashboardOrigin, mainDashboardOrigin] }) + ";");
    assert.equal((await call("/api/hosted/me", "", { headers: { authorization: "Bearer alice" } })).status, 401);
    assert.equal((await call("/api/hosted/me", "expired")).headers.get("x-canvas-session-invalid"), "1");
    assert.equal((await call("/api/hosted/me", "alice", { headers: { origin: "https://other.example.test" } })).status, 403);
    const identity = await call("/api/hosted/me?userId=22", "alice", { headers: { "x-canvas-user-id": "22" } });
    assert.deepEqual(await identity.json(), { userId: 7 });
    assert.match(identity.headers.get("cache-control") ?? "", /no-store/);
    const jsonInit = (method: string, obj: unknown) => ({
        method, headers: { "content-type": "application/json" }, body: JSON.stringify(obj),
    });
    const eventResponse = await call("/api/storage/events", "alice-second");
    assert.match(eventResponse.headers.get("content-type") ?? "", /text\/event-stream/);
    const events = eventResponse.body!.getReader();
    assert.match(new TextDecoder().decode((await events.read()).value), /"type":"ready"/);
    const records = ["/api/storage/imageRecords/same", "/api/storage/preferences/same"];
    const media = "/api/assets/media/same";
    await Promise.all(records.map(async (route) => {
        const saved = await call(route, "alice", jsonInit("PUT", { value: route, clientId: "writer" }));
        assert.equal(saved.status, 200);
        assert.equal(await (await call(route, "bob")).json(), null);
        assert.equal((await (await call(route, "alice-second")).json()).value, route);
    }));
    assert.match(new TextDecoder().decode((await events.read()).value), /"type":"(?:change|ready)"/);
    assert.equal((await call(media, "alice", { method: "PUT", body: "alice media", headers: { "x-canvas-client-id": "writer", "content-type": "video/mp4" } })).status, 200);
    assert.equal((await call(media, "bob")).status, 404);
    assert.equal(await (await call(media, "alice-second")).text(), "alice media");
    await events.cancel();
    const stamp = "2026-12-03T00:00:00.000Z";
    const document = {
        schemaVersion: 1 as const, id: "project", title: "Alice project", createdAt: stamp, updatedAt: stamp,
        nodes: [], connections: [],
    };
    const thread = { id: "thread", projectId: document.id, title: "Alice chat", updatedAt: stamp, items: [], messages: [] };
    const archive = await encodeArchiveInstall({ target: { kind: "canvas", document, threads: [thread] }, files: [] });
    const bytes = new Uint8Array(await archive.arrayBuffer());
    assert.throws(() => decodeArchiveInstall(bytes, 256), { code: "STORAGE_INVALID" });
    assert.equal((await call("/api/archive/install", "alice", { method: "POST", body: archive, headers: { "x-canvas-client-id": "writer" } })).status, 200);
    for (const [route, value] of [["/api/storage/projects/project", document], ["/api/storage/chats/thread", thread]] as const) {
        assert.equal(await (await call(route, "bob")).json(), null);
        assert.deepEqual((await (await call(route, "alice-second")).json()).value, value);
    }
    const defaultChannel = await (await call("/api/channels", "alice")).json();
    assert.equal(defaultChannel.channels[0].id, "newapi");
    const savedChannels = await call("/api/channels", "alice", jsonInit("PUT", { clientId: "writer", channels: [{
        id: "forged", name: "Test", baseUrl: "https://other.example.test",
        groups: [{ id: "forged", name: "Test", apiKey: "do-not-persist", models: [{ name: "gpt", capability: "text" }] }],
    }] }));
    assert.equal(savedChannels.status, 200);
    const channel = (await savedChannels.json()).channels[0];
    assert.equal(channel.baseUrl, canvasOrigin);
    assert.equal(channel.groups[0].id, "newapi");
    assert.equal(channel.groups[0].apiKey, "newapi-workspace");
    const record = await readFile(path.join(dataDir, "users", "7", "private", "channels", "channels.json"), "utf8");
    assert.doesNotMatch(record, /do-not-persist|other\.example\.test/);
    assert.deepEqual((await (await call("/api/channels", "bob")).json()).channels[0].groups[0].models, []);
    assert.equal((await call("/api/storage/privateChannels/channels", "alice")).status, 400);
    assert.equal((await call("/api/storage-inspection/open-folder", "alice", { method: "POST" })).status, 404);
    assert.equal((await call("/api/models/execute", "alice", { method: "POST" })).status, 404);
    const response = await call("/v1beta/models/gpt:streamGenerateContent?key=untrusted&alt=sse", "alice", {
        ...jsonInit("POST", { model: "gpt", stream: true }),
        headers: {
            "content-type": "application/json", authorization: "Bearer untrusted", cookie: "secret=yes",
            "x-canvas-grant": "bob", "x-api-key": "untrusted", "x-goog-api-key": "untrusted",
            "x-site-ingress": ingressSecret, "x-real-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.8",
        },
    });
    const forwarded = await response.json();
    assert.equal(forwarded.url, "/v1beta/models/gpt:streamGenerateContent?alt=sse");
    assert.equal(forwarded.headers["x-canvas-grant"], "alice");
    assert.equal(forwarded.headers["x-real-ip"], "203.0.113.7");
    assert.equal(forwarded.headers["x-forwarded-for"], "203.0.113.7");
    assert.equal(forwarded.headers["x-site-ingress"], undefined);
    for (const name of ["authorization", "cookie", "x-api-key", "x-goog-api-key", "x-canvas-session"]) assert.equal(forwarded.headers[name], undefined);
    assert.deepEqual(JSON.parse(forwarded.body), { model: "gpt", stream: true });
    const unchecked = await (await call("/v1beta/models/fixtures", "alice", {
        headers: { "x-real-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.8" },
    })).json();
    assert.equal(unchecked.headers["x-forwarded-for"], "127.0.0.1");
    assert.equal((await call("/v1/redirect", "alice")).status, 502);
    const modelStream = await call("/v1/stream", "alice", { signal: AbortSignal.timeout(5000) });
    const modelEvents = modelStream.body!.getReader();
    assert.equal(new TextDecoder().decode((await modelEvents.read()).value), "data: first source chunk\n\n");
    assert.ok(upstreamStream);
    upstreamStream.end("data: [DONE]\n\n");
    assert.equal(new TextDecoder().decode((await modelEvents.read()).value), "data: [DONE]\n\n");
    assert.equal((await modelEvents.read()).done, true);
    const revokedEvents = (await call("/api/storage/events", "alice")).body!.getReader();
    assert.match(new TextDecoder().decode((await revokedEvents.read()).value), /"type":"ready"/);
    grants.delete("alice");
    assert.equal((await call(media, "alice")).status, 401);
    assert.equal((await call("/api/storage/preferences/same", "alice-second", jsonInit("PUT", { value: "changed", clientId: "second-device" }))).status, 200);
    assert.equal((await revokedEvents.read()).done, true);
    await first.close();
    const restarted = await open();
    assert.equal(await (await restarted.call(media, "alice-second")).text(), "alice media");
    assert.equal((await restarted.call(media, "bob")).status, 404);
});

test("gallery references follow active canvas projects and expire after inactivity", async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "canvas-gallery-"));
    const webRoot = path.join(root, "web");
    const dataDir = path.join(root, "data");
    const galleryRoot = path.join(root, "gallery");
    const internalSecret = "canvas-gallery-secret-12345678901234567890";
    await mkdir(webRoot);
    await writeFile(path.join(webRoot, "index.html"), "canvas web");
    await mkdir(galleryRoot, { recursive: true });
    await writeFile(path.join(galleryRoot, "asset.png"), "image");
    const projectPath = path.join(dataDir, "users", "7", "projects", "active.json");
    const now = new Date().toISOString();
    const document = {
        schemaVersion: 1, id: "active", title: "Active", createdAt: now, updatedAt: now,
        nodes: [{ id: "image", type: "image", title: "Image", position: { x: 0, y: 0 }, width: 100, height: 100,
            metadata: { status: "success", galleryPath: "asset.png", content: "/api/gallery/images/asset.png" } }],
        connections: [],
    };
    await mkdir(path.dirname(projectPath), { recursive: true });
    await writeFile(projectPath, JSON.stringify({ key: "active", value: document }));
    const hosted = createHostedCanvasApp({
        dataDir, webRoot, newApiOrigin: "http://127.0.0.1:1", canvasOrigin, dashboardOrigin,
        internalSecret, galleryOrigin: "http://gallery.example.test:3005", galleryRoot,
        galleryReferenceTtlDays: 1,
    });
    const http = await listen(hosted.app);
    t.after(async () => { await hosted.close(); await http.close(); await rm(root, { recursive: true, force: true }); });
    const headers = { authorization: "Bearer " + internalSecret, "x-canvas-internal-secret": internalSecret };
    const active = await fetch(http.base + "/api/gallery/references", { headers });
    assert.equal(active.status, 200);
    assert.deepEqual(await active.json(), { references: [{ path: "asset.png" }] });

    document.updatedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(projectPath, JSON.stringify({ key: "active", value: document }));
    const expired = await fetch(http.base + "/api/gallery/references", { headers });
    assert.equal(expired.status, 200);
    assert.deepEqual(await expired.json(), { references: [] });
});

test("shared boards apply gateway permissions and preserve overlapping edits and private files", async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "canvas-boards-"));
    const webRoot = path.join(root, "web");
    await mkdir(webRoot);
    const internalSecret = "canvas-board-test-secret-12345678901234567890";
    const boardId = "shared-fixture";
    const boardPath = "/api/canvas/boards/" + boardId;
    const internalPath = "/api/canvas/internal/boards/" + boardId;
    const board = { id: boardId, ownerId: 7, sourceProjectId: "private-fixture", title: "Shared work", role: "owner", billingEnabled: true, active: false, state: "pending" };
    const requestId = "11ba40f0-3b16-49e1-8c30-a087dbbcd40f";
    const raster = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7uoAAAAASUVORK5CYII=";
    const imageResult = { data: [{ b64_json: raster }] };
    const viewerGrant = { userId: 22, limit: 500, used: 80, reserved: 0, expiresAt: 1800000000, enabled: true };
    const modelFor = (userId: number) => ({ id: `model-${userId}`, object: "model", created: 1, owned_by: "fixture", supported_endpoint_types: ["image-generation"] });
    let modelCalls = 0;
    let viewer = true;
    let targetRevision: string | undefined;
    let failActivation = true;
    let ownerCanManage: boolean | undefined = true;
    let sourceCalls = 0;
    let ownerCanResolve = true;
    let imagePostCount = 0;
    let ownGrantChecks = 0;
    let ownerImageGrants: { userId: number; expiresAt: number; enabled: boolean }[] = [];
    let imageError: { hasRequestId?: boolean; loseAccess?: boolean } | undefined;
    const missingBoard = { success: false, code: "CANVAS_NOT_FOUND", error: { code: "CANVAS_NOT_FOUND", message: "CANVAS_NOT_FOUND" } };
    const gateway = await listen(async (req, res) => {
        const userId = req.headers.authorization === "Bearer owner" ? 7 : req.headers.authorization === "Bearer reader" ? 22 : 0;
        const reply = (status: number, data: unknown) => res.writeHead(status, { "Content-Type": "application/json" })
            .end(JSON.stringify(status < 400 ? { success: true, data } : { success: false, code: "BOARD_NOT_FOUND" }));
        if (!userId) return void reply(401, null);
        if (req.url === "/api/canvas/introspect") {
            return void reply(200, { user_id: userId, origin: canvasOrigin, expires_at: Math.floor(Date.now() / 1000) + 60 });
        }
        assert.equal(req.headers["x-canvas-internal-secret"], internalSecret);
        if (req.url === internalPath + "/models") {
            modelCalls++;
            assert.equal(req.method, "GET");
            for (const name of ["cookie", "x-api-key", "x-canvas-session"]) assert.equal(req.headers[name], undefined);
            return void res.writeHead(200, { "Content-Type": "application/json", "X-Canvas-Internal-Secret": internalSecret }).end(JSON.stringify({
                object: "list", data: [{ ...modelFor(userId), apiKey: "fixture-private-model-key" }], token: "fixture-private-token",
            }));
        }
        if (req.url === internalPath + "/generations/" + requestId) {
            if (userId !== 7) return void reply(404, null);
            return void reply(200, { requestId, actorId: 7, status: "settled", result: imageResult,
                target: [boardId, "target", "slot"], targetRevision });
        }
        if (req.url === internalPath + "/generations") {
            return void reply(200, userId === 7 ? [{ requestId, actorId: 7, status: "settled" }] : []);
        }
        let body = "";
        for await (const chunk of req) body += chunk;
        if (req.url === internalPath + "/images/generations" && userId === 7) {
            imagePostCount++;
            assert.equal(req.headers["idempotency-key"], requestId);
            targetRevision = String(req.headers["x-canvas-target-revision"]);
            assert.match(targetRevision, /^[a-f0-9]{64}$/);
            assert.equal(JSON.parse(body).prompt, "fixture");
            if (imageError) {
                if (imageError.loseAccess) ownerCanResolve = false;
                if (imageError.hasRequestId) res.setHeader("X-Canvas-Request-ID", requestId);
                return void res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify(missingBoard));
            }
            return void res.writeHead(200, { "Content-Type": "application/json", "X-Canvas-Request-ID": requestId }).end(JSON.stringify(imageResult));
        }
        const { action } = JSON.parse(body);
        const canManageSharing = userId === 7 ? ownerCanManage : false;
        const replyBoard = (data: unknown) => res.writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ success: true, data, canManageSharing }));
        if (action === "list") return void replyBoard(board.active ? [{ ...board, role: userId === 7 ? "owner" : "viewer" }] : []);
        if (action === "sources") {
            sourceCalls++;
            return void replyBoard(userId === 7 ? [board] : []);
        }
        if (action === "grant.self") {
            ownGrantChecks++;
            return void reply(200, { members: [], grants: userId === 22 ? [viewerGrant] : ownerImageGrants, packageRemaining: 8000 });
        }
        if (action === "create") return void replyBoard(board);
        if (action === "activate") {
            if (failActivation) return void reply(503, null);
            board.active = true;
            board.state = "active";
            return void replyBoard(board);
        }
        if (action === "resolve" && (userId === 7 ? ownerCanResolve : viewer)) {
            return void replyBoard({ ...board, role: userId === 7 ? "owner" : "viewer" });
        }
        return void reply(404, null);
    });
    const hosted = createHostedCanvasApp({ dataDir: path.join(root, "data"), webRoot, newApiOrigin: gateway.base,
        canvasOrigin, dashboardOrigin, internalSecret });
    const http = await listen(hosted.app);
    t.after(async () => {
        await hosted.close();
        await http.close();
        await gateway.close();
        await rm(root, { recursive: true, force: true });
    });
    const call = (url: string, session: string, method = "GET", value?: unknown) => fetch(http.base + url, {
        method, headers: { "X-Canvas-Session": session, ...(value !== undefined && { "Content-Type": "application/json" }) },
        ...(value !== undefined && { body: JSON.stringify(value) }),
    });
    const stamp = new Date().toISOString();
    const privateDocument = { schemaVersion: 1, id: board.sourceProjectId, title: board.title, createdAt: stamp, updatedAt: stamp, connections: [],
        nodes: [{ id: "target", type: "image", title: "Fixture", position: { x: 0, y: 0 }, width: 200, height: 200, metadata: {
            images: [{ id: "slot", status: "loading", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }],
        } }],
    };
    assert.equal((await call("/api/storage/projects/" + privateDocument.id, "owner", "PUT", { value: privateDocument, clientId: "test" })).status, 200);
    ownerCanManage = undefined;
    assert.equal((await call("/api/canvas/boards", "owner", "POST", { projectId: privateDocument.id })).status, 403);
    assert.equal((await (await call("/api/storage/projects/" + privateDocument.id, "owner")).json()).value.id, privateDocument.id);
    ownerCanManage = true;
    assert.equal((await call("/api/canvas/boards", "owner", "POST", { projectId: privateDocument.id })).status, 503);
    failActivation = false;
    ownerCanManage = false;
    assert.deepEqual(await (await call("/api/canvas/boards", "owner")).json(), { data: [], canManageSharing: false });
    assert.equal(sourceCalls, 0);
    assert.equal(board.active, false);
    ownerCanManage = true;
    assert.deepEqual(await (await call("/api/canvas/boards", "owner")).json(), {
        data: [{ ...board, active: true, state: "active" }], canManageSharing: true,
    });
    assert.equal((await call("/api/canvas/boards", "owner", "POST", { projectId: privateDocument.id })).status, 200);
    const first = await (await call(boardPath + "/document", "owner")).json();
    assert.equal(first.document.id, boardId);
    assert.equal(first.canManageSharing, true);
    assert.equal((await (await call(boardPath + "/document", "reader")).json()).role, "viewer");
    const modelsPath = boardPath + "/v1/models";
    assert.deepEqual(await (await call(modelsPath, "owner")).json(), { object: "list", data: [modelFor(7)] });
    const readerModels = await fetch(http.base + modelsPath + "?userId=7", { headers: {
        "X-Canvas-Session": "reader", "X-Canvas-Internal-Secret": "client-supplied", Authorization: "Bearer owner", Cookie: "private=fixture", "X-Api-Key": "fixture",
    } });
    assert.equal(readerModels.status, 200);
    assert.deepEqual(await readerModels.json(), { object: "list", data: [modelFor(22)] });
    assert.equal(readerModels.headers.get("x-canvas-internal-secret"), null);
    assert.match(readerModels.headers.get("cache-control") ?? "", /no-store/);
    assert.equal((await call(modelsPath, "")).status, 401);
    assert.equal((await call(modelsPath, "owner", "POST", {})).status, 405);
    assert.equal(modelCalls, 2);
    assert.equal((await call(boardPath + "/acl", "reader")).status, 403);
    assert.deepEqual((await (await call(boardPath + "/generation-grants", "reader")).json()).data,
        { members: [], grants: [viewerGrant], packageRemaining: 8000 });
    const stream = await (await call(boardPath + "/storage/events", "reader")).body?.getReader();
    assert.ok(stream);
    assert.match(new TextDecoder().decode((await stream.read()).value), /"type":"ready"/);
    assert.equal((await call(boardPath + "/document", "reader", "PUT", { ...first, clientId: "reader" })).status, 403);
    const ownerStream = await (await call(boardPath + "/storage/events", "owner")).body?.getReader();
    assert.ok(ownerStream);
    assert.match(new TextDecoder().decode((await ownerStream.read()).value), /"type":"ready"/);
    ownerCanManage = false;
    assert.equal((await (await call(boardPath, "owner")).json()).data.canManageSharing, false);
    assert.equal((await call(boardPath + "/acl", "owner")).status, 403);
    assert.equal((await call(boardPath + "/acl", "owner", "PUT", { subjectKind: "user", subject: "22", role: "editor" })).status, 403);
    assert.equal((await call(boardPath, "owner", "DELETE")).status, 403);
    const save = await call(boardPath + "/document", "owner", "PUT", { document: { ...first.document, title: "Updated" }, version: first.version, clientId: "owner" });
    assert.equal(save.status, 200);
    assert.equal((await save.json()).canManageSharing, false);
    assert.equal((await ownerStream.read()).done, true);
    ownerCanManage = true;
    assert.equal((await (await call(boardPath, "reader")).json()).data.title, "Updated");
    assert.equal((await (await call("/api/canvas/boards", "owner")).json()).data[0].title, "Updated");
    const conflict = await call(boardPath + "/document", "owner", "PUT", { document: first.document, version: first.version, clientId: "owner" });
    assert.equal(conflict.status, 409);
    assert.notEqual((await conflict.json()).version, first.version);
    assert.equal(await (await call("/api/storage/projects/" + privateDocument.id, "owner")).json(), null);
    assert.equal((await call("/api/storage/projects/" + privateDocument.id, "owner", "PUT", { value: privateDocument, clientId: "test" })).status, 400);
    assert.equal((await call(boardPath + "/assets/images/private-image", "reader")).status, 404);
    const generate = (session: string) => fetch(http.base + boardPath + "/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": requestId, "X-Canvas-Session": session,
            "X-Canvas-Image-Target": JSON.stringify([boardId, "target", "slot"]) },
        body: JSON.stringify({ prompt: "fixture" }),
    });
    assert.equal((await generate("reader")).status, 403);
    const existingGrantChecks = ownGrantChecks;
    const now = Math.floor(Date.now() / 1000);
    imageError = {};
    for (const grants of [
        [],
        [{ userId: 7, expiresAt: now + 3600, enabled: false }],
        [{ userId: 7, expiresAt: now - 60, enabled: true }],
    ]) {
        ownerImageGrants = grants;
        const rejected = await generate("owner");
        assert.equal(rejected.status, 403);
        const { error } = await rejected.json();
        assert.equal(error.code, "BOARD_IMAGE_GRANT_REQUIRED");
        assert.match(error.message, /用户 7.*共享设置 → 成员.*按 ID 授权生图.*上限设为 0/);
    }
    assert.equal(imagePostCount, 3);
    assert.equal(ownGrantChecks, existingGrantChecks + 3);

    ownerImageGrants = [{ userId: 7, expiresAt: now + 3600, enabled: true }];
    const unexpectedNotFound = await generate("owner");
    assert.equal(unexpectedNotFound.status, 404);
    assert.deepEqual(await unexpectedNotFound.json(), missingBoard);

    ownerImageGrants = [];
    imageError = { hasRequestId: true };
    const upstreamNotFound = await generate("owner");
    assert.equal(upstreamNotFound.status, 404);
    assert.equal(upstreamNotFound.headers.get("X-Canvas-Request-ID"), requestId);
    assert.deepEqual(await upstreamNotFound.json(), missingBoard);

    imageError = { loseAccess: true };
    const accessLost = await generate("owner");
    assert.equal(accessLost.status, 404);
    assert.deepEqual(await accessLost.json(), missingBoard);
    assert.equal(ownGrantChecks, existingGrantChecks + 4);
    assert.equal(imagePostCount, 6);
    ownerCanResolve = true;
    imageError = undefined;

    const firstImageResponse = await generate("owner");
    assert.equal(firstImageResponse.status, 200);
    const beforeImage = firstImageResponse.headers.get("X-Canvas-Document-Before");
    const afterImage = firstImageResponse.headers.get("X-Canvas-Document-After");
    assert.match(beforeImage ?? "", /^[a-f0-9]{64}$/);
    assert.notEqual(beforeImage, afterImage);
    const rendered = await firstImageResponse.json();
    const asset = rendered.data[0].url;
    assert.match(asset, /^\/api\/canvas\/boards\/shared-fixture\/assets\/images\/generated-/);
    assert.equal(rendered.data[0].b64_json, undefined);
    assert.deepEqual(Buffer.from(await (await call(asset, "reader")).arrayBuffer()), Buffer.from(raster, "base64"));
    assert.deepEqual(await (await generate("owner")).json(), rendered);
    const replay = (await (await call(boardPath + "/generations/" + requestId, "owner")).json()).data;
    assert.deepEqual(replay.result, rendered);
    assert.equal(replay.documentBefore, beforeImage);
    assert.equal(replay.documentAfter, afterImage);
    const library = await (await call(boardPath + "/storage/library/state", "reader")).json();
    assert.equal(library.value.state.assets.length, 1);
    const latest = await (await call(boardPath + "/document", "reader")).json();
    assert.equal(latest.document.nodes[0].metadata.images[0].status, "success");
    assert.equal(latest.version, afterImage);
    assert.notEqual(latest.version, first.version);
    assert.equal((await call(asset.replace(boardPath, "/api"), "owner")).status, 404);
    assert.deepEqual((await (await call(boardPath + "/generations", "reader")).json()).data, []);
    assert.equal((await call(boardPath + "/generations/" + requestId, "reader")).status, 404);
    viewer = false;
    assert.equal((await call(boardPath + "/document", "owner", "PUT", { document: latest.document, version: latest.version, clientId: "owner" })).status, 200);
    let closed = false;
    while (!closed) {
        const message = await stream.read();
        closed = message.done;
    }
    assert.equal((await call(boardPath + "/document", "reader")).status, 404);
    assert.equal((await call(asset, "reader")).status, 404);
    assert.equal((await call(modelsPath, "reader")).status, 404);
    assert.equal(modelCalls, 2);
});
