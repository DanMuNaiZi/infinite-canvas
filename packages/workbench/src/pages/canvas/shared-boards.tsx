import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { answerBoardQuote, getBoardPaymentQuotes, subscribeBoardPaymentQuotes, readBoardGeneration, type BoardGeneration } from "@workbench/lib/board-generation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Share2, Users } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { CanvasDialog } from "@workbench/components/canvas/canvas-dialog";
import { storage } from "@workbench/services/storage/runtime";
import { useAssetStore, type Asset } from "@workbench/stores/use-asset-store";
import { readImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import type { ArchiveThread } from "@infinite-canvas/shared/chat";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { boardData, boardEndpoint, boardJson, boardRoleLabels, boardsEndpoint, canManageBoard, getBoardStatus, hostedBoardActor, readSharedBoards, sharedBoardRoute, subscribeBoardStatus, type BoardGrant, type BoardMember, type BoardMembers, type SharedBoard } from "@workbench/lib/shared-boards";

const listKey = ["hosted-shared-boards"] as const;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "操作失败，请重试。";
const quota = new Intl.NumberFormat("zh-CN");

export function SharedBoardLibrary() {
    const client = useQueryClient();
    const boards = useQuery({ queryKey: listKey, queryFn: ({ signal }) => readSharedBoards(signal) });
    const projects = useCanvasStore((state) => state.projects);
    const [publishOpen, setPublishOpen] = useState(false);
    const [projectId, setProjectId] = useState("");
    const [publishing, setPublishing] = useState(false);
    const [error, setError] = useState("");
    const choices = projects.filter((project) => !boards.data?.boards.some((board) => board.sourceProjectId === project.id && board.role === "owner"));
    const canManageSharing = boards.data?.canManageSharing === true;

    async function publish(event: FormEvent) {
        event.preventDefault();
        if (!canManageSharing || !projectId || publishing) return;
        setPublishing(true);
        setError("");
        try {
            await useCanvasStore.getState().flush(projectId);
            const board = await boardData<SharedBoard>(boardsEndpoint, boardJson("POST", { projectId }));
            void client.invalidateQueries({ queryKey: listKey });
            location.assign(sharedBoardRoute(board.id));
        } catch (failure) {
            setError(errorMessage(failure));
        } finally {
            setPublishing(false);
        }
    }

    if (boards.isError) return <div className="flex items-center gap-3 text-sm"><span role="status">{errorMessage(boards.error)}</span><Button size="sm" variant="outline" onClick={() => void boards.refetch()}>重试</Button></div>;
    if (!boards.data) return null;
    return <section className="space-y-4 border-t border-border pt-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold">共享画板</h2>
            {canManageSharing && <Button variant="outline" size="sm" disabled={!choices.length} onClick={() => { setProjectId(choices[0]?.id ?? ""); setPublishOpen(true); setError(""); }}><Share2 />共享我的画布</Button>}
        </header>
        {boards.data.boards.length ? <ul className="divide-y divide-border border-y border-border">
            {boards.data.boards.map((board) => <li key={board.id} className="flex items-center gap-3 py-2">
                <Users className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <a className="flex min-w-0 flex-1 items-center gap-3 rounded px-1 py-2 hover:bg-muted" href={sharedBoardRoute(board.id)}>
                    <span className="flex-1 truncate">{board.title}</span>
                    <span className="text-sm text-muted-foreground">{boardRoleLabels[board.role]}</span>
                    <ChevronRight className="size-4" aria-hidden />
                </a>
            </li>)}
        </ul> : <p className="text-sm text-muted-foreground">暂无共享画板。</p>}
        <CanvasDialog open={publishOpen && canManageSharing} onClose={() => { if (!publishing) setPublishOpen(false); }} title="共享我的画布" width={520}>
            <form onSubmit={(event) => void publish(event)} className="space-y-4">
                <label className="grid gap-2 text-sm">
                    选择画布
                    <select required className="h-9 rounded-md border border-border bg-background px-2 text-foreground" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                        {choices.map((project) => <option key={project.id} value={project.id}>{project.title}</option>)}
                    </select>
                </label>
                {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
                <footer className="flex justify-end gap-2">
                    <Button type="button" variant="outline" onClick={() => setPublishOpen(false)} disabled={publishing}>取消</Button>
                    <Button type="submit" disabled={publishing || !projectId}>{publishing ? "正在共享…" : "启用共享"}</Button>
                </footer>
            </form>
        </CanvasDialog>
    </section>;
}

export function BoardManagement({ board, open, onClose }: { board: SharedBoard; open: boolean; onClose: () => void }) {
    const navigate = useNavigate();
    const client = useQueryClient();
    const base = boardEndpoint(board.id);
    const memberKey = ["hosted-board-members", board.id] as const;
    const canManage = canManageBoard(board);
    const members = useQuery({ queryKey: memberKey, queryFn: ({ signal }) => boardData<BoardMembers>(base + "/acl", { signal }), enabled: open && canManage });
    const [subjectKind, setSubjectKind] = useState<BoardMember["subjectKind"]>("user");
    const [subject, setSubject] = useState("");
    const [role, setRole] = useState<BoardMember["role"]>("viewer");
    const [userId, setUserId] = useState("");
    const [limit, setLimit] = useState("");
    const [expires, setExpires] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [confirmDelete, setConfirmDelete] = useState(false);

    async function update(route: string, method: string, value: unknown) {
        if (!canManage || busy) return;
        setBusy(true);
        setError("");
        try {
            await boardData(base + route, boardJson(method, value));
            if (route === "" && method === "DELETE") { navigate("/canvas", { replace: true }); return; }
            await client.invalidateQueries({ queryKey: memberKey });
            if (route === "" && method === "PATCH") await client.invalidateQueries({ queryKey: ["hosted-shared-board", board.id] });
        } catch (failure) {
            setError(errorMessage(failure));
        } finally { setBusy(false); }
    }

    function grant(event: FormEvent) {
        event.preventDefault();
        const expiresAt = Math.floor(new Date(expires).getTime() / 1000);
        if (!Number.isSafeInteger(Number(userId)) || !Number.isSafeInteger(Number(limit)) || !Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) {
            setError("请输入有效的用户 ID、额度和未来时间。");
            return;
        }
        void update("/generation-grants", "PUT", { userId: Number(userId), limit: Number(limit), expiresAt });
    }

    function editGrant(item: BoardGrant) {
        setUserId(String(item.userId));
        setLimit(String(item.limit));
        const date = new Date(item.expiresAt * 1000);
        date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
        setExpires(date.toISOString().slice(0, 16));
    }

    return <CanvasDialog open={open} onClose={() => { if (!busy) { onClose(); setConfirmDelete(false); } }} title="共享设置" width={640}>
        <div className="space-y-5 text-sm">
            {!canManage && <p role="status">当前账号没有管理此画板的权限。</p>}
            {!!error && <p role="alert" className="text-destructive">{error}</p>}
            {members.isError && <p role="alert" className="text-destructive">{errorMessage(members.error)}</p>}
            {canManage && members.isPending && <p role="status" className="text-muted-foreground">正在读取成员…</p>}
            {board.canConfigureBilling && canManage && <section className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                <div><h3 className="font-semibold">无限画布专包计费</h3><p className="text-muted-foreground">{board.billingEnabled ? "已启用" : "尚未启用"}</p></div>
                <Button size="sm" type="button" variant="outline" disabled={busy} onClick={() => void update("", "PATCH", { enabled: !board.billingEnabled })}>
                    {board.billingEnabled ? "停用专包计费" : "启用专包计费"}
                </Button>
            </section>}
            {canManage && <section className="space-y-2">
                <h3 className="font-semibold">成员权限</h3>
                <form onSubmit={(event) => {
                    event.preventDefault();
                    const target = subject.trim();
                    if (target) void update("/acl", "PUT", { subjectKind, subject: target, role });
                }} className="flex flex-wrap items-end gap-2">
                    <label className="grid gap-1">授权对象<select className="h-9 rounded-md border border-border bg-background px-2" value={subjectKind} onChange={(event) => setSubjectKind(event.target.value as BoardMember["subjectKind"])}><option value="user">用户</option><option value="group">New API 分组</option></select></label>
                    <label className="grid flex-1 gap-1">{subjectKind === "user" ? "用户 ID" : "分组名称"}<Input required value={subject} onChange={(event) => setSubject(event.target.value)} inputMode={subjectKind === "user" ? "numeric" : undefined} pattern={subjectKind === "user" ? "[1-9][0-9]*" : undefined} /></label>
                    <label className="grid gap-1">权限<select className="h-9 rounded-md border border-border bg-background px-2" value={role} onChange={(event) => setRole(event.target.value as BoardMember["role"])}><option value="viewer">查看者</option><option value="editor">编辑者</option>{board.role === "owner" && <option value="manager">管理员</option>}</select></label>
                    <Button disabled={busy} type="submit">保存权限</Button>
                </form>
                {role === "manager" && <p className="text-muted-foreground">画板管理员还需要主站的「管理画布共享」权限，才能管理成员和额度。</p>}
                <ul className="divide-y divide-border">
                    {members.data?.members.map((member) => <li key={member.subjectKind + ":" + member.subject} className="flex items-center justify-between gap-2 py-2">
                        <span className="min-w-0 break-words">{member.subjectKind === "user" ? "用户 " : "分组 "}{member.subject} · {boardRoleLabels[member.role]}</span>
                        {(member.role !== "manager" || board.role === "owner") && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void update("/acl", "DELETE", { subjectKind: member.subjectKind, subject: member.subject })}>撤销权限</Button>}
                    </li>)}
                </ul>
            </section>}
            {canManage && <section className="space-y-2 border-t border-border pt-3">
                <h3 className="font-semibold">生图授权</h3>
                <p className="text-muted-foreground">{board.billingEnabled ? "该画板已启用无限画布专包。" : "该画板尚未启用无限画布专包。"}</p>
                <form onSubmit={grant} className="flex flex-wrap items-end gap-2">
                    <label className="grid min-w-20 flex-1 gap-1">用户 ID<Input type="number" min="1" step="1" required value={userId} onChange={(event) => setUserId(event.target.value)} /></label>
                    <label className="grid min-w-28 flex-1 gap-1">专包用量上限（额度）<Input type="number" min="0" step="1" required value={limit} onChange={(event) => setLimit(event.target.value)} /></label>
                    <label className="grid gap-1">到期时间<Input type="datetime-local" required value={expires} onChange={(event) => setExpires(event.target.value)} /></label>
                    <Button type="submit" disabled={busy}>保存授权</Button>
                </form>
                <ul className="divide-y divide-border">
                    {members.data?.grants.map((item) => <li key={item.userId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                        <div><p>用户 {item.userId} · {item.enabled ? "已启用" : "已撤销"}</p><p className="text-muted-foreground">剩余 {quota.format(Math.max(0, item.limit - item.used - item.reserved))} / {quota.format(item.limit)} 额度，{new Date(item.expiresAt * 1000).toLocaleString("zh-CN")} 到期</p></div>
                        <div className="flex gap-1">
                            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => editGrant(item)}>修改</Button>
                            {item.enabled && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void update("/generation-grants", "DELETE", { userId: item.userId })}>撤销授权</Button>}
                        </div>
                    </li>)}
                </ul>
            </section>}
            {canManage && board.role === "owner" && <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-3">
                {confirmDelete && <span className="mr-auto self-center text-destructive" role="status">删除后成员无法再访问该画板。</span>}
                {confirmDelete && <Button variant="outline" size="sm" onClick={() => setConfirmDelete(false)}>取消删除</Button>}
                <Button variant="destructive" size="sm" disabled={busy} onClick={() => confirmDelete ? void update("", "DELETE", {}) : setConfirmDelete(true)}>{confirmDelete ? "确认删除" : "删除共享画板"}</Button>
            </div>}
        </div>
    </CanvasDialog>;
}

