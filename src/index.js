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

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB — защита от OOM на Render Free
const FREE_LIMIT_PER_USER = 1;

const PLANS = {
  "7d": { label: "7 дней", days: 7, usdt: "1.5" },
  "30d": { label: "30 дней", days: 30, usdt: "3" },
  "90d": { label: "90 дней", days: 90, usdt: "7" },
};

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

// 2. Supabase & CryptoPay
const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)
    : null;

const cryptoPayUrl = (process.env.CRYPTOPAY_API_URL || "https://pay.crypt.bot/api").replace(/\/+$/, "");
const memoryFreeUsed = new Set();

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

async function getSubscription(telegramId) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("subscriptions")
    .select("expires_at")
    .eq("telegram_id", telegramId)
    .gt("expires_at", new Date().toISOString())
    .order("expires_at", { ascending: false })
    .limit(1);

  if (error) {
    console.error("[supabase] sub check:", error.message);
    return null;
  }
  return data?.[0] || null;
}

async function grantSubscription(telegramId, days) {
  if (!supabase) throw new Error("Supabase not configured");
  const current = await getSubscription(telegramId);
  const baseMs = current ? new Date(current.expires_at).getTime() : Date.now();
  const expiresAt = new Date(baseMs + days * 24 * 60 * 60 * 1000).toISOString();

  const { error } = await supabase
    .from("subscriptions")
    .insert({ telegram_id: telegramId, expires_at: expiresAt });
  if (error) throw error;
  return expiresAt;
}

async function getFreeUsedCount(telegramId) {
  if (memoryFreeUsed.has(telegramId)) return FREE_LIMIT_PER_USER;
  if (!supabase) return 0;

  const { data, error } = await supabase
    .from("free_usage")
    .select("used_count")
    .eq("telegram_id", telegramId)
    .maybeSingle();

  if (error) {
    // Если таблица free_usage ещё не создана, не ломаем бота
    return 0;
  }
  return Number(data?.used_count || 0);
}

async function consumeFreeQuota(telegramId) {
  memoryFreeUsed.add(telegramId);
  if (!supabase) return;

  const current = await getFreeUsedCount(telegramId);
  const nextCount = Math.max(current + 1, FREE_LIMIT_PER_USER);
  const { error } = await supabase
    .from("free_usage")
    .upsert(
      { telegram_id: telegramId, used_count: nextCount, updated_at: new Date().toISOString() },
      { onConflict: "telegram_id" }
    );
  if (error) {
    console.warn("[supabase] free_usage upsert skipped:", error.message);
  }
}

