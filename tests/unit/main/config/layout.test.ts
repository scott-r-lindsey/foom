import { readFileSync } from "node:fs";
import { themeRecord } from "../../../../src/shared/theme-validation";
import { expect, test } from "vitest";
import { Ajv2020 } from "ajv/dist/2020";
import {
  OWNED_FILES,
  OWNED_HISTORY,
  digest,
  refreshable,
} from "../../../../src/main/config/layout";
import { parseAgentManifest } from "../../../../src/shared/agent-plugin-parser";
import { parseSettingsFile } from "../../../../src/shared/config-files";
import generated from "../../../../src/shared/agent-plugin.schema.json";
import example from "../../../../src/shared/agent-plugin.example.json";
import guides from "../../../fixtures/config/guide-digests.json";
import { agentSchema } from "../../../helpers/agent-schema";

test("agent schema is generated from the parser's fields, enums and bounds", () => {
  expect(generated).toEqual(agentSchema());
  expect(JSON.parse(OWNED_FILES["schemas/agent.schema.json"] ?? "")).toEqual(generated);
  const parser = readFileSync("src/shared/agent-manifest-schema.ts", "utf8");
  expect(
    agentSchema(
      parser.replace('"first-event", "requested-on-paste"', '"first-event", "new-value"'),
    ),
  ).not.toEqual(generated);
  expect(agentSchema(parser.replace('"badge",', '"newField", "badge",'))).not.toEqual(generated);
  expect(
    agentSchema(parser.replace('["posix", "win32"]', '["posix", "win32", "newPlatform"]')),
  ).not.toEqual(generated);
  expect(agentSchema(parser.replace('v === "observed-health"', 'v === "new-health"'))).not.toEqual(
    generated,
  );
});

test("the strict JSON starter validates after only its identity changes", () => {
  const source = OWNED_FILES["examples/agent.json"] ?? "";
  expect(parseAgentManifest(source).model.id).toBe("example-agent");
  const changed = {
    ...example,
    id: "another-agent",
    name: "Another agent",
    executables: ["another-cli"],
  };
  const parsed = parseAgentManifest(JSON.stringify(changed));
  expect(parsed.model.discovery.facts.find((fact) => fact.id === "hookVerified")?.enabled).toBe(
    false,
  );
  const validate = new Ajv2020().compile(generated);
  expect(validate(changed), JSON.stringify(validate.errors)).toBe(true);
  expect(validate({ ...changed, version: 1 })).toBe(false);
  expect(validate({ ...changed, extra: true })).toBe(false);
  expect(
    validate({ ...changed, conversation: { ...changed.conversation, resumePin: "invalid" } }),
  ).toBe(false);
});

test("each guide revision is appended to the digest ledger and all older revisions stay refreshable", () => {
  for (const file of ["README.md", "AGENTS.md", "CLAUDE.md"]) {
    const current = OWNED_FILES[file] ?? "";
    // On edits append the new digest; move the previous digest to GUIDE_HISTORY.
    expect(digest(current)).toBe(guides.at(-1));
    expect(new Set(OWNED_HISTORY[file])).toEqual(new Set(guides.slice(0, -1)));
    expect(refreshable(file, new TextEncoder().encode(current))).toBe(false);
    expect(refreshable(file, new TextEncoder().encode(`${current}\nUser notes`))).toBe(false);
    expect(refreshable(file, null)).toBe(true);
    expect(refreshable(file, readFileSync("tests/fixtures/config/guide-2026-10-14.md"))).toBe(true);
  }
  expect(refreshable("user-notes.md", new Uint8Array())).toBe(false);
});

