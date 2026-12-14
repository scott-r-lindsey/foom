import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { RuleTester } from "oxlint/plugins-dev";
import { afterAll, describe, expect, test } from "vitest";
import {
  areaBoundaries,
  areaPolicy,
  processBoundaries,
  validateAreaExceptions,
  validateAreaPolicy,
} from "../../../scripts/lint-boundaries.mjs";

RuleTester.describe = describe;
RuleTester.it = test;

const invalid: [string, string][] = [
  ["terminal-host/example.ts", 'import "../node-common/private-files";'],
  ["renderer/example.ts", 'import "../node-common/vendor-install";'],
  ["cli/example.ts", 'import "../main/main";'],
  ["cli/example.ts", 'import "electron";'],
  ["node-common/example.ts", 'import "electron";'],
  ["renderer/example.ts", 'import "../node-common/private-files";'],
  ["renderer/board/example.ts", 'import { Workspace } from "../../main/workspace/workspace";'],
  ["renderer/example.ts", 'export * from "../main/setup/settings";'],
  ["renderer/example.ts", 'import("../terminal-host/terminal-manager");'],
  ["renderer/example.ts", 'import * as fs from "node:fs";'],
  ["renderer/example.ts", 'const fs = require("fs/promises");'],
  ["renderer/example.ts", 'import host = require("../terminal-host/terminal-host");'],
  ["main/example.ts", 'import type { ShellView } from "../renderer/terminal/shell.d";'],
  ["main/example.ts", 'import "../terminal-host/terminal-host";'],
  ["terminal-host/example.ts", 'import "../main/main";'],
  ["shared/example.ts", 'import { app } from "electron";'],
  ["shared/example.ts", 'import "node-pty";'],
  ["shared/example.ts", 'export * from "../main/setup/settings";'],
  ["preload/example.ts", 'import { hostRequest } from "../shared/terminal-host-protocol";'],
  ["preload/example.ts", 'import "node:fs";'],
  ["preload/example.ts", 'import type { Workspace } from "../main/workspace/workspace";'],
];
const valid: [string, string][] = [
  ["terminal-host/example.ts", 'import "../node-common/vendor-install";'],
  ["renderer/example.ts", 'import { TerminalColors } from "../shared/terminal-colors";'],
  ["renderer/example.ts", 'import { Board } from "./board/board-view";'],
  ["cli/example.ts", 'import "../node-common/private-files";'],
  ["main/example.ts", 'import "../node-common/private-files";'],
  ["main/example.ts", 'import { app } from "electron";'],
  ["main/example.ts", 'import { readFile } from "node:fs/promises";'],
  ["terminal-host/example.ts", 'import { Terminal } from "@xterm/headless";'],
  ["shared/example.ts", 'import type { IParser } from "@xterm/xterm";'],
  ["shared/example.ts", 'export type { HostRequest } from "./terminal-host";'],
  ["preload/example.ts", 'import { isBoardCommand } from "../shared/board-commands";'],
  ["preload/example.ts", 'import { contextBridge } from "electron";'],
  ["preload/example.ts", 'import type { DesktopApi } from "../shared/desktop";'],
  ["preload/example.ts", 'import { type DesktopApi } from "../shared/desktop";'],
];

new RuleTester().run("process-boundaries", processBoundaries, {
  invalid: invalid.map(([file, code]) => ({
    filename: resolve("src", file),
    code: code,
    errors: 1,
  })),
  valid: valid.map(([file, code]) => ({
    filename: resolve("src", file),
    code: code,
  })),
});

const aliasDirectory = resolve("src/main");
writeFileSync(
  resolve(aliasDirectory, "package.json"),
  JSON.stringify({
    imports: {
      "#window": "./window/window-ipc.ts",
      "#internal": "./agents/providers/provider.d.ts",
      "#missing-file": "./agents/does-not-exist.ts",
      "#blocked": null,
      "#allowed": "./agents/agents.ts",
      "#patterns/*": "./window/*.ts",
      "#agents*agents": "./agents/agents.ts",
      "#two*stars*": "./agents/agents.ts",
      "#conditional": { import: "./agents/agents.ts", require: "./window/window-ipc.ts" },
    },
  }),
  { flag: "wx" },
);
afterAll(() => {
  rmSync(resolve(aliasDirectory, "package.json"));
});
const aliasFile = resolve(aliasDirectory, "config/example.ts");

