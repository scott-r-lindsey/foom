import { CustomThemeHint } from "./custom-theme-hint";
import { ThemeMenu } from "./theme-menu";
import type { ThemeCatalog } from "../../shared/theme-file";
import { ThemeFilesStatus } from "./theme-files-status";
import { useDarkAppearance } from "./use-dark-appearance";
import type { CSSProperties } from "react";
import {
  interfaceThemes,
  resolveInterfaceTheme,
  parseInterfaceTheme,
} from "../../shared/interface-themes";
import type { InterfaceTheme, InterfaceThemeId } from "../../shared/interface-theme";
import type { Settings, SettingsPatch } from "../../shared/setup";

const choices: readonly InterfaceThemeId[] = [
  "eclipse-light",
  "eclipse-dark",
  "high-contrast",
  "deep-field",
  "moonlight",
  "graphite",
  "midnight-indigo",
  "machinist",
  "risograph",
  "sumi",
  "greenbar",
  "contour",
  "vectorscope",
  "bathysphere",
  "night-market",
  "clear-margin",
  "overture",
  "herbarium",
  "twill",
  "lido",
  "plinth",
  "counterpoise",
  "nightjar",
];
const swatches = ["bg", "surface", "accent", "highlight", "attention", "done", "failed"] as const;

function MenuPreview({
  colors,
  image,
  alternate,
}: {
  colors: InterfaceTheme["colors"];
  image?: string | undefined;
  alternate?: InterfaceTheme["colors"] | undefined;
}) {
  return (
    <span className="theme-menu-preview" aria-hidden="true">
      {image ? (
        <span
          className="theme-thumbnail"
          style={{
            backgroundColor: colors.bg,
            backgroundImage: `url("foom-theme://bitmap/${image}")`,
          }}
        />
      ) : (
        <svg className="theme-thumbnail" viewBox="0 0 48 24" aria-hidden="true">
          {(alternate ? [colors, alternate] : [colors]).map((palette, index) => {
            const height = alternate ? 12 : 24;
            return (
              <g key={palette.bg} transform={index === 0 ? undefined : "translate(0 12)"}>
                <rect width="48" height={height} fill={palette.bg} />
                <rect
                  x="2.5"
                  y="2.5"
                  width="43"
                  height={height - 5}
                  rx="2"
                  fill={palette.surface}
                  stroke={palette.line}
                />
                <circle cx="9" cy={height / 2} r="2" fill={palette.accent} />
                <rect
                  x="15"
                  y={height / 2 - 2}
                  width="25"
                  height="1.5"
                  rx=".75"
                  fill={palette.ink}
                />
                <rect
                  x="15"
                  y={height / 2 + 1}
                  width="16"
                  height="1"
                  rx=".5"
                  fill={palette.muted}
                />
              </g>
            );
          })}
        </svg>
      )}
      {swatches.map((key) => {
        const color = colors[key] ?? colors.accent;
        return (
          <span
            key={key}
            style={{
              background: alternate
                ? `linear-gradient(to bottom, ${color} 50%, ${alternate[key] ?? alternate.accent} 50%)`
                : color,
            }}
          />
        );
      })}
    </span>
  );
}

const states = [
  { state: "working", label: "Working", reason: "Output is arriving", ink: "accent" },
  {
    state: "needs_input",
    label: "Needs you",
    reason: "Waiting for your approval",
    ink: "attention-ink",
  },
  { state: "done", label: "Done", reason: "Finished successfully", ink: "done-ink" },
  { state: "failed", label: "Failed", reason: "Exited with an error", ink: "failed-ink" },
  { state: "quiet_ok", label: "Quiet", reason: "Quiet but fine", ink: "muted" },
] as const;
export function InterfaceThemePicker({
  settings,
  onChange,
  catalog,
  openFolder,
  compact = false,
}: {
  compact?: boolean;
  catalog?: ThemeCatalog | undefined;
  openFolder?: (() => Promise<void>) | undefined;
  settings: Settings;
  onChange: (patch: SettingsPatch, themeDigest?: string) => void;
}) {
  const systemDark = useDarkAppearance();
  const selected = settings.interfaceTheme;
  const theme = resolveInterfaceTheme(settings.interfaceTheme, systemDark, catalog);
  const previewColors = {
    ...theme.colors,
    highlight: theme.colors.highlight ?? theme.colors.accent,
    "highlight-deep": theme.colors["highlight-deep"] ?? theme.colors["accent-deep"],
  };
  const style: CSSProperties = {
    colorScheme: theme.base,
    ...Object.fromEntries(Object.entries(previewColors).map(([key, value]) => [`--${key}`, value])),
  };
  return (
    <div className="interface-theme-settings">
      <div className="interface-theme-picker-column">
        <ThemeMenu
          label="Theme"
          selected={typeof selected === "string" ? selected : ""}
          choices={[
            {
              id: "follow",
              preview:
                selected === "follow" ? (
                  <MenuPreview colors={theme.colors} />
                ) : (
                  <MenuPreview
                    colors={interfaceThemes["eclipse-light"].colors}
                    alternate={interfaceThemes["eclipse-dark"].colors}
                  />
                ),
              name:
                selected === "follow"
                  ? `Default · Eclipse ${systemDark ? "Dark" : "Light"}`
                  : "Default",
            },
            ...choices.map((id) => ({
              id,
              name: interfaceThemes[id].name,
              preview: (
                <MenuPreview
                  colors={interfaceThemes[id].colors}
                  image={
                    typeof FOOM_THEME_PREVIEWS === "undefined" ? undefined : FOOM_THEME_PREVIEWS[id]
                  }
                />
              ),
            })),
            ...(catalog?.interface ?? []).map((entry) => ({
              id: entry.id,
              name: entry.theme.name,
              custom: true,
              preview: (
                <MenuPreview
                  colors={entry.theme.colors}
                  image={
                    selected === entry.id && catalog?.activeBitmaps?.theme === entry.id
                      ? catalog.activeBitmaps.slots.empty?.[0]?.id
                      : undefined
                  }
                />
              ),
            })),
          ]}
          onChange={(id) => {
            const offered = catalog?.interface.find((entry) => entry.id === id);
            onChange(
              { interfaceTheme: parseInterfaceTheme(id) },
              ...(offered?.digest ? [offered.digest] : []),
            );
          }}
        />
        {!compact && <CustomThemeHint />}
      </div>
      {!compact && (
        <section
          className="interface-theme-preview"
          aria-label="Interface theme preview"
          style={style}
        >
          <h3>
            {typeof selected === "object"
              ? `${theme.name} · Custom theme`
              : `${theme.name} preview`}
          </h3>
          <div role="list" aria-label="Terminal status previews">
            {states.map(({ state, label, reason, ink }) => (
              <div
                role="listitem"
                key={state}
                className="board-row theme-preview-row"
                data-state={state}
              >
                <span className="board-light" aria-hidden="true" />
                <span style={{ color: theme.colors[ink] }}>{label}</span>
                <span className="theme-preview-reason">{reason}</span>
              </div>
            ))}
          </div>
        </section>
      )}
      {!compact && <ThemeFilesStatus catalog={catalog} kind="theme" openFolder={openFolder} />}
    </div>
  );
}
