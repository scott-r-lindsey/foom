import sharp from "sharp";
import { createHash } from "node:crypto";

/** Choose the first validated empty piece independently of random board placement. */
export async function buildThemePreviews(themePackages, artworkGate) {
  const previews = {};
  const previewIds = {};
  try {
    for (const [id, theme] of themePackages) {
      const snapshot = await artworkGate.loadBuiltin(id, theme);
      const empty = snapshot.slots.empty?.[0];
      if (!empty) continue;
      const png = await sharp(empty.png).resize(96, 48).png().toBuffer();
      const digest = createHash("sha256").update(png).digest("hex");
      previews[digest] = png.toString("base64");
      previewIds[id] = digest;
    }
  } finally {
    artworkGate.dispose();
  }
  return { previews, previewIds };
}
