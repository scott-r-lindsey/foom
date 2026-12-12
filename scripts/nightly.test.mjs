import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { gitSync } from "../tests/helpers/git.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  archiveNightly,
  pruneNightlies,
  assets,
  buildIdentity,
  checksums,
  identity,
  markSitePublished,
  nightlyPublished,
  nightlyRequested,
  publish,
  replaceAssets,
} from "./nightly.mjs";

const sha = "a".repeat(40);
test("nightly requires main and a schedule or explicit dispatch", () => {
  for (const event of ["pull_request", "push", "workflow_dispatch", "schedule"]) {
    for (const ref of ["refs/heads/main", "refs/heads/topic", "refs/pull/1/merge"]) {
      for (const input of [true, false, "true", undefined]) {
        assert.equal(
          nightlyRequested(event, ref, input),
          ref === "refs/heads/main" &&
            (event === "schedule" || (event === "workflow_dispatch" && input === true)),
        );
      }
    }
  }
});
test("version and asset identity reject malformed input and use UTC commit date", () => {
  assert.equal(
    identity(sha, "2026-10-08T23:00:00-07:00", "0.1.0").version,
    "0.1.0-nightly.20261009+aaaaaaa",
  );
  for (const values of [
    ["--evil", "2026-10-08T00:00:00Z", "0.1.0"],
    [sha, "invalid", "0.1.0"],
    [sha, "2026-99-99T00:00:00Z", "0.1.0"],
    [sha, "2026-10-08T00:00:00Z", "0.1.0\n"],
  ])
    assert.throws(() => identity(...values));
});

function fixture(context) {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "foom-nightly-"));
  context.after(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  gitSync(["init", "-q"]);
  writeFileSync("package.json", '{"version":"0.1.0"}');
  mkdirSync("docs");
  writeFileSync("docs/nightly-opening.md", "Opening instructions");
  gitSync(["add", "."]);
  gitSync([
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "Initial",
  ]);
  const info = buildIdentity();
  mkdirSync("nightly-packages");
  for (const platform of ["darwin-arm64", "linux-x64", "win32-x64"])
    writeFileSync(
      `nightly-packages/Foom-${platform}-${info.version}.zip`,
      Buffer.from([0x50, 0x4b, 3, 4, 1]),
    );
  for (const name of [
    "Foom.dmg",
    "foom.deb",
    "foom.rpm",
    "Foom Setup.exe",
    "foom-full.nupkg",
    "RELEASES",
  ])
    writeFileSync(join("nightly-packages", name), "fixture installer");
  return {
    info,
    context: {
      eventName: "schedule",
      ref: "refs/heads/main",
      payload: {},
      sha: info.sha,
      repo: { owner: "test", repo: "foom" },
      serverUrl: "https://github.com",
      runId: 42,
    },
  };
}
function api(previous, failure) {
  const calls = [];
  const method = (name, value) => async (args) => {
    calls.push([name, args]);
    if (failure === name) throw Object.assign(new Error("API unavailable"), { status: 503 });
    if (name === "getReleaseByTag" && !previous)
      throw Object.assign(new Error("Absent"), { status: 404 });
    return { data: value };
  };
  return {
    calls,
    github: {
      paginate: async () => [],
      rest: {
        repos: {
          getReleaseByTag: method("getReleaseByTag", previous),
          getCommit: method("getCommit", { sha: previous?.sha }),
          compareCommits: method("compareCommits", { status: previous?.status ?? "ahead" }),
          createRelease: method("createRelease", { id: 10 }),
          uploadReleaseAsset: method("uploadReleaseAsset", {}),
          updateRelease: method("updateRelease", {}),
          deleteReleaseAsset: method("deleteReleaseAsset", {}),
          updateReleaseAsset: method("updateReleaseAsset", {}),
        },
        git: { updateRef: method("updateRef", {}), createRef: method("createRef", {}) },
      },
    },
  };
}

