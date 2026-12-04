import sharp from "sharp";
import type { DecodedThemeBitmap } from "../shared/theme-bitmap";
import {
  IMAGE_BYTES,
  IMAGE_PIXELS,
  imageDimensions,
  imagePng,
  rasterImageFormat,
} from "../shared/image-paste";

/** Called only in the disposable decoder process. Accept bytes, never a path/URL. */
async function decode(bytes: Uint8Array, allowGif: boolean): Promise<Buffer> {
  if (bytes.length === 0 || bytes.length > IMAGE_BYTES) throw new Error("Image size refused");
  const input = Buffer.from(bytes);
  const format = rasterImageFormat(input);
  if (!format || (!allowGif && format === "gif")) throw new Error("Image format refused");
  sharp.cache(false);
  sharp.concurrency(1);
  const image = sharp(input, {
    limitInputPixels: IMAGE_PIXELS,
    limitInputChannels: 4,
    pages: 1,
    page: 0,
    failOn: "warning",
  });
  const metadata = await image.metadata();
  if (metadata.format !== format || !imageDimensions(metadata.width, metadata.height))
    throw new Error("Image dimensions refused");
  const png = await image.autoOrient().png().toBuffer();
  if (!imagePng(png)) throw new Error("Image output refused");
  return png;
}

export function decodeImage(bytes: Uint8Array): Promise<Uint8Array> {
  return decode(bytes, true);
}

/** Retain both color extremes at every alpha, even for a one-pixel feature. */
function contrastSamples(pixels: Buffer): Uint8Array {
  const minima = Buffer.alloc(256 * 4, 255);
  const maxima = Buffer.alloc(256 * 4);
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels.readUInt8(index + 3);
    const bucket = alpha * 4;
    maxima[bucket + 3] = 1;
    for (let channel = 0; channel < 3; channel++) {
      const value = pixels.readUInt8(index + channel);
      const offset = bucket + channel;
      minima[offset] = Math.min(minima.readUInt8(offset), value);
      maxima[offset] = Math.max(maxima.readUInt8(offset), value);
    }
  }
  const samples: number[] = [];
  for (let bucket = 0; bucket < maxima.length; bucket += 4) {
    if (maxima[bucket + 3] === 0) continue;
    const alpha = bucket / 4;
    samples.push(
      ...minima.subarray(bucket, bucket + 3),
      alpha,
      ...maxima.subarray(bucket, bucket + 3),
      alpha,
    );
  }
  return Uint8Array.from(samples);
}

export async function decodeThemeBitmap(bytes: Uint8Array): Promise<DecodedThemeBitmap> {
  const png = await decode(bytes, false);
  const rgba = sharp(png).toColourspace("srgb").ensureAlpha().raw();
  const reduced = await rgba
    .clone()
    .resize(64, 64, { fit: "inside", withoutEnlargement: true })
    .toBuffer();
  const buckets = new Map<number, { weight: number; rgb: number[] }>();
  for (let index = 0; index < reduced.length; index += 4) {
    const rgb = [...reduced.subarray(index, index + 3)];
    const alpha = reduced.readUInt8(index + 3);
    if (alpha < 32) continue;
    const key = rgb.reduce((key, channel) => key * 8 + (channel >> 5), 0);
    const bucket = buckets.get(key) ?? { weight: 0, rgb: [0, 0, 0] };
    bucket.weight += alpha;
    bucket.rgb = bucket.rgb.map((sum, channel) => sum + (rgb[channel] ?? 0) * alpha);
    buckets.set(key, bucket);
  }
  const colors = [...buckets.values()]
    .sort((left, right) => right.weight - left.weight)
    .slice(0, 3)
    .map(
      ({ weight, rgb }) =>
        "#" +
        rgb
          .map((sum) =>
            Math.round(sum / weight)
              .toString(16)
              .padStart(2, "0"),
          )
          .join(""),
    );
  return { png, colors, sample: contrastSamples(await rgba.toBuffer()) };
}
