const API = process.env.CRYPTOPAY_API_URL || "https://pay.crypt.bot/api";

async function cp(method, params = {}) {
  const res = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: {
      "Crypto-Pay-API-Token": process.env.CRYPTOPAY_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(params),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(JSON.stringify(json));
  return json.result;
}

export const createInvoice = (amount, payload, description) =>
  cp("createInvoice", { asset: "USDT", amount, payload, description });

export const getInvoices = (invoiceIds) =>
  cp("getInvoices", { invoice_ids: invoiceIds.join(",") });
