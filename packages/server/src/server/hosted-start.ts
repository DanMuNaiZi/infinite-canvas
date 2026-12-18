import { access } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { createHostedCanvasApp } from "./hosted.js";

function requiredEnv(name: string) {
    const value = process.env[name]?.trim();
    if (!value) throw new Error("Missing environment variable " + name);
    return value;
}

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
const webRoot = requiredEnv("CANVAS_WEB_ROOT");
await access(path.join(webRoot, "index.html"));
const hosted = createHostedCanvasApp({
    dataDir: requiredEnv("CANVAS_DATA_DIR"),
    newApiOrigin: requiredEnv("CANVAS_NEW_API_URL"),
    canvasOrigin: requiredEnv("CANVAS_ORIGIN"),
    dashboardOrigin: requiredEnv("CANVAS_DASHBOARD_ORIGIN"),
    additionalDashboardOrigins: process.env.CANVAS_ADDITIONAL_DASHBOARD_ORIGINS?.split(",").map((origin) => origin.trim()).filter(Boolean),
    webRoot,
    ingressSecret: process.env.CANVAS_INGRESS_SECRET,
    internalSecret: process.env.CANVAS_INTERNAL_SECRET,
    imageRelayOrigin: process.env.CANVAS_PRIMARY_IMAGE_RELAY_URL,
    galleryOrigin: process.env.CANVAS_GALLERY_ORIGIN,
    galleryRoot: process.env.CANVAS_GALLERY_ROOT,
    galleryPathPrefix: process.env.CANVAS_GALLERY_PATH_PREFIX,
    galleryReferenceTtlDays: process.env.CANVAS_GALLERY_REFERENCE_TTL_DAYS ? Number(process.env.CANVAS_GALLERY_REFERENCE_TTL_DAYS) : undefined,
    dashboardEntry: process.env.CANVAS_DASHBOARD_ENTRY,
});
const http = createServer(hosted.app);
http.listen(port, "0.0.0.0");

const stop = () => {
    http.close();
    const closed = hosted.close();
    http.closeAllConnections();
    void closed.catch(() => { process.exitCode = 1; });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
