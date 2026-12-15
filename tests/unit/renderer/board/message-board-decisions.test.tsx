// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  DecisionPill,
  DecisionsDialog,
  useDecisionCounts,
} from "../../../../src/renderer/board/message-board-decisions";
import {
  ErrorPresentation,
  BackgroundErrorMark,
} from "../../../../src/renderer/error-presentation";
import { ThemeArt, ThemeArtContext } from "../../../../src/renderer/board/theme-art";
import { artFixture } from "../../../fixtures/theme-art";
import type {
  BoardDecision,
  BoardDecisions,
  MessageBoardApi,
} from "../../../../src/shared/message-board";

const first: BoardDecision = {
  repository: "r",
  post: "one",
  index: 0,
  status: "open",
  checks: "success",
  question: {
    title: "Approve the screenshots?",
    detail: "<b>Both themes</b>",
    options: [
      { id: "yes", label: "Yes", hint: "Proceed" },
      { id: "no", label: "No" },
    ],
    preview: { path: "file.html" },
    subject: { pullRequest: 20, headSha: "abc".repeat(14) },
  },
};
const second: BoardDecision = {
  repository: "r",
  post: "two",
  index: 0,
  status: "open",
  question: { title: "Keep the draft?", options: first.question.options },
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function subscription() {
  let listener = () => {};
  const off = vi.fn();
  return {
    off,
    subscribe: (next: () => void) => {
      listener = next;
      return off;
    },
    refresh: () => {
      act(listener);
    },
  };
}

function setup(
  preview: MessageBoardApi["preview"] = vi.fn(() => Promise.resolve(null)),
  openPreview?: MessageBoardApi["openPreview"],
) {
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (
    this: HTMLDialogElement,
  ) {
    this.setAttribute("open", "");
  });
  vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(function (
    this: HTMLDialogElement,
  ) {
    this.removeAttribute("open");
  });
  const h = subscription();
  let rows = [first, second];
  const answer = vi.fn<NonNullable<MessageBoardApi["answer"]>>(() =>
    Promise.resolve({ thread: "t", post: "answer" }),
  );
  const decisions = vi.fn(() => Promise.resolve({ counts: { r: 2 }, questions: rows }));
  const close = vi.fn();
  const api: MessageBoardApi = {
    decisions,
    answer,
    preview,
    ...(openPreview ? { openPreview } : {}),
    threads: vi.fn(),
    read: vi.fn(),
    post: vi.fn(),
    resolve: vi.fn(),
  };
  const view = render(
    <ThemeArtContext value={artFixture}>
      <ThemeArt slot="empty" />
      <DecisionsDialog
        api={api}
        session={{ repository: "r", name: "Main", questions: rows }}
        subscribe={h.subscribe}
        close={close}
      />
    </ThemeArtContext>,
  );
  return {
    ...h,
    ...view,
    close,
    answer,
    decisions,
    setRows: (next: BoardDecision[]) => {
      rows = next;
      h.refresh();
    },
  };
}

it("names the count and lets the user act only when the pill is visible", () => {
  const open = vi.fn();
  const { getByRole, queryByRole, rerender } = render(
    <DecisionPill count={1} hidden={false} onOpen={open} />,
  );
  fireEvent.click(getByRole("button", { name: "1 decision needed from you" }));
  expect(open).toHaveBeenCalledOnce();
  rerender(<DecisionPill count={3} hidden={true} onOpen={open} />);
  expect(queryByRole("button")).toBeNull();
});

it("reads coalesced counts, ignores out-of-order reads and disposes its subscription", async () => {
  const h = subscription();
  let finish: ((result: BoardDecisions) => void) | undefined;
  const stale = new Promise<BoardDecisions>((resolve) => {
    finish = resolve;
  });
  const current = { counts: { r: 2 }, questions: [] };
  const query = vi
    .fn<NonNullable<MessageBoardApi["decisions"]>>()
    .mockReturnValueOnce(stale)
    .mockResolvedValue(current);
  const view = renderHook(() => useDecisionCounts(query, h.subscribe));
  expect(view.result.current.counts).toEqual({});
  h.refresh();
  await waitFor(() => {
    expect(view.result.current).toEqual(current);
  });
  await act(async () => {
    finish?.({ counts: { r: 1 }, questions: [] });
    await stale;
  });
  expect(view.result.current).toBe(current);
  h.refresh();
  await waitFor(() => {
    expect(query).toHaveBeenCalledTimes(3);
  });
  view.unmount();
  expect(h.off).toHaveBeenCalledOnce();
});

it("the decisions stepper has no artwork when board artwork is active", async () => {
  const view = setup();
  expect(view.container.querySelector('[data-theme-art="empty"]')).toBeTruthy();
  const dialog = await view.findByRole("dialog");
  expect(dialog.querySelector("[data-theme-art]")).toBeNull();
  expect(dialog.outerHTML).not.toContain("foom-theme:");
});

