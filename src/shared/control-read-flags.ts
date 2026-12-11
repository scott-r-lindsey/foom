import { hostAlias } from "./registered-hosts";
import { manualParams } from "./control-read-options";
import { ControlError, identifier } from "./control-validation";

export function manualFlags(words: readonly string[]) {
  const params: Record<string, unknown> = {};
  for (let i = 0; i < words.length; i += 2) {
    const flag = words[i];
    const value = words[i + 1];
    if (flag === "--section" && value && params["section"] === undefined) params["section"] = value;
    else if (
      flag === "--page" &&
      params["page"] === undefined &&
      /^(0|[1-9][0-9]*)$/u.test(value ?? "")
    )
      params["page"] = Number(value);
    else throw new ControlError("invalid_request");
  }
  return manualParams(params);
}

export function sessionStateFlags(words: readonly string[]) {
  const params: { id: string; host?: string; includeHosts?: boolean } = {
    id: identifier(words[0]),
  };
  for (let i = 1; i < words.length; i++) {
    const flag = words[i];
    if (flag === "--include-hosts" && params.includeHosts === undefined) params.includeHosts = true;
    else if (flag === "--host" && params.host === undefined) {
      const host = words[++i];
      if (!hostAlias(host)) throw new ControlError("invalid_request");
      params.host = host;
    } else throw new ControlError("invalid_request");
  }
  return params;
}
