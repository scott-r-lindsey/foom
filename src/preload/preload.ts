import type { SoundRequest } from "../shared/sound";
import type { SettingsSection } from "../shared/settings-window";

declare const FOOM_SETTINGS_PRELOAD: boolean;

import type { ThemeBitmapPaint } from "../shared/theme-bitmap";
import type { RepositoryRequirements } from "../shared/repository-requirements";
import type { DataView, DataViews, ViewParams, ViewSnapshot } from "../shared/data-views";
import type {
  BoardRead,
  BoardDecisions,
  BoardDecision,
  DecisionQuestion,
  BoardThreads,
  BoardMutation,
  MessagePost,
  MessageThread,
  BoardRepository,
} from "../shared/message-board";
import type {
  HostsState,
  HostSetupFailureReason,
  GitOriginEndpoint,
  HostResult,
  HostFacts,
  HostCheckTarget,
  RegisteredHost,
} from "../shared/registered-hosts.d";
import type {
  CodeScan,
  CodeSuggestion,
  FoundRepository,
  RepositoryUpdate,
  Settings,
  SetupState,
} from "../shared/setup";
import type { UpdateState } from "../shared/updates";
import type { ThemeCatalog, ThemeKind, ThemeReason } from "../shared/theme-file";
import type {
  InterfaceTheme,
  InterfaceThemeChoice,
  InterfaceAreaTheme,
  InterfaceGradient,
} from "../shared/interface-theme";
import type { TerminalTheme, TerminalThemeChoice } from "../shared/terminal-theme";
import type {
  SoundChoice,
  SoundChoices,
  SoundEntry,
  SoundKind,
  SoundRead,
  SoundSettings,
} from "../shared/sound";
import type {
  ConfigAgent,
  ConfigForge,
  ConfigPending,
  ConfigRejection,
  ConfigStatus,
} from "../shared/foom-config";
import type {
  AgentReport,
  OrchestrationEntry,
  OrchestrationView,
  PreviewSummary,
  SidebarInventory,
  SidebarChange,
  TerminalState,
  WorkspaceSnapshot,
  WorkspaceTerminal,
} from "../shared/workspace";
import type { BranchInventory, Repository, Worktree } from "../shared/worktrees";
import type { ExecutionPhase, ExecutionSnapshot, ExecutionTransition } from "../shared/execution";
import type { AttentionKind, VerdictState } from "../shared/evaluator";
import type { Handoff } from "../shared/handoff";
import type { ReviewFinding, ReviewReason, ReviewState, ReviewVerdict } from "../shared/review";
import type { PreviewOpenAction, PreviewPlacement, PreviewSnapshot } from "../shared/previews";
import type { BoardPullRequest } from "../shared/forge";
import type { CleanupItem, CleanupProgress, CleanupReason } from "../shared/cleanup";
import type { GitPanelFacts, HomeShellFacts } from "../shared/panel";
import type { AgentInstallation, AgentLaunched, HookHealthState } from "../shared/agents";
import type { AgentSetupState, AgentSetupStatus } from "../shared/agent-setup";
import type { AgyPluginStatus } from "../shared/agy-plugin";
import type { ActionLogEntry, ActionLogPage } from "../shared/action-log";
import type { EnvironmentCandidate, EnvironmentRow, EnvironmentState } from "../shared/environment";
import type { AppMenuEntry, CommandItem, ShortcutGroup, ShortcutRow } from "../shared/app-menu";
import type { ReadinessReport } from "../shared/readiness";
import type { WindowAudioState, WindowView, MoveContent, MovePlacement } from "../shared/windows";
import type { IpcRendererEvent } from "electron";
import type { DesktopApi, TerminalActivity } from "../shared/desktop";
import { isBoardCommand } from "../shared/board-commands";
import { contextBridge, ipcRenderer } from "electron";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
// Keep these checks inline: the sandboxed loader can require only Electron.
type Validator<T> = (value: unknown) => value is T;
// Composite validators also describe the fields that may cross the bridge.
const copies = new WeakMap<Validator<unknown>, (value: unknown) => unknown>();
function copying<T>(check: Validator<T>, copy: (value: unknown) => unknown): Validator<T> {
  copies.set(check, copy);
  return check;
}
function project(check: Validator<unknown>, value: unknown): unknown {
  const copy = copies.get(check);
  // An unregistered object validator must never forward its input unchanged.
  return copy ? copy(value) : value !== null && typeof value === "object" ? undefined : value;
}
const text: Validator<string> = (value): value is string => typeof value === "string";
const finite: Validator<number> = (value): value is number =>
  typeof value === "number" && Number.isFinite(value);
const boolean: Validator<boolean> = (value): value is boolean => typeof value === "boolean";
const absent: Validator<undefined> = (value): value is undefined => value === undefined;
const nil: Validator<null> = (value): value is null => value === null;
function literal<const T extends readonly (string | number | boolean | null | undefined)[]>(
  ...values: T
): Validator<T[number]> {
  return (value): value is T[number] => values.some((entry) => entry === value);
}
function either<T extends readonly Validator<unknown>[]>(
  ...checks: T
): Validator<T[number] extends Validator<infer U> ? U : never> {
  return copying(
    (value): value is T[number] extends Validator<infer U> ? U : never =>
      checks.some((check) => check(value)),
    (value) => {
      const check = checks.find((candidate) => candidate(value));
      return check ? project(check, value) : undefined;
    },
  );
}
function array<T>(check: Validator<T>, minimum = 0, maximum = Infinity): Validator<T[]> {
  return copying(
    (value): value is T[] =>
      Array.isArray(value) &&
      value.length >= minimum &&
      value.length <= maximum &&
      Array.from(value).every((entry: unknown) => check(entry)),
    (value) =>
      Array.isArray(value)
        ? Array.from(value, (entry: unknown) => project(check, entry))
        : undefined,
  );
}
function dictionary<T>(check: Validator<T>): Validator<Record<string, T>> {
  return copying(
    (value): value is Record<string, T> => object(value) && Object.values(value).every(check),
    (value) =>
      object(value)
        ? Object.fromEntries(
            Object.entries(value).map(([key, entry]) => [key, project(check, entry)]),
          )
        : undefined,
  );
}
// Require validators for optional fields too, so contract additions cannot be silently skipped.
type Contract<T> = { [K in keyof T]-?: Validator<T[K]> };
type Checked<T> = T extends Validator<infer U> ? U : never;
type Fields<T> = {
  [K in keyof T as undefined extends Checked<T[K]> ? never : K]: Checked<T[K]>;
} & {
  [K in keyof T as undefined extends Checked<T[K]> ? K : never]?: Exclude<Checked<T[K]>, undefined>;
};
function shape<T extends Record<string, Validator<unknown>>>(fields: T): Validator<Fields<T>> {
  return copying(
    (value): value is Fields<T> =>
      object(value) && Object.entries(fields).every(([key, check]) => check(value[key])),
    (value) =>
      object(value)
        ? Object.fromEntries(
            Object.entries(fields)
              .filter(([key]) => Object.hasOwn(value, key))
              .map(([key, check]) => [key, project(check, value[key])]),
          )
        : undefined,
  );
}
function both<A, B>(first: Validator<A>, second: Validator<B>): Validator<A & B> {
  return copying(
    (value): value is A & B => first(value) && second(value),
    (value) => {
      const left = project(first, value);
      const right = project(second, value);
      return object(left) && object(right)
        ? Object.fromEntries([...Object.entries(left), ...Object.entries(right)])
        : undefined;
    },
  );
}
// Mirrors userThemeIdPattern in the sandboxed preload.
const userThemeId: Validator<`user:${string}`> = (value): value is `user:${string}` =>
  typeof value === "string" &&
  /^user:(?!.*(?:[. ]|\.(?!json$)[jJ][sSſ][oO][nN])$)[\p{L}\p{N}_-][\p{L}\p{N} ._-]{0,99}$/u.test(
    value,
  );

const bytes: Validator<Uint8Array> = copying(
  (value): value is Uint8Array =>
    value instanceof Uint8Array && value.byteLength <= 8 * 1024 * 1024,
  (value) => (value instanceof Uint8Array ? Uint8Array.from(value) : undefined),
);
const count: Validator<number> = (value): value is number =>
  finite(value) && Number.isSafeInteger(value) && value >= 0;
const positiveCount: Validator<number> = (value): value is number => count(value) && value > 0;
const nonempty: Validator<string> = (value): value is string => text(value) && value.length > 0;
const color: Validator<string> = (value): value is string =>
  text(value) && /^#[a-f0-9]{6}$/iu.test(value);
function range(min: number, max: number, integer = false): Validator<number> {
  return (value): value is number =>
    finite(value) && value >= min && value <= max && (!integer || Number.isSafeInteger(value));
}
function partial<T extends Record<string, Validator<unknown>>>(
  fields: T,
): Validator<Partial<Fields<T>>> {
  return copying(
    (value): value is Partial<Fields<T>> =>
      object(value) &&
      Object.entries(fields).every(([key, check]) => value[key] === undefined || check(value[key])),
    (value) =>
      object(value)
        ? Object.fromEntries(
            Object.entries(fields)
              .filter(([key]) => Object.hasOwn(value, key))
              .map(([key, check]) => [key, project(check, value[key])]),
          )
        : undefined,
  );
}
const validUpdateState: Validator<UpdateState> = shape({
  status: literal("idle", "checking", "available", "downloaded", "error"),
  runningAgents: count,
  readyNotice: either(absent, literal(true)),
  installedVersion: either(
    absent,
    (value): value is string =>
      text(value) &&
      /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}(?:-nightly\.\d{8}\+[a-f0-9]{7})?$/.exec(
        value,
      )?.[0] === value,
  ),
} satisfies Contract<UpdateState>);

const interfaceColorFields = {
  bg: color,
  surface: color,
  line: color,
  ink: color,
  muted: color,
  accent: color,
  "accent-deep": color,
  attention: color,
  "attention-ink": color,
  done: color,
  "done-ink": color,
  failed: color,
  "failed-ink": color,
  hole: color,
  "space-ink": color,
  "badge-label-fill": color,
  "badge-label-ink": color,
  "badge-fill": color,
  "badge-ink": color,
  highlight: either(absent, color),
  "highlight-deep": either(absent, color),
};
// Theme extensions remain data: copy only validated scalar fields and stop tuples.
const validGradient: Validator<InterfaceGradient> = copying(
  (value): value is InterfaceGradient => {
    if (
      !object(value) ||
      !range(0, 359)(value["angle"]) ||
      !Array.isArray(value["stops"]) ||
      value["stops"].length < 2 ||
      value["stops"].length > 4
    )
      return false;
    let previous = -1;
    for (const stop of value["stops"]) {
      if (
        !Array.isArray(stop) ||
        stop.length !== 2 ||
        !color(stop[0]) ||
        !range(0, 100)(stop[1]) ||
        stop[1] <= previous
      )
        return false;
      previous = stop[1];
    }
    return true;
  },
  (value) =>
    validGradient(value)
      ? {
          angle: value.angle,
          stops: value.stops.map(([hex, percent]) => [hex, percent]),
        }
      : undefined,
);
function themeArea(allowGradient = false): Validator<InterfaceAreaTheme> {
  const fields = { ...interfaceColorFields, scrollbar: color, gradient: validGradient };
  const check = partial(fields);
  return copying(
    (value): value is InterfaceAreaTheme =>
      object(value) &&
      check(value) &&
      (value["gradient"] === undefined || (allowGradient && color(value["bg"]))),
    (value) => project(check, value),
  );
}
const bundledThemeId = literal(
  "machinist",
  "risograph",
  "sumi",
  "greenbar",
  "contour",
  "vectorscope",
  "bathysphere",
  "night-market",
  "clear-margin",
  "overture",
  "herbarium",
  "twill",
  "lido",
  "plinth",
  "counterpoise",
  "nightjar",
);
const companionPalette = either(
  userThemeId,
  literal("foom-dark", "foom-light", "solarized-dark", "solarized-light", "dracula"),
  bundledThemeId,
);
// Mirrors validSoundFile and the folder check in parseSoundChoice.
const soundFilename: Validator<string> = (value): value is string =>
  text(value) &&
  value.length <= 100 &&
  /^(?!(?:[cC][oO][nN]|[pP][rR][nN]|[aA][uU][xX]|[nN][uU][lL]|[cC][oO][mM][0-9]|[lL][pP][tT][0-9])\.)[\p{L}\p{N}_()][\p{L}\p{N} _().-]*\.(?:[oO][gG][gG]|[oO][pP][uU][sS]|[wW][aA][vV]|[fF][lL][aA][cC]|[mM][pP]3)$/u.test(
    value,
  );
const userThemeFolderId: Validator<`user:${string}`> = (value): value is `user:${string}` =>
  userThemeId(value) && !/\.json$/iu.test(value);
