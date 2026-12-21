import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PromptPack } from "@infinite-canvas/shared/prompt-draw";
import { fetchHosted, getHostedBoardPermissions, subscribeHostedPermissions } from "./hosted-session";
import { boardEndpoint, getBoardStatus, hostedBoardScope, subscribeBoardStatus } from "./shared-boards";

export type PromptDrawAccess = {
    boardId: string;
    canEdit: boolean;
    canManage: boolean;
    revision: string;
    expiresAt: number;
};
export type PromptDrawPackResponse = { pack: PromptPack; maxRisk: number; revision: string };

export function usePromptDrawAccess(): PromptDrawAccess | undefined {
    const status = useSyncExternalStore(subscribeBoardStatus, getBoardStatus);
    const access = useSyncExternalStore(subscribeHostedPermissions, getHostedBoardPermissions);
    if (!access || access.boardId !== hostedBoardScope() || status.unavailable || !status.promptDraw?.enabled || access.expiresAt * 1000 <= Date.now()) return;
    return {
        boardId: access.boardId, canEdit: access.canEdit, canManage: access.canManage,
        revision: status.promptDraw.revision, expiresAt: access.expiresAt,
    };
}

export function usePromptDrawPack(access: PromptDrawAccess | undefined) {
    return useQuery({
        queryKey: ["prompt-draw-pack", access?.boardId, access?.revision],
        enabled: !!access,
        queryFn: ({ signal }) => promptDrawData<PromptDrawPackResponse>(access!.boardId, "", { signal }),
        staleTime: Infinity,
        retry: false,
    });
}

export async function promptDrawData<T>(boardId: string, suffix: string, init?: RequestInit): Promise<T> {
    const response = await fetchHosted(boardEndpoint(boardId) + "/prompt-draw" + suffix, init);
    const body = await response.json();
    if (!response.ok) throw new Error(body?.error?.message ?? (
        response.status === 403 ? "当前账号没有操作此词库的权限。" :
            response.status === 409 ? "词库设置已更新，请刷新后重试。" : "暂时无法读取词库，请重试。"
    ));
    return body.data as T;
}