test("the terminal palette schema accepts an optional opaque selection color and refreshes old copies", () => {
  const file = "schemas/terminal-theme.schema.json";
  const schema = themeRecord(JSON.parse(OWNED_FILES[file] ?? ""), "$");
  const validate = new Ajv2020().compile(schema);
  const palette = {
    kind: "terminal-theme",
    name: "Custom",
    background: "#111111",
    foreground: "#eeeeee",
    cursor: "#ffffff",
    ansi: Array.from({ length: 16 }, () => "#444444"),
  };
  expect(validate(palette), JSON.stringify(validate.errors)).toBe(true);
  expect(validate({ ...palette, selection: "#345678" })).toBe(true);
  expect(validate({ ...palette, selection: "#34567880" })).toBe(false);
  const properties = themeRecord(schema["properties"], "$.properties");
  delete properties["selection"];
  const previous = Buffer.from(`${JSON.stringify(schema, null, 2)}\n`);
  expect(refreshable(file, previous)).toBe(true);
});

const wp4ThemeIds = [
  "clear-margin",
  "overture",
  "herbarium",
  "twill",
  "lido",
  "plinth",
  "counterpoise",
  "nightjar",
];
function withoutWp4Themes(key: string, value: unknown): unknown {
  return key === "enum" && Array.isArray(value)
    ? value.filter((id: unknown) => typeof id !== "string" || !wp4ThemeIds.includes(id))
    : value;
}

test("unedited theme schemas from before bundled families, sound suggestions and artwork blending refresh", () => {
  const file = "schemas/theme.schema.json";
  const current = themeRecord(JSON.parse(OWNED_FILES[file] ?? ""), "$");
  const prior = JSON.stringify(current, withoutWp4Themes, 2);
  expect(refreshable(file, Buffer.from(`${prior}\n`))).toBe(true);
  for (const removed of [[], ["sounds"], ["sounds", "blend"]]) {
    const previous = JSON.stringify(
      themeRecord(JSON.parse(prior), "$"),
      (key, value: unknown) => {
        if (key === "family") return { enum: ["geist", "geist-mono", "system", "system-mono"] };
        return removed.includes(key) ? undefined : value;
      },
      2,
    );
    expect(refreshable(file, Buffer.from(`${previous}\n`))).toBe(true);
    expect(refreshable(file, Buffer.from(`${previous}\n\n`))).toBe(false);
  }
});

test("schema accepts complete v2 manifests with files, MCP, health and setup", () => {
  const validate = new Ajv2020().compile(generated);
  for (const name of ["claude", "codex", "agy"]) {
    const source = readFileSync(`tests/fixtures/agent-plugins-v2/${name}.json`, "utf8");
    expect(() => parseAgentManifest(source, "bundled")).not.toThrow();
    expect(validate(JSON.parse(source)), JSON.stringify(validate.errors)).toBe(true);
  }
  const docs = readFileSync("docs/agent-plugins.md", "utf8");
  const copilot =
    docs.split("### GitHub Copilot CLI 1.0.95")[1]?.split("```json\n")[1]?.split("```")[0] ?? "";
  expect(() => parseAgentManifest(copilot)).not.toThrow();
  expect(validate(JSON.parse(copilot)), JSON.stringify(validate.errors)).toBe(true);
});