const validThemeSound = shape({ source: literal("builtin", "user"), file: soundFilename });
const validInterfaceTheme: Validator<InterfaceTheme> = shape({
  version: literal(1, 2),
  terminalPalette: either(absent, companionPalette),
  sounds: either(
    absent,
    partial({
      working: validThemeSound,
      done: validThemeSound,
      "needs-you": validThemeSound,
      refusal: validThemeSound,
    }),
  ),
  name: text,
  base: literal("light", "dark"),
  colors: shape(interfaceColorFields),
  areas: either(
    absent,
    shape({
      sidebar: either(absent, themeArea(true)),
      tiles: either(absent, themeArea()),
      panels: either(absent, themeArea(true)),
      dialogs: either(absent, themeArea()),
      menus: either(absent, themeArea()),
      titlebar: either(absent, themeArea(true)),
      "tile-headers": either(absent, themeArea(true)),
      board: either(absent, themeArea(true)),
      badges: either(absent, themeArea()),
      wordmark: either(absent, themeArea()),
      "dialog-headers": either(absent, themeArea(true)),
    }),
  ),
  type: either(
    absent,
    partial({
      family: literal(
        "geist",
        "geist-mono",
        "crimson-pro",
        "oswald",
        "chivo-mono",
        "system",
        "system-mono",
      ),
      scale: range(0.85, 1.25),
      weight: range(400, 600),
      "strong-weight": range(500, 800),
    }),
  ),
  states: either(
    absent,
    partial({ selected: color, hover: color, focus: color, scrollbar: color }),
  ),
  shape: either(
    absent,
    partial({
      radius: range(0, 12),
      "panel-radius": range(0, 16),
      border: range(0, 2),
      shadow: range(0, 1),
      bevel: range(0, 2, true),
    }),
  ),
} satisfies Contract<InterfaceTheme>);

const validTerminalTheme: Validator<TerminalTheme> = shape({
  foreground: color,
  background: color,
  cursor: color,
  selectionBackground: color,
  black: color,
  red: color,
  green: color,
  yellow: color,
  blue: color,
  magenta: color,
  cyan: color,
  white: color,
  brightBlack: color,
  brightRed: color,
  brightGreen: color,
  brightYellow: color,
  brightBlue: color,
  brightMagenta: color,
  brightCyan: color,
  brightWhite: color,
} satisfies Contract<TerminalTheme>);

const validThemeReason: Validator<ThemeReason> = literal(
  "malformed-json",
  "unknown-key",
  "missing-key",
  "not-a-color",
  "attention-distinctness",
  "color-distance",
  "base-luminance",
  "hole-color",
  "contrast",
  "gradient-not-allowed",
  "reserved-color",
  "too-large",
  "unsafe-file",
  "too-many-files",
  "too-many-themes",
  "theme-folder-required",
  "invalid-value",
  "unreadable",
  "image-unavailable",
  "image-format",
  "image-status-color",
  "image-contrast",
  "legacy-image-slot",
);

const validThemeKind: Validator<ThemeKind> = literal("theme", "terminal-theme");

const sha256: Validator<string> = (value): value is string =>
  text(value) && /^[a-f0-9]{64}$/u.test(value);

const bitmapPaint = shape({
  id: sha256,
  opacity: range(0.05, 0.6),
  blend: literal("normal", "multiply", "screen"),
  fit: literal("cover", "contain", "tile", "none"),
  size: either(absent, range(5, 100)),
  anchor: literal(
    "center",
    "top",
    "bottom",
    "left",
    "right",
    "top-left",
    "top-right",
    "bottom-left",
    "bottom-right",
  ),
} satisfies Contract<ThemeBitmapPaint>);

const validBitmapPaint: Validator<ThemeBitmapPaint> = copying(
  (value): value is ThemeBitmapPaint =>
    bitmapPaint(value) && (value.size === undefined || value.fit === "none"),
  (value) => project(bitmapPaint, value),
);

// Keep this bound in sync with themeBitmapSlotLimit without importing runtime code.
const validBitmapSlot = array(validBitmapPaint, 1, 8);

const validThemeCatalog: Validator<ThemeCatalog> = shape({
  activeInterfaceTheme: either(absent, userThemeFolderId),
  activeBitmaps: either(
    absent,
    shape({
      theme: either(userThemeId, bundledThemeId),
      slots: partial({
        empty: validBitmapSlot,
        sidebar: validBitmapSlot,
        "tile-header": validBitmapSlot,
      }),
    }),
  ),
  interface: array(
    shape({
      id: userThemeFolderId,
      theme: validInterfaceTheme,
      digest: either(absent, text),
      warningCount: either(
        absent,
        (value): value is number => finite(value) && Number.isSafeInteger(value) && value > 0,
      ),
    }),
  ),
  terminal: array(
    shape({
      id: userThemeId,
      name: text,
      theme: validTerminalTheme,
    }),
  ),
  errors: array(
    shape({
      severity: either(absent, literal("error", "warning")),
      file: text,
      fileId: either(
        absent,
        (value): value is string =>
          text(value) && /^(?:active|0|[1-9][0-9]{0,2})(?:-(?:0|[1-9][0-9]?))?$/u.test(value),
      ),
      folder: either(absent, literal(true)),
      path: text,
      reason: validThemeReason,
      detail: either(absent, text),
      kind: validThemeKind,
    }),
  ),
} satisfies Contract<ThemeCatalog>);

const validInterfaceThemeChoice: Validator<InterfaceThemeChoice> = either(
  userThemeId,
  validInterfaceTheme,
  literal("follow"),
  literal("eclipse-light"),
  literal("eclipse-dark"),
  literal("high-contrast"),
  literal("deep-field"),
  literal("moonlight"),
  literal("graphite"),
  literal("midnight-indigo"),
  bundledThemeId,
);

const validTerminalThemeChoice: Validator<TerminalThemeChoice> = either(
  userThemeId,
  validTerminalTheme,
  literal("follow"),
  literal("foom-dark"),
  literal("foom-light"),
  literal("solarized-dark"),
  literal("solarized-light"),
  literal("dracula"),
  bundledThemeId,
);

const validSoundChoice: Validator<SoundChoice> = shape({
  source: either(literal("builtin", "user"), userThemeFolderId),
  file: soundFilename,
} satisfies Contract<SoundChoice>);

const validSoundChoices: Validator<SoundChoices> = shape({
  done: validSoundChoice,
  working: validSoundChoice,
  "needs-you": validSoundChoice,
  refusal: validSoundChoice,
} satisfies Contract<SoundChoices>);

const validSoundSettings: Validator<SoundSettings> = shape({
  choices: validSoundChoices,
  volume: range(0, 1),
  muted: boolean,
  working: boolean,
  workingVolume: range(0, 1),
  alerts: boolean,
  alertVolume: range(0, 1),
} satisfies Contract<SoundSettings>);

const hostAlias: Validator<string> = (value): value is string =>
  typeof value === "string" &&
  value.length <= 253 &&
  !/\p{Cc}/u.test(value) &&
  /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(value);
const hostFolder: Validator<string> = (value): value is string =>
  typeof value === "string" &&
  value.length <= 4096 &&
  value.startsWith("/") &&
  !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value) &&
  !value.split("/").some((part) => part === "." || part === "..");
const hostRequestedFolder: Validator<string> = (value): value is string =>
  typeof value === "string" &&
  value.length <= 4096 &&
  !value.endsWith("/") &&
  !value.includes("//") &&
  (value.startsWith("~/") ? hostFolder(value.slice(1)) : hostFolder(value));
const hostVersion: Validator<string> = (value): value is string =>
  typeof value === "string" &&
  !/\p{Cc}/u.test(value) &&
  /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/u.test(value) &&
  value.length <= 128;
const hostAgentId: Validator<string> = (value): value is string =>
  typeof value === "string" && !/\p{Cc}/u.test(value) && /^[a-z][a-z0-9-]{0,63}$/u.test(value);
// Match the stored nickname rules in shared/registered-hosts.ts. The sandboxed
// bridge validates replies inline and leaves nickname writes to main.
const nicknameGraphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
const nicknameEmoji = new RegExp(
  String.raw`^(?:\p{Basic_Emoji}|\p{Emoji_Keycap_Sequence}|\p{RGI_Emoji_ZWJ_Sequence})$`,
  "v",
);
const hostNickname: Validator<string> = (value): value is string => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1024 ||
    value !== value.trim() ||
    (value.includes("  ") && !(value.length <= 40 && /^[\p{L}\p{N} ._-]+$/u.test(value)))
  )
    return false;
  let count = 0;
  for (const { segment } of nicknameGraphemes.segment(value)) {
    if (++count > 40) return false;
    if (
      /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]+$/u.test(segment) &&
      !/[\p{Default_Ignorable_Code_Point}\u2800]/u.test(segment)
    )
      continue;
    if (!nicknameEmoji.test(segment)) return false;
  }
  return true;
};
const validHostFailure = literal(
  "unreachable",
  "host-key-unknown",
  "host-key-changed",
  "login-rejected",
  "version-mismatch",
  "provider-invalid",
  "configuration-changed",
  "invalid-reply",
  "cancelled",
  "unsupported",
  "facts-unavailable",
  "libc-too-old",
  "libc-unsupported",
  "artifact-unavailable",
  "folder-missing",
  "folder-refused",
  "unsafe-folder",
  "origin-unavailable",
  "origin-auth",
  "origin-host-key",
  "origin-unreachable",
  "timed-out",
  "checkout-invalid",
  "clone-failed",
  "checkout-refused",
);
const validHostCheck = either(
  shape({ state: literal("pass", "not-checked") }),
  shape({ state: literal("fail"), reason: validHostFailure }),
);
const validHostConnection = shape({
  ssh: validHostCheck,
  platform: validHostCheck,
  artifact: validHostCheck,
});
const requirementsLabel: Validator<string> = (value): value is string =>
  typeof value === "string" &&
  value.length <= 253 &&
  value.trim().length > 0 &&
  !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