test("the schedule retries a matching prerelease until the site upload is recorded", async (t) => {
  const status = { ...archiveFixture(t), siteEnabled: true };
  await archiveNightly(status);
  const release = status.releases[0];
  const { context } = status;
  assert.equal(await nightlyPublished(status), false);
  assert.equal(await nightlyPublished({ ...status, ...api() }), false);
  await assert.rejects(
    nightlyPublished({ ...status, ...api(release, "getReleaseByTag") }),
    /unavailable/,
  );
  await markSitePublished(status);
  assert.match(release.body, /^Commit: .+\nNotes\n<!-- nightly site publication complete -->$/);
  assert.equal(await nightlyPublished(status), true);
  await markSitePublished(status);
  assert.equal(status.notes.length, 1);
  const other = { ...context, sha: "b".repeat(40) };
  assert.equal(await nightlyPublished({ ...status, context: other }), false);
  await assert.rejects(markSitePublished({ ...status, context: other }), /no longer matches/);
});
test("complete asset set is validated before publication; hashes cover exact bytes", async (t) => {
  const { info, context } = fixture(t);
  const packages = assets("nightly-packages", info);
  assert.equal(packages.length, 9);
  assert.match(checksums(packages), /^[a-f0-9]{64} {2}Foom-nightly-/);
  assert.equal(checksums(packages).split("\n").filter(Boolean).length, 9);
  rmSync(`nightly-packages/Foom-linux-x64-${info.version}.zip`);
  const mock = api();
  await assert.rejects(publish({ ...mock, context }), /three nightly/);
  assert.deepEqual(mock.calls, []);
});
test("first nightly uploads ZIPs, installers and checksums then publishes a non-latest prerelease", async (t) => {
  const { context } = fixture(t);
  const mock = api();
  await publish({ ...mock, context });
  assert.equal(mock.calls.filter(([name]) => name === "uploadReleaseAsset").length, 10);
  const final = mock.calls.at(-1);
  assert.equal(final[0], "updateRelease");
  assert.equal(final[1].draft, false);
  assert.equal(final[1].prerelease, true);
  assert.equal(final[1].make_latest, "false");
  assert.match(final[1].body, /actions\/runs\/42/);
  assert.equal(
    mock.calls.find(([name]) => name === "createRelease")[1].target_commitish,
    context.sha,
  );
});
test("API read errors do not become permission to create a release", async (t) => {
  const { context } = fixture(t);
  const mock = api(undefined, "getReleaseByTag");
  await assert.rejects(publish({ ...mock, context }), /unavailable/);
  assert.equal(mock.calls.length, 1);
});
test("duplicate or stale runs leave the previous nightly untouched", async (t) => {
  const { context } = fixture(t);
  for (const previous of [{ sha, status: "behind" }]) {
    const mock = api({ id: 10, ...previous });
    assert.equal(await publish({ ...mock, context }), "skip");
    assert.ok(
      mock.calls.every(([name]) =>
        ["getReleaseByTag", "getCommit", "compareCommits"].includes(name),
      ),
    );
  }
});
test("failed upload never moves the existing tag or updates release notes", async (t) => {
  const { context } = fixture(t);
  const mock = api({ id: 10, sha }, "uploadReleaseAsset");
  // Previous commit must exist locally for the release log.
  mock.github.rest.repos.getCommit = async () => ({ data: { sha: context.sha } });
  // Test an advancing commit.
  gitSync([
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-qm",
    "Next",
  ]);
  const info = buildIdentity();
  for (const platform of ["darwin-arm64", "linux-x64", "win32-x64"]) {
    rmSync(
      `nightly-packages/Foom-${platform}-${identity(context.sha, info.date, "0.1.0").version}.zip`,
    );
    writeFileSync(
      `nightly-packages/Foom-${platform}-${info.version}.zip`,
      Buffer.from([0x50, 0x4b, 3, 4, 1]),
    );
  }
  await assert.rejects(publish({ ...mock, context: { ...context, sha: info.sha } }), /unavailable/);
  assert.ok(
    mock.calls.every(
      ([name]) => !["updateRef", "updateRelease", "deleteReleaseAsset"].includes(name),
    ),
  );
});

