// Scénáře pro check.mjs: výchozí data (SQL, časy relativně k now()), odpovědi
// mocku a tabulky, jejichž stav se po běhu porovná.
//
// `job` = název v Rustu (`backend-rs job …`), `tsFile` = soubor v backend/src/jobs.

const notifications = `select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status
                         from notification order by idempotency_key, channel`
const jobLog = `select kind, action, status, actor, summary, ref_type, ref_id from activity_event
                 where action not like 'job:%' order by action, summary`
const store = (settings) =>
  `insert into store (id, name, metadata) values ('store_check', 'Obchod', '${JSON.stringify({ merchant_settings: settings })}');`

// Objednávka verze 1: souhrn (`current_order_total`), platební kolekce (zachyceno
// `captured`), položky [název, kusů, cena za kus]. `created` je SQL výraz.
const order = (id, created, total, captured, items) => {
  const raw = (v) => `'{"value":"${v}","precision":20}'`
  let sql = `
    insert into "order" (id, region_id, currency_code, created_at, version, status, is_draft_order) values ('${id}', 'reg_1', 'czk', ${created}, 1, 'pending', false);
    insert into order_summary (id, order_id, version, totals) values ('ordsum_${id}', '${id}', 1, '{"current_order_total": ${total}, "original_order_total": ${total}}');
    insert into payment_collection (id, currency_code, amount, raw_amount, captured_amount, raw_captured_amount, status)
      values ('pc_${id}', 'czk', ${total}, ${raw(total)}, ${captured}, ${raw(captured)}, '${captured > 0 ? "completed" : "not_paid"}');
    insert into order_payment_collection (order_id, payment_collection_id, id) values ('${id}', 'pc_${id}', 'ordpc_${id}');`
  items.forEach(([title, q, price], i) => {
    sql += `
    insert into order_line_item (id, title, product_title, unit_price, raw_unit_price, created_at) values ('ordli_${id}_${i}', '${title}', '${title}', ${price}, ${raw(price)}, ${created});
    insert into order_item (id, order_id, version, item_id, quantity, raw_quantity, fulfilled_quantity, raw_fulfilled_quantity, shipped_quantity, raw_shipped_quantity,
        return_requested_quantity, raw_return_requested_quantity, return_received_quantity, raw_return_received_quantity, return_dismissed_quantity,
        raw_return_dismissed_quantity, written_off_quantity, raw_written_off_quantity, delivered_quantity, raw_delivered_quantity)
      values ('orditem_${id}_${i}', '${id}', 1, 'ordli_${id}_${i}', ${q}, ${raw(q)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)});`
  })
  return sql
}

const comgate = (trans, status, extra = {}) => ({
  route: `GET /ext/payments.comgate.cz/v2.0/payment/transId/${trans}.json`,
  body: { code: 0, message: "OK", test: "true", price: 129000, curr: "CZK", label: "Objednávka", refId: "payses_x", transId: trans, status, ...extra },
})

