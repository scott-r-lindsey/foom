// @vitest-environment jsdom
import { renderWithErrors as render } from "../../fixtures/render-with-errors";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ConfigDecision } from "../../../src/renderer/config-decision";
import type { ConfigStatus } from "../../../src/shared/foom-config";

afterEach(cleanup);

test("the shared decision keeps errors actionable and blocks concurrent clicks", async () => {
  const pending = {
    id: "digest",
    file: "settings.json",
    action: "change arguments",
    detail: "agentArguments.fixturecode",
  };
  let reject: ((reason: unknown) => void) | undefined;
  const decide = vi.fn(
    () =>
      new Promise<ConfigStatus>((_resolve, fail) => {
        reject = fail;
      }),
  );
  render(<ConfigDecision pending={pending} decide={decide} />);
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  });
  expect(screen.getByRole("button", { name: "Keep it on" }).hasAttribute("disabled")).toBe(true);
  await act(async () => {
    reject?.("nope");
    await Promise.resolve();
  });
  expect(screen.getByRole("alert").textContent).toBe("Unable to update Foom config.");
  expect(screen.getByRole("button", { name: "Keep it on" }).hasAttribute("disabled")).toBe(false);
});
