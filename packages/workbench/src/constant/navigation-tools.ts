import type { PluginNavigationEntry } from "@infinite-canvas/plugin-sdk";
import { createContext } from "react";
import type { LucideIcon } from "lucide-react";
import { isHostedCanvas } from "@workbench/lib/hosted-session";

// 托管站点的根路径会跳回主站聊天页，工作台首页使用独立路由。
export const workbenchHomePath = isHostedCanvas ? "/home" : "/";

type NavigationTool = {
    /**
     * 导航对应的一级路由。
     */
    slug: string;
    /**
     * 导航显示名称。
     */
    label: string;
    /**
     * 导航图标。
     */
    icon: LucideIcon;
};

export const NavigationContext = createContext<readonly NavigationTool[]>([]);

export const NavigationCatalogContext = createContext<readonly PluginNavigationEntry[]>([]);