function publication(failAt) {
  const info = identity(sha, "2026-10-08T00:00:00Z", "0.1.0");
  const packages = [
    "darwin-arm64.zip",
    "linux-x64.zip",
    "win32-x64.zip",
    "Foom.dmg",
    "foom.deb",
    "foom.rpm",
    "Foom-Setup.exe",
    "foom-full.nupkg",
    "RELEASES",
  ].map((name) => ({
    name: `Foom-nightly-${info.day}-${info.short}-${name}`,
    data: Buffer.from(name),
  }));
  const previousSha = "b".repeat(40);
  let tag = previousSha;
  let release = {
    id: 1,
    name: "old",
    body: `Commit: ${previousSha}\nold notes`,
    draft: false,
    prerelease: true,
  };
  let stored = [
    { id: 1, name: "old.zip", data: Buffer.from("old ZIP") },
    { id: 2, name: "SHA256SUMS", data: Buffer.from("old sums") },
  ];
  let nextId = 3;
  let failed = false;
  const fail = (name) => {
    if (!failed && name === failAt) {
      failed = true;
      throw new Error(`failed ${name}`);
    }
  };
  const github = {
    paginate: async (method) =>
      method === github.rest.repos.listReleases
        ? [dated(info)]
        : stored.map((asset) => ({ ...asset })).reverse(),
    rest: {
      repos: {
        async getReleaseByTag() {
          return { data: release };
        },
        listReleaseAssets() {},
        async getReleaseAsset({ asset_id, headers }) {
          assert.equal(headers.accept, "application/octet-stream");
          const storedAsset = stored.find((asset) => asset.id === asset_id);
          assert.equal(storedAsset.name, "SHA256SUMS");
          return { data: Uint8Array.from(storedAsset.data).buffer };
        },
        async uploadReleaseAsset(asset) {
          fail(asset.name.startsWith("SHA256SUMS-") ? "checksum upload" : "ZIP upload");
          const result = {
            id: nextId++,
            name: asset.name,
            data: asset.data,
            state: "uploaded",
            size: asset.data.length,
            digest: `sha256:${createHash("sha256").update(asset.data).digest("hex")}`,
          };
          stored.push(result);
          return { data: result };
        },
        async updateReleaseAsset({ asset_id, name }) {
          fail(name === "SHA256SUMS" ? "checksum swap" : "checksum backup");
          const asset = stored.find((item) => item.id === asset_id);
          assert.ok(asset);
          assert.ok(!stored.some((item) => item.id !== asset_id && item.name === name));
          asset.name = name;
        },
        async deleteReleaseAsset({ asset_id }) {
          fail("cleanup");
          stored = stored.filter((asset) => asset.id !== asset_id);
        },
        async updateRelease(args) {
          fail("notes");
          release = { ...release, ...args };
        },
      },
      git: {
        async getRef() {
          return { data: { object: { sha: tag } } };
        },
        async updateRef({ sha: value }) {
          fail("tag");
          tag = value;
        },
      },
    },
  };
  const run = () =>
    replaceAssets({
      github,
      repo: { owner: "test", repo: "foom" },
      previous: { ...release },
      previousSha: tag,
      info,
      packages,
      body: `Commit: ${sha}\nnew notes`,
    });
  const published = () =>
    nightlyPublished({
      github,
      context: { sha, repo: { owner: "test", repo: "foom" } },
      siteEnabled: false,
      info,
    });
  return { run, published, state: () => ({ tag, release, stored }) };
}

