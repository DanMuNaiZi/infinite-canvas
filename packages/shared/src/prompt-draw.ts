import { z } from "zod";

export const promptDrawViews = ["minimal", "fast", "common", "full"] as const;
export type PromptDrawView = typeof promptDrawViews[number];

const identifier = z.string().trim().min(1).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
    .refine(value => value !== "prototype" && !Object.hasOwn(Object.prototype, value), "标识符包含对象保留属性名");
const text = z.string().trim().min(1);
const pickSchema = z.union([
    z.number().int().nonnegative(),
    z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
        .refine(([minimum, maximum]) => minimum <= maximum),
]);
const subgroupSchema = z.object({ id: identifier, name: text, pick: pickSchema });
const slotSchema = z.object({
    id: identifier,
    name: text,
    mode: z.enum(["single", "multi", "sub"]),
    pick: pickSchema.optional(),
    subgroups: z.array(subgroupSchema).optional(),
});
const weightedTextSchema = z.union([
    text,
    z.object({ t: text, w: z.number().finite().nonnegative().optional() }).strict(),
]);
const cardSchema = z.object({
    id: identifier,
    zh: text,
    en: text,
    tags: z.array(text),
    risk: z.number().int().min(0).max(5),
    minAge: z.number().int().min(18).max(120).optional(),
    probe: z.array(text).optional(),
    alts: z.array(weightedTextSchema).optional(),
    tpl: text.optional(),
    vars: z.record(identifier, z.array(weightedTextSchema)).optional(),
    noRandom: z.boolean().optional(),
    facets: z.record(z.string(), z.unknown()).optional(),
});
const packSchema = z.object({
    schema: z.literal("pw.pack.v1"),
    id: identifier,
    name: text,
    version: text,
    shield: text.optional(),
    tiers: z.record(z.string(), z.record(z.string(), z.array(text))).optional(),
    taxonomy: z.object({
        schema: z.literal("pw.taxonomy.v1"),
        groups: z.array(z.object({ id: identifier, name: text, slots: z.array(slotSchema).nonempty() })).nonempty(),
        views: z.object({
            minimal: z.array(identifier).nonempty(),
            fast: z.array(identifier).nonempty(),
            common: z.array(identifier).nonempty(),
            full: z.array(identifier).nonempty(),
        }),
        cropSkip: z.record(identifier, z.array(identifier)).optional(),
    }),
    hotlist: z.array(cardSchema).nonempty(),
});

export type PromptCard = z.infer<typeof cardSchema>;
export type PromptPack = Omit<z.infer<typeof packSchema>, "hotlist"> & { hotlist: PromptCard[] };
export type PromptSlot = z.infer<typeof slotSchema>;
export type PromptSelection = Record<string, string[]>;
export type PromptSlotState = "none" | "random" | string[] | { from: string[] };
export type PromptDrawOptions = {
    view: PromptDrawView;
    seed: string;
    family?: string;
    medium?: string;
    maxRisk?: number;
    selected?: PromptSelection;
    slotStates?: Record<string, PromptSlotState>;
    locked?: string[];
    rerollSlot?: string;
};
export type PromptDrawResult = {
    seed: string;
    selected: PromptSelection;
    prompt: string;
    promptZh: string;
    skipped: string[];
    slotStates?: Record<string, PromptSlotState>;
    seedHistory?: string[];
};

/** 槽位抽取顺序。高优先级槽位先确定，后续槽位只能在兼容候选中选择。 */
export const DRAW_PRIORITY = [
    "era", "identity-age", "identity-region", "identity-species", "identity-role", "cast-relation", "classic-preset", "narrative-state",
    "style-medium", "style-sub", "cam-shot", "cam-angle",
    "scene-place", "env-time", "env-weather", "light", "scene-surface",
    "face-shape", "hair-style", "body-archetype", "body-proportion", "body-bust-size", "body-chest",
    "body-waist", "body-hips", "body-legs", "body-shoulder", "body-back-arm", "body-texture", "body-bearing",
    "pose-main", "pose-angle", "attire-main", "attire-fabric", "attire-cut", "attire-bottom", "attire-state",
    "attire-legwear", "attire-shoes", "attire-pattern", "acc-wear", "theme-gear", "attire-detail",
    "expr-gaze", "expr-eye-mood", "expr-mouth", "expr-micro", "mood", "prop-hand", "pose-interact",
    "pose-hand", "pose-leg", "pose-motion", "face-brow", "face-eyes", "face-iris", "face-nose", "face-lips",
    "face-ear", "face-skin", "face-makeup", "hair-bangs", "hair-color", "scene-fg", "scene-bg-density",
    "cam-lens", "style-tone", "style-texture", "meta-ratio", "meta-layout", "shield",
] as const;

