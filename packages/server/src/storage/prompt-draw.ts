import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { tryLock } from "fs-native-extensions";
import {
    PromptDrawError, promptDrawAuditSchema, promptDrawCatalogSchema, promptDrawVersionIdSchema,
    type PromptDrawAuditEntry, type PromptDrawCatalog,
} from "@infinite-canvas/shared/prompt-draw-admin";
import { readDiskJson, writeDiskJson } from "./records.js";

const boardIdSchema = /^[\w-]{1,128}$/;
export type PromptDrawCommitCheck = () => void;

/** 词库正文不可变，画布配置是一次原子替换的版本指针。 */
export class PromptDrawRepository {
    private queue: Promise<unknown> = Promise.resolve();
    private readonly directory: string;

    constructor(dataDir: string) {
        this.directory = path.join(dataDir, "prompt-draw");
    }

    private async privateDirectory(...parts: string[]) {
        const directory = path.join(this.directory, ...parts);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (await realpath(directory) !== directory) throw new PromptDrawError("PROMPT_DRAW_UNAVAILABLE", 503);
        return directory;
    }

    private async catalogFile(boardId: string) {
        if (!boardIdSchema.test(boardId)) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
        return path.join(await this.privateDirectory("boards", boardId), "catalog.json");
    }

    async readCatalog(boardId: string): Promise<PromptDrawCatalog | null> {
        const value = await readDiskJson<unknown>(await this.catalogFile(boardId));
        if (value === null) return null;
        const parsed = promptDrawCatalogSchema.safeParse(value);
        if (!parsed.success) throw new PromptDrawError("PROMPT_DRAW_UNAVAILABLE", 503);
        return parsed.data;
    }

    async readVersion(id: string) {
        if (!promptDrawVersionIdSchema.safeParse(id).success) throw new PromptDrawError("PROMPT_DRAW_VERSION_NOT_FOUND", 404);
        return readDiskJson<unknown>(path.join(await this.privateDirectory("versions"), id + ".json"));
    }

    async storeVersion(id: string, value: unknown) {
        if (!promptDrawVersionIdSchema.safeParse(id).success) throw new PromptDrawError("PROMPT_DRAW_INVALID_PACK", 400);
        const file = path.join(await this.privateDirectory("versions"), id + ".json");
        const existing = await readDiskJson<unknown>(file).catch(error => {
            if (error instanceof SyntaxError) return null;
            throw error;
        });
        if (existing !== null && createHash("sha256").update(JSON.stringify(existing)).digest("hex") === id) return;
        await writeDiskJson(file, value);
    }

    async readAudit(boardId: string): Promise<PromptDrawAuditEntry[]> {
        if (!boardIdSchema.test(boardId)) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
        const value = await readDiskJson<unknown>(path.join(await this.privateDirectory("boards", boardId), "audit.json"));
        if (value === null) return [];
        const parsed = promptDrawAuditSchema.array().safeParse(value);
        if (!parsed.success) throw new PromptDrawError("PROMPT_DRAW_UNAVAILABLE", 503);
        return parsed.data.slice(-100).reverse();
    }

    appendAudit(boardId: string, entry: PromptDrawAuditEntry) {
        const operation = this.queue.then(async () => {
            if (!boardIdSchema.test(boardId)) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
            const file = path.join(await this.privateDirectory("boards", boardId), "audit.json");
            const current = await this.readAudit(boardId);
            await writeDiskJson(file, [...current.reverse(), entry].slice(-100));
        });
        this.queue = operation.catch(() => undefined);
        return operation;
    }

    commit(boardId: string, expectedRevision: string, initial: PromptDrawCatalog,
        update: (current: PromptDrawCatalog) => PromptDrawCatalog | Promise<PromptDrawCatalog>,
        beforeCommit: PromptDrawCommitCheck) {
        const operation = this.queue.then(async () => {
            const directory = await this.privateDirectory();
            let lock: FileHandle | undefined;
            try {
                lock = await open(path.join(directory, ".prompt-draw.lock"), "a+", 0o600);
                if (!tryLock(lock.fd)) throw new PromptDrawError("PROMPT_DRAW_STORAGE_BUSY", 409);
                const current = await this.readCatalog(boardId) ?? initial;
                if (current.config.revision !== expectedRevision) throw new PromptDrawError("PROMPT_DRAW_VERSION_CONFLICT", 409);
                const next = await update(structuredClone(current));
                next.config.revision = randomUUID();
                const parsed = promptDrawCatalogSchema.safeParse(next);
                if (!parsed.success) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
                const backupDirectory = await this.privateDirectory("boards", boardId, "backups");
                await writeDiskJson(path.join(backupDirectory, current.config.revision + ".json"), current);
                await writeDiskJson(await this.catalogFile(boardId), parsed.data, beforeCommit);
                return parsed.data;
            } finally { await lock?.close(); }
        });
        this.queue = operation.catch(() => undefined);
        return operation;
    }
}
