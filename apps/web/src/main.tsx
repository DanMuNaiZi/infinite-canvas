import { beginHostedSession, dashboardOrigin, isHostedCanvas } from "@infinite-canvas/workbench/lib/hosted-session";
import { CANVAS_DASHBOARD_ORIGINS } from "./constant/runtime-config";

const root = document.getElementById("root")!;

function showStatus(message: string, retry?: () => void) {
    root.setAttribute("role", "status");
    root.textContent = message;
    if (retry) {
        const button = document.createElement("button");
        button.textContent = "重试";
        button.onclick = retry;
        root.append(button);
    }
}

async function start() {
    if (!isHostedCanvas) {
        try {
            const saved = JSON.parse(localStorage.getItem("infinite-canvas:theme_store") ?? "{}");
            const theme = saved.state?.theme === "light" ? "light" : "dark";
            document.documentElement.classList.toggle("dark", theme === "dark");
            document.documentElement.style.colorScheme = theme;
        } catch { /* The workbench uses its default theme. */ }
        const { startBrowser } = await import("@infinite-canvas/workbench/startup/browser");
        await startBrowser();
        (await import("./bootstrap")).mountApp();
        return;
    }

    const url = new URL(location.href);
    if (window.parent === window) {
        const response = await fetch("/api/hosted/config", { credentials: "omit", cache: "no-store" });
        if (!response.ok) throw new Error("CANVAS_CONFIG_UNAVAILABLE");
        const { dashboardEntry, dashboardOrigin: configuredDashboardOrigin } = await response.json();
        const path = typeof dashboardEntry === "string" && /^\/chat\/\d+$/.test(dashboardEntry) ? dashboardEntry : "/";
        const parentOrigin = CANVAS_DASHBOARD_ORIGINS?.includes(configuredDashboardOrigin) ? configuredDashboardOrigin : dashboardOrigin;
        location.replace(new URL(path, parentOrigin));
        return;
    }
    if (url.searchParams.has("canvasSessionEnded")) {
        url.searchParams.delete("canvasSessionEnded");
        const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        if (navigation?.type !== "reload") {
            showStatus("画布会话已结束。", () => location.replace(url));
            return;
        }
    }
    for (const key of ["baseUrl", "baseurl", "apiKey", "apikey"]) url.searchParams.delete(key);
    if (url.href !== location.href) history.replaceState(null, "", url);

    showStatus("正在验证 New API 登录状态…");
    let unmount: (() => void) | undefined;
    let leaving = false;
    window.addEventListener("pagehide", () => { leaving = true; }, { once: true });
    window.addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });
    const session = beginHostedSession(CANVAS_DASHBOARD_ORIGINS ?? [dashboardOrigin], () => {
        unmount?.();
        showStatus("会话已结束，请从控制台重新打开无限画布。");
        if (!leaving) {
            // Replace the document to release workbench stores, caches, and blob URLs.
            const locked = new URL("/canvas", location.origin);
            locked.searchParams.set("canvasSessionEnded", "1");
            location.replace(locked);
        }
    }, () => showStatus("画布验证服务暂时繁忙，将自动重试。"));
    try {
        const userId = await session.ready;
        showStatus("正在加载画布…");
        const resumeKey = "canvas:last-project:" + userId;
        if (location.pathname === "/canvas" || location.pathname === "/canvas/") {
            try {
                const last = sessionStorage.getItem(resumeKey);
                if (last && /^[\w-]{1,128}(?:\?shared=1)?$/.test(last)) history.replaceState(null, "", "/canvas/" + last);
            } catch { /* The server library still works when browser storage is disabled. */ }
        }
        const { startHosted } = await import("@infinite-canvas/workbench/startup/hosted");
        session.signal.throwIfAborted();
        await startHosted(userId);
        session.signal.throwIfAborted();
        const { mountApp } = await import("./bootstrap");
        session.signal.throwIfAborted();
        unmount = mountApp(resumeKey);
    } catch (error) {
        if (!session.signal.aborted) throw error;
    }
}

void start().catch((error) => {
    console.error("[web] startup failed", error);
    showStatus(isHostedCanvas ? "暂时无法打开云端画布。" : "暂时无法打开画布。请确认浏览器允许保存网站数据。", () => location.reload());
});
