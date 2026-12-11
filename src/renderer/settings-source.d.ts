import type { SettingsPatch, SetupState } from "../shared/setup";
import type { SoundEdit } from "../shared/sound-edit";
import type { UpdateNotice } from "../shared/updates";

export interface SettingsReader {
  state(): Promise<SetupState>;
  /** Settings changed in main, for example by a zoom shortcut. */
  subscribe(listener: (state: SetupState) => void): () => void;
}

export interface SettingsSource extends SettingsReader {
  save(patch: SettingsPatch, themeDigest?: string): Promise<SetupState>;
  editSound?(edit: SoundEdit): Promise<SetupState>;
  restartToUpdate?(): Promise<void>;
  dismissUpdateNotice?(notice: UpdateNotice): Promise<void>;
}
