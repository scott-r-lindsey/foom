import type { ConfirmationWindowApi } from "../shared/confirmation";
import type { DesktopApi } from "../shared/desktop";

declare global {
  const FOOM_THEME_PREVIEWS: Readonly<Record<string, string>>;
  const FOOM_SAMPLE_BOARD: boolean;
  interface Window {
    readonly desktop: DesktopApi;
    readonly confirmation: ConfirmationWindowApi;
  }
}
