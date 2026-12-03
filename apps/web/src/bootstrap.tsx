import React from "react";
import { createRoot } from "react-dom/client";
import "@infinite-canvas/workbench/styles/app.css";
import { RouterProvider } from "react-router-dom";

import { AppProviders } from "@infinite-canvas/workbench/components/layout/app-providers";

import { initAnalytics } from "@/lib/analytics";
import { router } from "./router";

import { NavigationContext } from "@infinite-canvas/workbench/constant/navigation-tools";
import { navigationTools } from "./navigation";
import { isHostedCanvas } from "@infinite-canvas/workbench/lib/hosted-session";

export function mountApp() {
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
    return () => { root.unmount(); router.dispose(); };
}
