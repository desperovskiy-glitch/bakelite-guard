import http from 'node:http';
import { Bot, InlineKeyboard } from 'grammy';
import { createClient } from '@supabase/supabase-js';
import { createInvoice as createCryptoInvoice, getInvoices as getCryptoInvoices } from './payments/cryptopay.js';
import 'dotenv/config';

const env = (key, fallback = '') => String(process.env[key] ?? fallback).trim().replace(/^['"]|['"]$/g, '');
const ENV = {
  BOT_TOKEN: env('BOT_TOKEN'),
  SUPABASE_URL: env('SUPABASE_URL'),
  SUPABASE_SERVICE_KEY: env('SUPABASE_SERVICE_KEY'),
  ADMIN_IDS: env('ADMIN_IDS').split(',').map(x => Number(x.trim())).filter(x => Number.isSafeInteger(x) && x > 0),
  STORAGE_BUCKET: env('STORAGE_BUCKET', 'app-releases'),
  APP_PRICE_STARS: Number(env('APP_PRICE_STARS', '0')),
  APP_PRICE_USDT: env('APP_PRICE_USDT', '0'),
  CRYPTOPAY_TOKEN: env('CRYPTOPAY_TOKEN'),
};
const missing = ['BOT_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY'].filter(k => !ENV[k]);
const supabase = ENV.SUPABASE_URL && ENV.SUPABASE_SERVICE_KEY
  ? createClient(ENV.SUPABASE_URL, ENV.SUPABASE_SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }) : null;
const startedAt = Date.now();
const logs = [];
let bot;
const log = (level, message) => {
  const line = `[${new Date().toISOString()}] [${level}] ${String(message).slice(0, 400)}`;
  logs.push(line); if (logs.length > 50) logs.shift();
  (level === 'error' ? console.error : console.log)(line);
};
const isAdmin = id => ENV.ADMIN_IDS.includes(Number(id));
const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const back = () => new InlineKeyboard().text('🏠 В магазин', 'nav:home');

async function getSetting(key, fallback = '') {
  const { data, error } = await supabase.from('store_settings').select('value').eq('key', key).maybeSingle();
  if (error) throw error;
  return data?.value ?? fallback;
}
async function setSetting(key, value) {
  const { error } = await supabase.from('store_settings').upsert({ key, value: String(value), updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
}
async function getCurrentVersion() {
  const { data, error } = await supabase.from('app_versions').select('*').eq('is_current', true).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}
async function hasPurchase(userId) {
  const { data, error } = await supabase.from('purchases').select('id').eq('telegram_id', Number(userId)).eq('status', 'paid').limit(1);
  if (error) throw error;
  return Boolean(data?.length);
}
async function downloadLink(version) {
  const raw = String(version?.storage_path || '').trim();
  if (!raw) return null;
  let parsed;
  try { parsed = new URL(raw); } catch { return null; }
  // Public GitHub Release asset URL. The bot gates delivery, but the URL itself can be forwarded.
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || !/^\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/.+/.test(parsed.pathname)) return null;
  return parsed.toString();
}
async function sendOwnedDownload(ctx, heading = '📦 FLIPPER ORANGE') {
  if (!await hasPurchase(ctx.from.id)) {
    await ctx.reply('Покупка для этого Telegram-аккаунта не найдена.', { reply_markup: back() }); return;
  }
  const version = await getCurrentVersion();
  if (!version) { await ctx.reply('APK пока не загружен. Попробуй позже.', { reply_markup: back() }); return; }
  const url = await downloadLink(version);
  if (!url) { await ctx.reply('Не удалось сформировать ссылку на APK. Напиши в поддержку.', { reply_markup: back() }); return; }
  await ctx.reply(`${heading}\nВерсия: <b>${esc(version.version_name)}</b>\nСсылка на текущий релиз:`, {
    parse_mode: 'HTML', reply_markup: new InlineKeyboard().url('⬇️ Скачать APK', url).row().text('🏠 В магазин', 'nav:home')
  });
  await supabase.from('download_logs').insert({ telegram_id: Number(ctx.from.id), version_id: version.id }).then(({ error }) => { if (error) log('warn', `download log: ${error.message}`); });
}
async function homeText() {
  const version = await getCurrentVersion();
  const price = Number(await getSetting('price_stars', ENV.APP_PRICE_STARS || 0));
  const usdt = await getSetting('price_usdt', ENV.APP_PRICE_USDT || '0');
  return '🟠 <b>FLIPPER ORANGE</b>\n━━━━━━━━━━━━━━━━━━\nНезависимое Android-приложение с инструментами для работы с NFC, BLE, Wi-Fi, ИК-сигналами, протоколами и совместимым внешним оборудованием.\n\n• Часть функций работает непосредственно на Android.\n• Для отдельных радиочастотных и аппаратных функций нужны совместимые внешние устройства.\n• Инструкция и FAQ находятся внутри приложения.\n\n' + `Текущая версия: <b>${esc(version?.version_name || 'пока не загружена')}</b>\n` + `Стоимость: <b>${price > 0 ? `${price} ⭐` : '—'} / ${esc(usdt)} USDT</b>\n\nВыбери действие:`;
}
function homeKeyboard() {
  return new InlineKeyboard().text('⭐ Купить за Stars', 'store:buy:stars').row()
    .text('💎 Купить через CryptoBot', 'store:buy:crypto').row()
    .text('📦 Моя покупка / Скачать', 'store:download').row()
    .text('🔄 Проверить обновления', 'store:update').row()
    .text('ℹ️ О приложении', 'store:about');
}
async function sendStarsInvoice(ctx) {
  const price = Number(await getSetting('price_stars', ENV.APP_PRICE_STARS || 0));
  if (!Number.isSafeInteger(price) || price <= 0) {
    await ctx.reply('Продажа ещё не настроена: администратор должен установить цену в Stars.', { reply_markup: back() }); return;
  }
  if (await hasPurchase(ctx.from.id)) {
    await ctx.reply('Эта покупка уже привязана к твоему Telegram-аккаунту.', { reply_markup: new InlineKeyboard().text('📦 Получить APK', 'store:download') }); return;
  }
  const payload = `flipperorange:${ctx.from.id}:${Date.now()}:${price}`;
  await ctx.api.sendInvoice(ctx.chat.id, 'FLIPPER ORANGE', 'Разовая покупка приложения FLIPPER ORANGE. После подтверждения оплаты появится ссылка на APK.', payload, '', 'XTR', [{ label: 'FLIPPER ORANGE — бессрочная лицензия на получение релизов', amount: price }]);
}
async function sendCryptoInvoice(ctx) {
  if (!ENV.CRYPTOPAY_TOKEN) throw new Error('CRYPTOPAY_TOKEN is not configured');
  const amount = String(await getSetting('price_usdt', ENV.APP_PRICE_USDT || '0')).trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(amount) || Number(amount) <= 0) {
    await ctx.reply('Оплата CryptoBot пока не настроена: администратор должен установить цену в USDT.', { reply_markup: back() }); return;
  }
  if (await hasPurchase(ctx.from.id)) {
    await ctx.reply('Эта покупка уже привязана к твоему Telegram-аккаунту.', { reply_markup: new InlineKeyboard().text('📦 Получить APK', 'store:download') }); return;
  }
  const payload = `flipperorange:${ctx.from.id}:${Date.now()}`;
  const invoice = await createCryptoInvoice(amount, payload, 'FLIPPER ORANGE — разовая покупка');
  const invoiceId = String(invoice.invoice_id || '');
  const payUrl = invoice.bot_invoice_url || invoice.pay_url;
  if (!/^\d+$/.test(invoiceId) || !payUrl) throw new Error('CryptoBot returned an invalid invoice');
  await ctx.reply(`💎 <b>Счёт CryptoBot создан</b>\nСумма: <b>${esc(amount)} USDT</b>\nID: <code>${esc(invoiceId)}</code>\n\nПосле оплаты нажми «Проверить оплату».`, {
    parse_mode: 'HTML', reply_markup: new InlineKeyboard().url('💎 Оплатить в CryptoBot', payUrl).row().text('✅ Проверить оплату', `store:checkcrypto:${invoiceId}`).row().text('🏠 В магазин', 'nav:home')
  });
}

async function adminSetRelease(ctx) {
  const args = String(ctx.match || '').trim();
  const match = args.match(/^(\S+)\s+(https:\/\/github\.com\/[^\s]+)$/i);
  if (!match) {
    await ctx.reply('Формат: /setrelease 1.0.0 https://github.com/OWNER/REPO/releases/download/TAG/FLIPPER_ORANGE.apk');
    return;
  }
  const versionName = match[1];
  const releaseUrl = match[2];
  let parsed;
  try { parsed = new URL(releaseUrl); } catch { parsed = null; }
  if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || !/^\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/.+/.test(parsed.pathname) || !parsed.pathname.toLowerCase().endsWith('.apk')) {
    await ctx.reply('Нужна прямая HTTPS-ссылка на APK-файл из GitHub Releases.');
    return;
  }
  const { error: clearError } = await supabase.from('app_versions').update({ is_current: false }).eq('is_current', true);
  if (clearError) throw clearError;
  const { error } = await supabase.from('app_versions').insert({
    version_name: versionName,
    storage_path: parsed.toString(),
    release_notes: 'Описание релиза не добавлено.',
    is_current: true
  });
  if (error) throw error;
  await ctx.reply(`✅ Релиз ${esc(versionName)} сохранён. Новая версия назначена текущей.`, { parse_mode: 'HTML' });
}


