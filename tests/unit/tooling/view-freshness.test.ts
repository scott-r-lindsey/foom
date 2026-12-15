import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import type { DataView } from "../../../src/shared/data-views";
import { discoverPlannedTests } from "../../../scripts/electron-registration.mjs";
import { suiteFiles } from "../../electron/test-suites.js";

// Use actual sharded registrations, not a match in a comment or shard history.
const lifecycle = "data views: checkout, session and agent lifecycle changes publish across boards";
const cases = {
  settings: "data views: Appearance and Sound update from another board",
  hosts: "data views: host enrollment and removal update the open Agents machine picker",
  agents: lifecycle,
  repositories: "data views: repository removal reaches an already open Settings inventory",
  worktrees: lifecycle,
  sessions: lifecycle,
  environment: "data views: Environment changes and masked secrets update another open editor",
  config: "data views: config rejection updates open Config and Forges tabs",
  fonts: "data views: a font catalog refresh updates another open Terminal picker",
  sounds:
    "recorded sounds refresh and preview user files while shell attention and completion stay silent",
  readiness:
    "readiness views share probes across subscriptions and follow repository commits without reopening",
} satisfies Record<DataView, string>;
function registeredViews() {
  const file = join(process.cwd(), "src/main/data/view-registry.ts");
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const entry of statement.declarationList.declarations) {
      const value = entry.initializer;
      if (entry.name.getText(source) !== "VIEWS" || !value || !ts.isNewExpression(value)) continue;
      const names = value.arguments?.[0];
      if (names && ts.isArrayLiteralExpression(names))
        return names.elements.map((name) => {
          if (!ts.isStringLiteral(name)) throw new Error("Expected literal view name");
          return name.text;
        });
    }
  }
  throw new Error("Cannot inventory view registry");
}

function uncovered(views: string[], registrations: ReadonlyMap<string, unknown>) {
  return views.filter(
    (view) => !Object.entries(cases).some(([key, name]) => key === view && registrations.has(name)),
  );
}

test("each registered view has a cross-surface Electron freshness case", () => {
  const views = registeredViews();
  expect(views.sort()).toEqual(Object.keys(cases).sort());
  const files = suiteFiles().filter((file: string) =>
    /(?:^|[\\/])(?:data-views|settings-hosts|settings-sound|readiness)\.test\.js$/.test(file),
  );
  const names = discoverPlannedTests(files);
  expect(uncovered(views, names)).toEqual([]);
  names.delete(cases.config);
  expect(uncovered([...views, "uncovered"], names)).toEqual(["config", "uncovered"]);
});
