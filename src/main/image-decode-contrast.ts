import type { ThemeBitmapContrast } from "../shared/theme-bitmap";
import { luminanceContrast, rgb, rgbLuminance } from "../shared/theme-colors";

export function readableArtwork(
  sample: Uint8Array,
  { opacity, paints }: ThemeBitmapContrast,
): boolean {
  // Any part of the image can land behind text with a different crop or anchor.
  // Check the lower fifth percentile of contrast over the whole sampled image.
  const pixels = new DataView(sample.buffer, sample.byteOffset, sample.byteLength);
  const failLimit = Math.floor((sample.length / 4) * 0.05);
  return paints.every(({ background, ink }) => {
    const base = rgb(background);
    const foreground = rgbLuminance(rgb(ink));
    let failures = 0;
    for (let index = 0; index < sample.length; index += 4) {
      const alpha = (pixels.getUint8(index + 3) / 255) * opacity;
      const channel = (offset: 0 | 1 | 2) =>
        (1 - alpha) * base[offset] + (alpha * pixels.getUint8(index + offset)) / 255;
      const painted = rgbLuminance([channel(0), channel(1), channel(2)]);
      if (luminanceContrast(foreground, painted) < 4.5 && ++failures > failLimit) return false;
    }
    return true;
  });
}
