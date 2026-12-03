import { changedSound } from "../../shared/sound-edit";
import type { SoundEdit } from "../../shared/sound-edit";
import { useBackgroundErrors } from "./error-presentation";
import { useCallback, useEffect, useRef, useState } from "react";
import { SCALES } from "../../shared/config-settings";
import type { SettingsPatch } from "../../shared/setup";
import type { AudioSink } from "../../shared/sound";
import { DEFAULT_SOUND, soundVolume } from "../../shared/sounds";
import type { SetupSource } from "../preflight/setup-source.d";
import { VolumeControl } from "../sound/volume-control";
import { useWheelNotch } from "../wheel-notch";
import { createAudioSink } from "../sound/web-audio";

type FooterSource = Pick<SetupSource, "state" | "subscribe"> &
  Partial<Pick<SetupSource, "save" | "editSound">>;
export function SidebarControls({ source }: { source: FooterSource | undefined }) {
  const { report, clear } = useBackgroundErrors();
  const [settings, setSettings] = useState({ interfaceScale: 100, sound: DEFAULT_SOUND });
  const settingsRef = useRef(settings);
  const savedRef = useRef(settings);
  const revisionRef = useRef(0);
  const soundEditsRef = useRef<SoundEdit>({});
  const pendingRef = useRef<SettingsPatch>(undefined);
  const inFlightRef = useRef<SettingsPatch>(undefined);
  const savingRef = useRef(false);
  const sinkRef = useRef<AudioSink>(undefined);
  const sampleTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showSettings = useCallback(() => {
    settingsRef.current = { ...savedRef.current, ...inFlightRef.current, ...pendingRef.current };
    setSettings(settingsRef.current);
  }, []);
  useEffect(() => {
    if (!source) return;
    let active = true;
    let changed = false;
    const receive = (next: typeof settings) => {
      if (!active) return;
      revisionRef.current++;
      savedRef.current = next;
      showSettings();
    };
    const off = source.subscribe(({ settings }) => {
      changed = true;
      receive(settings);
    });
    void source.state().then(
      ({ settings }) => {
        if (!changed) receive(settings);
      },
      () => {},
    );
    return () => {
      active = false;
      off();
    };
  }, [source, showSettings]);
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
        ...changedSound(settingsRef.current.sound, patch.sound),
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
      const accept = async (write: () => Promise<{ settings: typeof settings }>) => {
        const revision = revisionRef.current;
        const result = await write();
        if (revision === revisionRef.current) savedRef.current = result.settings;
      };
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
        savedRef.current = { ...savedRef.current, ...next };
        await accept(() => source.state()).catch(() => undefined);
      }
      inFlightRef.current = undefined;
      showSettings();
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
          const next = SCALES[SCALES.indexOf(settingsRef.current.interfaceScale) + direction];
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
