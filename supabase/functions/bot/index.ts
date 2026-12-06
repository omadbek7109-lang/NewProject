// FLECT STARS — bot webhook o'chirgich (Edge Function: bot)
// Karta orqali to'lov olib tashlandi. Agar admin panelda bot tugmalari yoqilgan bo'lsa,
// Telegram yangilanishlari shu yerga keladi: birinchi kelgan so'rovda webhook o'chiriladi
// va bot avvalgi holatiga (webhook'siz) qaytadi.

async function webhookSecret(token: string): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode("flect-bot-webhook-v1"));
  return Array.from(new Uint8Array(sig), (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

Deno.serve(async (req: Request) => {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
  if (req.method !== "POST" || !token) return new Response("ok");
  const got = req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (got !== await webhookSecret(token)) return new Response("forbidden", { status: 401 });
  try {
    await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ drop_pending_updates: false }),
    });
  } catch (e) {
    console.error("deleteWebhook", e instanceof Error ? e.name : "unknown");
  }
  return new Response("ok");
});
