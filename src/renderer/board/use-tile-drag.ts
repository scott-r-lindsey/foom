import { useCallback, useEffect, useRef, useState } from "react";
import type { MoveContent, WindowMovesApi } from "../../shared/windows";
import type { TileDrag } from "./tiles.d";

// Match main's token lifetime. Also covers an unacknowledged begin or a lost
// native dragend (for example, a release outside the browser window).
const dragLifetime = 15000;

interface Gesture {
  key: string;
  stop(): void;
}

interface LocalGesture extends Gesture {
  native: boolean;
}

interface IncomingGesture extends Gesture {
  overTarget: boolean;
}

export function useTileDrag(moves: WindowMovesApi | undefined) {
  const [drag, setDrag] = useState<TileDrag>();
  const [incomingDrag, setIncomingDrag] = useState<string | null>(null);
  const local = useRef<LocalGesture | undefined>(undefined);
  const incoming = useRef<IncomingGesture | undefined>(undefined);
  const nativeStartup = useRef(false);
  const finish = useCallback(
    (current: typeof local | typeof incoming, key: string, notifyMain: boolean) => {
      const gesture = current.current;
      if (gesture?.key !== key) return;
      current.current = undefined;
      gesture.stop();
      if (current === local) setDrag(undefined);
      else setIncomingDrag(null);
      if (notifyMain) void moves?.endDrag(key).catch(() => {});
    },
    [moves],
  );
  const endLocal = useCallback(() => {
    if (local.current) finish(local, local.current.key, true);
  }, [finish]);
  const endDrag = useCallback(() => {
    endLocal();
    if (incoming.current?.overTarget) finish(incoming, incoming.current.key, true);
  }, [endLocal, finish]);
  const setIncomingTarget = (token: string | null | undefined, overTarget: boolean) => {
    const gesture = incoming.current;
    if (gesture && gesture.key === token) gesture.overTarget = overTarget;
  };

  const startDrag = (
    origin: TileDrag,
    target: HTMLElement,
    content: MoveContent | undefined,
    native: boolean,
  ) => {
    endLocal();
    nativeStartup.current = native;
    // Use the same key to register and cancel, even before main's reply.
    const key = crypto.randomUUID();
    const end = () => {
      finish(local, key, true);
    };
    const timer = window.setTimeout(end, dragLifetime);
    const contentId = target.dataset["dragContent"];
    const observer = new MutationObserver(() => {
      if (
        !target.isConnected ||
        target.dataset["dragContent"] !== contentId ||
        target.getAttribute("draggable") === "false"
      )
        end();
    });
    observer.observe(document, { childList: true, subtree: true });
    observer.observe(target, { attributeFilter: ["data-drag-content", "draggable"] });
    local.current = {
      key,
      native,
      stop: () => {
        window.clearTimeout(timer);
        observer.disconnect();
        target.removeEventListener("dragend", end);
        nativeStartup.current = false;
      },
    };
    target.addEventListener("dragend", end);
    setDrag(origin);
    if (content) void moves?.beginDrag(content, key).catch(end);
  };

  useEffect(() => {
    const offIncoming = moves?.onDrag((key) => {
      if (incoming.current) finish(incoming, incoming.current.key, false);
      if (!key) return;
      const timer = window.setTimeout(() => {
        finish(incoming, key, false);
      }, dragLifetime);
      incoming.current = {
        key,
        overTarget: false,
        stop: () => {
          window.clearTimeout(timer);
        },
      };
      setIncomingDrag(key);
    });
    const offLocal = moves?.onDragEnded((key) => {
      finish(local, key, false);
    });
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || (!local.current && !incoming.current?.overTarget)) return;
      event.preventDefault();
      event.stopPropagation();
      endDrag();
    };
    // Native HTML drag-and-drop suppresses pointer input by issuing a trusted
    // pointercancel at startup, followed by lostpointercapture if captured.
    // Later pointer cancellation, or input resuming without the button, ends
    // a gesture whose native dragend was missed.
    let releasedCaptureFor: number | undefined;
    const nativeDrag = () => {
      nativeStartup.current = false;
      releasedCaptureFor = undefined;
    };
    const pointerCancel = (event: PointerEvent) => {
      if (nativeStartup.current && event.isTrusted) {
        nativeStartup.current = false;
        releasedCaptureFor = event.pointerId;
        return;
      }
      endLocal();
    };
    const lostCapture = (event: PointerEvent) => {
      if (event.pointerId !== releasedCaptureFor || !event.isTrusted) endLocal();
      releasedCaptureFor = undefined;
    };
    const pointerMove = (event: PointerEvent) => {
      // Chromium can retarget a stationary pointer when a native preview is
      // covered at drag start. Look for actual motion with the button released.
      if ((event.buttons & 1) === 0 && (event.movementX !== 0 || event.movementY !== 0)) endLocal();
    };
    const blur = () => {
      // A native drag can transfer focus with the pointer still held. Its source
      // dragend, resumed pointer input and expiry handle any eventual release.
      if (local.current && !local.current.native) endLocal();
    };
    const listeners = new AbortController();
    const capture = { capture: true, signal: listeners.signal };
    window.addEventListener("keydown", escape, capture);
    window.addEventListener("blur", blur, { signal: listeners.signal });
    window.addEventListener("drag", nativeDrag, capture);
    window.addEventListener("dragover", nativeDrag, capture);
    window.addEventListener("pointercancel", pointerCancel, capture);
    window.addEventListener("lostpointercapture", lostCapture, capture);
    window.addEventListener("pointerup", endLocal, capture);
    window.addEventListener("pointerdown", endLocal, capture);
    window.addEventListener("pointermove", pointerMove, capture);
    // TileArea handles the drop first. This also ends drops elsewhere.
    window.addEventListener("drop", endDrag, { signal: listeners.signal });
    return () => {
      listeners.abort();
      offIncoming?.();
      offLocal?.();
      endDrag();
      if (incoming.current) finish(incoming, incoming.current.key, false);
    };
  }, [moves, finish, endLocal, endDrag]);

  return { drag, incomingDrag, startDrag, endDrag, setIncomingTarget };
}
