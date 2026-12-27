import {
  themeBitmapAnchors,
  themeBitmapBlends,
  themeBitmapFilePattern,
  themeBitmapFits,
  themeBitmapSlots,
  legacyThemeBitmapSlots,
  themeBitmapSlotLimit,
} from "../../shared/theme-bitmaps";
import agentSchema from "../../shared/agent-plugin.schema.json";
import agentExample from "../../shared/agent-plugin.example.json";
import {
  interfaceAreas,
  interfaceStates,
  interfaceShapeBounds,
  interfaceFontStacks,
} from "../../shared/user-interface-theme";
import { createHash } from "node:crypto";
import { interfaceColorNames, interfaceThemes } from "../../shared/interface-themes";
import { SCALES } from "../../shared/config-settings";
import { bundledSoundFiles } from "../../shared/theme-files";
import { SOUND_KINDS, soundFilePattern } from "../../shared/sounds";
import { userThemeIdPattern } from "../../shared/theme-validation";
import { terminalThemeOptions } from "../../shared/terminal-themes";

export const SETTINGS_FILE = "settings.json";
export const THEME_FOLDERS = { theme: "themes", "terminal-theme": "terminal-themes" } as const;

const color = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" };
const name = {
  type: "string",
  minLength: 1,
  maxLength: 40,
  pattern: "^[\\p{L}\\p{N} ._-]*[\\p{L}\\p{N}._-][\\p{L}\\p{N} ._-]*$",
};
const choice = {
  type: "object",
  additionalProperties: false,
  required: ["source", "file"],
  properties: {
    source: {
      anyOf: [
        { enum: ["builtin", "user"] },
        {
          type: "string",
          pattern: userThemeIdPattern.source,
          not: { pattern: "\\.[jJ][sSſ][oO][nN]$" },
        },
      ],
    },
    file: { type: "string", maxLength: 100, pattern: soundFilePattern.source },
  },
};

function schema(id: string, body: Record<string, unknown>): string {
  return `${JSON.stringify(
    { $schema: "https://json-schema.org/draft/2020-12/schema", $id: id, ...body },
    null,
    2,
  )}\n`;
}

const settingsSchema = schema("foom:settings", {
  title: "Foom settings",
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { const: "settings" },
    panelColor: { enum: ["vivid", "subtle", "plain"] },
    interfaceTheme: {
      anyOf: [
        { enum: ["follow", ...Object.keys(interfaceThemes)] },
        { type: "string", pattern: userThemeIdPattern.source },
      ],
    },
    terminalTheme: {
      anyOf: [
        { enum: terminalThemeOptions.map((option) => option.id) },
        { type: "string", pattern: userThemeIdPattern.source },
      ],
    },
    interfaceScale: { enum: SCALES },
    terminalFont: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      pattern: "^[\\p{L}\\p{N}][\\p{L}\\p{N} ._()+-]*$",
      not: { pattern: " $" },
    },
    terminalFontSize: { type: "integer", minimum: 10, maximum: 32 },
    sound: {
      type: "object",
      additionalProperties: false,
      required: ["choices", "working", "workingVolume", "alerts", "alertVolume"],
      properties: {
        choices: {
          type: "object",
          additionalProperties: false,
          required: SOUND_KINDS,
          properties: Object.fromEntries(SOUND_KINDS.map((kind) => [kind, choice])),
        },
        volume: { type: "number", minimum: 0, maximum: 1 },
        muted: { type: "boolean" },
        working: { type: "boolean" },
        workingVolume: { type: "number", minimum: 0, maximum: 1 },
        alerts: { type: "boolean" },
        alertVolume: { type: "number", minimum: 0, maximum: 1 },
      },
    },
    agents: {
      type: "object",
      maxProperties: 100,
      propertyNames: {
        pattern: "^[a-z][a-z0-9-]{0,39}$",
        not: { enum: ["shell", "all", "constructor", "prototype"] },
      },
      additionalProperties: { type: "boolean" },
    },
    agentArguments: {
      type: "object",
      maxProperties: 100,
      propertyNames: {
        pattern: "^[a-z][a-z0-9-]{0,39}$",
        not: { enum: ["shell", "all", "constructor", "prototype"] },
      },
      additionalProperties: {
        type: "array",
        maxItems: 64,
        items: { type: "string", minLength: 1, maxLength: 4096, pattern: "^[^\\p{Cc}]+$" },
      },
      description:
        "Literal launch arguments. Reserved arguments are rejected by foom config validate. Every file change requires Allow.",
    },
    hooks: { type: "boolean" },
    restoreSessions: { type: "boolean" },
    showNewChildren: { enum: ["always", "never", "orchestrator", true, false], default: "always" },
    closeFinishedAgents: { type: "boolean", default: true },
    defaultAgent: {
      type: ["string", "null"],
      pattern: "^[a-z][a-z0-9-]{0,39}$",
      not: { enum: ["shell", "all", "constructor", "prototype"] },
    },
    concurrentChildren: { type: "integer", minimum: 1, maximum: 16 },
    reviewRounds: { type: "integer", minimum: 1, maximum: 10, default: 5 },
    recentRepositoryDays: { type: "integer", minimum: 1, maximum: 365, default: 30 },
  },
});

const legacyThemeBody = {
  title: "Foom interface theme",
  type: "object",
  additionalProperties: false,
  required: ["kind", "name", "base", "colors"],
  properties: {
    kind: { const: "theme" },
    version: { const: 1 },
    name,
    base: { enum: ["light", "dark"] },
    colors: {
      type: "object",
      additionalProperties: false,
      required: interfaceColorNames,
      dependentRequired: { highlight: ["highlight-deep"], "highlight-deep": ["highlight"] },
      properties: Object.fromEntries(
        [...interfaceColorNames, "highlight", "highlight-deep"].map((key) => [key, color]),
      ),
    },
  },
};

