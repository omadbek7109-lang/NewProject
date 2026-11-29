// deno test supabase/functions/tests/
import { assertEquals } from "jsr:@std/assert@1";
import { cardBrand, formatCard, receiptCaption, sniffReceipt } from "../_shared/payments.ts";

const pad = (head: number[]) => new Uint8Array([...head, ...new Array(16).fill(0)]);
const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

Deno.test("chek turi baytlardan aniqlanadi", () => {
  assertEquals(sniffReceipt(pad([0xff, 0xd8, 0xff, 0xe0]))?.mime, "image/jpeg");
  assertEquals(sniffReceipt(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.mime, "image/png");
  assertEquals(sniffReceipt(pad([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")]))?.mime, "image/webp");
  assertEquals(sniffReceipt(pad(ascii("%PDF-1.7")))?.ext, "pdf");
  assertEquals(sniffReceipt(pad([0, 0, 0, 24, ...ascii("ftypheic")]))?.mime, "image/heic");
  assertEquals(sniffReceipt(pad(ascii("<html><script>"))), null);
});

Deno.test("karta raqami formatlanadi", () => {
  assertEquals(formatCard("9860186601220319"), "9860 1866 0122 0319");
  assertEquals(cardBrand("9860186601220319"), "HUMO");
  assertEquals(cardBrand("8600123412341234"), "UZCARD");
});

Deno.test("admin xabarida aniq summa bor", () => {
  const c = receiptCaption(
    { id: "x", code: "FS-AB12CD34", product_title: "50 Stars", quantity: 1, total_price: 12000, pay_amount: 12037 },
    { id: 1, username: "ali", first_name: "Ali", last_name: null },
    true,
  );
  assertEquals(c.includes("12 037 so'm"), true);
  assertEquals(c.includes("@ali"), true);
});
