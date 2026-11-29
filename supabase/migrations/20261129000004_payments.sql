-- FLECT STARS — karta orqali to'lov + chek (avtomatlashtirilgan oqim)
--
--  1) Buyurtma yaratilganda noyob to'lov summasi beriladi: narx + 1..99 so'm
--     (admin bank ilovasida qaysi to'lov qaysi buyurtmaga tegishli ekanini darhol ko'radi).
--  2) Mijoz kartaga o'tkazadi va chekni Mini App ichida yuklaydi.
--  3) Chek yopiq "receipts" bucket'iga saqlanadi va bot orqali adminga yuboriladi.
--  4) Admin chatdagi tugma yoki admin panel orqali tasdiqlaydi / rad etadi.

-- ---------------------------------------------------------------------------
-- Ustunlar
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists pay_amount bigint,
  add column if not exists pay_expires_at timestamptz,
  add column if not exists receipt_path text,
  add column if not exists receipt_hash text,
  add column if not exists receipt_mime text,
  add column if not exists receipt_uploaded_at timestamptz;

alter table public.orders
  add constraint orders_pay_amount_chk check (pay_amount is null or (pay_amount >= total_price and pay_amount <= total_price + 1000)),
  add constraint orders_receipt_path_chk check (receipt_path is null or receipt_path ~ '^[0-9a-f-]{36}/[0-9a-f]{64}\.(jpg|png|webp|heic|pdf)$'),
  add constraint orders_receipt_hash_chk check (receipt_hash is null or receipt_hash ~ '^[0-9a-f]{64}$'),
  add constraint orders_receipt_mime_chk check (receipt_mime is null or receipt_mime in
    ('image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'));

-- Bitta chek faqat bitta buyurtma uchun ishlatiladi
create unique index if not exists orders_receipt_hash_uq on public.orders (receipt_hash) where receipt_hash is not null;
-- Ochiq buyurtmalar orasida summa takrorlanmasligini tez tekshirish
create index if not exists orders_open_pay_amount_idx on public.orders (pay_amount) where status = 'new';

-- Yopiq bucket: faqat service_role (Edge Functions) o'qiydi/yozadi
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipts', 'receipts', false, 5242880,
        array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'])
on conflict (id) do nothing;

-- Admin ko'rinishi: yangi ustunlar oxiriga qo'shiladi
create or replace view public.flect_order_items
with (security_invoker = true) as
select o.id, o.code, o.user_id, o.product_id, o.product_title, o.product_slug, o.category,
       o.unit_price, o.quantity, o.total_price, o.status,
       o.payment_confirmed, o.payment_confirmed_at, o.payment_confirmed_by,
       o.cancel_reason, o.completed_at, o.cancelled_at, o.created_at, o.updated_at,
       u.username, u.first_name, u.last_name,
       o.pay_amount, o.pay_expires_at, o.receipt_path, o.receipt_mime, o.receipt_uploaded_at
from public.orders o
join public.tg_users u on u.id = o.user_id;

revoke all on table public.flect_order_items from public, anon, authenticated;
grant select on table public.flect_order_items to service_role;

-- ---------------------------------------------------------------------------
-- Mijozga qaytadigan buyurtma
-- ---------------------------------------------------------------------------
create or replace function public.flect_customer_order(o public.orders)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', o.id,
    'code', o.code,
    'status', o.status,
    'product_id', o.product_id,
    'product_title', o.product_title,
    'quantity', o.quantity,
    'unit_price', o.unit_price,
    'total_price', o.total_price,
    'payment_confirmed', o.payment_confirmed,
    'cancel_reason', o.cancel_reason,
    'created_at', o.created_at,
    'updated_at', o.updated_at,
    'pay_amount', o.pay_amount,
    'pay_expires_at', o.pay_expires_at,
    'receipt_uploaded_at', o.receipt_uploaded_at
  );
$$;