const areaValid: [string, string][] = [
  ["renderer/data/view-hooks.ts", 'import type { SettingsReader } from "../settings-source.d";'],
  ["renderer/data/view-hooks.ts", 'import { restoreBoardFocus } from "../focus-restore";'],
  ["renderer/example.tsx", 'import { useSettingsView } from "./data/view-hooks";'],
  ["renderer/board/example.tsx", 'import { useAgentsView } from "../data/view-hooks";'],
  ["main/data-import/example.ts", 'import "../data/view-changes";'],
  ["main/data-import/example.ts", 'import "../control/runtime";'],
  ["main/data-import/example.ts", 'import type { Workspace } from "../workspace/workspace";'],
  ["main/wiring/example.ts", 'import { importLegacy } from "../data-import/importer";'],
  ["main/wiring/example.ts", 'import "../setup/setup";'],
  ["main/workspace/example.ts", 'import { AgentService } from "../agents/agents";'],
  ["main/workspace/example.ts", 'import { helper } from "./internal";'],
  ["main/workspace/example.ts", "import(`./internal`);"],
  ["main/workspace/example.ts", "require(`./internal`);"],
  ["main/workspace/example.ts", 'import type { Shell } from "../../shared/workspace";'],
  ["main/config/example.ts", 'import type { Size } from "../window/window-ipc";'],
  ["main/config/example.ts", 'import { type Size } from "../window/window-ipc.js";'],
  ["main/config/example.ts", 'export type { Size } from "../window/window-ipc";'],
  ["main/config/example.ts", 'export { type Size } from "../window/window-ipc";'],
  ["main/config/example.ts", 'type WindowSize = import("../window/window-ipc").Size;'],
  ["main/wiring/example.ts", 'import { Workspace } from "../workspace/workspace";'],
  ["main/wiring/example.ts", 'import { ThemeLibrary } from "../themes/library";'],
  ["main/main.ts", 'import { runApplication } from "./wiring/application";'],
  [
    "renderer/board/example.tsx",
    'import { createTerminalView } from "../terminal/terminal-view-source";',
  ],
  ["renderer/board/example.tsx", 'export * from "../terminal/terminal-view-source";'],
  ["renderer/board/example.tsx", 'import("../terminal/terminal-view-source");'],
  ["renderer/board/example.tsx", 'const view = require("../terminal/terminal-view-source");'],
  ["renderer/board/example.tsx", 'import view = require("../terminal/terminal-view-source");'],
  ["renderer/board/example.tsx", 'import { useState } from "react";'],
  [
    "renderer/board/example.tsx",
    'import type { TerminalViewSource } from "../terminal/terminal-view-source";',
  ],
  ["main/agents/agents.ts", 'import "../terminals/remote-bootstrap";'],
  [
    "main/agents/remote-launch.ts",
    'import type { Bootstrap } from "../terminals/remote-bootstrap";',
  ],
  ["renderer/example.tsx", 'import { Board } from "./board/board-view";'],
  ["main/workspace/example.ts", 'import { profile } from "../profile";'],
];
const areaInvalid: [string, string, string][] = [
  ["renderer/data/view-hooks.ts", 'import "../app";', "wiring"],
  ["renderer/data/view-hooks.ts", 'import "../renderer";', "wiring"],
  ["renderer/data/view-hooks.ts", 'export * from "../app.js";', "wiring"],
  ["renderer/data/view-hooks.ts", 'import("../renderer.tsx");', "wiring"],
  ["main/agents/example.ts", 'import "../terminals/remote-bootstrap";', "entry"],
  ["main/agents/agents.ts", 'import "../terminals/terminal-ipc";', "stale"],
  [
    "main/agents/agents.ts",
    'import "../terminals/remote-bootstrap"; import "../terminals/remote-bootstrap";',
    "entry",
  ],
  ["main/wiring/example.ts", 'import "../setup/github-sign-in";', "entry"],
  ...["terminal-view-source.d", "terminal-view-source.d.ts"].map<[string, string, string]>(
    (specifier) => [
      "renderer/board/example.tsx",
      `import type { TerminalViewSource } from "../terminal/${specifier}";`,
      "entry",
    ],
  ),
  ["main/data/example.ts", 'import "../data-import/importer";', "edge"],
  ["main/data/example.ts", 'import type { SecretCipher } from "../setup/environment";', "edge"],
  ["main/data/example.ts", 'import "../window/window-placement";', "types"],
  ["main/setup/example.ts", 'import "../data-import/importer";', "edge"],
  ["main/data-import/example.ts", 'import "../control/service";', "entry"],
  ["main/data-import/example.ts", 'import "../data/view-registry";', "entry"],
  ["main/data-import/example.ts", 'import "../terminals/terminal-ipc";', "edge"],
  ["main/wiring/example.ts", 'import "../data-import/legacy-batch";', "entry"],
  ["main/config/example.ts", "import(`../window/window-ipc`);", "types"],
  ["main/config/example.ts", "require(`../window/window-ipc`);", "types"],
  ["main/config/example.ts", "import(`../window/${name}`);", "unresolved"],
  ["main/config/example.ts", "require(`../window/${name}`);", "unresolved"],
  ["main/config/example.ts", "import(path);", "unresolved"],
  ...["cts", "mts", "js", "cjs", "mjs"].flatMap<[string, string, string]>((extension) => [
    [`main/config/new-file.${extension}`, 'import("../window/window-ipc");', "types"],
    [`renderer/new-area/new-file.${extension}`, "const local = 1; void local;", "unknown"],
  ]),
  ["main/terminals/example.ts", 'import type { Workspace } from "../workspace/workspace";', "edge"],
  [
    "main/agents/example.ts",
    'import type { WorktreeService } from "../workspace/worktrees";',
    "edge",
  ],
  ["main/config/example.ts", 'import { Size } from "../window/window-ipc";', "types"],
  ["main/config/example.ts", 'import { type Size, runtime } from "../window/window-ipc";', "types"],
  ["main/config/example.ts", 'import "../window/window-ipc";', "types"],
  ["main/config/example.ts", 'export * from "../window/window-ipc";', "types"],
  ["main/config/example.ts", 'import("../window/window-ipc");', "types"],
  ["main/config/example.ts", 'require("../window/window-ipc");', "types"],
  ["main/config/example.ts", 'import service = require("../window/window-ipc");', "types"],
  ["main/workspace/example.ts", 'import { helper } from "../agents/command-path";', "entry"],
  ["main/wiring/example.ts", 'import { helper } from "../workspace/internal";', "entry"],
  [
    "main/workspace/example.ts",
    'import type { Wiring } from "../wiring/application-wiring";',
    "wiring",
  ],
  ["main/profile.ts", 'import "./wiring/application";', "wiring"],
  ["main/main.ts", 'import "./wiring/workspace";', "entry"],
  ["renderer/board/example.tsx", 'import { secret } from "../data/queries";', "entry"],
  ["renderer/example.tsx", 'import "./data/queries";', "entry"],
  ["renderer/data/example.ts", 'import "../board/board-view";', "edge"],
  ["renderer/board/example.tsx", 'export * from "../terminal/internal";', "entry"],
  ["renderer/board/example.tsx", 'import("../terminal/internal");', "entry"],
  ["renderer/board/example.tsx", 'require("../terminal/internal");', "entry"],
  ["renderer/board/example.tsx", 'import menu = require("../terminal/internal");', "entry"],
  ["renderer/board/example.tsx", 'type Menu = import("../terminal/internal").Menu;', "entry"],
  ["renderer/board/example.tsx", 'import "../new-area/internal";', "unknown"],
  ["renderer/new-area/example.tsx", "export {};", "unknown"],
  ["renderer/example.tsx", 'import "./board/private";', "entry"],
];