const requirementsDate = range(0, 8_640_000_000_000_000, true);
const validRepositoryRequirements = either(
  nil,
  shape({
    markdown: (value): value is string =>
      typeof value === "string" &&
      value.length <= 16384 &&
      new TextEncoder().encode(value).length <= 16384 &&
      value.trim().length > 0 &&
      !/[^\P{Cc}\t\r\n]|[\p{Cf}\p{Cs}]/u.test(value),
    revision: (value): value is string =>
      typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value),
    agent: requirementsLabel,
    host: requirementsLabel,
    recordedAt: requirementsDate,
    editedAt: either(absent, requirementsDate),
  } satisfies Contract<RepositoryRequirements>),
);
const hostFactsShape = shape({
  folder: either(absent, validHostCheck),
  codeFolder: hostFolder,
  version: hostVersion,
  sessions: count,
  cores: count,
  load: array(range(0, Number.MAX_SAFE_INTEGER)),
  memoryTotal: count,
  memoryAvailable: count,
  agents: array(
    shape({
      id: hostAgentId,
      state: literal("ready", "missing", "unable"),
      details: either(
        absent,
        shape({
          path: hostFolder,
          version: (value): value is string =>
            typeof value === "string" && value.length <= 128 && !/[\p{Cc}\p{Cf}]/u.test(value),
          capabilities: array(literal("Hooks", "MCP", "Resume", "Inline")),
          plugin: either(absent, literal("present", "not-installed", "unavailable")),
        }),
      ),
      codexApprovals: either(absent, literal("may-prompt", "disabled", "unknown")),
      signIn: either(absent, literal("signed-in", "signed-out", "unknown")),
    }),
  ),
  requirements: either(
    absent,
    shape({
      distro: literal("debian", "rhel", "arch", "darwin", "unknown"),
      libc: literal("supported", "too-old", "unsupported"),
      packageManager: literal("apt", "dnf", "pacman", "brew", "none"),
      mac: either(
        absent,
        shape({ commandLineTools: boolean, staysAwake: boolean, protectedFolder: boolean }),
      ),
    }),
  ),
  tools: either(
    absent,
    array(
      shape({
        id: literal("git", "gh"),
        state: literal("ready", "missing", "unable"),
        signIn: literal("signed-in", "signed-out", "unknown"),
      }),
    ),
  ),
} satisfies Contract<HostFacts>);
const validHostFacts: Validator<HostFacts> = copying(
  (value): value is HostFacts =>
    hostFactsShape(value) &&
    value.load.length === 3 &&
    value.memoryAvailable <= value.memoryTotal &&
    value.agents.length <= 100 &&
    value.agents.every(
      (agent) =>
        (!agent.details || agent.details.capabilities.length <= 4) &&
        (agent.codexApprovals === undefined || agent.id === "codex"),
    ),
  (value) => project(hostFactsShape, value),
);
const validHostResult: Validator<HostResult> = either(
  shape({
    ok: literal(false),
    connection: either(absent, validHostConnection),
    reason: validHostFailure,
  }),
  shape({
    ok: literal(true),
    connection: either(absent, validHostConnection),
    facts: validHostFacts,
    checkout: either(
      absent,
      shape({ path: hostFolder, state: literal("clean", "changed", "absent") }),
    ),
  }),
);
const gitOriginEndpointFields = {
  host: (value): value is string =>
    typeof value === "string" && /^[a-z0-9][a-z0-9.-]{0,2047}$/u.test(value),
  protocol: literal("ssh", "https"),
  port: either(nil, range(0, 99999, true)),
} satisfies Contract<GitOriginEndpoint>;
const optionalGitOriginEndpoint = either(absent, shape(gitOriginEndpointFields));
const hostPreflightFields = {
  ssh: validHostCheck,
  platform: validHostCheck,
  artifact: validHostCheck,
  result: validHostResult,
  repositories: array(
    shape({
      repository: text,
      origin: validHostCheck,
      originEndpoint: optionalGitOriginEndpoint,
      checkout: validHostResult,
    }),
  ),
};
const validHostPreflight = shape({ ...hostPreflightFields, sshRevision: either(absent, count) });
const validLiveHostPreflight = shape({ ...hostPreflightFields, sshRevision: count });
const validHostObservation = shape({
  lastAgents: either(
    absent,
    shape({ checkedAt: range(0, 8640000000000000, true), result: validHostResult }),
  ),
  checkedAt: range(0, 8640000000000000, true),
  preflight: validHostPreflight,
  foreignSessions: either(absent, count),
  foreignWorktrees: either(absent, count),
});
const validRegisteredHost: Validator<RegisteredHost> = shape({
  host: hostAlias,
  nickname: either(absent, hostNickname),
  codeFolder: hostRequestedFolder,
  observation: either(absent, validHostObservation),
} satisfies Contract<RegisteredHost>);
const validHostCheckTarget: Validator<HostCheckTarget> = either(
  shape({ kind: literal("ssh", "platform", "artifact", "folder", "command-line-tools", "power") }),
  shape({ kind: literal("tool", "sign-in"), tool: hostAgentId }),
  shape({ kind: literal("origin", "checkout"), repository: text }),
);
type HostInventoryState = Omit<HostsState, "setupAgentFailure">;
const validHostsState: Validator<HostInventoryState> = shape({
  viewRevision: either(absent, count),
  gitOrigins: either(absent, array(shape({ repository: text, ...gitOriginEndpointFields }))),
  progress: either(
    absent,
    array(
      shape({
        host: hostAlias,
        phase: literal("inspect", "origin", "checkout"),
        repository: either(absent, text),
        result: either(absent, validHostResult),
        repositories: array(
          shape({
            repository: text,
            origin: either(absent, validHostCheck),
            originEndpoint: optionalGitOriginEndpoint,
            checkout: either(absent, validHostResult),
          }),
        ),
      }),
    ),
  ),
  preflight: either(absent, validLiveHostPreflight),
  preflightSaveFailed: either(absent, literal(true)),
  recipeSession: either(absent, (value): value is string => nonempty(value) && value.length <= 200),
  recipeFailure: either(absent, literal("recipe-unavailable", "host-update-required")),
  hosts: array(
    shape({
      registrationId: (value): value is string =>
        typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value),
      setupAgent: either(
        absent,
        shape({
          id: (value): value is string => nonempty(value) && value.length <= 200,
          name: nonempty,
        }),
      ),
      host: hostAlias,
      nickname: either(absent, hostNickname),
      codeFolder: hostRequestedFolder,
      observation: either(absent, validHostObservation),
      checklist: either(
        absent,
        shape({ preflight: validLiveHostPreflight, saveFailed: either(absent, literal(true)) }),
      ),
      rowFailures: either(
        absent,
        array(
          shape({
            target: validHostCheckTarget,
            reason: literal("save-failed", "check-failed"),
          }),
        ),
      ),
      result: either(absent, validHostResult),
      factsRefreshFailure: either(absent, validHostFailure),
      hostKeyTrustFailure: either(
        absent,
        literal(
          "trust-not-eligible",
          "invalid-alias",
          "ssh-config-failed",
          "ssh-config-invalid",
          "socket-path-too-long",
          "askpass-prompt-rejected",
          "prompt-host-mismatch",
          "ssh-exited-without-prompt",
          "trust-timeout",
          "ssh-start-failed",
          "dialog-unavailable",
          "trust-unavailable",
        ),
      ),
      hostKeyTrust: either(absent, literal("askpass", "manual")),
      recipes: either(
        absent,
        array(
          shape({
            tool: hostAgentId,
            install: boolean,
            signIn: boolean,
            pluginInstall: either(absent, boolean),
            installReason: either(absent, literal("recipe-unavailable")),
          }),
        ),
      ),
      foreignSessions: either(absent, count),
      foreignWorktrees: either(absent, count),
    }),
  ),
  remoteHostsAvailable: either(absent, boolean),
  locations: array(shape({ repository: text, host: hostAlias, result: validHostResult })),
  result: either(absent, validHostResult),
} satisfies Contract<HostInventoryState>);

const hostSetupFailureReason: Validator<HostSetupFailureReason> = literal(
  "setup-unavailable",
  "setup-cancelled",
  "setup-running",
  "host-changed",
  "repositories-changed",
  "origin-unavailable",
  "brief-too-long",
  "host-key-unknown",
  "host-key-changed",
  "ssh-login-rejected",
  "ssh-unreachable",
  "agent-disabled",
  "agent-missing",
  "agent-prompt-unsupported",
  "agent-discovery-failed",
  "agent-provider-changed",
  "agent-arguments-invalid",
  "agent-launch-too-large",
  "agent-permission-conflict",
  "agent-permission-unavailable",
  "agent-permission-acknowledgement",
  "agent-permission-changed",
  "agent-environment-conflict",
  "agent-bypass-cancelled",
  "agent-hooks-conflict",
  "launch-failed",
);
const validHostSetupReply = both(
  validHostsState,
  shape({ setupAgentFailure: either(absent, hostSetupFailureReason) }),
);

const validAgentPermissionLevel = literal("ask", "workspace", "full");
const validSettings: Validator<Settings> = shape({
  registeredHosts: either(absent, array(validRegisteredHost)),
  setupComplete: boolean,
  checkForUpdates: boolean,
  agyPluginOfferAnswered: boolean,
  hooks: boolean,
  agentHooks: either(absent, dictionary(boolean)),
  restoreSessions: boolean,
  persistentShells: either(absent, boolean),
  localHostAvailable: either(absent, boolean),
  showNewChildren: literal("always", "never", "orchestrator"),
  closeFinishedAgents: boolean,
  wakeOrchestrator: boolean,
  wakeIntervalMinutes: range(1, 1440, true),
  concurrentChildren: range(1, 16, true),
  reviewRounds: range(1, 10, true),
  defaultAgent: either(nil, text),
  recentRepositoryDays: range(1, 365, true),
  unreadChildMinutes: range(0, 1440, true),
  autoRemoveMergedWorktrees: boolean,
  showPullRequests: either(absent, boolean),
  showNestedRepositoryNames: boolean,
  middleClickPaste: boolean,
  copyOnSelect: boolean,
  terminalClipboardWrites: boolean,
  forges: dictionary(boolean),
  forgeHosts: dictionary(text),
  githubTransports: dictionary(literal("auto", "native", "cli")),
  gitlabTransports: dictionary(literal("auto", "native", "cli")),
  agents: dictionary(boolean),
  agentArguments: dictionary(array(text)),
  agentPermissions: either(
    absent,
    dictionary(
      dictionary(
        either(nil, shape({ level: validAgentPermissionLevel, identity: either(absent, text) })),
      ),
    ),
  ),
  agentBypassAcknowledged: dictionary(boolean),
  agentBypassIdentities: either(absent, dictionary(text)),
  worktreeLocation: literal("root", "adjacent"),
  panelColor: literal("vivid", "subtle", "plain"),
  interfaceTheme: validInterfaceThemeChoice,
  interfaceScale: literal(80, 90, 100, 110, 120, 130, 140, 150, 175, 200, 250, 300),
  terminalFontSize: range(10, 32, true),
  terminalFont: text,
  terminalTheme: validTerminalThemeChoice,
  terminalCursorStyle: literal("block", "bar", "underline"),
  terminalCursorBlink: boolean,
  sound: validSoundSettings,
  codeFolder: either(nil, text),
} satisfies Contract<Settings>);

const validSetupState: Validator<SetupState> = shape({
  updates: either(absent, validUpdateState),
  themes: either(absent, validThemeCatalog),
  settings: validSettings,
  worktreeRoot: text,
} satisfies Contract<SetupState>);

const validConfigForge: Validator<ConfigForge> = shape({
  id: nonempty,
  name: text,
  badge: text,
  executables: array(text),
  file: either(absent, text),
  reason: either(absent, text),
} satisfies Contract<ConfigForge>);

const validConfigAgent: Validator<ConfigAgent> = shape({
  id: nonempty,
  name: text,
  mark: text,
  command: text,
  file: text,
  state: literal("rejected"),
  reason: either(absent, text),
} satisfies Contract<ConfigAgent>);

const validConfigPending: Validator<ConfigPending> = shape({
  id: nonempty,
  action: text,
  file: text,
  detail: text,
} satisfies Contract<ConfigPending>);

const validConfigRejection: Validator<ConfigRejection> = shape({
  fileId: either(absent, sha256),
  file: text,
  reason: text,
} satisfies Contract<ConfigRejection>);

const validConfigStatus: Validator<ConfigStatus> = shape({
  forgePlugins: either(absent, array(validConfigForge)),
  agentPlugins: either(absent, array(validConfigAgent)),
  folder: text,
  available: boolean,
  pending: either(nil, validConfigPending),
  rejected: array(validConfigRejection),
  error: either(absent, text),
  notice: either(absent, text),
} satisfies Contract<ConfigStatus>);

const validRepository: Validator<Repository> = shape({
  path: text,
  name: text,
} satisfies Contract<Repository>);

const validExecutionPhase: Validator<ExecutionPhase> = literal(
  "idle",
  "working",
  "starting",
  "blocked",
  "exited",
);

const validExecutionSnapshot: Validator<ExecutionSnapshot> = shape({
  terminalId: (value): value is string => nonempty(value) && value.length <= 200,
  launch: count,
  revision: count,
  turn: count,
  phase: validExecutionPhase,
} satisfies Contract<ExecutionSnapshot>);

const validAttentionKind: Validator<AttentionKind> = literal(
  "question",
  "permission",
  "credential",
  "provider",
  "unknown",
);

const validVerdictState: Validator<VerdictState> = literal(
  "done",
  "failed",
  "working",
  "needs_input",
  "quiet_ok",
);

const validTerminalState: Validator<TerminalState> = shape({
  waitingOn: either(absent, count),
  outputRevision: either(absent, count),
  inputRevision: either(absent, count),
  execution: either(absent, validExecutionSnapshot),
  attentionKind: either(absent, validAttentionKind),
  id: nonempty,
  verdictId: either(nil, text),
  state: validVerdictState,
  reason: text,
  signal: text,
  confidence: range(0, 1),
  timestamp: finite,
} satisfies Contract<TerminalState>);

const validOrchestrationEntry: Validator<OrchestrationEntry> = shape({
  id: nonempty,
  action: literal(
    "create_worktree",
    "launch",
    "stop",
    "close",
    "remove_worktree",
    "prompt",
    "wake",
    "send_keys",
    "board_post",
    "board_resolve",
    "reply",
    "take_over",
  ),
  label: text,
  status: literal(
    "failed",
    "pending_confirmation",
    "running",
    "succeeded",
    "declined",
    "cancelled",
    "indeterminate",
  ),
  at: finite,
} satisfies Contract<OrchestrationEntry>);

const validOrchestrationView: Validator<OrchestrationView> = either(
  shape({
    role: literal("orchestrator"),
    active: boolean,
    restoreOnResume: either(absent, literal(true)),
    children: count,
    history: array(validOrchestrationEntry),
  }),
  shape({
    role: literal("child"),
    parentId: text,
    takenOver: boolean,
  }),
);

const validReviewFinding: Validator<ReviewFinding> = shape({
  file: text,
  line: positiveCount,
  summary: text,
  scenario: text,
} satisfies Contract<ReviewFinding>);

const validReviewVerdict: Validator<ReviewVerdict> = either(
  shape({
    verdict: literal("clean"),
  }),
  shape({
    verdict: literal("findings"),
    findings: array(validReviewFinding),
  }),
);

const validHandoff: Validator<Handoff> = shape({
  seq: count,
  status: literal("done", "failed", "blocked"),
  summary: text,
  links: array(text),
  timestamp: text,
  review: either(absent, validReviewVerdict),
} satisfies Contract<Handoff>);

const validReviewReason: Validator<ReviewReason> = literal(
  "round cap",
  "author blocked",
  "author failed",
  "reviewer blocked",
  "reviewer failed",
  "missing handoff",
  "missing verdict",
  "exit not observed",
  "checks not green",
  "worktree changed",
  "launch failed",
  "bypass_default",
  "resume unavailable",
  "stopped",
  "restored",
);

const validSelectionToken: Validator<string> = (value): value is string =>
  typeof value === "string" &&
  value.trim() === value &&
  /^[A-Za-z0-9._:/][A-Za-z0-9._:/-]{0,63}$/u.test(value);

