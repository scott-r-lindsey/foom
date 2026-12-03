import { applicationErrorCode } from "../../shared/application-errors";
import { hasBypassArgument } from "../../shared/providers/arguments";
import { useState } from "react";
import type { AgentId } from "../../shared/agents";
import { message } from "./message";

/** Keep interior lines for useful error locations; only trailing empty lines are ignored. */
export function argumentLines(text: string): string[] {
  const lines = text.split(/\r?\n/u);
  while (lines.at(-1) === "") lines.pop();
  return lines;
}

export function AgentArguments({
  id,
  name,
  value,
  bypass = [],
  save,
}: {
  id: AgentId;
  name: string;
  value: readonly string[];
  bypass?: readonly string[];
  save: (args: readonly string[], expected: readonly string[]) => Promise<void>;
}) {
  const [baseline, setBaseline] = useState<readonly string[]>();
  const [conflict, setConflict] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const text = draft ?? value.join("\n");
  const args = argumentLines(text);
  return (
    <div>
      <textarea
        aria-label={`${name} default arguments`}
        rows={Math.max(1, args.length)}
        spellCheck={false}
        placeholder="None"
        value={text}
        disabled={busy}
        onChange={(event) => {
          if (draft === undefined) setBaseline(value);
          setDraft(event.target.value);
          setError("");
        }}
        onBlur={(event) => {
          if (!event.relatedTarget && !document.hasFocus()) return;
          if (draft === undefined || text === value.join("\n")) return;
          setError("");
          setBusy(true);
          setConflict(false);
          void save(args, baseline ?? value)
            .then(
              () => {
                setDraft(undefined);
                setBaseline(undefined);
              },
              (caught: unknown) => {
                setError(message(caught));
                if (applicationErrorCode(caught) === "settings-edit-conflict") {
                  setConflict(true);
                  setBaseline(undefined);
                }
              },
            )
            .finally(() => {
              setBusy(false);
            });
        }}
      />
      {(hasBypassArgument(id, args) || bypass.some((arg) => args.includes(arg))) && (
        <p className="agent-bypass">◇ Bypass approvals · Agent can act anywhere on this machine.</p>
      )}
      {error && (
        <p className="preflight-error" role="alert">
          {error}
          {conflict && (
            <>
              {" "}
              Saved arguments: <code>{value.join(" ") || "None"}</code>
            </>
          )}
        </p>
      )}
    </div>
  );
}
