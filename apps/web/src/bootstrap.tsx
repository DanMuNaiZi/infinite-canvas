import React from "react";
import { createRoot } from "react-dom/client";
import "@infinite-canvas/workbench/styles/app.css";
import { RouterProvider } from "react-router-dom";

import { AppProviders } from "@infinite-canvas/workbench/components/layout/app-providers";

import { initAnalytics } from "@/lib/analytics";
import { router } from "./router";

import { NavigationContext, workbenchHomePath } from "@infinite-canvas/workbench/constant/navigation-tools";
import { navigationTools } from "./navigation";
import { isHostedCanvas } from "@infinite-canvas/workbench/lib/hosted-session";
import { sharedBoardIdFor } from "@infinite-canvas/workbench/lib/shared-boards";

export function mountApp(resumeKey?: string) {
    if (!isHostedCanvas) initAnalytics();
    document.body.style.fontFamily = '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';

    const container = document.getElementById("root")!;
    container.removeAttribute("role");
    container.replaceChildren();
    const root = createRoot(container);
    root.render(
        <React.StrictMode>
            <NavigationContext.Provider value={navigationTools}>
                <AppProviders>
                    <RouterProvider router={router} />
                </AppProviders>
            </NavigationContext.Provider>
        </React.StrictMode>,
    );
    const rememberProject = () => {
        if (!resumeKey) return;
        const path = router.state.location.pathname;
        const id = /^\/canvas\/([\w-]{1,128})\/?$/.exec(path)?.[1];
        try {
            if (id) sessionStorage.setItem(resumeKey, id + (sharedBoardIdFor(new URL(path + router.state.location.search, location.origin)) ? "?shared=1" : ""));
            else if (path === workbenchHomePath || path === "/canvas" || path === "/canvas/") sessionStorage.removeItem(resumeKey);
        } catch { /* Storage is optional. */ }
    };
    rememberProject();
    const unsubscribe = resumeKey ? router.subscribe(rememberProject) : undefined;
    return () => { unsubscribe?.(); root.unmount(); router.dispose(); };
}
