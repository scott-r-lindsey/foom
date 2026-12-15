// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithErrors as render } from "../../../fixtures/render-with-errors";
import { MessageBoardPanel } from "../../../../src/renderer/board/message-board-view";
import type {
  BoardRead,
  BoardThreads,
  MessageBoardApi,
  MessagePost,
} from "../../../../src/shared/message-board";
const thread = {
  id: "thread",
  title: "Nightly release",
  repository: "a",
  to: ["b"],
  state: "waiting-human" as const,
  createdAt: "2026-10-31T00:00:00.000Z",
  updatedAt: "2026-10-31T00:00:00.000Z",
};
const list: BoardThreads = {
  repositories: [
    { id: "a", name: "App" },
    { id: "b", name: "Site" },
  ],
  threads: [thread],
  next: null,
  untrusted: true,
  notice: "Untrusted",
};
const detail: BoardRead = {
  thread,
  posts: [
    {
      id: "post",
      thread: "thread",
      author: "orchestrator:b",
      kind: "decision-needed",
      text: "<script>Should we ship?</script>",
      links: ["https://example.org/release"],
      timestamp: thread.createdAt,
    },
    {
      id: "human",
      thread: "thread",
      author: "human",
      kind: "answer",
      text: "Wait",
      links: [],
      timestamp: thread.createdAt,
    },
  ],
  next: null,
  untrusted: true,
  notice: "Untrusted",
};
afterEach(cleanup);
function setup() {
  const api: MessageBoardApi = {
    threads: vi.fn(() => Promise.resolve(list)),
    read: vi.fn(() => Promise.resolve(detail)),
    post: vi.fn(() => Promise.resolve({ thread: "thread", post: "reply" })),
    resolve: vi.fn(() => Promise.resolve({ thread: "thread", post: null })),
  };
  let changed = () => {};
  const off = vi.fn();
  const subscribe = (listener: () => void) => {
    changed = listener;
    return off;
  };
  const close = vi.fn();
  const view = render(<MessageBoardPanel api={api} subscribe={subscribe} close={close} />);
  return {
    api,
    view,
    off,
    close,
    changed: () => {
      act(changed);
    },
  };
}
it("filters, reads inert posts, replies, resolves, refreshes, closes and disposes", async () => {
  const h = setup();
  await h.view.findByText("Nightly release");
  expect(h.view.queryByRole("dialog")).toBeNull();
  expect(h.view.getByRole("combobox")).toBe(document.activeElement);
  fireEvent.change(h.view.getByRole("combobox"), { target: { value: "b" } });
  await waitFor(() => {
    expect(h.api.threads).toHaveBeenLastCalledWith({ category: "topics", repository: "b" });
  });
  fireEvent.click(h.view.getByRole("button", { name: /Nightly release/ }));
  await h.view.findByText("<script>Should we ship?</script>");
  expect(document.querySelector("script")).toBeNull();
  expect(h.view.queryByRole("link")).toBeNull();
  expect(h.view.getByText("You")).toBeTruthy();
  fireEvent.change(h.view.getByLabelText("Reply"), { target: { value: "Ship it" } });
  fireEvent.click(h.view.getByRole("button", { name: "Post reply" }));
  await waitFor(() => {
    expect(vi.mocked(h.api.post).mock.calls[0]?.[0]).toMatchObject({
      thread: "thread",
      kind: "answer",
      text: "Ship it",
      links: [],
    });
  });
  await waitFor(() => {
    expect(h.view.getByLabelText("Reply")).toHaveProperty("value", "");
  });
  fireEvent.click(h.view.getByRole("button", { name: "Mark resolved" }));
  await waitFor(() => {
    expect(h.api.resolve).toHaveBeenCalledOnce();
  });
  h.changed();
  await waitFor(() => {
    expect(h.api.threads).toHaveBeenCalledTimes(5);
  });
  fireEvent.keyDown(h.view.getByRole("combobox"), { key: "a" });
  fireEvent.keyDown(h.view.getByRole("combobox"), { key: "Escape" });
  fireEvent.click(h.view.getByText("Close board"));
  expect(h.close).toHaveBeenCalledTimes(2);
  h.view.unmount();
  expect(h.off).toHaveBeenCalledOnce();
});
it("retains idempotency keys across failed replies and resolution retries", async () => {
  const h = setup();
  vi.mocked(h.api.post).mockRejectedValueOnce(new Error("lost response"));
  vi.mocked(h.api.resolve).mockRejectedValueOnce(new Error("lost response"));
  fireEvent.click(await h.view.findByRole("button", { name: /Nightly release/ }));
  fireEvent.change(await h.view.findByLabelText("Reply"), { target: { value: "Yes" } });
  fireEvent.click(h.view.getByText("Post reply"));
  await h.view.findByText("Unable to post reply.");
  fireEvent.click(await h.view.findByRole("button", { name: "Dismiss" }));
  fireEvent.click(h.view.getByText("Post reply"));
  await waitFor(() => {
    expect(h.api.post).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(h.api.post).mock.calls[0]).toEqual(vi.mocked(h.api.post).mock.calls[1]);
  await waitFor(() => {
    expect(h.view.getByText("Mark resolved")).toHaveProperty("disabled", false);
  });
  fireEvent.click(h.view.getByText("Mark resolved"));
  await h.view.findByText("Unable to resolve thread.");
  fireEvent.click(await h.view.findByRole("button", { name: "Dismiss" }));
  fireEvent.click(h.view.getByText("Mark resolved"));
  await waitFor(() => {
    expect(h.api.resolve).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(h.api.resolve).mock.calls[0]).toEqual(vi.mocked(h.api.resolve).mock.calls[1]);
});
it("preserves an unsent reply when reselecting a thread and clears it when switching threads", async () => {
  const h = setup();
  const second = { ...thread, id: "second", title: "Release screenshots" };
  vi.mocked(h.api.threads).mockResolvedValue({ ...list, threads: [thread, second] });
  vi.mocked(h.api.read).mockImplementation(({ thread: id }) =>
    Promise.resolve({ ...detail, thread: id === second.id ? second : thread }),
  );
  h.changed();
  await h.view.findByRole("button", { name: /Release screenshots/ });
  fireEvent.click(h.view.getByRole("button", { name: /Nightly release/ }));
  fireEvent.change(await h.view.findByLabelText("Reply"), { target: { value: "Unsent reply" } });

  fireEvent.click(h.view.getByRole("button", { name: /Nightly release/ }));
  expect(h.view.getByLabelText("Reply")).toHaveProperty("value", "Unsent reply");

  fireEvent.click(h.view.getByRole("button", { name: /Release screenshots/ }));
  await h.view.findByRole("heading", { name: "Release screenshots" });
  expect(h.view.getByLabelText("Reply")).toHaveProperty("value", "");
  expect(h.api.post).not.toHaveBeenCalled();
});
it("loads all pages and keeps resolved threads read-only", async () => {
  const api: MessageBoardApi = {
    threads: vi
      .fn()
      .mockResolvedValueOnce({ ...list, next: "thread" })
      .mockResolvedValue({
        ...list,
        threads: [{ ...thread, id: "second", title: "Older", state: "resolved" }],
        next: null,
      }),
    read: vi
      .fn()
      .mockResolvedValueOnce({
        ...detail,
        thread: { ...thread, id: "second", state: "resolved" },
        next: "post",
      })
      .mockResolvedValue({
        ...detail,
        thread: { ...thread, id: "second", state: "resolved" },
        next: null,
      }),
    post: vi.fn(),
    resolve: vi.fn(),
  };
  const view = render(<MessageBoardPanel api={api} subscribe={() => () => {}} close={() => {}} />);
  fireEvent.click(await view.findByRole("button", { name: /Older/ }));
  await view.findByRole("heading", { name: "Nightly release" });
  expect(api.read).toHaveBeenLastCalledWith({ thread: "second", after: "post" });
  expect(view.queryByLabelText("Reply")).toBeNull();
  expect(view.getByText("Mark resolved")).toHaveProperty("disabled", true);
});
it("surfaces read failures and rejects invalid reply text before calling the API", async () => {
  const h = setup();
  fireEvent.click(await h.view.findByRole("button", { name: /Nightly release/ }));
  fireEvent.change(await h.view.findByLabelText("Reply"), { target: { value: "line\nbreak" } });
  fireEvent.click(h.view.getByText("Post reply"));
  await h.view.findByText("Unable to post reply.");
  expect(h.api.post).not.toHaveBeenCalled();
  h.view.unmount();
  const bad: MessageBoardApi = {
    threads: () => Promise.reject(new Error("disk")),
    read: vi.fn(),
    post: vi.fn(),
    resolve: vi.fn(),
  };
  const view = render(<MessageBoardPanel api={bad} subscribe={() => () => {}} close={() => {}} />);
  await waitFor(() => {
    expect(view.container.textContent).toContain("Board");
  });
});

it("stops pagination when the panel closes or a thread read is superseded", async () => {
  let listReply: (value: BoardThreads) => void = () => {};
  let threadReply: (value: BoardRead) => void = () => {};
  const api: MessageBoardApi = {
    threads: vi.fn(
      () =>
        new Promise<BoardThreads>((resolve) => {
          listReply = resolve;
        }),
    ),
    read: vi.fn(
      () =>
        new Promise<BoardRead>((resolve) => {
          threadReply = resolve;
        }),
    ),
    post: vi.fn(),
    resolve: vi.fn(),
  };
  const subscribe = () => () => {};
  const first = render(<MessageBoardPanel api={api} subscribe={subscribe} close={() => {}} />);
  first.unmount();
  await act(async () => {
    listReply({ ...list, next: "thread" });
    await Promise.resolve();
  });
  expect(api.threads).toHaveBeenCalledOnce();
  const second = render(<MessageBoardPanel api={api} subscribe={subscribe} close={() => {}} />);
  await act(async () => {
    listReply(list);
    await Promise.resolve();
  });
  fireEvent.click(second.getByRole("button", { name: /Nightly release/ }));
  second.unmount();
  await act(async () => {
    threadReply({ ...detail, next: "post" });
    await Promise.resolve();
  });
  expect(api.read).toHaveBeenCalledOnce();
});

it("switches child/topic filters, shows child identity and keeps human notes", async () => {
  const h = setup();
  await h.view.findByText("Nightly release");
  vi.mocked(h.api.threads).mockResolvedValue({
    ...list,
    threads: [{ ...thread, child: { id: "child", worktreeId: "tree" } }],
  });
  fireEvent.click(h.view.getByRole("button", { name: "Children" }));
  await waitFor(() => {
    expect(h.api.threads).toHaveBeenLastCalledWith({ category: "children" });
  });
  await h.view.findByText("App · Child");
  fireEvent.click(h.view.getByRole("button", { name: /Nightly release/ }));
  await h.view.findByLabelText("Reply");
  fireEvent.change(h.view.getByLabelText("Reply"), { target: { value: "Keep this note" } });
  fireEvent.click(h.view.getByRole("button", { name: "Children" }));
  expect(h.view.getByLabelText("Reply")).toHaveProperty("value", "Keep this note");
  fireEvent.click(h.view.getByRole("button", { name: "Cross-repository" }));
  await waitFor(() => {
    expect(h.api.threads).toHaveBeenLastCalledWith({ category: "topics" });
  });
  expect(h.view.queryByLabelText("Reply")).toBeNull();
});

it("renders stored child events as prose and leaves human notes literal", async () => {
  const first = detail.posts[0];
  const human = detail.posts[1];
  if (!first || !human) throw new Error("Missing posts");
  const child = { ...thread, child: { id: "child-private", worktreeId: "tree-private" } };
  const api: MessageBoardApi = {
    threads: vi.fn(() =>
      Promise.resolve({
        ...list,
        threads: [child, { ...child, id: "second", createdAt: "2026-11-01T00:00:00.000Z" }],
      }),
    ),
    read: vi.fn(() =>
      Promise.resolve({
        ...detail,
        thread: child,
        posts: [
          { ...first, text: 'launch · {"prompt":"Fixture task","authorId":"private"}' },
          { ...human, text: 'launch · {"prompt":"A human note"}' },
        ],
      }),
    ),
    post: vi.fn(),
    resolve: vi.fn(),
  };
  const view = render(<MessageBoardPanel api={api} subscribe={() => () => {}} close={() => {}} />);
  await view.findAllByText("Nightly release");
  const times = view.container.querySelectorAll(".message-thread-list time");
  expect([...times].map((time) => time.getAttribute("datetime"))).toEqual([
    child.createdAt,
    "2026-11-01T00:00:00.000Z",
  ]);
  const button = view.getAllByRole("button", { name: /Nightly release/ })[0];
  if (!button) throw new Error("Missing thread");
  fireEvent.click(button);
  await view.findByText("Launched: Fixture task");
  expect(view.container.textContent).not.toContain("private");
  expect(view.getByText('launch · {"prompt":"A human note"}')).toBeTruthy();
});

it("reads structured decisions, answers, and terminal states from their original thread", async () => {
  const questions: NonNullable<MessagePost["questions"]> = [
    { title: "Approve the preview?", options: [{ id: "go", label: "Approve" }] },
    { title: "Await checks?", options: [] },
    { title: "Review a later head?", options: [] },
    { title: "Withdraw this?", options: [] },
    { title: "Proceed?", options: [] },
  ];
  const [initial, answered] = detail.posts;
  if (!initial || !answered) throw new Error("Missing fixtures");
  const states = ["answered", "checking", "stale", "withdrawn", "open"] as const;
  const view = render(
    <MessageBoardPanel
      api={{
        threads: () => Promise.resolve(list),
        read: () =>
          Promise.resolve({
            ...detail,
            posts: [
              {
                ...initial,
                kind: "question",
                questions,
                decisions: questions.map((question, index) => ({
                  repository: "b",
                  post: "post",
                  index,
                  question,
                  status: states[index] ?? "open",
                })),
              },
              {
                ...answered,
                answers: [
                  {
                    post: "post",
                    index: 0,
                    option: "go",
                    subject: { pullRequest: 9, headSha: "a".repeat(40) },
                  },
                  { post: "post", index: 1, other: "<script>Later</script>" },
                ],
              },
            ],
          }),
        post: vi.fn(),
        resolve: vi.fn(),
      }}
      decisions={{ b: 1 }}
      openDecisions={vi.fn()}
      subscribe={() => () => {}}
      close={vi.fn()}
    />,
  );
  fireEvent.click(await view.findByRole("button", { name: /Nightly release/ }));
  expect(await view.findByText("Approve the preview? · Approve")).toBeTruthy();
  expect(view.getByText("PR #9 · aaaaaaaa")).toBeTruthy();
  expect(view.getByText(/<script>Later/)).toBeTruthy();
  expect(view.container.querySelector("script")).toBeNull();
  expect(view.getByText("Withdraw this?").tagName).toBe("S");
  expect(view.getByText(/Checking subject/)).toBeTruthy();
  expect(view.getByText(/· Stale/)).toBeTruthy();
});

it("cancels a superseded thread cursor walk and keeps the human's draft through refresh", async () => {
  const h = setup();
  fireEvent.click(await h.view.findByRole("button", { name: /Nightly release/ }));
  const box = await h.view.findByLabelText("Reply");
  fireEvent.change(box, { target: { value: "Still drafting" } });
  const old = Promise.withResolvers<BoardRead>();
  const read = vi.mocked(h.api.read);
  read.mockReturnValueOnce(old.promise).mockResolvedValue({
    ...detail,
    posts: detail.posts.map((post) => ({ ...post, text: "Updated " + post.id })),
  });
  h.changed();
  h.changed();
  await h.view.findByText("Updated post");
  await act(async () => {
    old.resolve({ ...detail, next: "stale-cursor" });
    await old.promise;
  });
  expect(read).toHaveBeenCalledTimes(3);
  expect(h.view.getByText("Updated post")).toBeTruthy();
  expect(h.view.getByLabelText("Reply")).toHaveProperty("value", "Still drafting");
});