-- ---------------------------------------------------------------------------
-- Noyob to'lov summasi va muddat (30 daqiqa)
-- ---------------------------------------------------------------------------
create or replace function public.flect_assign_payment(p_order_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_o public.orders%rowtype;
  v_amount bigint;
  v_try integer := 0;
  v_max integer;
begin
  select * into v_o from public.orders o where o.id = p_order_id for update;
  if not found then
    raise exception using message = 'order_not_found', hint = 'Buyurtma topilmadi.';
  end if;

  if v_o.pay_amount is null then
    -- Ochiq buyurtmalar bir vaqtda bir xil summa olmasligi uchun parallel yaratishlar navbatga turadi
    perform pg_advisory_xact_lock(hashtext('flect_pay_amount'));
    loop
      v_try := v_try + 1;
      v_max := case when v_try <= 40 then 99 else 999 end;
      v_amount := v_o.total_price + 1 + floor(random() * v_max)::bigint;
      exit when not exists (
        select 1 from public.orders x
         where x.status = 'new' and x.pay_amount = v_amount and x.id <> v_o.id
           and x.created_at > now() - interval '3 days');
      if v_try >= 80 then exit; end if;
    end loop;
    update public.orders o set pay_amount = v_amount where o.id = v_o.id;
  end if;

  -- Chek yuborilmagan bo'lsa, muddat yangilanadi
  if v_o.receipt_uploaded_at is null and (v_o.pay_expires_at is null or v_o.pay_expires_at < now()) then
    update public.orders o set pay_expires_at = now() + interval '30 minutes' where o.id = v_o.id;
  end if;
end;
$$;

-- Chek yuborilmagan, muddati ancha o'tgan buyurtmalarni yopish (mijozning o'zi uchun)
create or replace function public.flect_expire_stale(p_uid bigint)
returns void
language plpgsql
set search_path = ''
as $$
begin
  with c as (
    update public.orders o
       set status = 'cancelled', cancelled_at = now(), cancel_reason = 'To''lov muddati o''tdi'
     where o.user_id = p_uid and o.status = 'new' and not o.payment_confirmed
       and o.receipt_uploaded_at is null
       and o.pay_expires_at is not null and o.pay_expires_at < now() - interval '90 minutes'
    returning o.id
  )
  insert into public.order_events (order_id, actor, actor_id, from_status, to_status, note)
  select c.id, 'system', null, 'new', 'cancelled', 'To''lov muddati o''tdi' from c;
end;
$$;

-- ---------------------------------------------------------------------------
-- Buyurtma yaratish (endi to'lov summasi bilan)
-- ---------------------------------------------------------------------------
create or replace function public.flect_api_create_order(p_user jsonb, p_product_id uuid, p_quantity integer default 1)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_uid bigint;
  v_p public.products%rowtype;
  v_o public.orders%rowtype;
  v_code text;
  v_cnt integer;
  v_try integer := 0;
begin
  if p_quantity is null or p_quantity < 1 or p_quantity > 100 then
    raise exception using message = 'bad_quantity', hint = 'Miqdor noto''g''ri.';
  end if;

  v_uid := public.flect_upsert_user(p_user);
  perform public.flect_expire_stale(v_uid);

  select * into v_p from public.products p
   where p.id = p_product_id and p.archived_at is null and p.is_active
   for share;
  if not found then
    raise exception using message = 'product_unavailable', hint = 'Bu mahsulot hozir sotuvda yo''q.';
  end if;

  select count(*) into v_cnt from public.orders o
   where o.user_id = v_uid and o.created_at > now() - interval '10 minutes';
  if v_cnt >= 5 then
    raise exception using message = 'too_many_orders',
      hint = 'Juda ko''p buyurtma berildi. Birozdan keyin qayta urinib ko''ring.';
  end if;

  select count(*) into v_cnt from public.orders o
   where o.user_id = v_uid and o.status = 'new';
  if v_cnt >= 10 then
    raise exception using message = 'too_many_open_orders',
      hint = 'Sizda to''lanmagan buyurtmalar ko''p. Avval ularni to''lang yoki admin ko''rib chiqishini kuting.';
  end if;

  loop
    v_try := v_try + 1;
    v_code := 'FS-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
    begin
      insert into public.orders (code, user_id, product_id, product_title, product_slug, category,
                                 unit_price, quantity, total_price)
      values (v_code, v_uid, v_p.id, v_p.title, v_p.slug, v_p.category,
              v_p.price_uzs, p_quantity, v_p.price_uzs * p_quantity)
      returning * into v_o;
      exit;
    exception when unique_violation then
      if v_try >= 5 then raise; end if;
    end;
  end loop;

  insert into public.order_events (order_id, actor, actor_id, from_status, to_status)
  values (v_o.id, 'customer', v_uid, null, 'new');

  perform public.flect_assign_payment(v_o.id);
  select * into v_o from public.orders o where o.id = v_o.id;

  return jsonb_build_object(
    'order', public.flect_customer_order(v_o),
    'message_name', v_p.message_name,
    'customer', (select jsonb_build_object('id', u.id, 'username', u.username,
                                           'first_name', u.first_name, 'last_name', u.last_name)
                   from public.tg_users u where u.id = v_uid)
  );
end;
$$;

-- Buyurtmalarim: eskirganlar avval yopiladi
create or replace function public.flect_api_my_orders(p_user jsonb, p_limit integer default 50, p_offset integer default 0)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_uid bigint;
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_offset integer := least(greatest(coalesce(p_offset, 0), 0), 100000);
  v_total integer;
  v_items jsonb;
begin
  v_uid := public.flect_upsert_user(p_user);
  perform public.flect_expire_stale(v_uid);
  select count(*) into v_total from public.orders o where o.user_id = v_uid;
  select coalesce(jsonb_agg(public.flect_customer_order(x) order by x.created_at desc, x.id), '[]'::jsonb)
    into v_items
    from (select * from public.orders o
           where o.user_id = v_uid
           order by o.created_at desc, o.id
           limit v_limit offset v_offset) x;
  return jsonb_build_object('orders', v_items, 'total', v_total);
end;
$$;

-- ---------------------------------------------------------------------------
-- To'lov ma'lumoti (Buyurtmalar sahifasidagi "To'lash" tugmasi uchun)
-- ---------------------------------------------------------------------------
create or replace function public.flect_own_open_order(p_uid bigint, p_order_id uuid)
returns public.orders
language plpgsql
set search_path = ''
as $$
declare
  v_o public.orders%rowtype;
begin
  select * into v_o from public.orders o where o.id = p_order_id and o.user_id = p_uid for update;
  if not found then
    raise exception using message = 'order_not_found', hint = 'Buyurtma topilmadi.';
  end if;
  if v_o.payment_confirmed then
    raise exception using message = 'already_paid', hint = 'Bu buyurtma uchun to''lov allaqachon tasdiqlangan.';
  end if;
  if v_o.status <> 'new' then
    raise exception using message = 'invalid_transition', hint = 'Bu buyurtma uchun to''lov kutilmayapti.';
  end if;
  return v_o;
end;
$$;

create or replace function public.flect_api_payment(p_user jsonb, p_order_id uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_uid bigint;
  v_o public.orders%rowtype;
begin
  v_uid := public.flect_upsert_user(p_user);
  perform public.flect_expire_stale(v_uid);
  v_o := public.flect_own_open_order(v_uid, p_order_id);
  perform public.flect_assign_payment(v_o.id);
  select * into v_o from public.orders o where o.id = p_order_id;
  return jsonb_build_object('order', public.flect_customer_order(v_o));
end;
$$;

-- ---------------------------------------------------------------------------
-- Chek: 1) tekshirish (fayl saqlanishidan oldin)  2) biriktirish
-- ---------------------------------------------------------------------------
create or replace function public.flect_receipt_payload(p_order_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'order', public.flect_customer_order(o),
    'customer', jsonb_build_object('id', u.id, 'username', u.username,
                                   'first_name', u.first_name, 'last_name', u.last_name))
    from public.orders o join public.tg_users u on u.id = o.user_id
   where o.id = p_order_id;