it("opens and closes the full-size raster without hiding the decision", async () => {
  const renderPreview = "data:image/png;base64,AA==";
  const h = setup(() => Promise.resolve(renderPreview));
  const open = await h.findByRole("button", { name: "Open full-size preview of file.html" });
  fireEvent.click(open);
  const full = h.getByRole("dialog", { name: "Full-size preview of file.html" });
  expect(within(full).getByRole("img")).toHaveProperty("src", renderPreview);
  const cancel = new Event("cancel", { bubbles: true, cancelable: true });
  expect(fireEvent(full, cancel)).toBe(true);
  fireEvent.click(h.getByRole("button", { name: "Close full-size preview" }));
  expect(h.queryByRole("dialog", { name: "Full-size preview of file.html" })).toBeNull();
  expect(h.getByRole("button", { name: "Open full-size preview of file.html" })).toBe(open);
  expect(h.close).not.toHaveBeenCalled();
});

it("closes the enlarged preview and focuses Hide when its question is withdrawn", async () => {
  const h = setup(() => Promise.resolve("data:image/png;base64,AA=="));
  const open = await h.findByRole("button", { name: "Open full-size preview of file.html" });
  fireEvent.click(open);
  const full = h.getByRole("dialog", { name: "Full-size preview of file.html" });
  within(full).getByRole("button", { name: "Close full-size preview" }).focus();
  h.setRows([{ ...first, status: "withdrawn" }, second]);
  await h.findByText("Withdrawn");
  expect(full.hasAttribute("open")).toBe(false);
  expect(open.isConnected).toBe(false);
  expect(document.activeElement).toBe(h.getByRole("button", { name: "Hide" }));
  expect(h.close).not.toHaveBeenCalled();
});

it("keeps the current draft and lets the user retry a failed preview open", async () => {
  const pending = Promise.withResolvers<boolean>();
  const open = vi
    .fn<NonNullable<MessageBoardApi["openPreview"]>>()
    .mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(new Error("file moved"))
    .mockResolvedValueOnce(true);
  const h = setup(() => Promise.resolve("data:image/png;base64,AA=="), open);
  const button = await h.findByRole("button", { name: "Open preview tile for file.html" });
  const other = h.getByLabelText("Other answer");
  fireEvent.change(other, { target: { value: "Keep the draft" } });
  button.focus();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(open).toHaveBeenCalledExactlyOnceWith({ post: "one", index: 0 });
  pending.resolve(false);
  expect((await h.findByRole("alert")).textContent).toBe("Unable to open preview.");
  await act(() => fireEvent.click(button));
  expect((await h.findByRole("alert")).textContent).toBe("Unable to open preview.");
  await act(() => fireEvent.click(button));
  expect(h.queryByRole("alert")).toBeNull();
  expect(document.activeElement).toBe(button);
  expect(other).toHaveProperty("value", "Keep the draft");
  expect(h.getByRole("dialog").hasAttribute("open")).toBe(true);
  expect(h.close).not.toHaveBeenCalled();
});

it("reviews choices, keeps Skip pending and retries the same atomic submission", async () => {
  const h = setup();
  h.answer.mockRejectedValueOnce(new Error("lost response"));
  expect(h.getByText("<b>Both themes</b>")).toBeTruthy();
  expect(h.container.querySelector("b")).toBeNull();
  expect(h.getByText("Checks passed")).toBeTruthy();
  await h.findByText("Preview unavailable");
  expect(h.getByText("Next")).toHaveProperty("disabled", true);
  fireEvent.click(h.getByRole("radio", { name: /Yes/ }));
  fireEvent.click(h.getByText("Next"));
  fireEvent.click(h.getByText("Skip"));
  expect(h.getByText("Skipped · stays open")).toBeTruthy();
  fireEvent.click(h.getByRole("button", { name: "Change Keep the draft?" }));
  fireEvent.change(h.getByLabelText("Other answer"), { target: { value: " " } });
  expect(h.getByText("Next")).toHaveProperty("disabled", true);
  fireEvent.change(h.getByLabelText("Other answer"), { target: { value: "Keep in draft" } });
  fireEvent.click(h.getByText("Next"));
  fireEvent.click(h.getByText("Back"));
  expect(h.getByLabelText("Other answer")).toHaveProperty("value", "Keep in draft");
  fireEvent.click(h.getByText("Next"));
  expect(h.getByText("Keep in draft")).toBeTruthy();
  fireEvent.click(h.getByText("Submit 2 answers"));
  await h.findByRole("alert");
  fireEvent.click(h.getByText("Submit 2 answers"));
  await waitFor(() => {
    expect(h.close).toHaveBeenCalledOnce();
  });
  expect(h.answer.mock.calls[1]).toEqual(h.answer.mock.calls[0]);
  expect(h.answer.mock.calls[0]?.[0]).toMatchObject({
    answers: [
      { post: "one", index: 0, option: "yes" },
      { post: "two", index: 0, other: "Keep in draft" },
    ],
  });
});