/** 可供导入词库覆盖的规则开关。 */
export const GACHA_RULES = {
    identityOutfitLock: true,
    narrativeOutfitLock: true,
    roleSceneLock: true,
    underLayerWithLock: true,
    maleFilter: true,
    multiFilter: true,
} as const;

export const MALE_EXCLUDE_IDS = new Set([
    "age-07", "age-08", "age-09", "age-10", "arch-15", "arch-16", "arch-17", "arch-18",
    "bchest-07", "bwaist-06", "hw-ex-08", "hw-ex-09", "hw-pl-01", "hw-pl-10",
]);

export const MULTI_EXCLUDE_IDS = new Set([
    "cast-02", "cast-03", "cast-04", "cast-05", "cast-06", "cast-07", "cast-08",
    "xe-07", "nr-exn-02", "sy-his-05", "sy-exn-01", "sy-exn-04", "preset-yuri",
    "hw-tb-10", "hw-sc-15", "hw-pl-02", "hw-pl-09",
]);

/** 可由词库扩展的互斥 facet 表。卡片自身的 facets 字段优先，静态表用于兼容旧词库。 */
export const CARD_FACETS: Readonly<Record<string, Readonly<Record<string, string | readonly string[]>>>> = {};

export function promptSlots(pack: PromptPack): PromptSlot[] {
    return pack.taxonomy.groups.flatMap(group => group.slots);
}

export function promptDrawFilters(pack: PromptPack) {
    const families = new Map([["modern", "现代"], ["east", "东方"], ["west", "西方"]]);
    const media = new Map([["photo", "摄影"], ["anime", "动漫"], ["paint", "绘画"], ["graphic", "平面"], ["3d", "3D"]]);
    const tags = [...new Set(pack.hotlist.flatMap(card => card.tags))];
    return {
        families: tags.filter(tag => tag.startsWith("fam:") && tag !== "fam:any")
            .map(tag => ({ id: tag.slice(4), name: families.get(tag.slice(4)) ?? tag.slice(4) })),
        media: tags.filter(tag => tag.startsWith("med:"))
            .map(tag => ({ id: tag.slice(4), name: media.get(tag.slice(4)) ?? tag.slice(4) })),
    };
}