test("every worked guide attachment validates on its first pass", async () => {
  const { default: claude } = await import("../../../fixtures/agent-plugins-v2/claude.json");
  const guide = OWNED_FILES["AGENTS.md"] ?? "";
  const blocks: unknown[] = [...guide.matchAll(/```json\n([\s\S]*?)\n```/gu)].map((match) => {
    const value: unknown = JSON.parse(match[1] ?? "");
    return value;
  });
  const args = (flag: string) => blocks.find((block) => Array.isArray(block) && block[0] === flag);
  const files = blocks.find((block) => Array.isArray(block) && typeof block[0] === "object");
  const fileContent = guide.match(/Declare that file[\s\S]*?`([^`]+)`/u)?.[1];
  for (const [flag, attached] of [
    ["--settings", []],
    ["-c", []],
    ["--hooks", [{ name: "hooks.json", scope: "launch", format: "json", content: fileContent }]],
    ["--plugin-dir", files],
  ]) {
    const draft = structuredClone(claude);
    const channel = draft.hooks.channels[0];
    if (!channel) throw Error("Missing fixture channel");
    channel.when = { all: [{ field: "hooksEnabled", op: "eq", value: true }] };
    Reflect.set(channel, "arguments", args(String(flag)));
    if (flag === "-c") {
      channel.id = "notify";
      channel.observer.transport = "argv-last";
      Reflect.set(draft.execution, "completionChannels", ["notify"]);
    }
    Reflect.deleteProperty(draft.launch, "mcp");
    Reflect.deleteProperty(draft.launch, "toolPermissions");
    Reflect.set(
      draft,
      "files",
      Array.isArray(attached)
        ? attached.map((file: unknown) => {
            if (typeof file !== "object" || file === null) throw Error("Invalid guide file");
            return { ...file, when: channel.when };
          })
        : attached,
    );
    expect(() => parseAgentManifest(JSON.stringify(draft), "bundled"), String(flag)).not.toThrow();
  }
});

test("the settings schema and runtime parser agree on user theme IDs", () => {
  const file = "schemas/settings.schema.json";
  const schema = themeRecord(JSON.parse(OWNED_FILES[file] ?? ""), "$");
  const validate = new Ajv2020().compile(schema);
  const properties = themeRecord(schema["properties"], "$.properties");
  for (const key of ["interfaceTheme", "terminalTheme"]) {
    for (const [value, valid] of [
      ["user:night sky", true],
      ["user:night.json", true],
      [`user:${"a".repeat(99)}𐐀`, true],
      [`user:${"a".repeat(100)}𐐀`, false],
      ["user:night.", false],
      ["user:night ", false],
      ["user:night.JSON", false],
      ["user:night.JsOn", false],
      ["user:night.jſon", false],
    ] as const) {
      const selection = { [key]: value };
      const settings = { kind: "settings", ...selection };
      expect(validate(settings), `${key}: ${JSON.stringify(value)}`).toBe(valid);
      if (valid) expect(parseSettingsFile(JSON.stringify(settings))).toEqual(selection);
      else expect(() => parseSettingsFile(JSON.stringify(settings))).toThrow("invalid-value");
    }
  }
  delete properties["reviewRounds"];
  expect(refreshable(file, Buffer.from(`${JSON.stringify(schema, null, 2)}\n`))).toBe(true);
  const encode = () => Buffer.from(`${JSON.stringify(schema, withoutWp4Themes, 2)}\n`);
  expect(refreshable(file, encode())).toBe(true);
  properties["showNewChildren"] = { type: "boolean", default: true };
  expect(refreshable(file, encode())).toBe(true);
  const sound = themeRecord(themeRecord(properties["sound"], "$")["properties"], "$");
  const kinds = themeRecord(themeRecord(sound["choices"], "$")["properties"], "$");
  for (const kind of Object.values(kinds))
    themeRecord(kind, "$")["properties"] = {
      source: { enum: ["builtin", "user"] },
      file: { type: "string", maxLength: 100 },
    };
  expect(refreshable(file, encode())).toBe(true);
  for (const batch of [
    ["vectorscope", "bathysphere", "night-market"],
    ["sumi", "greenbar", "contour"],
  ]) {
    const added = new Set<unknown>(batch);
    for (const key of ["interfaceTheme", "terminalTheme"]) {
      const choices = themeRecord(properties[key], "$")["anyOf"];
      if (!Array.isArray(choices)) throw new Error("Expected theme choices");
      const named = themeRecord(choices[0], "$");
      const ids = named["enum"];
      if (!Array.isArray(ids)) throw new Error("Expected named themes");
      named["enum"] = ids.filter((id: unknown) => !added.has(id));
    }
    expect(refreshable(file, encode())).toBe(true);
  }
  for (const key of ["interfaceTheme", "terminalTheme"]) {
    const choices = themeRecord(properties[key], "$")["anyOf"];
    if (!Array.isArray(choices)) throw new Error("Expected theme choices");
    const named = themeRecord(choices[0], "$");
    const ids = named["enum"];
    if (!Array.isArray(ids)) throw new Error("Expected named themes");
    named["enum"] = ids.filter((id: unknown) => id !== "machinist" && id !== "risograph");
    themeRecord(choices[1], "$")["pattern"] = "^user:[\\p{L}\\p{N}_-][\\p{L}\\p{N} ._-]{0,99}$";
  }
  expect(refreshable(file, encode())).toBe(true);
});

test("the previous settings schema remains refreshable after adding close finished agents", () => {
  const previous = themeRecord(
    JSON.parse(readFileSync("tests/fixtures/config/settings-schema-2026-11-10.txt", "utf8")),
    "$",
  );
  const properties = themeRecord(previous["properties"], "$.properties");
  delete properties["closeFinishedAgents"];
  delete properties["defaultAgent"];
  properties["colorMode"] = { enum: ["system", "light", "dark"] };
  // The shipped schema placed colorMode immediately after kind and used the old palette order.
  previous["properties"] = {
    kind: properties["kind"],
    colorMode: properties["colorMode"],
    ...properties,
  };
  const terminal = themeRecord(properties["terminalTheme"], "$.terminalTheme");
  const variants = terminal["anyOf"];
  if (!Array.isArray(variants)) throw new Error("Expected choices");
  themeRecord(variants[0], "$")["enum"] = [
    "follow",
    "foom-dark",
    "foom-light",
    "solarized-dark",
    "solarized-light",
    "dracula",
  ];
  expect(
    refreshable(
      "schemas/settings.schema.json",
      new TextEncoder().encode(`${JSON.stringify(previous, null, 2)}\n`),
    ),
  ).toBe(true);
});

function beforePlatformCommands() {
  const previous = structuredClone(generated);
  Reflect.deleteProperty(previous.$defs.vendorScript.properties, "commands");
  Reflect.deleteProperty(previous.$defs.vendorScript.properties, "documentation");
  return previous;
}

test("the schema before platform commands refreshes without replacing edits", () => {
  const bytes = JSON.stringify(beforePlatformCommands(), null, 2) + "\n";
  expect(refreshable("schemas/agent.schema.json", Buffer.from(bytes))).toBe(true);
  expect(refreshable("schemas/agent.schema.json", Buffer.from(bytes + " "))).toBe(false);
});

function agentSchemaWithoutDispatcherTools() {
  const previous = beforePlatformCommands();
  const names = previous.$defs.tools.properties.names;
  names.items.enum = names.items.enum.filter(
    (name) => name !== "repos" && name !== "launch_orchestrator",
  );
  names.maxItems = names.items.enum.length;
  return previous;
}

test("both parent agent schemas remain refreshable after merging dispatcher tools and bypass matchers", () => {
  const file = "schemas/agent.schema.json";
  for (const previous of [agentSchemaWithoutDispatcherTools(), agentSchemaWithoutBypassFields()]) {
    const bytes = `${JSON.stringify(previous, null, 2)}\n`;
    expect(refreshable(file, new TextEncoder().encode(bytes))).toBe(true);
    expect(refreshable(file, new TextEncoder().encode(`${bytes} `))).toBe(false);
  }
});

test("the previous agent schema remains refreshable after adding bundled-only installers", () => {
  const file = "schemas/agent.schema.json";
  const previous = agentSchemaBeforeApprovalOnly();
  const definitions = themeRecord(previous["$defs"], "$.$defs");
  delete themeRecord(themeRecord(definitions["v2"], "$")["properties"], "$")["wake"];
  delete definitions["wake"];
  removePermissionSchema(definitions);
  const setup = themeRecord(definitions["hostSetup"], "$.$defs.hostSetup");
  delete themeRecord(setup["properties"], "$.$defs.hostSetup.properties")["script"];
  delete definitions["vendorScript"];
  delete definitions["installerVariable"];
  const bytes = `${JSON.stringify(previous, null, 2)}\n`;
  expect(digest(bytes)).toBe("33589cf5cebb4f3729bc03ca24e40b665238f16a1fad56ee6fe86c5d6ef11311");
  expect(refreshable(file, new TextEncoder().encode(bytes))).toBe(true);
  expect(refreshable(file, new TextEncoder().encode(`${bytes} `))).toBe(false);
});

test.each(["claude", "codex", "agy", "copilot", "opencode", "pi", "custom-agent"])(
  "settings schema accepts optional keys for %s and preserves modified schemas",
  (id) => {
    const file = "schemas/settings.schema.json";
    const validate = new Ajv2020().compile(JSON.parse(OWNED_FILES[file] ?? ""));
    expect(validate({ kind: "settings", agents: {}, agentArguments: {} })).toBe(true);
    expect(
      validate({
        kind: "settings",
        agents: { [id]: true },
        agentArguments: { [id]: ["--model", "example"] },
      }),
    ).toBe(true);
    const previous = readFileSync("tests/fixtures/config/settings-schema-2026-11-10.txt");
    expect(refreshable(file, previous)).toBe(true);
    expect(refreshable(file, Buffer.concat([previous, Buffer.from("\n")]))).toBe(false);
  },
);

test("the previous agent schema remains refreshable after adding installer environment", () => {
  const previous = agentSchemaBeforeApprovalOnly();
  Reflect.deleteProperty(previous.$defs.v2.properties, "wake");
  Reflect.deleteProperty(previous.$defs, "wake");
  removePermissionSchema(previous.$defs);
  const properties = themeRecord(
    themeRecord(themeRecord(previous.$defs, "$.$defs")["vendorScript"], "$.$defs.vendorScript")[
      "properties"
    ],
    "$.$defs.vendorScript.properties",
  );
  delete properties["environment"];
  delete themeRecord(previous.$defs, "$.$defs")["installerVariable"];
  expect(
    refreshable(
      "schemas/agent.schema.json",
      new TextEncoder().encode(`${JSON.stringify(previous, null, 2)}\n`),
    ),
  ).toBe(true);
});

function removePermissionSchema(definitions: Record<string, unknown>) {
  delete themeRecord(themeRecord(definitions["v2"], "$")["properties"], "$")["permissionLevels"];
  delete definitions["permissionLevels"];
  delete definitions["permissionArgv"];
}

function agentSchemaBeforeFailClosedKeys() {
  const previous = agentSchemaWithoutDispatcherTools();
  Reflect.deleteProperty(previous.$defs.override.properties, "failClosedKeys");
  return previous;
}

test("the agent schema preceding fail-closed override keys remains refreshable", () => {
  const file = "schemas/agent.schema.json";
  const previous = agentSchemaBeforeFailClosedKeys();
  const previousBytes = `${JSON.stringify(previous, null, 2)}\n`;
  expect(refreshable(file, new TextEncoder().encode(previousBytes))).toBe(true);
  expect(refreshable(file, new TextEncoder().encode(`${previousBytes} `))).toBe(false);
});

function removeApprovalOnly(previous: typeof generated) {
  for (const { properties } of previous.$defs.argumentMatcher.oneOf)
    Reflect.deleteProperty(properties, "approvalOnly");
}

function agentSchemaWithoutBypassFields() {
  const previous = beforePlatformCommands();
  Reflect.deleteProperty(previous.$defs.override.properties, "failClosedKeys");
  removeApprovalOnly(previous);
  return previous;
}

function agentSchemaBeforeApprovalOnly() {
  const previous = agentSchemaBeforeFailClosedKeys();
  removeApprovalOnly(previous);
  return previous;
}

test("the agent schemas preceding approval-only matchers and permission declarations remain refreshable", () => {
  const file = "schemas/agent.schema.json";
  const previous = agentSchemaBeforeApprovalOnly();
  const previousBytes = `${JSON.stringify(previous, null, 2)}\n`;
  expect(refreshable(file, new TextEncoder().encode(previousBytes))).toBe(true);
  expect(refreshable(file, new TextEncoder().encode(`${previousBytes} `))).toBe(false);
  removePermissionSchema(previous.$defs);
  expect(
    refreshable(
      file,
      new TextEncoder().encode(`${JSON.stringify(previous, null, 2)}
`),
    ),
  ).toBe(true);
});
