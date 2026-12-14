import { useBackgroundErrors } from "../error-presentation";
import { useBoardRead } from "../data/view-hooks";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  BoardDecision,
  BoardDecisions,
  DecisionAddress,
  DecisionAnswer,
  DecisionChoice,
  MessageBoardApi,
} from "../../shared/message-board";
import {
  DECISION_ANSWER_BYTE_LIMIT,
  boardAnswers,
  boardText,
  decisionAnswerBytes,
} from "../../shared/message-board-validation";

export function decisionLabel(count: number): string {
  return `${String(count)} ${count === 1 ? "decision" : "decisions"}`;
}

export function decisionKey({ post, index }: DecisionAddress): string {
  return `${post}:${String(index)}`;
}

export function DecisionPill({
  count,
  hidden,
  onOpen,
}: {
  count: number;
  hidden: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className="decision-pill"
      aria-label={`${decisionLabel(count)} needed from you`}
      hidden={hidden}
      onClick={onOpen}
    >
      <span aria-hidden="true">◇</span> {decisionLabel(count)}
    </button>
  );
}

const emptyDecisions: BoardDecisions = { counts: {}, questions: [] };

export function useDecisionCounts(
  query: MessageBoardApi["decisions"],
  subscribe: (listener: () => void) => () => void,
): BoardDecisions {
  const { query: counts } = useBoardRead(
    query,
    "counts",
    {},
    query ? () => query({ watch: [] }) : undefined,
    subscribe,
  );
  const { report, clear } = useBackgroundErrors();
  useEffect(() => {
    if (counts.isError) report("decision-counts", "Unable to load decision counts.");
    else if (counts.isSuccess) clear("decision-counts");
  }, [counts.isError, counts.isSuccess, report, clear]);
  return counts.data ?? emptyDecisions;
}

function DecisionPreview({
  row,
  preview,
  openPreview,
  restoreFocus,
}: {
  row: BoardDecision;
  preview: NonNullable<MessageBoardApi["preview"]>;
  openPreview: MessageBoardApi["openPreview"];
  restoreFocus: () => void;
}) {
  const [openFailed, setOpenFailed] = useState(false);
  const openingRef = useRef(false);
  const fullPreviewRef = useRef<HTMLDialogElement>(null);
  const bindFullPreview = useCallback(
    (dialog: HTMLDialogElement | null) => {
      fullPreviewRef.current = dialog;
      if (!dialog) return;
      return () => {
        fullPreviewRef.current = null;
        if (dialog.open) {
          dialog.close();
          restoreFocus();
        }
      };
    },
    [restoreFocus],
  );
  const { post, index } = row;
  const { query } = useBoardRead(preview, "decision-preview", { post, index }, () =>
    preview({ post, index }),
  );
  const image = query.isError ? null : query.data;
  const path = row.question.preview?.path ?? "document";
  return (
    <figure className="decision-preview">
      {image ? (
        <>
          <button
            type="button"
            className="decision-preview-open"
            aria-label={`Open full-size preview of ${path}`}
            onClick={() => fullPreviewRef.current?.showModal()}
          >
            <img src={image} alt={`Preview of ${path}`} />
          </button>
          <dialog
            ref={bindFullPreview}
            className="decision-preview-full"
            aria-label={`Full-size preview of ${path}`}
            onCancel={(event) => {
              event.stopPropagation();
            }}
          >
            <button
              type="button"
              className="decision-preview-close"
              aria-label="Close full-size preview"
              onClick={() => fullPreviewRef.current?.close()}
            >
              ×
            </button>
            <div className="decision-preview-scroll">
              <img src={image} alt={`Preview of ${path}`} />
            </div>
          </dialog>
        </>
      ) : (
        <div role="status">{image === null ? "Preview unavailable" : "Loading preview…"}</div>
      )}
      <figcaption>
        {row.question.preview?.path}
        {image && openPreview && (
          <button
            type="button"
            className="decision-preview-tile"
            aria-label={`Open preview tile for ${path}`}
            onClick={() => {
              if (openingRef.current) return;
              openingRef.current = true;
              setOpenFailed(false);
              void openPreview({ post, index })
                .then(
                  (opened) => {
                    setOpenFailed(!opened);
                  },
                  () => {
                    setOpenFailed(true);
                  },
                )
                .finally(() => {
                  openingRef.current = false;
                });
            }}
          >
            <span aria-hidden="true">⤢</span>
          </button>
        )}
      </figcaption>
      {openFailed && <p role="alert">Unable to open preview.</p>}
    </figure>
  );
}

const statusText = {
  open: "",
  checking: "Checking subject",
  stale: "Stale · PR head changed",
  withdrawn: "Withdrawn",
  answered: "Answered",
};

