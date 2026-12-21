import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { tryLock } from "fs-native-extensions";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { Readable } from "node:stream";
import { canvasDocumentSchema, canvasVideoIdentity, isWebVideoTaskOwner, type CanvasDocument, type CanvasNodeImage, type PluginStandaloneWork } from "@infinite-canvas/shared/canvas/schema/canvas";
import {
    canCompareChatSync, canCompareWorkSync, chatSyncBaseline, nextRecordUpdatedAt, ordinaryChatWrite, projectDeletionSchema, sameChatSyncRecord, sameWorkOwner,
    serializeCanvasDocument, serializeStandaloneWork, serializeStorageData, storedChatSyncRecord, storedWorkSyncRecord, StorageError, workSyncBaseline,
    type ChatSyncRecord, type ProjectDeletion, type StorageChange, type StorageRecord, type WorkSyncRecord,
} from "@infinite-canvas/shared/storage-data";
import { storageCategoryInfo, type StorageCategoryUsage, type StorageEntry, type StorageUsage } from "@infinite-canvas/shared/storage-inspection";
import { collectStorageReferences, collectStringValues, referenceCollections, type StorageReference } from "@infinite-canvas/shared/resource-references";
import { logger } from "../utils/logger.js";
import { archiveResources, archiveResourceSchema, type ArchiveInstall, type ArchiveResource } from "@infinite-canvas/shared/work-archive";
import { archiveThreadSchema } from "@infinite-canvas/shared/chat";
import { boardPaymentPreferenceSchema, type BoardPaymentPreference } from "@infinite-canvas/shared/model-http";
import { applyAssetEdits, assetLibraryEditsSchema, type AssetLibraryEdits } from "@infinite-canvas/shared/sync-records";
import { readDiskJson, readDiskText, writeDiskJson } from "./records.js";
import { pluginSyncStorageKey, pluginSyncStoragePrefix, type PluginSyncDomainSnapshot } from "@infinite-canvas/shared/sync-data";
import { applyWorkspaceConfigMutation, defaultWorkspaceConfig, storedWorkspaceConfigSchema, type WorkspaceConfigMutation } from "@infinite-canvas/shared/workspace-config";

const directories: Record<string, string> = {
    projects: "projects", works: "works", library: "library", scripts: "scripts", state: "state", preferences: "preferences",
    imageRecords: "records/image", videoRecords: "records/video", audioRecords: "records/audio", agentRecords: "records/agent", chats: "chats",
    images: "assets/images", previews: "assets/previews", media: "assets/media", privateChannels: "private/channels", privateConfig: "private/config", task: "private/task",
    generatedImages: "private/generated-images", publishedProjects: "private/published-projects", boardImageTargets: "private/board-image-targets", boardImageResults: "private/board-image-results",
    videoConnections: "private/video-connections",
};
export const publicStorageCollections = ["projects", "works", "library", "scripts", "state", "preferences", "imageRecords", "videoRecords", "audioRecords", "agentRecords", "chats", "images", "previews", "media"] as const;
const binaryDirectories = ["assets/images", "assets/previews", "assets/media"];
const recordDirectories = [...Object.values(directories).filter((directory) => !directory.startsWith("assets/") && !directory.startsWith("private/")), directories.task];
const pluginData = "plugins/data", pluginFiles = "plugins/files";
const extensions: Record<string, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif", "image/svg+xml": "svg",
    "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/webm": "weba",
};

/** 小写字母、数字、下划线和连字符组成的键直接作文件名，其余用哈希，避免非法字符、路径穿越和大小写不敏感文件系统上的冲突。 */
function safeName(key: string) {
    return /^[a-z0-9_-]{1,100}$/.test(key) ? key : createHash("sha256").update(key).digest("hex");
}

function binaryFile(base: string, mime: string) {
    return `${base}.${extensions[mime] ?? "bin"}`;
}

function isBinary(collection: string) {
    return collection === "images" || collection === "previews" || collection === "media" || collection.startsWith("plugin-files:");
}

async function readNames(directory: string) {
    return readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
}

/** 读取目录中的 .json 记录；二进制集合的 .json 是元数据，同名文件按 mime 后缀保存原件。 */
async function readRows(directory: string) {
    const names = (await readNames(directory)).filter((name) => name.endsWith(".json"));
    return Promise.all(names.map(async (name) => ({ base: path.join(directory, name.slice(0, -5)), row: JSON.parse(await readDiskText(path.join(directory, name))) as StorageRecord })));
}