test("publication restores old checksums, tag and notes across commit failures", async () => {
  for (const failure of ["checksum upload", "checksum backup", "checksum swap", "tag", "notes"]) {
    const mock = publication(failure);
    await assert.rejects(mock.run(), /failed/);
    const state = mock.state();
    assert.equal(state.tag, "b".repeat(40), failure);
    assert.equal(state.release.body, `Commit: ${"b".repeat(40)}\nold notes`, failure);
    assert.equal(
      state.stored.find((asset) => asset.name === "SHA256SUMS").data.toString(),
      "old sums",
      failure,
    );
    assert.equal(state.stored.length, 2, failure);
    await mock.run();
    assert.equal(mock.state().tag, sha);
    assert.equal(mock.state().stored.length, 10);
  }
});
test("retry repairs interrupted cleanup even when the tag already matches", async () => {
  const mock = publication("cleanup");
  await assert.rejects(mock.run(), /cleanup/);
  assert.equal(mock.state().tag, sha);
  assert.ok(mock.state().stored.some(({ name }) => name === "old.zip"));
  assert.ok(mock.state().stored.some(({ name }) => name.startsWith("SHA256SUMS-previous-")));
  assert.equal(await mock.published(), false);
  await mock.run();
  assert.equal(mock.state().stored.length, 10);
  assert.equal(await mock.published(), true);
  const before = mock.state();
  await mock.run();
  assert.deepEqual(mock.state(), before);
});

test("the schedule requires the complete current package set and matching GitHub SHA-256 digests", async () => {
  const mock = publication();
  await mock.run();
  const { stored } = mock.state();
  const asset = stored.find(({ name }) => name.endsWith("linux-x64.zip"));
  const original = { ...asset };
  for (const change of [
    { name: "old.zip" },
    { state: "starter" },
    { digest: `sha256:${"b".repeat(64)}` },
  ]) {
    Object.assign(asset, change);
    assert.equal(await mock.published(), false);
    Object.assign(asset, original);
  }
  assert.equal(await mock.published(), true);
});

test("an interrupted first publish resumes its draft even when the tag endpoint returns 404", async (t) => {
  const { context } = fixture(t);
  const mock = api();
  const draft = { id: 7, tag_name: "nightly", draft: true, prerelease: true };
  mock.github.rest.repos.listReleases = () => {};
  mock.github.paginate = async (method) =>
    method === mock.github.rest.repos.listReleases ? [draft] : [];
  mock.github.rest.repos.getCommit = async () => {
    throw Object.assign(new Error("no tag yet"), { status: 404 });
  };
  await publish({ ...mock, context });
  assert.ok(!mock.calls.some(([name]) => name === "createRelease"));
  assert.equal(mock.calls.find(([name]) => name === "updateRelease")[1].release_id, 7);
});

test("nightly installers have immutable commit names and RELEASES references the renamed nupkg", (t) => {
  const { info } = fixture(t);
  writeFileSync("nightly-packages/RELEASES", "fixture-sha1 foom-full.nupkg 42\n");
  const packages = assets("nightly-packages", info);
  const nupkg = packages.find((asset) => asset.name.endsWith(".nupkg"));
  const releases = packages.find((asset) => asset.name.endsWith("-RELEASES"));
  assert.ok(nupkg.name.includes(info.short));
  assert.equal(releases.data.toString(), `fixture-sha1 ${nupkg.name} 42\n`);
  assert.equal(nupkg.data.toString(), "fixture installer");
  rmSync("nightly-packages/foom.rpm");
  assert.throws(() => assets("nightly-packages", info), /nightly installer/);
});

test("macOS nightly bundle versions are numeric and increase across same-day commits and days", async () => {
  const { macBundleVersion } = await import("./nightly.mjs");
  const first = {
    version: "0.1.0-nightly.20261023+aaaaaaa",
    foomNightlyDate: "2026-10-23T01:00:00Z",
  };
  assert.equal(macBundleVersion({ version: "0.1.0" }), "0.1.0");
  assert.equal(macBundleVersion(first), "20261023.3600.0");
  assert.equal(
    macBundleVersion({ ...first, foomNightlyDate: "2026-10-23T01:00:01Z" }),
    "20261023.3601.0",
  );
  assert.equal(
    macBundleVersion({
      version: "0.1.0-nightly.20261024+bbbbbbb",
      foomNightlyDate: "2026-10-24T00:00:00Z",
    }),
    "20261024.0.0",
  );
  for (const manifest of [
    { version: first.version },
    { ...first, foomNightlyDate: "bad" },
    { ...first, foomNightlyDate: "2026-10-24T00:00:00Z" },
    { version: "bad-nightly.string", foomNightlyDate: first.foomNightlyDate },
  ])
    assert.throws(() => macBundleVersion(manifest));
});

