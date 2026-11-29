// FLECT STARS — karta orqali to'lov: chek, Storage, bot webhook va admin tugmalari.

import { config, TIMEZONE } from "./config.ts";
import { AppError } from "./http.ts";
import { type InlineKeyboard, tgApi } from "./telegram.ts";

export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
export const RECEIPT_BUCKET = "receipts";

export function formatPrice(n: number): string {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** "9860186601220319" -> "9860 1866 0122 0319" */
export function formatCard(card: string): string {
  return card.replace(/\D/g, "").replace(/(\d{4})(?=\d)/g, "$1 ");
}

export function cardBrand(card: string): string {
  const c = card.replace(/\D/g, "");
  if (/^9860/.test(c)) return "HUMO";
  if (/^8600|^5614/.test(c)) return "UZCARD";
  if (/^4/.test(c)) return "VISA";
  if (/^5[1-5]|^2[2-7]/.test(c)) return "Mastercard";
  return "Karta";
}

/** Mijozga ko'rsatiladigan to'lov rekvizitlari */
export function paymentInfo() {
  const card = config.paymentCard;
  return { card, card_formatted: formatCard(card), holder: config.paymentCardHolder, brand: cardBrand(card) };
}

// ---------------------------------------------------------------------------
// Chek fayli
// ---------------------------------------------------------------------------

export interface ReceiptKind {
  mime: string;
  ext: string;
}

/** Fayl turini kengaytma yoki brauzer aytganiga emas, baytlarning o'ziga qarab aniqlaydi */
export function sniffReceipt(b: Uint8Array): ReceiptKind | null {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  const ascii = (i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
  if (b.length < 12) return null;
  if (at(0, 0xff, 0xd8, 0xff)) return { mime: "image/jpeg", ext: "jpg" };
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { mime: "image/png", ext: "png" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return { mime: "image/webp", ext: "webp" };
  if (ascii(0, 5) === "%PDF-") return { mime: "application/pdf", ext: "pdf" };
  if (ascii(4, 4) === "ftyp" && /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(ascii(8, 4))) {
    return { mime: "image/heic", ext: "heic" };
  }
  return null;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Supabase Storage (yopiq "receipts" bucket, faqat service_role)
// ---------------------------------------------------------------------------

function storageHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const key = config.serviceRoleKey;
  const h: Record<string, string> = { apikey: key, ...extra };
  if (key.startsWith("eyJ")) h.Authorization = `Bearer ${key}`;
  return h;
}

function storageBase(): string {
  return `${config.supabaseUrl.replace(/\/$/, "")}/storage/v1`;
}

function safePath(path: string): string {
  if (!/^[0-9a-f-]{36}\/[0-9a-f]{64}\.(jpg|png|webp|heic|pdf)$/.test(path)) throw new Error("bad storage path");
  return path;
}

export async function storageUpload(path: string, bytes: Uint8Array, mime: string): Promise<void> {
  const res = await fetch(`${storageBase()}/object/${RECEIPT_BUCKET}/${safePath(path)}`, {
    method: "POST",
    headers: storageHeaders({ "Content-Type": mime, "x-upsert": "true", "Cache-Control": "private, max-age=0" }),
    body: bytes as BodyInit,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    console.error("storage upload failed", res.status, t.slice(0, 200));
    throw new AppError("upload_failed", "Chekni saqlab bo'lmadi. Qayta urinib ko'ring.", 502);
  }
}

export async function storageSignedUrl(path: string, expiresIn = 600): Promise<string> {
  const res = await fetch(`${storageBase()}/object/sign/${RECEIPT_BUCKET}/${safePath(path)}`, {
    method: "POST",
    headers: storageHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ expiresIn }),
  });
  const b = await res.json().catch(() => null) as { signedURL?: string; signedUrl?: string } | null;
  const u = b?.signedURL ?? b?.signedUrl;
  if (!res.ok || !u) {
    console.error("storage sign failed", res.status);
    throw new AppError("receipt_unavailable", "Chekni ochib bo'lmadi.", 502);
  }
  return u.startsWith("http") ? u : `${storageBase()}${u.startsWith("/") ? "" : "/"}${u}`;
}

// ---------------------------------------------------------------------------
// Bot webhook (admin chatidagi tugmalar uchun)
// ---------------------------------------------------------------------------

export function webhookUrl(): string {
  return `${config.supabaseUrl.replace(/\/$/, "")}/functions/v1/bot`;
}

/** Bot tokenidan hosil qilinadi: alohida maxfiy kalit saqlash shart emas */
export async function webhookSecret(): Promise<string> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(config.botToken), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode("flect-bot-webhook-v1"));
  return Array.from(new Uint8Array(sig), (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

export interface WebhookState {
  enabled: boolean; // webhook bizning "bot" funksiyamizga ulangan
  other: boolean; // boshqa manzilga ulangan
  host: string | null;
  pending: number;
}

export async function webhookState(): Promise<WebhookState> {
  const r = await tgApi<{ url?: string; pending_update_count?: number }>(config.botToken, "getWebhookInfo", {});
  if (!r.ok || !r.result) throw new AppError("telegram_failed", "Telegram bilan bog'lanib bo'lmadi.", 502);
  const url = r.result.url ?? "";
  let host: string | null = null;
  try {
    host = url ? new URL(url).host : null;
  } catch { /* */ }
  return { enabled: url === webhookUrl(), other: !!url && url !== webhookUrl(), host, pending: r.result.pending_update_count ?? 0 };
}

export async function enableWebhook(): Promise<void> {
  const r = await tgApi(config.botToken, "setWebhook", {
    url: webhookUrl(),
    secret_token: await webhookSecret(),
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
    max_connections: 10,
  });
  if (!r.ok) throw new AppError("telegram_failed", "Webhook'ni ulab bo'lmadi: " + (r.description ?? ""), 502);
}

// ---------------------------------------------------------------------------
// Admin xabari
// ---------------------------------------------------------------------------

export interface ReceiptOrder {
  id: string;
  code: string;
  product_title: string;
  quantity: number;
  total_price: number;
  pay_amount: number | null;
  receipt_uploaded_at?: string | null;
}
export interface ReceiptCustomer {
  id: number;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
}

function tashkentTime(iso?: string | null): string {
  const d = iso ? new Date(iso) : new Date();
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIMEZONE,
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

export function receiptCaption(o: ReceiptOrder, c: ReceiptCustomer, withButtons: boolean): string {
  const name = [c.first_name, c.last_name].filter(Boolean).join(" ") || "Nomsiz";
  const amount = formatPrice(o.pay_amount ?? o.total_price);
  const lines = [
    `🧾 Yangi chek — ${o.code}`,
    `Mahsulot: ${o.quantity > 1 ? o.quantity + " × " : ""}${o.product_title}`,
    `💰 To'lanishi kerak: ${amount} so'm`,
    `Mijoz: ${name}${c.username ? " @" + c.username : ""} (ID ${c.id})`,
    `Vaqt: ${tashkentTime(o.receipt_uploaded_at)}`,
    "",
    `Bank ilovasida aynan ${amount} so'm tushganini tekshiring.`,
  ];
  if (!withButtons) lines.push("Tasdiqlash: Admin panel → Buyurtmalar.");
  return lines.join("\n");
}

export const KB = {
  review: (id: string): InlineKeyboard => [[
    { text: "✅ To'lov keldi", callback_data: `fs:ok:${id}` },
    { text: "❌ Rad etish", callback_data: `fs:no:${id}` },
  ]],
  rejectConfirm: (id: string): InlineKeyboard => [[
    { text: "Ha, rad etaman", callback_data: `fs:no2:${id}` },
    { text: "⬅️ Orqaga", callback_data: `fs:back:${id}` },
  ]],
  paid: (id: string): InlineKeyboard => [[{ text: "🎉 Bajarildi", callback_data: `fs:done:${id}` }]],
};
