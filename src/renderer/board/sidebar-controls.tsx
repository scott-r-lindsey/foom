import { changedSound } from "../../shared/sound-edit";
import type { SoundEdit } from "../../shared/sound-edit";
import { useBackgroundErrors } from "../error-presentation";
import { useBoardSettings } from "../data/view-hooks";
import { useEffect, useRef, useState } from "react";
import { SCALES } from "../../shared/config-settings";
import type { SettingsPatch } from "../../shared/setup";
import type { AudioSink } from "../../shared/sound";
import { DEFAULT_SOUND, soundVolume } from "../../shared/sounds";
import type { SettingsReader, SettingsSource } from "../settings-source.d";
import { VolumeControl } from "../sound/volume-control";
import { useWheelNotch } from "../wheel-notch";
import { createAudioSink } from "../sound/web-audio";

type FooterSource = SettingsReader & Partial<Pick<SettingsSource, "save" | "editSound">>;
export function SidebarControls({ source }: { source: FooterSource | undefined }) {
  const { report, clear } = useBackgroundErrors();
  // Completed writes wait here for a fresh snapshot, including recovery. In-flight
  // and queued edits stay in draft, so a publication cannot retire them.
  const [waiting, setWaiting] = useState<{
    interfaceScale?: number;
    volume?: number;
    muted?: boolean;
  }>({});
  const { data, setData, getData, refetch } = useBoardSettings(source, () => {
    setWaiting({});
  });
  const [draft, setDraft] = useState<SettingsPatch>({});
  const audio = data?.settings.sound ?? DEFAULT_SOUND;
  const settings = {
    interfaceScale:
      draft.interfaceScale ?? waiting.interfaceScale ?? data?.settings.interfaceScale ?? 100,
    sound: draft.sound ?? {
      ...audio,
      volume: waiting.volume ?? audio.volume,
      muted: waiting.muted ?? audio.muted,
    },
  };
  const soundEditsRef = useRef<SoundEdit>({});
  const pendingRef = useRef<SettingsPatch>(undefined);
  const inFlightRef = useRef<SettingsPatch>(undefined);
  const savingRef = useRef(false);
  const sinkRef = useRef<AudioSink>(undefined);
  const sampleTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showSettings = (fallback?: SettingsPatch) => {
    setDraft({ ...fallback, ...inFlightRef.current, ...pendingRef.current });
  };
  useEffect(() => {
    if (!source) return;
    const audio = createAudioSink();
    sinkRef.current = audio;
    return () => {
      clearTimeout(sampleTimerRef.current);
      audio.dispose();
      sinkRef.current = undefined;
    };
  }, [source]);
  useEffect(() => {
    sinkRef.current?.configure(settings.sound.choices);
  }, [settings.sound.choices]);
  useEffect(() => {
    if (settings.sound.muted || settings.sound.volume === 0) sinkRef.current?.silenceAlerts();
  }, [settings.sound.muted, settings.sound.volume]);
  const save = async (patch: SettingsPatch) => {
    if (patch.sound)
      soundEditsRef.current = {
        ...soundEditsRef.current,
        ...changedSound(
          pendingRef.current?.sound ?? inFlightRef.current?.sound ?? settings.sound,
          patch.sound,
        ),
      };
    pendingRef.current = { ...pendingRef.current, ...patch };
    showSettings();
    if (savingRef.current || !source?.save) return;
    savingRef.current = true;
    while (pendingRef.current) {
      const next: SettingsPatch = pendingRef.current;
      // Keep the sent patch visible while queuing only newly requested writes.
      inFlightRef.current = next;
      pendingRef.current = undefined;
      const sound = soundEditsRef.current;
      soundEditsRef.current = {};
      const accept = async (write: () => ReturnType<SettingsSource["save"]>) => {
        const before = getData();
        const result = await write();
        if (before === getData()) setData(result);
      };
      const beforeWrite = getData();
      const { interfaceScale } = next;
      const { volume, muted } = sound;
      const refresh = () => {
        if (source.views) {
          setWaiting((previous) => ({
            ...previous,
            ...(interfaceScale === undefined ? {} : { interfaceScale }),
            ...(volume === undefined ? {} : { volume }),
            ...(muted === undefined ? {} : { muted }),
          }));
        }
        return refetch();
      };
      let failed = false;
      try {
        const { editSound, save: write } = source;
        if (editSound) {
          if (Object.keys(sound).length) await accept(() => editSound(sound));
          if (interfaceScale !== undefined) await accept(() => write({ interfaceScale }));
        } else await accept(() => write(next));
        // Main can coalesce this write with another window's later edit. If
        // we haven't observed our write, reconnect after its acknowledgement.
        // Every snapshot on that subscription is at least as new as the write.
        if (source.views) {
          const current = getData();
          if (
            current === beforeWrite ||
            (interfaceScale !== undefined && current?.settings.interfaceScale !== interfaceScale) ||
            (volume !== undefined && current?.settings.sound.volume !== volume) ||
            (muted !== undefined && current?.settings.sound.muted !== muted)
          )
            await refresh();
        }
        clear("footer-preferences");
      } catch {
        report("footer-preferences", "Unable to save preferences.");
        // Keep the last visible value if the authoritative refresh also fails.
        const result = await refresh();
        failed = result?.isError === true;
      }
      inFlightRef.current = undefined;
      showSettings(failed ? next : undefined);
    }
    savingRef.current = false;
  };
  const wheelNotch = useWheelNotch();
  const index = SCALES.indexOf(settings.interfaceScale);
  return (
    <>
      <div
        className="footer-zoom"
        role="group"
        aria-label="Zoom"
        onWheel={(event) => {
          const direction = wheelNotch(event);
          if (!direction) return;
          const next = SCALES[SCALES.indexOf(settings.interfaceScale) + direction];
          if (next !== undefined) void save({ interfaceScale: next });
        }}
      >
        <button
          className="footer-tool"
          type="button"
          aria-label="Zoom out"
          title="Zoom out"
          disabled={index === 0}
          onClick={() => {
            void save({ interfaceScale: SCALES[index - 1] ?? 80 });
          }}
        >
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2 5h6" />
          </svg>
        </button>
        <button
          className="footer-zoom-value"
          type="button"
          data-default={settings.interfaceScale === 100 || undefined}
          aria-label={`Zoom ${String(settings.interfaceScale)}%${settings.interfaceScale === 100 ? "" : ", reset to 100%"}`}
          title={settings.interfaceScale === 100 ? "Zoom" : "Reset zoom"}
          onClick={() => {
            void save({ interfaceScale: 100 });
          }}
        >
          {settings.interfaceScale}%
        </button>
        <button
          className="footer-tool"
          type="button"
          aria-label="Zoom in"
          title="Zoom in"
          disabled={index === SCALES.length - 1}
          onClick={() => {
            void save({ interfaceScale: SCALES[index + 1] ?? 300 });
          }}
        >
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2 5h6M5 2v6" />
          </svg>
        </button>
      </div>
      <VolumeControl
        settings={settings.sound}
        onChange={(sound) => {
          void save({ sound });
        }}
        onSample={(sound) => {
          clearTimeout(sampleTimerRef.current);
          sinkRef.current?.configure(sound.choices);
          sinkRef.current?.alert("done", soundVolume(sound, "alert"));
          sampleTimerRef.current = setTimeout(() => {
            sinkRef.current?.silenceAlerts();
          }, 2000);
        }}
      />
    </>
  );
}