function dated(info) {
  return {
    id: 100,
    tag_name: `nightly-${info.day}-${info.short}`,
    body: `Commit: ${info.sha}\nNotes`,
    published_at: info.date,
    draft: false,
    prerelease: true,
    target_commitish: info.sha,
  };
}

function archiveFixture(t) {
  const { info, context } = fixture(t);
  const current = dated(info);
  const rolling = { ...current, id: 99, tag_name: "nightly" };
  const packages = assets("nightly-packages", info);
  const files = [...packages, { name: "SHA256SUMS", data: Buffer.from(checksums(packages)) }];
  const metadata = ({ name, data }, id) => ({
    id,
    name,
    size: data.length,
    state: "uploaded",
    digest: `sha256:${createHash("sha256").update(data).digest("hex")}`,
  });
  const original = files.map(metadata);
  const archived = [];
  const releases = [rolling];
  const writes = [];
  const notes = [];
  const targets = new Map([["tags/nightly", info.sha]]);
  const repos = {
    listReleases() {},
    listReleaseAssets() {},
    async getReleaseByTag({ tag }) {
      return { data: releases.find((item) => item.tag_name === tag && !item.draft) };
    },
    async getCommit({ ref }) {
      assert.equal(ref, "nightly");
      return { data: { sha: info.sha } };
    },
    async getReleaseAsset({ asset_id }) {
      return { data: files[asset_id].data };
    },
    async createRelease(args) {
      assert.equal(args.tag_name, current.tag_name);
      assert.equal(args.target_commitish, context.sha);
      assert.equal(args.make_latest, "false");
      assert.ok(args.draft && args.prerelease);
      writes.push("draft");
      const data = { ...args, id: current.id };
      releases.push(data);
      return { data };
    },
    async uploadReleaseAsset(args) {
      assert.equal(args.release_id, current.id);
      archived.push(metadata(args, archived.length));
      writes.push(args.name);
    },
    async updateRelease(args) {
      if (args.release_id === rolling.id) {
        notes.push(args.body);
        rolling.body = args.body;
        return;
      }
      assert.equal(args.release_id, current.id);
      targets.set(`tags/${current.tag_name}`, info.sha);
      assert.equal(args.make_latest, "false");
      assert.ok(!args.draft && args.prerelease);
      assert.equal(archived.length, 10);
      Object.assign(releases.at(-1), args, { published_at: info.date });
      writes.push("publish");
    },
    async deleteReleaseAsset({ asset_id }) {
      writes.push(`remove ${asset_id}`);
      const index = archived.findIndex((item) => item.id === asset_id);
      assert.ok(index >= 0);
      archived.splice(index, 1);
    },
    async deleteRelease({ release_id }) {
      writes.push(release_id);
      releases.splice(
        releases.findIndex(({ id }) => id === release_id),
        1,
      );
    },
  };
  const github = {
    rest: {
      repos,
      git: {
        async getRef({ ref }) {
          if (!targets.has(ref)) throw Object.assign(new Error("No tag"), { status: 404 });
          return { data: { object: { sha: targets.get(ref) } } };
        },
        async deleteRef({ ref }) {
          targets.delete(ref);
          writes.push(ref);
        },
      },
    },
    async paginate(method, { release_id }) {
      if (method === repos.listReleases) return releases;
      assert.equal(method, repos.listReleaseAssets);
      return release_id === rolling.id ? original : archived;
    },
  };
  return { github, context, releases, writes, original, archived, files, notes, targets };
}