const checksText = {
  success: "Checks passed",
  pending: "Checks pending",
  failure: "Checks failed",
  none: "No required checks",
  unknown: "Checks unknown",
};

function usableChoice(choice: DecisionChoice | undefined): boolean {
  if (!choice) return false;
  if (choice.option !== undefined) return true;
  try {
    boardText(choice.other);
    return true;
  } catch {
    return false;
  }
}

function QuestionPage({
  row,
  choice,
  choose,
  preview,
  openPreview,
  restoreFocus,
}: {
  row: BoardDecision;
  choice: DecisionChoice | undefined;
  choose: (choice: DecisionChoice) => void;
  preview: MessageBoardApi["preview"];
  openPreview: MessageBoardApi["openPreview"];
  restoreFocus: () => void;
}) {
  const groupId = useId();
  const titleId = useId();
  const { question, status, checks, movedHead } = row;
  const locked = status !== "open";
  return (
    <>
      {(question.subject || status !== "open") && (
        <div className="decision-subject" data-status={status}>
          {question.subject && (
            <span className="decision-badge">
              <span>PR #{question.subject.pullRequest}</span>
              <code>
                {status === "stale" ? (
                  <>
                    <s>{question.subject.headSha.slice(0, 8)}</s>
                    {movedHead && <> → {movedHead.slice(0, 8)}</>}
                  </>
                ) : (
                  question.subject.headSha.slice(0, 8)
                )}
              </code>
            </span>
          )}
          {checks && status === "open" && <span data-checks={checks}>{checksText[checks]}</span>}
          {locked && (
            <span role="status">{status === "stale" ? "Head moved" : statusText[status]}</span>
          )}
        </div>
      )}
      <h3 id={titleId}>{status === "withdrawn" ? <s>{question.title}</s> : question.title}</h3>
      {question.detail && <p>{question.detail}</p>}
      {status === "stale" && <p>Waiting for a new question</p>}
      {preview && question.preview && status !== "withdrawn" && (
        <DecisionPreview
          row={row}
          preview={preview}
          openPreview={openPreview}
          restoreFocus={restoreFocus}
        />
      )}
      <fieldset
        className="decision-options"
        disabled={locked}
        aria-disabled={locked}
        aria-labelledby={titleId}
      >
        {question.options.map(({ id, label, hint }) => (
          <label key={id} className="decision-option">
            <input
              type="radio"
              name={groupId}
              checked={!locked && choice?.option === id}
              aria-disabled={locked}
              onChange={() => {
                choose({ option: id });
              }}
            />
            <span>
              {label}
              {hint && <small>{hint}</small>}
            </span>
          </label>
        ))}
        {!row.grant && (
          <label className="decision-option decision-other">
            <span
              className="decision-other-radio"
              aria-hidden="true"
              data-selected={!locked && choice?.other !== undefined}
            />
            <input
              type="text"
              aria-label="Other answer"
              aria-disabled={locked}
              placeholder="Other…"
              maxLength={8192}
              value={locked ? "" : (choice?.other ?? "")}
              onChange={(event) => {
                choose({ other: event.target.value });
              }}
            />
          </label>
        )}
      </fieldset>
    </>
  );
}

export interface DecisionDraft {
  position: string | null;
  choices: Record<string, DecisionChoice | undefined>;
}
export interface DecisionSession {
  repository: string;
  name: string;
  questions: BoardDecision[];
  draft?: DecisionDraft;
}