/** 上传时拒绝重复 ID、无效槽位引用和重复视图引用。 */
export function parsePromptPack(input: unknown): PromptPack {
    const parsed = packSchema.safeParse(input);
    if (!parsed.success) throw new Error("词库格式不正确，请检查 pw.pack.v1、taxonomy 和卡片字段");
    const pack = parsed.data;
    const slots = promptSlots(pack);
    const slotMap = new Map(slots.map(slot => [slot.id, slot]));
    if (new Set(pack.taxonomy.groups.map(group => group.id)).size !== pack.taxonomy.groups.length
        || slotMap.size !== slots.length
        || new Set(pack.hotlist.map(card => card.id)).size !== pack.hotlist.length) {
        throw new Error("词库的分组、槽位或卡片 ID 重复");
    }
    for (const slot of slots) {
        if (slot.mode === "sub" && (!slot.subgroups?.length
            || new Set(slot.subgroups.map(group => group.id)).size !== slot.subgroups.length)) {
            throw new Error(`槽位 ${slot.id} 的子组不正确`);
        }
    }
    for (const references of [...Object.values(pack.taxonomy.views), ...Object.values(pack.taxonomy.cropSkip ?? {})]) {
        if (new Set(references).size !== references.length || references.some(id => !slotMap.has(id))) {
            throw new Error("词库视图或景别规则引用了重复或不存在的槽位");
        }
    }
    for (const card of pack.hotlist) {
        if (card.tags.some(tag => /^(?:fam|med|crop|kind):/.test(tag) && !identifier.safeParse(tag.slice(tag.indexOf(":") + 1)).success)) {
            throw new Error(`卡片 ${card.id} 的筛选标签不正确`);
        }
        const references = card.tags.filter(tag => tag.startsWith("x:"));
        const slot = references.length === 1 ? slotMap.get(references[0].slice(2)) : undefined;
        if (slot?.id === "identity-age" && !adultCard(card)) {
            throw new Error(`年龄槽卡片 ${card.id} 必须为 18 岁或以上`);
        }
        const subgroups = card.tags.filter(tag => tag.startsWith("sg:"));
        if (!slot || subgroups.some(tag => !slot.subgroups?.some(group => tag === `sg:${group.id}`))
            || (slot.mode === "sub" && subgroups.length !== 1)) {
            throw new Error(`卡片 ${card.id} 的槽位或子组引用不正确`);
        }
    }
    return pack;
}

function adultCard(card: PromptCard): boolean {
    if (card.minAge !== undefined && card.minAge < 18) return false;
    const description = card.tags.includes("x:style-sub") && card.en === "children storybook gouache"
        ? card.zh : `${card.zh} ${card.en}`;
    if (/\b(?:child|children|infant|toddler|underage|preteen|teenager|teenage|schoolgirl|schoolboy|loli|shota)\b|未成年|幼女|幼童|儿童|小学生|初中生|高中生|萝莉|正太/i.test(description)) return false;
    if (/(?:未满|不满|小于|不足|<|＜)\s*(?:18|十八)\s*[周虚]?岁|\bage(?:d)?\s*(?:under|<)\s*18\b|\bunder[- ]+(?:the age of[- ]+)?18[- ]+years?[- ]+(?:old|of age)\b/i.test(description)) return false;
    const ages = [...description.matchAll(/(?:\bage(?:d)?\s*[:：=-]?\s*(\d{1,3})(?!\d)|年龄\s*[:：]?\s*(\d{1,3})(?!\d)|(?<!\d)(\d{1,3})(?:\s*[–—-]\s*(\d{1,3}))?\s*(?:[- ]?years?[- ]?(?:old\b|of age\b)|[- ]?y(?:o|\/o)\b|岁))/gi)]
        .flatMap(match => match.slice(1).filter(value => value !== undefined).map(Number));
    if (ages.some(age => age < 18)) return false;
    const smallNumbers = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
    const tens = "twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety";
    const wordNumber = `(?:(?:${tens})(?:[- ](?:${smallNumbers.slice(1, 10).join("|")}))?|${smallNumbers.join("|")})`;
    const wordAges = [...description.matchAll(new RegExp(`\\b(${wordNumber})[- ]+years?[- ]+(?:old|of age)\\b|\\bage(?:d)?\\s*[:=-]?\\s*(${wordNumber})\\b`, "gi"))];
    if (wordAges.some(match => {
        const number = smallNumbers.indexOf((match[1] ?? match[2]).toLowerCase());
        return number >= 0 && number < 18;
    }) || /(?:^|[^零〇一二三四五六七八九十百\d])(?:[零〇一二三四五六七八九]|十[一二三四五六七]?)[周虚]?岁/.test(description)) return false;
    if (!card.tags.includes("x:identity-age")) return true;
    if (ages.length || wordAges.length || /(?:十八|十九|[二三四五六七八九]十[一二三四五六七八九]?)[周虚]?岁/.test(description)) return true;
    const age = description.match(/(?:^|[^\d])(\d{1,2})\s*(?:[–—-]\s*(\d{1,2})|\+|岁|[- ]?years?[- ]?old)/i);
    if (age) return Number(age[1]) >= 18 && (age[2] === undefined || Number(age[2]) >= 18);
    return /\badult\b|\bmature\b|\belder\b|\bolder (?:man|woman)\b|成年|成熟|熟龄|长者|叔系/i.test(description);
}