const aliasInvalid: [string, string][] = [
  ['import("#window");', "types"],
  ['import type { AgentProvider } from "#internal";', "entry"],
  ['export * from "#missing";', "unresolved"],
  ['import "#missing-file";', "unresolved"],
  ['import "#blocked";', "unresolved"],
  ['import "#agents";', "unresolved"],
  ['import "#twostars";', "unresolved"],
  ['require("#patterns/appearance");', "types"],
  ['import("#conditional");', "types"],
];

new RuleTester().run("area-boundaries", areaBoundaries, {
  valid: areaValid
    .map(([file, code]) => ({ filename: resolve("src", file), code }))
    .concat([
      { filename: aliasFile, code: 'import "#allowed";' },
      { filename: aliasFile, code: 'import type { Size } from "#window";' },
    ]),
  invalid: areaInvalid
    .map(([file, code, messageId]) => ({
      filename: resolve("src", file),
      code,
      errors: [{ messageId }],
    }))
    .concat(
      [
        {
          filename: resolve("src/main/agents/remote-launch.ts"),
          code: 'import "../terminals/remote-bootstrap";',
          errors: [{ messageId: "entry" }, { messageId: "stale" }],
        },
      ],
      aliasInvalid.map(([code, messageId]) => ({
        filename: aliasFile,
        code,
        errors: [{ messageId }],
      })),
    ),
});

