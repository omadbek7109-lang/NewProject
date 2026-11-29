// FLECT STARS — Telegram bot webhook (Edge Function: bot)
// Admin chatidagi chek xabari tugmalari:
//   fs:ok:<id>    -> to'lovni tasdiqlash (mijozga xabar)       -> [🎉 Bajarildi]
//   fs:no:<id>    -> rad etishni so'rash                        -> [Ha, rad etaman] [Orqaga]
//   fs:no2:<id>   -> bekor qilish "To'lov topilmadi" (mijozga xabar)
//   fs:back:<id>  -> asl tugmalarga qaytish
//   fs:done:<id>  -> bajarildi (mijozga xabar)
// So'rov Telegram'dan kelganini X-Telegram-Bot-Api-Secret-Token sarlavhasi tasdiqlaydi.

import { config, isAdmin } from "../_shared/config.ts";
import { rpc } from "../_shared/db.ts";
import { AppError } from "../_shared/http.ts";
import { customerNotice, type NoticeOrder } from "../_shared/notices.ts";
import { KB, webhookSecret } from "../_shared/payments.ts";
import { type InlineKeyboard, sendMessage, tgApi } from "../_shared/telegram.ts";

interface CallbackQuery {
  id: string;
  from: { id: number };
  data?: string;
  message?: { message_id: number; chat: { id: number }; caption?: string; text?: string };
}
interface Update {
  update_id: number;
  callback_query?: CallbackQuery;
  message?: { chat: { id: number; type: string }; text?: string };
}

interface AdminOrder extends NoticeOrder {
  id: string;
  user_id: number;
  payment_confirmed: boolean;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const DATA_RE = new RegExp(`^fs:(ok|no|no2|back|done):(${UUID})$`);

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function hhmm(): string {
  return new Intl.DateTimeFormat("ru-RU", { timeZone: "Asia/Tashkent", hour: "2-digit", minute: "2-digit" }).format(
    new Date(),
  );
}

async function answer(cq: CallbackQuery, text: string, alert = false) {
  await tgApi(config.botToken, "answerCallbackQuery", { callback_query_id: cq.id, text: text.slice(0, 190), show_alert: alert });
}

async function setKeyboard(cq: CallbackQuery, kb: InlineKeyboard | null) {
  const m = cq.message;
  if (!m) return;
  await tgApi(config.botToken, "editMessageReplyMarkup", {
    chat_id: m.chat.id,
    message_id: m.message_id,
    reply_markup: { inline_keyboard: kb ?? [] },
  });
}

/** Xabar matniga holat qatorini qo'shadi va tugmalarni almashtiradi */
async function stamp(cq: CallbackQuery, line: string, kb: InlineKeyboard | null) {
  const m = cq.message;
  if (!m) return;
  const markup = { inline_keyboard: kb ?? [] };
  if (typeof m.caption === "string") {
    await tgApi(config.botToken, "editMessageCaption", {
      chat_id: m.chat.id,
      message_id: m.message_id,
      caption: `${m.caption}\n\n${line}`.slice(0, 1024),
      reply_markup: markup,
    });
  } else {
    await tgApi(config.botToken, "editMessageText", {
      chat_id: m.chat.id,
      message_id: m.message_id,
      text: `${m.text ?? ""}\n\n${line}`.slice(0, 4000),
      reply_markup: markup,
      disable_web_page_preview: true,
    });
  }
}

async function notify(o: AdminOrder): Promise<string> {
  const text = customerNotice(o);
  if (!text) return "";
  const r = await sendMessage(config.botToken, o.user_id, text);
  return r === "sent" ? "mijozga xabar yuborildi" : r === "blocked" ? "mijoz botni bloklagan" : "mijozga xabar yetmadi";
}

async function onCallback(cq: CallbackQuery) {
  const m = DATA_RE.exec(cq.data ?? "");
  if (!m) return answer(cq, "Eskirgan tugma.");
  if (!isAdmin(cq.from.id)) return answer(cq, "Bu tugma faqat admin uchun.", true);
  const [, act, orderId] = m;
  const adminId = cq.from.id;

  try {
    switch (act) {
      case "ok": {
        const o = await rpc<AdminOrder>("flect_admin_confirm_payment", { p_order_id: orderId, p_admin_id: adminId });
        const n = await notify({ ...o, status: "paid" });
        await stamp(cq, `✅ To'lov tasdiqlandi · ${hhmm()}`, KB.paid(orderId));
        return answer(cq, `To'lov tasdiqlandi${n ? " · " + n : ""}`);
      }
      case "no":
        await setKeyboard(cq, KB.rejectConfirm(orderId));
        return answer(cq, "Rad etishni tasdiqlang");
      case "back":
        await setKeyboard(cq, KB.review(orderId));
        return answer(cq, "");
      case "no2": {
        const o = await rpc<AdminOrder>("flect_admin_set_status", {
          p_order_id: orderId,
          p_status: "cancelled",
          p_note: `To'lov topilmadi. Xatolik bo'lsa, @${config.adminUsername} ga yozing.`,
          p_admin_id: adminId,
        });
        const n = await notify(o);
        await stamp(cq, `❌ Rad etildi · ${hhmm()}`, null);
        return answer(cq, `Bekor qilindi${n ? " · " + n : ""}`);
      }
      case "done": {
        const o = await rpc<AdminOrder>("flect_admin_set_status", {
          p_order_id: orderId,
          p_status: "completed",
          p_note: null,
          p_admin_id: adminId,
        });
        const n = await notify(o);
        await stamp(cq, `🎉 Bajarildi · ${hhmm()}`, null);
        return answer(cq, `Bajarildi${n ? " · " + n : ""}`);
      }
    }
  } catch (e) {
    if (e instanceof AppError) {
      // Holat boshqa joyda (admin panelda) o'zgargan bo'lishi mumkin: eski tugmalarni olib tashlaymiz
      if (e.code === "already_paid") await setKeyboard(cq, KB.paid(orderId));
      else if (e.code === "invalid_transition") await setKeyboard(cq, null);
      return answer(cq, e.message, true);
    }
    console.error("bot callback", e instanceof Error ? e.message : String(e));
    return answer(cq, "Xatolik. Admin paneldan urinib ko'ring.", true);
  }
}

async function onMessage(msg: NonNullable<Update["message"]>) {
  if (msg.chat.type !== "private" || !msg.text || !/^\/start\b/.test(msg.text)) return;
  await sendMessage(
    config.botToken,
    msg.chat.id,
    "Assalomu alaykum! FLECT — Telegram Stars, Premium va Gifts do'koni.\n\n" +
      "Xarid qilish uchun pastdagi menyu tugmasi orqali ilovani oching. " +
      "Buyurtma holati o'zgarganda shu yerga xabar keladi.",
  );
}

export async function handle(req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response("ok");
  const got = req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!safeEqual(got, await webhookSecret())) return new Response("forbidden", { status: 401 });

  let u: Update;
  try {
    u = await req.json();
  } catch {
    return new Response("ok");
  }
  try {
    if (u.callback_query) await onCallback(u.callback_query);
    else if (u.message) await onMessage(u.message);
  } catch (e) {
    console.error("bot update", e instanceof Error ? e.message : String(e));
  }
  // Har doim 200: aks holda Telegram shu yangilanishni qayta-qayta yuboradi
  return new Response("ok");
}
