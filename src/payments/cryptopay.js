const API = process.env.CRYPTOPAY_API_URL || 'https://pay.crypt.bot/api';

async function cp(method, params = {}) {
  const token = String(process.env.CRYPTOPAY_TOKEN || '').trim();
  if (!token) throw new Error('CRYPTOPAY_TOKEN is not configured');
  const response = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'Crypto-Pay-API-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const json = await response.json();
  if (!response.ok || !json.ok) throw new Error(`CryptoBot ${method} failed: ${JSON.stringify(json)}`);
  return json.result;
}

export const createInvoice = (amount, payload, description) =>
  cp('createInvoice', { asset: 'USDT', amount: String(amount), payload, description, expires_in: 3600 });

export const getInvoices = invoiceIds => cp('getInvoices', { invoice_ids: invoiceIds.join(',') });
