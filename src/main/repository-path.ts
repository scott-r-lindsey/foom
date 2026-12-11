import { isAbsolute, resolve } from "node:path";

export function registeredRepositoryPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    isAbsolute(value) &&
    resolve(value) === value
  );
}
