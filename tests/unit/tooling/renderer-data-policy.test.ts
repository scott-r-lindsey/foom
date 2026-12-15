import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

// Check resolved types, including inferred state and aliases, against the same
// renderer program that typechecks the sandboxed bridge.
const root = resolve("src/renderer");
const probe = join(root, "policy-example.tsx");
const config = ts.getParsedCommandLineOfConfigFile(
  "tsconfig.renderer.json",
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  },
);
if (!config) throw new Error("Missing renderer configuration");
const host = ts.createCompilerHost(config.options);
const source = host.getSourceFile.bind(host);
const examples = `
import { useEffect as effect, useState as remember } from "react";
import type { DataViews } from "../shared/data-views";
import type { SettingsReader } from "./settings-source.d";
declare const reader: SettingsReader;
declare const initial: DataViews["settings"];
const api = window.desktop;
api.subscribeView("settings", {}, () => {});
const { subscribeView: subscribe } = api;
api["subscribeView"];
const key = "subscribeView";
api[key];
void api.setupState();
remember<DataViews["settings"]>();
remember(() => initial);
remember<DataViews["fonts"]>();
remember<Readonly<DataViews["settings"]>>();
effect(() => { void reader.state(); }, []);
remember(false);
`;
host.getSourceFile = (name, ...args) =>
  resolve(name) === probe
    ? ts.createSourceFile(name, examples, ts.ScriptTarget.Latest, true)
    : source(name, ...args);
const program = ts.createProgram([...config.fileNames, probe], config.options, host);
const checker = program.getTypeChecker();

// These typed adapters still implement sample fallbacks, imperative lifecycle
// and command checks. Freeze their legacy preload reads; no extra occurrences.
const adapters: Record<string, Record<string, number>> = {
  "board/live-board-source.ts": { workspace: 8, sidebarInventory: 2 },
  "terminal/shell-controller.ts": { setupState: 1 },
  "preflight/setup-source.ts": {
    workspace: 4,
    setupState: 1,
    environmentState: 1,
    configStatus: 1,
    checkReadiness: 1,
    listTerminalFonts: 1,
    scanAgents: 2,
  },
};
const bridgeReads = new Set([
  "subscribeView",
  ...Object.values(adapters).flatMap((entry) => Object.keys(entry)),
]);
const snapshots = new Set([
  "SetupState",
  "Settings",
  "ConfigStatus",
  "ReadinessReport",
  "EnvironmentState",
  "HostsState",
  "WorkspaceSnapshot",
  "WorkspaceTerminal",
  "Repository",
  "Worktree",
  "AgentReport",
  "SidebarInventory",
  "SoundEntry",
  "GitPanelFacts",
  "BoardRow",
  "BoardDecisions",
  "BoardThreads",
  "BoardRead",
  "MessageThread",
  "MessagePost",
  "BoardDecision",
  "PreviewSummary",
  "BranchInventory",
  "ActionLogPage",
  "LocalAgentInstallState",
  "SidebarRepository",
  "SidebarMachine",
  "CodeSuggestion",
  "GitLabTokenState",
]);

