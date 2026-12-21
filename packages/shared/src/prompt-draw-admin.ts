import { z } from "zod";
import type { PromptPack } from "./prompt-draw.js";

export const promptDrawInitialRevision = "00000000-0000-4000-8000-000000000000";
export const promptDrawVersionIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const promptDrawConfigSchema = z.object({
    revision: z.string().uuid(),
    enabled: z.boolean(),
    maxRisk: z.number().int().min(0).max(5),
    activeVersion: promptDrawVersionIdSchema,
    disabledVersions: z.array(promptDrawVersionIdSchema),
}).strict().refine(value => new Set(value.disabledVersions).size === value.disabledVersions.length, {
    message: "词库停用版本不能重复",
});
export const promptDrawVersionSchema = z.object({
    id: promptDrawVersionIdSchema,
    packId: z.string().min(1),
    name: z.string().min(1),
    version: z.string().min(1),
    cardCount: z.number().int().positive(),
    slotCount: z.number().int().positive(),
    builtin: z.boolean(),
    importedAt: z.string().datetime().nullable(),
    importedBy: z.number().int().positive().nullable(),
}).strict();
export const promptDrawCatalogSchema = z.object({
    config: promptDrawConfigSchema,
    versions: z.array(promptDrawVersionSchema).nonempty(),
}).strict();
export const promptDrawAuditSchema = z.object({
    id: z.string().uuid(),
    actorId: z.number().int().positive(),
    action: z.enum(["configure", "import", "activate", "rollback"]),
    beforeRevision: z.string().uuid(),
    afterRevision: z.string().uuid(),
    versionId: promptDrawVersionIdSchema.optional(),
    createdAt: z.string().datetime(),
}).strict();
export const promptDrawImportSchema = z.object({
    revision: z.string().uuid(),
    pack: z.unknown().refine(value => value !== undefined, "请选择词库 JSON"),
}).strict();

export type PromptDrawConfig = z.infer<typeof promptDrawConfigSchema>;
export type PromptDrawVersion = z.infer<typeof promptDrawVersionSchema>;
export type PromptDrawCatalog = z.infer<typeof promptDrawCatalogSchema>;
export type PromptDrawAuditEntry = z.infer<typeof promptDrawAuditSchema>;
export type PromptDrawSummary = Pick<PromptDrawConfig, "revision" | "enabled" | "maxRisk"> & { unavailable?: true };
export type PromptDrawPack = { config: PromptDrawConfig; version: PromptDrawVersion; pack: PromptPack };

export const promptDrawErrors = {
    PROMPT_DRAW_DISABLED: "这个共享画布尚未启用提示词抽卡，请联系画布管理员",
    PROMPT_DRAW_UNAVAILABLE: "提示词库暂时无法读取，请联系画布管理员",
    PROMPT_DRAW_INVALID_PACK: "词库校验失败，请检查卡片、槽位和风险字段",
    PROMPT_DRAW_INVALID_CONFIG: "抽卡配置不正确，请刷新后重新设置",
    PROMPT_DRAW_VERSION_CONFLICT: "词库配置已被其他操作更新，请刷新后重试",
    PROMPT_DRAW_VERSION_NOT_FOUND: "所选词库版本不存在，请刷新后重新选择",
    PROMPT_DRAW_VERSION_DISABLED: "请先启用所选词库版本",
    PROMPT_DRAW_STORAGE_BUSY: "词库正在保存，请稍后重试",
} as const;
export type PromptDrawErrorCode = keyof typeof promptDrawErrors;

export class PromptDrawError extends Error {
    constructor(public code: PromptDrawErrorCode, public status: number, message?: string) {
        super(message ?? promptDrawErrors[code]);
    }
}
