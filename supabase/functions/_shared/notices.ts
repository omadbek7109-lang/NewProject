// Mijozga bot orqali boradigan holat xabarlari (admin panel va bot tugmalari uchun umumiy).

export interface NoticeOrder {
  code: string;
  status: string;
  product_title: string;
  quantity: number;
  cancel_reason: string | null;
}

export function customerNotice(o: NoticeOrder): string | null {
  const what = (o.quantity > 1 ? `${o.quantity} × ` : "") + o.product_title;
  switch (o.status) {
    case "paid":
      return `✅ ${o.code} — to'lovingiz tasdiqlandi!\n${what}\n\nBuyurtmangiz tez orada bajariladi.`;
    case "processing":
      return `🔄 ${o.code} buyurtmangiz bajarilmoqda.\n${what}`;
    case "completed":
      return `✅ ${o.code} buyurtmangiz bajarildi.\n${what}\n\nXaridingiz uchun rahmat!`;
    case "cancelled":
      return `❌ ${o.code} buyurtmangiz bekor qilindi.\n${what}` +
        (o.cancel_reason ? `\nSabab: ${o.cancel_reason}` : "");
    default:
      return null;
  }
}