export class FsStorage {
    private queue: Promise<unknown> = Promise.resolve();
    private listeners = new Set<(event: StorageChange) => void>();
    private closing = false;
    private constructor(readonly directory: string, private readonly lock: FileHandle, private readonly hosted: boolean) {}

    static async open(directory: string, hosted = false) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const lock = await open(path.join(directory, ".canvas.lock"), "a+", 0o600);
        try {
            if (!tryLock(lock.fd)) throw new StorageError("WORKSPACE_LOCKED");
            const manifest = path.join(directory, "workspace.json");
            try {
                const data = JSON.parse(await readFile(manifest, "utf8"));
                if (data.schemaVersion !== 1) throw new StorageError("STORAGE_INVALID");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                await writeFile(manifest, JSON.stringify({ schemaVersion: 1, id: randomUUID() }, null, 2), { mode: 0o600 });
            }
            return new FsStorage(directory, lock, hosted);
        } catch (error) {
            await lock.close();
            throw error;
        }
    }

    private collectionPath(collection: string) {
        const relative = collection.startsWith("plugin:") ? `${pluginData}/${safeName(collection.slice("plugin:".length))}` : collection.startsWith("plugin-files:") ? `${pluginFiles}/${safeName(collection.slice("plugin-files:".length))}` : directories[collection];
        if (!relative) throw new StorageError("STORAGE_INVALID");
        return path.join(this.directory, relative);
    }

    private recordPath(collection: string, key: string) {
        if (collection === "projects" && !/^[\w-]+$/.test(key)) throw new StorageError("STORAGE_INVALID");
        return path.join(this.collectionPath(collection), `${collection === "projects" ? key : safeName(key)}.json`);
    }

    private binaryPath(collection: string, key: string, mime: string) {
        return binaryFile(this.recordPath(collection, key).slice(0, -5), mime);
    }

    private activeGenerations = new Map<string, number>();

    trackImageGeneration(target: [string, string, string]) {
        const key = JSON.stringify(target);
        this.activeGenerations.set(key, (this.activeGenerations.get(key) ?? 0) + 1);
        return () => {
            const left = (this.activeGenerations.get(key) ?? 1) - 1;
            if (left) this.activeGenerations.set(key, left);
            else this.activeGenerations.delete(key);
            this.notify("projects", target[0], "canvas-generation");
        };
    }

    private async restoreGeneratedImages(document: CanvasDocument, reading = false) {
        if (!document.nodes.some((node) => node.type === "image" && node.metadata?.images?.length)) return;
        const receipts = await readDiskJson<StorageRecord<{ nodeId: string; image: CanvasNodeImage }[]>>(this.recordPath("generatedImages", document.id));
        for (const node of document.nodes) {
            const m = node.metadata;
            if (node.type !== "image" || !m?.images?.length) continue;
            for (const slot of m.images) {
                delete slot.hostedPending;
                const pending = this.activeGenerations.has(JSON.stringify([document.id, node.id, slot.id]));
                if (pending && reading && slot.status === "loading") slot.hostedPending = true;
                if (slot.status === "success" || slot.storageKey || slot.content) continue;
                if (slot.status !== "loading" && slot.errorDetails !== "页面刷新后生成已中断，请重新生成。"
                    && slot.errorDetails !== "未找到本次结果，请先查看素材库。") continue;
                const result = receipts?.value?.find((r) => r.nodeId === node.id && r.image.id === slot.id)?.image;
                if (result) {
                    Object.assign(slot, result);
                    delete slot.errorDetails;
                    delete slot.hostedPending;
                    if (!m.primaryImageId || m.primaryImageId === slot.id || !m.images.some((item) => item.id === m.primaryImageId)) {
                        Object.assign(m, { primaryImageId: slot.id, content: slot.content, storageKey: slot.storageKey,
                            naturalWidth: slot.naturalWidth, naturalHeight: slot.naturalHeight, mimeType: slot.mimeType, bytes: slot.bytes });
                    }
                    if (!m.images.some((item) => item.status === "loading")) { m.status = "success"; delete m.errorDetails; }
                } else if (!pending && m.status === "success" && m.storageKey?.startsWith("generated-") && m.primaryImageId &&
                    m.images.length === 1 && m.primaryImageId !== slot.id && slot.status === "error") {
                    // Earlier whole-node retries saved the primary resource with a fresh
                    // ID while leaving the single failed slot under the previous ID.
                    Object.assign(slot, { id: m.primaryImageId, status: "success", storageKey: m.storageKey, content: m.content ?? "",
                        naturalWidth: m.naturalWidth ?? 0, naturalHeight: m.naturalHeight ?? 0, bytes: m.bytes ?? 0, mimeType: m.mimeType ?? "" });
                    delete slot.errorDetails;
                }
            }
        }
    }

    async read<T = unknown>(collection: string, key: string) {
        if (collection === "projects" && await this.isPublishedProject(key)) return null;
        const record = await readDiskJson<StorageRecord<T>>(this.recordPath(collection, key));
        if (this.hosted && collection === "projects" && record?.value) await this.restoreGeneratedImages(record.value as unknown as CanvasDocument, true);
        return record;
    }

    async list(collection: string) {
        let records = (await readRows(this.collectionPath(collection))).map(({ row }) => row);
        if (this.hosted && collection === "projects") {
            const published = new Set((await this.list("publishedProjects")).map(({ key }) => key));
            records = records.filter(({ key }) => !published.has(key));
            await Promise.all(records.map((r) => r.value && this.restoreGeneratedImages(r.value as CanvasDocument, true)));
        }
        return records;
    }

    async inspectEntries(collection: string) {
        if (!publicStorageCollections.some((name) => name === collection)) throw new StorageError("STORAGE_INVALID");
        const records = (await this.list(collection)).filter((record) => record.value !== null);
        return Promise.all(records.map(async (record): Promise<StorageEntry> => {
            const binary = isBinary(collection);
            const file = binary ? this.binaryPath(collection, record.key, (record.value as { mime: string }).mime) : this.recordPath(collection, record.key);
            return { key: record.key, name: record.key, bytes: (await stat(file)).size, mimeType: binary ? (record.value as { mime: string }).mime : null };
        }));
    }

    inspectImagePreview(key: string) {
        return this.openAsset("previews", key);
    }

    /** 插件设置的正文不参与盘点，只解析以同步域信封开头的记录。 */
    private async listSyncDomains(collection: string) {
        const directory = this.collectionPath(collection), header = `{\n  "key": "${pluginSyncStoragePrefix}`;
        const texts = await Promise.all((await readNames(directory)).filter((name) => name.endsWith(".json")).map((name) => readDiskText(path.join(directory, name))));
        return texts.filter((text) => text.startsWith(header)).map((text) => {
            try { return JSON.parse(text) as StorageRecord; }
            catch { throw new StorageError("STORAGE_INVALID"); }
        });
    }

    async inspectReferences(resource: ArchiveResource, signal?: AbortSignal) {
        if (!archiveResourceSchema.safeParse(resource).success) throw new StorageError("STORAGE_INVALID");
        const references: StorageReference[] = [];
        for (const collection of referenceCollections(resource)) {
            signal?.throwIfAborted();
            const rows = collection === "library" ? [await this.read("library", "state")] : collection.startsWith("plugin:") ? await this.listSyncDomains(collection) : await this.list(collection);
            for (const row of rows) if (row) references.push(...collectStorageReferences(resource, collection, row.key, row.value));
        }
        signal?.throwIfAborted();
        return references;
    }

    async inspectUsage(): Promise<StorageUsage> {
        const [files, disk] = await Promise.all([readFileSizes(this.directory), statfs(this.directory)]);
        const categories: StorageCategoryUsage[] = [];
        const takeFiles = (prefix: string) => {
            let bytes = 0;
            let records = 0;
            for (const [name, size] of files) {
                if (!name.startsWith(`${prefix}/`)) continue;
                bytes += size;
                records += 1;
                files.delete(name);
            }
            return { bytes, records };
        };
        for (const id of publicStorageCollections) {
            const records = (await this.list(id)).filter((record) => record.value !== null);
            categories.push({ id, ...storageCategoryInfo[id], bytes: takeFiles(directories[id]).bytes, records: records.length });
        }
        const pluginDataUsage = [takeFiles(pluginData), takeFiles(pluginFiles)];
        categories.push({ id: "pluginData", ...storageCategoryInfo.pluginData, bytes: pluginDataUsage[0].bytes + pluginDataUsage[1].bytes, records: pluginDataUsage[0].records + pluginDataUsage[1].records });
        for (const [id, directory] of [["private", "private"], ["pluginPackages", "plugins"]] as const) {
            categories.push({ id, ...storageCategoryInfo[id], ...takeFiles(directory) });
        }
        categories.push({ id: "other", ...storageCategoryInfo.other, bytes: [...files.values()].reduce((sum, size) => sum + size, 0), records: files.size });
        return {
            scope: "workspace", categories, contentBytes: categories.reduce((sum, category) => sum + category.bytes, 0),
            usedBytes: (disk.blocks - disk.bfree) * disk.bsize, totalBytes: disk.blocks * disk.bsize, availableBytes: disk.bavail * disk.bsize,
        };
    }

    /** 删除没有被任何记录引用的原件及缩略图，返回删除的文件数与字节数。 */
    cleanup() {
        return this.commit(async () => {
            const subdirectories = async (parent: string) => (await readNames(path.join(this.directory, parent))).map((name) => path.join(parent, name));
            const [dataDirectories, fileDirectories] = await Promise.all([subdirectories(pluginData), subdirectories(pluginFiles)]);
            const used = new Set<string>();
            for (const directory of [...recordDirectories, ...dataDirectories]) {
                for (const { row } of await readRows(path.join(this.directory, directory))) collectStringValues(row.value, used);
            }
            let files = 0, bytes = 0;
            for (const directory of [...binaryDirectories, ...fileDirectories]) {
                for (const { base, row } of await readRows(path.join(this.directory, directory))) {
                    if (used.has(row.key)) continue;
                    const file = binaryFile(base, (row.value as { mime: string }).mime);
                    bytes += (await stat(file)).size;
                    files += 1;
                    await rm(`${base}.json`);
                    await rm(file);
                }
            }
            return { files, bytes };
        });
    }

    private commit<T>(operation: () => Promise<T>) {
        if (this.closing) return Promise.reject(new StorageError("STORAGE_UNAVAILABLE"));
        const pending = this.queue.then(operation);
        this.queue = pending.catch(() => undefined);
        return pending;
    }

    private async replace(collection: string, record: StorageRecord, clientId: string, beforeCommit?: () => void) {
        if (this.hosted && collection === "projects" && record.value) {
            await this.restoreGeneratedImages(record.value as CanvasDocument);
        }
        await writeDiskJson(this.recordPath(collection, record.key), record, beforeCommit);
        if (this.hosted && collection === "projects" && record.value === null) {
            await rm(this.recordPath("generatedImages", record.key), { force: true });
            await rm(this.recordPath("videoConnections", record.key), { force: true });
        }
        this.notify(collection, record.key, clientId);
        return record;
    }

    private notify(collection: string, key: string, clientId: string) {
        const event = { collection, key, clientId };
        for (const listener of this.listeners) {
            try { listener(event); }
            catch (error) { logger.error("存储变更通知失败", { collection, key, error }); }
        }
    }

    notifyTask(taskId: string) {
        this.notify("task", taskId, "models");
    }

    installArchive(install: ArchiveInstall, clientId: string) {
        return this.commit(async () => {
            const { target } = install;
            const [collection, key] = target.kind === "canvas" ? ["projects", target.document.id] : ["works", target.work.workId];
            if (collection === "projects" && await this.isPublishedProject(key)) throw new StorageError("STORAGE_INVALID");
            if ((await this.read(collection, key))?.value) return;
            for (const { resource, blob } of install.files) {
                const owner = resource.collection === "plugin-files" ? `plugin-files:${resource.owner}` : resource.collection;
                await this.writeAsset(owner, resource.key, Readable.from(Buffer.from(await blob.arrayBuffer())), blob.type, clientId);
            }
            if (target.kind === "canvas") {
                for (const thread of target.threads) await this.replace("chats", { key: thread.id, value: thread }, clientId);
                await this.replace(collection, { key, value: serializeCanvasDocument(target.document) }, clientId);
            } else await this.replace(collection, { key, value: serializeStandaloneWork(key, target.work), updatedAt: nextRecordUpdatedAt() }, clientId);
        });
    }

    createWork(key: string, value: unknown, clientId: string) {
        const work = serializeStandaloneWork(key, value);
        return this.commit(async () => {
            const previous = (await this.read<PluginStandaloneWork>("works", key))?.value;
            if (previous) return sameWorkOwner(previous, work) && previous.title === work.title;
            await this.replace("works", { key, value: work, updatedAt: nextRecordUpdatedAt() }, clientId);
            return true;
        });
    }

    compareWorkSync(key: string, expected: string | null, next: WorkSyncRecord, clientId: string) {
        if (key !== next.id) throw new StorageError("STORAGE_INVALID");
        return this.commit(async () => {
            const record = await this.read<PluginStandaloneWork>("works", key);
            const current = record?.value == null ? null : storedWorkSyncRecord(key, record.value, record.updatedAt);
            const digest = current && createHash("sha256").update(workSyncBaseline(current)).digest("hex");
            if (digest !== expected || !canCompareWorkSync(current, current, next)) return false;
            await this.replace("works", { key, value: next.work, updatedAt: next.updatedAt }, clientId);
            return true;
        });
    }

    writeChat(key: string, next: ChatSyncRecord | null, clientId: string, expected?: string | null) {
        if (next && next.id !== key) throw new StorageError("STORAGE_INVALID");
        return this.commit(async () => {
            const raw = await this.read("chats", key);
            const current = raw && storedChatSyncRecord(raw);
            let record = next;
            if (expected !== undefined) {
                const digest = current && createHash("sha256").update(chatSyncBaseline(current)).digest("hex");
                if (!next || expected !== digest || !canCompareChatSync(current, current, next)) return false;
                if (next.thread && (await this.read<CanvasDocument>("projects", next.projectId))?.value?.id !== next.projectId) return false;
            } else record = ordinaryChatWrite(current, next);
            if (record && (!current || !sameChatSyncRecord(current, record))) {
                return this.replace("chats", { key, value: record.thread, ...(!record.thread && { projectId: record.projectId, deletedAt: record.updatedAt }) }, clientId);
            }
            return raw ?? { key, value: null };
        });
    }

    updateWorkspaceConfig(change: WorkspaceConfigMutation, clientId: string) {
        return this.commit(async () => {
            const previous = await this.read("privateConfig", "workspace");
            const parsed = storedWorkspaceConfigSchema.safeParse(previous?.value ?? defaultWorkspaceConfig);
            if (!parsed.success) throw new StorageError("STORAGE_INVALID");
            const next = applyWorkspaceConfigMutation(parsed.data, change);
            if (!next) return false;
            await this.replace("privateConfig", { key: "workspace", value: next }, clientId);
            return true;
        });
    }

    comparePluginSyncData(owner: string, domainId: string, expected: string | null, next: PluginSyncDomainSnapshot, clientId: string) {
        return this.commit(async () => {
            if (!domainId.startsWith(owner + ":")) throw new StorageError("STORAGE_INVALID");
            const collection = "plugin:" + owner, key = pluginSyncStorageKey(domainId);
            const current = (await this.read<PluginSyncDomainSnapshot>(collection, key))?.value;
            const digest = current == null ? null : createHash("sha256").update(JSON.stringify(current)).digest("hex");
            if (digest !== expected) return false;
            if (current && current.dataVersion !== next.dataVersion) throw new StorageError("STORAGE_INVALID");
            await this.replace(collection, { key, value: next }, clientId);
            return true;
        });
    }

    deleteProject(key: string, deletion: ProjectDeletion, clientId: string) {
        return this.commit(async () => {
            if (await this.isPublishedProject(key)) throw new StorageError("STORAGE_INVALID");
            if (!projectDeletionSchema.safeParse(deletion).success || (deletion.expectedDocument && deletion.expectedDocument.id !== key)) throw new StorageError("STORAGE_INVALID");
            const current = await this.read<CanvasDocument>("projects", key);
            if (deletion.deletedAt !== undefined) {
                if (current && (current.deletedAt === deletion.deletedAt || Date.parse(current.value?.updatedAt ?? current.deletedAt!) > Date.parse(deletion.deletedAt))) return current;
            } else if (current && (current.value === null || (deletion.expectedDocument !== undefined && !isDeepStrictEqual(deletion.expectedDocument, current.value)))) {
                return current;
            }
            return this.replace("projects", { key, value: null, deletedAt: deletion.deletedAt ?? new Date().toISOString() }, clientId);
        });
    }

    save(collection: string, key: string, value: unknown, clientId: string) {
        if (isBinary(collection)) return Promise.reject(new StorageError("STORAGE_INVALID"));
        if (collection === "projects" && value === null) return this.deleteProject(key, {}, clientId);
        if (collection === "chats") return this.writeChat(key, value === null ? null : storedChatSyncRecord({ key, value: structuredClone(value) }), clientId).then((record) => {
            if (!record) throw new StorageError("STORAGE_INVALID");
            return record;
        });
        return this.commit(async () => {
            let updatedAt: string | undefined;
            if (collection === "projects" && value !== null) {
                if (await this.isPublishedProject(key)) throw new StorageError("STORAGE_INVALID");
                const result = canvasDocumentSchema.safeParse(value);
                if (!result.success || result.data.id !== key) throw new StorageError("STORAGE_INVALID");
                value = serializeCanvasDocument(value as CanvasDocument);
            } else if (collection === "works" && value !== null) {
                const work = serializeStandaloneWork(key, value);
                const previous = await this.read<PluginStandaloneWork>(collection, key);
                if (previous?.value && !sameWorkOwner(previous.value, work)) throw new StorageError("STORAGE_INVALID");
                value = work;
                updatedAt = nextRecordUpdatedAt(previous?.updatedAt);
            } else if (collection !== "library" && !collection.startsWith("plugin:") && !(collection === "privateConfig" && key === "workspace")) value = serializeStorageData(value);
            return this.replace(collection, { key, value, ...(updatedAt && { updatedAt }), ...(value === null && { deletedAt: new Date().toISOString() }) }, clientId);
        });
    }

    async isPublishedProject(key: string) {
        return this.hosted && (await this.read<string>("publishedProjects", key))?.value != null;
    }

    async readBoardPaymentPreference(boardId: string): Promise<BoardPaymentPreference> {
        const record = await this.read("privateConfig", "board-payment-" + boardId);
        return record ? boardPaymentPreferenceSchema.parse(record.value) : { mode: "first", revision: null };
    }

    saveBoardPaymentPreference(boardId: string, mode: "remind" | "automatic", revision: string | null | undefined) {
        return this.commit(async () => {
            const current = await this.readBoardPaymentPreference(boardId);
            // A slow generation must never re-enable automatic payments after a more recent change.
            if (revision === undefined) {
                if (mode !== "remind" || current.mode === "first") return current;
            } else if (revision !== current.revision) return null;
            const value = { mode, revision: randomUUID() };
            await this.replace("privateConfig", { key: "board-payment-" + boardId, value }, "board-payment");
            return value;
        });
    }

    canvasVideoConnection(projectId: string, receipt: { nodeId: string; identity: string; fingerprint?: string }, actorId?: number) {
        return this.commit(async () => {
            const document = (await this.read<CanvasDocument>("projects", projectId))?.value;
            const node = document?.nodes.find((item) => item.id === receipt.nodeId);
            const task = node?.metadata?.webVideoTask;
            if (!node || !task || !isWebVideoTaskOwner(projectId, node, task) || task.actorId !== actorId ||
                await canvasVideoIdentity(task) !== receipt.identity) return null;

            // 与项目写入共用队列。回执只可首次绑定，不能用编辑后的任务覆盖原连接。
            const file = this.recordPath("videoConnections", projectId);
            const records = await readDiskJson<Record<string, { identity: string; fingerprint: string }>>(file) ?? {};
            const key = JSON.stringify([actorId, node.id, task.runId]);
            const saved = records[key];
            if (saved) {
                if (saved.identity !== receipt.identity || (receipt.fingerprint && saved.fingerprint !== receipt.fingerprint)) return null;
                return saved.fingerprint;
            }
            if (!receipt.fingerprint) return null;
            records[key] = { identity: receipt.identity, fingerprint: receipt.fingerprint };
            await writeDiskJson(file, records);
            return receipt.fingerprint;
        });
    }

    async readPublication(key: string) {
        const [source, marker] = await Promise.all([
            readDiskJson<StorageRecord<CanvasDocument>>(this.recordPath("projects", key)),
            this.read<string>("publishedProjects", key),
        ]);
        return { document: source?.value, boardId: marker?.value };
    }

    async readBoardDocument(key: string) {
        const document = (await this.read<CanvasDocument>("projects", key))?.value;
        return document ? { document, version: this.boardDocumentVersion(document) } : null;
    }

    private boardDocumentVersion(document: CanvasDocument) {
        const snapshot = serializeCanvasDocument(document);
        for (const node of snapshot.nodes) {
            for (const image of node.metadata?.images ?? []) delete image.hostedPending;
        }
        return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    }

    saveBoardDocument(key: string, document: CanvasDocument, expectedVersion: string, clientId: string, beforeCommit?: () => void) {
        if (document.id !== key) throw new StorageError("STORAGE_INVALID");
        return this.commit(async () => {
            const current = await this.readBoardDocument(key);
            if (!current || current.version !== expectedVersion) return { saved: false as const, version: current?.version };
            const record = await this.replace("projects", {
                key, value: serializeCanvasDocument({ ...document, updatedAt: nextRecordUpdatedAt(current.document.updatedAt) }),
            }, clientId, beforeCommit);
            const saved = record.value as CanvasDocument;
            return { saved: true as const, document: saved, version: this.boardDocumentVersion(saved) };
        });
    }

    publishProject(sourceId: string, boardId: string, destination: FsStorage, title: string) {
        return this.commit(async () => {
            const published = await this.read<string>("publishedProjects", sourceId);
            if (published?.value === boardId) {
                if (!await destination.readBoardDocument(boardId)) throw new StorageError("STORAGE_UNAVAILABLE");
                return;
            }
            if (published?.value) throw new StorageError("STORAGE_INVALID");
            if ([...this.activeGenerations.keys()].some((key) => (JSON.parse(key) as string[])[0] === sourceId)) {
                throw Object.assign(new Error("An image is being generated for this project."), { status: 409 });
            }
            const source = (await this.read<CanvasDocument>("projects", sourceId))?.value;
            if (!source) throw new StorageError("STORAGE_INVALID");
            const document = { ...source, id: boardId, title };
            const threads = (await this.list("chats")).flatMap(({ value }) => {
                const thread = archiveThreadSchema.safeParse(value);
                return thread.success && thread.data.projectId === sourceId ? [{ ...thread.data, projectId: boardId }] : [];
            });
            for (const resource of archiveResources({ kind: "canvas", document, threads }).values()) {
                const collection = resource.collection === "plugin-files" ? "plugin-files:" + resource.owner : resource.collection;
                const asset = await this.openAsset(collection, resource.key);
                if (!asset) throw new StorageError("STORAGE_INVALID");
                try {
                    await destination.saveAsset(collection, resource.key, asset.handle.createReadStream({ autoClose: false }), asset.mime, "board-publication");
                } finally { await asset.handle.close(); }
            }
            for (const thread of threads) await destination.save("chats", thread.id, thread, "board-publication");
            await destination.save("projects", boardId, document, "board-publication");
            await this.replace("publishedProjects", { key: sourceId, value: boardId }, "board-publication");
            this.notify("projects", sourceId, "board-publication");
        });
    }

    trackPrivateImageGeneration(target: [string, string, string]) {
        return this.commit(async () => {
            if (await this.isPublishedProject(target[0])) throw new StorageError("STORAGE_INVALID");
            return this.trackImageGeneration(target);
        });
    }

    rememberBoardImageTarget(requestKey: string, target: [string, string, string] | undefined) {
        return this.commit(async () => {
            const stored = await this.read<{ target?: [string, string, string]; revision?: string }>("boardImageTargets", requestKey);
            if (stored?.value) {
                if (!isDeepStrictEqual(stored.value.target, target)) throw new StorageError("STORAGE_INVALID");
                return stored.value.revision;
            }
            const node = target && (await this.readBoardDocument(target[0]))?.document.nodes.find((entry) => entry.id === target[1]);
            const slot = node && target && node.metadata?.images?.find((entry) => entry.id === target[2]);
            const revision = node && slot ? this.boardNodeVersion(node) : undefined;
            await this.replace("boardImageTargets", { key: requestKey, value: { target, revision } }, "canvas-generation");
            return revision;
        });
    }

    private boardNodeVersion(node: CanvasDocument["nodes"][number]) {
        const normalized = structuredClone(node);
        for (const image of normalized.metadata?.images ?? []) delete image.hostedPending;
        return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
    }

    editAssetLibrary(edits: AssetLibraryEdits, clientId: string) {
        const change = assetLibraryEditsSchema.safeParse(structuredClone(edits));
        if (!change.success) return Promise.reject(new StorageError("STORAGE_INVALID"));
        return this.commit(async () => {
            const current = await this.read("library", "state");
            await this.replace("library", { key: "state", value: applyAssetEdits(current?.value ?? null, change.data) }, clientId);
        });
    }

    private async writeAsset(collection: string, key: string, source: Readable, mime: string, clientId: string, beforeCommit?: () => Promise<void>) {
        if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
        const target = this.binaryPath(collection, key, mime), temporary = `${target}.${randomUUID()}.tmp`;
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        try {
            await pipeline(source, createWriteStream(temporary, { mode: 0o600 }));
            await beforeCommit?.();
            await rename(temporary, target);
        } finally { await rm(temporary, { force: true }); }
        await writeDiskJson(this.recordPath(collection, key), { key, value: { mime } });
        this.notify(collection, key, clientId);
    }

    saveAsset(collection: string, key: string, source: Readable, mime: string, clientId: string, beforeCommit?: () => Promise<void>) {
        return this.commit(() => this.writeAsset(collection, key, source, mime, clientId, beforeCommit));
    }

    attachGeneratedImage(projectId: string, nodeId: string, image: CanvasNodeImage, expectedNodeVersion?: string) {
        return this.commit(async () => {
            const record = await this.read<CanvasDocument>("projects", projectId);
            const document = record?.value;
            if (record && !document) return;

            if (expectedNodeVersion !== undefined) {
                const node = document?.nodes.find((entry) => entry.id === nodeId);
                const slot = node?.metadata?.images?.find((entry) => entry.id === image.id);
                // Version mismatch: the node was updated by another concurrent generation
                // completing first on the same node.  Do not silently discard – the slot
                // may still exist in the latest document, so fall through and let the
                // generatedImages record carry the result for a future recovery pass.
                if (!node || !slot) return;
                if (this.boardNodeVersion(node) !== expectedNodeVersion) {
                    // Record into generatedImages so the slot can be recovered, but skip
                    // the project document write (we would overwrite a newer version).
                    logger.info("attachGeneratedImage: node version changed, saving to generatedImages only", {
                        projectId, nodeId, slotId: image.id,
                    });
                    const previous = await this.read<{ nodeId: string; image: CanvasNodeImage }[]>("generatedImages", projectId);
                    const saved = (previous?.value ?? []).filter((entry) => entry.nodeId !== nodeId || entry.image.id !== image.id);
                    await writeDiskJson(this.recordPath("generatedImages", projectId), { key: projectId, value: [...saved, { nodeId, image }] });
                    return;
                }
            }

            const previous = await this.read<{ nodeId: string; image: CanvasNodeImage }[]>("generatedImages", projectId);
            const saved = (previous?.value ?? []).filter((entry) => entry.nodeId !== nodeId || entry.image.id !== image.id);
            const before = expectedNodeVersion && document ? this.boardDocumentVersion(document) : undefined;
            await writeDiskJson(this.recordPath("generatedImages", projectId), { key: projectId, value: [...saved, { nodeId, image }] });
            if (!record || !document || !document.nodes.some((n) => n.id === nodeId && n.metadata?.images?.some((s) => s.id === image.id))) return;
            document.updatedAt = nextRecordUpdatedAt(document.updatedAt);
            const updated = await this.replace("projects", { ...record, value: serializeCanvasDocument(document) }, "canvas-generation");
            if (before) return { before, after: this.boardDocumentVersion(updated.value as CanvasDocument) };
        });
    }

    removeAsset(collection: string, key: string, clientId: string) {
        return this.commit(async () => {
            if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
            const record = await this.read<{ mime: string }>(collection, key);
            await rm(this.recordPath(collection, key), { force: true });
            if (record?.value) await rm(this.binaryPath(collection, key, record.value.mime), { force: true });
            this.notify(collection, key, clientId);
        });
    }

    async openAsset(collection: string, key: string) {
        if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
        const record = await this.read<{ mime: string }>(collection, key);
        if (!record?.value) return null;
        return { handle: await open(this.binaryPath(collection, key, record.value.mime), constants.O_RDONLY | constants.O_NOFOLLOW), mime: record.value.mime };
    }

    subscribe(listener: (event: StorageChange) => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    async close() {
        this.closing = true;
        try {
            await this.queue;
        } finally {
            this.listeners.clear();
            await this.lock.close();
        }
    }
}

async function readFileSizes(directory: string, prefix = ""): Promise<Map<string, number>> {
    const files = new Map<string, number>();
    for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            for (const [file, size] of await readFileSizes(directory, name)) files.set(file, size);
        } else if (entry.isFile()) {
            files.set(name, (await stat(path.join(directory, name))).size);
        }
    }
    return files;
}
