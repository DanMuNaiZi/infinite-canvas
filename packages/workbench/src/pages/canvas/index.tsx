import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Download, FileUp, LoaderCircle, Plus } from "lucide-react";
import { toast } from "sonner";

import { ArchivePublishError, importProjectArchive } from "@workbench/lib/canvas/work-archive";
import { CanvasDeleteProjectsDialog } from "@workbench/components/canvas/canvas-delete-projects-dialog";
import { CanvasProjectCard, SharedCanvasProjectCard } from "@workbench/components/canvas/canvas-project-card";
import { ClickSpark, FadeContent } from "@workbench/components/ui/react-bits";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@workbench/stores/canvas/use-canvas-ui-store";
import { useProjectExport } from "@workbench/hooks/use-project-export";
import { useCanvasProjectActions } from "@workbench/hooks/use-canvas-project-actions";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { isHostedCanvas } from "@workbench/lib/hosted-session";
import { sharedBoardListQuery } from "@workbench/lib/shared-boards";
import { SharedBoardLibrary } from "./shared-boards";
import { BoardManagement } from "./components/board-management";
import "./canvas-library.css";

export default function CanvasPage() {
    const exportProjects = useProjectExport();

    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const { scope, createProject, creating } = useCanvasProjectActions(`canvas-library:${searchParams.toString()}`);
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef<ScopeBinding | null>(null);
    const [failedAutoScope, setFailedAutoScope] = useState<ScopeBinding | null>(null);
    const [titleFilter, setTitleFilter] = useState("");
    const [manageId, setManageId] = useState<string>();
    const hydrated = useCanvasStore((state) => state.hydrated);
    const projects = useCanvasStore((state) => state.projects);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const sharedBoards = useQuery(sharedBoardListQuery);
    const ownedBoards = sharedBoards.data?.boards.filter((board) => board.role === "owner") ?? [];
    const publishedIds = new Set(ownedBoards.flatMap((board) => [board.id, board.sourceProjectId]));
    const privateProjects = projects.filter((project) => !publishedIds.has(project.id));
    const selectedProjects = privateProjects.filter((project) => selectedIds.includes(project.id));
    const titleQuery = titleFilter.trim().toLowerCase();
    const matchingProjects = privateProjects.filter((project) => project.title.toLowerCase().includes(titleQuery));
    const matchingBoards = ownedBoards.filter((board) => board.title.toLowerCase().includes(titleQuery));

    const mode = searchParams.get("mode");
    const agentMode = mode === "new" || mode === "recent" || mode === "choose";
    const agentQuery = agentMode ? `?${searchParams.toString()}` : "";
    const createAndEnter = useCallback(async () => {
        if (!scope || scope.signal.aborted) return;
        const query = agentQuery;
        const id = await createProject(`无限画布 ${useCanvasStore.getState().projects.length + 1}`);
        if (id && !scope.signal.aborted) navigate(`/canvas/${id}${query}`);
    }, [agentQuery, createProject, navigate, scope]);
    const importCanvas = async (file?: File) => {
        if (!file || !scope || scope.signal.aborted) return;
        try {
            const ids = await importProjectArchive(file, scope.signal);
            if (!scope.signal.aborted) toast.success(`已导入 ${ids.length} 个画布`, workbenchMessageOptions.success);
        } catch (error) {
            if (!scope.signal.aborted) toast.error(error instanceof ArchivePublishError ? error.message : "导入失败，请选择包含完整文件的画布作品包。", workbenchMessageOptions.error);
        } finally {
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    useEffect(() => {
        if (!hydrated || !scope || autoOpenRef.current === scope || (mode !== "new" && mode !== "recent")) return;
        autoOpenRef.current = scope;
        const recent = mode === "recent" ? projects[0]?.id : undefined;
        const query = agentQuery;
        void Promise.resolve().then(async () => {
            if (scope.signal.aborted) return;
            const id = recent ?? await createProject(`无限画布 ${useCanvasStore.getState().projects.length + 1}`);
            if (scope.signal.aborted) return;
            if (id) navigate(`/canvas/${id}${query}`);
            else setFailedAutoScope(scope);
        });
    }, [agentQuery, createProject, hydrated, mode, navigate, projects, scope]);

    if (hydrated && (mode === "new" || mode === "recent") && (!scope || failedAutoScope !== scope)) return <main className="flex h-full items-center justify-center bg-background text-sm text-stone-500">正在打开画布...</main>;

    return (
        <main className="canvas-library generation-workspace-controls h-full overflow-auto bg-background text-stone-950 dark:text-stone-100">
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-8 px-6 py-10">
                <FadeContent y={6} duration={0.22}>
                    <header className="flex flex-wrap items-end justify-between gap-4 border-b border-stone-200 pb-6 dark:border-stone-800">
                    <div>
                        <p className="text-xs text-stone-500">画布库</p>
                        <h1 className="mt-3 text-3xl font-semibold">无限画布</h1>
                    </div>
                        <div className="flex flex-wrap items-center gap-2">
                        {selectedProjects.length ? (
                            <>
                                <Button variant="outline" disabled={!hydrated} onClick={() => void exportProjects(selectedProjects, `无限画布-${selectedProjects.length}`)}>
                                    <Download className="size-4" />导出选中
                                </Button>
                                <Button variant="outline" disabled={!hydrated} onClick={() => setDeleteIds(selectedProjects.map((project) => project.id))}>
                                    删除选中
                                </Button>
                            </>
                        ) : null}
                        {privateProjects.length > 0 && !titleQuery ? (
                            <Button variant="outline" disabled={!hydrated} onClick={() => setDeleteIds(privateProjects.map((project) => project.id))}>
                                {ownedBoards.length ? "删除全部私有画布" : "删除全部"}
                            </Button>
                        ) : null}
                        <Button variant="outline" disabled={!hydrated} onClick={() => inputRef.current?.click()}>
                            <FileUp className="size-4" />导入画布
                        </Button>
                        <ClickSpark>
                                <Button disabled={!hydrated || creating} aria-busy={creating} onClick={createAndEnter}>
                                    {creating ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}新建画布
                                </Button>
                        </ClickSpark>
                        </div>
                    </header>
                </FadeContent>

                <section className="space-y-4" aria-label="我的画布">
                    {isHostedCanvas && <div className="flex flex-wrap items-center justify-between gap-3">
                        <h2 className="text-lg font-semibold">我的画布</h2>
                        {(privateProjects.length > 0 || ownedBoards.length > 0 || titleFilter) && (
                            <Input type="search" className="w-full sm:w-60" aria-label="按名称查找画布" placeholder="按名称查找画布" value={titleFilter} onChange={(event) => setTitleFilter(event.target.value)} />
                        )}
                    </div>}
                    {!hydrated || (sharedBoards.isLoading && !privateProjects.length) ? (
                        <div className="flex min-h-[360px] items-center justify-center border-y border-border text-sm text-muted-foreground">正在加载画布...</div>
                    ) : matchingProjects.length || matchingBoards.length ? (
                        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
                            {matchingProjects.map((project) => <CanvasProjectCard key={project.id} project={project} />)}
                            {matchingBoards.map((board) => <SharedCanvasProjectCard key={board.id} board={board}
                                onManage={sharedBoards.data?.canManageSharing ? () => setManageId(board.id) : undefined} />)}
                        </div>
                    ) : titleQuery && (privateProjects.length || ownedBoards.length) ? (
                        <p role="status" className="border-y border-border py-12 text-center text-sm text-muted-foreground">没有符合搜索条件的画布</p>
                    ) : !sharedBoards.isError ? (
                        <div className="flex min-h-[360px] flex-col items-center justify-center border-y border-border text-center">
                            <h2 className="text-xl font-medium">还没有画布</h2>
                            <p className="mt-3 text-sm text-muted-foreground">新建一个画布后，就可以独立保存节点、连线和画布外观。</p>
                            <Button disabled={creating} aria-busy={creating} className="mt-6" onClick={createAndEnter}>
                                {creating ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}新建画布
                            </Button>
                        </div>
                    ) : null}
                </section>
                {isHostedCanvas && <SharedBoardLibrary onManage={setManageId} />}
                {manageId && sharedBoards.data?.canManageSharing && <BoardManagement id={manageId} onClose={() => setManageId(undefined)} />}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <CanvasDeleteProjectsDialog />
        </main>
    );
}
