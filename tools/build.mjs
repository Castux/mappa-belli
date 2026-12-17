// Bundles the web app (src/app) into ./site. Usage: node tools/build.mjs [--watch] [--serve]
import * as esbuild from "esbuild";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "site");
const args = new Set(process.argv.slice(2));
const dev = args.has("--watch") || args.has("--serve");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const copyHtml = () => copyFileSync(join(root, "src/app/index.html"), join(out, "index.html"));
copyHtml();

// Alias hook for scratch/test builds: ALIAS_API=/path/to/stub.ts replaces ../api.
const plugins = process.env.ALIAS_API ? [{
  name: "alias-api",
  setup: b => b.onResolve({ filter: /^\.\.\/api$/ }, () => ({ path: process.env.ALIAS_API })),
}] : [];
const common = { bundle: true, minify: !dev, sourcemap: dev, target: "es2022", outdir: out, logLevel: "info", plugins };
const ctxs = [
  // classic (IIFE) worker: loaded with `new Worker("worker.js")`, works in every browser
  { ...common, entryPoints: [join(root, "src/app/worker.ts")], format: "iife" },
  { ...common, entryPoints: [join(root, "src/app/main.ts")], format: "esm" },
];

if (dev) {
  const cs = await Promise.all(ctxs.map(c => esbuild.context(c)));
  await Promise.all(cs.map(c => c.watch()));
  if (args.has("--serve")) {
    const { host, port } = await cs[1].serve({ servedir: out, port: 8000 });
    console.log(`Serving http://${host === "0.0.0.0" ? "localhost" : host}:${port}/`);
  }
  console.log("Watching for changes (index.html is copied once; restart to refresh it).");
} else {
  await Promise.all(ctxs.map(c => esbuild.build(c)));
}