const validReviewState: Validator<ReviewState> = shape({
  implicit: either(absent, literal(true)),
  lastVerdict: either(absent, validReviewVerdict),
  lastVerdictRound: either(absent, positiveCount),
  pullRequest: either(absent, positiveCount),
  model: either(absent, validSelectionToken),
  effort: either(absent, validSelectionToken),
  authorId: text,
  round: count,
  phase: literal("clean", "building", "reviewing", "fixing", "waiting-on-parent", "escalated"),
  reason: either(absent, validReviewReason),
  waiting: either(absent, boolean),
  rounds: count,
  agent: text,
  postFindings: boolean,
  focus: either(
    absent,
    (value): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      new TextEncoder().encode(value).length <= 4096 &&
      !/[^\P{Cc}\n\t]|\p{Cf}/u.test(value) &&
      !value.trimStart().startsWith("-"),
  ),
  parentWaitMinutes: either(absent, count),
} satisfies Contract<ReviewState>);

const validPlacement = either(
  absent,
  shape({ kind: literal("local") }),
  shape({
    kind: literal("remote"),
    host: (value): value is string =>
      typeof value === "string" &&
      value.length <= 253 &&
      /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(value),
  }),
);

const validWorkspaceTerminal: Validator<WorkspaceTerminal> = shape({
  remote: either(absent, literal(true)),
  reattachOnly: either(absent, literal(true)),
  remoteCleanup: either(absent, literal("unreachable")),
  closeState: either(absent, literal("closing"), literal("failed")),
  placement: validPlacement,
  foregroundProgram: either(absent, text),
  outputRevision: either(absent, count),
  inputRevision: either(absent, count),
  mcpConnection: either(absent, literal("connecting", "connected", "not-connected")),
  execution: either(absent, validExecutionSnapshot),
  attentionKind: either(absent, validAttentionKind),
  id: nonempty,
  kind: literal("agent", "shell"),
  agent: text,
  providerOrigin: either(absent, literal("config", "bundled")),
  repository: text,
  worktree: text,
  branch: either(nil, text),
  attention: literal("hooks", "evaluator"),
  state: either(nil, validTerminalState),
  exited: either(absent, boolean),
  conversationId: either(absent, text),
  dormant: either(absent, boolean),
  launchVersion: either(absent, count),
  bypass: either(absent, boolean),
  permissionLevel: either(absent, validAgentPermissionLevel),
  reviewer: either(absent, literal(true)),
  hiddenByOrchestrator: either(absent, literal(true)),
  home: either(absent, boolean),
  machine: either(absent, boolean),
  sourceSession: either(absent, literal(true)),
  dispatcher: either(absent, shape({ orchestrators: count, repositories: count })),
  config: either(absent, boolean),
  probe: either(absent, boolean),
  recipe: either(absent, boolean),
  probeOwner: either(absent, text),
  probeNote: either(absent, boolean),
  startedAt: either(absent, finite),
  exitCode: either(absent, finite),
  selection: either(
    absent,
    shape({
      model: either(absent, validSelectionToken),
      effort: either(absent, validSelectionToken),
    }),
  ),
  launchFlags: either(absent, array(text)),
  environment: either(absent, array(text)),
  orchestration: either(absent, validOrchestrationView),
  handoff: either(absent, validHandoff),
  review: either(absent, validReviewState),
  roleNotRestored: either(absent, boolean),
} satisfies Contract<WorkspaceTerminal>);

const validWorkspaceSnapshot: Validator<WorkspaceSnapshot> = shape({
  repositories: array(validRepository),
  terminals: array(validWorkspaceTerminal),
} satisfies Contract<WorkspaceSnapshot>);

const validPreviewOpenAction: Validator<PreviewOpenAction> = shape({
  id: nonempty,
  terminalId: (value): value is string => nonempty(value) && value.length <= 200,
  path: text,
  at: finite,
} satisfies Contract<PreviewOpenAction>);

const validPreviewSummary: Validator<PreviewSummary> = shape({
  openedBy: either(
    absent,
    shape({
      terminalId: (value): value is string => nonempty(value) && value.length <= 200,
      agent: text,
    }),
  ),
  network: boolean,
  id: nonempty,
  repository: text,
  worktree: text,
  relativePath: text,
  kind: literal("markdown", "html", "image"),
} satisfies Contract<PreviewSummary>);

const validBoardPullRequest: Validator<BoardPullRequest> = shape({
  number: positiveCount,
  requestLabel: either(absent, literal("Merge request")),
  numberPrefix: either(absent, literal("!")),
  title: either(absent, text),
  url: either(absent, text),
  sourceName: either(absent, text),
  checksMeaning: either(absent, literal("required", "head-pipeline", "commit-status")),
  requiredChecks: either(absent, literal("unknown", "pending", "success", "failure", "none")),
  state: literal("OPEN", "CLOSED", "MERGED"),
  checks: either(
    nil,
    shape({
      passed: count,
      failed: count,
      pending: count,
    }),
  ),
} satisfies Contract<BoardPullRequest>);

const validSidebarChange: Validator<SidebarChange> = either(
  (value): value is { cause: "decisions" } =>
    object(value) && value["cause"] === "decisions" && Object.keys(value).length === 1,
  shape({ cause: literal("git"), repository: nonempty, generation: count }),
  shape({
    cause: literal("forge"),
    repository: nonempty,
    worktree: nonempty,
    generation: count,
    pullRequest: either(nil, validBoardPullRequest),
  }),
);

const validWorktree: Validator<Worktree> = shape({
  removalFailed: either(absent, boolean),
  host: either(absent, hostAlias),
  unavailable: either(absent, boolean),
  pullRequest: either(absent, validBoardPullRequest),
  path: text,
  head: either(nil, text),
  bare: boolean,
  branch: either(nil, text),
  locked: boolean,
  prunable: boolean,
  managed: boolean,
} satisfies Contract<Worktree>);

const validCleanupReason: Validator<CleanupReason> = literal(
  "running",
  "worktree changed",
  "main checkout",
  "unavailable",
  "resumable conversation",
  "uncommitted changes",
  "not merged",
  "not started",
  "removal failed",
  "fetch failed",
  "branch kept",
);

const validCleanupItem: Validator<CleanupItem> = shape({
  id: nonempty,
  path: text,
  branch: text,
  state: literal("error", "queued", "removing", "removed", "kept"),
  reason: either(absent, validCleanupReason),
  changes: either(absent, text),
  omittedChanges: either(absent, count),
} satisfies Contract<CleanupItem>);

const validCleanupProgress: Validator<CleanupProgress> = shape({
  id: either(absent, text),
  total: count,
  done: count,
  phase: literal("fetch", "remove", "finished"),
  stopped: boolean,
  items: array(validCleanupItem),
} satisfies Contract<CleanupProgress>);

const validHomeShellFacts: Validator<HomeShellFacts> = shape({
  directory: text,
  path: text,
  version: either(nil, text),
} satisfies Contract<HomeShellFacts>);

const validSidebarInventory: Validator<SidebarInventory> = shape({
  generation: either(absent, count),
  machines: either(
    absent,
    array(
      shape({
        host: either(nil, hostAlias),
        name: text,
        available: boolean,
        agents: array(shape({ id: text, name: text })),
        repositories: either(absent, array(text)),
      }),
    ),
  ),
  previewActions: either(absent, array(validPreviewOpenAction)),
  previews: either(absent, array(validPreviewSummary)),
  repositories: array(
    shape({
      path: text,
      name: text,
      unavailable: either(absent, boolean),
      worktrees: array(validWorktree),
      cleanup: either(absent, validCleanupProgress),
      canDeleteMerged: either(absent, boolean),
      mergedCount: either(absent, count),
      mergedError: either(absent, text),
      mergedScanGeneration: either(absent, positiveCount),
    }),
  ),
  shell: text,
  home: either(absent, validHomeShellFacts),
} satisfies Contract<SidebarInventory>);

const validAgentSetupState: Validator<AgentSetupState> = literal(
  "unavailable",
  "not-installed",
  "installed",
  "outdated",
  "disabled",
);

const validAgentSetupStatus: Validator<AgentSetupStatus> = shape({
  state: validAgentSetupState,
  result: either(absent, text),
  offer: either(absent, text),
  actions: array(
    shape({
      id: nonempty,
      label: text,
    }),
  ),
} satisfies Contract<AgentSetupStatus>);

const validAgyPluginStatus: Validator<AgyPluginStatus> = shape({
  state: literal("unavailable", "not-installed", "installed", "outdated", "disabled"),
  version: either(absent, count),
} satisfies Contract<AgyPluginStatus>);

const validHookHealthState: Validator<HookHealthState> = literal(
  "declined",
  "outdated",
  "not-reviewed",
  "trusted",
);

const validAgentInstallation: Validator<AgentInstallation> = shape({
  id: nonempty,
  name: either(absent, text),
  mark: either(absent, text),
  command: either(absent, text),
  path: either(nil, text),
  version: either(nil, text),
  hooks: boolean,
  attentionSignal: either(absent, boolean),
  initialPrompt: either(absent, boolean),
  resume: either(absent, boolean),
  resumePaste: either(
    absent,
    array(
      shape({
        command: text,
        selector: text,
      }),
    ),
  ),
  restoreControl: either(absent, boolean),
  source: either(absent, text),
  bypassArguments: either(absent, array(text)),
  permissionLevels: either(absent, array(validAgentPermissionLevel)),
  setup: either(absent, validAgentSetupStatus),
  agyPlugin: either(absent, validAgyPluginStatus),
  inline: either(absent, boolean),
  cliGuidance: either(absent, boolean),
  mcp: either(absent, boolean),
  mcpReason: either(absent, text),
  healthSupported: either(absent, boolean),
  notifierReplacement: either(absent, boolean),
  healthInstructions: either(absent, text),
  hookState: either(absent, validHookHealthState),
  reason: text,
} satisfies Contract<AgentInstallation>);

const validAgentReport: Validator<AgentReport> = shape({
  checkedAt: either(absent, range(0, 8640000000000000, true)),
  warning: either(nil, text),
  agents: array(validAgentInstallation),
} satisfies Contract<AgentReport>);

const validGitPanelFacts: Validator<GitPanelFacts> = shape({
  changes: either(nil, count),
  upstream: either(
    nil,
    shape({
      ahead: count,
      behind: count,
    }),
  ),
  commit: either(
    nil,
    shape({
      hash: text,
      subject: text,
      timestamp: finite,
    }),
  ),
  remote: either(nil, text),
  defaultBranch: either(nil, text),
  lastFetch: either(nil, finite),
  fetchFailed: boolean,
  merged: literal(null, false, true),
} satisfies Contract<GitPanelFacts>);

const validMessageThread: Validator<MessageThread> = shape({
  child: either(absent, shape({ id: text, worktreeId: text, removedAt: either(absent, text) })),
  id: text,
  title: text,
  repository: text,
  to: array(text),
  state: literal("open", "waiting-repo", "waiting-human", "resolved"),
  createdAt: text,
  updatedAt: text,
} satisfies Contract<MessageThread>);
const validMovedHead: Validator<string> = (value): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
const validDecisionSubject = shape({
  pullRequest: count,
  headSha: text,
});
const validDecisionQuestion: Validator<DecisionQuestion> = shape({
  title: text,
  detail: either(absent, text),
  options: array(shape({ id: text, label: text, hint: either(absent, text) })),
  preview: either(
    absent,
    shape({ path: text, relativeTo: either(absent, literal("repository", "worktree")) }),
  ),
  subject: either(absent, validDecisionSubject),
} satisfies Contract<DecisionQuestion>);
const validBoardDecision: Validator<BoardDecision> = shape({
  post: text,
  index: count,
  repository: text,
  question: validDecisionQuestion,
  status: literal("open", "checking", "stale", "withdrawn", "answered"),
  grant: either(absent, literal(true)),
  movedHead: either(absent, validMovedHead),
  checks: either(absent, literal("success", "pending", "failure", "none", "unknown")),
} satisfies Contract<BoardDecision>);
const validBoardDecisions: Validator<BoardDecisions> = shape({
  counts: dictionary(count),
  orchestrators: either(absent, dictionary(text)),
  questions: array(validBoardDecision),
} satisfies Contract<BoardDecisions>);
const validDecisionAnswer = either(
  shape({
    post: text,
    index: count,
    option: text,
    other: absent,
    subject: either(absent, validDecisionSubject),
  }),
  shape({
    post: text,
    index: count,
    option: absent,
    other: text,
    subject: either(absent, validDecisionSubject),
  }),
);
const decisionPreviewImage: Validator<string> = (value): value is string =>
  typeof value === "string" &&
  value.length <= 2 * 1024 * 1024 &&
  /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u.test(value);