export function useBoardGenerationHistory(id: string) {
    const actor = hostedBoardActor();
    const status = useSyncExternalStore(subscribeBoardStatus, getBoardStatus);
    const history = useQuery({
        queryKey: ["hosted-board-generations", id, actor, canManageBoard(status)],
        queryFn: ({ signal }) => boardData<BoardGeneration[]>(boardEndpoint(id) + "/generations", { signal }),
        staleTime: 30_000,
        refetchInterval: (query) => query.state.data?.some((item) => item.status === "submitted") ? 5_000 : false,
    });
    const cached = useQueryClient();
    useEffect(() => {
        const ownSettled = history.data?.filter((item) => item.actorId === actor && item.status === "settled").slice(0, 10) ?? [];
        for (const item of ownSettled) {
            void cached.fetchQuery({
                queryKey: ["hosted-board-generation", id, item.requestId],
                queryFn: async ({ signal }) => {
                    await readBoardGeneration(id, item.requestId, signal);
                    return true;
                },
                staleTime: Infinity,
            }).catch(() => undefined);
        }
    }, [actor, cached, history.data, id]);
    return history;
}

export function BoardUsage({ id, canResolve, onClose }: { id: string; canResolve: boolean; onClose: () => void }) {
    const base = boardEndpoint(id);
    const grants = useQuery({ queryKey: ["hosted-board-usage", id], queryFn: ({ signal }) => boardData<BoardMembers & { packageRemaining?: number }>(base + "/generation-grants", { signal }), staleTime: 0 });
    const history = useBoardGenerationHistory(id);
    const [pending, setPending] = useState<{ requestId: string; userId: number; resolution: "release" | "charge" }>();
    const [saving, setSaving] = useState(false);
    const [resolutionError, setResolutionError] = useState("");
    const charges = { wallet: "个人余额", subscription: "普通订阅", infinite_canvas: "无限画布专包" };
    const statuses = { submitted: "生成中", settled: "已结算", released: "已释放", reconcile_required: "待对账", confirmation_required: "待确认" };

    async function confirmResolution() {
        if (!canResolve || !pending || saving) return;
        setSaving(true);
        setResolutionError("");
        try {
            await boardData(base + "/generations/resolve", boardJson("POST", pending));
            setPending(undefined);
            await Promise.all([history.refetch(), grants.refetch()]);
        } catch (error) {
            setResolutionError(errorMessage(error));
        } finally {
            setSaving(false);
        }
    }

    return <CanvasDialog title="生图额度与历史" open onClose={() => { if (!saving) onClose(); }} width={620}>
        <div className="space-y-4 text-sm">
            {(grants.isPending || history.isPending) && <p role="status" className="text-muted-foreground">正在读取记录…</p>}
            {(grants.isError || history.isError) && <p role="alert" className="text-destructive">{errorMessage(grants.error ?? history.error)}</p>}
            {grants.data?.packageRemaining !== undefined && <p>我的无限画布专包剩余 {grants.data.packageRemaining < 0 ? "不限额度" : quota.format(grants.data.packageRemaining) + " 额度"}</p>}
            {grants.data?.grants.map((item) => <p key={item.userId}>
                用户 {item.userId} 的板内专包额度 · 剩余 {quota.format(Math.max(0, item.limit - item.used - item.reserved))} / {quota.format(item.limit)} · {item.enabled ? new Date(item.expiresAt * 1000).toLocaleString("zh-CN") + " 到期" : "已撤销"}
            </p>)}
            <div className="flex justify-between gap-3">
                <h3 className="self-center font-semibold">生图记录</h3>
                <Button variant="outline" size="sm" onClick={() => { void grants.refetch(); void history.refetch(); }}>刷新</Button>
            </div>
            {history.data?.length === 0 && <p className="text-muted-foreground">暂无生图记录。</p>}
            <ul className="divide-y divide-border">
                {history.data?.map((item) => {
                    const userId = item.actorId;
                    const selected = pending?.requestId === item.requestId && pending.userId === userId ? pending : undefined;
                    const startResolution = (resolution: "release" | "charge") => {
                        if (userId === undefined) return;
                        setResolutionError("");
                        setPending({ requestId: item.requestId, userId, resolution });
                    };
                    return <li key={item.actorId + ":" + item.requestId} className="space-y-1 py-2">
                    <p>{statuses[item.status]}{item.source ? " · " + (charges[item.source] ?? item.source) : ""}{item.reservedQuota ? " · 预扣 " + quota.format(item.reservedQuota) + " 额度" : item.quota !== undefined ? " · " + quota.format(item.quota) + " 额度" : ""}{item.actorId ? " · 用户 " + item.actorId : ""}</p>
                    <p className="break-all text-xs text-muted-foreground">{item.model && item.model + " · "}{item.requestId}</p>
                    {canResolve && item.status === "reconcile_required" && userId !== undefined && (selected
                        ? <div className="space-y-2">
                            <p>{selected.resolution === "charge" ? "确认上游已计费后，按预扣额度结算。" : "确认上游未计费后，释放预扣额度。"}</p>
                            {resolutionError && <p role="alert" className="text-destructive">{resolutionError}</p>}
                            <div className="flex gap-2">
                                <Button size="sm" variant="outline" disabled={saving} onClick={() => setPending(undefined)}>取消</Button>
                                <Button size="sm" disabled={saving} onClick={() => void confirmResolution()}>{saving ? "提交中…" : "确认对账"}</Button>
                            </div>
                        </div>
                        : <div className="flex gap-2">
                            <Button size="sm" variant="outline" disabled={saving} onClick={() => startResolution("release")}>释放额度</Button>
                            {item.canCharge && <Button size="sm" variant="outline" disabled={saving} onClick={() => startResolution("charge")}>按预扣结算</Button>}
                        </div>)}
                </li>;
                })}
            </ul>
        </div>
    </CanvasDialog>;
}