it("updates watched rows in place and disables stale and withdrawn choices", async () => {
  const preview = vi.fn(() => Promise.resolve("data:image/png;base64,AA=="));
  const h = setup(preview);
  await h.findByRole("img", { name: "Preview of file.html" });
  fireEvent.click(h.getByRole("radio", { name: /Yes/ }));
  fireEvent.click(h.getByText("Next"));
  h.setRows([{ ...first, status: "stale", movedHead: "b".repeat(40) }]);
  await h.findByText("Withdrawn");
  expect(h.container.querySelector("s")?.textContent).toBe("Keep the draft?");
  expect(h.getByLabelText("Other answer").closest("fieldset")).toHaveProperty("disabled", true);
  fireEvent.click(h.getByText("Back"));
  expect(h.getByText("Head moved")).toBeTruthy();
  expect(h.getByText("Waiting for a new question")).toBeTruthy();
  expect(h.getByText("abcabcab").tagName).toBe("S");
  expect(h.getByText(/→ bbbbbbbb/)).toBeTruthy();
  const option = h.getByRole("radio", { name: /Yes/ });
  expect(option.getAttribute("aria-disabled")).toBe("true");
  expect(option).toHaveProperty("checked", false);
  expect(h.getByText("Next")).toHaveProperty("disabled", true);
  fireEvent.click(h.getByText("Skip"));
  fireEvent.click(h.getByText("Skip"));
  expect(h.getByText("Submit 0 answers")).toHaveProperty("disabled", true);
  fireEvent(h.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(h.close).toHaveBeenCalledOnce();
  h.unmount();
  expect(h.off).toHaveBeenCalledOnce();
});

it("explains an oversized batch before submission and enables Submit after shortening it", async () => {
  const h = setup();
  await h.findByText("Preview unavailable");
  fireEvent.change(h.getByLabelText("Other answer"), { target: { value: "a".repeat(4200) } });
  fireEvent.click(h.getByText("Next"));
  fireEvent.change(h.getByLabelText("Other answer"), { target: { value: "b".repeat(4200) } });
  fireEvent.click(h.getByText("Next"));
  const submit = h.getByText("Submit 2 answers");
  expect(submit).toHaveProperty("disabled", true);
  expect(h.getByRole("alert").textContent).toContain("8,192 bytes");
  expect(h.answer).not.toHaveBeenCalled();
  fireEvent.click(h.getByRole("button", { name: "Change Keep the draft?" }));
  fireEvent.change(h.getByLabelText("Other answer"), { target: { value: "Shortened" } });
  fireEvent.click(h.getByText("Next"));
  fireEvent.click(h.getByText("Submit 2 answers"));
  await waitFor(() => {
    expect(h.answer).toHaveBeenCalledOnce();
  });
});

it("reports missing counts until a publication recovers them", async () => {
  const h = subscription();
  const query = vi
    .fn<NonNullable<MessageBoardApi["decisions"]>>()
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValue({ counts: { r: 1 }, questions: [] });
  function Counts() {
    const { counts } = useDecisionCounts(query, h.subscribe);
    return (
      <>
        <BackgroundErrorMark />
        {counts["r"]}
      </>
    );
  }
  const view = render(
    <ErrorPresentation>
      <Counts />
    </ErrorPresentation>,
  );
  fireEvent.click(await view.findByRole("button", { name: "Show failure" }));
  expect(view.getByText("Unable to load decision counts.")).toBeTruthy();
  h.refresh();
  await view.findByText("1");
  expect(view.queryByRole("button", { name: "Show failure" })).toBeNull();
});

it("blocks stale answers through retry and keeps the remaining draft", async () => {
  const h = setup();
  await h.findByText("Preview unavailable");
  fireEvent.click(h.getByRole("radio", { name: /Yes/ }));
  fireEvent.click(h.getByText("Next"));
  fireEvent.change(h.getByLabelText("Other answer"), { target: { value: "Keep this" } });
  fireEvent.click(h.getByText("Next"));
  h.decisions.mockRejectedValueOnce(Error("offline"));
  h.refresh();
  expect((await h.findByRole("alert")).textContent).toContain("out of date");
  const submit = h.getByText("Submit 2 answers");
  expect(submit).toHaveProperty("disabled", true);
  const retry = Promise.withResolvers<Awaited<ReturnType<typeof h.decisions>>>();
  h.decisions.mockReturnValueOnce(retry.promise);
  fireEvent.click(h.getByText("Retry"));
  expect(submit).toHaveProperty("disabled", true);
  fireEvent.click(submit);
  expect(h.answer).not.toHaveBeenCalled();
  retry.resolve({ counts: { r: 1 }, questions: [{ ...first, status: "withdrawn" }, second] });
  expect(await h.findByText("Submit 1 answer")).toHaveProperty("disabled", false);
  expect(h.queryByRole("alert")).toBeNull();
  expect(h.getByText("Keep this")).toBeTruthy();
});
