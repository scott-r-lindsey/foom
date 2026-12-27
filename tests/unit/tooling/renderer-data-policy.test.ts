import { join, relative, resolve } from "node:path";
import ts from "typescript";
import type { DesktopApi } from "../../../src/shared/desktop";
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
import type { SetupApi } from "../shared/setup";
import type { SettingsReader } from "./settings-source.d";
declare const reader: SettingsReader;
declare const initial: DataViews["settings"];
const api = window.desktop;
api.subscribeView("settings", {}, () => {}); // expect preload subscribeView outside query layer
const { subscribeView: subscribe } = api; // expect preload subscribeView outside query layer
api["subscribeView"]; // expect preload subscribeView outside query layer
const key = "subscribeView";
api[key]; // expect preload subscribeView outside query layer
void api.setupState(); // expect preload setupState outside query layer
void window.desktop.codeSuggestions(); // expect preload codeSuggestions outside query layer
void window.desktop.gitLabTokenState("example.org"); // expect preload gitLabTokenState outside query layer
void window.desktop.localAgentInstall(); // expect preload localAgentInstall outside query layer
void window.desktop.localAgentInstall(undefined); // expect preload localAgentInstall outside query layer
void window.desktop.localAgentInstall("claude");
const setup: SetupApi = window.desktop;
void setup.setupState(); // expect preload setupState outside query layer
void setup.localAgentInstall(undefined); // expect preload localAgentInstall outside query layer
void setup.localAgentInstall("claude");
const picked: Pick<SetupApi, "setupState"> = window.desktop;
void picked.setupState(); // expect preload setupState outside query layer
const local = { setupState: () => false };
local.setupState();
let sub: typeof subscribe;
({subscribeView:sub}=window.desktop); // expect preload subscribeView outside query layer
({desktop: {subscribeView: sub}} = window); // expect preload subscribeView outside query layer
let read: SetupApi["setupState"];
([{desktop: {setupState: read}}] = [window]); // expect preload setupState outside query layer
let localRead: () => boolean;
({desktop: {setupState: localRead}} = {desktop: local});
sub("settings", {}, () => {});
void window.desktop.sounds.list(); // expect preload sounds.list outside query layer
remember<DataViews["settings"]>(); // expect useState holds main data
remember<Record<"current", DataViews["settings"]>>(); // expect useState holds main data
type Stored = Record<"current", DataViews["settings"]>;
remember<Stored>(); // expect useState holds main data
remember<{fonts: DataViews["fonts"]}>(); // expect useState holds main data
remember<DataViews["fonts"][number]>("monospace");
remember<Record<"current", string>>();
remember<{fonts: readonly string[]; load: () => DataViews["fonts"]}>();
remember(() => initial); // expect useState holds main data
remember<DataViews["fonts"]>(); // expect useState holds main data
remember<Readonly<DataViews["settings"]>>(); // expect useState holds main data
effect(() => { void reader.state(); }, []); // expect useEffect reads main data
const load = () => { void reader.state(); }; // expect useEffect reads main data
effect(load, []);
function refresh() { void reader.state(); } // expect useEffect reads main data
effect(refresh, []);
const indirect = () => { void reader.state(); }; // expect useEffect reads main data
effect(() => indirect(), []);
const wrapped = () => { void reader.state(); }; // expect useEffect reads main data
effect((wrapped), []);
function first() { second(); }
function second() { first(); void reader.state(); } // expect useEffect reads main data
effect((first satisfies () => void), []);
remember({current: initial}); // expect useState holds main data
remember<ReadonlyMap<string, DataViews["settings"]>>(); // expect useState holds main data
remember({draft: initial}); // expect useState holds main data
remember({sounds: initial.settings.sound}); // expect useState holds main data
interface Linked { next?: Linked; payload?: {current: DataViews["settings"]} }
remember<Linked>(); // expect useState holds main data
interface Local { next?: Local; label: string }
remember<Local>();
remember(false);
`;
host.getSourceFile = (name, ...args) =>
  resolve(name) === probe
    ? ts.createSourceFile(name, examples, ts.ScriptTarget.Latest, true)
    : source(name, ...args);
const program = ts.createProgram([...config.fileNames, probe], config.options, host);
const checker = program.getTypeChecker();

// Inventory capabilities independently of how many adapters still use them.
// In particular a new reader starts with zero permitted uses.
const bridgeReads = new Set<string>([
  "subscribeView",
  "setupState",
  "environmentState",
  "configStatus",
  "checkReadiness",
  "listTerminalFonts",
  "listThemes",
  "codeSuggestions",
  "gitLabTokenState",
  "localAgentInstall",
  "scanAgents",
  "workspace",
  "sidebarInventory",
  "panelFacts",
  "branches",
  "worktrees",
  "actionLog",
  "hosts",
] satisfies (keyof DesktopApi)[]);

// These typed adapters still implement sample fallbacks, imperative lifecycle
// and command checks. Freeze their legacy preload reads; no extra occurrences.
const adapters: Record<string, Record<string, number>> = {
  "board/live-board-source.ts": {
    workspace: 8,
    sidebarInventory: 2,
    panelFacts: 1,
    branches: 1,
    actionLog: 1,
  },
  "terminal/shell-controller.ts": { setupState: 1 },
  "sound/sound-controls.tsx": { "sounds.list": 1 },
  // These injected props share bridge declarations. Freeze only their query
  // loaders and the environment edit-conflict read, never a desktop access.
  "preflight/environment-settings.tsx": { "source.environmentState": 2 },
  "preflight/gitlab-token.tsx": { "api.gitLabTokenState": 1 },
  "preflight/setup-source.ts": {
    workspace: 4,
    setupState: 1,
    environmentState: 1,
    configStatus: 1,
    checkReadiness: 1,
    listTerminalFonts: 1,
    scanAgents: 2,
    codeSuggestions: 1,
    gitLabTokenState: 1,
    localAgentInstall: 2,
    hosts: 2,
  },
};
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
  "SoundSettings",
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

function isReference(type: ts.Type): type is ts.TypeReference {
  return (
    "objectFlags" in type &&
    typeof type.objectFlags === "number" &&
    !!(type.objectFlags & ts.ObjectFlags.Reference)
  );
}
function snapshot(type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  const contains = (child: ts.Type) => snapshot(child, seen);
  if (type.isUnionOrIntersection()) return type.types.some(contains);
  if (snapshots.has(type.getSymbol()?.name ?? "")) return true;
  if (!(type.flags & ts.TypeFlags.Object)) return false;
  if (type.aliasSymbol?.name === "Readonly" && type.aliasTypeArguments?.some(contains)) return true;
  if (
    isReference(type) &&
    ["Map", "ReadonlyMap", "Set", "ReadonlySet"].includes(type.getSymbol()?.name ?? "")
  ) {
    return checker.getTypeArguments(type).some(contains);
  }
  if (checker.isArrayType(type) || checker.isTupleType(type)) {
    const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
    return !!element && contains(element);
  }
  // Follow fields of local records, including inferred object literals. Avoid
  // walking DOM/React internals and functions that merely return snapshots.
  if (type.getCallSignatures().length) return false;
  if (checker.getIndexInfosOfType(type).some((index) => contains(index.type))) return true;
  return type.getProperties().some((property) => {
    const declaration = property.valueDeclaration ?? property.declarations?.[0];
    // Finite mapped types such as Record<"current", T> synthesize fields.
    if (!declaration) return contains(checker.getTypeOfSymbol(property));
    return (
      !program.isSourceFileDefaultLibrary(declaration.getSourceFile()) &&
      !program.isSourceFileFromExternalLibrary(declaration.getSourceFile()) &&
      contains(checker.getTypeOfSymbol(property))
    );
  });
}

function isPrimitive(type: ts.Type): boolean {
  if (type.isUnion()) return type.types.every(isPrimitive);
  const flags =
    ts.TypeFlags.StringLike |
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.ESSymbolLike |
    ts.TypeFlags.Null |
    ts.TypeFlags.Undefined;
  return !!(type.flags & flags);
}

// Projections like fonts resolve to ordinary string arrays. Preserve the
// explicit indexed access even inside containers, skipping callback signatures.
function hasProjection(node: ts.Node): boolean {
  if (ts.isFunctionLike(node)) return false;
  if (ts.isIndexedAccessTypeNode(node)) {
    if (checker.getTypeAtLocation(node.objectType).getSymbol()?.name === "DataViews") return true;
    // A selected scalar such as DataViews["fonts"][number] holds no catalog.
    if (isPrimitive(checker.getTypeAtLocation(node))) return false;
  }
  return !!ts.forEachChild(node, hasProjection);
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

// Assignment patterns use literal nodes. Follow only pattern positions back
// to the assignment root so ordinary object values are never treated as reads.
function assignmentPattern(node: ts.AssignmentPattern): boolean {
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent)) return assignmentPattern(parent.parent);
  if (ts.isArrayLiteralExpression(parent)) return assignmentPattern(parent);
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  );
}

function access(node: ts.Node) {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
    return { key: nameOf(node), owner: () => checker.getTypeAtLocation(node.expression) };
  if (ts.isBindingElement(node))
    return {
      key: nameOf(node.propertyName ?? node.name),
      owner: () => checker.getTypeAtLocation(node.parent),
    };
  if (
    (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
    assignmentPattern(node.parent)
  )
    return { key: nameOf(node.name), owner: () => checker.getTypeOfAssignmentPattern(node.parent) };
  return undefined;
}

function launchesInstaller(node: ts.CallExpression) {
  const id = node.arguments[0];
  return !!id && checker.isTypeAssignableTo(checker.getTypeAtLocation(id), checker.getStringType());
}

// Inherited members retain their original declarations. Pick creates synthetic
// symbols, so compare their roots with the actual bridge members.
const desktop = program
  .getSourceFile(resolve("src/shared/desktop.d.ts"))
  ?.statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === "DesktopApi",
  );
if (!desktop) throw new Error("Missing DesktopApi declaration");
const bridge = checker.getTypeAtLocation(desktop);
function bridgeMember(type: ts.Type, key: string) {
  const expected = bridge.getProperty(key);
  const member = type.getProperty(key);
  return (
    !!expected &&
    !!member &&
    checker
      .getRootSymbols(member)
      .some(
        (symbol) =>
          symbol === expected ||
          symbol.declarations?.some((decl) => expected.declarations?.includes(decl)),
      )
  );
}

function reader(node: ts.Node) {
  const target = access(node);
  if (!target) return undefined;
  const { key, owner } = target;
  if (key === "subscribeView") return key;
  if (!bridgeReads.has(key) && key !== "list") return undefined;
  const type = checker.getNonNullableType(owner());
  if (key === "list" && type.getSymbol()?.name === "SoundApi") return "sounds.list";
  if (!bridgeMember(type, key)) return undefined;
  // Only a definite agent ID dispatches an install. Omitted and potentially
  // undefined arguments are availability reads, including in setup adapters.
  if (
    key === "localAgentInstall" &&
    ts.isCallExpression(node.parent) &&
    node.parent.expression === node &&
    launchesInstaller(node.parent)
  )
    return undefined;
  return key;
}

function unwrap(node: ts.Node): ts.Node {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    node = node.expression;
  return node;
}

function callbackBody(node: ts.Node, seen = new Set<ts.Node>()): ts.Node | undefined {
  node = unwrap(node);
  if (seen.has(node)) return undefined;
  seen.add(node);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node))
    return node.body;
  if (ts.isIdentifier(node)) {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (!declaration || declaration.getSourceFile() !== node.getSourceFile()) return undefined;
    if (ts.isVariableDeclaration(declaration))
      return declaration.initializer && callbackBody(declaration.initializer, seen);
    if (ts.isFunctionDeclaration(declaration)) return declaration.body;
  }
  if (ts.isCallExpression(node) && nameOf(node.expression) === "useCallback" && node.arguments[0])
    return callbackBody(node.arguments[0], seen);
  return undefined;
}

// Command replies can have the same shape as a view. Hosts resumes interrupted
// checks and polls operation progress; these actions are not snapshot readers.
function command(node: ts.CallExpression, name: string) {
  if (name === "localAgentInstall" && launchesInstaller(node)) return true;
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
// Only the empty, explicitly typed edit buffers and local launch reservations
// may reuse a projection shape. Do not exempt arbitrary fields called "draft".
function localDraft(path: string, call: ts.CallExpression) {
  if (!ts.isVariableDeclaration(call.parent) || !ts.isArrayBindingPattern(call.parent.name))
    return false;
  const binding = call.parent.name.elements[0]?.getText();
  const initial = call.arguments[0]?.getText() ?? "";
  const type = call.typeArguments?.[0]?.getText();
  switch (path) {
    case "board/board-view.tsx":
      return binding === "startingRows" && type === "BoardRow[]" && initial === "[]";
    case "board/sidebar-controls.tsx":
      return binding === "draft" && type === "SettingsPatch" && initial === "{}";
    case "preflight/use-setup-state.ts":
      return (
        (binding === "soundDraft" && type === "SoundSettings" && initial === "") ||
        (binding === "edits" &&
          type === "readonly { patch: SettingsPatch; complete: boolean }[]" &&
          initial === "[]")
      );
    default:
      return false;
  }
}

function adapterKey(node: ts.Node, key: string) {
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const binding = checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
    if (binding && ts.isBindingElement(binding) && ts.isParameter(binding.parent.parent))
      return `${node.expression.text}.${key}`;
  }
  return key;
}

function rendererPath(file: ts.SourceFile) {
  return relative(root, file.fileName).replaceAll("\\", "/");
}

function inspect(file: ts.SourceFile) {
  const path = rendererPath(file);
  const allowed = { ...adapters[path] };
  const errors: string[] = [];
  function report(node: ts.Node, reason: string) {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    errors.push(`${path}:${String(line + 1)} ${reason}`);
  }
  const checked = new Set<ts.Node>();
  const accesses = new Set<ts.Node>();
  function follow(expression: ts.Node, hook: string) {
    const target = unwrap(expression);
    // Inline bodies are already visited by the normal child traversal.
    if (!ts.isIdentifier(target)) return;
    const body = callbackBody(target);
    if (!body || checked.has(body)) return;
    checked.add(body);
    visit(body, hook);
  }
  function visit(node: ts.Node, hook = "") {
    // Also visiting a named hook callback must not count its bridge reads twice.
    const key = reader(node);
    if (key && path !== "data/view-hooks.ts" && !accesses.has(node)) {
      accesses.add(node);
      const budget = adapterKey(node, key);
      const remaining = allowed[budget] ?? 0;
      if (remaining <= 0) report(node, `preload ${key} outside query layer`);
      else allowed[budget] = remaining - 1;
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
        const callback = node.arguments[0];
        if (callback) follow(callback, hook);
        if (name === "useState") {
          const state = checker.getTypeAtLocation(node).getProperty("0");
          const explicit = node.typeArguments?.[0];
          const projection = explicit && hasProjection(explicit);
          if (
            !localDraft(path, node) &&
            (projection || (state && snapshot(checker.getTypeOfSymbolAtLocation(state, node))))
          )
            report(node, "useState holds main data");
        }
      } else if (hook) {
        follow(expr, hook);
        if (!command(node, name)) {
          const result = checker.getTypeAtLocation(node);
          const value = checker.getAwaitedType(result);
          if (
            value &&
            value !== result &&
            (snapshot(value) ||
              (name === "listTerminalFonts" &&
                node.arguments[0]?.kind !== ts.SyntaxKind.TrueKeyword))
          )
            report(node, `${hook} reads main data`);
        }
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
// TypeScript resolves types lazily during inspection. Share the program but
// check each file independently so one case never accumulates the whole scan.
const files = program.getSourceFiles().filter((file) => {
  const path = rendererPath(file);
  return (
    !file.isDeclarationFile &&
    !path.startsWith("../") &&
    !path.includes("node_modules") &&
    resolve(file.fileName) !== probe
  );
});

test("the renderer policy includes the board view", () => {
  expect(files.some((file) => file.fileName.endsWith("board-view.tsx"))).toBe(true);
});

for (const file of files) {
  test(`only query hooks read preload data and React state stays local in ${rendererPath(file)}`, () => {
    expect(inspect(file)).toEqual([]);
  });
}

test("policy catches direct, destructured and indexed bridge access, aliased effects and inferred snapshots", () => {
  const example = program.getSourceFile(probe);
  if (!example) throw new Error("Missing policy examples");
  const expected = examples.split("\n").flatMap((line, index) => {
    const reason = line.split("// expect ")[1];
    return reason ? [`policy-example.tsx:${String(index + 1)} ${reason}`] : [];
  });
  expect(inspect(example)).toEqual(expected);
});