export function filterPromptPack(pack: PromptPack, maxRisk = 4): PromptPack {
    if (!Number.isInteger(maxRisk) || maxRisk < 0 || maxRisk > 5) throw new Error("风险上限应为 0 至 5 的整数");
    return { ...pack, hotlist: pack.hotlist.filter(card => card.risk <= maxRisk && adultCard(card)) };
}

function selectedTag(pack: PromptPack, selected: PromptSelection, slot: string, prefix: string): string | undefined {
    return pack.hotlist.find(card => selected[slot]?.includes(card.id))?.tags.find(tag => tag.startsWith(prefix))?.slice(prefix.length);
}

export function promptSlotCandidates(pack: PromptPack, slotId: string, options: PromptDrawOptions, selected = options.selected ?? {}): PromptCard[] {
    const family = options.family && options.family !== "any" ? options.family
        : slotId === "era" ? undefined : selectedTag(pack, selected, "era", "fam:");
    const medium = options.medium && options.medium !== "any" ? options.medium
        : slotId === "style-medium" ? undefined : selectedTag(pack, selected, "style-medium", "med:");
    return pack.hotlist.filter(card => {
        if (!card.tags.includes(`x:${slotId}`) || card.risk > (options.maxRisk ?? 4) || !adultCard(card)) return false;
        const families = card.tags.filter(tag => tag.startsWith("fam:"));
        if (family && family !== "any" && families.length && !families.includes("fam:any") && !families.includes(`fam:${family}`)) return false;
        const media = card.tags.filter(tag => tag.startsWith("med:"));
        return !medium || medium === "any" || !media.length || media.includes(`med:${medium}`);
    });
}

function seededRandom(seed: string): () => number {
    let state = 2166136261;
    for (let index = 0; index < seed.length; index++) state = Math.imul(state ^ seed.charCodeAt(index), 16777619);
    return () => {
        state += 0x6d2b79f5;
        let value = Math.imul(state ^ state >>> 15, 1 | state);
        value ^= value + Math.imul(value ^ value >>> 7, 61 | value);
        return ((value ^ value >>> 14) >>> 0) / 4294967296;
    };
}

function textOf(value: string | { t: string; w?: number }): string {
    return typeof value === "string" ? value : value.t;
}

function chooseWeighted(values: Array<string | { t: string; w?: number }>, random: () => number): string {
    const total = values.reduce((sum, value) => sum + Math.max(0, typeof value === "string" ? 1 : value.w ?? 1), 0);
    let remaining = random() * (total || values.length);
    for (const value of values) {
        remaining -= Math.max(0, typeof value === "string" ? 1 : value.w ?? 1);
        if (remaining <= 0) return textOf(value);
    }
    return textOf(values[values.length - 1]);
}

function renderCard(card: PromptCard, random: () => number): string {
    if (card.tpl && card.vars) {
        return card.tpl.replace(/\{(\w+)\}/g, (match, key: string) => {
            const values = card.vars?.[key];
            return values?.length ? chooseWeighted(values, random) : match;
        });
    }
    const values = [card.en, ...(card.alts ?? [])];
    return values.length > 1 ? chooseWeighted(values, random) : card.en;
}

function cardFacetValues(card: PromptCard): Record<string, string[]> {
    const facets = card.facets ?? CARD_FACETS[card.id];
    if (facets && typeof facets === "object") {
        return Object.fromEntries(Object.entries(facets).map(([key, value]) => [
            key, Array.isArray(value) ? value.map(String) : [String(value)],
        ]));
    }
    return {};
}

function facetsCompatible(a: PromptCard, chosen: PromptCard[]): boolean {
    const aFacets = cardFacetValues(a);
    for (const current of chosen) {
        const currentFacets = cardFacetValues(current);
        for (const [key, values] of Object.entries(aFacets)) {
            const overlap = values.some(value => currentFacets[key]?.includes(value));
            if (overlap && key.startsWith("exclusive:")) return false;
        }
    }
    return true;
}