function snapshot(type: ts.Type): boolean {
  if (type.isUnionOrIntersection()) return type.types.some(snapshot);
  if (type.aliasSymbol?.name === "Readonly" && type.aliasTypeArguments?.some(snapshot)) return true;
  if (checker.isArrayType(type)) {
    const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
    return !!element && snapshot(element);
  }
  return snapshots.has(type.getSymbol()?.name ?? "");
}
function nameOf(node: ts.Node): string {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) || ts.isComputedPropertyName(node)) {
    const key = ts.isElementAccessExpression(node) ? node.argumentExpression : node.expression;
    const type = checker.getTypeAtLocation(key);
    return type.isStringLiteral() ? type.value : nameOf(key);
  }
  return "";
}
// Command replies can have the same shape as a view. Hosts resumes interrupted
// checks and polls operation progress; these actions are not snapshot readers.
function command(node: ts.CallExpression, name: string) {
  if (["addRepository", "catch", "then", "finally", "resolve"].includes(name)) return true;
  if (!node.getSourceFile().fileName.endsWith("hosts-settings.tsx")) return false;
  const arg = node.arguments[0];
  return (
    !!arg &&
    ts.isObjectLiteralExpression(arg) &&
    arg.properties.some(
      (property) =>
        ts.isPropertyAssignment(property) &&
        nameOf(property.name) === "action" &&
        ["list", "locations", "progress", "cancel-trust"].includes(nameOf(property.initializer)),
    )
  );
}
function inspect(file: ts.SourceFile) {
  const path = relative(root, file.fileName).replaceAll("\\", "/");
  const allowed = { ...adapters[path] };
  const errors: string[] = [];
  function report(node: ts.Node, reason: string) {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    errors.push(`${path}:${String(line + 1)} ${reason}`);
  }
  function visit(node: ts.Node, hook = "") {
    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node) ||
      ts.isBindingElement(node)
    ) {
      const key = ts.isBindingElement(node) ? nameOf(node.propertyName ?? node.name) : nameOf(node);
      if (bridgeReads.has(key) && path !== "data/view-hooks.ts") {
        const owner = ts.isBindingElement(node) ? node.parent : node.expression;
        const type = checker.getNonNullableType(checker.getTypeAtLocation(owner));
        if (
          key === "subscribeView" ||
          type.getProperty("subscribeView") ||
          type.getSymbol()?.name === "DesktopApi"
        ) {
          const remaining = allowed[key] ?? 0;
          if (remaining <= 0) report(node, `preload ${key} outside query layer`);
          else allowed[key] = remaining - 1;
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const symbol = ts.isIdentifier(expr) ? checker.getSymbolAtLocation(expr) : undefined;
      const name =
        symbol && symbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(symbol).name
          : nameOf(expr);
      if (name === "useState" || name === "useEffect" || name === "useLayoutEffect") {
        hook = name;
        if (name === "useState") {
          const state = checker.getTypeAtLocation(node).getProperty("0");
          // The board reserves local startup placeholders before a terminal exists.
          const reservation =
            path === "board/board-view.tsx" &&
            ts.isVariableDeclaration(node.parent) &&
            ts.isArrayBindingPattern(node.parent.name) &&
            node.parent.name.elements[0]?.getText(file) === "startingRows";
          // An indexed projection such as fonts has no named element type.
          const explicit = node.typeArguments?.[0];
          const projection =
            explicit &&
            ts.isIndexedAccessTypeNode(explicit) &&
            checker.getTypeAtLocation(explicit.objectType).getSymbol()?.name === "DataViews";
          if (
            !reservation &&
            (projection || (state && snapshot(checker.getTypeOfSymbolAtLocation(state, node))))
          )
            report(node, "useState holds main data");
        }
      } else if (hook && !command(node, name)) {
        const result = checker.getTypeAtLocation(node);
        const value = checker.getAwaitedType(result);
        if (
          value &&
          value !== result &&
          (snapshot(value) ||
            (name === "listTerminalFonts" && node.arguments[0]?.kind !== ts.SyntaxKind.TrueKeyword))
        )
          report(node, `${hook} reads main data`);
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child, hook);
    });
  }
  visit(file);
  for (const [key, count] of Object.entries(allowed)) {
    if (count) errors.push(`${path} reduce legacy allowance for ${key} by ${String(count)}`);
  }
  return errors;
}
test("only query hooks read preload data and React state stays local", () => {
  const files = program.getSourceFiles().filter((file) => {
    const path = relative(root, file.fileName).replaceAll("\\", "/");
    return (
      !file.isDeclarationFile &&
      !path.startsWith("../") &&
      !path.includes("node_modules") &&
      resolve(file.fileName) !== probe
    );
  });
  expect(files.some((file) => file.fileName.endsWith("board-view.tsx"))).toBe(true);
  expect(files.flatMap(inspect)).toEqual([]);
});
test("policy catches direct, destructured and indexed bridge access, aliased effects and inferred snapshots", () => {
  const example = program.getSourceFile(probe);
  if (!example) throw new Error("Missing policy examples");
  expect(inspect(example).map((issue) => issue.split(" ").slice(1).join(" "))).toEqual([
    ...Array<string>(4).fill("preload subscribeView outside query layer"),
    "preload setupState outside query layer",
    "useState holds main data",
    "useState holds main data",
    "useState holds main data",
    "useState holds main data",
    "useEffect reads main data",
  ]);
});
