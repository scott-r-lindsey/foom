import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";

// Independent of both Drizzle and generated SQL. Every new column must be
// classified as stored content (including historical snapshots) or a live link.
// Parenthesized groups are one ordered foreign key, not independent references.
const content: Record<string, string> = {
  _changes: "revision table_name",
  _imports: "name report",
  agent_consents: "agent acknowledged identity",
  agent_health: "namespace agent fingerprint state",
  audit_records: "id operation_snapshot timestamp data",
  board_bindings: "",
  board_posts: "id kind data",
  board_receipts: "scope key hash",
  board_recipients: "repository_snapshot",
  board_threads: "id state removed_at data",
  control_operations: "id action status key_hash fingerprint generation recovered data",
  environment_entries: "fold name secret value cipher",
  environment_scopes: "scope",
  forge_observations: "path data",
  hosts: "alias data",
  legacy_window_size: "id width height",
  offers: "category agent answered",
  operation_audit_links: "",
  owned_worktrees: "state data",
  pending_removals: "path data",
  preview_records: "id worktreeSnapshot relativePath network",
  profile_metadata: "key value",
  profile_settings: "key value",
  quarantine: "id source position reason",
  repositories: "path registration",
  sessions: "id kind data",
  terminal_diagnostics: "id kind data",
  update_activity: "period date",
  verdict_actions: "action timestamp",
  verdict_records: "id terminal_snapshot state timestamp data",
  windows: "id display x y width height maximized",
  worktree_parents: "path identity",
  worktrees: "path data",
};
const relationships = [
  "board_bindings(repository) -> repositories(path)",
  "board_bindings(thread) -> board_threads(id)",
  "board_posts(thread) -> board_threads(id)",
  "board_receipts(post,thread) -> board_posts(id,thread)",
  "board_receipts(thread) -> board_threads(id)",
  "board_recipients(thread) -> board_threads(id)",
  "environment_entries(scope) -> environment_scopes(scope)",
  "forge_observations(host) -> hosts(alias)",
  "forge_observations(repository) -> repositories(path)",
  "forge_observations(worktree) -> worktrees(path)",
  "operation_audit_links(audit) -> audit_records(id)",
  "operation_audit_links(operation) -> control_operations(id)",
  "owned_worktrees(owner) -> sessions(id)",
  "owned_worktrees(path) -> worktrees(path)",
  "pending_removals(repository) -> repositories(path)",
  "preview_records(window) -> windows(id)",
  "preview_records(worktree) -> worktrees(path)",
  "sessions(host) -> hosts(alias)",
  "sessions(parent) -> sessions(id)",
  "sessions(repository) -> repositories(path)",
  "sessions(worktree) -> worktrees(path)",
  "verdict_actions(verdict) -> verdict_records(id)",
  "worktrees(repository) -> repositories(path)",
];
const root = join(process.cwd(), "src/main/data/sqlite/migrations");
const sql = readdirSync(root)
  .sort()
  .map((dir) => readFileSync(join(root, dir, "migration.sql"), "utf8"))
  .join("\n");
function verify(migrations: string) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;");
    db.exec(migrations);
    db.exec("COMMIT");
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")
      .all()
      .map((row) => String(row["name"]));
    expect(tables.sort()).toEqual(Object.keys(content).sort());
    const deployed: string[] = [];
    for (const table of tables) {
      const links = db
        .prepare("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id,seq")
        .all(table);
      const columns = db
        .prepare("SELECT name FROM pragma_table_xinfo(?)")
        .all(table)
        .map((row) => String(row["name"]));
      const local = new Set(links.map((row) => String(row["from"])));
      for (const id of new Set(links.map((row) => row["id"]))) {
        const group = links.filter((row) => row["id"] === id);
        if (group.some((row) => row["on_delete"] !== "RESTRICT"))
          throw new Error(
            `Undocumented delete action on ${table}: ${String(group[0]?.["on_delete"])}`,
          );
        deployed.push(
          `${table}(${group.map((row) => row["from"]).join(",")}) -> ${String(group[0]?.["table"])}(${group.map((row) => row["to"]).join(",")})`,
        );
      }
      expect(
        columns.filter((column) => !local.has(column)).sort(),
        `Classify columns and foreign keys for ${table}`,
      ).toEqual(content[table]?.split(" ").filter(Boolean).sort());
      if (table === "_changes" || table === "_imports") continue;
      const triggers = db
        .prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND tbl_name=?")
        .all(table)
        .map((row) => String(row["sql"]).replaceAll("`", "").replace(/\s+/g, " "));
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        const expected = `CREATE TRIGGER ${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table} BEGIN INSERT INTO _changes (table_name) VALUES ('${table}'); END`;
        if (!triggers.includes(expected))
          throw new Error(`Missing change trigger for ${table} ${operation}`);
      }
    }
    expect(deployed.sort()).toEqual([...relationships].sort());
  } finally {
    db.close();
  }
}
test("every migrated relationship is restricted and every domain write publishes", () => {
  verify(sql);
});

test("the policy rejects missing or inert triggers, missing links and undocumented cascades", () => {
  const missing = sql + "\nDROP TRIGGER hosts_update;";
  expect(() => {
    verify(missing);
  }).toThrow("Missing change trigger for hosts UPDATE");
  expect(() => {
    verify(missing + " CREATE TRIGGER hosts_update AFTER UPDATE ON hosts BEGIN SELECT 1; END;");
  }).toThrow("Missing change trigger for hosts UPDATE");
  expect(() => {
    verify(sql.replace(/^.*CONSTRAINT .fk_sessions_parent_sessions_id_fk.*$/m, ""));
  }).toThrow(/foreign keys for sessions/);
  expect(() => {
    verify(sql.replace("ON DELETE RESTRICT", "ON DELETE CASCADE"));
  }).toThrow(/Undocumented delete action.*CASCADE/);
});
