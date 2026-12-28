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

function cleanEnv(name, fallback = "") {
  return String(process.env[name] ?? fallback)
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/^Bearer\s+/i, "");
}

function normalizeCryptoPayUrl(rawUrl) {
  const cleaned = String(rawUrl || "")
    .trim()
    .replace(/^["'<(]+|["'>)\]]+$/g, "")
    .replace(/\/+$/, "");

  const fallback = "https://pay.crypt.bot/api";
  const candidate = cleaned || fallback;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid CRYPTOPAY_API_URL: "${cleaned}"`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported CRYPTOPAY_API_URL protocol: ${parsed.protocol}`);
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname || "/api"}`;
}

const ENV = {
  BOT_TOKEN: cleanEnv("BOT_TOKEN"),
  CRYPTOPAY_TOKEN: cleanEnv("CRYPTOPAY_TOKEN"),
  CRYPTOPAY_API_URL: (() => {
    try {
      return normalizeCryptoPayUrl(cleanEnv("CRYPTOPAY_API_URL", "https://pay.crypt.bot/api"));
    } catch (e) {
      console.error(`[env] ${e.message}`);
      return "https://pay.crypt.bot/api";
    }
  })(),
  SUPABASE_URL: cleanEnv("SUPABASE_URL"),
  SUPABASE_SERVICE_KEY: cleanEnv("SUPABASE_SERVICE_KEY"),
  ADMIN_IDS: cleanEnv("ADMIN_IDS")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0),
};

const missingEnv = REQUIRED_ENV.filter((k) => !ENV[k]);
if (missingEnv.length) {
  console.error(`[env] Missing: ${missingEnv.join(", ")}`);
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const FREE_LIMIT_PER_USER = 1;
const INVOICE_TTL_MS = 60 * 60 * 1000;
const startedAt = Date.now();

const PLANS = {
  "7d": { label: "7 дней", days: 7, usdt: "1.50" },
  "30d": { label: "30 дней", days: 30, usdt: "3.00" },
  "90d": { label: "90 дней", days: 90, usdt: "7.00" },
};

// Базовая защита от SQLi / некорректных параметров на границе входа
function assertPositiveIntId(value, fieldName = "id") {
  const num = typeof value === "number" ? value : Number(String(value ?? "").trim());
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid ${fieldName}`);
  }
  return num;
}

function assertValidPlanKey(planKey) {
  if (typeof planKey !== "string" || !Object.prototype.hasOwnProperty.call(PLANS, planKey)) {
    throw new Error("Invalid plan key");
  }
  return planKey;
}