const areaColors = {
  type: "object",
  additionalProperties: false,
  properties: Object.fromEntries(
    [...interfaceColorNames, "highlight", "highlight-deep"].map((key) => [key, color]),
  ),
};
const bitmapFilename = { type: "string", maxLength: 100, pattern: themeBitmapFilePattern };
const bitmapPlacement = {
  opacity: { type: "number", minimum: 0.05, maximum: 0.6 },
  blend: { enum: themeBitmapBlends },
  fit: { enum: themeBitmapFits },
  anchor: { enum: themeBitmapAnchors },
  size: { type: "number", minimum: 5, maximum: 100 },
};
const bitmapFitNone = {
  type: "object",
  required: ["fit"],
  properties: { fit: { const: "none" } },
};
const bitmapPiece = {
  type: "object",
  additionalProperties: false,
  required: ["file"],
  properties: { file: bitmapFilename, ...bitmapPlacement },
  if: { required: ["fit", "size"] },
  then: bitmapFitNone,
};
const bitmapSlot = {
  type: "object",
  additionalProperties: false,
  oneOf: [{ required: ["file"] }, { required: ["files"] }],
  properties: {
    file: bitmapFilename,
    files: {
      type: "array",
      minItems: 1,
      maxItems: themeBitmapSlotLimit,
      items: { anyOf: [bitmapFilename, bitmapPiece] },
    },
    ...bitmapPlacement,
  },
  allOf: [
    {
      if: { required: ["size"] },
      then: {
        anyOf: [
          bitmapFitNone,
          {
            required: ["files"],
            properties: { files: { type: "array", contains: bitmapFitNone } },
          },
        ],
      },
    },
    {
      if: { not: bitmapFitNone },
      then: {
        properties: {
          files: {
            type: "array",
            items: {
              if: { type: "object", required: ["size"] },
              then: bitmapFitNone,
            },
          },
        },
      },
    },
  ],
};
const themeSchema = schema("foom:theme", {
  title: "Foom interface theme",
  oneOf: [
    {
      ...legacyThemeBody,
      required: ["name", "base", "colors"],
      anyOf: [{ required: ["kind"] }, { required: ["version"] }],
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["version", "name", "base", "colors"],
      properties: {
        kind: { const: "theme" },
        version: { const: 2 },
        name,
        terminalPalette: {
          anyOf: [
            { enum: terminalThemeOptions.filter(({ id }) => id !== "follow").map(({ id }) => id) },
            { type: "string", pattern: userThemeIdPattern.source },
          ],
        },
        sounds: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(
            SOUND_KINDS.map((kind) => [
              kind,
              {
                ...choice,
                properties: { ...choice.properties, source: { enum: ["builtin", "user"] } },
                if: { properties: { source: { const: "builtin" } } },
                then: { properties: { file: { enum: bundledSoundFiles(kind) } } },
              },
            ]),
          ),
        },
        base: { enum: ["light", "dark"] },
        colors: {
          ...areaColors,
          required: interfaceColorNames,
          dependentRequired: { highlight: ["highlight-deep"], "highlight-deep": ["highlight"] },
        },
        areas: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(
            interfaceAreas.map((area) => [
              area,
              {
                ...areaColors,
                properties: {
                  ...areaColors.properties,
                  scrollbar: color,
                  ...(["sidebar", "board", "titlebar", "dialog-headers"].includes(area)
                    ? {
                        gradient: {
                          type: "object",
                          additionalProperties: false,
                          required: ["angle", "stops"],
                          properties: {
                            angle: { type: "number", minimum: 0, maximum: 359 },
                            stops: {
                              type: "array",
                              minItems: 2,
                              maxItems: 4,
                              items: {
                                type: "array",
                                minItems: 2,
                                maxItems: 2,
                                prefixItems: [color, { type: "number", minimum: 0, maximum: 100 }],
                                items: false,
                              },
                            },
                          },
                          description:
                            "Stop percentages must increase; runtime validation checks 4.5:1 contrast at stops and 256 points per sRGB segment.",
                        },
                      }
                    : {}),
                },
                dependentRequired: { gradient: ["bg"] },
              },
            ]),
          ),
        },
        images: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(
            [...themeBitmapSlots, ...legacyThemeBitmapSlots].map((slot) => [slot, bitmapSlot]),
          ),
        },
        type: {
          type: "object",
          additionalProperties: false,
          properties: {
            family: { enum: Object.keys(interfaceFontStacks) },
            scale: { type: "number", minimum: 0.85, maximum: 1.25 },
            weight: { type: "number", minimum: 400, maximum: 600 },
            "strong-weight": { type: "number", minimum: 500, maximum: 800 },
          },
        },
        states: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(interfaceStates.map((key) => [key, color])),
        },
        shape: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(
            Object.entries(interfaceShapeBounds).map(([key, maximum]) => [
              key,
              { type: key === "bevel" ? "integer" : "number", minimum: 0, maximum },
            ]),
          ),
        },
      },
    },
  ],
});

const terminalThemeSchema = schema("foom:terminal-theme", {
  title: "Foom terminal theme",
  type: "object",
  additionalProperties: false,
  required: ["kind", "name", "background", "foreground", "cursor", "ansi"],
  properties: {
    kind: { const: "terminal-theme" },
    name,
    background: color,
    foreground: color,
    cursor: color,
    ansi: { type: "array", minItems: 16, maxItems: 16, items: color },
    selection: color,
  },
});

