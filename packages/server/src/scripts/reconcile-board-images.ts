import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * One-off maintenance command: heal canvas board slots stuck at status
 * "loading" even though the image generation succeeded and was archived.
 *
 * Background: attachGeneratedImage used to silently drop a completed image
 * when the node version hash changed (several slots generating concurrently
 * on the same node). The archived result stayed in
 * private/board-image-results while the slot in the project document never
 * advanced past "loading". Writing the missing receipt into
 * private/generated-images is enough: restoreGeneratedImages() applies the
 * receipt the next time the project document is read, so open canvases heal
 * without touching billing data.
 *
 * Run inside the canvas container:
 *   node --import tsx packages/server/src/scripts/reconcile-board-images.ts
 * Environment: CANVAS_DATA_DIR (already set by the hosted deployment).
 * The command is read-only for everything except the generated-images
 * receipts it creates or updates, and it never rewrites project documents.
 */

type NodeImageSlot = {
    id: string;
    status?: string;
    content?: string;
    storageKey?: string;
    naturalWidth?: number;
    naturalHeight?: number;
    bytes?: number;
    mimeType?: string;
};

type CanvasDocument = {
    nodes?: Array<{
        id: string;
        type?: string;
        metadata?: { images?: NodeImageSlot[] } & Record<string, unknown>;
    }>;
};

type Receipt = { nodeId: string; image: NodeImageSlot };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readJson(file: string): Promise<Record<string, unknown> | null> {
    return readFile(file, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>, () => null);
}

async function exists(file: string) {
    return stat(file).then(() => true, () => false);
}

async function readAssetMeta(assetsDir: string, key: string) {
    const record = await readJson(path.join(assetsDir, "images", `${key}.json`));
    const mime = (record?.value as { mime?: string } | undefined)?.mime ?? "";
    let bytes = 0;
    let naturalWidth = 0;
    let naturalHeight = 0;
    for (const ext of [".png", ".jpg", ".jpeg", ".webp", ".gif"]) {
        const binary = path.join(assetsDir, "images", key + ext);
        if (!await exists(binary)) continue;
        const buffer = await readFile(binary);
        bytes = buffer.byteLength;
        if (buffer.length >= 24 && PNG_MAGIC.equals(buffer.subarray(0, 8))) {
            naturalWidth = buffer.readUInt32BE(16);
            naturalHeight = buffer.readUInt32BE(20);
        }
        break;
    }
    return { mime, bytes, naturalWidth, naturalHeight };
}

function firstResultImageUrl(result: unknown): string | null {
    const body = result as { data?: unknown; images?: unknown; results?: unknown } | null;
    const entries = Array.isArray(body?.data) ? body!.data as unknown[]
        : Array.isArray(body?.images) ? body!.images as unknown[]
            : Array.isArray(body?.results) ? body!.results as unknown[] : [];
    for (const entry of entries) {
        const url = (entry as { url?: unknown } | null)?.url;
        if (typeof url === "string" && url) return url;
    }
    return null;
}