export function BoardPaymentDialog() {
    const quotes = useSyncExternalStore(subscribeBoardPaymentQuotes, getBoardPaymentQuotes);
    const active = quotes[0];
    if (!active) return null;
    const [request, quote] = active;
    const source = quote.source === "wallet" ? "个人余额" : "普通订阅";
    return <CanvasDialog key={request} title="确认本次生图费用" open onClose={() => answerBoardQuote(request, false)} width={490}>
        <p className="text-sm leading-6">本次无法使用无限画布专包。确认后将从你的{source}扣费，最高 {quota.format(quote.max_quota)} 额度。</p>
        <footer className="mt-4 flex justify-end gap-2">
            <Button data-cancel variant="outline" onClick={() => answerBoardQuote(request, false)}>取消</Button>
            <Button onClick={() => answerBoardQuote(request, true)}>确认本次费用</Button>
        </footer>
    </CanvasDialog>;
}


export function BoardContents({ id, onClose }: { id: string; onClose: () => void }) {
    const assets = useAssetStore((state) => state.assets);
    const [tab, setTab] = useState<"assets" | "history">("assets");
    const [thread, setThread] = useState<string | null>(null);
    const [media, setMedia] = useState<{ url: string; kind: "image" | "video" | "audio"; title: string } | null>(null);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const threads = useQuery({
        queryKey: ["hosted-board-threads", id],
        queryFn: async () => {
            const rows: ArchiveThread[] = [];
            await storage.chats.iterate<ArchiveThread, void>((value) => { rows.push(value); });
            return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        },
        enabled: tab === "history",
        staleTime: 0,
    });
    const selected = threads.data?.find((entry) => entry.id === thread);
    useEffect(() => () => {
        if (media?.url.startsWith("blob:")) URL.revokeObjectURL(media.url);
    }, [media]);
    useEffect(() => storage.chats.subscribe?.(() => { if (tab === "history") void threads.refetch(); }), [tab, threads.refetch]);

    async function openAsset(asset: Exclude<Asset, { kind: "text" }>) {
        if (busy) return;
        setBusy(true);
        setError("");
        try {
            const remote = asset.kind === "image" ? asset.data.dataUrl : asset.data.url;
            if (!asset.data.storageKey && remote?.startsWith("https://")) {
                setMedia({ kind: asset.kind, title: asset.title, url: remote });
                return;
            }
            const blob = asset.kind === "image" ? await readImageBlob(asset.data.storageKey, remote) : await readMediaBlob(asset.data.storageKey, remote);
            setMedia({ kind: asset.kind, title: asset.title, url: URL.createObjectURL(blob) });
        } catch { setError("暂时无法读取该素材。"); }
        finally { setBusy(false); }
    }

    return <CanvasDialog title="画板素材与对话" open onClose={onClose} width={660}>
        <div className="space-y-4 text-sm">
            <nav aria-label="画板内容" className="flex gap-2 border-b border-border pb-2">
                <Button variant={tab === "assets" ? "secondary" : "ghost"} size="sm" aria-pressed={tab === "assets"} onClick={() => setTab("assets")}>板内素材</Button>
                <Button variant={tab === "history" ? "secondary" : "ghost"} size="sm" aria-pressed={tab === "history"} onClick={() => setTab("history")}>板内对话</Button>
            </nav>
            {tab === "assets" && <>
                {error && <p role="alert" className="text-destructive">{error}</p>}
                {!assets.length && <p className="text-muted-foreground">暂无板内素材。</p>}
                {media && <section className="space-y-2">
                    <h3 className="font-semibold">{media.title}</h3>
                    {media.kind === "image" ? <img src={media.url} alt={media.title} className="max-h-96 rounded" referrerPolicy="no-referrer" />
                        : media.kind === "audio" ? <audio controls src={media.url} />
                            : <video controls src={media.url} className="max-h-96 rounded" />}
                </section>}
                <ul className="divide-y divide-border">
                    {assets.map((asset) => <li className="p-2" key={asset.id}>
                        {asset.kind === "text" ? <><h3 className="font-semibold">{asset.title}</h3><p className="whitespace-pre-wrap break-words">{asset.data.content}</p></>
                            : <Button disabled={busy} variant="ghost" size="sm" onClick={() => void openAsset(asset)}>{asset.title || "未命名素材"}</Button>}
                    </li>)}
                </ul>
            </>}
            {tab === "history" && <>
                {threads.isPending && <p role="status">正在读取板内对话…</p>}
                {threads.isError && <p role="alert" className="text-destructive">暂时无法读取对话。</p>}
                {threads.data?.length === 0 && <p className="text-muted-foreground">暂无板内对话。</p>}
                <ul className="divide-y divide-border">
                    {threads.data?.map((entry) => <li key={entry.id} className="py-1"><Button size="sm" variant="ghost" onClick={() => setThread(entry.id)}>{entry.title || "未命名对话"}</Button></li>)}
                </ul>
                {selected && <section className="space-y-2">
                    <h3 className="font-semibold">{selected.title}</h3>
                    {selected.items.map((item) => <p key={item.id} className="whitespace-pre-wrap break-words"><span className="mr-2 text-muted-foreground">{item.role === "user" ? "用户" : item.role === "assistant" ? "助手" : "记录"}</span>{item.text}</p>)}
                </section>}
            </>}
        </div>
    </CanvasDialog>;
}
