import "dotenv/config";
import { Bot, InlineKeyboard, InputFile } from "grammy";
import { PLANS } from "./config/plans.js";
import { createInvoice, getInvoices } from "./payments/cryptopay.js";
import { grantSub, hasActiveSub } from "./db/supabase.js";
import { analyzeExif } from "./analyzers/exif.js";
import { analyzeDocMeta } from "./analyzers/docMeta.js";
import { analyzeQr } from "./analyzers/qr.js";
import { computeElaBuffer } from "./analyzers/ela.js";

const bot = new Bot(process.env.BOT_TOKEN);
const userMode = new Map();

bot.command("start", async (ctx) => {
  const kb = new InlineKeyboard()
    .text("EXIF", "mode:exif").text("ELA", "mode:ela").row()
    .text("QR", "mode:qr").text("Док-мета", "mode:doc").row()
    .text("Подписка", "sub:menu");
  await ctx.reply("Bakelite AntiScam готов. Выбери режим проверки:", { reply_markup: kb });
});

bot.callbackQuery(/^mode:(.+)$/, async (ctx) => {
  userMode.set(ctx.from.id, ctx.match[1]);
  await ctx.answerCallbackQuery();
  await ctx.reply(`Режим: ${ctx.match[1]}. Кидай файл.`);
});

bot.callbackQuery("sub:menu", async (ctx) => {
  const kb = new InlineKeyboard()
    .text("1м — 1.5 USDT", "buy:cp:1m").text("1м — 100 ⭐", "buy:stars:1m").row()
    .text("3м — 3.99 USDT", "buy:cp:3m").text("3м — 265 ⭐", "buy:stars:3m").row()
    .text("1г — 12.99 USDT", "buy:cp:1y").text("1г — 850 ⭐", "buy:stars:1y");
  await ctx.answerCallbackQuery();
  await ctx.reply("Тарифы:", { reply_markup: kb });
});

bot.callbackQuery(/^buy:stars:(1m|3m|1y)$/, async (ctx) => {
  const plan = PLANS[ctx.match[1]];
  await ctx.answerCallbackQuery();
  await ctx.replyWithInvoice(
    `Подписка ${plan.title}`,
    "Bakelite AntiScam",
    JSON.stringify({ uid: ctx.from.id, plan: plan.id }),
    "",
    "XTR",
    [{ label: plan.title, amount: plan.stars }]
  );
});

bot.on("pre_checkout_query", (ctx) => ctx.answerPreCheckoutQuery(true));
bot.on("message:successful_payment", async (ctx) => {
  const { plan } = JSON.parse(ctx.message.successful_payment.invoice_payload);
  await grantSub(ctx.from.id, PLANS[plan].days);
  await ctx.reply("Подписка активирована.");
});

bot.callbackQuery(/^buy:cp:(1m|3m|1y)$/, async (ctx) => {
  const plan = PLANS[ctx.match[1]];
  const payload = JSON.stringify({ uid: ctx.from.id, plan: plan.id });
  const inv = await createInvoice(plan.usdt, payload, `Bakelite ${plan.title}`);
  const kb = new InlineKeyboard()
    .url("Оплатить", inv.bot_invoice_url).row()
    .text("Проверить оплату", `checkcp:${inv.invoice_id}:${plan.id}`);
  await ctx.answerCallbackQuery();
  await ctx.reply(`Счёт на ${plan.usdt} USDT:`, { reply_markup: kb });
});

bot.callbackQuery(/^checkcp:(\d+):(1m|3m|1y)$/, async (ctx) => {
  const [, id, planId] = ctx.match;
  const [inv] = await getInvoices([id]);
  await ctx.answerCallbackQuery();
  if (inv?.status === "paid") {
    await grantSub(ctx.from.id, PLANS[planId].days);
    await ctx.reply("Оплата подтверждена, подписка выдана.");
  } else {
    await ctx.reply(`Статус: ${inv?.status || "unknown"}`);
  }
});

bot.on(["message:photo", "message:document"], async (ctx) => {
  if (!(await hasActiveSub(ctx.from.id))) {
    return ctx.reply("Нужна активная подписка — нажми /start -> Подписка.");
  }

  const mode = userMode.get(ctx.from.id) || "exif";
  const doc = ctx.message.document;
  const photo = ctx.message.photo?.at(-1);
  const fileId = doc?.file_id || photo?.file_id;
  if (!fileId) return;

  const file = await ctx.api.getFile(fileId);
  const url = `https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${file.file_path}`;
  const buffer = Buffer.from(await (await fetch(url)).arrayBuffer());
  const fileName = doc?.file_name || "image.jpg";

  if (mode === "doc") {
    const res = await analyzeDocMeta(buffer, fileName);
    return ctx.reply(`<pre>${JSON.stringify(res, null, 2).slice(0, 3800)}</pre>`, { parse_mode: "HTML" });
  }
  if (mode === "qr") {
    const res = await analyzeQr(buffer);
    return ctx.reply(res.found ? `QR: ${res.data}` : "QR не найден");
  }
  if (mode === "ela") {
    const { elaPng, stats } = await computeElaBuffer(buffer);
    return ctx.replyWithPhoto(new InputFile(elaPng, "ela.png"), {
      caption: `ELA: ${stats.width}x${stats.height}, mean=${stats.mean}, max=${stats.maxDiff}`,
    });
  }

  const res = await analyzeExif(buffer, fileName, doc?.mime_type || "image/jpeg");
  return ctx.reply(`<pre>${JSON.stringify(res, null, 2).slice(0, 3800)}</pre>`, { parse_mode: "HTML" });
});

bot.start();
