import { fetchHosted, getHostedBoardPermissions, isHostedCanvas, subscribeHostedPermissions } from "@workbench/lib/hosted-session";

export type BoardRole = "owner" | "manager" | "editor" | "viewer";
export type SharedBoard = {
    id: string;
    ownerId: number;
    sourceProjectId: string;
    title: string;
    role: BoardRole;
    billingEnabled: boolean;
    canConfigureBilling?: boolean;
    canManageSharing?: boolean;
    siteAdmin?: boolean;
    active: boolean;
};
export type BoardMember = {
    subjectKind: "user" | "group";
    subject: string;
    role: Exclude<BoardRole, "owner">;
};
export type BoardGrant = {
    userId: number;
    limit: number;
    used: number;
    reserved: number;
    expiresAt: number;
    enabled: boolean;
};
export type BoardMembers = { members: BoardMember[]; grants: BoardGrant[] };
export type BoardStatus = {
    promptDraw?: { enabled: boolean; revision: string; maxRisk: number };
    role?: BoardRole;
    canConfigureBilling?: boolean;
    canManageSharing?: boolean;
    siteAdmin?: boolean;
    unavailable?: boolean;
    conflict?: { version: string };
};
export const boardRoleLabels: Record<BoardRole, string> = { owner: "所有者", manager: "管理员", editor: "编辑者", viewer: "查看者" };

export function canManageBoard(board: BoardStatus) {
    return board.canManageSharing === true && (board.role === "owner" || board.role === "manager");
}

export const sharedBoardRoute = (id: string) => "/canvas/" + encodeURIComponent(id) + "?shared=1";

export function sharedBoardIdFor(url: URL) {
    if (url.searchParams.get("shared") !== "1") return undefined;
    return /^\/canvas\/([\w-]{1,128})\/?$/.exec(url.pathname)?.[1];
}

let scopedBoard: string | undefined;
let actorId: number | undefined;
let acceptVersionEdge: ((before: string, after: string) => void) | undefined;
let boardStatus: BoardStatus = {};
const listeners = new Set<() => void>();

export function setHostedBoardScope(id: string | undefined, userId: string | undefined) {
    scopedBoard = id;
    actorId = userId === undefined ? undefined : Number(userId);
    syncBoardPermissions();
}
export function hostedBoardActor() { return actorId; }
export function initializeBoardImageBaseline(accept: (before: string, after: string) => void) { acceptVersionEdge = accept; }
export function acceptBoardImageVersion(before: string | null | undefined, after: string | null | undefined) {
    if (before && after && /^[a-f0-9]{64}$/.test(before) && /^[a-f0-9]{64}$/.test(after)) acceptVersionEdge?.(before, after);
}
export function hostedBoardScope() { return scopedBoard; }
export function getBoardStatus() { return boardStatus; }
export function setBoardStatus(next: Partial<BoardStatus>) {
    if (Object.entries(next).every(([key, value]) => boardStatus[key as keyof BoardStatus] === value)) return;
    boardStatus = { ...boardStatus, ...next };
    for (const notify of listeners) notify();
}
export function subscribeBoardStatus(notify: () => void) {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
}
function syncBoardPermissions() {
    if (!scopedBoard) return;
    const access = getHostedBoardPermissions();
    if (!access || access.boardId !== scopedBoard) {
        setBoardStatus({ unavailable: true, role: undefined, siteAdmin: false, canManageSharing: false, canConfigureBilling: false, promptDraw: undefined });
        return;
    }
    setBoardStatus({
        role: access.role, canManageSharing: access.canManage, canConfigureBilling: access.canConfigureBilling,
        siteAdmin: access.siteAdmin === true, promptDraw: access.promptDraw, unavailable: false,
    });
}
subscribeHostedPermissions(syncBoardPermissions);

export const boardsEndpoint = "/api/canvas/boards";
export const boardEndpoint = (id: string) => boardsEndpoint + "/" + encodeURIComponent(id);
export const adminBoardsEndpoint = "/api/canvas/boards/admin";
export const sharedBoardListQuery = {
    queryKey: ["hosted-shared-boards"] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => readSharedBoards(signal),
    enabled: isHostedCanvas,
};

export const adminBoardListQuery = {
    queryKey: ["hosted-admin-shared-boards"] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => readAdminSharedBoards(signal),
    enabled: isHostedCanvas,
};

export async function boardData<T>(path: string, init?: RequestInit) {
    const response = await fetchHosted(path, init);
    if (!response.ok) {
        const data = await response.json().catch(() => null);
        if (data?.error?.code === "CANVAS_SHARING_FORBIDDEN") throw new Error("当前账号没有管理画布共享的权限。");
        const fallback = response.status === 403 ? "你没有进行此操作的权限。" : response.status === 404 ? "画板功能或画板暂时不可用。" : "暂时无法处理共享画板，请重试。";
        throw new Error(typeof data?.error?.message === "string" ? data.error.message : fallback);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()).data as T;
}

export async function readSharedBoards(signal: AbortSignal) {
    if (!isHostedCanvas) return null;
    const response = await fetchHosted(boardsEndpoint, { signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("暂时无法读取共享画板。");
    const { data, canManageSharing } = await response.json() as { data: SharedBoard[]; canManageSharing?: boolean };
    return { boards: data, canManageSharing: canManageSharing === true };
}

export async function readAdminSharedBoards(signal: AbortSignal) {
    if (!isHostedCanvas) return null;
    const response = await fetchHosted(adminBoardsEndpoint, { signal });
    if (response.status === 404) return null;
    if (response.status === 403) throw new Error("当前账号没有跨画布管理权限。");
    if (!response.ok) throw new Error("暂时无法读取全部共享画板。");
    const { data, canManageSharing, siteAdmin } = await response.json() as { data: SharedBoard[]; canManageSharing?: boolean; siteAdmin?: boolean };
    return { boards: data, canManageSharing: canManageSharing === true, siteAdmin: siteAdmin === true };
}

export function boardJson(method: string, value: unknown): RequestInit {
    return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) };
}
