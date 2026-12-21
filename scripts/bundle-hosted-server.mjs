import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Build the Linux server for an offline Docker build context. The Node
// executable and web dist are supplied separately by the release packager.
const root = fileURLToPath(new URL("../", import.meta.url));
const output = process.argv[2];
if (!output) throw new Error("Usage: node scripts/bundle-hosted-server.mjs <output-directory>");
const out = path.resolve(output);
mkdirSync(out, { recursive: true });
const require = createRequire(new URL("../package.json", import.meta.url));
const esbuild = createRequire(require.resolve("tsx/package.json"))("esbuild");
await esbuild.build({
    absWorkingDir: root,
    entryPoints: ["packages/server/src/server/hosted-start.ts"],
    outfile: path.join(out, "server.mjs"),
    platform: "node",
    target: "node24",
    bundle: true,
    format: "esm",
    legalComments: "eof",
    external: ["fs-native-extensions"],
    banner: { js: "import { createRequire as __buildRequire } from 'node:module'; const require = __buildRequire(import.meta.url);" },
});

// N-API resolves its platform binary relative to the installed package.
// Preserve the lockfile-resolved native dependency tree and its licenses.
const pending = [["fs-native-extensions", path.join(root, "packages/server/package.json")]];
const copied = new Map();
while (pending.length) {
    const [name, parent] = pending.pop();
    let dir = path.dirname(createRequire(parent).resolve(name));
    let meta;
    while (dir !== path.dirname(dir)) {
        const manifest = path.join(dir, "package.json");
        if (existsSync(manifest)) {
            const candidate = JSON.parse(readFileSync(manifest, "utf8"));
            if (candidate.name === name) { meta = candidate; break; }
        }
        dir = path.dirname(dir);
    }
    if (!meta) throw new Error("Could not locate package " + name);
    if (copied.has(name)) {
        if (copied.get(name) !== meta.version) throw new Error("Conflicting native dependency versions for " + name);
        continue;
    }
    copied.set(name, meta.version);
    cpSync(dir, path.join(out, "node_modules", name), {
        recursive: true,
        filter(source) {
            const relative = path.relative(dir, source).split(path.sep).join("/");
            if (relative === "node_modules" || relative.startsWith("node_modules/")) return false;
            return !relative.startsWith("prebuilds/") || /^prebuilds\/linux-x64(?:\/|$)/.test(relative);
        },
    });
    for (const dependency of Object.keys(meta.dependencies ?? {})) {
        pending.push([dependency, path.join(dir, "package.json")]);
    }
}