// 3. Forensics / Analysis modules
function esc(v) {
  return String(v)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function runExif(buf) {
  const meta = await exifr.parse(buf, {
    tiff: true,
    exif: true,
    gps: true,
    interop: true,
    ifd0: true,
  });

  if (!meta || Object.keys(meta).length === 0) {
    return (
      "🧬 <b>EXIF-отчёт</b>\n" +
      "━━━━━━━━━━━━━━━━━━\n" +
      "⚠️ Метаданные не найдены — файл мог быть пережат мессенджером или очищен."
    );
  }

  const interesting = [
    "Make",
    "Model",
    "Software",
    "DateTimeOriginal",
    "CreateDate",
    "ModifyDate",
    "LensModel",
    "latitude",
    "longitude",
    "ImageWidth",
    "ImageHeight",
  ];

  const rows = [];
  for (const key of interesting) {
    if (meta[key] !== undefined && meta[key] !== null) {
      rows.push(`• <b>${esc(key)}:</b> <code>${esc(String(meta[key]))}</code>`);
    }
  }

  const extra = Object.entries(meta)
    .filter(([k]) => !interesting.includes(k))
    .slice(0, 12)
    .map(([k, v]) => `• <b>${esc(k)}:</b> <code>${esc(typeof v === "object" ? JSON.stringify(v) : String(v))}</code>`);

  return (
    "🧬 <b>EXIF-отчёт</b>\n" +
    "━━━━━━━━━━━━━━━━━━\n" +
    [...rows, ...extra].join("\n").slice(0, 3600)
  );
}

async function runEla(buf) {
  const base = sharp(buf, { failOn: "none" });
  const meta = await base.metadata();

  const orig = await sharp(buf, { failOn: "none" }).jpeg({ quality: 92 }).toBuffer();
  const recompressed = await sharp(orig).jpeg({ quality: 75 }).toBuffer();

  const { data: d1, info } = await sharp(orig).raw().toBuffer({ resolveWithObject: true });
  const { data: d2 } = await sharp(recompressed).raw().toBuffer({ resolveWithObject: true });

  const diff = Buffer.alloc(d1.length);
  let sumDiff = 0;
  let maxDiff = 0;
  const pixels = info.width * info.height;

  for (let i = 0; i < d1.length; i += info.channels) {
    let pMax = 0;
    for (let c = 0; c < 3; c++) {
      const rawDelta = Math.abs(d1[i + c] - d2[i + c]);
      if (rawDelta > pMax) pMax = rawDelta;
      const amp = Math.min(255, rawDelta * 14);
      diff[i + c] = amp;
      if (amp > maxDiff) maxDiff = amp;
    }
    sumDiff += pMax;
    if (info.channels === 4) diff[i + 3] = 255;
  }

  const meanDelta = pixels ? (sumDiff / pixels).toFixed(2) : "0.00";
  const verdict =
    Number(meanDelta) > 8.5 || maxDiff > 230
      ? "Высокий контраст сжатия — возможен монтаж или локальная ретушь"
      : "Равномерный шум — явных следов склейки не выявлено";

  const outBuf = await sharp(diff, {
    raw: { width: info.width, height: info.height, channels: info.channels },
  })
    .resize({ width: Math.min(info.width, 1280), withoutEnlargement: true })
    .png()
    .toBuffer();

  const caption =
    "🔬 <b>ELA-анализ (Error Level Analysis)</b>\n" +
    "━━━━━━━━━━━━━━━━━━\n" +
    `• <b>Размер:</b> ${meta.width || info.width}×${meta.height || info.height}\n` +
    `• <b>Средний сдвиг:</b> <code>${meanDelta}</code>\n` +
    `• <b>Пик амплитуды:</b> <code>${maxDiff}/255</code>\n` +
    `• <b>Вердикт:</b> ${verdict}`;

  return { outBuf, caption };
}

async function runQr(buf) {
  const { data, info } = await sharp(buf, { failOn: "none" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const code = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  if (!code) {
    return (
      "🔳 <b>QR-сканер</b>\n" +
      "━━━━━━━━━━━━━━━━━━\n" +
      "Код не распознан. Попробуй отправить более чёткий кадр без сильных бликов."
    );
  }

  const isUrl = /^https?:\/\//i.test(code.data.trim());
  return (
    "🔳 <b>QR-сканер</b>\n" +
    "━━━━━━━━━━━━━━━━━━\n" +
    `• <b>Тип:</b> ${isUrl ? "Ссылка (проверь домен перед переходом)" : "Текст / данные"}\n` +
    `• <b>Содержимое:</b>\n<code>${esc(code.data.slice(0, 3200))}</code>`
  );
}

async function runDocMeta(buf, filename = "") {
  const lower = filename.toLowerCase();

  if (lower.endsWith(".pdf")) {
    const parsed = await pdfParse(buf);
    const info = parsed.info || {};
    const lines = Object.entries(info).map(([k, v]) => `• <b>${esc(k)}:</b> <code>${esc(String(v))}</code>`);
    return (
      "📄 <b>DocMeta — PDF</b>\n" +
      "━━━━━━━━━━━━━━━━━━\n" +
      `• <b>Страниц:</b> <code>${parsed.numpages || 0}</code>\n` +
      (lines.length ? lines.join("\n") : "• Метаданные Info пустые.")
    ).slice(0, 3800);
  }

  if (lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
    const zip = await JSZip.loadAsync(buf);
    const core = zip.file("docProps/core.xml");
    if (!core) {
      return "📄 <b>DocMeta</b>\n━━━━━━━━━━━━━━━━━━\nФайл <code>docProps/core.xml</code> отсутствует.";
    }
    const xml = await core.async("string");
    const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true });
    const parsed = parser.parse(xml);
    const props = parsed?.coreProperties || parsed || {};
    const rows = Object.entries(props)
      .slice(0, 20)
      .map(([k, v]) => `• <b>${esc(k)}:</b> <code>${esc(typeof v === "object" ? JSON.stringify(v) : String(v))}</code>`);

    return (
      `📄 <b>DocMeta — ${esc(lower.split(".").pop().toUpperCase())}</b>\n` +
      "━━━━━━━━━━━━━━━━━━\n" +
      (rows.length ? rows.join("\n") : "• Свойства пустые.")
    ).slice(0, 3800);
  }

  return (
    "📄 <b>DocMeta</b>\n" +
    "━━━━━━━━━━━━━━━━━━\n" +
    "Поддерживаются <b>PDF, DOCX, XLSX, PPTX</b>. Отправь файл как документ."
  );
}

// 4. Keyboards & UI
const userMode = new Map(); // telegramId -> 'exif' | 'ela' | 'qr' | 'docmeta'

function buildMainMenu() {
  return new InlineKeyboard()
    .text("🧬 EXIF", "mode:exif")
    .text("🔬 ELA", "mode:ela")
    .row()
    .text("🔳 QR", "mode:qr")
    .text("📄 Док-мета", "mode:docmeta")
    .row()
    .text("💎 Подписки и тарифы", "shop:menu");
}

function buildShopMenu() {
  return new InlineKeyboard()
    .text("7 дней — 1.5 USDT", "buy:7d")
    .row()
    .text("30 дней — 3 USDT", "buy:30d")
    .row()
    .text("90 дней — 7 USDT", "buy:90d")
    .row()
    .text("⬅️ Назад в меню", "nav:main");
}

async function renderStartMessage(ctx) {
  const userId = ctx.from.id;
  const sub = await getSubscription(userId);
  const freeUsed = await getFreeUsedCount(userId);
  const freeLeft = Math.max(0, FREE_LIMIT_PER_USER - freeUsed);

  const subLine = sub
    ? `💎 <b>Подписка:</b> активна до <code>${new Date(sub.expires_at).toLocaleString("ru-RU")}</code>`
    : `🆓 <b>Бесплатный тест:</b> осталось <code>${freeLeft}/${FREE_LIMIT_PER_USER}</code>`;

  return (
    "🛡️ <b>BAKELITE GUARD</b> — форензика и антискам\n" +
    "━━━━━━━━━━━━━━━━━━\n" +
    `${subLine}\n` +
    "• <b>EXIF</b> — камера, даты, GPS, софт\n" +
    "• <b>ELA</b> — карта сжатия и следы монтажа\n" +
    "• <b>QR</b> — декод ссылок и payloads\n" +
    "• <b>Док-мета</b> — авторы и свойства PDF/Office\n\n" +
    "Выбери режим или открой раздел подписок:"
  );
}

// 5. Bot setup
let bot = null;
if (process.env.BOT_TOKEN) {
  bot = new Bot(process.env.BOT_TOKEN);

  bot.command("start", async (ctx) => {
    await ctx.reply(await renderStartMessage(ctx), {
      parse_mode: "HTML",
      reply_markup: buildMainMenu(),
    });
  });

  bot.callbackQuery("nav:main", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(await renderStartMessage(ctx), {
      parse_mode: "HTML",
      reply_markup: buildMainMenu(),
    });
  });

  bot.callbackQuery("shop:menu", async (ctx) => {
    await ctx.answerCallbackQuery();
    const sub = await getSubscription(ctx.from.id);
    const statusText = sub
      ? `Активна до <code>${new Date(sub.expires_at).toLocaleString("ru-RU")}</code>`
      : "Не активна (доступен 1 бесплатный запрос при старте)";

    const text =
      "💎 <b>Магазин подписок BAKELITE GUARD</b>\n" +
      "━━━━━━━━━━━━━━━━━━\n" +
      `• <b>Текущий статус:</b> ${statusText}\n` +
      "• <b>Оплата:</b> CryptoBot (USDT)\n" +
      "• <b>Активация:</b> сразу после проверки счёта\n\n" +
      "Выбери тариф:";

    await ctx.editMessageText(text, {
      parse_mode: "HTML",
      reply_markup: buildShopMenu(),
    });
  });

  bot.callbackQuery(/^mode:(.+)$/, async (ctx) => {
    const mode = ctx.match[1];
    userMode.set(ctx.from.id, mode);
    await ctx.answerCallbackQuery({ text: `Режим: ${mode.toUpperCase()}` });

    const hints = {
      exif: "Отправь фото или оригинал файлом — достану EXIF и GPS.",
      ela: "Отправь JPG/PNG — построю карту сжатия ELA.",
      qr: "Отправь картинку с QR-кодом — проверю содержимое.",
      docmeta: "Отправь PDF, DOCX, XLSX или PPTX как документ.",
    };

    await ctx.reply(
      `🎯 <b>Режим ${esc(mode.toUpperCase())} активирован</b>\n${hints[mode] || ""}`,
      { parse_mode: "HTML", reply_markup: buildMainMenu() }
    );
  });

  bot.callbackQuery(/^buy:(7d|30d|90d)$/, async (ctx) => {
    const planKey = ctx.match[1];
    const plan = PLANS[planKey];
    await ctx.answerCallbackQuery();

    try {
      const invoice = await cryptoPayRequest("createInvoice", {
        asset: "USDT",
        amount: plan.usdt,
        description: `BAKELITE GUARD — ${plan.label}`,
        payload: `${ctx.from.id}:${planKey}`,
      });

      const kb = new InlineKeyboard()
        .url("💳 Оплатить в CryptoBot", invoice.bot_invoice_url)
        .row()
        .text("✅ Проверить оплату", `check:${invoice.invoice_id}:${planKey}`)
        .row()
        .text("⬅️ К тарифам", "shop:menu");

      await ctx.reply(
        "🧾 <b>Счёт сформирован</b>\n" +
          "━━━━━━━━━━━━━━━━━━\n" +
          `• <b>Тариф:</b> ${plan.label}\n` +
          `• <b>Сумма:</b> <code>${plan.usdt} USDT</code>\n` +
          `• <b>ID счёта:</b> <code>${invoice.invoice_id}</code>`,
        { parse_mode: "HTML", reply_markup: kb }
      );
    } catch (err) {
      console.error("[cryptopay:create]", err);
      await ctx.reply(
        "⚠️ Не удалось создать счёт в CryptoPay. Проверь <code>CRYPTOPAY_TOKEN</code>.",
        { parse_mode: "HTML", reply_markup: buildShopMenu() }
      );
    }
  });

  bot.callbackQuery(/^check:(\d+):(7d|30d|90d)$/, async (ctx) => {
    const invoiceId = Number(ctx.match[1]);
    const plan = PLANS[ctx.match[2]];
    await ctx.answerCallbackQuery();

    try {
      const res = await cryptoPayRequest("getInvoices", { invoice_ids: String(invoiceId) });
      const inv = res?.items?.[0];

      if (inv?.status === "paid") {
        const expiresAt = await grantSubscription(ctx.from.id, plan.days);
        await ctx.reply(
          "🎉 <b>Подписка активирована</b>\n" +
            `• <b>Тариф:</b> ${plan.label}\n` +
            `• <b>Действует до:</b> <code>${new Date(expiresAt).toLocaleString("ru-RU")}</code>`,
          { parse_mode: "HTML", reply_markup: buildMainMenu() }
        );
      } else {
        await ctx.reply(
          `⏳ Статус счёта <code>${invoiceId}</code>: <b>${esc(inv?.status || "pending")}</b>`,
          { parse_mode: "HTML" }
        );
      }
    } catch (err) {
      console.error("[cryptopay:check]", err);
      await ctx.reply("⚠️ Ошибка при проверке статуса счёта.", { parse_mode: "HTML" });
    }
  });

  async function downloadTelegramFile(ctx, fileId) {
    const file = await ctx.api.getFile(fileId);
    const url = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async function authorizeRequest(ctx) {
    const userId = ctx.from.id;
    const sub = await getSubscription(userId);
    if (sub) return { allowed: true, tier: "sub" };

    const freeUsed = await getFreeUsedCount(userId);
    if (freeUsed < FREE_LIMIT_PER_USER) {
      return { allowed: true, tier: "free" };
    }
    return { allowed: false, tier: "none" };
  }

  async function handleIncomingFile(ctx, fileId, filename = "", fileSize = 0) {
    if (fileSize && fileSize > MAX_FILE_BYTES) {
      await ctx.reply("⚠️ Файл слишком большой (лимит 10 МБ для бесплатного инстанса).");
      return;
    }

    const auth = await authorizeRequest(ctx);
    if (!auth.allowed) {
      await ctx.reply(
        "🔒 <b>Бесплатный запрос исчерпан</b>\n" +
          "Оформи подписку в разделе тарифов, чтобы продолжить проверки.",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("💎 Подписки и тарифы", "shop:menu"),
        }
      );
      return;
    }

    const mode = userMode.get(ctx.from.id) || "exif";
    const statusMsg = await ctx.reply(`⏳ Анализирую файл в режиме <b>${esc(mode.toUpperCase())}</b>...`, {
      parse_mode: "HTML",
    });

    try {
      const buf = await downloadTelegramFile(ctx, fileId);
      if (buf.length > MAX_FILE_BYTES) {
        await ctx.reply("⚠️ Файл превышает 10 МБ.");
        return;
      }

      if (mode === "exif") {
        await ctx.reply(await runExif(buf), { parse_mode: "HTML" });
      } else if (mode === "qr") {
        await ctx.reply(await runQr(buf), { parse_mode: "HTML" });
      } else if (mode === "ela") {
        const { outBuf, caption } = await runEla(buf);
        await ctx.replyWithPhoto(new InputFile(outBuf, "ela-map.png"), {
          caption,
          parse_mode: "HTML",
        });
      } else if (mode === "docmeta") {
        await ctx.reply(await runDocMeta(buf, filename), { parse_mode: "HTML" });
      }

      if (auth.tier === "free") {
        await consumeFreeQuota(ctx.from.id);
        await ctx.reply("ℹ️ Использован твой <b>1 бесплатный запрос</b>. Для безлимита открой тарифы.", {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("💎 Подписки и тарифы", "shop:menu"),
        });
      }
    } catch (err) {
      console.error("[analysis]", err);
      await ctx.reply(`⚠️ Ошибка анализа: <code>${esc(err.message || err)}</code>`, {
        parse_mode: "HTML",
      });
    } finally {
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    }
  }

  bot.on("message:photo", async (ctx) => {
    const photo = ctx.message.photo.at(-1);
    await handleIncomingFile(ctx, photo.file_id, "photo.jpg", photo.file_size || 0);
  });

  bot.on("message:document", async (ctx) => {
    const doc = ctx.message.document;
    await handleIncomingFile(ctx, doc.file_id, doc.file_name || "", doc.file_size || 0);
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
