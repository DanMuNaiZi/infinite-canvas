import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { preferenceStorage } from "@workbench/services/storage/persist";
import type { AgentChatItem } from "./use-agent-chat-store";

import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import type { CanvasAgentSnapshot } from "@workbench/lib/canvas/canvas-agent-ops";

export type AgentCanvasContext = { signal: AbortSignal; snapshot: CanvasAgentSnapshot; applyOps: (ops?: CanvasAgentOp[]) => Promise<CanvasAgentSnapshot> };
type AgentStore = {
    panelOpen: boolean;
    panelClosing: boolean;
    activeTab: "chat" | "history" | "mcp";
    canvasContext: AgentCanvasContext | null;
    runningThreadId: string;
    controller: AbortController | null;
    liveItems: AgentChatItem[];
    compacting: boolean;
    setAgentState: (patch: Partial<Pick<AgentStore, "activeTab" | "runningThreadId" | "controller" | "liveItems" | "compacting">>) => void;
    setCanvasContext: (context: AgentCanvasContext | null) => void;
    openPanel: () => void;
    closePanel: () => void;
    togglePanel: () => void;
};

export const CANVAS_AGENT_PANEL_MOTION_MS = 500;
// Only the width is a preference. Canvas snapshots and chat activity stay in memory.
export const useAgentPanelSize = create<{ width: number }>()(persist(() => ({ width: 440 }), {
    name: "infinite-canvas:agent_panel", storage: createJSONStorage(() => preferenceStorage),
}));
export const useAgentStore = create<AgentStore>()((set, get) => ({
    panelOpen: false,
    panelClosing: false,
    activeTab: "chat",
    canvasContext: null,
    runningThreadId: "",
    controller: null,
    liveItems: [],
    compacting: false,
    setAgentState: (patch) => set(patch),
    setCanvasContext: (canvasContext) => set({ canvasContext }),
    openPanel: () => set({ panelOpen: true, panelClosing: false }),
    closePanel: () => {
        set({ panelOpen: false, panelClosing: true });
        setTimeout(() => { if (get().panelClosing) set({ panelClosing: false }); }, CANVAS_AGENT_PANEL_MOTION_MS);
    },
    togglePanel: () => get().panelOpen ? get().closePanel() : get().openPanel(),
}));