test("dated nightly mirrors rolling bytes and a completed duplicate performs no writes", async (t) => {
  const mock = archiveFixture(t);
  assert.equal(await nightlyPublished(mock), false);
  await archiveNightly(mock);
  assert.deepEqual(mock.archived, mock.original);
  mock.writes.length = 0;
  await archiveNightly(mock);
  assert.equal(await publish(mock), "skip");
  assert.deepEqual(mock.writes, []);
});

test("only the 14 most recently published dated prereleases survive, including same-day builds", async (t) => {
  const mock = archiveFixture(t);
  const older = Array.from({ length: 16 }, (_, id) => ({
    id,
    tag_name: `nightly-20260101-${(100 - id).toString(16).padStart(7, "0")}`,
    prerelease: true,
    draft: false,
    published_at: new Date(1000 * Math.floor(id / 2)).toISOString(),
  }));
  const protectedReleases = [
    { ...older[0], id: 20, tag_name: "v1.2.3" },
    { ...older[0], id: 21, tag_name: "nightly-20250101-1234567", draft: true },
    { ...older[0], id: 22, tag_name: "nightly-20250101-abcdef0", prerelease: false },
    { ...older[0], id: 23, tag_name: "nightly-20250101-abcdef0-extra" },
  ];
  mock.releases.push(...protectedReleases, ...older);
  for (const { tag_name } of older)
    mock.targets.set(`tags/${tag_name}`, tag_name.slice(-7).padEnd(40, "0"));
  await assert.rejects(pruneNightlies(mock), /missing/);
  assert.deepEqual(mock.writes, []);
  await archiveNightly(mock);
  mock.writes.length = 0;
  await pruneNightlies(mock);
  assert.deepEqual(
    mock.writes,
    [2, 1, 0].flatMap((id) => [id, `tags/${older[id].tag_name}`]),
  );
  assert.equal(mock.releases.length, 14 + protectedReleases.length + 1);
});

test("failed dated upload leaves history intact and retry uses the original signed assets", async (t) => {
  const mock = archiveFixture(t);
  const repos = mock.github.rest.repos;
  const upload = repos.uploadReleaseAsset;
  repos.uploadReleaseAsset = async (args) => {
    if (mock.archived.length === 3) throw new Error("interrupted");
    await upload(args);
  };
  await assert.rejects(archiveNightly(mock), /interrupted/);
  assert.equal(mock.writes.length, 4);
  assert.ok(mock.releases.at(-1).draft);
  repos.uploadReleaseAsset = upload;
  writeFileSync("nightly-packages/Foom.dmg", "new signature");
  assert.equal(await publish(mock), true);
  mkdirSync("nightly-release-assets");
  for (const file of mock.files)
    writeFileSync(join("nightly-release-assets", file.name), file.data);
  await archiveNightly({ ...mock, reuse: true });
  assert.equal(mock.writes.length, 12);
  assert.deepEqual(
    mock.archived.map((a) => a.digest).sort(),
    mock.original.map((a) => a.digest).sort(),
  );
});

test("a colliding dated tag cannot publish a release at a different commit", async (t) => {
  const mock = archiveFixture(t);
  mock.github.rest.git.getRef = async () => ({
    data: { object: { sha: mock.context.sha.slice(0, 7) + "0".repeat(33) } },
  });
  await assert.rejects(archiveNightly(mock), /Conflicting dated nightly tag/);
  assert.deepEqual(mock.writes, []);
});

