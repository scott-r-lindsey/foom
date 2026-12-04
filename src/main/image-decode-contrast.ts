import type { ThemeBitmapContrast } from "../shared/theme-bitmap";
import { luminanceContrast, rgb, rgbLuminance } from "../shared/theme-colors";

export function readableArtwork(
  sample: Uint8Array,
  { opacity, paints }: ThemeBitmapContrast,
): boolean {
  // Cropping and tiling can put a small part of the source behind text. Bound
  // each composited channel across the source, including interpolated colors.
  const pixels = new DataView(sample.buffer, sample.byteOffset, sample.byteLength);
  return paints.every(({ background, ink }) => {
    const base = rgb(background);
    const foreground = rgbLuminance(rgb(ink));
    const low: [number, number, number] = [1, 1, 1];
    const high: [number, number, number] = [0, 0, 0];
    for (let index = 0; index < sample.length; index += 4) {
      const alpha = (pixels.getUint8(index + 3) / 255) * opacity;
      for (const offset of [0, 1, 2] as const) {
        const channel =
          (1 - alpha) * base[offset] + (alpha * pixels.getUint8(index + offset)) / 255;
        low[offset] = Math.min(low[offset], channel);
        high[offset] = Math.max(high[offset], channel);
      }
    }
    const nearest = Math.max(rgbLuminance(low), Math.min(rgbLuminance(high), foreground));
    return luminanceContrast(foreground, nearest) >= 4.5;
  });
}
