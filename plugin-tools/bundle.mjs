// Bundles process.mjs with the unchanged code of buzz-app's bundled plugins into
// one file, using buzz-app's own Rolldown. For build.mjs and check.mjs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** The plugins that come with a buzz-app checkout: [{dir, manifest, entry}]. */
export function bundledPlugins(app) {
  const root = path.join(app, "src/bundled");
  return fs.readdirSync(root).sort().flatMap((name) => {
    const dir = path.join(root, name);
    if (!fs.existsSync(path.join(dir, "manifest.json"))) return [];
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    const entry = ["index.ts", "index.tsx", "index.js"].map((file) => path.join(dir, file)).find((file) => fs.existsSync(file));
    if (!entry) throw new Error(`${manifest.id} has no index file`);
    return [{ manifest, entry }];
  });
}

const ASSET = /\.(css|png|svg|jpe?g|gif|webp|avif|mp3|wav|ogg|woff2?)(\?.*)?$|\?(.*&)?(worker|url)\b/;

/** -> {code, moduleIds}. `input`: a file of this folder. */
export async function bundle(app, plugins, input = "process.mjs") {
  const pnpm = path.join(app, "node_modules/.pnpm");
  const rolldownDir = fs.existsSync(pnpm) && fs.readdirSync(pnpm).filter((name) => /^rolldown@\d/.test(name)).sort().at(-1);
  if (!rolldownDir) throw new Error("buzz-app has no rolldown; run pnpm install there");
  const { build } = await import(pathToFileURL(path.join(pnpm, rolldownDir, "node_modules/rolldown/dist/index.mjs")).href);
  const sources = {
    name: "buzz-sources",
    async resolveId(id, importer, { kind }) {
      if (id === "buzz-plugins" || id.startsWith("\0")) return id;
      if (id.startsWith("buzz/")) return path.join(app, "src", id.slice("buzz/".length));
      const ours = importer === "buzz-plugins" || (importer && path.dirname(importer) === here);
      // What plugins load later is for screens: diff viewers, languages, editors.
      if (kind === "dynamic-import" && !ours) return `\0later/${id}`;
      if (id.endsWith("?raw")) {
        const file = id.slice(0, -4);
        return `${file.startsWith(".") ? path.resolve(path.dirname(importer), file) : (await this.resolve(file, importer)).id}?raw`;
      }
      if (ASSET.test(id)) return "\0asset";
      // This folder has no packages of its own: they are buzz-app's.
      if (ours && !/^[./]|^node:/.test(id)) return this.resolve(id, path.join(app, "src/index.ts"), { skipSelf: true });
    },
    load(id) {
      const js = (code) => ({ code, moduleType: "js" });
      if (id === "buzz-plugins")
        return js(`export default [${plugins.map(({ manifest, entry }) => `{ manifest: ${JSON.stringify(manifest)}, load: () => import(${JSON.stringify(entry)}) }`)}];`);
      if (id === "\0asset") return js('export default "";');
      if (id.startsWith("\0later/")) return js(`throw new Error(${JSON.stringify(`${id.slice("\0later/".length)} is only in the Buzz app.`)});`);
      if (id.endsWith("?raw")) return js(`export default ${JSON.stringify(fs.readFileSync(id.slice(0, -4), "utf8"))};`);
    },
  };
  const { output } = await build({
    input: path.join(here, input),
    platform: "node",
    treeshake: true,
    write: false,
    plugins: [sources],
    transform: { define: { "process.env.NODE_ENV": '"production"', "import.meta.glob": "noPictures", "import.meta.env": '{"PROD":true,"DEV":false,"MODE":"production"}' } },
    // "use client" and the like mean nothing here.
    onLog: (level, log, next) => { if (log.code !== "MODULE_LEVEL_DIRECTIVE") next(level, log); },
    // Packages' JSDoc examples look like imports to agent-files.mjs.
    // No comments naming the files by their path on this computer: the bundle must
    // come out byte for byte the same anywhere, or nobody else can check it.
    experimental: { attachDebugInfo: "none" },
    output: { format: "esm", codeSplitting: false, minify: false, comments: { jsdoc: false } },
  });
  // One letter outside Latin-1 doubles what the whole text takes in memory.
  const code = output[0].code.replace(/[^\0-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return { code, moduleIds: output[0].moduleIds };
}

/** What the plugins of a bundle give agents, as the bundle itself says it. */
export function listed(file) {
  const out = execFileSync(process.execPath, ["--permission", `--allow-fs-read=${file}`, file], {
    input: `${JSON.stringify({ id: 1, op: "list" })}\n`,
    maxBuffer: 64 << 20,
    stdio: ["pipe", "pipe", "pipe"],
  }).toString();
  const { result, error } = JSON.parse(out || '{"error":"it said nothing"}');
  if (!result) throw new Error(`the bundle doesn't start: ${error}`);
  return result;
}
