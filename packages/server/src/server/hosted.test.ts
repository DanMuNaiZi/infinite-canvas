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