function sanitizeIdentifier(value, maxLen = 64) {
  return String(value ?? "")
    .replace(/[\u0000-\u001F\u007F;'"\\`]/g, "")
    .trim()
    .slice(0, maxLen);
}

// Debug ring buffer (last 80 events, redacted)
const debugLogs = [];
let cryptoPayStatus = { ok: null, appId: null, name: null, lastError: null, checkedAt: null };
let lastBotError = null;

function pushDebug(scope, level, msg, meta = null) {
  const entry = {
    ts: new Date().toISOString(),
    scope,
    level,
    msg: String(msg).slice(0, 300),
    meta: meta ? JSON.stringify(meta).slice(0, 240) : null,
  };
  debugLogs.push(entry);
  if (debugLogs.length > 80) debugLogs.shift();

  const line = `[${scope}:${level}] ${entry.msg}${entry.meta ? ` ${entry.meta}` : ""}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

function isAdmin(userId) {
  const safeId = Number(userId);
  return Number.isSafeInteger(safeId) && ENV.ADMIN_IDS.includes(safeId);
}

// 1. Render Free Web Service HTTP server
const port = Number(process.env.PORT) || 3000;
const server = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/" || path === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "bakelite-guard",
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        missingEnv,
        cryptoPay: cryptoPayStatus,
        watchedInvoicesCount: watchedInvoices.size,
        activatedInvoicesCount: activatedInvoices.size,
        lastBotError,
      })
    );
    return;
  }
  if (path === "/debug") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        missingEnv,
        cryptoPay: cryptoPayStatus,
        watchedInvoices: Array.from(watchedInvoices.entries()).map(([id, m]) => ({
          id,
          userId: m.userId,
          planKey: m.planKey,
          ageSec: Math.floor((Date.now() - m.createdAt) / 1000),
        })),
        logs: debugLogs.slice(-40),
      })
    );
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

server.listen(port, "0.0.0.0", () => {
  pushDebug("http", "info", `Listening on 0.0.0.0:${port}`);
});

// 2. Supabase
const supabase =
  ENV.SUPABASE_URL && ENV.SUPABASE_SERVICE_KEY
    ? createClient(ENV.SUPABASE_URL, ENV.SUPABASE_SERVICE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

// In-memory state & idempotency guards
const memoryFreeUsed = new Set();
const activatedInvoices = new Set();
const watchedInvoices = new Map(); // invoiceId -> { userId, planKey, createdAt, chatId }
const userMode = new Map(); // telegramId -> 'exif' | 'ela' | 'qr' | 'docmeta'

// 3. CryptoPay client
async function cryptoPayRequest(method, params = {}) {
  if (!ENV.CRYPTOPAY_TOKEN) {
    throw new Error("CRYPTOPAY_TOKEN is empty");
  }

  const safeMethod = String(method || "").replace(/[^a-zA-Z]/g, "");
  if (!safeMethod) {
    throw new Error("Invalid CryptoPay method");
  }

  const baseUrl = normalizeCryptoPayUrl(ENV.CRYPTOPAY_API_URL);
  const endpoint = new URL(`${baseUrl}/${safeMethod}`).toString();

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Crypto-Pay-API-Token": ENV.CRYPTOPAY_TOKEN,
    },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(12_000),
  });

  const rawText = await res.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`CryptoPay ${safeMethod} non-JSON (${res.status}): ${rawText.slice(0, 180)}`);
  }

  if (!res.ok || !data?.ok) {
    const code = data?.error?.code || res.status;
    const name = data?.error?.name || "HTTP_ERROR";
    throw new Error(`CryptoPay ${safeMethod} [${code} ${name}]`);
  }

  return data.result;
}

async function verifyCryptoPayOnStartup() {
  if (!ENV.CRYPTOPAY_TOKEN) {
    cryptoPayStatus = {
      ok: false,
      appId: null,
      name: null,
      lastError: "CRYPTOPAY_TOKEN is empty",
      checkedAt: new Date().toISOString(),
    };
    return;
  }
  try {
    const me = await cryptoPayRequest("getMe");
    cryptoPayStatus = {
      ok: true,
      appId: me.app_id,
      name: me.name,
      lastError: null,
      checkedAt: new Date().toISOString(),
    };
    pushDebug("cryptopay", "info", `Connected app_id=${me.app_id} name="${me.name}"`);
  } catch (err) {
    cryptoPayStatus = {
      ok: false,
      appId: null,
      name: null,
      lastError: err.message,
      checkedAt: new Date().toISOString(),
    };
    pushDebug("cryptopay", "error", `Startup check failed: ${err.message}`);
  }
}

// 4. Subscriptions & idempotent activation
async function getSubscription(telegramId) {
  const safeUserId = assertPositiveIntId(telegramId, "telegram_id");
  if (!supabase) return null;

  const { data, error } = await supabase
    .from("subscriptions")
    .select("expires_at")
    .eq("telegram_id", safeUserId)
    .gt("expires_at", new Date().toISOString())
    .order("expires_at", { ascending: false })
    .limit(1);

  if (error) {
    pushDebug("supabase", "error", `sub check: ${error.message}`);
    return null;
  }
  return data?.[0] || null;
}

async function isInvoiceAlreadyActivated(invoiceId) {
  const safeId = assertPositiveIntId(invoiceId, "invoice_id");
  const key = String(safeId);
  if (activatedInvoices.has(key)) return true;
  if (!supabase) return false;

  const { data, error } = await supabase
    .from("payment_invoices")
    .select("invoice_id")
    .eq("invoice_id", safeId)
    .maybeSingle();

  if (error) return false;
  if (data) {
    activatedInvoices.add(key);
    return true;
  }
  return false;
}

async function markInvoiceActivated(invoiceId, telegramId, planKey, amountUsdt) {
  const safeId = assertPositiveIntId(invoiceId, "invoice_id");
  const safeUserId = assertPositiveIntId(telegramId, "telegram_id");
  const safePlan = assertValidPlanKey(planKey);
  const safeAmount = sanitizeIdentifier(amountUsdt, 16);

  activatedInvoices.add(String(safeId));
  if (!supabase) return;

  const { error } = await supabase.from("payment_invoices").upsert(
    {
      invoice_id: safeId,
      telegram_id: safeUserId,
      plan_key: safePlan,
      amount_usdt: safeAmount,
      status: "paid",
      paid_at: new Date().toISOString(),
    },
    { onConflict: "invoice_id" }
  );
  if (error && !error.message.includes("payment_invoices")) {
    pushDebug("supabase", "warn", `payment_invoices upsert: ${error.message}`);
  }
}

async function grantSubscriptionOnce(invoiceId, telegramId, planKey) {
  const safeId = assertPositiveIntId(invoiceId, "invoice_id");
  const safeUserId = assertPositiveIntId(telegramId, "telegram_id");
  const safePlan = assertValidPlanKey(planKey);
  const plan = PLANS[safePlan];

  const already = await isInvoiceAlreadyActivated(safeId);
  if (already) {
    const current = await getSubscription(safeUserId);
    return { already: true, expiresAt: current?.expires_at || null, plan };
  }

  if (!supabase) throw new Error("Supabase not configured");
  const current = await getSubscription(safeUserId);
  const baseMs = current ? new Date(current.expires_at).getTime() : Date.now();
  const expiresAt = new Date(baseMs + plan.days * 24 * 60 * 60 * 1000).toISOString();

  const { error } = await supabase
    .from("subscriptions")
    .insert({ telegram_id: safeUserId, expires_at: expiresAt });
  if (error) throw error;

  await markInvoiceActivated(safeId, safeUserId, safePlan, plan.usdt);
  watchedInvoices.delete(safeId);
  pushDebug("pay", "info", `Granted ${safePlan} to ${safeUserId} (inv=${safeId})`);
  return { already: false, expiresAt, plan };
}

async function getFreeUsedCount(telegramId) {
  const safeUserId = assertPositiveIntId(telegramId, "telegram_id");
  return memoryFreeUsed.has(safeUserId) ? FREE_LIMIT_PER_USER : 0;
}

async function consumeFreeQuota(telegramId) {
  const safeUserId = assertPositiveIntId(telegramId, "telegram_id");
  memoryFreeUsed.add(safeUserId);
}

// 5. Forensics / Analysis modules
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

  const priority = [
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
  for (const key of priority) {
    if (meta[key] !== undefined && meta[key] !== null) {
      rows.push(`• <b>${esc(key)}:</b> <code>${esc(String(meta[key]))}</code>`);
    }
  }

  const extra = Object.entries(meta)
    .filter(([k]) => !priority.includes(k))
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
  const lower = sanitizeIdentifier(filename, 120).toLowerCase();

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

// 6. Texts & Keyboards
const GUIDE_TEXT =
  "📖 <b>Гайд для новичков — BAKELITE GUARD</b>\n" +
  "━━━━━━━━━━━━━━━━━━\n" +
  "<b>1. Старт</b>\n" +
  "• У каждого аккаунта есть <b>1 бесплатный запрос</b> на тест.\n" +
  "• Выбери режим в меню и кинь фото или документ.\n\n" +
  "<b>2. Режимы</b>\n" +
  "• <b>🧬 EXIF</b> — камера, даты, GPS, софт.\n" +
  "• <b>🔬 ELA</b> — карта сжатия JPEG/PNG (поиск монтажа).\n" +
  "• <b>🔳 QR</b> — декод ссылок и текста без перехода вслепую.\n" +
  "• <b>📄 Док-мета</b> — авторы и свойства PDF / DOCX / XLSX / PPTX.\n\n" +
  "<b>3. Важно</b>\n" +
  "• Для оригинала EXIF и документов слать нужно <b>Файлом</b>, не «Фото».\n" +
  "• Лимит: <b>10 МБ</b> на файл.\n" +
  "• Скриншоты из мессенджеров почти всегда без EXIF.\n\n" +
  "<b>4. Оплата</b>\n" +
  "• В <b>💎 Подписки и тарифы</b> выбираешь срок → платишь в CryptoBot → активация авто или по кнопке.";

function buildMainMenu() {
  return new InlineKeyboard()
    .text("📖 Гайд для новичков", "nav:guide")
    .row()
    .text("🧬 EXIF", "mode:exif")
    .text("🔬 ELA", "mode:ela")
    .row()
    .text("🔳 QR", "mode:qr")
    .text("📄 Док-мета", "mode:docmeta")
    .row()
    .text("💎 Подписки и тарифы", "shop:menu");
}

function buildBackToMenuKeyboard() {
  return new InlineKeyboard().text("⬅️ В главное меню", "nav:main");
}

function buildShopMenu() {
  return new InlineKeyboard()
    .text("7 дней — 1.50 USDT", "buy:7d")
    .row()
    .text("30 дней — 3.00 USDT", "buy:30d")
    .row()
    .text("90 дней — 7.00 USDT", "buy:90d")
    .row()
    .text("⬅️ В главное меню", "nav:main");
}

function buildGuideKeyboard() {
  return new InlineKeyboard()
    .text("💎 Подписки и тарифы", "shop:menu")
    .row()
    .text("⬅️ В главное меню", "nav:main");
}

async function renderStartMessage(ctx) {
  const userId = assertPositiveIntId(ctx.from.id, "user_id");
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
    "Начни с гайда, выбери режим или открой тарифы:"
  );
}

async function safeEditOrReply(ctx, text, extra) {
  try {
    await ctx.editMessageText(text, extra);
  } catch {
    await ctx.reply(text, extra);
  }
}

// 7. Bot setup
let bot = null;
let invoiceWatcher = null;

if (ENV.BOT_TOKEN) {
  bot = new Bot(ENV.BOT_TOKEN);

  bot.command("start", async (ctx) => {
    await ctx.reply(await renderStartMessage(ctx), {
      parse_mode: "HTML",
      reply_markup: buildMainMenu(),
    });
  });

  bot.command("diag", async (ctx) => {
    if (ENV.ADMIN_IDS.length && !isAdmin(ctx.from.id)) {
      await ctx.reply("⛔ Нет доступа к диагностике.", { reply_markup: buildBackToMenuKeyboard() });
      return;
    }
    const uptime = Math.floor((Date.now() - startedAt) / 1000);
    const tail = debugLogs
      .slice(-8)
      .map((e) => `• [${e.scope}:${e.level}] ${esc(e.msg)}`)
      .join("\n");

    const text =
      "🛠️ <b>Диагностика BAKELITE GUARD</b>\n" +
      "━━━━━━━━━━━━━━━━━━\n" +
      `• <b>Uptime:</b> <code>${uptime}s</code>\n` +
      `• <b>Supabase:</b> <code>${supabase ? "ok" : "off"}</code>\n` +
      `• <b>CryptoPay:</b> <code>${cryptoPayStatus.ok === null ? "pending" : cryptoPayStatus.ok ? `ok (#${cryptoPayStatus.appId})` : `err: ${cryptoPayStatus.lastError}`}</code>\n` +
      `• <b>Missing ENV:</b> <code>${missingEnv.length ? missingEnv.join(",") : "none"}</code>\n` +
      `• <b>Watched invoices:</b> <code>${watchedInvoices.size}</code>\n` +
      (tail ? `\n<b>Последние логи:</b>\n${tail}` : "");

    await ctx.reply(text.slice(0, 3900), {
      parse_mode: "HTML",
      reply_markup: buildBackToMenuKeyboard(),
    });
  });

  bot.callbackQuery("nav:main", async (ctx) => {
    await ctx.answerCallbackQuery();
    await safeEditOrReply(ctx, await renderStartMessage(ctx), {
      parse_mode: "HTML",
      reply_markup: buildMainMenu(),
    });
  });

  bot.callbackQuery("nav:guide", async (ctx) => {
    await ctx.answerCallbackQuery();
    await safeEditOrReply(ctx, GUIDE_TEXT, {
      parse_mode: "HTML",
      reply_markup: buildGuideKeyboard(),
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
      "• <b>Активация:</b> авто + по кнопке проверки\n\n" +
      "Выбери тариф:";

    await safeEditOrReply(ctx, text, {
      parse_mode: "HTML",
      reply_markup: buildShopMenu(),
    });
  });

  bot.callbackQuery(/^mode:(.+)$/, async (ctx) => {
    const mode = ctx.match[1];
    if (!["exif", "ela", "qr", "docmeta"].includes(mode)) {
      await ctx.answerCallbackQuery({ text: "Неизвестный режим" });
      return;
    }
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
      { parse_mode: "HTML", reply_markup: buildBackToMenuKeyboard() }
    );
  });

  bot.callbackQuery(/^buy:(7d|30d|90d)$/, async (ctx) => {
    const planKey = assertValidPlanKey(ctx.match[1]);
    const plan = PLANS[planKey];
    const userId = assertPositiveIntId(ctx.from.id, "user_id");
    await ctx.answerCallbackQuery();

    try {
      const invoice = await cryptoPayRequest("createInvoice", {
        asset: "USDT",
        amount: plan.usdt,
        description: `BAKELITE GUARD — ${plan.label}`,
        payload: `${userId}:${planKey}:${Date.now()}`,
        expires_in: 3600,
      });

      const payUrl = invoice.bot_invoice_url || invoice.pay_url;
      if (!payUrl) throw new Error("CryptoPay returned no payment URL");

      const safeInvoiceId = assertPositiveIntId(invoice.invoice_id, "invoice_id");
      watchedInvoices.set(safeInvoiceId, {
        userId,
        planKey,
        createdAt: Date.now(),
        chatId: ctx.chat.id,
      });

      const kb = new InlineKeyboard()
        .url("💳 Оплатить в CryptoBot", payUrl)
        .row()
        .text("✅ Проверить оплату", `check:${safeInvoiceId}:${planKey}`)
        .row()
        .text("⬅️ К тарифам", "shop:menu")
        .text("🏠 В меню", "nav:main");

      await ctx.reply(
        "🧾 <b>Счёт сформирован</b>\n" +
          "━━━━━━━━━━━━━━━━━━\n" +
          `• <b>Тариф:</b> ${plan.label}\n` +
          `• <b>Сумма:</b> <code>${plan.usdt} USDT</code>\n` +
          `• <b>ID счёта:</b> <code>${safeInvoiceId}</code>`,
        { parse_mode: "HTML", reply_markup: kb }
      );
    } catch (err) {
      pushDebug("cryptopay", "error", `createInvoice failed: ${err.message}`);
      await ctx.reply(`⚠️ Ошибка создания счёта: <code>${esc(err.message)}</code>`, {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("⬅️ К тарифам", "shop:menu")
          .row()
          .text("🏠 В меню", "nav:main"),
      });
    }
  });

  bot.callbackQuery(/^check:(\d+):(7d|30d|90d)$/, async (ctx) => {
    const invoiceId = assertPositiveIntId(ctx.match[1], "invoice_id");
    const planKey = assertValidPlanKey(ctx.match[2]);
    const userId = assertPositiveIntId(ctx.from.id, "user_id");
    await ctx.answerCallbackQuery();

    try {
      if (await isInvoiceAlreadyActivated(invoiceId)) {
        const sub = await getSubscription(userId);
        await ctx.reply(
          "✅ Этот счёт уже был активирован ранее.\n" +
            (sub ? `Подписка активна до <code>${new Date(sub.expires_at).toLocaleString("ru-RU")}</code>` : ""),
          { parse_mode: "HTML", reply_markup: buildBackToMenuKeyboard() }
        );
        return;
      }

      const res = await cryptoPayRequest("getInvoices", { invoice_ids: String(invoiceId) });
      const inv = res?.items?.[0];

      if (inv?.status === "paid") {
        const { already, expiresAt, plan } = await grantSubscriptionOnce(invoiceId, userId, planKey);
        await ctx.reply(
          (already ? "✅ <b>Подписка уже учтена</b>\n" : "🎉 <b>Подписка активирована</b>\n") +
            `• <b>Тариф:</b> ${plan.label}\n` +
            (expiresAt ? `• <b>Действует до:</b> <code>${new Date(expiresAt).toLocaleString("ru-RU")}</code>` : ""),
          { parse_mode: "HTML", reply_markup: buildBackToMenuKeyboard() }
        );
      } else {
        await ctx.reply(
          `⏳ Статус счёта <code>${invoiceId}</code>: <b>${esc(inv?.status || "active")}</b>`,
          { parse_mode: "HTML", reply_markup: buildBackToMenuKeyboard() }
        );
      }
    } catch (err) {
      pushDebug("cryptopay", "error", `check failed: ${err.message}`);
      await ctx.reply(`⚠️ Ошибка проверки счёта: <code>${esc(err.message)}</code>`, {
        parse_mode: "HTML",
        reply_markup: buildBackToMenuKeyboard(),
      });
    }
  });

  // Background watcher for active invoices (every 20s)
  invoiceWatcher = setInterval(async () => {
    if (!watchedInvoices.size || !ENV.CRYPTOPAY_TOKEN) return;

    const now = Date.now();
    const activeIds = [];
    for (const [id, meta] of watchedInvoices.entries()) {
      if (now - meta.createdAt > INVOICE_TTL_MS) {
        watchedInvoices.delete(id);
      } else {
        activeIds.push(assertPositiveIntId(id, "invoice_id"));
      }
    }
    if (!activeIds.length) return;

    try {
      const res = await cryptoPayRequest("getInvoices", { invoice_ids: activeIds.join(",") });
      for (const inv of res?.items || []) {
        const id = assertPositiveIntId(inv.invoice_id, "invoice_id");
        const meta = watchedInvoices.get(id);
        if (!meta) continue;

        if (inv.status === "paid") {
          const { already, expiresAt, plan } = await grantSubscriptionOnce(id, meta.userId, meta.planKey);
          if (!already) {
            await bot.api
              .sendMessage(
                meta.chatId,
                "🎉 <b>Оплата подтверждена автоматически</b>\n" +
                  `• <b>Тариф:</b> ${plan.label}\n` +
                  (expiresAt ? `• <b>Действует до:</b> <code>${new Date(expiresAt).toLocaleString("ru-RU")}</code>` : ""),
                { parse_mode: "HTML", reply_markup: buildBackToMenuKeyboard() }
              )
              .catch(() => {});
          }
        } else if (inv.status === "expired") {
          watchedInvoices.delete(id);
        }
      }
    } catch (err) {
      pushDebug("cryptopay", "warn", `watcher: ${err.message}`);
    }
  }, 20_000);
  invoiceWatcher.unref();

  async function downloadTelegramFile(ctx, fileId) {
    const file = await ctx.api.getFile(fileId);
    const url = `https://api.telegram.org/file/bot${ENV.BOT_TOKEN}/${file.file_path}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Download failed: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async function authorizeRequest(ctx) {
    const userId = assertPositiveIntId(ctx.from.id, "user_id");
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
      await ctx.reply("⚠️ Файл слишком большой (лимит 10 МБ для бесплатного инстанса).", {
        reply_markup: buildBackToMenuKeyboard(),
      });
      return;
    }

    const auth = await authorizeRequest(ctx);
    if (!auth.allowed) {
      await ctx.reply(
        "🔒 <b>Бесплатный запрос исчерпан</b>\n" +
          "Оформи подписку в разделе тарифов, чтобы продолжить проверки.",
        {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard()
            .text("💎 Подписки и тарифы", "shop:menu")
            .row()
            .text("🏠 В меню", "nav:main"),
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
        await ctx.reply("⚠️ Файл превышает 10 МБ.", { reply_markup: buildBackToMenuKeyboard() });
        return;
      }

      if (mode === "exif") {
        await ctx.reply(await runExif(buf), { parse_mode: "HTML", reply_markup: buildBackToMenuKeyboard() });
      } else if (mode === "qr") {
        await ctx.reply(await runQr(buf), { parse_mode: "HTML", reply_markup: buildBackToMenuKeyboard() });
      } else if (mode === "ela") {
        const { outBuf, caption } = await runEla(buf);
        await ctx.replyWithPhoto(new InputFile(outBuf, "ela-map.png"), {
          caption,
          parse_mode: "HTML",
          reply_markup: buildBackToMenuKeyboard(),
        });
      } else if (mode === "docmeta") {
        await ctx.reply(await runDocMeta(buf, filename), {
          parse_mode: "HTML",
          reply_markup: buildBackToMenuKeyboard(),
        });
      }

      if (auth.tier === "free") {
        await consumeFreeQuota(ctx.from.id);
        await ctx.reply("ℹ️ Использован твой <b>1 бесплатный запрос</b>. Для безлимита открой тарифы.", {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard()
            .text("💎 Подписки и тарифы", "shop:menu")
            .row()
            .text("🏠 В меню", "nav:main"),
        });
      }
    } catch (err) {
      pushDebug("analysis", "error", `${mode}: ${err.message}`);
      await ctx.reply(`⚠️ Ошибка анализа: <code>${esc(err.message || err)}</code>`, {
        parse_mode: "HTML",
        reply_markup: buildBackToMenuKeyboard(),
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
    lastBotError = err.error?.message || String(err.error || err);
    pushDebug("bot", "error", lastBotError);
  });

  verifyCryptoPayOnStartup();

  bot
    .start({
      dropPendingUpdates: false,
      onStart: (info) => pushDebug("bot", "info", `Started as @${info.username}`),
    })
    .catch((err) => {
      lastBotError = err.message || String(err);
      pushDebug("bot", "error", `Polling error: ${lastBotError}`);
    });
}

async function shutdown(signal) {
  pushDebug("app", "info", `${signal} received`);
  if (invoiceWatcher) clearInterval(invoiceWatcher);
  try {
    if (bot) await bot.stop();
  } catch (e) {
    pushDebug("app", "error", `bot.stop error: ${e.message}`);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