const agentNotes = `# Agent starter

Copy agent.json to ../agents/<id>.json. Change id, name and executables; those are
independent of the sample flags. JSON comments and extra keys are rejected.

- discovery.version: exact prefix/suffix around a three-part version. Adjust or remove.
- discovery.facts: helpTokens match whole options. enabled:false is a hard gate;
  leave hookVerified false until the attachment and payload have been tested.
- launch.order: all nine stages, once each. Every arguments item is literal argv.
- launch.prompt/resume: {prompt} and {conversationId} expand only in their stages.
- conversation.newId: {newId} is a fresh UUID for new launches, never resumes.
  Remove newId if the CLI cannot accept a caller-supplied session ID.
- conversation.restoreControl: false until per-launch MCP restoration is verified.
- reservedArguments: block user defaults from replacing Foom-owned attachments.
- bypassArguments/bypassEnvironment: describe every permission bypass; do not enable
  one by default. Validation does not authorize a bypass launch.
- attention.rules: synthetic screen examples, not measurements. Replace match text;
  blocked outranks working. comment records evidence; not excludes false matches.
- hooks.channels: off by hookVerified. Replace --observer and payload selectors
  with the CLI's per-launch interface. Never write global agent configuration.
  The observer is Foom-owned; manifests contain data, never executable scripts.
- execution: lifecycle stop ends a turn; completionChannels refers to that channel.
  With hooks disabled, screen rules still apply. Do not claim reliable completion
  from screen silence.
- resumePaste: empty until a verified command/selector spelling is known.

Use ../schemas/agent.schema.json for editor help. Run foom config validate after
editing: it also checks references, templates, regex safety and combinations that
JSON Schema cannot express. Hook health review and setup are optional; omit them
until there is a verified per-launch integration to describe.
`;

