import { useEffect, useMemo, useState } from "react";
import { CheckCheck, Dice5, LockKeyhole, RotateCcw, UnlockKeyhole } from "lucide-react";
import { nanoid } from "nanoid";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import {
    drawPrompt,
    promptDrawFilters,
    promptSlotCandidates,
    promptSlots,
    composeKeywords,
    type PromptDrawOptions,
    type PromptPack,
    type PromptSlotState,
} from "@infinite-canvas/shared/prompt-draw";
import { CanvasDialog } from "./canvas-dialog";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { usePromptDrawAccess, usePromptDrawPack } from "@workbench/lib/prompt-draw";
import { useThemeStore } from "@workbench/stores/use-theme-store";

type PromptDrawDialogProps = {
    open: boolean;
    onClose: () => void;
    onReplace?: (prompt: string) => void;
    onAppend?: (prompt: string) => void;
    onInsert?: (prompt: string) => Promise<void>;
};

const views = [
    ["minimal", "精简"],
    ["fast", "快捷"],
    ["common", "常用"],
    ["full", "完整"],
] as const;

export function CanvasPromptDrawDialog({ open, onClose, ...actions }: PromptDrawDialogProps) {
    const access = usePromptDrawAccess();
    const query = usePromptDrawPack(open ? access : undefined);
    useEffect(() => {
        if (open && !access) onClose();
    }, [access, onClose, open]);

    return <CanvasDialog title="提示词抽卡" open={open && !!access} onClose={onClose} width={1080}>
        <div data-canvas-no-zoom onWheelCapture={(event) => event.stopPropagation()}>
            {query.isPending ? <p role="status" className="py-12 text-center text-sm opacity-60">正在读取词库…</p>
                : query.isError ? <div className="space-y-3 py-12 text-center">
                    <p role="alert" className="text-sm">{query.error.message}</p>
                    <Button variant="ghost" onClick={() => void query.refetch()}>重新读取</Button>
                </div>
                    : query.data && access ? <PromptDrawComposer
                        key={`${access.boardId}:${query.data.revision}:${query.data.maxRisk}`}
                        pack={query.data.pack}
                        maxRisk={query.data.maxRisk}
                        canEdit={access.canEdit}
                        {...actions}
                    /> : null}
        </div>
    </CanvasDialog>;
}

