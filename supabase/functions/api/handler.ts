// FLECT STARS — mijoz API (Edge Function: api)
//   me              -> { user, stats, is_admin }
//   create_order    -> { order, payment, link }
//   payment         -> { order, payment }         (to'lanmagan buyurtma uchun rekvizitlar)
//   my_orders       -> { orders, total, payment }
//   upload_receipt  -> { order, admin_notified }  (multipart/form-data: action, order_id, file)

import { ADMIN_TELEGRAM_ID, config, isAdmin } from "../_shared/config.ts";
import { authenticate, userPayload } from "../_shared/auth.ts";
import { rpc } from "../_shared/db.ts";
import { action, AppError, corsHeaders, fail, int, ok, readBody, uuid } from "../_shared/http.ts";
import { sendFile, sendMessage } from "../_shared/telegram.ts";
import {
  formatPrice,
  KB,
  paymentInfo,
  RECEIPT_MAX_BYTES,
  receiptCaption,
  type ReceiptCustomer,
  type ReceiptOrder,
  sha256Hex,
  sniffReceipt,
  storageUpload,
  webhookState,
} from "../_shared/payments.ts";

export { formatPrice };

interface CustomerOrder {
  id: string;
  code: string;
  status: string;
  product_title: string;
  quantity: number;
  unit_price: number;
  total_price: number;
  pay_amount: number | null;
}

interface CreateOrderResult {
  order: CustomerOrder;
  message_name: string;
  customer: { id: number; username: string | null; first_name: string | null; last_name: string | null };
}

interface ReceiptResult {
  order: ReceiptOrder;
  customer: ReceiptCustomer;
}

/** Admin bilan yozishish uchun oldindan to'ldirilgan xabar havolasi (savol bo'lsa) */
export function orderLink(adminUsername: string, r: CreateOrderResult): string {
  const o = r.order;
  const what = o.quantity > 1 ? `${o.quantity} × ${r.message_name}` : r.message_name;
  const text = `Assalomu alaykum, menga ${what} kerak! Narxi: ${
    formatPrice(o.total_price)
  } so'm. Buyurtma kodi: ${o.code}`;
  return `https://t.me/${adminUsername}?text=${encodeURIComponent(text)}`;
}

async function notifyAdmin(r: ReceiptResult, file: { bytes: Uint8Array; name: string; mime: string }): Promise<boolean> {
  let buttons = false;
  try {
    buttons = (await webhookState()).enabled;
  } catch { /* tugmasiz yuboriladi */ }
  const caption = receiptCaption(r.order, r.customer, buttons);
  const kb = buttons ? KB.review(r.order.id) : undefined;
  if (await sendFile(config.botToken, ADMIN_TELEGRAM_ID, file, caption, kb)) return true;
  // Fayl o'tmasa ham admin xabardor bo'lsin
  return (await sendMessage(config.botToken, ADMIN_TELEGRAM_ID, caption + "\n\n(Chek faylini admin paneldan ko'ring)")) ===
    "sent";
}

async function uploadReceipt(req: Request): Promise<Response> {
  const len = Number(req.headers.get("Content-Length") ?? "0");
  if (len > RECEIPT_MAX_BYTES + 64 * 1024) throw new AppError("payload_too_large", "Fayl 5 MB dan oshmasin.", 413);

  const { user } = await authenticate(req);
  const p_user = userPayload(user);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new AppError("bad_request", "Fayl yuborilmadi.");
  }
  if (form.get("action") !== "upload_receipt") throw new AppError("bad_action", "Noma'lum amal.");
  const orderId = uuid(form.get("order_id"), "order_id");
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) throw new AppError("bad_request", "Chek fayli tanlanmadi.");
  if (file.size > RECEIPT_MAX_BYTES) throw new AppError("payload_too_large", "Fayl 5 MB dan oshmasin.", 413);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = sniffReceipt(bytes);
  if (!kind) throw new AppError("bad_file", "Faqat rasm (JPG, PNG, WEBP, HEIC) yoki PDF yuklang.", 415);
  const hash = await sha256Hex(bytes);

  // 1) tekshiruv  2) saqlash  3) buyurtmaga biriktirish  4) adminga yuborish
  await rpc("flect_api_receipt_begin", { p_user, p_order_id: orderId, p_hash: hash });
  const path = `${orderId}/${hash}.${kind.ext}`;
  await storageUpload(path, bytes, kind.mime);
  const r = await rpc<ReceiptResult>("flect_api_receipt_attach", {
    p_user,
    p_order_id: orderId,
    p_path: path,
    p_hash: hash,
    p_mime: kind.mime,
  });

  const sent = await notifyAdmin(r, { bytes, name: `${r.order.code}.${kind.ext}`, mime: kind.mime });
  return ok(req, { order: r.order, admin_notified: sent });
}

export async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  try {
    if (req.method !== "POST") throw new AppError("method_not_allowed", "Faqat POST.", 405);
    if ((req.headers.get("Content-Type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
      return await uploadReceipt(req);
    }
    const body = await readBody(req);
    const act = action(body);
    const { user } = await authenticate(req);
    const p_user = userPayload(user);

    switch (act) {
      case "me": {
        const d = await rpc<Record<string, unknown>>("flect_api_me", { p_user });
        return ok(req, { ...d, is_admin: isAdmin(user.id) });
      }
      case "create_order": {
        const r = await rpc<CreateOrderResult>("flect_api_create_order", {
          p_user,
          p_product_id: uuid(body.product_id, "product_id"),
          p_quantity: int(body.quantity, 1, 1, 100),
        });
        // Admin endi chek kelganda xabar oladi (to'lanmagan buyurtmalar bilan bezovta qilinmaydi)
        return ok(req, { order: r.order, payment: paymentInfo(), link: orderLink(config.adminUsername, r) });
      }
      case "payment": {
        const d = await rpc<{ order: CustomerOrder }>("flect_api_payment", {
          p_user,
          p_order_id: uuid(body.order_id, "order_id"),
        });
        return ok(req, { order: d.order, payment: paymentInfo() });
      }
      case "my_orders": {
        const d = await rpc<Record<string, unknown>>("flect_api_my_orders", {
          p_user,
          p_limit: int(body.limit, 50, 1, 100),
          p_offset: int(body.offset, 0, 0, 100000),
        });
        return ok(req, { ...d, payment: paymentInfo() });
      }
      default:
        throw new AppError("bad_action", "Noma'lum amal.");
    }
  } catch (e) {
    return fail(req, e);
  }
}