const validMessagePost: Validator<MessagePost> = shape({
  id: text,
  thread: text,
  author: (value): value is MessagePost["author"] =>
    typeof value === "string" &&
    (value === "human" || /^orchestrator:[a-zA-Z0-9_-]{1,200}$/u.test(value)),
  kind: literal("request", "answer", "decision-needed", "fyi", "link", "question"),
  text,
  links: array(text),
  timestamp: text,
  questions: either(absent, array(validDecisionQuestion)),
  withdrawn: either(absent, literal(true)),
  stale: either(absent, array(count)),
  staleHeads: either(absent, dictionary(validMovedHead)),
  previewWorktree: either(absent, text),
  decisions: either(absent, array(validBoardDecision)),
  answers: either(absent, array(validDecisionAnswer)),
} satisfies Contract<MessagePost>);
const validBoardThreads: Validator<BoardThreads> = shape({
  repositories: array(shape({ id: text, name: text } satisfies Contract<BoardRepository>)),
  threads: array(validMessageThread),
  next: either(nil, text),
  untrusted: literal(true),
  notice: text,
} satisfies Contract<BoardThreads>);
const validBoardRead: Validator<BoardRead> = shape({
  thread: validMessageThread,
  posts: array(validMessagePost),
  next: either(nil, text),
  untrusted: literal(true),
  notice: text,
} satisfies Contract<BoardRead>);
const validBoardMutation: Validator<BoardMutation> = shape({
  thread: text,
  post: either(nil, text),
} satisfies Contract<BoardMutation>);

const validActionLogEntry: Validator<ActionLogEntry> = shape({
  path: either(absent, text),
  session: either(absent, text),
  operationId: text,
  timestamp: text,
  actorId: text,
  parentId: either(nil, text),
  repository: text,
  worktree: text,
  action: text,
  targetId: either(nil, text),
  resultId: either(nil, text),
  status: text,
  reason: text,
  proposal: either(absent, text),
  inputHash: either(absent, text),
} satisfies Contract<ActionLogEntry>);

const validActionLogPage: Validator<ActionLogPage> = shape({
  entries: array(validActionLogEntry),
  total: count,
} satisfies Contract<ActionLogPage>);

const validBranchInventory: Validator<BranchInventory> = shape({
  head: either(nil, text),
  local: array(
    shape({
      name: text,
      worktree: either(nil, text),
    }),
  ),
  remote: either(nil, text),
  remoteBranches: array(text),
} satisfies Contract<BranchInventory>);

const validAgentLaunched: Validator<AgentLaunched> = shape({
  remote: either(absent, literal(true)),
  placement: validPlacement,
  launchFlags: either(absent, array(text)),
  conversationId: either(absent, text),
  bypass: either(absent, boolean),
  permissionLevel: either(absent, validAgentPermissionLevel),
  providerOrigin: either(absent, literal("config", "bundled")),
  id: nonempty,
  attention: literal("hooks", "evaluator"),
  environment: either(absent, array(text)),
} satisfies Contract<AgentLaunched>);

const environmentRow = shape({
  revision: either(absent, count),
  name: text,
  value: either(nil, text),
  secret: boolean,
} satisfies Contract<EnvironmentRow>);
const validEnvironmentRow: Validator<EnvironmentRow> = copying(
  (value): value is EnvironmentRow =>
    environmentRow(value) && (!value.secret || value.value === null),
  (value) => project(environmentRow, value),
);

const validEnvironmentState: Validator<EnvironmentState> = shape({
  lists: both(
    shape({
      all: array(validEnvironmentRow),
    }),
    dictionary(array(validEnvironmentRow)),
  ),
  windows: boolean,
  secrets: boolean,
} satisfies Contract<EnvironmentState>);

const validEnvironmentCandidate: Validator<EnvironmentCandidate> = shape({
  name: text,
  display: text,
  status: literal("new", "same", "replaces"),
} satisfies Contract<EnvironmentCandidate>);

const validFoundRepository: Validator<FoundRepository> = shape({
  path: text,
  name: text,
  relative: text,
  branch: either(nil, text),
  lastActive: either(nil, finite),
  recent: boolean,
  added: boolean,
} satisfies Contract<FoundRepository>);

const validCodeScan: Validator<CodeScan> = shape({
  folder: text,
  repositories: array(validFoundRepository),
  folders: count,
  truncated: boolean,
} satisfies Contract<CodeScan>);

const validCodeSuggestion: Validator<CodeSuggestion> = shape({
  path: text,
  repositories: count,
  more: boolean,
} satisfies Contract<CodeSuggestion>);

const validRepositoryUpdate: Validator<RepositoryUpdate> = shape({
  repositories: array(validRepository),
  failures: array(
    shape({
      path: text,
      message: text,
    }),
  ),
} satisfies Contract<RepositoryUpdate>);

const validSoundKind: Validator<SoundKind> = literal("done", "working", "needs-you", "refusal");

const validSoundEntry: Validator<SoundEntry> = shape({
  name: text,
  error: either(absent, text),
  kind: validSoundKind,
  source: literal("builtin", "user"),
  file: soundFilename,
} satisfies Contract<SoundEntry>);

const validSoundRead: Validator<SoundRead> = copying(
  (value): value is SoundRead => {
    if (!object(value)) return false;
    // Consumers discriminate by property presence; contradictory branches are invalid.
    if ("bytes" in value) return !("error" in value) && bytes(value["bytes"]);
    return text(value["error"]);
  },
  (value) => {
    if (!object(value)) return undefined;
    return "bytes" in value ? { bytes: project(bytes, value["bytes"]) } : { error: value["error"] };
  },
);

const validCommandItem: Validator<CommandItem> = shape({
  id: nonempty,
  label: text,
  shortcut: text,
  enabled: boolean,
  checked: either(absent, boolean),
  badge: either(absent, text),
} satisfies Contract<CommandItem>);

const validAppMenuEntry: Validator<AppMenuEntry> = either(
  nil,
  shape({
    kind: literal("command"),
    id: nonempty,
    label: text,
    shortcut: text,
    enabled: boolean,
    checked: either(absent, boolean),
    badge: either(absent, text),
  }),
  shape({
    kind: literal("submenu"),
    id: nonempty,
    label: text,
    items: array(either(nil, validCommandItem)),
  }),
  shape({
    kind: literal("size"),
    label: text,
    scale: finite,
    smaller: validCommandItem,
    bigger: validCommandItem,
  }),
);

const validShortcutRow: Validator<ShortcutRow> = shape({
  label: text,
  keys: text,
} satisfies Contract<ShortcutRow>);

const validShortcutGroup: Validator<ShortcutGroup> = shape({
  title: text,
  lead: text,
  rows: array(validShortcutRow),
} satisfies Contract<ShortcutGroup>);

async function reply<T>(channel: string, check: Validator<T>, ...args: unknown[]): Promise<T> {
  const value: unknown = await ipcRenderer.invoke(channel, ...args);
  if (!check(value)) throw new Error(`Invalid ${channel} response`);
  const clean = project(check, value);
  if (!check(clean)) throw new Error(`Invalid ${channel} response`);
  return clean;
}
// Void capabilities expose no reply data, regardless of main's internal return value.
async function invokeVoid(channel: string, ...args: unknown[]): Promise<void> {
  await ipcRenderer.invoke(channel, ...args);
}

function readinessReport(value: unknown): value is ReadinessReport {
  return (
    object(value) &&
    Object.keys(value).length === 3 &&
    typeof value["git"] === "string" &&
    ["ready", "not-installed", "invalid-version", "unavailable"].includes(value["git"]) &&
    typeof value["platform"] === "string" &&
    ["macos", "windows", "linux"].includes(value["platform"]) &&
    Array.isArray(value["forges"]) &&
    value["forges"].length <= 1000 &&
    Array.from(value["forges"]).every(
      (entry: unknown) =>
        object(entry) &&
        Object.keys(entry).length === 2 &&
        typeof entry["host"] === "string" &&
        entry["host"].length <= 253 &&
        !/^\d+(?:\.\d+){3}$/u.test(entry["host"]) &&
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(
          entry["host"],
        ) &&
        typeof entry["status"] === "string" &&
        [
          "ready",
          "not-installed",
          "not-signed-in",
          "token-required",
          "token-rejected",
          "storage-unavailable",
          "unavailable",
          "unassigned",
        ].includes(entry["status"]),
    )
  );
}

function executionTransition(value: unknown): value is ExecutionTransition {
  return (
    object(value) &&
    validExecutionSnapshot(value) &&
    literal("launch", "hook", "title", "screen", "exit")(value["source"]) &&
    literal("starting", "idle", "working", "blocked", "exited")(value["from"]) &&
    value["phase"] === value["to"] &&
    value["from"] !== value["to"] &&
    finite(value["at"])
  );
}

// Main sends this after availability notifications. Reply after the current
// renderer turn, behind any already-sent view IPC, even when no view is mounted.
ipcRenderer.on("terminal:flush-views", (_event, ids: unknown, token: unknown) => {
  if (
    !Array.isArray(ids) ||
    !Array.from(ids).every((id: unknown) => typeof id === "string") ||
    typeof token !== "number" ||
    !Number.isSafeInteger(token) ||
    token <= 0
  )
    return;
  queueMicrotask(() => {
    ipcRenderer.send("terminal:views-flushed", ids, token);
  });
});

const moveId: Validator<string> = (value): value is string =>
  text(value) && value.length > 0 && value.length <= 200;
const dragToken: Validator<string> = (value): value is string =>
  text(value) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
