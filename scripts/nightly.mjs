import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const platforms = ["darwin-arm64", "linux-x64", "win32-x64"];
const installerPatterns = [/\.dmg$/, /\.deb$/, /\.rpm$/, /\.exe$/, /-full\.nupkg$/, /^RELEASES$/];
const packagePrefix = (info) => `Foom-nightly-${info.day}-${info.short}-`;
const digest = (data) => `sha256:${createHash("sha256").update(data).digest("hex")}`;
const checksumLine = (name, digest) => `${digest.slice(7)}  ${name}\n`;

export function nightlyRequested(event, ref, input) {
  return (
    ref === "refs/heads/main" &&
    (event === "schedule" || (event === "workflow_dispatch" && input === true))
  );
}

export function identity(sha, date, version) {
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    !/^\d{4}-\d{2}-\d{2}T/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    !/^\d+\.\d+\.\d+$/.test(version)
  )
    throw new Error("Invalid nightly identity");
  const day = new Date(date).toISOString().slice(0, 10).replaceAll("-", "");
  return {
    sha,
    date,
    day,
    short: sha.slice(0, 7),
    version: `${version}-nightly.${day}+${sha.slice(0, 7)}`,
  };
}

/** Native plist identity only: Packager's appVersion would also overwrite ASAR semver. */
export function macBundleVersion(manifest) {
  if (!manifest.version.includes("-nightly.")) return manifest.version;
  const match = /^(\d+\.\d+\.\d+)-nightly\.(\d{8})\+([a-f0-9]{7})$/.exec(manifest.version);
  if (!match || typeof manifest.foomNightlyDate !== "string")
    throw new Error("Invalid nightly bundle identity");
  const date = new Date(manifest.foomNightlyDate);
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10).replaceAll("-", "") !== match[2]
  )
    throw new Error("Invalid nightly bundle date");
  const seconds = date.getUTCHours() * 3600 + date.getUTCMinutes() * 60 + date.getUTCSeconds();
  return `${match[2]}.${seconds}.0`;
}

