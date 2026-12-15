import * as esbuild from "esbuild";

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const common = {
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

const ext = await esbuild.context({
  ...common,
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  external: ["vscode"],
});
const harness = await esbuild.context({
  ...common,
  entryPoints: ["src/cli/harness.ts"],
  outfile: "dist/harness.js",
});
const gen = await esbuild.context({
  ...common,
  entryPoints: ["src/cli/gen-instructions.ts"],
  outfile: "dist/gen-instructions.js",
});
// sandbox pro <flow>: samostatný proces, proto vlastní bundle
const flowWorker = await esbuild.context({
  ...common,
  entryPoints: ["src/flow/worker.ts"],
  outfile: "dist/flow-worker.js",
});

const all = [ext, harness, gen, flowWorker];
if (watch) {
  await Promise.all(all.map((c) => c.watch()));
} else {
  await Promise.all(all.map((c) => c.rebuild()));
  await Promise.all(all.map((c) => c.dispose()));
}
