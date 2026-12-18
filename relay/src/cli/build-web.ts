import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "../app.ts";

// Bundles the dashboard into dist/web: main.js plus the static index.html and styles.css.
const out = join(ROOT, "dist/web");
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const result = await Bun.build({
  entrypoints: [join(ROOT, "web/main.tsx")],
  outdir: out,
  target: "browser",
  minify: true,
  naming: "main.js",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
await cp(join(ROOT, "web/index.html"), join(out, "index.html"));
await cp(join(ROOT, "web/styles.css"), join(out, "styles.css"));
console.log(`Built dashboard into ${out}`);
