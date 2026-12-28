import sharp from "sharp";

export async function computeElaBuffer(buffer, quality = 90, scale = 20) {
  const base = sharp(buffer).flatten({ background: "#ffffff" });
  const meta = await base.metadata();
  const origRaw = await base.removeAlpha().raw().toBuffer();

  const recompressed = await base.jpeg({ quality }).toBuffer();
  const reRaw = await sharp(recompressed).removeAlpha().raw().toBuffer();

  const out = Buffer.alloc(origRaw.length);
  let sum = 0;
  let maxDiff = 0;

  for (let i = 0; i < origRaw.length; i++) {
    const diff = Math.abs(origRaw[i] - reRaw[i]);
    if (diff > maxDiff) maxDiff = diff;
    sum += diff;
    out[i] = Math.min(255, diff * scale);
  }

  const mean = sum / origRaw.length;
  const elaPng = await sharp(out, {
    raw: { width: meta.width, height: meta.height, channels: 3 },
  })
    .png()
    .toBuffer();

  return {
    elaPng,
    stats: {
      width: meta.width,
      height: meta.height,
      mean: Number(mean.toFixed(2)),
      maxDiff,
    },
  };
}