export const scenarios = [
  {
    name: "send-provozni-alarmy: fronta → jeden souhrn vývojáři, značka okna",
    job: "send-provozni-alarmy",
    tsFile: "send-provozni-alarmy",
    fixture: `
      ${store({ dev_notification_email: "dev@obchod.test" })}
      insert into activity_event (id, kind, action, status, actor, summary, detail, created_at) values
        ('ae_q1', 'alarm', 'alarm:ve-fronte', 'chyba', 'systém', 'T a', '{"klic":"a","titulek":"Nefunguje: faktura","popis":"HTTP 500 od iDokladu"}', now() - interval '90 minutes'),
        ('ae_q2', 'alarm', 'alarm:ve-fronte', 'chyba', 'systém', 'T b', '{"klic":"b","titulek":"Nefunguje: ComGate","popis":null}', now() - interval '60 minutes'),
        ('ae_q3', 'alarm', 'alarm:ve-fronte', 'chyba', 'systém', 'T a', '{"klic":"a","titulek":"Nefunguje: faktura","popis":"HTTP 500 znovu"}', now() - interval '30 minutes'),
        ('ae_q4', 'alarm', 'alarm:ve-fronte', 'chyba', 'systém', 'T stará', '{"klic":"c","titulek":"Stará","popis":"před oknem"}', now() - interval '5 hours');`,
    tables: {
      notifications,
      marks: `select kind, action, status, actor, summary, detail->'pocet' as pocet, detail->'hlaseni' as hlaseni from activity_event where action = 'alarm:souhrn-odeslan'`,
    },
  },
  {
    name: "send-provozni-alarmy: prázdné okno → jen značka, bez e-mailu",
    job: "send-provozni-alarmy",
    tsFile: "send-provozni-alarmy",
    fixture: store({ dev_notification_email: "dev@obchod.test" }),
    tables: { notifications, marks: `select kind, action, status, summary from activity_event where action = 'alarm:souhrn-odeslan'` },
  },
  {
    name: "reconcile-checkout-payments: zrušené platby → e-mail „neprošla“ (košík CZ, košík EN, objednávka)",
    job: "reconcile-checkout-payments",
    tsFile: "reconcile-checkout-payments",
    replies: [
      comgate("CANC-1", "CANCELLED", { paymentErrorReason: "NO_FUNDS" }),
      comgate("CANC-EN", "CANCELLED", { paymentErrorReason: "REJECTED_BY_BANK" }),
      comgate("CANC-ORD", "CANCELLED"),
      comgate("CANC-YOUNG", "CANCELLED"),
      comgate("PEND-1", "PENDING"),
      comgate("AUTH-1", "AUTHORIZED"),
    ],
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      insert into product (id, title, handle, status, metadata) values ('prod_1', 'Hrnek modrý', 'hrnek', 'published', '{"title_en":"Blue mug"}');
      insert into payment_collection (id, currency_code, amount, raw_amount, status) values
        ('pc_cz', 'czk', 1290, '{"value":"1290","precision":20}', 'not_paid'),
        ('pc_en', 'eur', 52.5, '{"value":"52.5","precision":20}', 'not_paid'),
        ('pc_ord', 'czk', 990, '{"value":"990","precision":20}', 'awaiting'),
        ('pc_other', 'czk', 100, '{"value":"100","precision":20}', 'not_paid');
      insert into cart_address (id, first_name, last_name, country_code) values ('caaddr_cz', 'Jana', 'Nováková', 'cz'), ('caaddr_de', 'Hans', 'Muster', 'de');
      insert into cart (id, email, currency_code, shipping_address_id, metadata) values
        ('cart_cz', 'jana@example.test', 'czk', 'caaddr_cz', '{"locale":"cs"}'),
        ('cart_en', 'hans@example.test', 'eur', 'caaddr_de', null);
      insert into cart_line_item (id, cart_id, title, product_title, quantity, unit_price, raw_unit_price, variant_id, product_id, variant_title, thumbnail, created_at) values
        ('cali_1', 'cart_cz', 'Hrnek', 'Hrnek modrý', 2, 645, '{"value":"645","precision":20}', 'variant_1', 'prod_1', 'Default variant', 'https://img.test/h.jpg', now() - interval '2 hours'),
        ('cali_2', 'cart_cz', 'Balné', null, 1, 30, '{"value":"30","precision":20}', null, null, null, null, now() - interval '1 hours'),
        ('cali_3', 'cart_en', 'Mísa', 'Mísa', 1, 52.5, '{"value":"52.5","precision":20}', 'variant_2', null, 'Standardní', null, now() - interval '2 hours');
      update cart_line_item set metadata = '{"packaging_fee": true, "packaging_variant_id": "variant_1"}' where id = 'cali_2';
      insert into cart_payment_collection (cart_id, payment_collection_id, id) values ('cart_cz', 'pc_cz', 'capaycol_1'), ('cart_en', 'pc_en', 'capaycol_2');
      insert into order_address (id, first_name, last_name, country_code) values ('ordaddr_1', 'Petr', 'Svoboda', 'cz');
      insert into "order" (id, region_id, currency_code, email, status, version, shipping_address_id, display_id) values
        ('order_1', 'reg_1', 'czk', 'petr@example.test', 'pending', 1, 'ordaddr_1', 1042);
      insert into order_payment_collection (order_id, payment_collection_id, id) values ('order_1', 'pc_ord', 'ordpaycol_1');
      insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, status, payment_collection_id, created_at) values
        ('payses_cz', 'czk', 1290, '{"value":"1290"}', 'pp_comgate_comgate', '{"transId":"CANC-1"}', 'pending', 'pc_cz', now() - interval '1 hour'),
        ('payses_en', 'eur', 52.5, '{"value":"52.5"}', 'pp_comgate_comgate', '{"transId":"CANC-EN"}', 'pending', 'pc_en', now() - interval '2 hours'),
        ('payses_ord', 'czk', 990, '{"value":"990"}', 'pp_comgate_comgate', '{"id":"CANC-ORD"}', 'pending', 'pc_ord', now() - interval '3 hours'),
        ('payses_young', 'czk', 100, '{"value":"100"}', 'pp_comgate_comgate', '{"transId":"CANC-YOUNG"}', 'pending', 'pc_other', now() - interval '5 minutes'),
        ('payses_pend', 'czk', 100, '{"value":"100"}', 'pp_comgate_comgate', '{"transId":"PEND-1"}', 'pending', 'pc_other', now() - interval '1 hour'),
        ('payses_auth', 'czk', 100, '{"value":"100"}', 'pp_comgate_comgate', '{"transId":"AUTH-1"}', 'pending', 'pc_other', now() - interval '1 hour'),
        ('payses_old', 'czk', 100, '{"value":"100"}', 'pp_comgate_comgate', '{"transId":"OLD-1"}', 'pending', 'pc_other', now() - interval '4 days'),
        ('payses_mto', 'czk', 100, '{"value":"100"}', 'pp_comgate_comgate', '{"transId":"CANC-1","production_payment_request_id":"ppr_1"}', 'pending', 'pc_other', now() - interval '1 hour'),
        ('payses_cod', 'czk', 100, '{"value":"100"}', 'pp_system_default', '{}', 'pending', 'pc_other', now() - interval '1 hour');`,
    tables: { notifications },
  },
  {
    name: "reconcile-gift-voucher-payments: nezaplacené poukazy se jen ověří",
    job: "reconcile-gift-voucher-payments",
    tsFile: "reconcile-gift-voucher-payments",
    replies: [comgate("V-PEND", "PENDING"), comgate("V-CANC", "CANCELLED")],
    fixture: `
      insert into payment_collection (id, currency_code, amount, raw_amount) values ('pc_v', 'czk', 1000, '{}');
      insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, status, payment_collection_id) values
        ('payses_v1', 'czk', 1000, '{"value":"1000"}', 'pp_comgate_comgate', '{"transId":"V-PEND"}', 'pending', 'pc_v'),
        ('payses_v2', 'czk', 1000, '{"value":"1000"}', 'pp_comgate_comgate', '{"transId":"V-CANC"}', 'pending', 'pc_v');
      insert into gift_voucher (id, code, initial_value, balance, valid_until, buyer_name, payment_method, payment_status, status, payment_session_id) values
        ('gv_1', 'KZ-AAAA', 1000, 1000, now() + interval '1 year', 'Jan', 'comgate', 'pending', 'active', 'payses_v1'),
        ('gv_2', 'KZ-BBBB', 1000, 1000, now() + interval '1 year', 'Jan', 'comgate', 'pending', 'active', 'payses_v2'),
        ('gv_3', 'KZ-CCCC', 1000, 1000, now() + interval '1 year', 'Jan', 'comgate', 'paid', 'active', 'payses_v1'),
        ('gv_4', 'KZ-DDDD', 1000, 1000, now() + interval '1 year', 'Jan', 'transfer', 'pending', 'active', 'payses_v1');`,
    tables: { notifications, vouchers: `select code, payment_status, paid_at from gift_voucher order by code` },
  },
  {
    name: "abandoned-cart-notification: připomenutí, odmítnutí, ukázka, razítka",
    job: "abandoned-cart-notification",
    tsFile: "send-abandoned-cart-notification",
    env: { ABANDONED_CART_EMAILS: "1" },
    fixture: `
      insert into customer (id, email, first_name, last_name, has_account) values ('cus_1', 'petr@example.test', 'Petr', 'Novák', true);
      insert into cart_address (id, first_name, last_name, country_code) values ('caaddr_de', 'Hans', 'Muster', 'de'), ('caaddr_cz', 'Jana', null, 'cz');
      insert into cart (id, email, currency_code, customer_id, shipping_address_id, metadata, updated_at) values
        ('cart_a', 'petr@example.test', 'czk', 'cus_1', 'caaddr_cz', '{"x":1}', now() - interval '2 days'),
        ('cart_b', 'Hans@Example.test', 'eur', null, 'caaddr_de', null, now() - interval '2 days'),
        ('cart_c', 'jana@example.test', 'czk', null, 'caaddr_cz', null, now() - interval '30 hours'),
        ('cart_optout', 'nechci@example.test', 'czk', null, null, null, now() - interval '2 days'),
        ('cart_preview', 'admin@example.test', 'czk', null, null, '{"preview":true}', now() - interval '2 days'),
        ('cart_fresh', 'fresh@example.test', 'czk', null, null, null, now() - interval '3 hours'),
        ('cart_empty', 'empty@example.test', 'czk', null, null, null, now() - interval '2 days'),
        ('cart_noemail', null, 'czk', null, null, null, now() - interval '2 days'),
        ('cart_done', 'done@example.test', 'czk', null, null, '{"abandoned_notification":"2026-12-01T00:00:00.000Z"}', now() - interval '2 days');
      update cart set completed_at = now() - interval '1 day' where id = 'cart_c' and false;
      insert into cart_line_item (id, cart_id, title, quantity, unit_price, raw_unit_price, thumbnail, metadata, created_at) values
        ('li_a1', 'cart_a', 'Hrnek', 1, 450, '{"value":"450"}', 'https://img.test/a.jpg', null, now() - interval '50 hours'),
        ('li_a2', 'cart_a', 'Talíř', 3, 120.5, '{"value":"120.5"}', null, null, now() - interval '49 hours'),
        ('li_b', 'cart_b', 'Mísa', 2, 20.5, '{"value":"20.5"}', null, '{"title_en":"Bowl"}', now() - interval '50 hours'),
        ('li_c', 'cart_c', 'Váza', 1, 900, '{"value":"900"}', null, null, now() - interval '50 hours'),
        ('li_o', 'cart_optout', 'Talíř', 1, 300, '{"value":"300"}', null, null, now() - interval '50 hours'),
        ('li_p', 'cart_preview', 'Talíř', 1, 300, '{"value":"300"}', null, null, now() - interval '50 hours'),
        ('li_f', 'cart_fresh', 'Talíř', 1, 300, '{"value":"300"}', null, null, now() - interval '50 hours'),
        ('li_d', 'cart_done', 'Talíř', 1, 300, '{"value":"300"}', null, null, now() - interval '50 hours');
      insert into email_opt_out (id, email, kind) values ('eoo_1', 'nechci@example.test', 'abandoned_cart'), ('eoo_2', 'jana@example.test', 'price_drop');`,
    tables: {
      notifications,
      carts: `select id, metadata from cart order by id`,
    },
  },
  {
    name: "send-daily-summary: včerejší zaplacené, koncepty, opuštěné košíky",
    job: "send-daily-summary",
    tsFile: "send-daily-summary",
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      ${order("order_a", "date_trunc('day', now()) - interval '14 hours'", 1290, 1290, [["Hrnek", 2, 645]])}
      ${order("order_b", "date_trunc('day', now()) - interval '10 hours'", 500, 0, [["Hrnek", 5, 100]])}
      ${order("order_c", "date_trunc('day', now()) - interval '2 hours'", 2000, 1000, [["Váza", 1, 2000]])}
      ${order("order_d", "date_trunc('day', now()) - interval '3 days'", 300, 300, [["Talíř", 1, 300]])}
      ${order("order_e", "date_trunc('day', now()) - interval '20 hours'", 777, 777, [["Mísa", 1, 700]])}
      insert into "order" (id, region_id, currency_code, version, status, is_draft_order) values ('order_draft', 'reg_1', 'czk', 1, 'draft', true);
      -- Doprava, sleva, daň a kreditní řádek: z čeho Medusa skládá total.
      insert into order_shipping_method (id, name, amount, raw_amount, is_tax_inclusive) values ('ordsm_e', 'Balíkovna', 79, '{"value":"79","precision":20}', false);
      insert into order_shipping (id, order_id, version, shipping_method_id) values ('ordship_e', 'order_e', 1, 'ordsm_e');
      insert into order_line_item_adjustment (id, amount, raw_amount, item_id, is_tax_inclusive) values ('ordliadj_e', 50, '{"value":"50","precision":20}', 'ordli_order_e_0', false);
      insert into order_line_item_tax_line (id, rate, raw_rate, code, item_id) values ('ordlitl_c', 21, '{"value":"21","precision":20}', 'DPH', 'ordli_order_c_0');
      insert into order_credit_line (id, order_id, reference, reference_id, amount, raw_amount) values ('ordcl_a', 'order_a', 'gift_voucher', 'gv_1', 100, '{"value":"100","precision":20}');
      insert into cart (id, email, currency_code, updated_at) values ('cart_old', 'x@y.cz', 'czk', now() - interval '2 days'), ('cart_noitems', 'x@y.cz', 'czk', now() - interval '2 days');
      insert into cart_line_item (id, cart_id, title, quantity, unit_price, raw_unit_price) values ('li_o', 'cart_old', 'X', 1, 1, '{}');`,
    tables: { notifications },
  },
  {
    name: "send-weekly-summary: týden proti předchozímu, nejprodávanější",
    job: "send-weekly-summary",
    tsFile: "send-weekly-summary",
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      ${order("order_a", "date_trunc('day', now()) - interval '14 hours'", 1290, 1290, [["Hrnek", 2, 645]])}
      ${order("order_c", "date_trunc('day', now()) - interval '5 days'", 10000.5, 10000.5, [["Váza", 1, 10000.5]])}
      ${order("order_f", "date_trunc('day', now()) - interval '4 days'", 900, 900, [["Mísa", 3, 300]])}
      ${order("order_d", "date_trunc('day', now()) - interval '10 days'", 300, 300, [["Talíř", 1, 300]])}
      ${order("order_old", "date_trunc('day', now()) - interval '20 days'", 999, 999, [["Stará", 1, 999]])}`,
    tables: { notifications },
  },
  {
    name: "watch-failed-emails: opakování po 10 min, vyčerpaný řetěz, zvonky",
    job: "watch-failed-emails",
    tsFile: "watch-failed-emails",
    fixture: `
      ${store({ dev_notification_email: "dev@obchod.test" })}
      insert into notification (id, "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, status, provider_id, created_at) values
        ('noti_old', 'a@x.cz', 'email', 'order-placed', '{"n":1}', 'order-placed', 'order_1', 'order', 'order-placed:1', 'failure', 'resend', now() - interval '30 minutes'),
        ('noti_young', 'b@x.cz', 'email', 'order-placed', '{"n":2}', 'order-placed', null, null, 'order-placed:2', 'failure', 'resend', now() - interval '5 minutes'),
        ('noti_ok', 'c@x.cz', 'email', 'order-placed', '{"n":3}', 'order-placed', null, null, 'order-placed:3', 'success', 'resend', now() - interval '60 minutes'),
        ('noti_r2', 'e@x.cz', 'email', 'payment-failed', '{}', 'payment-failed', null, null, 'payfail:e:r2', 'failure', 'resend', now() - interval '2 hours'),
        ('noti_alert', 'dev@obchod.test', 'email', 'merchant-notification', '{"title":"E-mail se nepodařilo odeslat"}', 'emailfail', null, null, 'mn:emailfail:x:email', 'failure', 'resend', now() - interval '20 minutes');
      insert into notification (id, "to", channel, template, data, idempotency_key, status, provider_id, original_notification_id, created_at) values
        ('noti_r4', 'd@x.cz', 'email', 'payment-failed', '{}', 'payfail:s:r4', 'failure', 'resend', 'noti_root_d', now() - interval '7 hours');
      update notification set original_notification_id = 'noti_root_e' where id = 'noti_r2';`,
    tables: {
      notifications: `select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status, original_notification_id
                        from notification order by idempotency_key, channel`,
      queue: `select kind, action, status, actor, ref_type, ref_id, summary, detail from activity_event where action = 'alarm:ve-fronte' order by ref_id`,
    },
  },
  {
    name: "watch-stock-levels: vyprodáno, dochází, vlastní hranice, zakázky mimo",
    job: "watch-stock-levels",
    tsFile: "watch-stock-levels",
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test", low_stock_default_threshold: 3 })}
      insert into product (id, title, handle, status) values
        ('prod_s', 'Šálek', 'salek', 'published'), ('prod_h', 'Hrnek', 'hrnek', 'published'), ('prod_c', 'Čajník', 'cajnik', 'published'),
        ('prod_m', 'Mísa na zakázku', 'misa', 'published'), ('prod_v', 'Váza', 'vaza', 'published');
      insert into product_variant (id, title, product_id, manage_inventory) values
        ('variant_s', 'Modrý', 'prod_s', true), ('variant_h', 'Default variant', 'prod_h', true), ('variant_c', 'Velký', 'prod_c', true),
        ('variant_m', 'Default variant', 'prod_m', true), ('variant_v', 'Bílá', 'prod_v', true), ('variant_nomanage', 'X', 'prod_v', false),
        ('variant_custom', 'Malá', 'prod_v', true);
      insert into inventory_item (id, metadata) values ('iitem_s', null), ('iitem_h', null), ('iitem_c', null), ('iitem_m', null), ('iitem_v', null),
        ('iitem_n', null), ('iitem_custom', '{"low_stock_threshold": "10"}');
      insert into product_variant_inventory_item (variant_id, inventory_item_id, id) values
        ('variant_s', 'iitem_s', 'pvitem_s'), ('variant_h', 'iitem_h', 'pvitem_h'), ('variant_c', 'iitem_c', 'pvitem_c'), ('variant_m', 'iitem_m', 'pvitem_m'),
        ('variant_v', 'iitem_v', 'pvitem_v'), ('variant_nomanage', 'iitem_n', 'pvitem_n'), ('variant_custom', 'iitem_custom', 'pvitem_custom');
      insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, raw_stocked_quantity, reserved_quantity, raw_reserved_quantity, incoming_quantity, raw_incoming_quantity) values
        ('ilev_s', 'iitem_s', 'sloc_1', 0, '{"value":"0"}', 0, '{"value":"0"}', 0, '{}'),
        ('ilev_h', 'iitem_h', 'sloc_1', 3, '{"value":"3"}', 1, '{"value":"1"}', 0, '{}'),
        ('ilev_c', 'iitem_c', 'sloc_1', 2, '{"value":"2"}', 2, '{"value":"2"}', 0, '{}'),
        ('ilev_m', 'iitem_m', 'sloc_1', 0, '{"value":"0"}', 0, '{"value":"0"}', 0, '{}'),
        ('ilev_v', 'iitem_v', 'sloc_1', 50, '{"value":"50"}', 0, '{"value":"0"}', 0, '{}'),
        ('ilev_n', 'iitem_n', 'sloc_1', 0, '{"value":"0"}', 0, '{"value":"0"}', 0, '{}'),
        ('ilev_custom', 'iitem_custom', 'sloc_1', 7, '{"value":"7"}', 0, '{"value":"0"}', 0, '{}');
      insert into product_production_profile (id, product_id, enabled) values ('ppp_m', 'prod_m', true);`,
    tables: { notifications },
  },
  {
    name: "watch-return-deadlines: po lhůtě, dnes, za 2 dny, daleko",
    job: "watch-return-deadlines",
    tsFile: "watch-return-deadlines",
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      insert into return_request (id, order_id, order_display_id, email, reason, status, kind, resolve_by) values
        ('retreq_over', 'order_1', '1042', 'a@x.cz', 'Rozbité', 'pending', 'reklamace', now() - interval '2 days 3 hours'),
        ('retreq_over1', 'order_5', '1046', 'a@x.cz', 'x', 'received', 'uprava', now() - interval '20 hours'),
        ('retreq_today', 'order_2', '1043', 'b@x.cz', 'Nechci', 'approved', 'odstoupeni', now() + interval '5 hours'),
        ('retreq_two', 'order_3', '1044', 'c@x.cz', 'Vadné', 'received', 'vraceni', now() + interval '1 day 20 hours'),
        ('retreq_far', 'order_4', '1045', 'd@x.cz', 'x', 'pending', 'reklamace', now() + interval '20 days'),
        ('retreq_done', 'order_6', '1047', 'e@x.cz', 'x', 'resolved', 'reklamace', now() - interval '5 days'),
        ('retreq_none', 'order_7', '1048', 'f@x.cz', 'x', 'pending', null, null);`,
    tables: { notifications },
  },
  {
    name: "check-restock: naskladněné varianty → e-mail a smazání odběru",
    job: "check-restock",
    tsFile: "check-restock",
    fixture: `
      ${store({})}
      insert into sales_channel (id, name) values ('sc_1', 'Web');
      insert into stock_location (id, name) values ('sloc_1', 'Dílna'), ('sloc_2', 'Jinde');
      insert into sales_channel_stock_location (sales_channel_id, stock_location_id, id) values ('sc_1', 'sloc_1', 'scloc_1');
      insert into product (id, title, handle, status, thumbnail, description) values
        ('prod_h', 'Hrnek', 'hrnek', 'published', 'https://img.test/h.jpg', 'Točený hrnek'),
        ('prod_m', 'Mísa', 'misa', 'published', null, null);
      insert into product_variant (id, title, product_id, manage_inventory) values
        ('variant_h', 'Hrnek', 'prod_h', true), ('variant_hm', 'Modrá', 'prod_h', true), ('variant_m', 'Default variant', 'prod_m', true), ('variant_x', 'Nic', 'prod_m', true);
      insert into inventory_item (id) values ('iitem_h'), ('iitem_hm'), ('iitem_m'), ('iitem_x');
      insert into product_variant_inventory_item (variant_id, inventory_item_id, id, required_quantity) values
        ('variant_h', 'iitem_h', 'pvi_h', 1), ('variant_hm', 'iitem_hm', 'pvi_hm', 2), ('variant_m', 'iitem_m', 'pvi_m', 1), ('variant_x', 'iitem_x', 'pvi_x', 1);
      -- Medusa čte množství z raw_* (BigNumber) — v datech jsou vždy oba sloupce.
      insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, raw_stocked_quantity, reserved_quantity, raw_reserved_quantity, incoming_quantity, raw_incoming_quantity) values
        ('il_h', 'iitem_h', 'sloc_1', 2, '{"value":"2","precision":20}', 0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}'),
        ('il_hm', 'iitem_hm', 'sloc_1', 1, '{"value":"1","precision":20}', 0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}'),
        ('il_m', 'iitem_m', 'sloc_1', 5, '{"value":"5","precision":20}', 0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}'),
        ('il_x', 'iitem_x', 'sloc_2', 9, '{"value":"9","precision":20}', 0, '{"value":"0","precision":20}', 0, '{"value":"0","precision":20}');
      insert into customer (id, email, has_account, metadata) values ('cus_en', 'eva@example.test', true, '{"locale":"en"}');
      insert into restock_subscription (id, variant_id, sales_channel_id, email, customer_id) values
        ('rs_1', 'variant_h', 'sc_1', 'jana@example.test', null),
        ('rs_2', 'variant_m', 'sc_1', 'eva@example.test', null),
        ('rs_3', 'variant_hm', 'sc_1', 'petr@example.test', null),
        ('rs_4', 'variant_x', 'sc_1', 'karel@example.test', 'cus_en');`,
    tables: { notifications, subs: `select id from restock_subscription order by id` },
  },
  {
    name: "expire-customer-edits: stará úprava, náhled, mladá, adminská, zrušená objednávka",
    job: "expire-customer-edits",
    tsFile: "expire-customer-edits",
    fixture: `
      insert into "order" (id, region_id, currency_code, version, status) values
        ('order_1', 'reg_1', 'czk', 1, 'pending'), ('order_2', 'reg_1', 'czk', 1, 'pending'), ('order_3', 'reg_1', 'czk', 1, 'pending'),
        ('order_4', 'reg_1', 'czk', 1, 'pending'), ('order_5', 'reg_1', 'czk', 1, 'canceled');
      insert into "order" (id, region_id, currency_code, version, status, canceled_at) values ('order_6', 'reg_1', 'czk', 1, 'canceled', now() - interval '1 day');
      insert into order_change (id, order_id, version, description, status, change_type, created_at) values ('ordch_canceled_at', 'order_6', 2, 'Úprava zákazníkem', 'pending', 'edit', now() - interval '3 days');
      insert into order_change (id, order_id, version, description, status, internal_note, change_type, created_at) values
        ('ordch_old', 'order_1', 2, 'Úprava zákazníkem', 'pending', null, 'edit', now() - interval '25 hours'),
        ('ordch_dry', 'order_2', 2, 'Úprava zákazníkem', 'pending', 'náhled — zahodí se', 'edit', now() - interval '15 minutes'),
        ('ordch_young', 'order_3', 2, 'Úprava zákazníkem', 'requested', null, 'edit', now() - interval '2 hours'),
        ('ordch_admin', 'order_4', 2, 'Úprava v adminu', 'pending', null, 'edit', now() - interval '3 days'),
        ('ordch_cancel', 'order_5', 2, 'Úprava zákazníkem', 'pending', null, 'edit', now() - interval '3 days');
      insert into order_change_action (id, order_id, version, order_change_id, action, details) values
        ('ordchact_1', 'order_1', 2, 'ordch_old', 'ITEM_ADD', '{}'), ('ordchact_2', 'order_1', 2, 'ordch_old', 'SHIPPING_ADD', '{}'),
        ('ordchact_3', 'order_2', 2, 'ordch_dry', 'ITEM_ADD', '{}');
      insert into payment_collection (id, currency_code, amount, raw_amount, status) values
        ('pc_edit', 'czk', 200, '{"value":"200","precision":20}', 'not_paid'), ('pc_orig', 'czk', 1000, '{"value":"1000","precision":20}', 'completed'),
        ('pc_other', 'czk', 50, '{"value":"50","precision":20}', 'not_paid');
      insert into order_payment_collection (order_id, payment_collection_id, id) values
        ('order_1', 'pc_edit', 'ordpc_1'), ('order_1', 'pc_orig', 'ordpc_2'), ('order_1', 'pc_other', 'ordpc_3');
      insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, status, payment_collection_id) values
        ('payses_edit', 'czk', 200, '{"value":"200"}', 'pp_comgate_comgate', '{"order_change_id":"ordch_old"}', 'pending', 'pc_edit'),
        ('payses_other', 'czk', 50, '{"value":"50"}', 'pp_comgate_comgate', '{"order_change_id":"jina"}', 'pending', 'pc_other');`,
    tables: {
      changes: `select id, status, deleted_at is not null as deleted from order_change order by id`,
      actions: `select id, deleted_at is not null as deleted from order_change_action order by id`,
      links: `select id, payment_collection_id, deleted_at is not null as deleted from order_payment_collection order by id`,
      collections: `select id, status, deleted_at is not null as deleted from payment_collection order by id`,
      sessions: `select id, status, deleted_at is not null as deleted from payment_session order by id`,
    },
  },
  {
    name: "finish-course-terms: skončené zveřejněné termíny → finished",
    job: "finish-course-terms",
    tsFile: "finish-course-terms",
    fixture: `
      insert into course_term (id, title, location, starts_at, duration_minutes, capacity, price_single, raw_price_single, status) values
        ('ct_done', 'Točení', 'Dílna', now() - interval '3 hours', 120, 8, 900, '{"value":"900"}', 'published'),
        ('ct_running', 'Točení', 'Dílna', now() - interval '1 hour', 120, 8, 900, '{"value":"900"}', 'published'),
        ('ct_nodur', 'Glazování', 'Dílna', now() - interval '1 minute', null, 8, 900, '{"value":"900"}', 'published'),
        ('ct_zero', 'Glazování', 'Dílna', now() - interval '1 minute', 0, 8, 900, '{"value":"900"}', 'published'),
        ('ct_future', 'Točení', 'Dílna', now() + interval '1 day', 120, 8, 900, '{"value":"900"}', 'published'),
        ('ct_draft', 'Točení', 'Dílna', now() - interval '3 days', 60, 8, 900, '{"value":"900"}', 'draft'),
        ('ct_cancel', 'Točení', 'Dílna', now() - interval '3 days', 60, 8, 900, '{"value":"900"}', 'cancelled');`,
    tables: { terms: `select id, status from course_term order by id`, log: `select kind, action, status, actor from activity_event order by action` },
  },
  {
    name: "record-price-history: základní a výprodejová cena, nižší přepíše, koncept mimo",
    job: "record-price-history",
    tsFile: "record-price-history",
    fixture: `
      insert into region (id, name, currency_code, created_at) values ('reg_cz', 'Česko', 'czk', now() - interval '2 days'), ('reg_eu', 'EU', 'eur', now() - interval '1 day');
      insert into product (id, title, handle, status) values ('prod_a', 'Hrnek', 'hrnek', 'published'), ('prod_b', 'Mísa', 'misa', 'published'), ('prod_d', 'Koncept', 'koncept', 'draft');
      insert into product_variant (id, title, product_id) values ('variant_a', 'A', 'prod_a'), ('variant_b', 'B', 'prod_b'), ('variant_d', 'D', 'prod_d');
      insert into price_set (id) values ('pset_a'), ('pset_b'), ('pset_d');
      insert into product_variant_price_set (variant_id, price_set_id, id) values ('variant_a', 'pset_a', 'pvps_a'), ('variant_b', 'pset_b', 'pvps_b'), ('variant_d', 'pset_d', 'pvps_d');
      insert into price_list (id, status, title, description, type, rules_count, starts_at) values ('plist_sale', 'active', 'Výprodej', 'x', 'sale', 0, now() - interval '5 days');
      insert into price (id, price_set_id, currency_code, amount, raw_amount, rules_count, price_list_id) values
        ('price_a_czk', 'pset_a', 'czk', 450, '{"value":"450","precision":20}', 0, null),
        ('price_a_eur', 'pset_a', 'eur', 18.5, '{"value":"18.5","precision":20}', 0, null),
        ('price_a_sale', 'pset_a', 'czk', 380, '{"value":"380","precision":20}', 0, 'plist_sale'),
        ('price_b_czk', 'pset_b', 'czk', 1290, '{"value":"1290","precision":20}', 0, null),
        ('price_d_czk', 'pset_d', 'czk', 99, '{"value":"99","precision":20}', 0, null);
      insert into price_history_entry (id, variant_id, currency_code, kind, amount, raw_amount, recorded_on) values
        ('phe_b', 'variant_b', 'czk', 'base', 1500, '{"value":"1500","precision":20}', to_char(now() at time zone 'Europe/Prague', 'YYYY-MM-DD')),
        ('phe_a_eur', 'variant_a', 'eur', 'base', 10, '{"value":"10","precision":20}', to_char(now() at time zone 'Europe/Prague', 'YYYY-MM-DD'));`,
    tables: {
      history: `select variant_id, currency_code, kind, amount, raw_amount, price_list_id, recorded_on = to_char(now() at time zone 'Europe/Prague', 'YYYY-MM-DD') as today from price_history_entry order by variant_id, currency_code, kind`,
    },
  },
]
