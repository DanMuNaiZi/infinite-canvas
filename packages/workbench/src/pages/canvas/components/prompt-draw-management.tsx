import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Upload } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import type { PromptDrawAuditEntry, PromptDrawCatalog, PromptDrawConfig } from "@infinite-canvas/shared/prompt-draw-admin";
import { promptDrawData } from "@workbench/lib/prompt-draw";
import { boardJson, hostedBoardScope, setBoardStatus } from "@workbench/lib/shared-boards";

export function PromptDrawManagement({ id, isActive }: { id: string; isActive: boolean }) {
    const client = useQueryClient();
    const fileInput = useRef<HTMLInputElement>(null);
    const key = ["prompt-draw-catalog", id];
    const catalog = useQuery({
        queryKey: key, enabled: isActive, retry: false,
        queryFn: ({ signal }) => promptDrawData<PromptDrawCatalog>(id, "/catalog", { signal }),
    });
    const audit = useQuery({
        queryKey: ["prompt-draw-audit", id], enabled: isActive, retry: false,
        queryFn: ({ signal }) => promptDrawData<PromptDrawAuditEntry[]>(id, "/audit", { signal }),
    });
    const [draft, setDraft] = useState<PromptDrawConfig>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const config = draft ?? catalog.data?.config;

    async function save(suffix: string, method: string, value: unknown) {
        setBusy(true);
        setError("");
        setMessage("");
        try {
            const next = await promptDrawData<PromptDrawCatalog>(id, suffix, boardJson(method, value));
            client.setQueryData(key, next);
            setDraft(undefined);
            if (hostedBoardScope() === id) setBoardStatus({ promptDraw: next.config });
            await client.invalidateQueries({ queryKey: ["prompt-draw-pack", id] });
            await client.invalidateQueries({ queryKey: ["prompt-draw-audit", id] });
            setMessage(method === "POST" ? "词库已校验并导入，可在版本列表中选择启用。" : "抽卡设置已保存。");
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
        } finally {
            setBusy(false);
        }
    }

    async function importPack(file?: File) {
        if (!file || !config || busy) return;
        setError("");
        try {
            const pack: unknown = JSON.parse(await file.text());
            await save("/versions", "POST", { revision: config.revision, pack });
        } catch {
            setError("无法读取 JSON，请检查词库文件格式。");
        } finally {
            if (fileInput.current) fileInput.current.value = "";
        }
    }

    if (!config || !catalog.data) return <div className="flex items-center justify-between gap-3 py-4">
        <p role={catalog.isError ? "alert" : "status"}>{catalog.isError ? "无法读取词库管理设置。" : "正在读取词库…"}</p>
        {catalog.isError && <Button variant="ghost" onClick={() => void catalog.refetch()}>重试</Button>}
    </div>;

    return <div className="space-y-5">
        <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
                <h3 className="font-medium">提示词抽卡</h3>
                <p className="text-muted-foreground">此画板成员可抽卡和组合提示词，查看者可预览。编辑权限沿用画板设置。</p>
            </div>
            <Switch aria-label="启用提示词抽卡" checked={config.enabled} disabled={busy}
                onCheckedChange={enabled => setDraft({ ...config, enabled })} />
        </div>
        <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
                <label className="font-medium" htmlFor="prompt-draw-max-risk">风险上限</label>
                <p className="text-muted-foreground">服务端按此上限提供词库，年龄选项仅限 18+。</p>
            </div>
            <Select value={String(config.maxRisk)} disabled={busy}
                onValueChange={value => setDraft({ ...config, maxRisk: Number(value) })}>
                <SelectTrigger id="prompt-draw-max-risk" className="w-24" aria-label="风险上限"><SelectValue /></SelectTrigger>
                <SelectContent>{[0, 1, 2, 3, 4, 5].map(value => <SelectItem key={value} value={String(value)}>{value}</SelectItem>)}</SelectContent>
            </Select>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
            <h3 className="font-medium">词库版本</h3>
            <div className="flex items-center gap-2">
                <input ref={fileInput} type="file" accept=".json,application/json" className="hidden"
                    onChange={event => void importPack(event.target.files?.[0])} />
                <Button variant="ghost" disabled={busy || catalog.isFetching} onClick={() => {
                    setDraft(undefined);
                    setError("");
                    setMessage("");
                    void catalog.refetch();
                }}><RefreshCw className={catalog.isFetching ? "animate-spin" : ""} />刷新</Button>
                <Button variant="ghost" disabled={busy || !!draft} onClick={() => fileInput.current?.click()}><Upload />导入 JSON</Button>
            </div>
        </div>
        <div className="max-h-[35dvh] overflow-auto">
            <ul className="divide-y divide-border">
                {catalog.data.versions.map(version => {
                    const active = config.activeVersion === version.id;
                    const enabled = !config.disabledVersions.includes(version.id);
                    return <li key={version.id} className="flex flex-wrap items-center gap-3 py-3">
                        <input type="radio" name={`prompt-draw-version-${id}`} aria-label={`使用 ${version.name} ${version.version}`}
                            checked={active} disabled={busy || !enabled}
                            onChange={() => setDraft({ ...config, activeVersion: version.id })} />
                        <div className="min-w-0 flex-1 space-y-1">
                            <p className="break-words font-medium">{version.name} <span className="font-normal text-muted-foreground">{version.version}</span></p>
                            <p className="text-xs text-muted-foreground">{version.cardCount} 张卡 · {version.slotCount} 个槽位{version.builtin ? " · 内置" : ` · 用户 ${version.importedBy} 导入`}</p>
                        </div>
                        <Switch aria-label={`启用 ${version.name} ${version.version}`} checked={enabled} disabled={busy || (active && config.enabled)}
                            onCheckedChange={next => setDraft({
                                ...config, disabledVersions: next ? config.disabledVersions.filter(value => value !== version.id)
                                    : [...config.disabledVersions, version.id],
                            })} />
                    </li>;
                })}
            </ul>
        </div>
        <p className="text-xs text-muted-foreground">版本切换和风险上限仅作用于此画板。保存前会检查配置版本，历史配置保留备份。</p>
        <section className="border-t border-border pt-4">
            <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="font-medium">操作记录</h3>
                <Button variant="ghost" size="sm" disabled={audit.isFetching} onClick={() => void audit.refetch()}>
                    <RefreshCw className={audit.isFetching ? "animate-spin" : ""} />刷新
                </Button>
            </div>
            {audit.isError ? <p role="alert" className="text-sm text-muted-foreground">暂时无法读取操作记录。</p> :
                !audit.data?.length ? <p className="text-sm text-muted-foreground">暂无抽卡配置操作记录。</p> :
                    <ul className="max-h-40 divide-y divide-border overflow-auto text-xs">
                        {audit.data.map(entry => <li key={entry.id} className="flex flex-wrap gap-x-3 gap-y-1 py-2">
                            <span>{entry.action === "import" ? "导入词库" : entry.action === "activate" ? "切换版本" : entry.action === "rollback" ? "回滚版本" : "修改配置"}</span>
                            <span className="text-muted-foreground">操作者 {entry.actorId}</span>
                            <time className="text-muted-foreground" dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString("zh-CN")}</time>
                        </li>)}
                    </ul>}
        </section>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {message && <p role="status">{message}</p>}
        <div className="flex justify-end">
            <Button disabled={busy || !draft} onClick={() => void save("/catalog", "PUT", config)}>{busy ? "正在保存…" : "保存抽卡设置"}</Button>
        </div>
    </div>;
}
