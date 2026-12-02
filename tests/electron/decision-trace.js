const path = require("node:path");

// Opt-in fixture diagnostics. Preserve the genuine capture, forge polling and
// decision queries. Never record paths, document contents or agent output.
async function startPreviewTrace(app, page) {
  await app.evaluate(
    ({ app }, fixture) => {
      const load = process.getBuiltinModule("module").createRequire(fixture);
      const workspace = load("./workspace-context.js").WorkspaceContext.prototype;
      const messageBoard = workspace.messageBoard;
      const events = [];
      workspace.messageBoard = function (method, input, ...args) {
        const result = messageBoard.call(this, method, input, ...args);
        const phase =
          method === "decisions"
            ? input.repository
              ? "pill query"
              : input.watch?.length
                ? "dialog query"
                : null
            : method;
        if (phase && events.length < 48) {
          void result.then(
            (value) => {
              if (events.length >= 64) return;
              if (method === "decisions") {
                events.push([phase, value.questions.length, value.questions[0]?.status]);
              } else if (method === "preview" || method === "open-preview") {
                events.push([phase, Boolean(value)]);
              }
            },
            () => {
              if (events.length < 64) events.push([phase, "rejected"]);
            },
          );
        }
        return result;
      };
      const trace = (_event, window) => {
        const contents = window.webContents;
        if (!contents.isOffscreen()) return;
        const start = performance.now();
        const record = (phase) => events.push([phase, Math.round(performance.now() - start)]);
        record("created");
        contents.once("did-finish-load", () => record("loaded"));
        contents.once("destroyed", () => record("destroyed"));
        const capture = contents.capturePage.bind(contents);
        contents.capturePage = async (...args) => {
          record("capture");
          try {
            const result = await capture(...args);
            record(result.isEmpty() ? "empty" : "image");
            return result;
          } catch (error) {
            record(
              error.message === "Current display surface not available for capture"
                ? "surface unavailable"
                : "copy rejected",
            );
            contents.once("paint", (_event, _rect, image) =>
              record(image.isEmpty() ? "empty paint" : "paint"),
            );
            throw error;
          }
        };
      };
      app.on("browser-window-created", trace);
      globalThis.finishThumbnailTrace = () => {
        workspace.messageBoard = messageBoard;
        app.off("browser-window-created", trace);
        delete globalThis.finishThumbnailTrace;
        return events;
      };
    },
    path.resolve(__dirname, "../../build/main/workspace/workspace-context.js"),
  );
  await page.evaluate(() => {
    const inputs = [];
    const record = (event) => {
      if (inputs.length < 16)
        inputs.push([event.type, Boolean(event.target.closest(".decision-pill"))]);
    };
    const types = ["pointerdown", "pointerup", "click"];
    for (const type of types) document.addEventListener(type, record, true);
    window.finishDecisionPillInput = () => {
      for (const type of types) document.removeEventListener(type, record, true);
      delete window.finishDecisionPillInput;
      return inputs;
    };
  });
  return async (context) => {
    const state = await page.evaluate(() => {
      const dialog = document.querySelector(".decisions-dialog");
      return {
        inputs: window.finishDecisionPillInput(),
        modal: dialog?.matches(":modal") ?? false,
        question: dialog?.querySelector("h3")?.textContent === "Review the document?",
        status: dialog?.querySelector(".decision-preview [role=status]")?.textContent,
        thumbnail: Boolean(dialog?.querySelector(".decision-preview-open")),
      };
    });
    const capture = await app.evaluate(() => globalThis.finishThumbnailTrace());
    context.diagnostic(`Document preview: ${JSON.stringify({ state, capture })}`);
  };
}

async function startSubjectTrace(app, page) {
  await app.evaluate(
    (_electron, fixture) => {
      const load = process.getBuiltinModule("module").createRequire(fixture);
      const forge = load("./forge-tracking.js").ForgeTracking.prototype;
      const board = load("./message-board.js").MessageBoard.prototype;
      const watch = forge.watchDecisions;
      const poll = forge.pollDecision;
      const query = board.decisions;
      const start = performance.now();
      const events = [];
      const last = new Map();
      const record = (phase, ...facts) => {
        const key = JSON.stringify(facts);
        if (last.get(phase) === key) return;
        last.set(phase, key);
        if (events.length === 64) events.shift();
        events.push([Math.round(performance.now() - start), phase, ...facts]);
      };
      forge.watchDecisions = function (subjects) {
        record("watch", subjects.find((subject) => subject.number === 340)?.after ?? null);
        return watch.call(this, subjects);
      };
      forge.pollDecision = async function (key, subject) {
        record("poll", subject.after, subject.observation);
        try {
          return await poll.call(this, key, subject);
        } finally {
          record(
            "observed",
            subject.after,
            subject.observation,
            subject.failures,
            Boolean(subject.pr),
          );
        }
      };
      board.decisions = function (input) {
        const result = query.call(this, input);
        const row = result.questions.find(
          ({ question }) => question.title === "Approve the current draft head?",
        );
        if (row) record(input.watch.length ? "dialog query" : "initial query", row.status);
        return result;
      };
      globalThis.finishDecisionSubjectTrace = () => {
        forge.watchDecisions = watch;
        forge.pollDecision = poll;
        board.decisions = query;
        delete globalThis.finishDecisionSubjectTrace;
        return events;
      };
    },
    path.resolve(__dirname, "../../build/main/control/forge-tracking.js"),
  );
  return async (context) => {
    const renderer = await page.evaluate(() => {
      const dialog = document.querySelector(".decisions-dialog");
      return {
        modal: dialog?.matches(":modal") ?? false,
        question: dialog?.querySelector("h3")?.textContent === "Approve the current draft head?",
        status: dialog?.querySelector(".decision-subject")?.dataset.status,
        disabled: dialog?.querySelector("fieldset")?.disabled,
      };
    });
    const main = await app.evaluate(() => globalThis.finishDecisionSubjectTrace());
    context.diagnostic(`Decision subject: ${JSON.stringify({ main, renderer })}`);
  };
}

module.exports = { startPreviewTrace, startSubjectTrace };
