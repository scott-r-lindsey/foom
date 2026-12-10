import { readableArtwork } from "../../../../src/main/image-decode-contrast";
import { expect, test } from "vitest";
import sharp from "sharp";
import { decodeImage, decodeThemeBitmap } from "../../../../src/main/image-decode";
import { IMAGE_BYTES, imagePng } from "../../../../src/shared/image-paste";

test("decodes PNG JPEG WebP GIF to stripped PNG and retains alpha", async () => {
  const image = sharp({
    create: { width: 4, height: 3, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } },
  });
  for (const format of ["png", "jpeg", "webp", "gif"] as const) {
    const encoded = await image
      .clone()
      .withMetadata()
      .withExif({ IFD0: { Artist: "private" } })
      .toFormat(format)
      .toBuffer();
    const result = await decodeImage(encoded);
    expect(imagePng(result)).toBe(true);
    const metadata = await sharp(result).metadata();
    expect(metadata.width).toBe(4);
    expect(metadata.height).toBe(3);
    expect(metadata.exif).toBeUndefined();
    expect(metadata.icc).toBeUndefined();
    if (format === "png") expect(metadata.hasAlpha).toBe(true);
  }
});
test("rejects unsupported, truncated, oversized and excessive pixel/axis data", async () => {
  for (const bytes of [
    Buffer.alloc(0),
    Buffer.alloc(IMAGE_BYTES + 1),
    Buffer.from("<svg/>"),
    Buffer.from("GIF89a"),
    Buffer.from([255, 216, 255]),
  ])
    await expect(decodeImage(bytes)).rejects.toThrow();
  const tooWide = await sharp({
    create: { width: 8193, height: 1, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  await expect(decodeImage(tooWide)).rejects.toThrow("dimensions");
  const tooMany = await sharp({
    create: { width: 4001, height: 4000, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  await expect(decodeImage(tooMany)).rejects.toThrow();
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  await expect(decodeImage(png.subarray(0, 40))).rejects.toThrow();
});
test("animation publishes only the first composited frame", async () => {
  const pixels = Buffer.from([255, 255, 0, 255, 255, 0, 0, 255, 255, 0, 255, 255]);
  const gif = await sharp(pixels, { raw: { width: 2, height: 2, channels: 3, pageHeight: 1 } })
    .gif({ loop: 0 })
    .toBuffer();
  const output = await decodeImage(gif);
  const { data, info } = await sharp(output)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  expect(info.height).toBe(1);
  expect([...data]).toEqual([255, 255, 0, 255, 255, 0]);
});

test("applies orientation and refuses a normalized PNG above the output byte cap", async () => {
  const { randomBytes } = await import("node:crypto");
  const oriented = await sharp({ create: { width: 4, height: 3, channels: 3, background: "red" } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  const rotated = await sharp(await decodeImage(oriented)).metadata();
  expect(rotated.width).toBe(3);
  expect(rotated.height).toBe(4);
  expect(rotated.orientation).toBeUndefined();
  const input = await sharp(randomBytes(1400 * 1400 * 3), {
    raw: { width: 1400, height: 1400, channels: 3 },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  expect(input.length).toBeLessThan(IMAGE_BYTES);
  await expect(decodeImage(input)).rejects.toThrow("output");
});

test("theme decode samples dominant visible colors without accepting GIF", async () => {
  const source = sharp({
    create: { width: 4, height: 8, channels: 4, background: { r: 255, g: 178, b: 62, alpha: 1 } },
  });
  const png = await source.clone().withMetadata().png().toBuffer();
  const result = await decodeThemeBitmap(png);
  expect(result.colors).toEqual(["#ffb23e"]);
  expect(imagePng(result.png)).toBe(true);
  const blank = await sharp({
    create: { width: 4, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();
  expect((await decodeThemeBitmap(blank)).colors).toEqual([]);
  await expect(decodeThemeBitmap(await source.gif().toBuffer())).rejects.toThrow("format");
});

test("theme decode ranks sampled colors by visible weight", async () => {
  const source = await sharp(Buffer.from([255, 0, 0, 64, 0, 255, 0, 255, 0, 0, 255, 128]), {
    raw: { width: 3, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
  expect((await decodeThemeBitmap(source)).colors).toEqual(["#00ff00", "#0000ff", "#ff0000"]);
});

test.each(["png", "webp"] as const)(
  "theme artwork preserves transparent %s pixels",
  async (format) => {
    const input = await sharp(Buffer.from([255, 0, 0, 0, 0, 0, 255, 128, 0, 255, 0, 255]), {
      raw: { width: 3, height: 1, channels: 4 },
    })
      .toFormat(format)
      .toBuffer();
    const decoded = await decodeThemeBitmap(input);
    const output = await sharp(decoded.png).raw().toBuffer({ resolveWithObject: true });
    expect(output.info.channels).toBe(4);
    expect([output.data[3], output.data[7], output.data[11]]).toEqual([0, 128, 255]);
  },
);

test("checks the composited contrast of header ink, including image alpha and placement opacity", async () => {
  const contrast = {
    opacity: 0.6,
    blend: "normal",
    paints: [{ background: "#101010", ink: "#e0e0e0" }],
  } as const;
  const png = (background: { r: number; g: number; b: number; alpha: number }) =>
    sharp({ create: { width: 16, height: 8, channels: 4, background } })
      .png()
      .toBuffer();
  const bright = await png({ r: 255, g: 255, b: 255, alpha: 1 });
  const transparent = await png({ r: 255, g: 255, b: 255, alpha: 0.3 });
  expect(readableArtwork((await decodeThemeBitmap(bright)).sample, contrast)).toBe(false);
  expect(readableArtwork((await decodeThemeBitmap(transparent)).sample, contrast)).toBe(true);
  expect(
    readableArtwork((await decodeThemeBitmap(bright)).sample, { ...contrast, opacity: 0.15 }),
  ).toBe(true);
});

test("screen blends sRGB channels before applying image alpha and placement opacity", () => {
  const paints = [{ background: "#696969", ink: "#ffffff" }];
  const opaque = Uint8Array.of(100, 100, 100, 255);
  const translucent = Uint8Array.of(100, 100, 100, 64);
  expect(readableArtwork(opaque, { opacity: 0.6, blend: "normal", paints })).toBe(true);
  expect(readableArtwork(opaque, { opacity: 0.6, blend: "screen", paints })).toBe(false);
  expect(readableArtwork(translucent, { opacity: 0.6, blend: "screen", paints })).toBe(true);
});
