import { createHash } from "node:crypto";
import gitlab from "../../shared/bundled-forges/gitlab.json";
import github from "../../shared/bundled-forges/github.json";
import { parsePluginManifest } from "../../shared/plugin-parser";

/** Build-owned identity and digest. Config copies use the identical parser/interpreter. */
export function bundledForge(data: unknown, id: string, digest: string) {
  const source = JSON.stringify(data);
  if (createHash("sha256").update(source).digest("hex") !== digest)
    throw new Error("Bundled forge manifest integrity mismatch");
  const loaded = parsePluginManifest(source, "bundled");
  if (loaded.kind !== "forge" || loaded.plugin.id !== id)
    throw new Error("Invalid bundled forge manifest identity");
  return loaded.plugin;
}
export const githubManifest = bundledForge(
  github,
  "github",
  "608c2d1e3a2325e32b317bddbbc9225ce93087fc44a28cee6da3ac77561c2a31",
);

/** The prior bundled query differed only by the addition of the mergeable field. */
export const gitlabBindingBeforeMergeability =
  "4a9367675596445af47426677f5b939c751b00662eaf8e308c7af8815bb12fdc";

export const gitlabManifest = bundledForge(
  gitlab,
  "gitlab",
  "1eaf0142dcc2dc4c36d77b21a1d99a1dc4e8feaa25608550b72c26d3e8e8bd0b",
);
export const bundledForgeManifests = [githubManifest, gitlabManifest];
export const bundledForgeEntries = [
  {
    manifest: githubManifest,
    digest: "608c2d1e3a2325e32b317bddbbc9225ce93087fc44a28cee6da3ac77561c2a31",
  },
  {
    manifest: gitlabManifest,
    digest: "1eaf0142dcc2dc4c36d77b21a1d99a1dc4e8feaa25608550b72c26d3e8e8bd0b",
  },
];