function chooseCards(pool: PromptCard[], pick: z.infer<typeof pickSchema>, keep: string[] | undefined, random: () => number, chosenCards: PromptCard[] = []): PromptCard[] {
    const [minimum, maximum] = Array.isArray(pick) ? pick : [pick, pick];
    const retained = [...new Set(keep ?? [])].map(id => pool.find(card => card.id === id)).filter((card): card is PromptCard => !!card);
    const requested = keep === undefined ? minimum + Math.floor(random() * (maximum - minimum + 1)) : Math.max(minimum, retained.length);
    const count = Math.min(pool.length, requested, maximum);
    const chosen = retained.slice(0, count);
    const candidates = pool.filter(card => !chosen.some(item => item.id === card.id));
    while (chosen.length < count && candidates.length) {
        const index = Math.floor(random() * candidates.length);
        const [candidate] = candidates.splice(index, 1);
        if (facetsCompatible(candidate, [...chosenCards, ...chosen])) chosen.push(candidate);
    }
    return chosen;
}

function slotState(options: PromptDrawOptions, slotId: string, visible: boolean): PromptSlotState {
    if (options.slotStates && Object.hasOwn(options.slotStates, slotId)) return options.slotStates[slotId];
    return visible ? "random" : "none";
}

export function drawPrompt(pack: PromptPack, options: PromptDrawOptions): PromptDrawResult {
    if (!promptDrawViews.includes(options.view)) throw new Error("抽卡视图不正确");
    if (options.maxRisk !== undefined && (!Number.isInteger(options.maxRisk) || options.maxRisk < 0 || options.maxRisk > 5)) throw new Error("风险上限应为 0 至 5 的整数");
    const slots = promptSlots(pack);
    const visible = new Set(pack.taxonomy.views[options.view]);
    const selected: PromptSelection = {};
    const skipped: string[] = [];
    const locked = new Set(options.locked ?? []);
    const cards = new Map(pack.hotlist.map(card => [card.id, card]));
    const states = Object.fromEntries(slots.map(slot => [slot.id, slotState(options, slot.id, visible.has(slot.id))])) as Record<string, PromptSlotState>;
    const ordered = [...DRAW_PRIORITY, ...slots.map(slot => slot.id).filter(id => !DRAW_PRIORITY.includes(id as typeof DRAW_PRIORITY[number]))];
    const selectedCards: PromptCard[] = [];
    for (const slotId of ordered) {
        if (!visible.has(slotId) && !options.slotStates?.hasOwnProperty(slotId)) continue;
        const slot = slots.find(item => item.id === slotId);
        if (!slot) continue;
        const state = states[slotId];
        if (state === "none") { skipped.push(slotId); continue; }
        if (Array.isArray(state) && state.length === 0) { skipped.push(slotId); continue; }
        if (options.rerollSlot && options.selected && !Object.hasOwn(options.selected, slotId)
            && !Object.hasOwn(options.slotStates ?? {}, slotId)) {
            skipped.push(slotId);
            continue;
        }
        const selectedIds = options.selected?.[slotId] ?? (Array.isArray(state) ? state : undefined);
        const retained = (locked.has(slotId) || options.rerollSlot !== slotId) && selectedIds
            ? selectedIds.map(id => cards.get(id)).filter((card): card is PromptCard => !!card
                && card.tags.includes(`x:${slotId}`))
            : [];
        if (retained.length) {
            selected[slotId] = retained.map(card => card.id);
            selectedCards.push(...retained);
            continue;
        }
        const crop = selectedTag(pack, selected, "cam-shot", "crop:");
        const cropSkip = crop && pack.taxonomy.cropSkip?.[crop];
        const onepiece = selected["attire-main"]?.some(id => cards.get(id)?.tags.includes("kind:onepiece"));
        if (cropSkip?.includes(slotId) || (slotId === "attire-bottom" && onepiece)) {
            skipped.push(slotId);
            continue;
        }
        let pool = promptSlotCandidates(pack, slotId, options, selected);
        if (state && typeof state === "object" && !Array.isArray(state) && "from" in state) {
            const ids = new Set(state.from);
            pool = pool.filter(card => ids.has(card.id));
        }
        const randomState = state === "random" || (state && typeof state === "object" && !Array.isArray(state) && "from" in state);
        if (randomState && GACHA_RULES.maleFilter) {
            pool = pool.filter(card => !card.noRandom && !MALE_EXCLUDE_IDS.has(card.id));
        }
        if (randomState && GACHA_RULES.multiFilter) {
            pool = pool.filter(card => !MULTI_EXCLUDE_IDS.has(card.id));
        }
        const random = seededRandom(`${options.seed}\u0000${slotId}`);
        const keep = options.rerollSlot === slotId ? undefined
            : locked.has(slotId) || selectedIds !== undefined ? selectedIds ?? [] : undefined;
        const choices = slot.mode === "sub"
            ? (slot.subgroups ?? []).flatMap(group => chooseCards(pool.filter(card => card.tags.includes(`sg:${group.id}`)), group.pick, keep, random, selectedCards))
            : chooseCards(pool, slot.mode === "single" ? 1 : slot.pick ?? [0, 1], keep, random, selectedCards);
        if (choices.length) {
            selected[slotId] = choices.map(card => card.id);
            selectedCards.push(...choices);
        } else skipped.push(slotId);
    }
    const chosen = pack.taxonomy.views[options.view].flatMap(slot => (selected[slot] ?? []).map(id => cards.get(id)).filter((card): card is PromptCard => !!card));
    const random = seededRandom(`${options.seed}\u0000render`);
    const rendered = chosen.map(card => renderCard(card, random));
    return {
        seed: options.seed,
        selected,
        skipped,
        slotStates: states,
        seedHistory: [options.seed],
        prompt: ["All depicted people are adults (18 years or older).", rendered.join(", ")].filter(Boolean).join(" "),
        promptZh: ["所有人物均为年满 18 周岁的成年人", ...chosen.map(card => card.zh)].join("，"),
    };
}

