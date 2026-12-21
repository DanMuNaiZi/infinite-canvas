import { createHash, randomUUID } from "node:crypto";
import {
    filterPromptPack, parsePromptPack, promptSlots, type PromptPack,
} from "@infinite-canvas/shared/prompt-draw";
import {
    PromptDrawError, promptDrawConfigSchema, promptDrawInitialRevision,
    type PromptDrawAuditEntry, type PromptDrawCatalog, type PromptDrawConfig, type PromptDrawSummary, type PromptDrawVersion,
} from "@infinite-canvas/shared/prompt-draw-admin";
import { PromptDrawRepository, type PromptDrawCommitCheck } from "../storage/prompt-draw.js";
import builtinSource from "./character_gacha.json" with { type: "json" };

export { PromptDrawError } from "@infinite-canvas/shared/prompt-draw-admin";

function versionId(pack: PromptPack) {
    return createHash("sha256").update(JSON.stringify(pack)).digest("hex");
}

function catalogWithBuiltin(catalog: PromptDrawCatalog, builtin: PromptDrawVersion): PromptDrawCatalog {
    if (catalog.versions.some(version => version.id === builtin.id)) return catalog;
    return { ...catalog, versions: [builtin, ...catalog.versions] };
}

/** 业务只接收路由已验证的画布 ID 和操作者，权限在提交前由同一上下文再次校验。 */
export function createPromptDrawService(dataDir: string) {
    const repository = new PromptDrawRepository(dataDir);
    let builtin: Promise<{ pack: PromptPack; version: PromptDrawVersion }> | undefined;

    function loadBuiltin() {
        if (!builtin) {
            builtin = (async () => {
                const pack = parsePromptPack(builtinSource);
                const version: PromptDrawVersion = {
                    id: versionId(pack), packId: pack.id, name: pack.name, version: pack.version,
                    cardCount: pack.hotlist.length, slotCount: promptSlots(pack).length,
                    builtin: true, importedAt: null, importedBy: null,
                };
                await repository.storeVersion(version.id, pack);
                return { pack, version };
            })().catch(error => {
                builtin = undefined;
                throw error;
            });
        }
        return builtin;
    }

    async function initialCatalog(): Promise<PromptDrawCatalog> {
        const { version } = await loadBuiltin();
        return {
            config: {
                revision: promptDrawInitialRevision, enabled: true, maxRisk: 4,
                activeVersion: version.id, disabledVersions: [],
            },
            versions: [version],
        };
    }

    async function catalog(boardId: string): Promise<PromptDrawCatalog> {
        const initial = await initialCatalog();
        return catalogWithBuiltin(await repository.readCatalog(boardId) ?? initial, initial.versions[0]);
    }

    async function summary(boardId: string): Promise<PromptDrawSummary> {
        try {
            const stored = await repository.readCatalog(boardId);
            return stored ? {
                enabled: stored.config.enabled, maxRisk: stored.config.maxRisk, revision: stored.config.revision,
            } : { enabled: true, maxRisk: 4, revision: promptDrawInitialRevision };
        } catch {
            // 词库损坏只关闭抽卡入口，画布文档仍能正常读取和编辑。
            return { enabled: false, maxRisk: 4, revision: promptDrawInitialRevision, unavailable: true };
        }
    }

    async function audit(boardId: string) {
        return repository.readAudit(boardId);
    }

    async function pack(boardId: string) {
        const current = await catalog(boardId);
        if (!current.config.enabled) throw new PromptDrawError("PROMPT_DRAW_DISABLED", 403);
        const version = current.versions.find(item => item.id === current.config.activeVersion);
        if (!version) throw new PromptDrawError("PROMPT_DRAW_VERSION_NOT_FOUND", 404);
        if (current.config.disabledVersions.includes(version.id)) throw new PromptDrawError("PROMPT_DRAW_VERSION_DISABLED", 403);
        const raw = await repository.readVersion(version.id);
        if (!raw) throw new PromptDrawError("PROMPT_DRAW_UNAVAILABLE", 503);
        let parsed: PromptPack;
        try { parsed = parsePromptPack(raw); }
        catch { throw new PromptDrawError("PROMPT_DRAW_UNAVAILABLE", 503); }
        if (versionId(parsed) !== version.id) throw new PromptDrawError("PROMPT_DRAW_UNAVAILABLE", 503);
        return { config: current.config, version, pack: filterPromptPack(parsed, current.config.maxRisk) };
    }

    async function importPack(boardId: string, input: unknown, expectedRevision: string, actorId: number, beforeCommit: PromptDrawCommitCheck) {
        if (!Number.isSafeInteger(actorId) || actorId <= 0) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
        let imported: PromptPack;
        try { imported = parsePromptPack(input); }
        catch (error) {
            throw new PromptDrawError("PROMPT_DRAW_INVALID_PACK", 400, error instanceof Error ? error.message : undefined);
        }
        const initial = await initialCatalog();
        const id = versionId(imported);
        const next = await repository.commit(boardId, expectedRevision, initial, async stored => {
            const current = catalogWithBuiltin(stored, initial.versions[0]);
            await repository.storeVersion(id, imported);
            if (!current.versions.some(version => version.id === id)) {
                current.versions.push({
                    id, packId: imported.id, name: imported.name, version: imported.version,
                    cardCount: imported.hotlist.length, slotCount: promptSlots(imported).length,
                    builtin: false, importedAt: new Date().toISOString(), importedBy: actorId,
                });
            }
            return current;
        }, beforeCommit);
        await repository.appendAudit(boardId, {
            id: randomUUID(), actorId, action: "import",
            beforeRevision: expectedRevision, afterRevision: next.config.revision,
            versionId: id, createdAt: new Date().toISOString(),
        }).catch(() => undefined);
        return next;
    }

    async function configure(boardId: string, input: PromptDrawConfig, actorId: number, beforeCommit: PromptDrawCommitCheck) {
        if (!Number.isSafeInteger(actorId) || actorId <= 0) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
        const parsed = promptDrawConfigSchema.safeParse(input);
        if (!parsed.success) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
        const configuration = parsed.data;
        const initial = await initialCatalog();
        const current = await catalog(boardId);
        const action = configuration.activeVersion !== current.config.activeVersion ? "activate" : "configure";
        const next = await repository.commit(boardId, configuration.revision, initial, stored => {
            const current = catalogWithBuiltin(stored, initial.versions[0]);
            const ids = new Set(current.versions.map(version => version.id));
            if (!ids.has(configuration.activeVersion) || configuration.disabledVersions.some(id => !ids.has(id))) {
                throw new PromptDrawError("PROMPT_DRAW_VERSION_NOT_FOUND", 404);
            }
            if (configuration.enabled && configuration.disabledVersions.includes(configuration.activeVersion)) {
                throw new PromptDrawError("PROMPT_DRAW_VERSION_DISABLED", 400);
            }
            return { config: configuration, versions: current.versions };
        }, beforeCommit);
        await repository.appendAudit(boardId, {
            id: randomUUID(), actorId, action,
            beforeRevision: configuration.revision, afterRevision: next.config.revision,
            versionId: action === "activate" ? configuration.activeVersion : undefined, createdAt: new Date().toISOString(),
        }).catch(() => undefined);
        return next;
    }

    return { catalog, pack, summary, audit, importPack, configure };
}
