import { createClient } from "@supabase/supabase-js";

export const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

export async function hasActiveSub(telegramId) {
  const { data } = await supabase
    .from("subscriptions")
    .select("expires_at")
    .eq("telegram_id", telegramId)
    .order("expires_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  return data ? new Date(data.expires_at) > new Date() : false;
}

export async function grantSub(telegramId, days) {
  const expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
  await supabase.from("subscriptions").insert({
    telegram_id: telegramId,
    expires_at: expiresAt,
  });
}
