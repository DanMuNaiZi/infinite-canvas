import { PluginPageView } from "@infinite-canvas/workbench/components/plugins/plugin-contributions";
import { createBrowserRouter, Outlet } from "react-router-dom";

import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import { workbenchHomePath } from "@infinite-canvas/workbench/constant/navigation-tools";
import UserLayout from "@infinite-canvas/workbench/layouts/user-layout";
import AssetsPage from "@infinite-canvas/workbench/pages/assets";
import CanvasPage from "@infinite-canvas/workbench/pages/canvas";
import CreateHistoryPage from "@infinite-canvas/workbench/pages/create/history";
import HomePage from "@infinite-canvas/workbench/pages/home";
import NotFound from "@infinite-canvas/workbench/pages/not-found";
import PromptsPage from "@infinite-canvas/workbench/pages/prompts";

export const router = createBrowserRouter([
    {
        element: (
            <UserLayout>
                <AnalyticsTracker />
                <Outlet />
            </UserLayout>
        ),
        children: [
            { path: "/extensions/:pageId", element: <PluginPageView /> },
            { path: workbenchHomePath, element: <HomePage /> },
            { path: "/create/history", element: <CreateHistoryPage /> },
            { path: "/create", lazy: async () => ({ Component: (await import("@infinite-canvas/workbench/pages/create")).default }) },
            { path: "/assets", element: <AssetsPage /> },
            { path: "/prompts", element: <PromptsPage /> },
            { path: "/admin/prompt-draw", lazy: async () => ({ Component: (await import("@infinite-canvas/workbench/pages/admin/prompt-draw")).default }) },
            { path: "/canvas", element: <CanvasPage /> },
            { path: "/canvas/:id", lazy: async () => ({ Component: (await import("@infinite-canvas/workbench/pages/canvas/project")).default }) },
            { path: "*", element: <NotFound /> },
        ],
    },
]);
