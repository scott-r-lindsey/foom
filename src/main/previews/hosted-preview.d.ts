import type { Session, WebContentsView } from "electron";
import type { PreviewBounds } from "../../shared/previews";
import type { CanonicalRoot } from "./contained-files";

export interface HostedPreview {
  id: string;
  view: WebContentsView;
  partition: Session;
  readonly root: CanonicalRoot;
  bounds: PreviewBounds;
  loaded: boolean;
  attached: boolean;
}
