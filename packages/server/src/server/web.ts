import express from "express";
import path from "node:path";

export function createStaticWeb(directory: string, cacheBuildAssets = false) {
    const router = express.Router();
    const assets = path.resolve(directory, "assets");
    router.use(express.static(directory, {
        setHeaders(res, file) {
            if (cacheBuildAssets && path.dirname(file) === assets && /-[\w-]{8}\.(?:js|css|woff2?|svg|png|webp)$/i.test(path.basename(file))) {
                res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
            }
        },
    }));
    router.get("/{*path}", (req, res, next) => {
        if (path.extname(req.path)) return next();
        res.sendFile("index.html", { root: directory });
    });
    return router;
}
