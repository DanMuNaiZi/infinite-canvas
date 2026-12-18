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
const cardSchema = z.object({
    id: identifier,
    zh: text,
    en: text,
    tags: z.array(text),
    risk: z.number().int().min(0).max(5),
    minAge: z.number().int().min(18).max(120).optional(),
    probe: z.array(text).optional(),
});
const packSchema = z.object({
    schema: z.literal("pw.pack.v1"),
    id: identifier,
    name: text,
    version: text,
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
export type PromptDrawOptions = {
    view: PromptDrawView;
    seed: string;
    family?: string;
    medium?: string;
    maxRisk?: number;
    selected?: PromptSelection;
    locked?: string[];
    rerollSlot?: string;
};
export type PromptDrawResult = {
    seed: string;
    selected: PromptSelection;
    prompt: string;
    promptZh: string;
    skipped: string[];
};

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

/** 上传时拒绝重复 ID 和悬空引用，避免同一张卡在不同节点中产生不同含义。 */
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
        if (card.minAge !== undefined && card.minAge < 18) {
            throw new Error(`卡片 ${card.id} 的最小年龄不能低于 18 岁`);
        }
        const references = card.tags.filter(tag => tag.startsWith("x:"));
        const slot = references.length === 1 ? slotMap.get(references[0].slice(2)) : undefined;
        const subgroups = card.tags.filter(tag => tag.startsWith("sg:"));
        if (!slot || subgroups.some(tag => !slot.subgroups?.some(group => tag === `sg:${group.id}`))
            || (slot.mode === "sub" && subgroups.length !== 1)) {
            throw new Error(`卡片 ${card.id} 的槽位或子组引用不正确`);
        }
        if (/(?:^|[-_.\s])age(?:$|[-_.\s])|年龄/i.test(slot.id + " " + slot.name) && card.minAge === undefined) {
            throw new Error(`年龄槽卡片 ${card.id} 必须设置不低于 18 岁的 minAge`);
        }
    }
    return pack;
}

function adultCard(card: PromptCard): boolean {
    if (card.minAge !== undefined && card.minAge < 18) return false;
    // 绘本水粉是绘画媒介。该词库的英文风格名称含有 children。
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
    const wordAges = [...description.matchAll(new RegExp(`\\b(${wordNumber})[- ]+years?[- ]+(?:old|of age)\\b|\\bage[d]?\\s*[:=-]?\\s*(${wordNumber})\\b`, "gi"))];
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

/** 风险过滤在服务端读取词库时执行，浏览器无法通过提高滑块恢复被过滤的卡片。 */
export function filterPromptPack(pack: PromptPack, maxRisk = 2): PromptPack {
    if (!Number.isInteger(maxRisk) || maxRisk < 0 || maxRisk > 5) throw new Error("风险上限应为 0 至 5 的整数");
    return { ...pack, hotlist: pack.hotlist.filter(card => card.risk <= maxRisk && adultCard(card)) };
}

function selectedTag(pack: PromptPack, selected: PromptSelection, slot: string, prefix: string): string | undefined {
    return pack.hotlist.find(card => selected[slot]?.includes(card.id))?.tags.find(tag => tag.startsWith(prefix))?.slice(prefix.length);
}

/** 候选列表与抽取使用同一套风格族、媒介、风险和成年规则。 */
export function promptSlotCandidates(pack: PromptPack, slotId: string, options: PromptDrawOptions, selected = options.selected ?? {}): PromptCard[] {
    const family = options.family && options.family !== "any" ? options.family
        : slotId === "era" ? undefined : selectedTag(pack, selected, "era", "fam:");
    const medium = options.medium && options.medium !== "any" ? options.medium
        : slotId === "style-medium" ? undefined : selectedTag(pack, selected, "style-medium", "med:");
    return pack.hotlist.filter(card => {
        if (!card.tags.includes(`x:${slotId}`) || card.risk > (options.maxRisk ?? 2) || !adultCard(card)) return false;
        const families = card.tags.filter(tag => tag.startsWith("fam:"));
        if (family && family !== "any" && families.length && !families.includes("fam:any") && !families.includes(`fam:${family}`)) return false;
        const media = card.tags.filter(tag => tag.startsWith("med:"));
        return !medium || medium === "any" || !media.length || media.includes(`med:${medium}`);
    });
}

/** 每个槽使用独立随机流，视图切换和单槽重抽不会扰动其他槽的 seed。 */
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

function chooseCards(pool: PromptCard[], pick: z.infer<typeof pickSchema>, keep: string[] | undefined, random: () => number): string[] {
    const [minimum, maximum] = Array.isArray(pick) ? pick : [pick, pick];
    const retained = [...new Set(keep ?? [])].filter(id => pool.some(card => card.id === id));
    const requested = keep === undefined ? minimum + Math.floor(random() * (maximum - minimum + 1)) : Math.max(minimum, retained.length);
    const count = Math.min(pool.length, requested, maximum);
    const chosen = retained.slice(0, count);
    const candidates = pool.filter(card => !chosen.includes(card.id));
    while (chosen.length < count && candidates.length) {
        const index = Math.floor(random() * candidates.length);
        chosen.push(candidates.splice(index, 1)[0].id);
    }
    return chosen;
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
    const priority = ["era", "style-medium", "cam-shot", "attire-main"];
    const ordered = [...priority, ...slots.map(slot => slot.id).filter(id => !priority.includes(id))];
    for (const slotId of ordered) {
        if (!visible.has(slotId)) continue;
        const slot = slots.find(item => item.id === slotId);
        if (!slot) continue;
        const crop = selectedTag(pack, selected, "cam-shot", "crop:");
        const cropSkip = crop && pack.taxonomy.cropSkip && Object.hasOwn(pack.taxonomy.cropSkip, crop) ? pack.taxonomy.cropSkip[crop] : undefined;
        const onepiece = selected["attire-main"]?.some(id => cards.get(id)?.tags.includes("kind:onepiece"));
        if (cropSkip?.includes(slotId) || (slotId === "attire-bottom" && onepiece)) {
            skipped.push(slotId);
            continue;
        }
        const pool = promptSlotCandidates(pack, slotId, options, selected);
        const retain = locked.has(slotId) || (options.rerollSlot !== undefined && options.rerollSlot !== slotId);
        let keep: string[] | undefined;
        if (retain) keep = options.selected && Object.hasOwn(options.selected, slotId) ? options.selected[slotId] : [];
        const random = seededRandom(`${options.seed}\u0000${slotId}`);
        if (slot.mode === "sub") {
            selected[slotId] = (slot.subgroups ?? []).flatMap(group =>
                chooseCards(pool.filter(card => card.tags.includes(`sg:${group.id}`)), group.pick, keep, random));
        } else {
            selected[slotId] = chooseCards(pool, slot.mode === "single" ? 1 : slot.pick ?? [0, 1], keep, random);
        }
    }
    const chosen = pack.taxonomy.views[options.view].flatMap(slot => (selected[slot] ?? []).flatMap(id => cards.get(id) ?? []));
    return {
        seed: options.seed,
        selected,
        skipped,
        prompt: ["All depicted people are adults (18 years or older).", chosen.map(card => card.en).join(", ")].filter(Boolean).join(" "),
        promptZh: ["所有人物均为年满 18 周岁的成年人", ...chosen.map(card => card.zh)].join("，"),
    };
}