const port = Number(process.env.PORT) || 3000;
const server = http.createServer((req, res) => {
  if (['/', '/health'].includes((req.url || '').split('?')[0])) {
    const ready = missing.length === 0 && Boolean(supabase);
    res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: ready, service: 'flipper-orange-store', uptimeSec: Math.floor((Date.now() - startedAt) / 1000) })); return;
  }
  res.writeHead(404); res.end('Not found');
});
server.listen(port, '0.0.0.0', () => log('info', `HTTP listening on ${port}`));

if (missing.length) log('error', `Missing environment: ${missing.join(', ')}`);
if (ENV.BOT_TOKEN && supabase && !missing.length) {
  bot = new Bot(ENV.BOT_TOKEN);
  bot.command(['start', 'старт'], async ctx => ctx.reply(await homeText(), { parse_mode: 'HTML', reply_markup: homeKeyboard() }));
  bot.command('terms', ctx => ctx.reply('Покупка FLIPPER ORANGE — цифровой товар. После успешной оплаты APK становится доступен в разделе «Моя покупка». Для вопросов по оплате используй /paysupport. Установка APK выполняется пользователем на собственном устройстве и требует подтверждения Android.'));
  bot.command('paysupport', ctx => ctx.reply('По вопросам оплаты и восстановления покупки обратись к администратору бота. Укажи Telegram ID и telegram_payment_charge_id из квитанции.'));
  bot.command('admin', async ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.reply('Нет доступа.');
    const price = await getSetting('price_stars', ENV.APP_PRICE_STARS || 0);
    const version = await getCurrentVersion();
    const { count } = await supabase.from('purchases').select('*', { count: 'exact', head: true }).eq('status', 'paid');
    await ctx.reply(`🛠 <b>Админ-панель FLIPPER ORANGE</b>\nЦена: <b>${esc(price)} ⭐</b>\nCryptoBot: <b>${esc(await getSetting('price_usdt', ENV.APP_PRICE_USDT || '0'))} USDT</b>\nВерсия: <b>${esc(version?.version_name || 'не загружена')}</b>\nПродаж: <b>${count ?? 0}</b>\n\nКоманды:\n/setprice 500 (Stars)\n/setpriceusdt 5.00\n/setrelease 1.0.0 https://github.com/OWNER/REPO/releases/download/TAG/FLIPPER_ORANGE.apk\n/setchangelog текст обновления\n/stats`, { parse_mode: 'HTML' });
  });
  bot.command('setprice', async ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.reply('Нет доступа.');
    const n = Number(ctx.match?.trim());
    if (!Number.isSafeInteger(n) || n < 1 || n > 100000) return ctx.reply('Формат: /setprice 500');
    await setSetting('price_stars', n); await ctx.reply(`Цена установлена: ${n} ⭐`);
  });
  bot.command('setpriceusdt', async ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.reply('Нет доступа.');
    const amount = String(ctx.match || '').trim();
    if (!/^\d+(?:\.\d{1,6})?$/.test(amount) || Number(amount) <= 0) return ctx.reply('Формат: /setpriceusdt 5.00');
    await setSetting('price_usdt', amount); await ctx.reply(`Цена CryptoBot установлена: ${amount} USDT`);
  });
  bot.command('setchangelog', async ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.reply('Нет доступа.');
    const notes = String(ctx.match || '').trim(); if (!notes) return ctx.reply('Формат: /setchangelog Исправления и улучшения');
    const version = await getCurrentVersion(); if (!version) return ctx.reply('Сначала загрузи APK.');
    const { error } = await supabase.from('app_versions').update({ release_notes: notes }).eq('id', version.id);
    if (error) throw error; await ctx.reply('Описание обновления сохранено.');
  });
  bot.command('stats', async ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.reply('Нет доступа.');
    const { count, error } = await supabase.from('purchases').select('*', { count: 'exact', head: true }).eq('status', 'paid');
    if (error) throw error; await ctx.reply(`Подтверждённых покупок: ${count ?? 0}`);
  });
  bot.command('setrelease', async ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.reply('Нет доступа.');
    try { await adminSetRelease(ctx); }
    catch (e) { log('error', `GitHub release setup: ${e.message}`); await ctx.reply(`Ошибка сохранения релиза: ${esc(e.message)}`, { parse_mode: 'HTML' }); }
  });
  bot.callbackQuery('nav:home', async ctx => { await ctx.answerCallbackQuery(); await ctx.editMessageText(await homeText(), { parse_mode: 'HTML', reply_markup: homeKeyboard() }).catch(() => ctx.reply('Магазин:', { reply_markup: homeKeyboard() })); });
  bot.callbackQuery('store:buy:stars', async ctx => { await ctx.answerCallbackQuery(); try { await sendStarsInvoice(ctx); } catch (e) { log('error', `Stars invoice: ${e.message}`); await ctx.reply('Не удалось создать счёт Stars. Попробуй позже.'); } });
  bot.callbackQuery('store:buy:crypto', async ctx => { await ctx.answerCallbackQuery(); try { await sendCryptoInvoice(ctx); } catch (e) { log('error', `CryptoBot invoice: ${e.message}`); await ctx.reply('Не удалось создать счёт CryptoBot. Проверь настройки или попробуй позже.'); } });
  bot.callbackQuery(/^store:checkcrypto:(\d+)$/, async ctx => {
    await ctx.answerCallbackQuery();
    try {
      if (!ENV.CRYPTOPAY_TOKEN) throw new Error('CRYPTOPAY_TOKEN is not configured');
      const invoiceId = ctx.match[1];
      const items = await getCryptoInvoices([invoiceId]);
      const inv = items?.[0];
      if (!inv) throw new Error('Invoice not found');
      const parts = String(inv.payload || '').split(':');
      if (parts.length !== 3 || parts[0] !== 'flipperorange' || Number(parts[1]) !== Number(ctx.from.id)) throw new Error('Invoice does not belong to this Telegram user');
      const expected = String(await getSetting('price_usdt', ENV.APP_PRICE_USDT || '0'));
      if (String(inv.asset || '').toUpperCase() !== 'USDT' || String(inv.amount) !== expected) throw new Error('Invoice amount or asset mismatch');
      if (inv.status !== 'paid') return ctx.reply(`⏳ Статус счёта: ${esc(inv.status || 'active')}`);
      const { error } = await supabase.from('purchases').insert({ telegram_id: Number(ctx.from.id), payment_method: 'cryptobot', payment_reference: `cryptobot:${invoiceId}`, amount_paid: Number(inv.amount), currency: 'USDT', status: 'paid' });
      if (error && error.code !== '23505') throw error;
      await ctx.reply('💎 <b>Оплата CryptoBot подтверждена!</b> Покупка привязана к твоему Telegram-аккаунту.', { parse_mode: 'HTML', reply_markup: new InlineKeyboard().text('📦 Получить APK', 'store:download') });
    } catch (e) { log('error', `CryptoBot verification: ${e.message}`); await ctx.reply('Не удалось подтвердить оплату. Если платёж уже прошёл, не оплачивай повторно — обратись в поддержку.'); }
  });
  bot.callbackQuery('store:download', async ctx => { await ctx.answerCallbackQuery(); try { await sendOwnedDownload(ctx); } catch (e) { log('error', `download: ${e.message}`); await ctx.reply('Не удалось получить ссылку. Обратись в поддержку.'); } });
  bot.callbackQuery('store:update', async ctx => { await ctx.answerCallbackQuery(); try { await sendOwnedDownload(ctx, '🔄 Последняя версия FLIPPER ORANGE'); const v = await getCurrentVersion(); if (v?.release_notes) await ctx.reply(`Что нового в ${esc(v.version_name)}:\n${esc(v.release_notes)}`, { parse_mode: 'HTML' }); } catch (e) { log('error', `update: ${e.message}`); await ctx.reply('Не удалось проверить обновление.'); } });
  bot.callbackQuery('store:about', async ctx => { await ctx.answerCallbackQuery(); await ctx.reply('🟠 FLIPPER ORANGE — независимое Android-приложение. Набор функций зависит от возможностей конкретного смартфона; отдельные аппаратные режимы требуют совместимых внешних устройств. Подробный гайд и FAQ находятся внутри приложения.', { reply_markup: back() }); });
  bot.on('pre_checkout_query', async ctx => {
    try {
      const q = ctx.preCheckoutQuery; const parts = String(q.invoice_payload || '').split(':');
      const price = Number(await getSetting('price_stars', ENV.APP_PRICE_STARS || 0));
      const invoicePrice = Number(parts[3]);
      const valid = parts.length === 4 && parts[0] === 'flipperorange' && Number(parts[1]) === q.from.id && Number.isSafeInteger(Number(parts[2])) && invoicePrice === price && q.currency === 'XTR' && Number(q.total_amount) === invoicePrice && price > 0 && !(await hasPurchase(q.from.id));
      await ctx.answerPreCheckoutQuery(valid, valid ? undefined : 'Счёт устарел или недействителен. Открой магазин и создай новый.');
    } catch (e) { log('error', `precheckout: ${e.message}`); await ctx.answerPreCheckoutQuery(false, 'Не удалось проверить счёт. Попробуй позже.'); }
  });
  bot.on('message:successful_payment', async ctx => {
    const p = ctx.message.successful_payment; const parts = String(p.invoice_payload || '').split(':');
    try {
      const price = Number(await getSetting('price_stars', ENV.APP_PRICE_STARS || 0));
      if (parts.length !== 4 || parts[0] !== 'flipperorange' || Number(parts[1]) !== ctx.from.id || Number(parts[3]) !== price || Number(parts[3]) !== Number(p.total_amount) || p.currency !== 'XTR' || Number(p.total_amount) <= 0 || !p.telegram_payment_charge_id) throw new Error('Payment validation failed');
      const { error } = await supabase.from('purchases').insert({ telegram_id: Number(ctx.from.id), payment_method: 'stars', payment_reference: `stars:${p.telegram_payment_charge_id}`, telegram_payment_charge_id: p.telegram_payment_charge_id, provider_payment_charge_id: p.provider_payment_charge_id || null, amount_paid: Number(p.total_amount), currency: 'XTR', status: 'paid' });
      if (error) {
        if (error.code !== '23505') throw error;
        const { data: existing, error: lookupError } = await supabase.from('purchases').select('telegram_id, amount_paid, currency').eq('telegram_payment_charge_id', p.telegram_payment_charge_id).maybeSingle();
        if (lookupError) throw lookupError;
        if (!existing || Number(existing.telegram_id) !== Number(ctx.from.id) || Number(existing.amount_paid) !== Number(p.total_amount) || existing.currency !== 'XTR') throw new Error('Duplicate payment charge does not match this buyer');
      }
      await ctx.reply('⭐ <b>Оплата подтверждена!</b> Покупка привязана к твоему Telegram-аккаунту.', { parse_mode: 'HTML', reply_markup: new InlineKeyboard().text('📦 Получить APK', 'store:download') });
      log('info', `Purchase confirmed for Telegram user ${ctx.from.id}`);
    } catch (e) { log('error', `payment processing: ${e.message}`); await ctx.reply('Платёж получен, но запись покупки не завершилась. Не оплачивай повторно — обратись в поддержку с квитанцией.'); }
  });
  bot.catch(err => log('error', `Bot error: ${err.error?.message || err.message || err}`));
  bot.start({ dropPendingUpdates: false, onStart: info => log('info', `Started as @${info.username}`) }).catch(e => log('error', `Polling: ${e.message}`));
}

async function shutdown(signal) { log('info', `${signal} received`); try { await bot?.stop(); } catch {} server.close(() => process.exit(0)); setTimeout(() => process.exit(1), 5000).unref(); }
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
