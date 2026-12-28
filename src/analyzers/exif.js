import exifr from "exifr";

function pick(obj, keys) {
  if (!obj) return {};
  return Object.fromEntries(
    keys.filter((k) => obj[k] !== undefined && obj[k] !== null).map((k) => [k, obj[k]])
  );
}

export async function analyzeExif(buffer, fileName = "image", mimeType = "") {
  const full =
    (await exifr
      .parse(buffer, {
        tiff: true,
        exif: true,
        gps: true,
        iptc: true,
        xmp: true,
        icc: true,
        interop: true,
        ifd1: true,
        translateKeys: true,
        translateValues: true,
        reviveValues: true,
        sanitize: true,
        mergeOutput: true,
      })
      .catch(() => ({}))) ?? {};

  const gpsData = await exifr.gps(buffer).catch(() => null);

  return {
    fileInfo: {
      name: fileName,
      sizeBytes: buffer.length,
      type: mimeType,
      width: full.ExifImageWidth ?? full.ImageWidth ?? null,
      height: full.ExifImageHeight ?? full.ImageHeight ?? null,
    },
    camera: pick(full, ["Make", "Model", "LensModel", "FNumber", "ExposureTime", "ISO", "FocalLength", "Software"]),
    dates: pick(full, ["DateTimeOriginal", "CreateDate", "ModifyDate", "DateTimeDigitized"]),
    gps: gpsData ? { lat: gpsData.latitude, lon: gpsData.longitude } : null,
    software: pick(full, ["Software", "ProcessingSoftware", "HostComputer"]),
    xmp: pick(full, ["CreatorTool", "DocumentID", "HistorySoftwareAgent"]),
  };
}
