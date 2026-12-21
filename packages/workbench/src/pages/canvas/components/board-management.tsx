import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, Clock, Crown, ImagePlus, Plus, RefreshCw, Search, Settings2, Trash2, UserRound, Users } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@infinite-canvas/plugin-sdk/ui/tabs";
import { CanvasDialog } from "@workbench/components/canvas/canvas-dialog";
import { PromptDrawManagement } from "./prompt-draw-management";
import {
    boardData, boardEndpoint, boardJson, boardRoleLabels, canManageBoard, hostedBoardActor, hostedBoardScope,
    sharedBoardListQuery, type BoardGrant, type BoardMember, type BoardMembers, type SharedBoard,
} from "@workbench/lib/shared-boards";

const quota = new Intl.NumberFormat("zh-CN");
const dateLabel = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
type MemberRole = BoardMember["role"];
type Edit =
    | { kind: "add"; subjectKind: BoardMember["subjectKind"] }
    | { kind: "grant"; userId?: number }
    | { kind: "remove"; member: BoardMember }
    | { kind: "revoke"; userId: number }
    | { kind: "delete" };

function localDate(date: Date) {
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function RoleSelect({ label, value, owner, disabled, onChange }: {
    label: string; value: MemberRole; owner: boolean; disabled: boolean; onChange: (role: MemberRole) => void;
}) {
    return <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as MemberRole)}>
        <SelectTrigger size="sm" aria-label={label}><SelectValue /></SelectTrigger>
        <SelectContent>
            <SelectItem value="viewer">查看者</SelectItem>
            <SelectItem value="editor">编辑者</SelectItem>
            {owner && <SelectItem value="manager">管理员</SelectItem>}
        </SelectContent>
    </Select>;
}

function GrantStatus({ grant, role, billingEnabled }: { grant?: BoardGrant; role?: SharedBoard["role"]; billingEnabled: boolean }) {
    const viewer = role === "viewer";
    if (!grant) return <span className="text-muted-foreground">{viewer ? "仅查看" : "未授权"}</span>;
    if (!grant.enabled) return <span className="text-muted-foreground">已撤销</span>;
    const expired = grant.expiresAt * 1000 <= Date.now();
    const left = Math.max(0, grant.limit - grant.used - grant.reserved);
    return <div className="min-w-0 space-y-1 text-xs tabular-nums">
        <div className="flex flex-wrap items-center gap-1">
            {expired ? <><Clock className="size-3.5" />已过期</> : viewer ? "仅查看，授权暂不可用" : <>
                {role && <CircleCheck className="size-3.5 text-(--workbench-message-success)" />}
                {billingEnabled && grant.limit > 0 ? `板内剩余 ${quota.format(left)} / ${quota.format(grant.limit)}` : "本人余额或普通订阅"}
            </>}
        </div>
        {!expired && !viewer && billingEnabled && grant.limit === 0 && <p className="text-muted-foreground">板内专包上限为 0</p>}
        {!role && !expired && <p className="text-muted-foreground">需通过分组取得编辑权限</p>}
        {billingEnabled && grant.limit > 0 && !expired && !viewer && <div className="h-1.5 max-w-52 overflow-hidden rounded-full bg-muted" role="meter"
            aria-label="专包额度已用和预留" aria-valuemin={0} aria-valuemax={grant.limit} aria-valuenow={grant.limit - left}>
            <div className="h-full rounded-full bg-primary" style={{ width: `${100 * (1 - left / grant.limit)}%` }} />
        </div>}
        <p className="text-muted-foreground">{dateLabel.format(grant.expiresAt * 1000)} 到期</p>
    </div>;
}

