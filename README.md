# Foom

Foom is a desktop workspace for running coding agents in Git worktrees.

## Download

Check [Releases](https://github.com/scott-r-lindsey/foom/releases) for stable builds.
The first stable release (v0.1.0) is planned for two platforms.

- **macOS on Apple silicon (arm64)** — Open the signed, notarized DMG and drag
  Foom to Applications. Intel Macs are unsupported.
- **Linux x64** — Choose the `.deb` or `.rpm` for your distribution, or use the ZIP.

For a preview, download the [rolling nightly](https://github.com/scott-r-lindsey/foom/releases/tag/nightly).
The Releases page also lists the 14 newest dated prereleases (`nightly-YYYYMMDD-<sha>`).
**Windows x64** is nightly-only. Its installer and ZIP are unsigned.
See [opening instructions](docs/nightly-opening.md) for Windows, Linux ZIPs and local macOS builds.

For both releases and nightlies, compare your file’s SHA-256 hash with the
digest GitHub shows beside the matching asset. Nightlies also list these hashes
in `SHA256SUMS`. Use `shasum -a 256 FILE` on macOS, `sha256sum FILE` on Linux
or `Get-FileHash FILE` in PowerShell. If the hashes differ, discard the download.

## Updates

On macOS, stable and nightly builds install downloaded updates the next time
you quit normally. Linux and Windows show **Update available** so you can
update manually. Nightly builds stay on the nightly channel.
To stop future checks, turn off **Settings → General → Check for updates**.
An [update already staged on macOS](docs/product.md#updates-603) can still install on quit.

## What it does

Run agents and shells side by side in terminal tiles. Hidden terminals keep
running, and the sidebar shows which sessions need your attention. See the
[product guide](docs/product.md) for setup, settings and session behavior.

## Develop

You don’t need Go to run a downloaded build. To build from source, put the
[exact Go toolchain pinned in go.mod](src/native/foom-slot/go.mod) on your PATH.
Use Node.js 24 LTS (`nvm use`) and the pinned pnpm version through Corepack.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm start
```

Quit **Foom Dev** before restarting it after edits. Use `pnpm run start:fresh`
for a disposable profile. Run `pnpm run check` before committing or pushing.

See the [development guide](docs/development.md), [contributor rules](AGENTS.md),
[CI and packaging guide](docs/validation.md) and [documentation map](docs/README.md).

## License

Foom is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for
project attribution. Third-party dependencies and bundled fonts retain their
respective licenses and notices.
