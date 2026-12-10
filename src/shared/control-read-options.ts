import { ControlError, exact, object } from "./control-validation";

export function manualParams(input: unknown): { section?: string; page?: number } {
  const params = object(input);
  exact(params, ["section", "page"]);
  const section = params["section"];
  const page = params["page"];
  if (section !== undefined && (typeof section !== "string" || !section || section.length > 200))
    throw new ControlError("invalid_request");
  if (
    page !== undefined &&
    (section === undefined ||
      typeof page !== "number" ||
      !Number.isSafeInteger(page) ||
      page < 0 ||
      Object.is(page, -0))
  )
    throw new ControlError("invalid_request");
  return {
    ...(section === undefined ? {} : { section }),
    ...(page === undefined ? {} : { page }),
  };
}

export function readOption(params: Record<string, unknown>, name: string): boolean {
  const value = params[name];
  if (value !== undefined && typeof value !== "boolean") throw new ControlError("invalid_request");
  return value === true;
}