export function BoardManagement({ id, onClose }: { id: string; onClose: () => void }) {
    const navigate = useNavigate();
    const client = useQueryClient();
    const base = boardEndpoint(id);
    const details = useQuery({
        queryKey: ["hosted-shared-board", id], staleTime: 0,
        queryFn: ({ signal }) => boardData<SharedBoard>(base, { signal }),
    });
    const board = details.isFetchedAfterMount && details.isSuccess ? details.data : undefined;
    const owner = board?.role === "owner";
    const canAssignManager = owner || board?.siteAdmin === true;
    const canManage = !!board && canManageBoard(board);
    const access = useQuery({
        queryKey: ["hosted-board-members", id], enabled: canManage, staleTime: 0,
        queryFn: ({ signal }) => boardData<BoardMembers>(base + "/acl", { signal }),
    });
    const [tab, setTab] = useState("user");
    const [search, setSearch] = useState("");
    const [edit, setEdit] = useState<Edit>();
    const [subject, setSubject] = useState("");
    const [role, setRole] = useState<MemberRole>("viewer");
    const [limit, setLimit] = useState("");
    const [expires, setExpires] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    if (!board || !canManage || !access.isFetchedAfterMount || !access.isSuccess) {
        const failed = details.isError || (canManage && access.isError);
        return <CanvasDialog title="共享设置" open onClose={onClose} width={460}>
            {failed ? <div className="flex items-center justify-between gap-2">
                <p role="alert">无法读取共享设置，请核对管理权限。</p>
                <Button variant="outline" onClick={() => void (details.isError ? details.refetch() : access.refetch())}>重试</Button>
            </div> : <p role="status">{board && !canManage ? "当前账号没有管理此画板的权限。" : "正在读取共享设置…"}</p>}
        </CanvasDialog>;
    }

    const { members, grants } = access.data;
    const groups = members.filter((entry) => entry.subjectKind === "group");
    const people = new Map(members.filter((entry) => entry.subjectKind === "user").map((entry) => [Number(entry.subject), entry]));
    const byUser = new Map(grants.map((grant) => [grant.userId, grant]));
    // A grant may belong to a user who only has group access, or whose access has been removed.
    const userIds = [...new Set([board.ownerId, ...people.keys(), ...byUser.keys()])];
    const query = search.trim().toLowerCase();
    const visibleUsers = userIds.filter((userId) => String(userId).includes(query));
    const visibleGroups = groups.filter((entry) => entry.subject.toLowerCase().includes(query));
    const currentGrant = byUser.get(Number(subject));
    const minimum = currentGrant ? currentGrant.used + currentGrant.reserved : 0;
    const viewer = people.get(Number(subject))?.role === "viewer";

    function selectGrantUser(value: string) {
        const grant = byUser.get(Number(value));
        setSubject(value);
        setLimit(grant ? String(grant.limit) : "");
        setExpires(grant && grant.expiresAt * 1000 > Date.now() ? localDate(new Date(grant.expiresAt * 1000)) : "");
    }

    function show(next?: Edit) {
        setError("");
        setEdit(next);
        setRole("viewer");
        selectGrantUser(next?.kind === "grant" && next.userId ? String(next.userId) : "");
    }

    async function update(path: string, method: string, value: unknown) {
        if (!canManage || busy) return;
        setBusy(true);
        setError("");
        try {
            await boardData(base + path, boardJson(method, value));
            if (!path && method === "DELETE") {
                client.setQueryData<Awaited<ReturnType<typeof sharedBoardListQuery.queryFn>>>(sharedBoardListQuery.queryKey,
                    (list) => list && { ...list, boards: list.boards.filter((item) => item.id !== id) });
                void client.invalidateQueries({ queryKey: sharedBoardListQuery.queryKey });
                onClose();
                if (hostedBoardScope() === id) navigate("/canvas", { replace: true });
                return;
            }
            if (edit?.kind === "add") setSearch("");
            show();
            const refresh: Promise<unknown>[] = [access.refetch(), client.invalidateQueries({ queryKey: ["hosted-board-usage", id] })];
            if (path !== "/generation-grants") {
                refresh.push(details.refetch(), client.invalidateQueries({ queryKey: sharedBoardListQuery.queryKey }));
            }
            await Promise.all(refresh);
        } catch (cause) {
            const message = cause instanceof Error ? cause.message : "";
            if (message === "CANVAS_NOT_FOUND") {
                setError("请核对用户 ID、画板访问权限和编辑权限。");
            } else if (message === "CANVAS_INVALID_INPUT") {
                setError("请核对分组名称、授权额度或到期时间。");
            } else if (message === "CANVAS_CONFLICT") {
                setError("画板状态已变化或仍有预扣额度，请刷新并检查生图历史。");
            } else setError(message || "保存失败，请重试。");
        } finally {
            setBusy(false);
        }
    }

    function saveMember(event: FormEvent) {
        event.preventDefault();
        if (edit?.kind !== "add") return;
        const target = subject.trim();
        const { subjectKind } = edit;
        if (!target || (subjectKind === "user" && !Number.isSafeInteger(Number(target)))) return setError("请输入有效的用户 ID 或分组名称。");
        if (subjectKind === "user" && Number(target) === board?.ownerId) return setError("所有者已拥有画板权限。");
        if (members.some((entry) => entry.subjectKind === subjectKind && entry.subject === target)) return setError("已添加，请在列表中直接修改权限。");
        void update("/acl", "PUT", { subjectKind, subject: target, role });
    }

    function saveGrant(event: FormEvent) {
        event.preventDefault();
        const userId = Number(subject);
        const amount = Number(limit);
        const expiresAt = Math.floor(new Date(expires).getTime() / 1000);
        if (!Number.isSafeInteger(userId) || userId < 1 || viewer) return setError("请指定有编辑权限的用户。");
        if (!limit || !Number.isSafeInteger(amount) || amount < minimum) return setError(`上限至少为 ${quota.format(minimum)} 额度，且必须是整数。`);
        if (!Number.isSafeInteger(expiresAt) || expiresAt * 1000 <= Date.now()) return setError("请选择未来的到期时间。");
        void update("/generation-grants", "PUT", { userId, limit: amount, expiresAt });
    }

    function memberActions(member: BoardMember) {
        if (!canAssignManager && member.role === "manager") return <span>管理员</span>;
        const name = (member.subjectKind === "group" ? "分组 " : "用户 ") + member.subject;
        return <div className="flex items-center gap-1">
            <RoleSelect label={`${name} 的权限`} value={member.role} owner={canAssignManager} disabled={busy}
                onChange={(next) => void update("/acl", "PUT", { ...member, role: next })} />
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive"
                title="移除权限" aria-label={`移除${name}的权限`} disabled={busy} onClick={() => show({ kind: "remove", member })}><Trash2 /></Button>
        </div>;
    }

    const alert = error && <p role="alert" className="text-sm text-destructive">{error}</p>;
    const cancel = <Button type="button" variant="outline" disabled={busy} onClick={() => show()}>取消</Button>;
    const action = edit?.kind === "delete" ? "删除共享画板" : edit?.kind === "revoke" ? "撤销生图授权" : "移除权限";
    return <CanvasDialog open onClose={() => { if (!busy && !edit) onClose(); }} title="共享设置" width={810}>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <p className="min-w-0 truncate" title={board.title}>{board.title}</p>
            <span className="flex items-center gap-1.5 text-xs">
                <span className={`size-2 rounded-full ${board.billingEnabled ? "bg-(--workbench-message-success)" : "bg-muted-foreground"}`} />
                {board.billingEnabled ? "专包优先，额度不足时个人支付" : "个人支付"}
            </span>
        </div>
        <Tabs value={tab} onValueChange={(next) => { setTab(next); setSearch(""); setError(""); }} className="gap-4 text-sm">
            <TabsList variant="line" className="w-full justify-start border-b border-border pb-1.5">
                <TabsTrigger value="user" className="flex-none"><UserRound />成员 {userIds.length}</TabsTrigger>
                <TabsTrigger value="group" className="flex-none"><Users />分组 {groups.length}</TabsTrigger>
                <TabsTrigger value="settings" className="flex-none"><Settings2 />画板设置</TabsTrigger>
                <TabsTrigger value="prompts" className="flex-none">抽卡与词库</TabsTrigger>
            </TabsList>
            {!edit && alert}
            {(tab === "user" || tab === "group") && <div className="flex flex-wrap items-center gap-2">
                <label className="relative min-w-36 flex-1">
                    <Search className="absolute top-2.5 left-3 size-4 text-muted-foreground" aria-hidden />
                    <Input className="pl-9" type="search" aria-label="查找授权对象" placeholder={tab === "user" ? "搜索用户 ID" : "搜索分组名称"}
                        value={search} onChange={(event) => setSearch(event.target.value)} />
                </label>
                <Button size="icon" variant="ghost" disabled={busy || access.isFetching} aria-label="刷新权限" title="刷新权限"
                    onClick={() => { void access.refetch(); void details.refetch(); }}><RefreshCw className={access.isFetching ? "animate-spin" : ""} /></Button>
                <Button variant="outline" disabled={busy} onClick={() => show({ kind: "grant" })}><ImagePlus />按 ID 授权生图</Button>
                <Button disabled={busy} onClick={() => show({ kind: "add", subjectKind: tab === "user" ? "user" : "group" })}>
                    <Plus />{tab === "user" ? "添加成员" : "添加分组"}
                </Button>
            </div>}
            <TabsContent value="user">
                <div className="hidden grid-cols-[1fr_150px_1.55fr_100px] gap-3 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground md:grid">
                    <span>用户</span><span>个人权限</span><span>生图授权与专包额度</span><span className="text-center">操作</span>
                </div>
                <ul className="max-h-[50dvh] divide-y divide-border overflow-auto">
                    {visibleUsers.map((userId) => {
                        const member = people.get(userId);
                        const grant = byUser.get(userId);
                        const isOwner = userId === board.ownerId;
                        const readOnly = member?.role === "viewer";
                        const Icon = isOwner ? Crown : UserRound;
                        return <li key={userId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-1 py-3 md:grid-cols-[1fr_150px_1.55fr_100px] md:px-3">
                            <span className="flex items-center gap-2 font-medium"><Icon className="size-4 shrink-0" />
                                <span className="break-all">用户 {userId}{hostedBoardActor() === userId && "（我）"}</span>
                            </span>
                            {isOwner ? <span>所有者</span> : member ? memberActions(member) : <span className="text-muted-foreground">未单独设置</span>}
                            <GrantStatus grant={grant} role={isOwner ? "owner" : member?.role} billingEnabled={board.billingEnabled} />
                            <Button size="sm" variant={grant?.enabled ? "ghost" : "outline"} disabled={busy || (readOnly && !grant?.enabled)}
                                onClick={() => show({ kind: "grant", userId })}>{readOnly && !grant?.enabled ? "需编辑权限" : grant?.enabled ? "管理授权" : "授权生图"}</Button>
                        </li>;
                    })}
                </ul>
                {!visibleUsers.length && <p className="py-10 text-center text-muted-foreground">没有匹配的用户</p>}
                <p className="border-t border-border pt-3 text-xs text-muted-foreground">个人权限优先于分组。列表包含所有者、单独添加的成员及生图授权记录。</p>
            </TabsContent>
            <TabsContent value="group" className="space-y-3">
                <p className="text-muted-foreground">分组使用 New API 的分组名称。成员仍需按用户 ID 单独授权生图。</p>
                <ul className="max-h-[50dvh] divide-y divide-border overflow-auto">
                    {visibleGroups.map((member) => <li key={member.subject} className="flex items-center gap-3 py-3">
                        <Users className="size-4 shrink-0" /><span className="min-w-0 flex-1 break-all">{member.subject}</span>{memberActions(member)}
                    </li>)}
                </ul>
                {!visibleGroups.length && <p className="py-10 text-center text-muted-foreground">{query ? "没有匹配的分组" : "尚未添加分组"}</p>}
            </TabsContent>
            <TabsContent value="settings" className="space-y-5">
                <div className="flex items-center justify-between gap-4">
                    <div className="space-y-1">
                        <h3 className="font-medium">优先使用无限画布专包</h3>
                        <p className="text-muted-foreground">专包或板内额度不足、未开通专包或关闭此选项时，改用生成者的余额或普通订阅。首次付费由本人勾选确认，之后可自行关闭提醒。</p>
                    </div>
                    <Switch aria-label="无限画布专包计费" checked={board.billingEnabled} disabled={busy || !board.canConfigureBilling}
                        onCheckedChange={(enabled) => void update("", "PATCH", { enabled })} />
                </div>
                {owner && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
                    <p className="text-muted-foreground">删除后所有人都将失去访问权限，画板不会转回私有。</p>
                    <Button variant="outline" className="text-destructive" disabled={busy} onClick={() => show({ kind: "delete" })}><Trash2 />删除共享画板</Button>
                </div>}
            </TabsContent>
            <TabsContent value="prompts" forceMount hidden={tab !== "prompts"}>
                <PromptDrawManagement id={id} isActive={tab === "prompts"} />
            </TabsContent>
        </Tabs>
        {edit?.kind === "add" && <CanvasDialog title={edit.subjectKind === "user" ? "添加成员" : "添加分组"} open width={430} onClose={() => { if (!busy) show(); }}>
            <form onSubmit={saveMember} className="space-y-4 pt-2">
                <label className="grid gap-1.5">{edit.subjectKind === "user" ? "用户 ID" : "New API 分组名称"}
                    <Input required value={subject} onChange={(event) => setSubject(event.target.value)} disabled={busy}
                        inputMode={edit.subjectKind === "user" ? "numeric" : undefined} pattern={edit.subjectKind === "user" ? "[1-9][0-9]*" : undefined} />
                </label>
                <div className="flex items-center justify-between">画板权限<RoleSelect label="画板权限" value={role} owner={canAssignManager} disabled={busy} onChange={setRole} /></div>
                <p className="text-muted-foreground">{role === "manager" ? "管理员还需主站授予「管理画布共享」权限，才能管理成员和额度。" :
                    role === "editor" ? "可编辑画板。生图需要另行授权。" : "可查看画板、素材和对话。"}</p>
                {alert}
                <footer className="flex justify-end gap-2">{cancel}<Button type="submit" disabled={busy}>保存权限</Button></footer>
            </form>
        </CanvasDialog>}
        {edit?.kind === "grant" && <CanvasDialog title="生图授权" open width={470} onClose={() => { if (!busy) show(); }}>
            <form className="space-y-4 pt-2" onSubmit={saveGrant}>
                {edit.userId ? <p className="font-medium">用户 {edit.userId}{hostedBoardActor() === edit.userId && "（我）"}</p> :
                    <label className="grid gap-1.5">用户 ID<Input required pattern="[1-9][0-9]*" inputMode="numeric" value={subject} disabled={busy}
                        onChange={(event) => selectGrantUser(event.target.value)} /></label>}
                {currentGrant && <div className="rounded-md bg-muted p-3 text-xs tabular-nums">
                    已用 {quota.format(currentGrant.used)} · 预留 {quota.format(currentGrant.reserved)} · 剩余 {quota.format(Math.max(0, currentGrant.limit - minimum))} / {quota.format(currentGrant.limit)}
                </div>}
                <label className="grid gap-1.5">专包用量上限（额度）<Input type="number" required min={minimum} step="1" value={limit} disabled={busy}
                    onChange={(event) => setLimit(event.target.value)} /></label>
                <p className="text-xs text-muted-foreground">{minimum > 0 && `上限不能低于已用和预留合计 ${quota.format(minimum)}。`}
                    {board.billingEnabled ? "填写正数可优先使用本人的专包。填写 0 或剩余额度不足时，使用本人的余额或普通订阅。" : "专包计费已关闭，使用生成者的余额或普通订阅。"}
                </p>
                <label className="grid gap-1.5">到期时间<Input type="datetime-local" required value={expires} disabled={busy} onChange={(event) => setExpires(event.target.value)} /></label>
                <div className="flex gap-2">{[1, 7, 30, 90].map((days) => <Button key={days} type="button" variant="outline" size="sm" disabled={busy}
                    onClick={() => setExpires(localDate(new Date(Date.now() + days * 86_400_000)))}>{days} 天</Button>)}</div>
                {viewer && <p role="status">查看者需先取得编辑权限才能生图。</p>}
                {alert}
                <footer className="flex flex-wrap justify-end gap-2">
                    {currentGrant?.enabled && <Button type="button" className="mr-auto text-destructive" variant="ghost" disabled={busy}
                        onClick={() => show({ kind: "revoke", userId: currentGrant.userId })}>撤销授权</Button>}
                    {cancel}<Button type="submit" disabled={busy || viewer}>保存授权</Button>
                </footer>
            </form>
        </CanvasDialog>}
        {edit && edit.kind !== "add" && edit.kind !== "grant" && <CanvasDialog open title={action} width={440} onClose={() => { if (!busy) show(); }}
            description={edit.kind === "delete" ? `删除「${board.title}」后，包括你在内的所有人都将失去访问权限，画板不会转回私有。` :
                edit.kind === "revoke" ? `用户 ${edit.userId} 将无法继续在本画板发起生图。` :
                `移除${edit.member.subjectKind === "user" ? "用户" : "分组"}「${edit.member.subject}」的权限后，其他个人或分组权限仍可生效。已有生图授权需单独撤销。`}>
            {alert}
            <footer className="mt-4 flex justify-end gap-2">
                <Button data-cancel variant="outline" disabled={busy} onClick={() => show()}>取消</Button>
                <Button variant="destructive" disabled={busy} onClick={() => {
                    if (edit.kind === "delete") void update("", "DELETE", {});
                    else if (edit.kind === "revoke") void update("/generation-grants", "DELETE", { userId: edit.userId });
                    else void update("/acl", "DELETE", { subject: edit.member.subject, subjectKind: edit.member.subjectKind });
                }}>确认{action}</Button>
            </footer>
        </CanvasDialog>}
    </CanvasDialog>;
}