test("a retry finishes exactly the recorded tag deletion before skipping the commit", async (t) => {
  const mock = archiveFixture(t);
  const rolling = mock.releases[0];
  const notes = rolling.body;
  for (let id = 0; id < 14; id++) {
    const tag = `nightly-20260101-${id.toString(16).padStart(7, "a")}`;
    mock.releases.push({
      id,
      tag_name: tag,
      draft: false,
      prerelease: true,
      published_at: new Date(id * 1000).toISOString(),
    });
    mock.targets.set(`tags/${tag}`, tag.slice(-7).padEnd(40, "b"));
  }
  const ref = `tags/${mock.releases[1].tag_name}`;
  const target = mock.targets.get(ref);
  await archiveNightly(mock);
  const git = mock.github.rest.git;
  const remove = git.deleteRef;
  git.deleteRef = async () => {
    throw new Error("interrupted between deletes");
  };
  await assert.rejects(pruneNightlies(mock), /interrupted between deletes/);
  assert.equal(mock.writes.at(-1), 0);
  assert.ok(rolling.body.includes(`${ref.slice(5)} ${target}`));
  assert.equal(await nightlyPublished(mock), false);
  git.deleteRef = remove;
  mock.targets.set(ref, target.slice(0, 7) + "c".repeat(33));
  await assert.rejects(publish(mock), /tag moved/);
  assert.ok(mock.targets.has(ref));
  mock.targets.set(ref, target);
  mock.writes.length = 0;
  assert.equal(await publish(mock), "skip");
  assert.deepEqual(mock.writes, [ref]);
  assert.equal(rolling.body, notes);
  assert.equal(await nightlyPublished(mock), true);
});

test("a matching draft retries only empty starter assets left by a failed upload", async (t) => {
  const mock = archiveFixture(t);
  const repos = mock.github.rest.repos;
  const upload = repos.uploadReleaseAsset;
  repos.uploadReleaseAsset = async ({ name }) => {
    mock.archived.push({ name, id: 42, state: "starter", size: 0 });
    throw Object.assign(new Error("Bad gateway"), { status: 502 });
  };
  await assert.rejects(archiveNightly(mock), /Bad gateway/);
  repos.uploadReleaseAsset = upload;
  mock.writes.length = 0;
  const placeholder = mock.archived[0];
  for (const [state, size] of [
    ["uploaded", 0],
    ["starter", 1],
    ["uploaded", 1],
  ]) {
    Object.assign(placeholder, { state, size, digest: "sha256:" + "a".repeat(64) });
    await assert.rejects(archiveNightly(mock), /Conflicting dated nightly draft asset/);
    assert.deepEqual(mock.writes, []);
  }
  Object.assign(placeholder, { state: "starter", size: 0 });
  await archiveNightly(mock);
  assert.equal(mock.writes[0], "remove 42");
  assert.deepEqual(mock.archived, mock.original);
});

test("correct rolling notes and assets cannot mask a stale rolling tag", async (t) => {
  const mock = archiveFixture(t);
  mock.targets.set("tags/nightly", sha);
  await assert.rejects(archiveNightly(mock), /Rolling nightly tag/);
  assert.deepEqual(mock.writes, []);
  mock.targets.set("tags/nightly", mock.context.sha);
  await archiveNightly(mock);
  mock.targets.set("tags/nightly", sha);
  assert.equal(await nightlyPublished(mock), false);
  await assert.rejects(pruneNightlies(mock), /verified nightly/);
});

for (const failure of ["dated tag", "dated digest", "rolling digest"]) {
  test(`public verification failure cannot skip a site-disabled rerun: ${failure}`, async (t) => {
    const mock = archiveFixture(t);
    const repos = mock.github.rest.repos;
    const update = repos.updateRelease;
    repos.updateRelease = async (args) => {
      await update(args);
      if (failure === "dated tag") mock.targets.set(`tags/${mock.releases[1].tag_name}`, sha);
      else
        (failure === "dated digest" ? mock.archived : mock.original)[0].digest =
          "sha256:" + "a".repeat(64);
    };
    await assert.rejects(archiveNightly(mock), /publication failed verification/);
    assert.equal(mock.releases[1].draft, false);
    assert.equal(await nightlyPublished({ ...mock, siteEnabled: false }), false);
    if (failure !== "rolling digest") assert.equal(await publish(mock), true);
  });
}