async function reconcileBoard(boardDir: string, boardId: string) {
    const projectsFile = path.join(boardDir, "projects", `${boardId}.json`);
    const projectRecord = await readJson(projectsFile);
    const document = projectRecord?.value as CanvasDocument | undefined;
    if (!document?.nodes?.length) return { healed: 0, unrecoverable: [] as string[] };

    // Slots still waiting for a result that already arrived long ago.
    const loadingSlots = new Map<string, string>(); // slotId -> nodeId
    for (const node of document.nodes) {
        for (const slot of node.metadata?.images ?? []) {
            if (slot.status === "loading" && !slot.storageKey && !slot.content) loadingSlots.set(slot.id, node.id);
        }
    }
    if (!loadingSlots.size) return { healed: 0, unrecoverable: [] };

    const targetsDir = path.join(boardDir, "private", "board-image-targets");
    const resultsDir = path.join(boardDir, "private", "board-image-results");
    const receiptsFile = path.join(boardDir, "private", "generated-images", `${boardId}.json`);
    const receiptsRecord = await readJson(receiptsFile);
    const receipts = ((receiptsRecord?.value as Receipt[] | undefined) ?? []).filter(Boolean);

    const bySlot = new Map<string, Receipt[]>();
    for (const receipt of receipts) {
        const list = bySlot.get(receipt.image.id) ?? [];
        list.push(receipt);
        bySlot.set(receipt.image.id, list);
    }

    let healed = 0;
    const unrecoverable: string[] = [];
    for (const slotId of loadingSlots.keys()) {
        const covered = bySlot.get(slotId)?.some((receipt) => receipt.image.status === "success");
        if (covered) continue;
        const requestFiles = (await readdir(targetsDir).catch(() => [] as string[]))
            .filter((name) => name.endsWith(".json"));
        let healedThisSlot = false;
        for (const name of requestFiles) {
            const target = await readJson(path.join(targetsDir, name));
            const value = target?.value as { target?: [string, string, string] } | undefined;
            const [, targetNodeId, targetSlotId] = value?.target ?? [];
            if (targetSlotId !== slotId) continue;
            const result = await readJson(path.join(resultsDir, name));
            const url = firstResultImageUrl((result?.value as { result?: unknown } | undefined)?.result);
            if (!url) {
                unrecoverable.push(`${boardId}/${name.replace(/\.json$/, "")}: generation never returned`);
                continue;
            }
            let image: NodeImageSlot;
            const keyMatch = /\/assets\/images\/([^/?#]+)$/.exec(url);
            if (keyMatch && url.includes(`/canvas/boards/${boardId}/`)) {
                const storageKey = decodeURIComponent(keyMatch[1]);
                const meta = await readAssetMeta(path.join(boardDir, "assets"), storageKey);
                image = { id: slotId, status: "success", content: "", storageKey,
                    naturalWidth: meta.naturalWidth, naturalHeight: meta.naturalHeight, bytes: meta.bytes, mimeType: meta.mime };
            } else {
                image = { id: slotId, status: "success", content: url,
                    naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" };
            }
            receipts.push({ nodeId: targetNodeId ?? loadingSlots.get(slotId)!, image });
            healed++;
            healedThisSlot = true;
            break;
        }
        if (!healedThisSlot && !unrecoverable.some((entry) => entry.includes(`/${slotId}`))) {
            unrecoverable.push(`${boardId}/${slotId}: no archived result, regenerate the image`);
        }
    }

    if (healed) {
        const unique = new Map<string, Receipt>();
        for (const receipt of receipts) unique.set(`${receipt.nodeId}\u0000${receipt.image.id}`, receipt);
        const dir = path.dirname(receiptsFile);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(receiptsFile, JSON.stringify({ key: boardId, value: [...unique.values()] }), { mode: 0o600 });
    }
    return { healed, unrecoverable };
}

async function main() {
    const dataDir = process.env.CANVAS_DATA_DIR?.trim();
    if (!dataDir) throw new Error("CANVAS_DATA_DIR is required");
    const boardsRoot = path.join(dataDir, "boards");
    const entries = await readdir(boardsRoot, { withFileTypes: true }).catch(() => [] as Array<{ name: string; isDirectory: () => boolean }>);
    let total = 0;
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const boardDir = path.join(boardsRoot, entry.name);
        if (!await exists(path.join(boardDir, "projects"))) continue;
        const { healed, unrecoverable } = await reconcileBoard(boardDir, entry.name);
        total += healed;
        console.log(`[reconcile] board ${entry.name}: healed ${healed} slot(s)`);
        for (const line of unrecoverable) console.log(`[reconcile] unrecoverable ${line}`);
    }
    console.log(`[reconcile] done, healed ${total} slot(s) in total`);
}

void main();
