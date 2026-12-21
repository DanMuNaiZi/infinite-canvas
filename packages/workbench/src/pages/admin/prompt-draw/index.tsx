import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { RefreshCw, Settings2 } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { BoardManagement } from "@workbench/pages/canvas/components/board-management";
import { adminBoardListQuery } from "@workbench/lib/shared-boards";
import { isHostedCanvas } from "@workbench/lib/hosted-session";

export default function PromptDrawAdminPage() {
    const boards = useQuery(adminBoardListQuery);
    const [filter, setFilter] = useState("");
    const [manageId, setManageId] = useState<string>();
    const query = filter.trim().toLowerCase();
    const rows = boards.data?.boards.filter(board => !query || `${board.title} ${board.id} ${board.ownerId}`.toLowerCase().includes(query)) ?? [];

    if (!isHostedCanvas) return <main className="mx-auto flex h-full max-w-5xl flex-col gap-3 px-6 py-10"><h1 className="text-2xl font-semibold">抽卡与共享画板管理</h1><p role="alert" className="text-destructive">此页面仅用于已登录的共享画布。</p></main>;
    if (boards.isPending) return <main className="flex h-full items-center justify-center text-sm text-muted-foreground">正在读取共享画板…</main>;
    if (boards.isError) return <main className="mx-auto flex h-full max-w-5xl flex-col gap-4 px-6 py-10">
        <h1 className="text-2xl font-semibold">抽卡与共享画板管理</h1>
        <p role="alert" className="text-destructive">{boards.error instanceof Error ? boards.error.message : "无法读取共享画板。"}</p>
        <Button variant="outline" className="w-fit" onClick={() => void boards.refetch()}><RefreshCw />重试</Button>
    </main>;
    if (!boards.data?.siteAdmin && !boards.data?.canManageSharing) return <main className="mx-auto flex h-full max-w-5xl flex-col gap-3 px-6 py-10">
        <h1 className="text-2xl font-semibold">抽卡与共享画板管理</h1>
        <p role="alert" className="text-destructive">当前账号没有跨画布管理权限。</p>
        <Link className="text-sm underline" to="/canvas">返回画布库</Link>
    </main>;

    return <main className="h-full overflow-auto bg-background text-foreground">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-10">
            <header className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-5">
                <div>
                    <p className="text-xs text-muted-foreground">管理员入口</p>
                    <h1 className="mt-2 text-2xl font-semibold">抽卡与共享画板管理</h1>
                    <p className="mt-2 text-sm text-muted-foreground">选择画板后可管理成员、专包额度、抽卡开关和词库版本。</p>
                </div>
                <div className="flex items-center gap-2">
                    <Input className="w-56" type="search" aria-label="搜索共享画板" placeholder="搜索名称、ID 或所有者" value={filter} onChange={event => setFilter(event.target.value)} />
                    <Button variant="ghost" size="icon" aria-label="刷新" title="刷新" onClick={() => void boards.refetch()}><RefreshCw className={boards.isFetching ? "animate-spin" : ""} /></Button>
                </div>
            </header>
            {!rows.length ? <p className="border-y border-border py-12 text-center text-sm text-muted-foreground">没有符合条件的共享画板。</p> : <ul className="divide-y divide-border border-y border-border">
                {rows.map(board => <li key={board.id} className="flex flex-wrap items-center gap-4 py-4">
                    <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{board.title}</p>
                        <p className="mt-1 break-all text-xs text-muted-foreground">ID {board.id} · 所有者 {board.ownerId}</p>
                    </div>
                    <span className="text-xs text-muted-foreground">{board.active ? "启用" : "停用"}</span>
                    <Button variant="outline" size="sm" onClick={() => setManageId(board.id)}><Settings2 />管理</Button>
                </li>)}
            </ul>}
        </div>
        {manageId && <BoardManagement id={manageId} onClose={() => setManageId(undefined)} />}
    </main>;
}
