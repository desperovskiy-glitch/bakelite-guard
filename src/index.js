import http from "node:http";
import { Bot } from "grammy";
import "dotenv/config";

// 1. Базовая проверка обязательных env (без падения HTTP-сервера при старте)
const requiredEnv = [
  "BOT_TOKEN",
  "CRYPTOPAY_TOKEN",
  "CRYPTOPAY_API_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_KEY",
];

const missingEnv = requiredEnv.filter((key) => !process.env[key]);
if (missingEnv.length > 0) {
  console.error(`[env] Missing required variables: ${missingEnv.join(", ")}`);
}

// 2. Минимальный HTTP-сервер для Render Web Service (free-tier port binding + healthcheck)
const port = Number(process.env.PORT) || 3000;

const server = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];

  if (path === "/health" || path === "/") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "bakelite-antiscam",
        missingEnv,
      })
    );
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

server.listen(port, "0.0.0.0", () => {
  console.log(`[http] Listening on 0.0.0.0:${port}`);
});

// 3. Запуск grammY бота (long polling)
const botToken = process.env.BOT_TOKEN;
let bot = null;

if (botToken) {
  bot = new Bot(botToken);

  // Сюда подключай свои модули/хендлеры (EXIF, ELA, QR, DocMeta, CryptoPay, Supabase):
  // await registerHandlers(bot);

  bot.command("start", async (ctx) => {
    await ctx.reply("bakelite-guard онлайн. Выбери режим проверки в меню.");
  });

  bot.catch((err) => {
    console.error("[bot] Error:", err.error || err);
  });

  // Не даём упасть HTTP-серверу, если polling временно не стартовал (например, 409 при пересменке инстансов)
  bot
    .start({
      dropPendingUpdates: false,
      onStart: (botInfo) => {
        console.log(`[bot] Started as @${botInfo.username}`);
      },
    })
    .catch((err) => {
      console.error("[bot] Failed to start polling:", err);
    });
} else {
  console.error("[bot] BOT_TOKEN is not set; polling skipped");
}

// 4. Корректное завершение по SIGTERM / SIGINT
async function shutdown(signal) {
  console.log(`[app] Received ${signal}, shutting down...`);
  try {
    if (bot) {
      await bot.stop();
    }
  } catch (err) {
    console.error("[app] Error stopping bot:", err);
  }

  server.close(() => {
    console.log("[http] Server closed");
    process.exit(0);
  });

  setTimeout(() => process.exit(1), 5000).unref();
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
