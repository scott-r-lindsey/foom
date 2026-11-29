import { changedSound } from "../../shared/sound-edit";
import type { SoundEdit } from "../../shared/sound-edit";
import type { AgentPermissionLevel } from "../../shared/agent-permissions";
import { useCallback, useEffect, useRef } from "react";
import { useBackgroundErrors } from "../board/error-presentation";
import type { SoundSettings } from "../../shared/sound";
import type { SetupState } from "../../shared/setup";
import type { SetupSource } from "./setup-source.d";
import type { useSetupState } from "./use-setup-state";
import { message } from "./message";

/** View-local write ordering; main remains the persisted source of truth. */
export function useSetupSaves(
  source: Pick<
    SetupSource,
    "save" | "state" | "views" | "editSound" | "editArguments" | "editAgent"
  >,
  {
    setState,
    receiveState,
    pendingSoundRef,
    previewSettings,
    state,
  }: ReturnType<typeof useSetupState>,
  setError: (error: string) => void,
) {
  const { report: reportFailure, clear } = useBackgroundErrors();
  const argumentSaveRef = useRef<Promise<void>>(Promise.resolve());
  const queuedSoundRef = useRef<SoundSettings>(undefined);
  const soundEdits = useRef<SoundEdit>({});
  const savingSoundRef = useRef(false);
  const flushSound = useCallback(() => {
    const sound = queuedSoundRef.current;
    queuedSoundRef.current = undefined;
    const edit = soundEdits.current;
    soundEdits.current = {};
    if (sound) void (source.editSound?.(edit) ?? source.save({ sound })).catch(() => undefined);
  }, [source]);
  useEffect(() => flushSound, [flushSound]);
  // Keep at most one sound save in flight and one latest edit behind it. The
  // queue drains even when Settings closes, so the final drag position is saved.
  const saveSound = async (sound: SoundSettings) => {
    const changes = changedSound(pendingSoundRef.current ?? state.settings.sound, sound);
    soundEdits.current = {
      ...soundEdits.current,
      ...changes,
      ...(changes.choices
        ? { choices: { ...soundEdits.current.choices, ...changes.choices } }
        : {}),
    };
    pendingSoundRef.current = sound;
    queuedSoundRef.current = sound;
    if (savingSoundRef.current) return;
    savingSoundRef.current = true;
    const takeQueued = () => {
      const next = queuedSoundRef.current;
      queuedSoundRef.current = undefined;
      return next;
    };
    let nextSound = takeQueued();
    while (nextSound) {
      let saved: SetupState | undefined;
      try {
        const edit = soundEdits.current;
        soundEdits.current = {};
        saved = await (source.editSound?.(edit) ?? source.save({ sound: nextSound }));
        clear("sound-preferences");
      } catch {
        reportFailure("sound-preferences", "Unable to save sound preferences.");
        saved = await source.state().catch(() => undefined);
      }
      nextSound = takeQueued();
      if (!nextSound) pendingSoundRef.current = undefined;
      if (saved) receiveState(saved);
    }
    savingSoundRef.current = false;
  };

  /** Shows the change at once; if main refuses it, shows main's settings again. */
  const save = (patch: Parameters<SetupSource["save"]>[0], themeDigest?: string) => {
    const soundOnly = patch.sound && Object.keys(patch).length === 1;
    const complete = source.views && !soundOnly ? previewSettings(patch) : undefined;
    if (!complete)
      setState((current) => ({ ...current, settings: { ...current.settings, ...patch } }));
    if (patch.sound && soundOnly) {
      void saveSound(patch.sound);
      return;
    }
    const agentEdits = Object.entries(patch.agents ?? {}).filter(
      ([id, enabled]) => enabled !== state.settings.agents[id],
    );
    const agentEdit =
      Object.keys(patch).length === 1 && agentEdits.length === 1 ? agentEdits[0] : undefined;
    const saving =
      agentEdit && source.editAgent
        ? source.editAgent(...agentEdit)
        : source.save(patch, ...(themeDigest ? [themeDigest] : []));
    void saving.then(
      (next) => {
        complete?.();
        receiveState(next);
      },
      (caught: unknown) => {
        complete?.();
        setError(message(caught));
        source.state().then(receiveState, () => undefined);
      },
    );
  };
  const saveArguments = (id: string, args: readonly string[], expected?: readonly string[]) => {
    const saving = argumentSaveRef.current
      .catch(() => undefined)
      .then(async () => {
        const next =
          expected && source.editArguments
            ? await source.editArguments(id, expected, args)
            : await source.save({ agentArguments: { [id]: args } });
        receiveState(next);
      });
    argumentSaveRef.current = saving;
    return saving;
  };
  const savePermission = async (
    scope: string,
    agent: string,
    level: AgentPermissionLevel | null,
  ) => {
    receiveState(
      await source.save({ agentPermissions: { [scope]: { [agent]: level ? { level } : null } } }),
    );
  };
  return { save, saveArguments, savePermission, flushSound };
}