const moveContent: Validator<MoveContent> = shape({
  kind: literal("terminal", "preview"),
  id: moveId,
});
const movePlacement: Validator<MovePlacement> = either(
  nil,
  shape({ tile: moveId, zone: literal("center", "left", "right", "up", "down") }),
);
function windowViews(value: unknown): value is WindowView[] {
  return (
    Array.isArray(value) &&
    value.length <= 8192 &&
    Array.from(value).every(
      (item: unknown) =>
        object(item) && nonempty(item["id"]) && item["id"].length <= 200 && count(item["window"]),
    )
  );
}
function audioState(value: unknown): value is WindowAudioState {
  return (
    object(value) &&
    typeof value["enabled"] === "boolean" &&
    (value["focusedId"] === null ||
      (nonempty(value["focusedId"]) && value["focusedId"].length <= 200))
  );
}
const windowArgument = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--foom-${name}=`))?.split("=")[1];
// Listen before the new board mounts: main may finish moving a preview first.
// This listener belongs to the preload context; unmount releases its callback.
let placePreview: ((id: string, expiresAt: number) => Promise<PreviewPlacement>) | undefined;
const pendingPlacements = new Map<string, { id: string; expiresAt: number }>();
function deliverPlacement(request: string, id: string, expiresAt: number): void {
  const now = Date.now();
  for (const [key, pending] of pendingPlacements)
    if (pending.expiresAt <= now) pendingPlacements.delete(key);
  if (expiresAt <= now) return;
  const callback = placePreview;
  if (!callback) {
    if (pendingPlacements.size < 256) pendingPlacements.set(request, { id, expiresAt });
    return;
  }
  void Promise.resolve()
    .then(() => callback(id, expiresAt))
    .then((placement) => invokeVoid("preview:placed", request, id, placement))
    .catch(() => {});
}
ipcRenderer.on("preview:place", (_event, request: unknown, id: unknown, expiresAt: unknown) => {
  if (
    typeof request !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(request) ||
    typeof id !== "string" ||
    !/^[a-f0-9]{32}$/u.test(id) ||
    !finite(expiresAt) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  )
    return;
  deliverPlacement(request, id, expiresAt);
});
const createdWorktree = both(
  validWorktree,
  shape({ outcome: literal("new", "existing", "origin", "open") }),
);
const validReadinessView: Validator<ReadinessReport> = copying(readinessReport, (value) =>
  readinessReport(value)
    ? {
        git: value.git,
        platform: value.platform,
        forges: value.forges.map(({ host, status }) => ({ host, status })),
      }
    : undefined,
);
const viewValidators: { [K in DataView]: Validator<DataViews[K]> } = {
  settings: validSetupState,
  hosts: validHostsState,
  agents: both(validAgentReport, shape({ machine: either(absent, validHostsState) })),
  repositories: array(validRepository),
  worktrees: array(validWorktree),
  sessions: array(validWorkspaceTerminal),
  environment: validEnvironmentState,
  config: validConfigStatus,
  fonts: array(text),
  sounds: array(validSoundEntry),
  readiness: validReadinessView,
};
function validViewParams(view: DataView, params: unknown): params is ViewParams {
  if (!object(params)) return false;
  return (
    Object.entries(params).every(([key, value]) => {
      if (key === "machine" && view === "agents")
        return (
          value === "local" ||
          (typeof value === "string" && value.startsWith("host:") && hostAlias(value.slice(5)))
        );
      if (key === "repository" && view === "worktrees")
        return (
          typeof value === "string" &&
          value.length > 0 &&
          value.length <= 4096 &&
          !value.includes("\0")
        );
      if (
        (key === "offset" || key === "limit") &&
        ["repositories", "worktrees", "sessions"].includes(view)
      )
        return (
          typeof value === "number" &&
          Number.isSafeInteger(value) &&
          value >= (key === "limit" ? 1 : 0) &&
          value <= (key === "limit" ? 100 : 1000000)
        );
      return false;
    }) &&
    (view !== "worktrees" || Object.hasOwn(params, "repository"))
  );
}
function boundedView(value: unknown): boolean {
  try {
    return JSON.stringify(value).length <= 2 * 1024 * 1024;
  } catch {
    return false;
  }
}
let viewSequence = 0;
function validViewSnapshot<K extends DataView>(value: unknown, view: K): value is ViewSnapshot<K> {
  if (
    !object(value) ||
    value["view"] !== view ||
    !text(value["id"]) ||
    !validViewParams(view, value["params"]) ||
    !count(value["generation"]) ||
    !count(value["revision"])
  )
    return false;
  if (!boundedView(value)) return false;
  if (value["viewRevision"] !== undefined && !count(value["viewRevision"])) return false;
  if (
    value["nextOffset"] !== undefined &&
    (!["repositories", "worktrees", "sessions"].includes(view) ||
      !count(value["nextOffset"]) ||
      value["nextOffset"] <= (value["params"].offset ?? 0) ||
      value["nextOffset"] > 1000000)
  )
    return false;
  if (Object.hasOwn(value, "error"))
    return (
      (value["error"] === "unavailable" || value["error"] === "too-large") &&
      !Object.hasOwn(value, "data")
    );
  return viewValidators[view](value["data"]);
}

const validSettingsSection: Validator<SettingsSection> = literal(
  "general",
  "agents",
  "forges",
  "environment",
  "hosts",
  "repositories",
  "appearance",
  "terminal",
  "sound",
  "config",
);
const settingsPreload = typeof FOOM_SETTINGS_PRELOAD !== "undefined" && FOOM_SETTINGS_PRELOAD;
const scrimListeners = new Set<(visible: boolean) => void>();
let scrimVisible: boolean | undefined;
ipcRenderer.on("confirmation:scrim", (_event, value: unknown) => {
  if (!boolean(value)) return;
  scrimVisible = value;
  for (const listener of scrimListeners) listener(value);
});
const configLauncherListeners = new Set<() => void>();
let configLaunchersPending = false;
if (!settingsPreload) {
  ipcRenderer.on("settings:config-launchers", (_event, ...args: unknown[]) => {
    if (args.length) return;
    if (configLauncherListeners.size === 0) configLaunchersPending = true;
    else for (const listener of configLauncherListeners) listener();
  });
}

const desktop: DesktopApi & { settingsWindow: NonNullable<DesktopApi["settingsWindow"]> } = {
  editAgent: (id, enabled) => reply("setup:edit-agent", validSetupState, id, enabled),
  editArguments: (id, expected, args) =>
    reply("setup:edit-arguments", validSetupState, id, expected, args),
  editSound: (edit) => reply("setup:edit-sound", validSetupState, edit),
  settingsWindow: {
    open: (section) =>
      section === undefined ? invokeVoid("settings:open") : invokeVoid("settings:open", section),
    close: () => invokeVoid("settings:close"),
    openConfigLaunchers: () => invokeVoid("settings:config-launchers"),
    onConfigLaunchers(callback) {
      configLauncherListeners.add(callback);
      if (configLaunchersPending) {
        configLaunchersPending = false;
        callback();
      }
      return () => {
        configLauncherListeners.delete(callback);
      };
    },
    hostSuggestion: () =>
      reply(
        "settings:host-suggestion",
        either(absent, shape({ host: hostAlias, codeFolder: hostRequestedFolder })),
      ),
    hostResult: (code) => invokeVoid("settings:host-result", code),
    section: () => reply("settings:route", validSettingsSection),
    rememberSection: (section) => invokeVoid("settings:remember-section", section),
    onSection(callback) {
      const listener = (_event: IpcRendererEvent, value: unknown) => {
        if (validSettingsSection(value)) callback(value);
      };
      ipcRenderer.on("settings:section", listener);
      return () => {
        ipcRenderer.removeListener("settings:section", listener);
      };
    },
    onEditsFlush(callback) {
      const listener = (_event: IpcRendererEvent, token: unknown) => {
        if (typeof token !== "number" || !Number.isSafeInteger(token)) return;
        void Promise.resolve()
          .then(callback)
          .catch(() => undefined)
          .then(() => invokeVoid("settings:edits-flushed", token))
          .catch(() => undefined);
      };
      ipcRenderer.on("settings:flush-edits", listener);
      return () => {
        ipcRenderer.removeListener("settings:flush-edits", listener);
      };
    },
    onClose(callback) {
      const listener = () => {
        callback();
      };
      ipcRenderer.on("settings:closed", listener);
      return () => {
        ipcRenderer.removeListener("settings:closed", listener);
      };
    },
  },
  subscribeView<K extends DataView>(
    view: K,
    params: ViewParams,
    receive: (snapshot: ViewSnapshot<K>) => void,
  ) {
    if (!Object.hasOwn(viewValidators, view) || !validViewParams(view, params))
      throw new Error("Invalid view");
    const id = `view-${String(++viewSequence)}`;
    let active = true;
    let generation: number | undefined;
    let revision = -1;
    const listener = (_event: IpcRendererEvent, value: unknown) => {
      if (
        !active ||
        !validViewSnapshot(value, view) ||
        value.id !== id ||
        JSON.stringify(value.params) !== JSON.stringify(params)
      )
        return;
      if (generation !== undefined && value.generation !== generation) return;
      if (value.revision <= revision) return;
      generation = value.generation;
      revision = value.revision;
      void ipcRenderer
        .invoke("data:ack", id, value.generation, value.revision)
        .catch(() => undefined);
      const base = { id, view, params, generation: value.generation, revision: value.revision };
      if (value.error) receive({ ...base, error: value.error });
      else {
        const data: unknown = project(viewValidators[view], value.data);
        const clean = {
          ...base,
          data,
          ...(value.viewRevision === undefined ? {} : { viewRevision: value.viewRevision }),
          ...(value.nextOffset === undefined ? {} : { nextOffset: value.nextOffset }),
        };
        if (validViewSnapshot(clean, view)) receive(clean);
      }
    };
    ipcRenderer.on("data:snapshot", listener);
    void ipcRenderer.invoke("data:subscribe", { id, view, params }).catch(() => {
      if (active) receive({ id, view, params, generation: 0, revision: 0, error: "unavailable" });
    });
    return () => {
      active = false;
      ipcRenderer.removeListener("data:snapshot", listener);
      void ipcRenderer.invoke("data:unsubscribe", id).catch(() => undefined);
    };
  },
  previews: {
    describe: (id) => reply("preview:describe", validPreviewSummary, id),
    onPlace(callback) {
      placePreview = callback;
      for (const [request, pending] of pendingPlacements) {
        pendingPlacements.delete(request);
        deliverPlacement(request, pending.id, pending.expiresAt);
      }
      return () => {
        if (placePreview === callback) placePreview = undefined;
      };
    },
    popout: (id) => invokeVoid("preview:popout", id),
    network: (id, enabled) => invokeVoid("preview:network", id, enabled),
    copyPath: (id) => invokeVoid("preview:copy-path", id),
    pick: (worktree) => reply("preview:pick", either(nil, text), worktree),
    navigation: (id) =>
      reply("preview:navigation", shape({ id: text, back: boolean, forward: boolean }), id),
    travel: (id, direction) => invokeVoid("preview:travel", id, direction),
    onNavigation(callback) {
      const listener = (_event: IpcRendererEvent, value: unknown) => {
        if (
          !object(value) ||
          typeof value["id"] !== "string" ||
          !/^[a-f0-9]{32}$/.test(value["id"]) ||
          typeof value["back"] !== "boolean" ||
          typeof value["forward"] !== "boolean"
        )
          return;
        callback({ id: value["id"], back: value["back"], forward: value["forward"] });
      };
      ipcRenderer.on("preview:navigation", listener);
      return () => {
        ipcRenderer.removeListener("preview:navigation", listener);
      };
    },
    reload: (id) => invokeVoid("preview:reload", id),
    close: (id) => invokeVoid("preview:close", id),
    bounds: (id, bounds) => invokeVoid("preview:bounds", id, bounds),
    painted: (id, version) => invokeVoid("preview:painted", id, version),
    cover: (covered) => invokeVoid("preview:cover", covered),
    onSnapshots(callback) {
      const listener = (_event: IpcRendererEvent, value: unknown) => {
        if (!Array.isArray(value) || value.length > 256) return;
        const snapshots: PreviewSnapshot[] = [];
        for (const entry of value) {
          if (
            !object(entry) ||
            typeof entry["id"] !== "string" ||
            !/^[a-f0-9]{32}$/.test(entry["id"]) ||
            !object(entry["bounds"]) ||
            typeof entry["version"] !== "number" ||
            !Number.isSafeInteger(entry["version"]) ||
            entry["version"] < 1 ||
            typeof entry["image"] !== "string" ||
            !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(entry["image"])
          )
            return;
          const bounds = entry["bounds"];
          const { x, y, width, height, visible } = bounds;
          if (
            typeof x !== "number" ||
            typeof y !== "number" ||
            typeof width !== "number" ||
            typeof height !== "number" ||
            ![x, y, width, height].every(Number.isFinite) ||
            typeof visible !== "boolean"
          )
            return;
          snapshots.push({
            id: entry["id"],
            bounds: { x, y, width, height, visible },
            image: entry["image"],
            version: entry["version"],
          });
        }
        callback(snapshots);
      };
      ipcRenderer.on("preview:snapshots", listener);
      return () => {
        ipcRenderer.removeListener("preview:snapshots", listener);
      };
    },
  },
  windows: {
    moves: {
      list: () =>
        reply(
          "windows:list",
          array(shape({ id: positiveCount, label: moveId, repositories: array(text) })),
        ),
      reportRepositories: async (ids) => {
        await ipcRenderer.invoke("windows:tile-repositories", ids);
      },
      beginDrag: (content, gesture) => reply("windows:begin-drag", dragToken, content, gesture),
      endDrag: (key) => invokeVoid("windows:end-drag", key),
      drop: (token, placement) => invokeVoid("windows:drop", token, placement),
      move: (content, target) => invokeVoid("windows:move", content, target),
      ready: (request, accepted) => invokeVoid("windows:move-ready", request, accepted),
      onDrag: (callback) => {
        const listener = (_event: IpcRendererEvent, token: unknown) => {
          if (token === null || dragToken(token)) callback(token);
        };
        ipcRenderer.on("windows:drag", listener);
        return () => {
          ipcRenderer.removeListener("windows:drag", listener);
        };
      },
      onDragEnded: (callback) => {
        const listener = (_event: IpcRendererEvent, gesture: unknown) => {
          if (dragToken(gesture)) callback(gesture);
        };
        ipcRenderer.on("windows:drag-ended", listener);
        return () => {
          ipcRenderer.removeListener("windows:drag-ended", listener);
        };
      },
      onPrepare: (callback) => {
        const listener = (_event: IpcRendererEvent, request: unknown, placement: unknown) => {
          if (dragToken(request) && movePlacement(placement))
            callback(
              request,
              placement === null ? null : { tile: placement.tile, zone: placement.zone },
            );
        };
        ipcRenderer.on("windows:prepare-move", listener);
        return () => {
          ipcRenderer.removeListener("windows:prepare-move", listener);
        };
      },
      onFinish: (callback) => {
        const listener = (_event: IpcRendererEvent, request: unknown, content: unknown) => {
          if (dragToken(request) && (content === null || moveContent(content)))
            callback(request, content === null ? null : { kind: content.kind, id: content.id });
        };
        ipcRenderer.on("windows:finish-move", listener);
        return () => {
          ipcRenderer.removeListener("windows:finish-move", listener);
        };
      },
    },
    audio: {
      state: async () => {
        const value: unknown = await ipcRenderer.invoke("windows:audio-state");
        return audioState(value)
          ? { enabled: value.enabled, focusedId: value.focusedId }
          : { enabled: false, focusedId: null };
      },
      focus: (id) => invokeVoid("windows:audio-focus", id),
      refuse: () => invokeVoid("windows:refuse"),
      onChanged: (callback) => {
        const listener = (_event: IpcRendererEvent, value: unknown) => {
          if (audioState(value)) callback(value);
        };
        ipcRenderer.on("windows:audio", listener);
        return () => {
          ipcRenderer.removeListener("windows:audio", listener);
        };
      },
      onRefuse: (callback) => {
        const listener = () => {
          callback();
        };
        ipcRenderer.on("windows:refuse", listener);
        return () => {
          ipcRenderer.removeListener("windows:refuse", listener);
        };
      },
    },
    id: windowArgument("window-id") ?? "main",
    onSettingsStopping: (callback) => {
      const listener = (_event: IpcRendererEvent, stopping: unknown) => {
        if (typeof stopping === "boolean") callback(stopping);
      };
      ipcRenderer.on("windows:settings-stopping", listener);
      return () => {
        ipcRenderer.removeListener("windows:settings-stopping", listener);
      };
    },
    restored: windowArgument("window-restored") === "true",
    number: Number(windowArgument("window-number") ?? 0),
    initialSession: windowArgument("initial-session"),
    sync: (ids) => reply("windows:sync", array(text), ids),
    select: (id) => reply("windows:select", boolean, id),
    popout: (id) => invokeVoid("windows:popout", id),
    snapshot: async () => {
      const value: unknown = await ipcRenderer.invoke("windows:views");
      return windowViews(value) ? value.map(({ id, window }) => ({ id, window })) : [];
    },
    onChanged: (callback) => {
      const listener = (_event: IpcRendererEvent, value: unknown) => {
        if (windowViews(value)) callback(value);
      };
      ipcRenderer.on("windows:changed", listener);
      return () => {
        ipcRenderer.removeListener("windows:changed", listener);
      };
    },
    onRemoved: (callback) => {
      const listener = (_event: IpcRendererEvent, id: unknown) => {
        if (typeof id === "string" && id.length > 0 && id.length <= 200) callback(id);
      };
      ipcRenderer.on("windows:removed", listener);
      return () => {
        ipcRenderer.removeListener("windows:removed", listener);
      };
    },
  },
  sounds: {
    onChange(callback) {
      const listener = () => {
        callback();
      };
      ipcRenderer.on("sound:changed", listener);
      return () => {
        ipcRenderer.removeListener("sound:changed", listener);
      };
    },
    list: () => reply("sound:list", array(validSoundEntry)),
    read: (request) => reply("sound:read", validSoundRead, request),
    openFolder: () => invokeVoid("sound:open-folder"),
    notices: () => reply("sound:notices", text),
  },
  confirmations: {
    onApprovals(callback) {
      let received = false;
      const listener = (_event: IpcRendererEvent, value: unknown) => {
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
          received = true;
          callback(value);
        }
      };
      ipcRenderer.on("approval:count", listener);
      void ipcRenderer
        .invoke("approval:count")
        .then((value: unknown) => {
          if (!received && typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
            callback(value);
        })
        .catch(() => {});
      return () => {
        received = true;
        ipcRenderer.removeListener("approval:count", listener);
      };
    },
    openApprovals: () => invokeVoid("approval:open"),
    onScrim(callback) {
      scrimListeners.add(callback);
      if (scrimVisible !== undefined) callback(scrimVisible);
      return () => {
        scrimListeners.delete(callback);
      };
    },
    onRemovalAccepted(callback) {
      const listener = (_event: IpcRendererEvent, value: unknown) => {
        if (typeof value === "string" && /^[a-zA-Z0-9_-]{1,200}$/u.test(value)) callback(value);
      };
      ipcRenderer.on("confirmation:removal-accepted", listener);
      return () => {
        ipcRenderer.removeListener("confirmation:removal-accepted", listener);
      };
    },
    onDialog(callback) {
      const listener = () => {
        callback();
      };
      ipcRenderer.on("confirmation:dialog", listener);
      return () => {
        ipcRenderer.removeListener("confirmation:dialog", listener);
      };
    },
    subscribe(callback) {
      const listener = (_event: IpcRendererEvent, value: unknown, accepted: unknown) => {
        if (value === null && (accepted === undefined || typeof accepted === "boolean"))
          callback(null, accepted === true);
        else if (
          object(value) &&
          nonempty(value["nonce"]) &&
          nonempty(value["target"]) &&
          nonempty(value["label"])
        )
          callback({ nonce: value["nonce"], target: value["target"], label: value["label"] });
      };
      ipcRenderer.on("confirmation:armed", listener);
      return () => {
        ipcRenderer.removeListener("confirmation:armed", listener);
      };
    },
    confirm: (arm) => invokeVoid("confirmation:confirm", arm.nonce, arm.target),
    cancel: () => invokeVoid("confirmation:cancel"),
  },
  isDevelopment: process.argv.includes("--foom-development"),
  appMenu: {
    legal: async (id: unknown) => {
      if (id !== "licenses" && id !== "notices") throw new Error("Invalid legal document");
      const text: unknown = await ipcRenderer.invoke("app-menu:legal", id);
      if (typeof text !== "string" || !text || text.length > 1_048_576)
        throw new Error("Invalid bundled legal text");
      return text;
    },
    onLegal(callback) {
      const listener = (_event: IpcRendererEvent, id: unknown) => {
        if (id === "licenses" || id === "notices") callback(id);
      };
      ipcRenderer.on("app-menu:legal", listener);
      return () => {
        ipcRenderer.removeListener("app-menu:legal", listener);
      };
    },
    version: async () => {
      const value: unknown = await ipcRenderer.invoke("app-menu:version");
      if (
        typeof value !== "object" ||
        value === null ||
        !("app" in value) ||
        typeof value.app !== "string" ||
        !/^[0-9][0-9A-Za-z.+-]{0,127}$/u.test(value.app) ||
        !("electron" in value) ||
        typeof value.electron !== "string" ||
        !/^[0-9][0-9A-Za-z.+-]{0,127}$/u.test(value.electron)
      )
        throw new Error("Invalid application version");
      return { app: value.app, electron: value.electron };
    },
    platform: process.platform,
    setView: (state) => invokeVoid("app-menu:view", state),
    commands: () => reply("app-menu:list", array(validAppMenuEntry)),
    shortcuts: () => reply("app-menu:shortcuts", array(validShortcutGroup)),
    execute: (id) => invokeVoid("app-menu:execute", id),
    onOpen(callback) {
      const listener = () => {
        callback();
      };
      ipcRenderer.on("app-menu:open", listener);
      return () => {
        ipcRenderer.removeListener("app-menu:open", listener);
      };
    },
    onShortcuts(callback) {
      const listener = () => {
        callback();
      };
      ipcRenderer.on("app-menu:shortcuts", listener);
      return () => {
        ipcRenderer.removeListener("app-menu:shortcuts", listener);
      };
    },
    onSession(callback) {
      const listener = (_event: IpcRendererEvent, id: unknown, background: unknown) => {
        if (
          typeof id === "string" &&
          id.length > 0 &&
          id.length <= 256 &&
          (background === undefined || typeof background === "boolean")
        ) {
          if (background === true) callback(id, true);
          else callback(id);
        }
      };
      ipcRenderer.on("app-menu:session", listener);
      return () => {
        ipcRenderer.removeListener("app-menu:session", listener);
      };
    },
  },
  onBoardCommand(callback) {
    const listener = (_event: IpcRendererEvent, command: unknown) => {
      if (isBoardCommand(command)) callback(command);
    };
    ipcRenderer.on("board:command", listener);
    return () => {
      ipcRenderer.removeListener("board:command", listener);
    };
  },
  async create(cols, rows) {
    const reply: unknown = await ipcRenderer.invoke("terminal:create", cols, rows);
    if (
      typeof reply !== "object" ||
      reply === null ||
      !("id" in reply) ||
      !nonempty(reply.id) ||
      !("title" in reply) ||
      typeof reply.title !== "string"
    )
      throw new Error("Invalid terminal response");
    return { id: reply.id, title: reply.title };
  },
  async attach(id, mode) {
    if (mode === undefined) await ipcRenderer.invoke("terminal:attach", id);
    else await ipcRenderer.invoke("terminal:attach", id, mode);
  },
  async detach(id) {
    await ipcRenderer.invoke("terminal:detach", id);
  },
  async kill(id) {
    await ipcRenderer.invoke("terminal:kill", id);
  },
  writeTerminalClipboard: (id, payload) => invokeVoid("terminal:write-clipboard", id, payload),
  copyTerminalSelection: (id, text) => invokeVoid("terminal:copy-selection", id, text),
  openTerminalLink: (id, url) => invokeVoid("terminal:open-link", id, url),
  copyTerminalLink: (id, url) => invokeVoid("terminal:copy-link", id, url),
  pasteTerminal: async (id) => {
    const value: unknown = await ipcRenderer.invoke("terminal:paste", id);
    if (!object(value)) throw new Error("Invalid paste reply");
    if (value["kind"] === "text" && typeof value["text"] === "string")
      return { kind: "text", text: value["text"] };
    if (
      value["kind"] === "empty" ||
      value["kind"] === "unsupported" ||
      value["kind"] === "failed" ||
      value["kind"] === "cancelled"
    )
      return { kind: value["kind"] };
    throw new Error("Invalid paste reply");
  },
  input(id, data, origin) {
    for (let offset = 0; offset < data.length; ) {
      let end = Math.min(offset + 65536, data.length);
      // IPC limits use UTF-16 code units. Keep a surrogate pair in the same write.
      const before = data.charCodeAt(end - 1);
      const after = data.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
        end -= 1;
      }
      if (origin === undefined) ipcRenderer.send("terminal:input", id, data.slice(offset, end));
      else ipcRenderer.send("terminal:input", id, data.slice(offset, end), origin);
      offset = end;
    }
  },
  resize: (id, cols, rows) => {
    ipcRenderer.send("terminal:resize", id, cols, rows);
  },
  acknowledge: (id, token, count) => {
    ipcRenderer.send("terminal:ack", id, token, count);
  },
  async tail(id, lines) {
    const reply: unknown = await ipcRenderer.invoke("terminal:tail", id, lines);
    if (!array(text)(reply) || reply.length > 10000) throw new Error("Invalid terminal tail");
    return Array.from(reply);
  },
  onActivity(callback) {
    const listener = (_event: IpcRendererEvent, batch: unknown) => {
      if (!Array.isArray(batch)) return;
      const entries: TerminalActivity[] = [];
      const values: unknown[] = batch;
      for (const entry of values) {
        if (
          typeof entry !== "object" ||
          entry === null ||
          !("id" in entry) ||
          typeof entry.id !== "string" ||
          !entry.id ||
          !("rate" in entry) ||
          typeof entry.rate !== "number" ||
          !Number.isFinite(entry.rate) ||
          entry.rate < 0
        )
          return;
        entries.push({ id: entry.id, rate: entry.rate });
      }
      callback(entries);
    };
    ipcRenderer.on("terminal:activity", listener);
    return () => ipcRenderer.removeListener("terminal:activity", listener);
  },
  messageBoard: {
    decisions: (input) => reply("workspace:message-board", validBoardDecisions, "decisions", input),
    answer: (input) => reply("workspace:message-board", validBoardMutation, "answer", input),
    preview: (input) =>
      reply("workspace:message-board", either(nil, decisionPreviewImage), "preview", input),
    openPreview: (input) => reply("workspace:message-board", boolean, "open-preview", input),
    threads: (query) => reply("workspace:message-board", validBoardThreads, "threads", query),
    read: (query) => reply("workspace:message-board", validBoardRead, "read", query),
    post: (input) => reply("workspace:message-board", validBoardMutation, "post", input),
    resolve: (input) => reply("workspace:message-board", validBoardMutation, "resolve", input),
  },
  actionLog: (query) => reply("workspace:action-log", validActionLogPage, query),
  clearActionLog: () => invokeVoid("workspace:clear-action-log"),
  onWorkspaceChange(callback) {
    const listener = (_event: Electron.IpcRendererEvent, localOnly: unknown, change: unknown) => {
      if (change !== undefined) {
        if (validSidebarChange(change) && localOnly === (change.cause !== "git"))
          callback(localOnly, change);
        return;
      }
      if (localOnly === true) callback(true);
      else callback();
    };
    ipcRenderer.on("workspace:changed", listener);
    return () => {
      ipcRenderer.removeListener("workspace:changed", listener);
    };
  },
  startWorktree: (request) => reply("workspace:start", either(nil, text), request),
  removeWorktree: (id) => reply("workspace:remove", boolean, id),
  panelFacts: (repository, worktree) =>
    reply("workspace:panel-facts", validGitPanelFacts, repository, worktree),
  onFocusWorktree(callback) {
    const listener = (_event: Electron.IpcRendererEvent, path: unknown) => {
      if (nonempty(path) && path.length <= 4096) callback(path);
    };
    ipcRenderer.on("workspace:focus-worktree", listener);
    return () => {
      ipcRenderer.removeListener("workspace:focus-worktree", listener);
    };
  },
  sidebarInventory: (scope) =>
    scope === undefined
      ? reply("workspace:sidebar", validSidebarInventory)
      : reply("workspace:sidebar", validSidebarInventory, scope),
  cancelSidebarLaunch: (id) => invokeVoid("workspace:cancel-launch", id),
  onSidebarLaunchStarted: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, value: unknown) => {
      if (typeof value === "string" && /^[a-zA-Z0-9_-]{1,200}$/u.test(value)) callback(value);
    };
    ipcRenderer.on("workspace:launch-started", listener);
    return () => {
      ipcRenderer.removeListener("workspace:launch-started", listener);
    };
  },
  sidebarCommand: async (command, launch) => {
    if (
      command.kind === "restart" ||
      command.kind === "resume-id" ||
      command.kind === "config-launch" ||
      command.kind === "home-shell" ||
      command.kind === "machine-launch" ||
      command.kind === "repository-launch" ||
      command.kind === "launch"
    ) {
      const created = shape({
        terminalId: (value): value is string => nonempty(value) && value.length <= 200,
      });
      const canDecline =
        command.kind === "repository-launch" ||
        command.kind === "launch" ||
        command.kind === "resume-id";
      return reply(
        "workspace:sidebar-command",
        canDecline ? either(absent, created) : created,
        ...(launch === undefined ? [command] : [command, launch]),
      );
    }
    await invokeVoid("workspace:sidebar-command", command);
  },
  workspace: () =>
    reply(settingsPreload ? "settings:recipes" : "workspace:snapshot", validWorkspaceSnapshot),
  addRepository: () => reply("workspace:add-repository", either(nil, validRepository)),
  worktrees: (repository) => reply("workspace:worktrees", array(validWorktree), repository),
  branches: (repository) => reply("workspace:branches", validBranchInventory, repository),
  createWorktree: (repository, branch, location, host) =>
    host === undefined
      ? reply("workspace:create-worktree", createdWorktree, repository, branch, location)
      : reply("workspace:create-worktree", createdWorktree, repository, branch, location, host),
  changeAgentSetup: (id, action) => reply("agents:setup", validAgentReport, id, action),
  changeAgyPlugin: (action) => reply("agents:agy-plugin", validAgentReport, action),
  scanAgents: (refresh, agent) =>
    agent === undefined
      ? reply("agents:scan", validAgentReport, refresh)
      : reply("agents:scan", validAgentReport, refresh, agent),
  launchAgent: (request) => reply("agents:launch", either(nil, validAgentLaunched), request),
  configStatus: () => reply("config:status", validConfigStatus),
  decideConfig: (decision, id) => reply("config:decide", validConfigStatus, decision, id),
  openConfigFolder: () => invokeVoid("config:open-folder"),
  onConfigChange(callback) {
    const listener = (_event: IpcRendererEvent, status: unknown) => {
      if (validConfigStatus(status)) callback(status);
    };
    ipcRenderer.on("config:changed", listener);
    return () => {
      ipcRenderer.removeListener("config:changed", listener);
    };
  },
  copyHost: (command) => invokeVoid("setup:copy-host", command),
  localAgentInstall: (id) =>
    reply(
      "setup:local-agent-install",
      shape({
        available: array(text),
        recipeSession: either(absent, nonempty),
        activeInstall: either(absent, shape({ agent: nonempty, session: nonempty })),
      }),
      id,
    ),
  githubSignIn: (id, action) =>
    reply(
      "setup:github-sign-in",
      shape({
        phase: literal(
          "starting",
          "waiting",
          "finishing",
          "done",
          "failed",
          "expired",
          "cancelled",
        ),
        code: either(
          absent,
          (value): value is string =>
            typeof value === "string" && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(value),
        ),
        copied: boolean,
        opened: boolean,
        exitCode: either(
          absent,
          (value): value is number => typeof value === "number" && Number.isSafeInteger(value),
        ),
      }),
      id,
      action,
    ),
  repositoryRequirements: (action) =>
    reply("setup:repository-requirements", validRepositoryRequirements, action),
  hosts: (action) =>
    reply(
      "setup:hosts",
      action.action === "setup-agent" ? validHostSetupReply : validHostsState,
      action,
    ),
  listTerminalFonts: (refresh = false) => reply("setup:terminal-fonts", array(text), refresh),
  listThemes: () => reply("theme:list", validThemeCatalog),
  openThemesFolder: (kind) => invokeVoid("theme:open-folder", kind),
  checkReadiness: async () => {
    const value: unknown = await ipcRenderer.invoke("setup:readiness");
    if (!readinessReport(value)) throw new Error("Invalid readiness response");
    return {
      git: value.git,
      platform: value.platform,
      forges: value.forges.map(({ host, status }) => ({ host, status })),
    };
  },
  restartToUpdate: () =>
    navigator.userActivation.isActive ? invokeVoid("setup:restart-update") : Promise.resolve(),
  dismissUpdateNotice: (notice) => invokeVoid("setup:dismiss-update-notice", notice),
  setupState: async () => {
    const value: unknown = await ipcRenderer.invoke("setup:state");
    if (!validSetupState(value)) throw new Error("Invalid setup response");
    const clean = project(validSetupState, value);
    if (!validSetupState(clean)) throw new Error("Invalid setup response");
    return clean;
  },
  saveSetup: async (patch, themeDigest) => {
    const value: unknown = await ipcRenderer.invoke(
      "setup:save",
      patch,
      ...(themeDigest ? [themeDigest] : []),
    );
    if (!validSetupState(value)) throw new Error("Invalid setup response");
    const clean = project(validSetupState, value);
    if (!validSetupState(clean)) throw new Error("Invalid setup response");
    return clean;
  },
  gitLabTokenState: (host) =>
    reply("gitlab-token:state", shape({ present: boolean, rejected: boolean }), host),
  saveGitLabToken: (host, token) =>
    reply(
      "gitlab-token:save",
      literal(
        "success",
        "invalid",
        "host-validation-failed",
        "token-rejected",
        "insufficient-scope",
        "access-denied",
        "unreachable",
        "server-error",
        "storage-unavailable",
      ),
      host,
      token,
    ),
  removeGitLabToken: (host) => invokeVoid("gitlab-token:remove", host),
  environmentState: () => reply("environment:state", validEnvironmentState),
  saveEnvironment: (change) => reply("environment:save", validEnvironmentState, change),
  removeEnvironment: (scope, name, revision) =>
    reply(
      "environment:remove",
      validEnvironmentState,
      scope,
      name,
      ...(revision === undefined ? [] : [revision]),
    ),
  readShellEnvironment: () => reply("environment:read-shell", array(validEnvironmentCandidate)),
  importEnvironment: (names) => reply("environment:import", validEnvironmentState, [...names]),
  codeSuggestions: () => reply("setup:code-suggestions", array(validCodeSuggestion)),
  scanCode(id, folder, onProgress) {
    const listener = (_event: IpcRendererEvent, scan: unknown, progress: unknown) => {
      if (
        scan === id &&
        object(progress) &&
        count(progress["folders"]) &&
        count(progress["repositories"])
      )
        onProgress({ folders: progress["folders"], repositories: progress["repositories"] });
    };
    ipcRenderer.on("setup:scan-progress", listener);
    return reply("setup:scan-code", either(nil, validCodeScan), id, folder).finally(() => {
      ipcRenderer.removeListener("setup:scan-progress", listener);
    });
  },
  applyRepositories: (selected) =>
    reply("setup:apply-repositories", validRepositoryUpdate, selected),
  editRepositories: (paths, registered) =>
    reply("setup:edit-repositories", validRepositoryUpdate, paths, registered),
  onSetupChange(callback) {
    const listener = (_event: IpcRendererEvent, state: unknown) => {
      if (!validSetupState(state)) return;
      const clean = project(validSetupState, state);
      if (validSetupState(clean)) callback(clean);
    };
    ipcRenderer.on("setup:changed", listener);
    return () => {
      ipcRenderer.removeListener("setup:changed", listener);
    };
  },
  async feedback(id, verdictId, action) {
    await ipcRenderer.invoke("terminal:feedback", id, verdictId, action);
  },
  onExecution(callback) {
    const listener = (_event: IpcRendererEvent, event: unknown) => {
      if (executionTransition(event)) callback(event);
    };
    ipcRenderer.on("agent:execution", listener);
    return () => {
      ipcRenderer.removeListener("agent:execution", listener);
    };
  },
  onState(callback) {
    const listener = (_event: IpcRendererEvent, state: unknown) => {
      if (validTerminalState(state)) callback(state);
    };
    ipcRenderer.on("terminal:state", listener);
    return () => {
      ipcRenderer.removeListener("terminal:state", listener);
    };
  },
  onData(callback) {
    const listener = (
      _event: IpcRendererEvent,
      id: unknown,
      token: unknown,
      data: unknown,
      cursorBlink?: unknown,
    ) => {
      if (!nonempty(id) || !nonempty(token) || typeof data !== "string") return;
      if (cursorBlink === undefined) callback(id, token, data);
      else if (data === "" && typeof cursorBlink === "boolean")
        callback(id, token, data, cursorBlink);
    };
    ipcRenderer.on("terminal:data", listener);
    return () => {
      ipcRenderer.removeListener("terminal:data", listener);
    };
  },
  onTerminalAvailability(callback) {
    const listener = (
      _event: IpcRendererEvent,
      ids: unknown,
      available: unknown,
      reset?: unknown,
      launchVersion?: unknown,
    ) => {
      if (
        !Array.isArray(ids) ||
        typeof available !== "boolean" ||
        (reset !== undefined && typeof reset !== "boolean") ||
        (launchVersion !== undefined && (!count(launchVersion) || reset !== true || !available))
      )
        return;
      const values: unknown[] = ids;
      if (
        !Array.from(values).every(
          (id) => typeof id === "string" && id.length > 0 && id.length <= 200,
        )
      )
        return;
      for (const id of values)
        if (typeof id === "string") {
          if (launchVersion !== undefined) callback(id, available, true, launchVersion);
          else if (reset === true) callback(id, available, true);
          else callback(id, available);
        }
    };
    ipcRenderer.on("terminal:availability", listener);
    return () => {
      ipcRenderer.removeListener("terminal:availability", listener);
    };
  },
  onExit(callback) {
    const listener = (_event: IpcRendererEvent, id: unknown, code: unknown) => {
      if (nonempty(id) && typeof code === "number" && Number.isSafeInteger(code))
        callback(id, code);
    };
    ipcRenderer.on("terminal:exit", listener);
    return () => {
      ipcRenderer.removeListener("terminal:exit", listener);
    };
  },
};
if (settingsPreload) {
  const keys = [
    "subscribeView",
    "editSound",
    "editArguments",
    "editAgent",
    "attach",
    "detach",
    "kill",
    "input",
    "resize",
    "acknowledge",
    "onData",
    "onExit",
    "onTerminalAvailability",
    "pasteTerminal",
    "copyTerminalSelection",
    "writeTerminalClipboard",
    "openTerminalLink",
    "copyTerminalLink",
    "isDevelopment",
    "workspace",
    "onWorkspaceChange",
    "sounds",
    "configStatus",
    "decideConfig",
    "openConfigFolder",
    "onConfigChange",
    "checkReadiness",
    "setupState",
    "saveSetup",
    "onSetupChange",
    "listTerminalFonts",
    "listThemes",
    "openThemesFolder",
    "restartToUpdate",
    "copyHost",
    "localAgentInstall",
    "githubSignIn",
    "repositoryRequirements",
    "hosts",
    "changeAgentSetup",
    "changeAgyPlugin",
    "scanAgents",
    "codeSuggestions",
    "scanCode",
    "editRepositories",
    "gitLabTokenState",
    "saveGitLabToken",
    "removeGitLabToken",
    "environmentState",
    "saveEnvironment",
    "removeEnvironment",
    "readShellEnvironment",
    "importEnvironment",
  ] satisfies (keyof DesktopApi)[];
  contextBridge.exposeInMainWorld("desktop", {
    ...Object.fromEntries(keys.map((key) => [key, desktop[key]])),
    copyRecipeSelection: (id: string, text: string) =>
      invokeVoid("terminal:copy-recipe-selection", id, text),
    windows: {
      onSettingsStopping: (callback: (stopping: boolean) => void) =>
        desktop.windows?.onSettingsStopping?.(callback),
    },
    confirmations: {
      onScrim: (callback: (visible: boolean) => void) => desktop.confirmations.onScrim?.(callback),
    },
    settingsWindow: {
      close: () => desktop.settingsWindow.close(),
      onEditsFlush: (callback: () => void | Promise<void>) =>
        desktop.settingsWindow.onEditsFlush(callback),
      openConfigLaunchers: () => desktop.settingsWindow.openConfigLaunchers(),
      hostSuggestion: () => desktop.settingsWindow.hostSuggestion(),
      hostResult: (code: Parameters<typeof desktop.settingsWindow.hostResult>[0]) =>
        desktop.settingsWindow.hostResult(code),
      section: () => desktop.settingsWindow.section(),
      rememberSection: (section: SettingsSection) =>
        desktop.settingsWindow.rememberSection(section),
      onSection: (callback: (section: SettingsSection) => void) =>
        desktop.settingsWindow.onSection(callback),
    },
  });
} else {
  const settingsOnly: ReadonlySet<string> = new Set([
    "editRepositories",
    "hosts",
    "copyHost",
    "githubSignIn",
    "repositoryRequirements",
    "listTerminalFonts",
    "listThemes",
    "openThemesFolder",
    "gitLabTokenState",
    "saveGitLabToken",
    "removeGitLabToken",
    "environmentState",
    "saveEnvironment",
    "removeEnvironment",
    "readShellEnvironment",
    "importEnvironment",
  ]);
  contextBridge.exposeInMainWorld("desktop", {
    ...Object.fromEntries(Object.entries(desktop).filter(([key]) => !settingsOnly.has(key))),
    sounds: {
      list: () => desktop.sounds.list(),
      read: (sound: SoundRequest) => desktop.sounds.read(sound),
      onChange: (callback: () => void) => desktop.sounds.onChange(callback),
    },
    settingsWindow: {
      open: (...args: Parameters<NonNullable<DesktopApi["settingsWindow"]>["open"]>) =>
        desktop.settingsWindow.open(...args),
      onClose: (callback: () => void) => desktop.settingsWindow.onClose(callback),
      onConfigLaunchers: (callback: () => void) =>
        desktop.settingsWindow.onConfigLaunchers(callback),
    },
  });
}