export function buildIdentity() {
  const git = (args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  return identity(
    git(["rev-parse", "HEAD"]),
    git(["show", "-s", "--format=%cI", "HEAD"]),
    JSON.parse(readFileSync("package.json", "utf8")).version,
  );
}

export function assets(directory, info) {
  const files = globSync(`${directory}/**/*.zip`);
  const prefix = packagePrefix(info);
  if (files.length !== 3) throw new Error("Expected exactly three nightly ZIPs");
  const zips = platforms.map((platform) => {
    const matches = files.filter((file) => file.endsWith(`-${platform}-${info.version}.zip`));
    if (matches.length !== 1) throw new Error(`Missing or duplicate ${platform} nightly ZIP`);
    const data = readFileSync(matches[0]);
    if (data.length < 4 || data.readUInt32LE(0) !== 0x04034b50) throw new Error("Invalid ZIP");
    return { name: `${prefix}${platform}.zip`, data };
  });
  const installers = globSync(`${directory}/**/*`).filter(
    (file) => /\.(dmg|deb|rpm|exe|nupkg)$/.test(file) || basename(file) === "RELEASES",
  );
  for (const pattern of installerPatterns)
    if (installers.filter((file) => pattern.test(basename(file))).length !== 1)
      throw new Error("Missing or duplicate nightly installer");
  if (installers.length !== 6) throw new Error("Unexpected nightly installers");
  const nameFor = (file) => `${prefix}${basename(file).replaceAll(" ", "-")}`;
  const nupkg = installers.find((file) => file.endsWith("-full.nupkg"));
  return [
    ...zips,
    ...installers.map((file) => ({
      name: nameFor(file),
      data:
        basename(file) === "RELEASES"
          ? Buffer.from(readFileSync(file, "utf8").replaceAll(basename(nupkg), nameFor(nupkg)))
          : readFileSync(file),
    })),
  ];
}

export function checksums(packages) {
  return packages.map(({ name, data }) => checksumLine(name, digest(data))).join("");
}

// GitHub retains the original tested bytes after a same-commit rebuild.
export function releasePackages(directory, info) {
  const names = readdirSync(directory).filter((name) => name !== "SHA256SUMS");
  const namePrefix = `Foom-nightly-${info.day}-${info.short}-`;
  if (names.length !== 9 || names.some((name) => !name.startsWith(namePrefix)))
    throw new Error("Unexpected nightly release assets");
  const packages = names.map((name) => ({ name, data: readFileSync(join(directory, name)) }));
  const expected = checksums(packages).trimEnd().split("\n").sort();
  const recorded = readFileSync(join(directory, "SHA256SUMS"), "utf8").trimEnd().split("\n").sort();
  if (expected.join("\n") !== recorded.join("\n"))
    throw new Error("Nightly release asset checksum mismatch");
  return packages;
}

const siteComplete = "\n<!-- nightly site publication complete -->";

function releaseMatches(release, sha) {
  return !release.draft && release.prerelease && release.body?.startsWith(`Commit: ${sha}\n`);
}

async function publishedRelease(github, repo) {
  try {
    return (await github.rest.repos.getReleaseByTag({ ...repo, tag: "nightly" })).data;
  } catch (error) {
    if (error.status !== 404) throw error;
    return null;
  }
}

function listReleaseAssets(github, repo, releaseId) {
  return github.paginate(github.rest.repos.listReleaseAssets, {
    ...repo,
    release_id: releaseId,
    per_page: 100,
  });
}

async function verifiedReleaseAssets(github, repo, listed, info) {
  const prefix = packagePrefix(info);
  const packages = listed.filter(({ name }) => name !== "SHA256SUMS");
  const names = packages.map(({ name }) => name.slice(prefix.length));
  if (
    listed.length !== platforms.length + installerPatterns.length + 1 ||
    packages.some(({ name }) => !name.startsWith(prefix) || !/^[A-Za-z0-9._+-]+$/.test(name)) ||
    platforms.some((platform) => names.filter((name) => name === `${platform}.zip`).length !== 1) ||
    installerPatterns.some((pattern) => names.filter((name) => pattern.test(name)).length !== 1) ||
    listed.some(
      (asset) => asset.state !== "uploaded" || !/^sha256:[a-f0-9]{64}$/.test(asset.digest),
    )
  )
    return false;
  const manifest = listed.find(({ name }) => name === "SHA256SUMS");
  if (
    !manifest ||
    !Number.isSafeInteger(manifest.size) ||
    manifest.size < 1 ||
    manifest.size > 4096
  )
    return false;
  const { data } = await github.rest.repos.getReleaseAsset({
    ...repo,
    asset_id: manifest.id,
    headers: { accept: "application/octet-stream" },
  });
  if (typeof data !== "string" && !Buffer.isBuffer(data) && !(data instanceof ArrayBuffer))
    return false;
  const bytes = Buffer.from(data);
  if (bytes.length !== manifest.size || digest(bytes) !== manifest.digest) return false;
  const expected = packages
    .map(({ name, digest }) => checksumLine(name, digest))
    .sort()
    .join("");
  return (
    bytes
      .toString("utf8")
      .split(/(?<=\n)/)
      .sort()
      .join("") === expected
  );
}

const datedTag = (info) => `nightly-${info.day}-${info.short}`;
const retention = 14;

async function history(github, repo) {
  const releases = await github.paginate(github.rest.repos.listReleases, {
    ...repo,
    per_page: 100,
  });
  const published = releases.filter(
    ({ tag_name, draft, prerelease }) =>
      draft === false && prerelease === true && /^nightly-\d{8}-[a-f0-9]{7}$/.test(tag_name),
  );
  for (const release of published)
    if (!Number.isFinite(Date.parse(release.published_at)))
      throw new Error("Missing nightly publication time");
  published.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at) || b.id - a.id);
  return { releases, published };
}

async function tagTarget(github, repo, tag) {
  try {
    return (await github.rest.git.getRef({ ...repo, ref: `tags/${tag}` })).data.object.sha;
  } catch (error) {
    if (error.status !== 404) throw error;
    return null;
  }
}

