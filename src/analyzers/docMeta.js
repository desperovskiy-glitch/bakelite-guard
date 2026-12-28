import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";
import pdfParse from "pdf-parse";

export async function analyzeDocMeta(buffer, fileName) {
  const lower = fileName.toLowerCase();

  if (lower.endsWith(".pdf")) {
    const parsed = await pdfParse(buffer);
    return {
      type: "PDF",
      core: {
        ...(parsed.info || {}),
        PageCount: parsed.numpages,
      },
      app: {},
    };
  }

  const zip = await JSZip.loadAsync(buffer);
  const parser = new XMLParser({ ignoreAttributes: false });
  const core = {};
  const app = {};

  const coreXml = await zip.file("docProps/core.xml")?.async("text");
  if (coreXml) {
    const props = parser.parse(coreXml)["cp:coreProperties"] ?? {};
    for (const [k, v] of Object.entries(props)) {
      core[k.replace(/^.*:/, "")] = typeof v === "object" && v && "#text" in v ? v["#text"] : v;
    }
  }

  const appXml = await zip.file("docProps/app.xml")?.async("text");
  if (appXml) {
    const props = parser.parse(appXml).Properties ?? {};
    for (const [k, v] of Object.entries(props)) {
      if (typeof v !== "object") app[k] = v;
    }
  }

  return { type: "Office", core, app };
}
