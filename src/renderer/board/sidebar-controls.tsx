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

type PendingControl<T> = { value: T; recovering: boolean };
type FooterSource = SettingsReader & Partial<Pick<SettingsSource, "save" | "editSound">>;
export function SidebarControls({ source }: { source: FooterSource | undefined }) {
  const { report, clear } = useBackgroundErrors();
  // An acknowledgement can precede the ordered push. Keep each edited control
  // overlaid independently, including across a failed recovery subscription.
  const [waiting, setWaiting] = useState<{
    interfaceScale?: PendingControl<number>;
    volume?: PendingControl<number>;
    muted?: PendingControl<boolean>;
  }>({});
  const { data, setData, getData, refetch } = useBoardSettings(source, (current) => {
    setWaiting((previous) => {
      const next = { ...previous };
      if (next.interfaceScale?.recovering || next.interfaceScale?.value === current.interfaceScale)
        delete next.interfaceScale;
      if (next.volume?.recovering || next.volume?.value === current.sound.volume)
        delete next.volume;
      if (next.muted?.recovering || next.muted?.value === current.sound.muted) delete next.muted;
      return next;
    });
  });
  const [draft, setDraft] = useState<SettingsPatch>({});
  const audio = data?.settings.sound ?? DEFAULT_SOUND;
  const settings = {
    interfaceScale:
      draft.interfaceScale ?? waiting.interfaceScale?.value ?? data?.settings.interfaceScale ?? 100,
    sound: draft.sound ?? {
      ...audio,
      volume: waiting.volume?.value ?? audio.volume,
      muted: waiting.muted?.value ?? audio.muted,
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
      const track = (recovering: boolean) => {
        if (!source.views) return;
        const { interfaceScale } = next;
        const { volume, muted } = sound;
        setWaiting((previous) => ({
          ...previous,
          ...(interfaceScale === undefined
            ? {}
            : { interfaceScale: { value: interfaceScale, recovering } }),
          ...(volume === undefined ? {} : { volume: { value: volume, recovering } }),
          ...(muted === undefined ? {} : { muted: { value: muted, recovering } }),
        }));
      };
      track(false);
      let failed = false;
      try {
        const { editSound, save: write } = source;
        if (editSound) {
          if (Object.keys(sound).length) await accept(() => editSound(sound));
          const { interfaceScale } = next;
          if (interfaceScale !== undefined) await accept(() => write({ interfaceScale }));
        } else await accept(() => write(next));
        clear("footer-preferences");
      } catch {
        report("footer-preferences", "Unable to save preferences.");
        // Keep the last visible value if the authoritative refresh also fails.
        track(true);
        const result = await refetch();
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
