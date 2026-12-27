/** One entry per command; alternate forms stay together in the same entry. */
const commandHelp = [
  {
    prefix: "foom [--json] ",
    commands: [
      "whoami [--errors]",
      "sessions [--limit N] [--cursor ID] [--host HOST]",
      "session-state ID [--host HOST] [--include-hosts]",
      "operation-status --operation-id ID | operation-status --idempotency-key KEY",
    ],
    suffix: "",
  },
  {
    prefix: "Agents: ",
    commands: [
      "manual [--section ID] [--page N]",
      "open-preview PATH",
      "previews",
      "close-preview PREVIEW_ID",
    ],
    suffix: " (also with --json)",
  },
  {
    prefix: "Children only: ",
    commands: [
      "handoff --status done|blocked|failed --summary-file FILE|- [--link HTTPS_URL]... [--review JSON_VERDICT] --idempotency-key KEY",
    ],
    suffix: "",
  },
  {
    prefix: "Dispatchers: ",
    commands: [
      "repos [--after PATH] [--limit N]",
      "launch-orchestrator PATH --agent PROVIDER [--host HOST] --prompt TEXT [--reason TEXT] --idempotency-key KEY",
    ],
    suffix: "",
  },
  {
    prefix: "Orchestrators: ",
    commands: [
      "read-handoff ID [--seq N]",
      "create-worktree BRANCH|--pull-request N [--review] [--host HOST] --idempotency-key KEY",
      "review --pull-request N [--author CHILD_ID] [--agent PROVIDER] [--since SHA] [--focus TEXT] [--post-findings true|false] --idempotency-key KEY",
      "launch WORKTREE_ID [--pull-request N] [--host HOST] [--agent PROVIDER] [--model MODEL] [--effort EFFORT] [--prompt TEXT] [--show true|false] [--review-show true|false] [--review-rounds 0-10] [--review-agent PROVIDER] [--review-model MODEL] [--review-effort EFFORT] [--review-focus TEXT] [--review-post-findings true|false] [--review-parent-wait-minutes 1-1440] --idempotency-key KEY",
      "prompt ID --text TEXT [--sensitive] [--automatic] --idempotency-key KEY",
      "send-keys ID --keys y,enter --idempotency-key KEY",
      "stop ID --idempotency-key KEY",
      "close ID --idempotency-key KEY",
      "remove-worktree WORKTREE_ID --idempotency-key KEY",
      "tail ID [--lines 1-40]",
      "board threads [--category topics|children] [--state S] | board read THREAD [--after POST] | board post --thread ID|--new --to REPO --title T --kind K --text-file FILE|- [--questions-file FILE|-] [--link URL] --idempotency-key KEY | board resolve THREAD [--post ID] --idempotency-key KEY",
      "wait-for [ID...] [--after JSON_ID_TO_REVISION] [--timeout-ms 0-30000] | wait-for [ID...] --until-event [--after JSON_ID_TO_EVENT] [--board-after EVENT] [--timeout SECONDS] | wait-for [ID...] --until handoff|attention [--after JSON_ID_TO_EVENT] [--timeout SECONDS] | wait-for --attention [--cursor CURSOR] [--board-after EVENT] [--timeout SECONDS]",
    ],
    suffix:
      "\nOrchestration mutations wait up to 60 seconds. Exit 6 (unknown_outcome) means the action may have succeeded. Check foom operation-status --idempotency-key KEY with the same credentials; never retry with a new key.\nUse --review-rounds 0 to skip review even with --pull-request. Without a PR binding or review options, review is off. Settings → General → Review rounds sets the default and maximum for launch review loops, including PR bindings (default 5, range 1-10). Inherited counts are capped at this setting.\nConcurrent children and wait-for IDs follow Settings → General (default 4, range 1-16).\nHuman/script access: add --repository ABSOLUTE_PATH [--profile PROFILE]. Approve pairing in Foom.",
  },
  {
    prefix: "foom ",
    commands: [
      "pair --repository ABSOLUTE_PATH [--profile PROFILE] reads JSON argv arrays, one per line, for ten minutes.",
    ],
    suffix: "",
  },
  {
    prefix: "foom ",
    commands: ["--install-cli BIN_DIRECTORY", "--uninstall-cli BIN_DIRECTORY"],
    suffix: " (Windows: directory optional)",
  },
  {
    prefix: "Config sessions only: foom agent probe ",
    commands: [
      "start ID [--manifest PATH] [--resume CONVERSATION_ID]",
      "send PROBE TEXT",
      "keys PROBE esc|ctrl-c|enter|up|down|tab",
      "wait PROBE --quiet SECONDS|--timeout SECONDS",
      "screen PROBE [--save working|blocked|idle|other]",
      "state PROBE",
      "events PROBE",
      "stop PROBE",
    ],
    suffix: "",
  },
  {
    prefix: "foom ",
    commands: [
      "config status [--json] (config sessions only, read-only)",
      "config test-rules AGENT_ID [--json] (config sessions only, local screen rules)",
    ],
    suffix: "",
  },
  {
    prefix: "foom ",
    commands: ["config validate PATH [--json] (offline, read-only)"],
    suffix: "",
  },
  {
    prefix: "foom ",
    commands: ["--version", "--help"],
    suffix: "",
  },
  {
    prefix: "Plugin transport: foom ",
    commands: ["mcp"],
    suffix: " bridges stdio MCP using launch environment only; inert outside Foom.",
  },
  {
    prefix: "Observers: foom ",
    commands: ["hook EVENT [--channel ID]"],
    suffix: " reads bounded JSON on stdin; silent and inert outside Foom.",
  },
];

export function help(): string {
  return commandHelp
    .map(({ prefix, commands, suffix }) => `${prefix}${commands.join(" | ")}${suffix}`)
    .join("\n");
}
