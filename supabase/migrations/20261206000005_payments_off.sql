-- FLECT STARS — karta orqali to'lovni o'chirish: buyurtma yana admin chatiga xabar orqali.
-- Ustunlar (pay_amount, receipt_*) va "receipts" bucket tarix uchun qoldiriladi, ular endi ishlatilmaydi.

drop function if exists public.flect_api_payment(jsonb, uuid);
drop function if exists public.flect_api_receipt_begin(jsonb, uuid, text);
drop function if exists public.flect_api_receipt_attach(jsonb, uuid, text, text, text);
drop function if exists public.flect_receipt_payload(uuid);
drop function if exists public.flect_own_open_order(bigint, uuid);
drop function if exists public.flect_assign_payment(uuid);
drop function if exists public.flect_expire_stale(bigint);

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
    'updated_at', o.updated_at
  );
$$;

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

  v_uid := public.flect_upsert_user(p_user);  -- foydalanuvchi satri qulflanadi

  select * into v_p from public.products p
   where p.id = p_product_id and p.archived_at is null and p.is_active
   for share;
  if not found then
    raise exception using message = 'product_unavailable', hint = 'Bu mahsulot hozir sotuvda yo''q.';
  end if;

  -- Spamdan himoya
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
      hint = 'Sizda tasdiqlanmagan buyurtmalar ko''p. Admin ularni ko''rib chiqishini kuting.';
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

  return jsonb_build_object(
    'order', public.flect_customer_order(v_o),
    'message_name', v_p.message_name,
    'customer', (select jsonb_build_object('id', u.id, 'username', u.username,
                                           'first_name', u.first_name, 'last_name', u.last_name)
                   from public.tg_users u where u.id = v_uid)
  );
end;
$$;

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

