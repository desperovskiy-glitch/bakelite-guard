import sharp from "sharp";
import jsQR from "jsqr";

export async function analyzeQr(buffer) {
  const { data, info } = await sharp(buffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const code = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  return code ? { found: true, data: code.data } : { found: false, data: null };
}