async function verifiedPublication(github, repo, info, rolling, dated) {
  if (
    !rolling ||
    !dated ||
    !releaseMatches(rolling, info.sha) ||
    !releaseMatches(dated, info.sha) ||
    (await tagTarget(github, repo, "nightly")) !== info.sha ||
    (await tagTarget(github, repo, datedTag(info))) !== info.sha
  )
    return false;
  const original = await listReleaseAssets(github, repo, rolling.id);
  if (!(await verifiedReleaseAssets(github, repo, original, info))) return false;
  const archived = await listReleaseAssets(github, repo, dated.id);
  return (
    original.length === archived.length &&
    original.every(({ name, digest }) =>
      archived.some(
        (asset) => asset.name === name && asset.state === "uploaded" && asset.digest === digest,
      ),
    )
  );
}

// Keep the rolling release as the recovery source. Signing the same commit
// again can produce different bytes, including a different checksum file.
export async function archiveNightly({ github, context, reuse, info = buildIdentity() }) {
  const repo = context.repo;
  const rolling = await publishedRelease(github, repo);
  if (info.sha !== context.sha || !rolling || !releaseMatches(rolling, info.sha))
    throw new Error("Rolling nightly does not match the tested commit");
  const tag = datedTag(info);
  // GitHub ignores target_commitish for an existing tag.
  const target = await tagTarget(github, repo, tag);
  if (target !== null && target !== info.sha) throw new Error("Conflicting dated nightly tag");
  if ((await tagTarget(github, repo, "nightly")) !== info.sha)
    throw new Error("Rolling nightly tag does not match the tested commit");
  const { releases } = await history(github, repo);
  const matches = releases.filter((release) => release.tag_name === tag);
  let [release] = matches;
  if (
    matches.length > 1 ||
    (release &&
      (!release.prerelease ||
        release.target_commitish !== info.sha ||
        !release.body?.startsWith(`Commit: ${info.sha}\n`)))
  )
    throw new Error("Conflicting dated nightly");

  const packages = reuse
    ? releasePackages("nightly-release-assets", info)
    : assets("nightly-packages", info);
  const manifest = reuse
    ? readFileSync("nightly-release-assets/SHA256SUMS")
    : Buffer.from(checksums(packages));
  const desired = [...packages, { name: "SHA256SUMS", data: manifest }];
  const expected = new Map(desired.map(({ name, data }) => [name, digest(data)]));
  const exact = (listed) =>
    listed.length === desired.length &&
    listed.every(
      (asset) =>
        asset.state === "uploaded" &&
        expected.has(asset.name) &&
        expected.get(asset.name) === asset.digest,
    );
  if (!exact(await listReleaseAssets(github, repo, rolling.id)))
    throw new Error("Rolling nightly assets differ from archive inputs");

  const repos = github.rest.repos;
  if (!release) {
    release = (
      await repos.createRelease({
        ...repo,
        tag_name: tag,
        target_commitish: info.sha,
        name: rolling.name,
        body: rolling.body,
        draft: true,
        prerelease: true,
        make_latest: "false",
      })
    ).data;
  }
  if (release.draft) {
    const existing = await listReleaseAssets(github, repo, release.id);
    for (const asset of desired) {
      const uploaded = existing.find(({ name }) => name === asset.name);
      if (uploaded?.state === "uploaded" && uploaded.digest === expected.get(asset.name)) continue;
      if (uploaded) {
        // GitHub can leave a zero-byte starter after a failed upload.
        if (uploaded.state !== "starter" || uploaded.size !== 0)
          throw new Error("Conflicting dated nightly draft asset");
        await repos.deleteReleaseAsset({ ...repo, asset_id: uploaded.id });
      }
      await repos.uploadReleaseAsset({
        ...repo,
        release_id: release.id,
        ...asset,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (!exact(await listReleaseAssets(github, repo, release.id)))
      throw new Error("Incomplete dated nightly draft");
    await repos.updateRelease({
      ...repo,
      release_id: release.id,
      target_commitish: info.sha,
      draft: false,
      prerelease: true,
      make_latest: "false",
    });
  }
  const current = (await repos.getReleaseByTag({ ...repo, tag })).data;
  if (
    current.id !== release.id ||
    !(await verifiedPublication(github, repo, info, rolling, current))
  )
    throw new Error("Dated nightly publication failed verification");
}

// Journal one deletion at a time on the durable rolling release. Commit log
// lines are escaped and prefixed, so only a standalone final marker counts.
const pendingPrune = /\n<!-- nightly prune (nightly-\d{8}-[a-f0-9]{7}) ([a-f0-9]{40}) -->$/;

async function setNotes(github, repo, rolling, body) {
  await github.rest.repos.updateRelease({
    ...repo,
    release_id: rolling.id,
    body,
    make_latest: "false",
  });
  return { ...rolling, body };
}

async function finishPrune(github, repo, rolling, deletedId) {
  const pending = pendingPrune.exec(rolling.body);
  if (!pending) return rolling;
  const [, tag, sha] = pending;
  if (!tag.endsWith(`-${sha.slice(0, 7)}`)) throw new Error("Invalid pending nightly target");
  // If deletion never ran, normal retention selection will reconsider the
  // release. Never unlink a tag now claimed by another release or draft.
  const { releases } = await history(github, repo);
  if (deletedId !== undefined && releases.some((release) => release.id === deletedId))
    throw new Error("Nightly release deletion not yet visible");
  if (!releases.some((release) => release.tag_name === tag)) {
    const target = await tagTarget(github, repo, tag);
    if (target !== null) {
      if (target !== sha) throw new Error("Pending nightly tag moved");
      await github.rest.git.deleteRef({ ...repo, ref: `tags/${tag}` });
    }
  }
  return setNotes(github, repo, rolling, rolling.body.slice(0, pending.index));
}

// Run only after both GitHub releases and any configured site upload succeeded.
export async function pruneNightlies({ github, context, info = buildIdentity() }) {
  const repo = context.repo;
  const { published } = await history(github, repo);
  const current = published
    .slice(0, retention)
    .find((release) => release.tag_name === datedTag(info));
  const rolling = await publishedRelease(github, repo);
  if (info.sha !== context.sha || !current || !releaseMatches(current, info.sha))
    throw new Error("Current dated nightly missing from retained releases");
  if (!(await verifiedPublication(github, repo, info, rolling, current)))
    throw new Error("Cannot prune without a verified nightly");
  const clean = await finishPrune(github, repo, rolling);
  for (const release of published.slice(retention)) {
    const tag = release.tag_name;
    const sha = await tagTarget(github, repo, tag);
    if (!/^[a-f0-9]{40}$/.test(sha) || !tag.endsWith(`-${sha.slice(0, 7)}`))
      throw new Error("Unexpected nightly tag target");
    const pending = await setNotes(
      github,
      repo,
      clean,
      `${clean.body}\n<!-- nightly prune ${tag} ${sha} -->`,
    );
    await github.rest.repos.deleteRelease({ ...repo, release_id: release.id });
    await finishPrune(github, repo, pending, release.id);
  }
}

export async function nightlyPublished({ github, context, siteEnabled, info }) {
  const release = await publishedRelease(github, context.repo);
  if (!release || !releaseMatches(release, context.sha)) return false;
  if (pendingPrune.test(release.body) || (siteEnabled && !release.body.endsWith(siteComplete)))
    return false;
  const current = info ?? buildIdentity();
  if (current.sha !== context.sha) throw new Error("Checkout does not match scheduled commit");
  const { published } = await history(github, context.repo);
  if (published.length > retention) return false;
  const dated = published.find((entry) => entry.tag_name === datedTag(current));
  return verifiedPublication(github, context.repo, current, release, dated);
}

export async function markSitePublished({ github, context }) {
  const release = await publishedRelease(github, context.repo);
  if (!release || !releaseMatches(release, context.sha))
    throw new Error("Rolling nightly no longer matches the published site commit");
  if (!release.body.endsWith(siteComplete))
    await github.rest.repos.updateRelease({
      ...context.repo,
      release_id: release.id,
      body: `${release.body.trimEnd()}${siteComplete}`,
    });
}

// Called only by the gated, serialized contents:write job. GitHub data is text,
// never shell source; even commit ranges are validated full hashes.
export async function publish({ github, context, siteEnabled, directory = "nightly-packages" }) {
  if (
    !nightlyRequested(
      context.eventName,
      context.ref,
      context.payload.inputs?.publish_nightly === true ||
        context.payload.inputs?.publish_nightly === "true",
    )
  )
    throw new Error("Nightly publication is restricted to main schedule/opt-in dispatch");
  const info = buildIdentity();
  if (info.sha !== context.sha) throw new Error("Checkout does not match tested commit");
  const packages = assets(directory, info);
  const repo = context.repo;
  let previous;
  try {
    previous = (await github.rest.repos.getReleaseByTag({ ...repo, tag: "nightly" })).data;
  } catch (error) {
    if (error.status !== 404) throw error;
    // The tag endpoint only promises published releases. Recover a draft left
    // by an interrupted first publish through the authenticated release list.
    const drafts = (
      await github.paginate(github.rest.repos.listReleases, { ...repo, per_page: 100 })
    ).filter((release) => release.tag_name === "nightly" && release.draft);
    if (drafts.length > 1)
      throw new Error("Multiple nightly drafts require manual reconciliation", { cause: error });
    previous = drafts[0];
  }
  let previousSha;
  if (previous) {
    try {
      previousSha = (await github.rest.repos.getCommit({ ...repo, ref: "nightly" })).data.sha;
    } catch (error) {
      if (error.status !== 404 || !previous.draft) throw error;
    }
    if (previousSha && !/^[a-f0-9]{40}$/.test(previousSha))
      throw new Error("Invalid previous nightly commit");
    if (previousSha && previousSha !== info.sha) {
      const comparison = await github.rest.repos.compareCommits({
        ...repo,
        base: previousSha,
        head: info.sha,
      });
      if (comparison.data.status !== "ahead") return "skip";
    }
  }
  if (previous && !previous.draft && previous.prerelease && pendingPrune.test(previous.body)) {
    if (
      !releaseMatches(previous, previousSha) ||
      (await tagTarget(github, repo, "nightly")) !== previousSha
    )
      throw new Error("Rolling nightly changed during pending prune");
    previous = await finishPrune(github, repo, previous);
  }
  if (previousSha === info.sha && (await nightlyPublished({ github, context, siteEnabled, info })))
    return "skip";
  const range = previousSha ? `${previousSha}..${info.sha}` : info.sha;
  const commits = execFileSync("git", ["log", "--first-parent", "--format=%h %s", range, "--"], {
    encoding: "utf8",
  });
  const opening = readFileSync("docs/nightly-opening.md", "utf8");
  const generatedBody = `Commit: ${info.sha}\nCommit date: ${info.date}\nVersion: ${info.version}\n[CI run](${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId})\n\n${opening}\n\n## Main commits since the previous nightly\n\n${commits
    .split("\n")
    .filter(Boolean)
    .map((line) => `- ${line.replaceAll("<", "&lt;").replaceAll(">", "&gt;")}`)
    .join("\n")}\n`;
  // A retry after tag/notes update retains the original changelog.
  const body =
    previousSha === info.sha && previous?.body?.startsWith(`Commit: ${info.sha}\n`)
      ? previous.body
      : generatedBody;
  return replaceAssets({ github, repo, previous, previousSha, info, packages, body });
}

export async function replaceAssets({ github, repo, previous, previousSha, info, packages, body }) {
  const desired = [...packages, { name: "SHA256SUMS", data: Buffer.from(checksums(packages)) }];
  const list = (id) => listReleaseAssets(github, repo, id);
  const oldAssets = previous ? await list(previous.id) : [];
  const oldZips = packages.map((asset) => oldAssets.find((old) => old.name === asset.name));
  const completeZips = oldZips.every((asset) => /^sha256:[a-f0-9]{64}$/.test(asset?.digest));
  const oldSums = completeZips
    ? Buffer.from(oldZips.map((asset) => checksumLine(asset.name, asset.digest)).join(""))
    : null;
  if (
    previousSha === info.sha &&
    !previous.draft &&
    previous.prerelease &&
    previous.body?.startsWith(`Commit: ${info.sha}\n`) &&
    oldAssets.length === desired.length &&
    oldSums &&
    oldAssets.some((asset) => asset.name === "SHA256SUMS" && asset.digest === digest(oldSums))
  )
    return true; // The site must reuse the original prerelease bytes on a same-commit retry.
  const release =
    previous ??
    (
      await github.rest.repos.createRelease({
        ...repo,
        tag_name: "nightly",
        target_commitish: info.sha,
        name: "Foom nightly",
        body,
        draft: true,
        prerelease: true,
        make_latest: "false",
      })
    ).data;
  const remove = (id) => github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: id });
  const rename = (id, name) =>
    github.rest.repos.updateReleaseAsset({ ...repo, asset_id: id, name });
  const created = [];
  const upload = async (asset) => {
    const old = oldAssets.find((item) => item.name === asset.name);
    if (old?.digest === digest(asset.data)) return old;
    if (old) await remove(old.id);
    const uploaded = (
      await github.rest.repos.uploadReleaseAsset({
        ...repo,
        release_id: release.id,
        name: asset.name,
        data: asset.data,
        headers: { "content-type": "application/octet-stream" },
      })
    ).data;
    created.push(uploaded.id);
    return uploaded;
  };
  // Stage every byte before touching the current checksums, tag or notes.
  const uploaded = [];
  const stagedName = `SHA256SUMS-${info.sha}`;
  let staged;
  const oldChecksum = oldAssets.find((asset) => asset.name === "SHA256SUMS");
  let backedUp = false;
  let swapped = false;
  let tagChanged = false;
  let notesAttempted = false;
  try {
    for (const asset of packages) uploaded.push(await upload(asset));
    staged = await upload({ name: stagedName, data: Buffer.from(checksums(packages)) });
    if (oldChecksum) {
      await rename(oldChecksum.id, `SHA256SUMS-previous-${oldChecksum.id}`);
      backedUp = true;
    }
    await rename(staged.id, "SHA256SUMS");
    swapped = true;
    if (previousSha)
      await github.rest.git.updateRef({ ...repo, ref: "tags/nightly", sha: info.sha, force: true });
    else await github.rest.git.createRef({ ...repo, ref: "refs/tags/nightly", sha: info.sha });
    tagChanged = true;
    notesAttempted = true;
    await github.rest.repos.updateRelease({
      ...repo,
      release_id: release.id,
      name: `Foom nightly ${info.day} (${info.short})`,
      body,
      draft: false,
      prerelease: true,
      make_latest: "false",
    });
  } catch (error) {
    // REST updates are not atomic. Restore the previous public metadata and
    // checksum asset on a failed commit; report any rollback error as well.
    const recovery = [];
    const restore = async (action) => {
      try {
        await action();
      } catch (failure) {
        recovery.push(failure);
      }
    };
    if (notesAttempted && previous)
      await restore(() =>
        github.rest.repos.updateRelease({
          ...repo,
          release_id: release.id,
          name: previous.name,
          body: previous.body,
          draft: previous.draft,
          prerelease: previous.prerelease,
          make_latest: "false",
        }),
      );
    if (tagChanged)
      await restore(() =>
        previousSha
          ? github.rest.git.updateRef({
              ...repo,
              ref: "tags/nightly",
              sha: previousSha,
              force: true,
            })
          : github.rest.git.deleteRef({ ...repo, ref: "tags/nightly" }),
      );
    if (swapped) await restore(() => rename(staged.id, stagedName));
    if (backedUp) await restore(() => rename(oldChecksum.id, "SHA256SUMS"));
    if (recovery.length === 0) for (const id of created) await restore(() => remove(id));
    if (recovery.length)
      throw new AggregateError(
        [error, ...recovery],
        "Nightly publication and rollback failed; rerun to repair",
        { cause: error },
      );
    throw error;
  }
  // Cleanup is resumable: an identical SHA is skipped only when metadata and
  // the exact asset set are complete, including GitHub's SHA-256 digests.
  const keep = new Set([...uploaded.map((asset) => asset.id), staged.id]);
  for (const old of await list(release.id)) if (!keep.has(old.id)) await remove(old.id);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== "stamp") throw new Error("Expected stamp command");
  const info = buildIdentity();
  // CI's disposable checkout only; no version commit or lockfile mutation.
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  manifest.version = info.version;
  manifest.foomNightlyDate = info.date;
  writeFileSync("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
}
