import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { recordBuildInput, recordBundleInputs } from "./build-inputs.mjs";

export async function bundleBuild(options) {
  if (process.argv.includes("--electron-coverage") && options.outfile.endsWith(".js"))
    options = { ...options, sourcemap: "external", sourcesContent: false };
  // Stop once after static imports, before either renderer entry runs.
  if (process.argv.includes("--electron-coverage") && options.format === "esm") {
    const entry = options.entryPoints[0];
    options.plugins = [
      {
        name: "coverage-entry",
        setup(builder) {
          builder.onLoad({ filter: /\.tsx$/ }, async ({ path }) => {
            if (path !== entry) return;
            const code = await readFile(path, "utf8");
            const last = code.lastIndexOf("\nimport ");
            const end = code.indexOf(";", last);
            if (last < 0 || end < 0) throw new Error("Missing renderer coverage boundary");
            return {
              loader: "tsx",
              contents: code.slice(0, end + 1) + "debugger;" + code.slice(end + 1),
            };
          });
        },
      },
    ];
  }
  if (!process.env.FOOM_BUILD_INPUTS) return build(options);
  for (const entry of options.entryPoints) recordBuildInput(entry);
  const started = Date.now();
  const result = await build({ ...options, metafile: true });
  recordBundleInputs(result.metafile, started, options.tsconfig);
  return result;
}