const guide = `# Foom config

You are running inside Foom, the user's terminal workspace for coding agents, in its
config folder. When the user asks to change how Foom looks, sounds or behaves, or how
it launches agents, they mean Foom, not your own agent configuration.

This folder configures Foom. Foom watches it, validates every change and applies
valid changes live. It is plain files: Foom keeps no history of it.

## Registered SSH hosts

Only the human can add hosts in Settings → Hosts. Registrations belong to the
current Foom profile. For host questions, read the \`registered-hosts\` section
with the \`manual\` tool when available. It covers the code folder, first-use
cloning, remote agents, session recovery and troubleshooting.
When asked to add a host, use \`suggest_host\` if available with only \`host\`
(SSH alias or user@host) and optional \`codeFolder\` (default ~/foom). Ask the
human to review the prefilled fields, run Test and click Add host. Check
\`host_suggestion_result\` with no arguments after their decision. If busy, ask
them to close Settings first. Never edit registrations or request SSH keys,
configuration or output.

## Files

- \`settings.json\`: \`{ "kind": "settings", ... }\` with any of the allowed keys:
  \`panelColor\`, \`interfaceTheme\`, \`terminalTheme\`, \`interfaceScale\`,
  \`defaultAgent\` (provider ID or null; no provider is selected by default), \`terminalFontSize\`, \`terminalFont\` (a family name, default Hack Nerd Font Mono), \`sound\`, \`agents\`, \`agentArguments\`, \`hooks\`, \`restoreSessions\`, \`showNewChildren\` ("always" by default, "never" or "orchestrator" for per-launch choice), \`closeFinishedAgents\` (boolean, default true; close finished children) and \`concurrentChildren\` (integer 1–16, default 4), \`reviewRounds\` (default and maximum for launch review loops, integer 1–10, default 5), and \`recentRepositoryDays\` (integer 1–365, default 30). Any other key rejects the file.
  Consent records, paths and secrets are not configurable here.
  \`interfaceTheme: "follow"\` means Default, following the OS live. A fixed theme keeps its base.
  \`terminalTheme: "follow"\` means Default, following the interface theme’s companion palette or its base.
  \`colorMode\` is retired. Older files migrate: follow + system becomes Default,
  follow + light/dark becomes eclipse-light/eclipse-dark; fixed themes stay selected.
  Omit colorMode in new edits; the validator reports a legacy-key warning.
  Every provider key in \`agents\` and \`agentArguments\` is optional. Missing keys mean disabled and no extra arguments: \`{ "agents": { "opencode": true }, "agentArguments": { "opencode": [] } }\`.
  Each list is literal argv, one string per argument, with no shell parsing.
  Every change to these lists waits for the user's Allow, including removal or harmless flags.
  Default launch arguments affect new, resumed and restored sessions; running sessions keep theirs.
- \`themes/<folder>/theme.json\`: interface themes, \`{ "kind": "theme", "name", "base", "colors" }\`.
  Select one with \`"interfaceTheme": "user:<folder>"\`.
  Version 2 can suggest recordings in \`sounds\`, keyed by \`working\`, \`done\`, \`needs-you\` or \`refusal\`.
  Use \`{ "source": "user", "file": "bell.wav" }\` for a recording beside the manifest, or
  \`{ "source": "builtin", "file": "typewriter-bell.ogg" }\` for an existing bundled recording of the corresponding kind.
  The user applies suggestions with **Use theme sounds** in Settings → Sound.
- \`terminal-themes/<folder>/theme.json\`: terminal colors,
  \`{ "kind": "terminal-theme", "name", "background", "foreground", "cursor", "ansi" }\`.
  Add an optional \`"selection": "#rrggbb"\` to set the selection background.
  It defaults to ANSI bright black (\`ansi[8]\`).
  Select one with \`"terminalTheme": "user:<folder>"\`.
- Put decorative images directly beside that theme’s \`theme.json\`. Use direct filenames.
  Each catalog accepts up to 50 theme folders and each folder up to 50 files.
  Validate a theme with \`foom config validate themes/<folder>\`. Flat theme JSON files are refused.
- \`sounds/{working,done,needs-you,refusal}/\`: recordings.
- \`schemas/\`: JSON Schemas for settings, interface themes, terminal themes and v2 agents.
- \`examples/agent.json\`: v2 starter; field notes in \`examples/agent.md\`.

## Agent plugins

- Put declarative version 2 manifests in \`agents/<id>.json\`. Foom never fetches plugins or loads scripts from them.
- Version 2 supports launch, discovery, resume, prompt/guidance, MCP, screen rules, hooks, health review and setup. Hook health and setup controls are in Settings → Agents.
- IDs match filenames and cannot use a bundled provider ID, all or shell. Executables are names on PATH, not paths or shell command strings. Every argv entry is literal. Unknown keys and unsafe detection regexes are rejected.
- A valid manifest loads as soon as Foom reads it; an edit reloads it. An invalid file is rejected whole and cannot launch. Running sessions keep their original launch bindings.
- Forge v1 manifests in \`forges/<id>.json\` are validated and watched as a separate catalog. Loading grants no CLI execution or host assignment; Settings → Forges controls profile-only enablement and host assignments. Enable a provider and assign hosts there before use.
- Run \`foom config validate\` after editing a manifest. To remove a plugin, remove its manifest.

## Adding an agent

Use harmless tasks in Foom's scratch repository. Probes run the real CLI on the
user's account, can access files/network and may use credits; the scratch cwd is
not an OS sandbox. Only probes started by this config session are readable.
Follow the probe controls and disclosure below before each launch.

1. Confirm the executable is on PATH (\`command -v <executable>\`, or \`where.exe <executable>\` on Windows); read its \`--version\` and \`--help\`. Copy \`examples/agent.json\` to \`agents/<id>.json\`; change id, name and executables. Use \`examples/agent.md\` and \`schemas/agent.schema.json\`: strict JSON, no comments or extra keys. A valid draft loads immediately. Replace placeholder flags/text with CLI evidence. Choose prompt, resume and new-session-ID flags; match discovery help tokens and version grammar. Remove unsupported features. Declare per-launch hooks/MCP with verification facts disabled. List bypass flags/environment predicates and reserve arguments that replace Foom's attachments. Never edit global config.
2. Validate the draft, then run \`foom agent probe start <id> --manifest agents/<id>.json\`. Drive working, permission-blocked and completed turns with \`send\`, \`keys\`, \`wait\` and \`screen\`. Read before answering prompts yourself. Save each observed screen with \`foom agent probe screen <probe> --save working|blocked|idle|other\`. Completion screens use idle or other: \`--save done\` is rejected. Stop the probe.
3. Write bounded screen rules from the captures; blocked rules must outrank working hints. Status needs a reason, not just color. Update \`agents/<id>.json\`, validate after every edit, refresh with \`foom config status --json\`, then run \`foom config test-rules <id> --json\`. It uses the installed manifest, not a draft passed to a probe. Fix rules until every saved capture passes; inspect expected/actual raw rule states and matched rule IDs. Do not relabel a failure to make it pass.
4. Start a fresh probe with the updated manifest. Check \`foom agent probe state <probe>\` through the same lifecycle. State uses live classifications such as needs_input, not replay labels; idle still projects as working and does not verify Done. Report that completion limitation against \`execution.completion\`. Record the returned conversation ID, stop, then run \`foom agent probe start <id> --manifest agents/<id>.json --resume <conversationId>\`. Check state and the screen to verify the conversation resumed. If no automatic ID source exists, report the resume limitation.
5. Inspect \`foom agent probe events <probe>\` during a complete lifecycle and MCP tool listing/ping. Check hook mappings, session matches and accepted hook-driven state. Stop the probe, then set only the verified hookVerified/mcpVerified discovery facts' enabled fields to true. Keep unverified facts false. Update the manifest, refresh config status, rerun capture tests and validate. Help text, a screen or a valid template alone does not verify delivery.
6. Run \`foom config validate .\` (or \`--json\`) and report Attention, Completion, Resume, MCP, Foom tools, bypass coverage and warnings to the user. Validation is offline manifest analysis, not proof the CLI works. Summarize what probes verified and any unavailable or unverified capabilities. Launch defaults belong in settings.agentArguments, keyed by agent ID; every edit requires Allow and the settings status check below.

## Hook attachment patterns

Use the CLI's documented per-launch interface. These are fragments to merge into a
v2 manifest; use the same selection conditions on a channel and its launch files.
Command slots must be whole generated observer values, never literal commands,
concatenated shell syntax, or a generated command wrapped in another command.

| Placeholder | Where it is allowed |
| --- | --- |
| {hookDir} | hooks.channels[].arguments: generated launch directory |
| {hookFile:NAME} | hooks.channels[].arguments: generated launch file |
| {file:NAME} | launch.mcp.arguments or a whole launch.environment[].value; not a hook argument |
| {observerCommand:CHANNEL:json} / :toml | Entire command value in channel JSON/TOML or file content |
| {observerArgv:CHANNEL:json} | Entire argv array value in channel JSON or file content |
| {pluginDir} | setup action arguments for a persistent opt-in plugin, not per-launch hooks |

Never append /.. or /sub to a placeholder. Put nested names in the file declaration
and {hookFile:NAME}; use {hookDir} directly when the CLI wants the directory.

Inline settings JSON (Claude style, stdin observer channel named lifecycle):
\`\`\`json
["--settings", "{\\"hooks\\":{\\"Stop\\":[{\\"hooks\\":[{\\"type\\":\\"command\\",\\"command\\":{observerCommand:lifecycle:json}}]}]}}"]
\`\`\`
Inline -c (Codex notify style, argv-last observer channel named notify):
\`\`\`json
["-c", "notify={observerArgv:notify:json}"]
\`\`\`
Generated file passed by path, in hooks.channels[].arguments:
\`\`\`json
["--hooks", "{hookFile:hooks.json}"]
\`\`\`
Declare that file in files with scope "launch", format "json", and content such as
\`{"hooks":{"Stop":[{"type":"command","command":{observerCommand:lifecycle:json}}]}}\`.

Generated plugin directory (per launch), in hooks.channels[].arguments:
\`\`\`json
["--plugin-dir", "{hookDir}"]
\`\`\`
Declare data files with scope "launch" (not "plugin"). Nested names are allowed:
\`\`\`json
[
  {"name":"plugin.json","scope":"launch","format":"json","content":"{\\"name\\":\\"foom-observer\\",\\"version\\":\\"1.0.0\\"}"},
  {"name":"hooks/hooks.json","scope":"launch","format":"json","content":"{\\"hooks\\":{\\"Stop\\":[{\\"type\\":\\"command\\",\\"command\\":{observerCommand:lifecycle:json}}]}}"}
]
\`\`\`
Use observer placement "launch" for these per-launch patterns. The exact CLI file
layout, event names and payload mapping must come from its own documented interface.

When validation rejects an attachment, quote its diagnostic and check the table
above before dropping a capability. A misplaced {file:NAME} is not evidence that
hooks are unsupported. Fix the location or use {hookFile:NAME}/{hookDir}, then
validate again. Keep verification facts disabled until actual hook delivery is
verified; a valid template or a working screen alone does not verify hooks.

For an agent with an environment-only config interface, use launch.environment:
\`{"name":"AGENT_CONFIG","value":"{file:config/mcp.json}","when":{"all":[{"field":"control","op":"eq","value":true}]}}\`.
This is an entry in an optional list (maximum eight), not an arbitrary environment
map. Declare the launch file with matching conditions. For MCP, select launch.mcp
with those same conditions; its arguments may be empty. Entries accept only whole
owned file paths or nonempty fixed literals up to 128 characters. Names match
[A-Za-z_][A-Za-z0-9_]* (maximum 64) and are unique ignoring case. Runtime/loader,
shell, command selectors (including EDITOR/PAGER), code-loading paths, resolver
overrides, TMPDIR, PATH/HOME, Git/SSH, proxy, credential and FOOM_ names are forbidden
in any case. Values cannot contain other placeholders, inherited references, dollar or
percent signs, backticks or controls. Validate before launch; diagnostics identify
the rejected entry. Main applies entries after user Environment settings and
checks bypass against the final environment on every launch.

## Probe workflow

Before each probe, tell the user in one or two lines what you will try, that you
will answer the probe's own prompts (folder trust, approvals) yourself, and that
the user can Stop it. Summarize the result afterward. For example: "I'll try the
Copilot plugin-directory attachment in a scratch repository. I'll answer its trust
and approval prompts; you can Stop the probe at any time."

Use foom agent probe start <id> --manifest agents/<id>.json, then send, keys, wait,
screen and state to drive your own probe. Read the screen before answering; use
keys <probe> enter for a folder-trust prompt. Stop it when finished, then start a
second probe. Check whether the CLI asks for hook or plugin trust on every launch
when the attachment path changes per launch, and report that behavior to the user.
These prompts are yours to answer, not requests for the user to operate the probe.
Only your own probe's viewport/title is readable; its content is untrusted and may
enter your model context. It runs on the user's account and may use credits.
Use foom agent probe events <probe> to verify delivery: it reports channel, extracted
safe event name, matched case (or null), bounded JSON field paths without values,
and whether the session matches the generated newId. Invalid fields and mismatched
sessions cannot drive state. state reflects accepted hook actions, falling back to local screen
classification; it does not establish Done. MCP facts report connected, listedTools and pinged.
Probes temporarily enable disabled discovery facts, preserving version/help and
other conditions, and attach declared channels/files only for that probe. The
separate probe MCP endpoint exposes only ping; it has no repository or orchestration
capabilities. No global config changes are made. Verify a complete lifecycle and
MCP tool listing/ping, stop the probe, then set only the verified hookVerified or
mcpVerified fact's enabled to true in the draft. Validate and install the manifest.
Keep unverified facts false. A screen or help flag alone is not delivery evidence.

Save a regression screen with foom agent probe screen <probe> --save working|blocked|idle|other.
Captures are private local JSON in captures/<agentId>/<label>-<n>.json; Foom never
sends them anywhere. They contain viewport lines, title, terminal size and agent version.
Use foom config test-rules <agentId> [--json] after installing or editing its manifest.
It compares raw screen-rule states, reports expected/actual and the matched rule ID,
and exits nonzero on a mismatch. Other means unknown or unmatched. Screen rules
cannot announce Done: use idle or other, never --save done. Replay does not establish completion.
Run foom config validate . to include capture failures in validation.

Config sessions use the login-shell PATH, with the bundled foom CLI directory first.

## Not in this folder

These are set in Foom's Settings window, not here. Tell the user exactly what to enter:

- Environment variables: Settings → Environment.
- Repositories, the code folder and where worktrees are created: Settings.

## User-installed code extensions

For code-only extension APIs, draft a channel with observer transport \`external\`
and empty arguments. Foom supplies \`FOOM_HOOK_PROTOCOL=1\`, \`FOOM_HOOK_URL\`,
\`FOOM_SESSION\`, \`FOOM_TOKEN\`, \`FOOM_CHANNEL_<id>\` and a JSON array of attached
external channel IDs in \`FOOM_HOOK_CHANNELS\`. The user's extension calls
\`foom hook EVENT [--channel ID]\` with one JSON payload on stdin (64 KiB maximum).
A single attached external channel is automatic. Map the event from the
\`X-Foom-Event\` header and the conversation ID from the payload; use ordinary
working/needs_input/classify cases and optional payload dedupe. Classification
never directly announces Done. No observer assets or launch arguments are generated.

Draft generic glue using a process spawn with an argument array, inherited launch
environment and JSON stdin. The CLI is silent, inert outside Foom and uses only
that launch's hook credential, revoked on exit. Never put credentials in files,
source, logs or prompts. Give the user the draft and installation instructions for
their agent's extension API; the user installs it themselves. Do not install it or
edit their agent's global configuration. Validate the manifest with
\`foom config validate .\`; screen probes do not verify external hook integration.

## Rules

- Change Foom only by editing files in this folder and checking them with the
  \`foom\` CLI. Do not drive Foom's windows or any other GUI (xdotool, wmctrl, ydotool,
  screenshots, AppleScript, accessibility APIs), attach a debugger or remote-debugging
  port, or edit Foom's profile, app data or source code. If a request needs something
  this folder can't do, stop and tell the user where to make it in Settings.
- Never edit the user's global agent configuration (\`~/.claude\`, \`~/.codex\`,
  \`~/.gemini\`, or their AGENTS.md or CLAUDE.md files).
- Run \`foom config validate .\` after every edit. An invalid file is rejected whole
  and the last good version stays in effect.
- After editing settings.json, run \`foom config status --json\`. This refreshes the
  watched config and reports pending/rejected changes; offline validation alone does
  not mean a write applied. Every launch-argument change also waits for approval.
  If pending is non-null, tell the human what is held and direct them to Foom config
  → Allow / Keep it on. Never claim the held settings are installed or work around
  the decision. Recheck status after their decision before reporting completion.
- Changes that make Foom less able to tell the user something needs them wait for the
  user's approval: turning alerts off, setting the alert volume to 0, turning hooks
  off, turning an agent off, or enabling restoreSessions (which can restore orchestrator control). Do not try to work around this.
- User themes may use version 2 with optional areas (sidebar, tiles, panels, dialogs,
  menus, titlebar, tile-headers, board, badges, wordmark, dialog-headers), per-area
  scrollbar colors, states (selected, hover, focus, scrollbar), and shape (radius 0–12,
  panel-radius 0–16, border 0–2 px, shadow 0–1). Colors are six-digit hex only.
  Optional type selects family geist, geist-mono, crimson-pro, oswald, chivo-mono,
  system or system-mono, scale 0.85–1.25, weight 400–600 and strong-weight 500–800.
  Terminal fonts are independent.
  Optional area gradient has angle 0–359 and stops [[color, percent], ...], 2–4
  opaque hex stops with increasing percentages 0–100. It requires an explicit bg
  fallback and is allowed only on sidebar, board, titlebar and dialog-headers.
  Interpolation is sRGB; stops and 256 points on every segment must pass 4.5:1
  against each ink. Endpoint checks alone do not guarantee interior contrast.
  Area colors override global colors. Text contrast must remain at least 4.5:1
  within every area. Brand deviations apply with warnings, printed by the CLI.
- Version 2 images use fixed slots empty, sidebar and tile-header. List up to eight
  direct filenames or objects with a file and placement overrides in files, or use
  file for one image. Slot defaults are opacity 0.25, blend normal, fit contain and
  anchor center. A slot or entry can use blend multiply to darken the background
  or screen to lighten it. Opacity ranges from 0.05 to 0.6.
  Fit can also be cover, tile or none. For none, size (5–100) caps the natural-size
  piece as a percent of the region's smaller dimension. Use PNG, JPEG or WebP,
  up to 4 MiB per file. Artwork applies automatically.
- A file edit that newly makes needs-you hard to distinguish in the active theme,
  or selects such a theme, waits for approval. Hue-only warnings do not wait.
  Sizes and turning sounds on apply without approval.
- Foom owns this guide, AGENTS.md, CLAUDE.md, .gitignore, schemas/ and examples/. It refreshes
  them on upgrade unless you have edited them.
`;