export function DecisionsDialog({
  session,
  api,
  openPreview = api.openPreview,
  subscribe,
  close,
}: {
  session: DecisionSession;
  api: MessageBoardApi;
  openPreview?: MessageBoardApi["openPreview"];
  subscribe: (listener: () => void) => () => void;
  close: (draft?: DecisionDraft) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const hideRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useCallback(() => hideRef.current?.focus(), []);
  const headingId = useId();

  const [step, setStep] = useState(() =>
    session.draft?.position === null
      ? session.questions.length
      : Math.max(
          0,
          session.questions.findIndex(
            (question) => decisionKey(question) === session.draft?.position,
          ),
        ),
  );
  const [choices, setChoices] = useState(session.draft?.choices ?? {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pendingRef = useRef<{ fingerprint: string; key: string } | undefined>(undefined);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const decisions = api.decisions;
  const watch = session.questions.map(({ post, index }) => ({ post, index }));
  const { query: watched, refresh } = useBoardRead(
    decisions,
    "questions",
    { watch },
    decisions ? () => decisions({ watch }) : undefined,
    subscribe,
  );
  const stale = watched.isError || watched.isFetching;
  const rows = watched.data
    ? session.questions.map(
        (seed): BoardDecision =>
          watched.data.questions.find((item) => decisionKey(item) === decisionKey(seed)) ?? {
            ...seed,
            status: "withdrawn",
          },
      )
    : session.questions;
  const row = rows[step];
  const key = row && decisionKey(row);
  const choice = key === undefined ? undefined : choices[key];
  const hide = () => {
    close({ position: key ?? null, choices });
  };
  const answers: DecisionAnswer[] = rows.flatMap(({ status, post, index }) => {
    const picked = choices[decisionKey({ post, index })];
    return status === "open" && picked && usableChoice(picked) ? [{ post, index, ...picked }] : [];
  });
  const oversized = decisionAnswerBytes(answers) > DECISION_ANSWER_BYTE_LIMIT;
  const move = (next: number) => {
    setError("");
    setStep(next);
  };
  const submit = async () => {
    if (!api.answer || busy || stale || !answers.length || oversized) return;
    const fingerprint = JSON.stringify(answers);
    const key =
      pendingRef.current?.fingerprint === fingerprint
        ? pendingRef.current.key
        : crypto.randomUUID();
    pendingRef.current = { fingerprint, key };
    setBusy(true);
    setError("");
    try {
      await api.answer(boardAnswers({ answers, idempotencyKey: key }));
      close();
    } catch {
      setError("Unable to submit answers. Check the decisions and try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <dialog
      ref={dialogRef}
      className="decisions-dialog"
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) hide();
      }}
    >
      <div className="decisions-content">
        <header>
          <h2 id={headingId}>{session.name} · decisions</h2>
          <span className="decision-progress" aria-hidden="true">
            {rows.map((item, index) => (
              <i
                key={decisionKey(item)}
                data-step={
                  index === step
                    ? "current"
                    : item.status === "open" && usableChoice(choices[decisionKey(item)])
                      ? "visited"
                      : "pending"
                }
              />
            ))}
            <i data-step={row ? "pending" : "current"} />
          </span>
          <span className="decision-position">
            {row ? `${String(step + 1)} / ${String(rows.length)}` : "Review"}
          </span>
          <button ref={hideRef} type="button" disabled={busy} onClick={hide}>
            Hide
          </button>
        </header>
        <div className="decisions-body">
          {row && key !== undefined ? (
            <QuestionPage
              key={key}
              row={row}
              choice={choice}
              choose={(next) => {
                setChoices((previous) => ({ ...previous, [key]: next }));
              }}
              preview={api.preview}
              openPreview={openPreview}
              restoreFocus={restoreFocus}
            />
          ) : (
            <>
              <h3>Send to {session.name}</h3>
              <ol className="decision-review">
                {rows.map((item, index) => {
                  const id = decisionKey(item);
                  const picked = choices[id];
                  const answer =
                    item.status === "open" && usableChoice(picked)
                      ? (picked?.other ??
                        item.question.options.find(({ id }) => id === picked?.option)?.label)
                      : undefined;
                  return (
                    <li key={id}>
                      <span>
                        {item.status === "withdrawn" ? (
                          <s>{item.question.title}</s>
                        ) : (
                          item.question.title
                        )}
                      </span>
                      <span data-answered={Boolean(answer)}>
                        {answer ??
                          (item.status === "open"
                            ? "Skipped · stays open"
                            : statusText[item.status])}
                      </span>
                      <button
                        type="button"
                        aria-label={`Change ${item.question.title}`}
                        disabled={busy || item.status !== "open"}
                        onClick={() => {
                          move(index);
                        }}
                      >
                        Change
                      </button>
                    </li>
                  );
                })}
              </ol>
              {oversized && (
                <p role="alert">
                  Answers exceed the 8,192 bytes allowed per submission. Shorten an Other answer or
                  skip a question.
                </p>
              )}
            </>
          )}
          {watched.isError && (
            <p role="alert">
              Decisions may be out of date. Refresh before submitting.{" "}
              <button type="button" disabled={watched.isFetching} onClick={refresh}>
                Retry
              </button>
            </p>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
        <footer>
          {step > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                move(step - 1);
              }}
            >
              Back
            </button>
          )}
          <span />
          {row && key !== undefined ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setChoices((previous) => ({ ...previous, [key]: undefined }));
                  move(step + 1);
                }}
              >
                Skip
              </button>
              <button
                type="button"
                className="decision-primary"
                disabled={row.status !== "open" || !usableChoice(choice)}
                onClick={() => {
                  move(step + 1);
                }}
              >
                Next
              </button>
            </>
          ) : (
            <button
              type="button"
              className="decision-primary"
              disabled={busy || stale || !answers.length || oversized}
              onClick={() => {
                void submit();
              }}
            >
              Submit {answers.length} {answers.length === 1 ? "answer" : "answers"}
            </button>
          )}
        </footer>
      </div>
    </dialog>
  );
}