function PromptDrawComposer({ pack, maxRisk, canEdit, onReplace, onAppend, onInsert }: {
    pack: PromptPack;
    maxRisk: number;
    canEdit: boolean;
} & Omit<PromptDrawDialogProps, "open" | "onClose">) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [options, setOptions] = useState<PromptDrawOptions>({
        view: "fast",
        seed: "1",
        maxRisk: Math.min(4, maxRisk),
        slotStates: Object.fromEntries(promptSlots(pack).map(slot => [slot.id, "none"])),
    });
    const [selected, setSelected] = useState<Record<string, string[]>>({});
    const [locked, setLocked] = useState<string[]>([]);
    const [result, setResult] = useState<ReturnType<typeof drawPrompt>>();
    const [manualSlot, setManualSlot] = useState<string>();
    const [keyword, setKeyword] = useState("");
    const [keywordQuery, setKeywordQuery] = useState("");
    const [seedHistory, setSeedHistory] = useState<string[]>([]);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [inserting, setInserting] = useState(false);
    const slots = useMemo(() => promptSlots(pack), [pack]);
    const visibleGroups = useMemo(() => {
        const ids = new Set(pack.taxonomy.views[options.view]);
        return pack.taxonomy.groups.map((group) => ({
            ...group, slots: group.slots.filter((slot) => ids.has(slot.id)),
        })).filter((group) => group.slots.length > 0);
    }, [options.view, pack]);
    const cards = useMemo(() => new Map(pack.hotlist.map((card) => [card.id, card])), [pack]);
    const filterOptions = useMemo(() => promptDrawFilters(pack), [pack]);
    const activeSlot = slots.find((slot) => slot.id === manualSlot);
    const hasSelection = result && Object.values(result.selected).some((values) => values.length > 0);
    const candidates = useMemo(() => {
        if (!manualSlot) return [];
        const values = promptSlotCandidates(pack, manualSlot, options, result?.selected);
        const search = keyword.trim().toLowerCase();
        return search ? values.filter((card) => `${card.zh} ${card.en}`.toLowerCase().includes(search)) : values;
    }, [keyword, manualSlot, options, pack, result]);

    const draw = (nextOptions: PromptDrawOptions = options, selection = selected, locks = locked) => {
        try {
            const next = drawPrompt(pack, { ...nextOptions, selected: selection, locked: locks });
            const adjusted = slots.filter((slot) => locks.includes(slot.id) && next.selected[slot.id]
                && selection[slot.id]?.some((id) => !next.selected[slot.id].includes(id)));
            const retained = { ...next.selected };
            for (const slot of locks) {
                if (selection[slot] && !Object.hasOwn(retained, slot)) retained[slot] = selection[slot];
            }
            setOptions({ ...nextOptions, rerollSlot: undefined });
            setSelected(retained);
            setLocked(locks);
            setResult(next);
            setSeedHistory(current => [next.seed, ...current.filter(seed => seed !== next.seed)].slice(0, 12));
            setError("");
            setNotice(adjusted.length ? `${adjusted.map((slot) => slot.name).join("、")}已按筛选及联动规则重新匹配。` : "");
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "组合失败，请调整筛选条件。");
        }
    };
    const changeFilter = (patch: Partial<PromptDrawOptions>) => {
        const next = { ...options, ...patch };
        draw(next);
    };
    const setSlotState = (slotId: string, state: PromptSlotState) => {
        const slotStates = { ...(options.slotStates ?? {}), [slotId]: state };
        if (state === "none" || state === "random") {
            const nextSelected = { ...selected };
            delete nextSelected[slotId];
            setSelected(nextSelected);
            draw({ ...options, slotStates }, nextSelected, state === "none" ? locked.filter(id => id !== slotId) : locked);
            return;
        }
        draw({ ...options, slotStates });
    };
    const setViewSlotsState = (state: PromptSlotState) => {
        const slotStates = { ...(options.slotStates ?? {}) };
        const visibleSlots = pack.taxonomy.views[options.view];
        const nextSelected = { ...selected };
        for (const slotId of visibleSlots) {
            slotStates[slotId] = state;
            if (state === "none" || state === "random") delete nextSelected[slotId];
        }
        setSelected(nextSelected);
        draw(
            { ...options, slotStates },
            nextSelected,
            state === "none" ? locked.filter(slotId => !visibleSlots.includes(slotId)) : locked,
        );
    };
    const compose = () => {
        const query = keywordQuery.trim();
        if (!query) {
            setError("请输入要组合的关键词。");
            return;
        }
        const composed = composeKeywords(pack, query);
        if (!composed.totalSlots) {
            setError("没有找到匹配的卡片，请换一组关键词。");
            return;
        }
        const nextSelected = { ...selected };
        for (const slotId of Object.keys(composed.slots)) delete nextSelected[slotId];
        draw({ ...options, slotStates: { ...(options.slotStates ?? {}), ...composed.slots } }, nextSelected);
        setNotice(`已将 ${composed.totalCards} 张匹配卡片组合到 ${composed.totalSlots} 个槽位。`);
    };
    const toggleManualCard = (id: string) => {
        if (!manualSlot) return;
        const slot = slots.find((item) => item.id === manualSlot);
        const card = cards.get(id);
        if (!slot || !card) return;
        const current = selected[manualSlot] ?? [];
        const subgroup = slot.subgroups?.find((group) => card.tags.includes(`sg:${group.id}`));
        const pick = subgroup?.pick ?? (slot.mode === "single" ? 1 : slot.pick ?? [0, 1]);
        const maximum = Array.isArray(pick) ? pick[1] : pick;
        const sameGroup = (value: string) => !subgroup || cards.get(value)?.tags.includes(`sg:${subgroup.id}`);
        let next = current.filter((value) => value !== id);
        if (!current.includes(id) || slot.mode === "single") {
            const previous = next.filter(sameGroup);
            const keeping = new Set(previous.slice(Math.max(0, previous.length - maximum + 1)));
            next = [...next.filter((value) => !sameGroup(value) || keeping.has(value)), id];
        }
        const nextSelected = { ...selected, [manualSlot]: next };
        const nextLocked = locked.includes(manualSlot) ? locked : [...locked, manualSlot];
        draw({ ...options, rerollSlot: manualSlot, slotStates: { ...(options.slotStates ?? {}), [manualSlot]: next } }, nextSelected, nextLocked);
    };
    const insert = async () => {
        if (!canEdit || !hasSelection || !result?.prompt || !onInsert) return;
        setInserting(true);
        try {
            await onInsert(result.prompt);
            setError("");
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "插入失败，请重试。");
        } finally {
            setInserting(false);
        }
    };

    return <div className="flex h-[min(76dvh,800px)] min-h-0 flex-col gap-4 pt-1" style={{ color: theme.node.text }}>
        <div className="flex flex-wrap items-end gap-3">
            <DrawSelect label="槽位视图" value={options.view} onChange={(view) => changeFilter({ view: view as PromptDrawOptions["view"] })} options={views.map(([value, label]) => ({ value, label: `${label} · ${pack.taxonomy.views[value].length}` }))} />
            <DrawSelect label="风格族" value={options.family ?? "any"} onChange={(family) => changeFilter({ family })} options={[{ value: "any", label: "全部风格" }, ...filterOptions.families.map(({ id, name }) => ({ value: id, label: name }))]} />
            <DrawSelect label="媒介" value={options.medium ?? "any"} onChange={(medium) => changeFilter({ medium })} options={[{ value: "any", label: "全部媒介" }, ...filterOptions.media.map(({ id, name }) => ({ value: id, label: name }))]} />
            <DrawSelect label="风险上限" value={String(options.maxRisk)} onChange={(value) => changeFilter({ maxRisk: Number(value) })} options={Array.from({ length: maxRisk + 1 }, (_, value) => ({ value: String(value), label: String(value) }))} />
            <div className="min-w-32 flex-1 space-y-1">
                <label htmlFor="prompt-draw-seed" className="text-xs opacity-60">种子</label>
                <Input id="prompt-draw-seed" value={options.seed} onChange={(event) => setOptions((previous) => ({ ...previous, seed: event.target.value }))} />
            </div>
            <Button variant="ghost" onClick={() => draw()} title="按当前种子重新组合">按种子组合</Button>
            <Button variant="ghost" onClick={() => draw({ ...options, seed: nanoid() })}><Dice5 className="size-4" />抽取组合</Button>
            {slots.some(slot => slot.id === "classic-preset") && <Button variant="ghost" onClick={() => {
                setManualSlot("classic-preset");
                setKeyword("");
                setSlotState("classic-preset", []);
            }}>经典预设</Button>}
        </div>
        <div className="flex flex-wrap items-end gap-3 border-y py-3" style={{ borderColor: theme.toolbar.border }}>
            <div className="min-w-48 flex-1 space-y-1">
                <label htmlFor="prompt-draw-keywords" className="text-xs opacity-60">关键词组合</label>
                <Input id="prompt-draw-keywords" placeholder="输入关键词，用空格或逗号分隔" value={keywordQuery} onChange={event => setKeywordQuery(event.target.value)} />
            </div>
            <Button variant="ghost" onClick={compose}><CheckCheck className="size-4" />组合关键词</Button>
            <div className="flex items-center gap-1">
                <Button variant="ghost" size="sm" onClick={() => setViewSlotsState("random")}>全部启用</Button>
                <Button variant="ghost" size="sm" onClick={() => setViewSlotsState("none")}>全部停用</Button>
            </div>
            {seedHistory.length > 1 && <Select value={options.seed} onValueChange={seed => draw({ ...options, seed })}>
                <SelectTrigger className="w-40" aria-label="种子历史"><SelectValue placeholder="种子历史" /></SelectTrigger>
                <SelectContent style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}>
                    {seedHistory.map(seed => <SelectItem key={seed} value={seed}>{seed}</SelectItem>)}
                </SelectContent>
            </Select>}
        </div>
        <div className="grid min-h-0 flex-1 grid-rows-2 gap-5 md:grid-cols-[minmax(0,3fr)_minmax(240px,2fr)] md:grid-rows-1">
            <section aria-label="提示词槽位" className="thin-scrollbar min-h-0 overflow-y-auto pr-1">
                <div className="mb-2 flex items-center justify-between text-xs">
                    <span className="opacity-55">年龄限定 18+ · 手动选择后自动锁定</span>
                    <Button variant="ghost" size="sm" disabled={!locked.length} onClick={() => setLocked([])}>解除全部锁定</Button>
                </div>
                <div className="space-y-4">
                    {visibleGroups.map((group) => <div key={group.id}>
                        <h3 className="px-2 pt-2 text-xs font-semibold opacity-70">{group.name}</h3>
                        <div className="space-y-1">{group.slots.map((slot) => {
                        const isLocked = locked.includes(slot.id);
                        const isSkipped = result?.skipped.includes(slot.id);
                        const slotState = options.slotStates?.[slot.id] ?? "none";
                        const picked = (selected[slot.id] ?? []).map((id) => cards.get(id)).filter((card) => card !== undefined);
                        return <div key={slot.id} className="rounded-md px-2 py-2 hover:bg-muted">
                            <div className="flex items-center gap-1">
                                <span className="min-w-0 flex-1 text-xs font-medium opacity-60">{slot.name}</span>
                                <Select value={Array.isArray(slotState) || (slotState && typeof slotState === "object") ? "manual" : slotState} onValueChange={value => {
                                    if (value === "none" || value === "random") setSlotState(slot.id, value);
                                    else {
                                        setManualSlot(slot.id);
                                        setKeyword("");
                                        setSlotState(slot.id, Array.isArray(slotState) ? slotState : []);
                                    }
                                }}>
                                    <SelectTrigger className="h-7 w-20 text-[11px]" aria-label={`${slot.name}抽取方式`}><SelectValue /></SelectTrigger>
                                    <SelectContent style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}>
                                        <SelectItem value="none">无</SelectItem>
                                        <SelectItem value="random">随机</SelectItem>
                                        <SelectItem value="manual">手动</SelectItem>
                                    </SelectContent>
                                </Select>
                                <Button variant="ghost" size="icon-sm" disabled={isSkipped} aria-label={`${isLocked ? "解锁" : "锁定"}${slot.name}`} aria-pressed={isLocked} onClick={() => setLocked((current) => isLocked ? current.filter((id) => id !== slot.id) : [...current, slot.id])}>
                                    {isLocked ? <LockKeyhole className="size-3.5" /> : <UnlockKeyhole className="size-3.5 opacity-50" />}
                                </Button>
                                <Button variant="ghost" size="icon-sm" disabled={isLocked || isSkipped} aria-label={`重抽${slot.name}`} onClick={() => draw({ ...options, seed: nanoid(), rerollSlot: slot.id })}><RotateCcw className="size-3.5" /></Button>
                            </div>
                            <button type="button" disabled={isSkipped} className="mt-1 w-full rounded px-1 py-1 text-left text-sm enabled:hover:bg-muted" onClick={() => { setManualSlot(slot.id); setKeyword(""); setSlotState(slot.id, Array.isArray(slotState) ? slotState : []); }}>
                                {isSkipped ? <span className="opacity-40">当前景别或服装搭配下留空</span> : picked.length ? picked.map((card) => card.zh).join("、") : <span className="opacity-40">点击手动选择</span>}
                            </button>
                        </div>;
                        })}</div>
                    </div>)}
                </div>
            </section>
            <section className="flex min-h-0 flex-col gap-3">
                <div className="text-xs opacity-55">{pack.name} · {pack.version}</div>
                <div className="thin-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto rounded-md border p-3" style={{ borderColor: theme.toolbar.border }}>
                    {result ? <>
                        <div><h3 className="mb-2 text-xs font-medium opacity-60">组合预览</h3><p className="whitespace-pre-wrap text-sm leading-6">{result.promptZh}</p></div>
                        <div><h3 className="mb-2 text-xs font-medium opacity-60">生成提示词</h3><p className="whitespace-pre-wrap break-words text-sm leading-6" lang="en">{result.prompt}</p></div>
                        {result.skipped.length ? <p className="text-xs opacity-50">部分槽位按景别或服装搭配规则留空。</p> : null}
                        {!hasSelection ? <p className="text-xs opacity-50">当前筛选下没有可组合的卡片，请调整条件。</p> : null}
                    </> : <p className="py-10 text-center text-sm opacity-50">选择视图和筛选条件，抽取第一组提示词。</p>}
                </div>
                {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                {notice ? <p role="status" className="text-xs opacity-60">{notice}</p> : null}
                {canEdit ? <div className="flex flex-wrap justify-end gap-1">
                    {onAppend ? <Button variant="ghost" disabled={!hasSelection} onClick={() => result?.prompt && onAppend(result.prompt)}>追加到输入</Button> : null}
                    {onReplace ? <Button variant="ghost" disabled={!hasSelection} onClick={() => result?.prompt && onReplace(result.prompt)}>填入生成输入</Button> : null}
                    {onInsert ? <Button variant="ghost" disabled={!hasSelection || inserting} onClick={() => void insert()}>{inserting ? "正在插入…" : "插入文本节点"}</Button> : null}
                </div> : <p className="text-xs opacity-60">当前为查看权限，可抽取和预览组合。</p>}
            </section>
        </div>
        <CanvasDialog title={activeSlot?.name ?? "手动选卡"} open={manualSlot !== undefined} onClose={() => setManualSlot(undefined)} width={700}>
            <div className="space-y-3" onWheelCapture={(event) => event.stopPropagation()}>
                <Input aria-label="搜索卡片" placeholder="搜索中文或英文提示词" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
                <div className="thin-scrollbar max-h-[52dvh] space-y-1 overflow-y-auto">
                    {(activeSlot?.subgroups ?? [{ id: "", name: "" }]).map((group) => <fieldset key={group.id} className="space-y-1">
                        {group.name ? <legend className="pt-2 text-xs font-medium opacity-60">{group.name}</legend> : null}
                        {candidates.filter((card) => !group.id || card.tags.includes(`sg:${group.id}`)).map((card) => <label key={card.id} className="flex cursor-pointer items-start gap-3 rounded-md px-2 py-2 hover:bg-muted">
                            <input type={activeSlot?.mode === "single" ? "radio" : "checkbox"} name="prompt-draw-manual-card" className="mt-1" checked={(manualSlot ? selected[manualSlot] ?? [] : []).includes(card.id)} onChange={() => toggleManualCard(card.id)} />
                            <span className="min-w-0 flex-1"><span className="block text-sm">{card.zh}</span><span className="mt-1 block text-xs leading-5 opacity-55">{card.en}</span></span>
                        </label>)}
                    </fieldset>)}
                    {!candidates.length ? <p className="py-8 text-center text-sm opacity-50">当前筛选下没有匹配卡片。</p> : null}
                </div>
                <div className="flex justify-end"><Button variant="ghost" onClick={() => setManualSlot(undefined)}>完成</Button></div>
            </div>
        </CanvasDialog>
    </div>;
}

function DrawSelect({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    return <div className="space-y-1">
        <span className="block text-xs opacity-60">{label}</span>
        <Select value={value} onValueChange={onChange}>
            <SelectTrigger aria-label={label} className="max-w-44"><SelectValue /></SelectTrigger>
            <SelectContent style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}>
                {options.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
            </SelectContent>
        </Select>
    </div>;
}