function keywordText(card: PromptCard): string {
    const parts = [card.id, card.zh, card.en, ...(card.alts ?? []).map(textOf), ...(card.probe ?? [])];
    if (card.tpl) parts.push(card.tpl);
    for (const values of Object.values(card.vars ?? {})) parts.push(...values.map(textOf));
    return parts.join(" ‖ ").toLowerCase();
}

/** 将关键词转换为槽位的 {from:[ids]} 状态，可直接传给 drawPrompt。 */
export function composeKeywords(pack: PromptPack, keywords: string | string[], options: { maxPerSlot?: number } = {}) {
    const list = (Array.isArray(keywords) ? keywords : keywords.split(/[\s,，、;；|/]+/))
        .map(value => value.trim().toLowerCase()).filter((value, index, values) => value && values.indexOf(value) === index);
    const slots: Record<string, { from: string[] }> = {};
    const hits: Record<string, number> = {};
    const keywordSlots: Record<string, string[]> = {};
    const maxPerSlot = options.maxPerSlot && options.maxPerSlot > 0 ? options.maxPerSlot : undefined;
    for (const slot of promptSlots(pack)) {
        const ids: string[] = [];
        for (const card of pack.hotlist.filter(item => item.tags.includes(`x:${slot.id}`))) {
            const matches = list.filter(keyword => keywordText(card).includes(keyword));
            if (!matches.length) continue;
            ids.push(card.id);
            for (const keyword of matches) (keywordSlots[keyword] ??= []).push(slot.id);
        }
        if (ids.length) {
            const unique = [...new Set(ids)];
            slots[slot.id] = { from: maxPerSlot ? unique.slice(0, maxPerSlot) : unique };
            hits[slot.id] = slots[slot.id].from.length;
        }
    }
    return {
        keywords: list,
        slots,
        hits,
        kw: Object.fromEntries(Object.entries(keywordSlots).map(([keyword, ids]) => [keyword, [...new Set(ids)].length])),
        totalSlots: Object.keys(slots).length,
        totalCards: Object.values(hits).reduce((sum, value) => sum + value, 0),
    };
}
