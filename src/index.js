import http from "node:http";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import { createClient } from "@supabase/supabase-js";
import exifr from "exifr";
import sharp from "sharp";
import jsQR from "jsqr";
import JSZip from "jszip";
import pdfParse from "pdf-parse";
import { XMLParser } from "fast-xml-parser";
import "dotenv/config";

const REQUIRED_ENV = [
  "BOT_TOKEN",
  "CRYPTOPAY_TOKEN",
  "CRYPTOPAY_API_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_KEY",
];

const missingEnv = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missingEnv.length) {
  console.error(`[env] Missing: ${missingEnv.join(", ")}`);
}

// 1. Render Free Web Service HTTP server
const port = Number(process.env.PORT) || 3000;
const server = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/" || path === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, service: "bakelite-guard", missingEnv }));
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

server.listen(port, "0.0.0.0", () => {
  console.log(`[http] Listening on 0.0.0.0:${port}`);
});

// 2. Supabase & CryptoPay clients
const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)
    : null;

const cryptoPayUrl = (process.env.CRYPTOPAY_API_URL || "https://pay.crypt.bot/api").replace(/\/+$/, "");

async function cryptoPayRequest(method, params = {}) {
  const res = await fetch(`${cryptoPayUrl}/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Crypto-Pay-API-Token": process.env.CRYPTOPAY_TOKEN || "",
    },
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`CryptoPay ${method} failed: ${JSON.stringify(data)}`);
  }
  return data.result;
}

async function hasActiveSubscription(telegramId) {
  if (!supabase) return false;
  const { data, error } = await supabase
    .from("subscriptions")
    .select("expires_at")
    .eq("telegram_id", telegramId)
    .gt("expires_at", new Date().toISOString())
    .order("expires_at", { ascending: false })
    .limit(1);

  if (error) {
    console.error("[supabase] check error:", error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

async function grantSubscription(telegramId, days = 30) {
  if (!supabase) throw new Error("Supabase not configured");
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  const { error } = await supabase
    .from("subscriptions")
    .insert({ telegram_id: telegramId, expires_at: expiresAt });
  if (error) throw error;
  return expiresAt;
}

// 3. Analysis modules
async function runExif(buf) {
  const meta = await exifr.parse(buf, true);
  if (!meta) return "EXIF-метаданные не найдены.";
  const entries = Object.entries(meta).slice(0, 25);
  return entries.map(([k, v]) => `• ${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join("\n");
}

async function runEla(buf) {
  const orig = await sharp(buf).jpeg({ quality: 90 }).toBuffer();
  const recompressed = await sharp(orig).jpeg({ quality: 75 }).toBuffer();

  const { data: d1, info } = await sharp(orig).raw().toBuffer({ resolveWithObject: true });
  const { data: d2 } = await sharp(recompressed).raw().toBuffer({ resolveWithObject: true });

  const diff = Buffer.alloc(d1.length);
  let maxDiff = 0;
  for (let i = 0; i < d1.length; i += info.channels) {
    for (let c = 0; c < 3; c++) {
      const delta = Math.min(255, Math.abs(d1[i + c] - d2[i + c]) * 12);
      diff[i + c] = delta;
      if (delta > maxDiff) maxDiff = delta;
    }
    if (info.channels === 4) diff[i + 3] = 255;
  }

  const outBuf = await sharp(diff, {
    raw: { width: info.width, height: info.height, channels: info.channels },
  })
    .resize({ width: Math.min(info.width, 1280), withoutEnlargement: true })
    .png()
    .toBuffer();

  return { outBuf, maxDiff };
}

async function runQr(buf) {
  const { data, info } = await sharp(buf)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const code = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  return code ? `QR найден:\n${code.data}` : "QR-код на изображении не распознан.";
}

async function runDocMeta(buf, filename = "") {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) {
    const parsed = await pdfParse(buf);
    return JSON.stringify(parsed.info || {}, null, 2).slice(0, 3500) || "PDF-метаданные пустые.";
  }
  if (lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
    const zip = await JSZip.loadAsync(buf);
    const propsFile = zip.file("docProps/core.xml");
    if (!propsFile) return "core.xml не найден в архиве документа.";
    const xml = await propsFile.async("string");
    const parser = new XMLParser({ ignoreAttributes: false });
    return JSON.stringify(parser.parse(xml), null, 2).slice(0, 3500);
  }
  return "Поддерживаются PDF, DOCX, XLSX, PPTX (отправляй как документ).";
}

// 4. Bot & session state
const userMode = new Map(); // telegramId -> 'exif' | 'ela' | 'qr' | 'docmeta'
const pendingInvoices = new Map(); // telegramId -> invoiceId

const mainMenu = new InlineKeyboard()
  .text("EXIF", "mode:exif")
  .text("ELA", "mode:ela")
  .row()
  .text("QR", "mode:qr")
  .text("Док-мета", "mode:docmeta")
  .row()
  .text("Подписка (3 USDT)", "pay:sub");

let bot = null;
if (process.env.BOT_TOKEN) {
  bot = new Bot(process.env.BOT_TOKEN);

  bot.command("start", async (ctx) => {
    const active = await hasActiveSubscription(ctx.from.id);
    await ctx.reply(
      `bakelite-guard онлайн.\nСтатус подписки: ${active ? "активна" : "нет"}.\nВыбери режим проверки:`,
      { reply_markup: mainMenu }
    );
  });

  bot.callbackQuery(/^mode:(.+)$/, async (ctx) => {
    const mode = ctx.match[1];
    userMode.set(ctx.from.id, mode);
    await ctx.answerCallbackQuery();
    await ctx.reply(`Режим: ${mode.toUpperCase()}. Отправь фото или файл (как документ для оригинала).`);
  });

  bot.callbackQuery("pay:sub", async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const invoice = await cryptoPayRequest("createInvoice", {
        asset: "USDT",
        amount: "3",
        description: "bakelite-guard subscription (30 days)",
        payload: String(ctx.from.id),
      });
      pendingInvoices.set(ctx.from.id, invoice.invoice_id);
      const kb = new InlineKeyboard()
        .url("Оплатить в CryptoBot", invoice.bot_invoice_url)
        .row()
        .text("Проверить оплату", `check:${invoice.invoice_id}`);
      await ctx.reply("Счёт на 3 USDT создан:", { reply_markup: kb });
    } catch (err) {
      console.error("[cryptopay]", err);
      await ctx.reply("Не удалось создать счёт CryptoPay. Проверь CRYPTOPAY_TOKEN.");
    }
  });

  bot.callbackQuery(/^check:(\d+)$/, async (ctx) => {
    const invoiceId = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    try {
      const res = await cryptoPayRequest("getInvoices", { invoice_ids: String(invoiceId) });
      const inv = res?.items?.[0];
      if (inv?.status === "paid") {
        const exp = await grantSubscription(ctx.from.id, 30);
        pendingInvoices.delete(ctx.from.id);
        await ctx.reply(`Подписка активирована до ${exp}.`);
      } else {
        await ctx.reply(`Статус счёта: ${inv?.status || "unknown"}.`);
      }
    } catch (err) {
      console.error("[cryptopay:check]", err);
      await ctx.reply("Ошибка проверки счёта.");
    }
  });

  async function downloadTelegramFile(ctx, fileId) {
    const file = await ctx.api.getFile(fileId);
    const url = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async function handleIncomingFile(ctx, fileId, filename = "") {
    const active = await hasActiveSubscription(ctx.from.id);
    if (!active) {
      await ctx.reply("Нужна активная подписка.", { reply_markup: mainMenu });
      return;
    }

    const mode = userMode.get(ctx.from.id) || "exif";
    const buf = await downloadTelegramFile(ctx, fileId);

    if (mode === "exif") {
      const text = await runExif(buf);
      await ctx.reply(text.slice(0, 4000));
    } else if (mode === "qr") {
      const text = await runQr(buf);
      await ctx.reply(text.slice(0, 4000));
    } else if (mode === "ela") {
      const { outBuf, maxDiff } = await runEla(buf);
      await ctx.replyWithPhoto(new InputFile(outBuf, "ela.png"), {
        caption: `ELA готово. Max delta: ${maxDiff}`,
      });
    } else if (mode === "docmeta") {
      const text = await runDocMeta(buf, filename);
      await ctx.reply(text.slice(0, 4000));
    }
  }

  bot.on("message:photo", async (ctx) => {
    const photo = ctx.message.photo.at(-1);
    await handleIncomingFile(ctx, photo.file_id, "photo.jpg");
  });

  bot.on("message:document", async (ctx) => {
    const doc = ctx.message.document;
    await handleIncomingFile(ctx, doc.file_id, doc.file_name || "");
  });

  bot.catch((err) => {
    console.error("[bot] Error:", err.error || err);
  });

  bot
    .start({
      dropPendingUpdates: false,
      onStart: (info) => console.log(`[bot] Started as @${info.username}`),
    })
    .catch((err) => console.error("[bot] Polling error:", err));
}

async function shutdown(signal) {
  console.log(`[app] ${signal} received`);
  try {
    if (bot) await bot.stop();
  } catch (e) {
    console.error("[app] bot.stop error:", e);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