$$;

create or replace function public.flect_api_receipt_begin(p_user jsonb, p_order_id uuid, p_hash text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_uid bigint;
  v_o public.orders%rowtype;
begin
  if p_hash is null or p_hash !~ '^[0-9a-f]{64}$' then
    raise exception using message = 'bad_request', hint = 'Fayl noto''g''ri.';
  end if;
  v_uid := public.flect_upsert_user(p_user);
  v_o := public.flect_own_open_order(v_uid, p_order_id);
  if v_o.receipt_uploaded_at is not null then
    raise exception using message = 'receipt_exists', hint = 'Chek allaqachon yuborilgan. Admin tekshirmoqda.';
  end if;
  if exists (select 1 from public.orders x where x.receipt_hash = p_hash) then
    raise exception using message = 'receipt_duplicate', hint = 'Bu chek avval yuborilgan. Shu to''lovning o''z chekini yuklang.';
  end if;
  if v_o.pay_amount is null then
    perform public.flect_assign_payment(v_o.id);
  end if;
  return public.flect_receipt_payload(v_o.id);
end;
$$;

create or replace function public.flect_api_receipt_attach(p_user jsonb, p_order_id uuid, p_path text, p_hash text, p_mime text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_uid bigint;
  v_o public.orders%rowtype;
begin
  v_uid := public.flect_upsert_user(p_user);
  v_o := public.flect_own_open_order(v_uid, p_order_id);
  if v_o.receipt_uploaded_at is not null then
    raise exception using message = 'receipt_exists', hint = 'Chek allaqachon yuborilgan. Admin tekshirmoqda.';
  end if;
  begin
    update public.orders o
       set receipt_path = p_path, receipt_hash = p_hash, receipt_mime = p_mime, receipt_uploaded_at = now()
     where o.id = v_o.id;
  exception when unique_violation then
    raise exception using message = 'receipt_duplicate', hint = 'Bu chek avval yuborilgan. Shu to''lovning o''z chekini yuklang.';
  end;
  insert into public.order_events (order_id, actor, actor_id, from_status, to_status, note)
  values (v_o.id, 'customer', v_uid, 'new', 'new', 'Chek yuborildi');
  return public.flect_receipt_payload(v_o.id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Huquqlar: barcha flect_* funksiyalari faqat service_role uchun
-- ---------------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname like 'flect\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end;
$$;
