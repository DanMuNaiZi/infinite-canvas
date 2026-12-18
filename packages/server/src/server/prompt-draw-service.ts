import { createHash } from "node:crypto";
import {
    filterPromptPack, parsePromptPack, promptSlots, type PromptPack,
} from "@infinite-canvas/shared/prompt-draw";
import {
    PromptDrawError, promptDrawConfigSchema, promptDrawInitialRevision,
    type PromptDrawCatalog, type PromptDrawConfig, type PromptDrawSummary, type PromptDrawVersion,
} from "@infinite-canvas/shared/prompt-draw-admin";
import { PromptDrawRepository, type PromptDrawCommitCheck } from "../storage/prompt-draw.js";
import builtinSource from "./character_gacha.json" with { type: "json" };

export { PromptDrawError } from "@infinite-canvas/shared/prompt-draw-admin";

// 原始角色库 2.0.0 的年龄槽没有 minAge。仅将原版的完整年龄槽替换为已核对的成年选项。
const legacyAges = new Map([
    ["age-01", ["青春少女感（18–20）", "fresh youthful young woman, 18–20"]],
    ["age-02", ["校园青春（19–22）", "college-age youthful look, 19–22"]],
    ["age-03", ["轻熟知性（23–28）", "young intellectual woman, 23–28"]],
    ["age-04", ["成熟御姐（29–36）", "mature onee-san woman, 29–36"]],
    ["age-05", ["优雅熟龄（38–48）", "elegant mature woman, 38–48"]],
    ["age-06", ["银发贵族长者", "silver-haired noble elder"]],
    ["age-07", ["清秀少年", "delicate pretty young man"]],
    ["age-08", ["青年男性", "young adult man"]],
    ["age-09", ["成熟硬朗男性", "mature rugged man"]],
    ["age-10", ["沧桑叔系", "weathered older man"]],
    ["age-11", ["雌雄莫辨中性", "androgynous, gender-ambiguous beauty"]],
]);
const adultAges = new Map(builtinSource.hotlist.filter(card => card.tags.includes("x:identity-age")).map(card => [card.id, card]));

function normalizeCharacterImport(input: unknown) {
    if (!input || typeof input !== "object" || !("id" in input) || input.id !== "character_gacha"
        || !("version" in input) || input.version !== "2.0.0" || !("hotlist" in input) || !Array.isArray(input.hotlist)) return input;
    const ages = input.hotlist.filter(card => Array.isArray(card?.tags) && card.tags.includes("x:identity-age"));
    if (ages.length !== legacyAges.size || !ages.every(card => {
        const original = legacyAges.get(card.id);
        return original && card.minAge === undefined && original[0] === card.zh && original[1] === card.en;
    })) return input;
    const hotlist = input.hotlist.map(card => {
        if (!ages.includes(card)) return card;
        const adult = adultAges.get(card.id)!;
        return { ...card, zh: adult.zh, en: adult.en, minAge: adult.minAge };
    });
    return { ...input, hotlist };
}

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
                revision: promptDrawInitialRevision, enabled: true, maxRisk: 2,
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
            } : { enabled: true, maxRisk: 2, revision: promptDrawInitialRevision };
        } catch {
            // 词库损坏只关闭抽卡入口，画布文档仍能正常读取和编辑。
            return { enabled: false, maxRisk: 2, revision: promptDrawInitialRevision, unavailable: true };
        }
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
        try { imported = parsePromptPack(normalizeCharacterImport(input)); }
        catch (error) {
            throw new PromptDrawError("PROMPT_DRAW_INVALID_PACK", 400, error instanceof Error ? error.message : undefined);
        }
        const initial = await initialCatalog();
        const id = versionId(imported);
        return repository.commit(boardId, expectedRevision, initial, async stored => {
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
    }

    async function configure(boardId: string, input: PromptDrawConfig, actorId: number, beforeCommit: PromptDrawCommitCheck) {
        if (!Number.isSafeInteger(actorId) || actorId <= 0) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
        const parsed = promptDrawConfigSchema.safeParse(input);
        if (!parsed.success) throw new PromptDrawError("PROMPT_DRAW_INVALID_CONFIG", 400);
        const configuration = parsed.data;
        const initial = await initialCatalog();
        return repository.commit(boardId, configuration.revision, initial, stored => {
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
    }

    return { catalog, pack, summary, importPack, configure };
}