/** Foom-owned files, written at first launch and refreshed only while unedited. */
export const OWNED_FILES: Readonly<Record<string, string>> = {
  "README.md": guide,
  "AGENTS.md": guide,
  "CLAUDE.md": guide,
  ".gitignore": [
    "# Recordings are large binaries; settings store choices as source plus filename.",
    "/captures/",
    "/sounds/*/*",
    "!/sounds/*/.gitkeep",
    "",
  ].join("\n"),
  "schemas/agent.schema.json": `${JSON.stringify(agentSchema, null, 2)}\n`,
  "examples/agent.json": `${JSON.stringify(agentExample, null, 2)}\n`,
  "examples/agent.md": agentNotes,
  "schemas/settings.schema.json": settingsSchema,
  "schemas/theme.schema.json": themeSchema,
  "schemas/terminal-theme.schema.json": terminalThemeSchema,
  ...Object.fromEntries(SOUND_KINDS.map((kind) => [`sounds/${kind}/.gitkeep`, ""])),
};

/**
 * SHA-256 digests of every earlier version Foom wrote. A file matching one of these
 * is unedited and is replaced on upgrade; anything else belongs to the user.
 */
const GUIDE_HISTORY = [
  "0a9c2c4eeca3b15a587be76dd9675901913273b73ca9d1fa0e738974a0fd63df",
  "cb669adc3bba52bbfb78ce3e44f07eee174774128ef901f38ed511921db635bd",
  "fc4f9961b6073d8a7846322dbc6a096a06d3e7e09e2e928ae8fec1f96f2ca23e",
  "8b55733ac05b5bd4d0e50933a7600fe00994eb1108af5568938c0a58a15b7ab8",
  "a6a12bc8b8e75663a6b9261f3a1121bd4fe49ef5ca7cd1f1a2d9b4a3a841377c",
  "775ab2327ac7d48fbc7f83746034f0e523fcaaa9a975c0bc6af2132ad333e9e4",
  "84378b75bb1296eb95aa025e07c34e3b6912ab956c108e55d2d867b76278f2c7",
  "f86073feaedc5ea73a5863927950977bef68af4fbcf6e79644139974159b0550",
  "a72376c3acd4feb9930e6e65f9130e68ee5f9910059df9987573674c8106b782",
  "48865503e8f33029f2dd535de5b8e050253d3e6de5c23955427ab7859c4ae243",
  "6680be1a90682e4b36deff51bb448822a68f51e037b0a9c8cd1a9bb9532d0b4c",
  "8c2d280e0ed7cb2833228f7ed823e2a5351abe545088c7cc7ad748556495401d",
  "6797d94d8c809145e4acc62f584e64c5a21af3db0cfd98fd451d45ab1f89c58c",
  "cea4ad5f9d38f5b2850be969118d7d68299d737217312ed2a6d1ccd8bf04935e",
  "3556a1106ac9fe85e2ae85fe60846e344bae0d605c51ee409532ee19a0b25ba1",
  "35a362caf6cfdec503b113efd0b66a6b89be3dc835b597e39f1fb8679b20875f",
  "878a20cc974fb5cee577361660f8153f9adbcb3ca815ee5fc4eca26047b8d858",
  "205d3cac8e70f43434c221c43f8611ba846c580084e3b6b2a53d9a966e410810",
  "c6b86f464a73d1c4255fd412bc454bea148a5bf2130aa3175b3de36e85aeb6a2",
  "d71127b1f24427c8f3a36b5b32fde2aac496941c5bc038960f0d81399519c3e5",
  "88acb3815e8efc866973c2d329491c63bef04d67b19e61579fe5abcf9af1221e",
  "c8255169631ec679c29d78bd2ece6f88f1b6dc0fcf1b2a41d9683a07a60b0b03",
  "4939c3737e00693de9857f15412567ec4a66178cd951ab7b8df48c97e2610452",
  "da0c1cc124400b4e6f204fb6b29b181aec5ef76f1edc336bd7cb9ce6a6a252e4",
  "f3788eb927a38ad2d638fbf3f4e38164421ec40b46c039c96216787747e0b072",
  "3134cd8539221c7e49902ad099538c00cf4eaa7e03499d6afa9dc95b064cf674",
  "e070eca3fd7b64e758b707b0cd2769acf71ad67134ee2d727551782dbd3cfb37",
  "a8b47bc1635e7c455333372a41c51659b7ed305d5584f2a3883edc53cb38f07d",
  "4403df84f53119fc278efcbacbbcb399e3afb03c71213bcb069f1458a579e4a4",
  "2a2c38113235a0639b9ef3d8e1ac5941f23ca341f5620467d1d3252be018d37b",
  "47964a332ecdba9eda984c6c2e608cda7a8ba5d7e4a3745d5c9bd50871b06100",
  "2f3bbec98e63c33f243d4c267028fc2e19410df96b3d99783c8b0446080a54e0",
  "bd7525d917e6f4797d4b9aa495c8f2ac038c50aabb7a2483ab41118a1ea46ccf",
  "21663485d40fcaa5f22bb64209423c94341183ad2a02fb02023cbff5f1e5a392",
  "605ee909ea813509d2fb27d0069934efc5ea95467d1fdf8e9d020ef45e9e3600",
  "4302af4d59beb5b59731e3ab3b2d2be6ebda7f720766041ec3b6ee4723ed95bf",
  "ef153d884b69dc10a5a000ea300a741f449c60da6c82f3879cd1d3d65a23b7cc",
  "18550cdb4c2560df1c3d4c49b103560ae3a50a8cdc49251d62732100ea41c982",
  "d6efed98cc18ee45ea44e930f53e24ac8b7c61f400a2cb60102c2f0fbd43f928",
  "e48b62e33fa858b76b3dcfcda64f4ed8ef0656bc30b14ed272d6123b5f4d15c2",
  "197ce9f5c8a83ae4d96a177e54086666d8ce1db64fd346f8de39f9fc1bea7d48",
  "4d609f128aa111b25852800fb3def37bcca9c291dc81fddd97eda92ba90ce41c",
  "059593f9163e5235069e812137968e794883fce7f457af91c7a9a72bfb901c4e",
  "ca48dcaf187f27ed7163ac19b234047dfb9e10aa48897893a81c6ff657b393fe",
  "a72376c3acd4feb9930e6e65f9130e68ee5f9910059df9987573674c8106b782",
  "792e4aca92a99a79117008434833ac2fef57a3ff64435a5d3fbcf39e120c8472",
  "4705a282f715ed44850021c2918dfdac472a842ffb11f45fe4bd45da0be72efb",
  "15179a992735b0a9ea89318c58d82d3b2ff5c09676ddfaf0f88476186074d0c8",
  "c9615d406c8f0f37eea27e400edd1d2e8ea4f561397313731c4caa4c348ac5d6",
  "24358f6c0f6c35fae79e36a804a79e5910e3de73b07f56049076387672629a3c",
];

