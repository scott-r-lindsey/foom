// Capture timers from one synchronous Electron main method while leaving every
// other timer on real time.
function captureTimers(run, timers) {
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    const parkedCallback = () => {};
    const handle = nativeSetTimeout(parkedCallback, delay);
    timers.set(handle, {
      delay,
      fire() {
        // Node clears _onTimeout on cancellation, including calls to native
        // clearTimeout after capture has restored the globals.
        if (!timers.delete(handle) || handle._onTimeout !== parkedCallback) {
          throw new Error("Cannot fire an inactive captured timer");
        }
        nativeClearTimeout(handle);
        callback(...args);
      },
    });
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    timers.delete(handle);
    nativeClearTimeout(handle);
  };
  try {
    return run();
  } finally {
    globalThis.setTimeout = nativeSetTimeout;
    globalThis.clearTimeout = nativeClearTimeout;
  }
}

function installUnreadReminderClock(entry) {
  const path = require("node:path");
  const reminder = require(path.join(entry, "build/main/control/unread-child-events.js"));
  const ProductionUnreadChildEvents = reminder.UnreadChildEvents;
  let now = Date.now();
  let pending;
  const schedule = (callback, delay) => {
    if (pending) throw new Error("Unread reminder must cancel its previous timer");
    pending = { callback, due: now + delay };
    return () => {
      pending = undefined;
    };
  };

  reminder.UnreadChildEvents = class extends ProductionUnreadChildEvents {
    constructor(changed, _now, event) {
      super(changed, () => now, event, schedule);
    }
  };
  globalThis.unreadReminderClock = {
    delay: () => (pending ? pending.due - now : null),
    advance(elapsed) {
      const target = now + elapsed;
      let fired = 0;
      while (pending && pending.due <= target) {
        const { callback, due } = pending;
        pending = undefined;
        now = due;
        callback();
        fired++;
      }
      now = target;
      return fired;
    },
  };
}

module.exports = { captureTimers, installUnreadReminderClock };