describe("deep import exceptions can only be retired", () => {
  const file = "main/agents/consumer.ts";
  const other = "main/agents/other.ts";
  const dependency = "type main/terminals/remote-bootstrap.ts";
  const base = {
    [file]: [dependency, "value main/terminals/remote-transport.ts"],
    [other]: [dependency, dependency],
  };

  test("retire an importer and one of two identical occurrences", () => {
    const pruned = { [other]: [dependency] };
    expect(validateAreaExceptions(base, pruned)).toEqual([]);
    expect(validateAreaExceptions(pruned, base)).toHaveLength(3);
  });

  test.each([
    ["new target", file, "type main/terminals/private.ts"],
    ["new importer", "main/agents/new.ts", dependency],
    ["duplicate", file, dependency],
    ["kind change", file, "value main/terminals/remote-bootstrap.ts"],
  ] as const)("pruning cannot hide a %s", (change, importer, added) => {
    const proposed: Record<string, string[]> = {
      [file]: change === "kind change" ? [] : [dependency],
    };
    proposed[importer] = [...(proposed[importer] ?? []), added];
    expect(validateAreaExceptions(base, proposed)).toEqual([
      `new deep import exception: ${importer} -> ${added}`,
    ]);
  });
});

test("area policy accepts removals and narrowing without changing the historical ceiling", () => {
  expect(
    validateAreaPolicy({
      main: {
        agents: { publicModules: ["agents.ts"], imports: { control: "type" } },
        control: { publicModules: [], imports: {} },
      },
    }),
  ).toEqual([]);
  expect(validateAreaPolicy(areaPolicy)).toEqual([]);
});

test.each(["main", "renderer"])("%s area imports have no reciprocal pairs", (process) => {
  const policy = areaPolicy[process];
  assert.ok(policy);
  for (const [name, area] of Object.entries(policy)) {
    for (const target of Object.keys(area.imports)) {
      const dependency = policy[target];
      assert.ok(dependency);
      expect(Object.hasOwn(dependency.imports, name), `${name} ↔ ${target}`).toBe(false);
    }
  }
});

test("an area cannot keep two historical entries public", () => {
  expect(
    validateAreaPolicy({
      main: { agents: { publicModules: ["agents.ts", "agent-list.ts"], imports: {} } },
    }),
  ).toEqual(["multiple public entries for main/agents"]);
});

test("area policy rejects a new public module, area and process", () => {
  expect(
    validateAreaPolicy({ main: { agents: { publicModules: ["internal.ts"], imports: {} } } }),
  ).toEqual(["new public module main/agents/internal.ts"]);
  expect(validateAreaPolicy({ main: { feature: { publicModules: [], imports: {} } } })).toEqual([
    "new area main/feature",
  ]);
  expect(validateAreaPolicy({ preload: {} })).toEqual(["undeclared process preload"]);
});

test("area policy rejects a new reciprocal edge and a runtime widening", () => {
  expect(
    validateAreaPolicy({
      main: {
        agents: { publicModules: [], imports: { terminals: "value", workspace: "value" } },
        terminals: { publicModules: [], imports: { agents: "value" } },
        workspace: { publicModules: [], imports: {} },
      },
    }),
  ).toEqual([
    "new or widened edge main/agents -> main/workspace",
    "new or widened edge main/terminals -> main/agents",
  ]);
});

test("area policy rejects dangling edges when removing an area", () => {
  expect(
    validateAreaPolicy({
      main: {
        agents: { publicModules: [], imports: { workspace: "type" } },
      },
    }),
  ).toEqual(["edge targets undeclared area main/workspace"]);
});