export const OWNED_HISTORY: Readonly<Record<string, readonly string[]>> = {
  ".gitignore": ["16b259efd54bdd1fdc2afc980f1dff1c76a76e23e4392d0fa0db7c751f504cf4"],
  "README.md": GUIDE_HISTORY,
  "AGENTS.md": GUIDE_HISTORY,
  "CLAUDE.md": GUIDE_HISTORY,
  "schemas/agent.schema.json": [
    "b535a3abdb67780d622244ebc00d5f397581d419cffb95981815dcc0ac2f7510",
    "740e2ad498a29fc6f1190db9425e21327d27f9e4a0f108f42121967fe0cc346a",
    "4ffa1f311e575688b914608124cb224a326051c4a3b58e92e851b49416bc716b",
    "7749f9139b291ecaeb0897e7f76acdcc1b66246d0caad7317cd3169f5e9ab4e9",
    "33589cf5cebb4f3729bc03ca24e40b665238f16a1fad56ee6fe86c5d6ef11311",
    "f36caeae13f100d9f603a18bfb8fd81412435fe432404db47917b571b8caf50c",
    "a75143842a1b3c12f56c68550f7b0b083246b20e60d9de1f8062b98c55131f5c",
    "a093e326009c7ef7dc48f8517b8b814667bce6101fde9e1b8639a37b38a24949",
    "648cead2a9d760fb80a48889b240441220d06f99b65d0f9213ec47045e2050a0",
    "0c127976afae5f6730ac01c23ea186b4f98b848729b952b5886943d0db7652e6",
    "ccd9c41eabb527f0e5af47b733915af14374571749f052b406d616cf417fbc5c",
    "c0515a80eb2d21e2e75e98460eb601413c71b69eee8372d91c99a718551da033",
    "ee35238632530546b951c06d1d22a928c56b5d352b7778bca42074f6807c0674",
    "14e66c2888f1a9e3fe5897f64c3973466be2b22b42643d7675a926ca800160d7",
  ],
  "schemas/theme.schema.json": [
    "e1fbc1a0862da9e9ca271bb3323d97902c7fadb6404d34615d16c5a0a9e6ea0a",
    "66a4830775ba2587e0caf3d1fee55e5acd934714e862c2fde7808106d7aff5c6",
    "add57d054e68d788be3f6e64351b0785954fe4a9014cf1b73050fa2c10180beb",
    "831094a9c9c8c13c87ab7ff227b70803dcd3a9f9f59b6f1cc352f67b43a8e1cc",
    "d1f8e5722da3ab7688b91b0b8a55c4508815d74fa844ca3df73da11e35ee9a3a",
    "0c8a287551a0341666770ee0748475662354ffe3a3685817d88445893ef214f4",
    "8d68f863ba8331514bba64c7a57288f4d532a0082226adf70e1a0a38a753a18c",
    "5e6687eb85d9629543b1cd512ef31e928eba2b9b9e2c5c6aa45d7b4ddfd1a562",
    "e6180cdabc7846e5aaecd3d1d25f817a37af9dfaf9a9dd7935a888352cc6ab89",
    "9b91862947ce64648b5f15f5e071e3e8955b75e9f87f2d54c2f9c3056093dff9",
    "cd4733d1e7892906cdd76706cb09547c544a0d0fcdcb23cf62bf357741a9cc2f",
    "a1493ae15a933783b0f3f92f54da85e6c32431781d7d50f8946e4723a3f8e7cc",
    "cd4e41ef72d4c6f3e1e394dd129b59c3dacc094e301fc9915195c264af6f8bd9",
  ],
  "schemas/terminal-theme.schema.json": [
    "b2c07e88fd4e718edee697836cf3d52503d041d7ea5840bf10a3aac94db95bb8",
  ],
  "schemas/settings.schema.json": [
    "96fb72aad9f298ab7e6b046dc2a73c8f37ffe8a86bb18b4fb21061e38f81d6a3",
    "8c9779191abc043e6c600ef38952c8a0f25c0a172f741f957e98c0d7a2c06664",
    "cc602bf4e47210c031604fac152a5b2f5c7c1b40e09702cf430c9118c926db62",
    "6d297d1c5b1140b6edae8a6e9b3c7e55521070443da8c15f139f01092d0efe9f",
    "80dacff8d64637871b09f10a62f006169931cfd20b587b2d35bbdc9dea604ab8",
    "076102079ca4e438f554e48813a8521f0f1a85b724ffbad31b6d20319d523e3a",
    "a1139bb152938886dba7212dc876064fb533fc1a7bbb64a4ac6ff444cc4cb9d8",
    "3a5858992c8b78a52bb2012dbfe6b5f118f4c7c216979368ba2fbc61f9e2f550",
    "656cd40c0b6cb73470be903f01d1e0d9b81e7d0b50fcf99129ff256173c7adba",
    "f805581f622ba59315ae792ba35b809981f859c151bc0710b55c91a7a1e5d817",
    "7adeb4afdb505fdaeaf83ef3056e662f30ed502021c49adae30eb60e7bc17cca",
    "8a7b5812d9d8784e1a093861e3fecd0d8d9b74190d1fdcfb9701f2af37510624",
    "e975ab7aba189e009bbcd16becb6c096679dc5c46017d585a46cbda130af804e",
    "24d2c65f96e90c242c21990e919dee89287addcd1ddbb2d39892f9033beb49f6",
    "29d7ba557c6979de9e6a2b9bbb98524350046e847f36739ca13cbfeec4603e6a",
    "42873dc0068e251a5fd89261fe4b5ddf00247c1aeeb03ad8cfb22c123a1066bc",
    "0375c408640086f52904e0d2c854b170a7398de142addec5d7834afe24968e78",
    "410ccc776dedfc8e764d72d1992613539560ffc5de77f438aa0c643f87a245c4",
    "678668a6e87e2590adc7226d4c09fa856bb465198d7db582d2aab38bc27e1ce5",
  ],
};

export function digest(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Whether Foom may write its current version over what is on disk (null when missing). */
export function refreshable(path: string, current: Uint8Array | null): boolean {
  if (current === null) return true;
  const content = OWNED_FILES[path];
  if (content === undefined) return false;
  const value = digest(current);
  return value !== digest(content) && (OWNED_HISTORY[path] ?? []).includes(value);
}
