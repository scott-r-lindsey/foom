import { buildSlot } from "./build-slot.mjs";
import { recordBuildInput } from "./build-inputs.mjs";
import { bundleBuild } from "./bundle-build.mjs";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkoutRevision, writeHostManifest } from "./remote-host-artifacts.mjs";
import { assembleDarwinHost, writeDarwinInputs } from "./remote-host-darwin.mjs";
import { fileURLToPath } from "node:url";

const fixtureResources = process.argv.includes("--fixture-resources");
const root = fileURLToPath(new URL("../", import.meta.url));
if (process.versions.node.split(".")[0] !== "24" || !["linux", "darwin"].includes(process.platform))
  throw new Error("Build foom-host on Linux or macOS with Node 24");
const output = process.env.FOOM_REMOTE_HOST_OUTPUT
  ? join(process.env.FOOM_REMOTE_HOST_OUTPUT, `${process.platform}-${process.arch}`)
  : join(root, "build/remote-host");
const temporary = join(root, "build/remote-sea");
await mkdir(output, { recursive: true, mode: 0o700 });
await mkdir(temporary, { recursive: true });
const slot = await buildSlot(temporary);
const bundle = join(temporary, "host.cjs");
await bundleBuild({
  entryPoints: [join(root, "src/terminal-host/remote/main.ts")],
  bundle: true,
  define: { LOCAL_FIXTURE: JSON.stringify(fixtureResources) },
  platform: "node",
  target: "node24",
  format: "cjs",
  outfile: bundle,
  // node-pty dynamically resolves its N-API addon. SEA embeds the exact pinned
  // prebuild; the shim extracts and verifies it before loading, without Electron.
  plugins: [
    ...(fixtureResources
      ? [
          {
            name: "fixture-launch-resources",
            setup(api) {
              api.onLoad({ filter: /terminal-host[\\/]remote[\\/]resources\.ts$/ }, () => ({
                contents:
                  "export async function launchResources() { return { cores: 64, load: [0,0,0], memoryTotal: 256 * 1024 ** 3, memoryAvailable: 128 * 1024 ** 3 }; }",
                loader: "ts",
              }));
            },
          },
        ]
      : []),
    {
      name: "sea-pty",
      setup(api) {
        api.onLoad({ filter: /node-pty[\\/]lib[\\/]utils\.js$/ }, () => ({
          contents: `export { loadNativeModule } from ${JSON.stringify(join(root, "src/terminal-host/remote/native.ts"))}; export const assign = Object.assign;`,
          loader: "js",
        }));
      },
    },
  ],
});
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const metadata = {
  version,
  platform: process.platform,
  arch: process.arch,
  source: checkoutRevision(root),
};
if (process.platform === "darwin") {
  const inputRoot =
    process.env.FOOM_REMOTE_HOST_INPUTS_OUTPUT ?? join(root, "build/remote-host-inputs");
  const inputs = join(inputRoot, `darwin-${process.arch}`);
  await writeDarwinInputs(inputs, bundle, slot, metadata);
  await assembleDarwinHost(inputs, temporary, `darwin-${process.arch}`, version, metadata.source, {
    identity: "-",
  });
  await copyFile(join(temporary, "foom-host"), join(output, "foom-host"));
  await chmod(join(output, "foom-host"), 0o700);
} else {
  const blob = join(temporary, "host.blob");
  const config = join(temporary, "sea.json");
  const native = join(root, `node_modules/node-pty/prebuilds/${process.platform}-${process.arch}`);
  const pty = join(native, "pty.node");
  recordBuildInput(pty); // Node reads this asset directly while assembling the SEA.
  await writeFile(
    config,
    JSON.stringify({
      main: bundle,
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      execArgvExtension: "none",
      assets: {
        "pty.node": pty,
        "foom-slot": slot,
      },
    }),
  );
  execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });
  const executable = join(output, "foom-host");
  await copyFile(process.execPath, executable);
  await chmod(executable, 0o700);
  execFileSync(
    process.execPath,
    [
      join(root, "node_modules/postject/dist/cli.js"),
      executable,
      "NODE_SEA_BLOB",
      blob,
      "--sentinel-fuse",
      "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    ],
    { stdio: "inherit" },
  );
}
await writeHostManifest(output, metadata);
