// Scénáře jobů, díl 2 (joby, které díl 1 nechal v Meduse). Stejný tvar jako
// scenarios.mjs: `job` = název v Rustu, `tsFile` = soubor v backend/src/jobs,
// `fixture` = SQL (časy relativně k now()), `tables` = co se po běhu porovná,
// `replies` = odpovědi mocku, `env` (`{MOCK}` = adresa mocku).

const notifications = `select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status
                         from notification order by idempotency_key, channel`
const store = (settings, extra = "") =>
  `insert into store (id, name, metadata${extra ? ", default_sales_channel_id" : ""}) values ('store_check', 'Obchod', '${JSON.stringify({ merchant_settings: settings })}'${extra ? `, '${extra}'` : ""});`

const levels = `select inventory_item_id, location_id, stocked_quantity, reserved_quantity, incoming_quantity,
                       raw_stocked_quantity, raw_reserved_quantity, raw_incoming_quantity, metadata, deleted_at is not null as smazano
                  from inventory_level order by inventory_item_id, location_id, smazano`

// Joby, které mění katalog: obchod na mocku. Obnovu obchodu (/api/revalidate) dělá v Meduse
// odběratel události (`revalidate-storefront`), v Rustu job sám — počet volání se liší,
// proto se nesrovnává (`ignoreExt`).
const KATALOG_ENV = { STOREFRONT_PUBLIC_URL: "{MOCK}/ext/obchod.test" }

// Kurzovní lístek ČNB a kalkulačka ČP na mocku (Rust: CNB_RATES_URL, CP_KALKULACKA_URL v check.mjs).
const CNB = "/ext/www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt"
const CNB_SHEET = "04.12.2026 #235\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|24,285\nPolsko|zlotý|1|PLN|5,712\nUSA|dolar|1|USD|20,912\n"
const CPK = "/ext/www.postaonline.cz/kalkulacka-postovneho"

// Doprava do zahraničí: regiony (Česko, eurozóna), volba ČP se starými daty.
const ZAHRANICI = `
  insert into region (id, name, currency_code, created_at) values ('reg_cz', 'Česko', 'czk', now() - interval '2 days'), ('reg_eu', 'Evropa', 'eur', now() - interval '1 day');
  insert into region_country (iso_2, iso_3, num_code, name, display_name, region_id) values
    ('cz', 'cze', '203', 'CZECH REPUBLIC', 'Czech Republic', 'reg_cz'), ('de', 'deu', '276', 'GERMANY', 'Germany', 'reg_eu'),
    ('at', 'aut', '040', 'AUSTRIA', 'Austria', 'reg_eu'), ('pl', 'pol', '616', 'POLAND', 'Poland', null);
  insert into fulfillment_set (id, name, type) values ('fuset_1', 'ČP', 'shipping');
  insert into service_zone (id, name, fulfillment_set_id) values ('serzo_1', 'Zahraničí', 'fuset_1');
  insert into shipping_option_type (id, label, code) values ('sotype_1', 'Do zahraničí', 'international');
  insert into shipping_option (id, name, price_type, service_zone_id, shipping_option_type_id, data) values
    ('so_int', 'Do zahraničí (stará)', 'calculated', 'serzo_1', 'sotype_1',
     '{"id": "cp-international", "international": true, "countries": ["de", "at", "pl"], "overrides_czk": {"at": 650}, "services": ["EMS do zahraničí"], "parcel_weight_kg": 2, "packaging_kg": 0.3, "rates": {"EUR": {"amount": 1, "rate": 25}}, "rates_date": "01.12.2026 #232", "legacy": "x"}'),
    ('so_dom', 'Na adresu', 'flat', 'serzo_1', 'sotype_1', '{"id": "cp-address"}');`

// Kurzy: termín, rezervace (sloupce, které joby čtou), relace ComGate.
const courseTerm = (id, starts, { status = "published", capacity = 8, title = "Točení na kruhu", note = null } = {}) =>
  `insert into course_term (id, title, location, starts_at, duration_minutes, capacity, price_single, raw_price_single, status, note)
     values ('${id}', '${title}', 'Dílna Zahrada', ${starts}, 150, ${capacity}, 1000, '{"value":"1000","precision":20}', '${status}', ${note ? `'${note}'` : "null"});`
const courseRes = (id, term, o = {}) => {
  const v = { name: "Jana Nováková", email: "jana@example.test", phone: null, party: 1, total: 1000, method: "online", pstatus: "pending",
    status: "active", created: "now() - interval '1 hour'", session: null, choice: false, consents: null, due: 0, paid: 0, paid_at: null, ...o }
  const q = (x) => (x === null ? "null" : `'${x}'`)
  return `insert into course_reservation (id, term_id, name, email, phone, party_size, pricing_tier, total_price, raw_total_price, payment_method,
      payment_status, status, created_at, payment_session_id, payment_choice_pending, consents, amount_due, raw_amount_due, paid_amount, raw_paid_amount, paid_at)
    values ('${id}', '${term}', ${q(v.name)}, ${q(v.email)}, ${q(v.phone)}, ${v.party}, 'single', ${v.total}, '{"value":"${v.total}","precision":20}', '${v.method}',
      '${v.pstatus}', '${v.status}', ${v.created}, ${q(v.session)}, ${v.choice}, ${v.consents ? `'${JSON.stringify(v.consents)}'` : "null"},
      ${v.due}, '{"value":"${v.due}","precision":20}', ${v.paid}, '{"value":"${v.paid}","precision":20}', ${v.paid_at ?? "null"});`
}
const cgSession = (id, trans) =>
  `insert into payment_collection (id, currency_code, amount, raw_amount) select 'pc_${id}', 'czk', 1000, '{"value":"1000"}' where not exists (select 1 from payment_collection where id = 'pc_${id}');
   insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, status, payment_collection_id)
     values ('${id}', 'czk', 1000, '{"value":"1000"}', 'pp_comgate_comgate', '{"transId":"${trans}"}', 'pending', 'pc_${id}');`
const cg = (trans, status) => ({
  route: `GET /ext/payments.comgate.cz/v2.0/payment/transId/${trans}.json`,
  body: { code: 0, message: "OK", test: "true", price: 100000, curr: "CZK", label: "Kurz", refId: "x", transId: trans, status },
})
const COURSE_ENV = { BACKEND_PUBLIC_URL: "https://admin.obchod.test" }

// Objednávka verze 1 s doručovací adresou, položkami a dopravou (pro joby nad objednávkami).
const ord = (id, o = {}) => {
  const v = { email: `${id}@example.test`, status: "pending", display: 100, cc: "cz", first: "Jana", last: "Nováková", meta: null, method: "Česká pošta – Balík Do ruky",
    methodData: {}, created: "now() - interval '20 days'", items: [["Hrnek modrý", "Hrnek", "prod_r", "var_r", null]], ...o }
  const raw = (x) => `'{"value":"${x}","precision":20}'`
  let sql = `
    insert into order_address (id, first_name, last_name, country_code) values ('oa_${id}', '${v.first}', '${v.last}', '${v.cc}');
    insert into "order" (id, region_id, currency_code, email, status, version, display_id, shipping_address_id, metadata, created_at, is_draft_order)
      values ('${id}', 'reg_1', 'czk', '${v.email}', '${v.status}', 1, ${v.display}, 'oa_${id}', ${v.meta ? `'${JSON.stringify(v.meta)}'` : "null"}, ${v.created}, false);
    insert into order_shipping_method (id, name, amount, raw_amount, data) values ('osm_${id}', '${v.method}', 89, ${raw(89)}, '${JSON.stringify(v.methodData)}');
    insert into order_shipping (id, order_id, version, shipping_method_id) values ('os_${id}', '${id}', 1, 'osm_${id}');`
  v.items.forEach(([pt, t, pid, vid, meta], i) => {
    sql += `
    insert into order_line_item (id, title, product_title, product_id, variant_id, thumbnail, unit_price, raw_unit_price, metadata)
      values ('ordli_${id}_${i}', '${t}', ${pt ? `'${pt}'` : "null"}, ${pid ? `'${pid}'` : "null"}, ${vid ? `'${vid}'` : "null"}, 'https://img.test/${id}.jpg', 100, ${raw(100)}, ${meta ? `'${JSON.stringify(meta)}'` : "null"});
    insert into order_item (id, order_id, version, item_id, quantity, raw_quantity, fulfilled_quantity, raw_fulfilled_quantity, shipped_quantity, raw_shipped_quantity,
        return_requested_quantity, raw_return_requested_quantity, return_received_quantity, raw_return_received_quantity, return_dismissed_quantity,
        raw_return_dismissed_quantity, written_off_quantity, raw_written_off_quantity, delivered_quantity, raw_delivered_quantity)
      values ('orditem_${id}_${i}', '${id}', 1, 'ordli_${id}_${i}', 1, ${raw(1)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)}, 0, ${raw(0)});`
  })
  return sql
}
const shippedFul = (order, shipped, canceled = false) => `
  insert into fulfillment (id, location_id, shipped_at, canceled_at) values ('ful_${order}', 'sloc_1', ${shipped}, ${canceled ? "now()" : "null"});
  insert into order_fulfillment (id, order_id, fulfillment_id) values ('ordful_${order}', '${order}', 'ful_${order}');`

// Zakázka s vyplněnými BigNumber poli (MikroORM jinak spadne na `raw_* = null`).
const PO_NUMS = ["agreed_total", "original_total", "surcharge", "deposit_refunded", "cancellation_refund_amount", "deposit_amount", "line_quantity", "line_total", "order_extras_paid", "shipping_total", "packaging_total"]
const prodOrder = (id, order, stage, extra = {}) => {
  const cols = { id: `'${id}'`, order_id: `'${order}'`, stage: `'${stage}'`, deposit_percentage: 50, currency_code: "'czk'", ...extra }
  for (const n of PO_NUMS) { cols[n] ??= 0; cols[`raw_${n}`] = `'{"value":"${cols[n]}","precision":20}'` }
  return `insert into production_order (${Object.keys(cols).join(", ")}) values (${Object.values(cols).join(", ")});`
}

export const scenarios2 = [
  // ── backfill-inventory-levels ─────────────────────────────────────────────
  {
    name: "backfill-inventory-levels: chybějící úrovně = 0, existující a smazané položky beze změny",
    job: "backfill-inventory-levels",
    tsFile: "backfill-inventory-levels",
    fixture: `
      insert into stock_location (id, name) values ('sloc_1', 'Dílna');
      insert into inventory_item (id, sku) values ('iitem_a', 'A'), ('iitem_b', 'B'), ('iitem_c', 'C'), ('iitem_gone', 'X');
      update inventory_item set deleted_at = now() where id = 'iitem_gone';
      insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, raw_stocked_quantity) values
        ('ilev_a', 'iitem_a', 'sloc_1', 5, '{"value":"5","precision":20}'),
        ('ilev_c_old', 'iitem_c', 'sloc_1', 2, '{"value":"2","precision":20}');
      update inventory_level set deleted_at = now() where id = 'ilev_c_old';`,
    tables: { levels },
  },
  {
    name: "backfill-inventory-levels: dvě skladová místa → nic (hádat se nemá)",
    job: "backfill-inventory-levels",
    tsFile: "backfill-inventory-levels",
    fixture: `
      insert into stock_location (id, name) values ('sloc_1', 'Dílna'), ('sloc_2', 'Sklad');
      insert into inventory_item (id, sku) values ('iitem_a', 'A');`,
    tables: { levels },
  },

  // ── srovnani-zarazeni ─────────────────────────────────────────────────────
  {
    name: "srovnani-zarazeni: vazby na smazané kategorie pryč, publikovaný bez kanálu dostane kanál obchodu",
    job: "srovnani-zarazeni",
    tsFile: "srovnani-zarazeni",
    fixture: `
      insert into sales_channel (id, name) values ('sc_obchod', 'Obchod');
      ${store({}, "sc_obchod")}
      insert into product_category (id, name, handle, mpath, is_active, is_internal, rank) values
        ('pcat_ok', 'Hrnky', 'hrnky', 'pcat_ok', true, false, 0),
        ('pcat_del', 'Staré', 'stare', 'pcat_del', true, false, 1);
      update product_category set deleted_at = now() where id = 'pcat_del';
      insert into product (id, title, handle, status) values
        ('prod_pub', 'Hrnek', 'hrnek', 'published'),
        ('prod_pub2', 'Mísa', 'misa', 'published'),
        ('prod_draft', 'Koncept', 'koncept', 'draft'),
        ('prod_has', 'Talíř', 'talir', 'published');
      insert into product_category_product (product_id, product_category_id) values
        ('prod_pub', 'pcat_ok'), ('prod_pub', 'pcat_del'), ('prod_has', 'pcat_del');
      insert into product_sales_channel (id, product_id, sales_channel_id) values ('prodsc_has', 'prod_has', 'sc_obchod'),
        ('prodsc_gone', 'prod_pub2', 'sc_obchod');
      update product_sales_channel set deleted_at = now() where id = 'prodsc_gone';`,
    tables: {
      vazby: `select product_id, product_category_id from product_category_product order by 1, 2`,
      kanaly: `select product_id, sales_channel_id, deleted_at is not null as smazano from product_sales_channel order by 1, 3`,
    },
  },

  // ── cms-heartbeat ─────────────────────────────────────────────────────────
  {
    name: "cms-heartbeat: tep s tajemstvím, přehled odeslán",
    job: "cms-heartbeat",
    tsFile: "cms-heartbeat",
    env: { STOREFRONT_PUBLIC_URL: "{MOCK}/ext/obchod.test", CMS_CRON_SECRET: "cms-tajne" },
    replies: [{ route: "POST /ext/obchod.test/api/cms/heartbeat", body: { ok: true, mail: { sent: 2 } } }],
    tables: {},
  },
  {
    name: "cms-heartbeat: obchod vrátí 500 → jen log, job neselže",
    job: "cms-heartbeat",
    tsFile: "cms-heartbeat",
    env: { STOREFRONT_PUBLIC_URL: "{MOCK}/ext/obchod.test", CMS_CRON_SECRET: "cms-tajne" },
    replies: [{ route: "POST /ext/obchod.test/api/cms/heartbeat", status: 500, body: { error: "db down" } }],
    tables: { beh: `select status from activity_event where action = 'job:cms-heartbeat'` },
  },
  {
    name: "cms-heartbeat: bez CMS_CRON_SECRET nic nevolá",
    job: "cms-heartbeat",
    tsFile: "cms-heartbeat",
    env: { CMS_CRON_SECRET: "" },
    tables: { beh: `select status from activity_event where action = 'job:cms-heartbeat'` },
  },
  // ── close-finished-sales ──────────────────────────────────────────────────
  {
    name: "close-finished-sales: končící akce upozorní, doběhlé archivuje (hide_products schová výrobky)",
    job: "close-finished-sales",
    tsFile: "close-finished-sales",
    env: KATALOG_ENV,
    ignoreExt: ["/ext/obchod.test/api/revalidate"],
    fixture: `
      insert into product (id, title, handle, status) values
        ('prod_1', 'Hrnek', 'hrnek', 'published'), ('prod_2', 'Mísa', 'misa', 'published'), ('prod_3', 'Talíř', 'talir', 'published');
      insert into seasonal_selection (id, title, handle, publication_status, ends_at, on_end, created_at) values
        ('sel_soon', 'Vánoce', 'vanoce', 'published', now() + interval '2 days' - interval '1 hour', 'keep_selling', now() - interval '9 days'),
        ('sel_soon_hide', 'Výprodej léta', 'leto', 'published', now() + interval '30 hours', 'hide_products', now() - interval '8 days'),
        ('sel_draft_soon', 'Koncept', 'koncept', 'draft', now() + interval '1 day', 'keep_selling', now() - interval '7 days'),
        ('sel_far', 'Jaro', 'jaro', 'published', now() + interval '10 days', 'keep_selling', now() - interval '6 days'),
        ('sel_done_keep', 'Podzim', 'podzim', 'published', now() - interval '1 day', 'keep_selling', now() - interval '5 days'),
        ('sel_done_hide', 'Výprodej', 'vyprodej', 'published', now() - interval '2 hours', 'hide_products', now() - interval '4 days'),
        ('sel_archived', 'Stará', 'stara', 'archived', now() - interval '20 days', 'hide_products', now() - interval '3 days'),
        ('sel_noend', 'Stálá', 'stala', 'published', null, 'hide_products', now() - interval '2 days');
      insert into seasonal_selection_item (id, selection_id, product_id, display_order) values
        ('ssi_1', 'sel_done_keep', 'prod_1', 0), ('ssi_2', 'sel_done_hide', 'prod_2', 0), ('ssi_3', 'sel_done_hide', 'prod_3', 1),
        ('ssi_4', 'sel_archived', 'prod_1', 0), ('ssi_5', 'sel_done_hide', 'prod_1', 2);
      update seasonal_selection_item set deleted_at = now() where id = 'ssi_5';`,
    tables: {
      notifications,
      akce: `select id, publication_status from seasonal_selection order by id`,
      vyrobky: `select id, status, metadata from product order by id`,
    },
  },

  // ── retire-sold-out-clearance ─────────────────────────────────────────────
  {
    name: "retire-sold-out-clearance: vyprodaný kus z výprodeje do konceptu a archivu, pryč z běžících akcí",
    job: "retire-sold-out-clearance",
    tsFile: "retire-sold-out-clearance",
    env: KATALOG_ENV,
    ignoreExt: ["/ext/obchod.test/api/revalidate"],
    fixture: `
      insert into product (id, title, handle, status, metadata) values
        ('prod_c1', 'Prasklý hrnek', 'c1', 'published', '{"clearance": true, "x": 1}'),
        ('prod_c2', 'Mísa s vadou', 'c2', 'published', '{"clearance": true}'),
        ('prod_c3', 'Talíř bez skladu', 'c3', 'published', '{"clearance": true}'),
        ('prod_c4', 'Váza bez položky', 'c4', 'published', '{"clearance": true}'),
        ('prod_reg', 'Hrnek', 'reg', 'published', '{"clearance": false}'),
        ('prod_draft', 'Koncept', 'draft', 'draft', '{"clearance": true}');
      insert into product_variant (id, title, product_id, manage_inventory) values
        ('var_c1', 'V', 'prod_c1', true), ('var_c2', 'V', 'prod_c2', true), ('var_c3', 'V', 'prod_c3', false),
        ('var_c4', 'V', 'prod_c4', true), ('var_reg', 'V', 'prod_reg', true), ('var_draft', 'V', 'prod_draft', true);
      insert into inventory_item (id) values ('ii_c1'), ('ii_c2'), ('ii_reg'), ('ii_draft');
      insert into product_variant_inventory_item (id, variant_id, inventory_item_id) values
        ('pvi_1', 'var_c1', 'ii_c1'), ('pvi_2', 'var_c2', 'ii_c2'), ('pvi_3', 'var_reg', 'ii_reg'), ('pvi_4', 'var_draft', 'ii_draft');
      insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, reserved_quantity, raw_stocked_quantity, raw_reserved_quantity) values
        ('il_1', 'ii_c1', 'sloc_1', 1, 1, '{"value":"1","precision":20}', '{"value":"1","precision":20}'),
        ('il_2', 'ii_c2', 'sloc_1', 2, 0, '{"value":"2","precision":20}', '{"value":"0","precision":20}'),
        ('il_3', 'ii_reg', 'sloc_1', 0, 0, '{"value":"0","precision":20}', '{"value":"0","precision":20}'),
        ('il_4', 'ii_draft', 'sloc_1', 0, 0, '{"value":"0","precision":20}', '{"value":"0","precision":20}');
      insert into seasonal_selection (id, title, handle, publication_status) values
        ('sel_a', 'Výprodej', 'a', 'published'), ('sel_b', 'Stará', 'b', 'archived'), ('sel_c', 'Bez kusu', 'c', 'draft');
      insert into seasonal_selection_item (id, selection_id, product_id, display_order) values
        ('ssi_1', 'sel_a', 'prod_c1', 0), ('ssi_2', 'sel_a', 'prod_reg', 1), ('ssi_3', 'sel_a', 'prod_c4', 2),
        ('ssi_4', 'sel_b', 'prod_c1', 0), ('ssi_5', 'sel_c', 'prod_reg', 0);`,
    tables: {
      notifications,
      vyrobky: `select id, status, metadata from product order by id`,
      polozky: `select selection_id, product_id, display_order, deleted_at is not null as smazano from seasonal_selection_item order by selection_id, smazano, display_order, product_id`,
    },
  },

  // ── settle-sold-clearance ─────────────────────────────────────────────────
  {
    name: "settle-sold-clearance: odeslaný kus smazat i s cenami a skladem, zrušený vrátit, čekající nechat",
    job: "settle-sold-clearance",
    tsFile: "settle-sold-clearance",
    env: KATALOG_ENV,
    ignoreExt: ["/ext/obchod.test/api/revalidate"],
    fixture: `
      insert into sales_channel (id, name) values ('sc_1', 'Obchod');
      insert into shipping_profile (id, name, type) values ('sp_1', 'Výchozí', 'default');
      insert into product (id, title, handle, status, metadata) values
        ('prod_ship', 'Prasklý hrnek', 'ship', 'draft', '{"clearance": true, "archived": true, "clearance_sold": {"order_id": "order_ship", "display_id": 7, "at": "2026-11-01T10:00:00.000Z"}}'),
        ('prod_cancel', 'Mísa s vadou', 'cancel', 'draft', '{"clearance": true, "archived": true, "clearance_sold": {"order_id": "order_cancel", "display_id": 8}}'),
        ('prod_wait', 'Talíř s vadou', 'wait', 'draft', '{"clearance": true, "archived": true, "clearance_sold": {"order_id": "order_wait"}}'),
        ('prod_gone', 'Váza', 'gone', 'draft', '{"clearance": true, "clearance_sold": {"order_id": "order_missing"}}'),
        ('prod_resv', 'Džbán', 'resv', 'draft', '{"clearance": true, "clearance_sold": {"order_id": "order_done"}}'),
        ('prod_plain', 'Kus', 'plain', 'draft', '{"clearance": true}');
      insert into product_variant (id, title, product_id, manage_inventory) values
        ('var_ship', 'V', 'prod_ship', true), ('var_ship2', 'V2', 'prod_ship', false), ('var_resv', 'V', 'prod_resv', true), ('var_cancel', 'V', 'prod_cancel', true);
      insert into product_option (id, title, is_exclusive) values ('opt_ship', 'Barva', true), ('opt_shared', 'Velikost', false);
      insert into product_product_option (id, product_id, product_option_id) values ('ppo_1', 'prod_ship', 'opt_ship'), ('ppo_2', 'prod_ship', 'opt_shared');
      insert into product_option_value (id, value, option_id) values ('optval_1', 'Modrá', 'opt_ship'), ('optval_2', 'M', 'opt_shared');
      insert into product_variant_option (variant_id, option_value_id) values ('var_ship', 'optval_1');
      insert into image (id, url, product_id, rank) values ('img_ship', 'https://img.test/a.jpg', 'prod_ship', 0);
      insert into inventory_item (id) values ('ii_ship'), ('ii_resv'), ('ii_cancel');
      insert into product_variant_inventory_item (id, variant_id, inventory_item_id) values
        ('pvi_ship', 'var_ship', 'ii_ship'), ('pvi_resv', 'var_resv', 'ii_resv'), ('pvi_cancel', 'var_cancel', 'ii_cancel');
      insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, reserved_quantity, raw_stocked_quantity, raw_reserved_quantity) values
        ('il_ship', 'ii_ship', 'sloc_1', 0, 0, '{"value":"0","precision":20}', '{"value":"0","precision":20}'),
        ('il_resv', 'ii_resv', 'sloc_1', 1, 1, '{"value":"1","precision":20}', '{"value":"1","precision":20}'),
        ('il_cancel', 'ii_cancel', 'sloc_1', 1, 0, '{"value":"1","precision":20}', '{"value":"0","precision":20}');
      insert into price_set (id) values ('pset_ship'), ('pset_ship2');
      insert into price (id, price_set_id, currency_code, amount, raw_amount, rules_count) values
        ('price_ship', 'pset_ship', 'czk', 400, '{"value":"400","precision":20}', 0),
        ('price_ship2', 'pset_ship2', 'czk', 500, '{"value":"500","precision":20}', 0);
      insert into product_variant_price_set (id, variant_id, price_set_id) values ('pvps_1', 'var_ship', 'pset_ship'), ('pvps_2', 'var_ship2', 'pset_ship2');
      insert into product_sales_channel (id, product_id, sales_channel_id) values ('prodsc_ship', 'prod_ship', 'sc_1'), ('prodsc_cancel', 'prod_cancel', 'sc_1');
      insert into product_shipping_profile (id, product_id, shipping_profile_id) values ('prodsp_ship', 'prod_ship', 'sp_1');
      insert into "order" (id, region_id, currency_code, status, version, display_id) values
        ('order_ship', 'reg_1', 'czk', 'pending', 1, 7), ('order_cancel', 'reg_1', 'czk', 'canceled', 1, 8),
        ('order_wait', 'reg_1', 'czk', 'pending', 1, 9), ('order_done', 'reg_1', 'czk', 'completed', 1, 10);
      insert into fulfillment (id, location_id, provider_id, shipped_at, packed_at) values
        ('ful_ship', 'sloc_1', null, now() - interval '1 day', null),
        ('ful_wait_canceled', 'sloc_1', null, now() - interval '1 day', null);
      update fulfillment set canceled_at = now() where id = 'ful_wait_canceled';
      insert into order_fulfillment (id, order_id, fulfillment_id) values ('ordful_1', 'order_ship', 'ful_ship'), ('ordful_2', 'order_wait', 'ful_wait_canceled');`,
    tables: {
      notifications,
      vyrobky: `select id, status, metadata, deleted_at is not null as smazano from product order by id`,
      varianty: `select id, deleted_at is not null as smazano from product_variant order by id`,
      moznosti: `select id, deleted_at is not null as smazano from product_option order by id`,
      hodnoty: `select id, deleted_at is not null as smazano from product_option_value order by id`,
      vazby_moznosti: `select id, deleted_at is not null as smazano from product_product_option order by id`,
      obrazky: `select id, deleted_at is not null as smazano from image order by id`,
      sklad: `select id, deleted_at is not null as smazano from inventory_item order by id`,
      urovne: `select id, deleted_at is not null as smazano from inventory_level order by id`,
      vazby_skladu: `select id, deleted_at is not null as smazano from product_variant_inventory_item order by id`,
      vazby_cen: `select id, deleted_at is not null as smazano from product_variant_price_set order by id`,
      sady_cen: `select id, deleted_at is not null as smazano from price_set order by id`,
      ceny: `select id, deleted_at is not null as smazano from price order by id`,
      kanaly: `select id, deleted_at is not null as smazano from product_sales_channel order by id`,
      profily: `select id, deleted_at is not null as smazano from product_shipping_profile order by id`,
      varianty_moznosti: `select variant_id, option_value_id from product_variant_option order by 1, 2`,
    },
  },

  // ── sync-discountable ─────────────────────────────────────────────────────
  {
    name: "sync-discountable: no_promo, výprodejový kus, poukazy a běžící akce bez slevového kódu, ostatní zpět",
    job: "sync-discountable",
    tsFile: "sync-discountable",
    env: KATALOG_ENV,
    ignoreExt: ["/ext/obchod.test/api/revalidate"],
    fixture: `
      insert into product (id, title, handle, status, discountable, metadata) values
        ('p_ok', 'A', 'a', 'published', false, null),
        ('p_nopromo', 'B', 'b', 'published', true, '{"no_promo": true}'),
        ('p_clear', 'C', 'c', 'published', true, '{"clearance": true}'),
        ('p_gift', 'D', 'd', 'published', true, '{"gift_voucher": "true"}'),
        ('p_vca', 'E', 'e', 'published', true, '{"voucher_custom_amount": true}'),
        ('p_season', 'F', 'f', 'published', true, null),
        ('p_season_future', 'G', 'g', 'published', true, null),
        ('p_sale', 'H', 'h', 'draft', true, null),
        ('p_sale_draft', 'I', 'i', 'published', true, null),
        ('p_vyp', 'J', 'j', 'published', true, null),
        ('p_clear_str', 'K', 'k', 'published', false, '{"clearance": "true"}'),
        ('p_deleted', 'L', 'l', 'published', false, null);
      update product set deleted_at = now() where id = 'p_deleted';
      insert into price_list (id, title, description, status, type, starts_at, ends_at, created_at) values
        ('plist_season', 'Vánoce', 'Vánoce', 'active', 'sale', now() - interval '1 day', now() + interval '5 days', now() - interval '9 days'),
        ('plist_future', 'Jaro', 'Jaro', 'active', 'sale', now() + interval '1 day', null, now() - interval '8 days'),
        ('plist_sale', 'Sleva 20 % — H', 'shop:product-sale:p_sale:20', 'active', 'sale', null, null, now() - interval '7 days'),
        ('plist_sale_draft', 'Sleva', 'shop:product-sale:p_sale_draft:10', 'draft', 'sale', null, null, now() - interval '6 days'),
        ('plist_vyp', 'Výprodej', 'shop:vyprodej:{"type":"time","percent":30,"collection_ids":[],"category_ids":[],"product_ids":["p_vyp"],"excluded_product_ids":[],"members":["p_vyp"]}', 'active', 'sale', null, null, now() - interval '5 days');
      insert into seasonal_selection (id, title, handle, publication_status, linked_price_list_id) values
        ('sel_1', 'Vánoce', 'v', 'published', 'plist_season'), ('sel_2', 'Jaro', 'j', 'published', 'plist_future');
      insert into seasonal_selection_item (id, selection_id, product_id, display_order) values
        ('ssi_1', 'sel_1', 'p_season', 0), ('ssi_2', 'sel_2', 'p_season_future', 0);`,
    tables: { vyrobky: `select id, discountable from product order by id` },
  },

  // ── sync-vyprodeje ────────────────────────────────────────────────────────
  {
    name: "sync-vyprodeje: rozsah přes kolekci/kategorii, do vyprodání jen skladem, vyprodaný konec, vlastní sleva vypnuta",
    job: "sync-vyprodeje",
    tsFile: "sync-vyprodeje",
    env: KATALOG_ENV,
    replies: [{ route: "POST /ext/obchod.test/api/revalidate", body: { revalidated: true } }],
    fixture: `
      ${store({})}
      insert into product_collection (id, title, handle) values ('col_a', 'Nádobí', 'nadobi');
      insert into product_category (id, name, handle, mpath, is_active, is_internal, rank, parent_category_id, metadata) values
        ('cat_parent', 'Nádobí', 'nadobi', 'cat_parent', true, false, 0, null, '{"collection_id": "col_a"}'),
        ('cat_child', 'Hrnky', 'hrnky', 'cat_parent.cat_child', true, false, 0, 'cat_parent', null),
        ('cat_x', 'Vázy', 'vazy', 'cat_x', true, false, 1, null, null);
      insert into product (id, title, handle, status, collection_id, discountable, metadata, created_at) values
        ('p1', 'Hrnek', 'p1', 'published', null, true, null, now() - interval '10 days'),
        ('p2', 'Mísa', 'p2', 'published', 'col_a', true, null, now() - interval '9 days'),
        ('p3', 'Prasklý', 'p3', 'published', null, true, '{"clearance": true}', now() - interval '8 days'),
        ('p4', 'Koncept', 'p4', 'draft', 'col_a', true, null, now() - interval '7 days'),
        ('p5', 'Vyřazený', 'p5', 'published', 'col_a', true, null, now() - interval '6 days'),
        ('p6', 'Váza', 'p6', 'published', null, true, null, now() - interval '5 days'),
        ('p7', 'Talíř', 'p7', 'published', null, true, null, now() - interval '4 days');
      insert into product_category_product (product_id, product_category_id) values ('p1', 'cat_child'), ('p6', 'cat_x');
      insert into product_variant (id, title, product_id, manage_inventory, variant_rank) values
        ('v1', 'V', 'p1', false, 0), ('v2', 'V', 'p2', false, 0), ('v3', 'V', 'p3', false, 0), ('v4', 'V', 'p4', false, 0), ('v5', 'V', 'p5', false, 0),
        ('v6a', 'A', 'p6', true, 0), ('v6b', 'B', 'p6', true, 1), ('v6c', 'C', 'p6', false, 2), ('v7', 'V', 'p7', false, 0);
      insert into price_set (id) values ('ps1'), ('ps2'), ('ps3'), ('ps4'), ('ps5'), ('ps6a'), ('ps6b'), ('ps6c'), ('ps7');
      insert into product_variant_price_set (id, variant_id, price_set_id) values
        ('l1', 'v1', 'ps1'), ('l2', 'v2', 'ps2'), ('l3', 'v3', 'ps3'), ('l4', 'v4', 'ps4'), ('l5', 'v5', 'ps5'),
        ('l6a', 'v6a', 'ps6a'), ('l6b', 'v6b', 'ps6b'), ('l6c', 'v6c', 'ps6c'), ('l7', 'v7', 'ps7');
      insert into price (id, price_set_id, currency_code, amount, raw_amount, rules_count, price_list_id) values
        ('pr1', 'ps1', 'czk', 1000, '{"value":"1000","precision":20}', 0, null),
        ('pr1e', 'ps1', 'eur', 40, '{"value":"40","precision":20}', 0, null),
        ('pr1r', 'ps1', 'czk', 900, '{"value":"900","precision":20}', 1, null),
        ('pr2', 'ps2', 'czk', 645, '{"value":"645","precision":20}', 0, null),
        ('pr6a', 'ps6a', 'czk', 1290, '{"value":"1290","precision":20}', 0, null),
        ('pr6b', 'ps6b', 'czk', 1290, '{"value":"1290","precision":20}', 0, null),
        ('pr7', 'ps7', 'czk', 300, '{"value":"300","precision":20}', 0, null);
      insert into inventory_item (id) values ('ii6a'), ('ii6b');
      insert into product_variant_inventory_item (id, variant_id, inventory_item_id) values ('pvi6a', 'v6a', 'ii6a'), ('pvi6b', 'v6b', 'ii6b');
      insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, reserved_quantity, raw_stocked_quantity, raw_reserved_quantity) values
        ('il6a', 'ii6a', 'sloc_1', 3, 1, '{"value":"3","precision":20}', '{"value":"1","precision":20}'),
        ('il6b', 'ii6b', 'sloc_1', 1, 1, '{"value":"1","precision":20}', '{"value":"1","precision":20}');
      insert into price_list (id, title, description, status, type, starts_at, ends_at, created_at) values
        ('plist_v1', 'Výprodej nádobí', 'shop:vyprodej:{"type":"time","percent":15,"collection_ids":["col_a"],"category_ids":[],"product_ids":["p3","p7"],"excluded_product_ids":["p5"],"members":["p2"],"ever":["p_starý"]}', 'active', 'sale', now() - interval '1 day', null, now() - interval '9 days'),
        ('plist_v2', 'Vázy do vyprodání', 'shop:vyprodej:{"type":"stock","percent":50,"collection_ids":[],"category_ids":["cat_x"],"product_ids":["p1"],"excluded_product_ids":[],"members":["p_old"],"sig":"[\\"x\\"]"}', 'active', 'sale', null, null, now() - interval '8 days'),
        ('plist_v3', 'Prodáno', 'shop:vyprodej:{"type":"stock","percent":20,"collection_ids":[],"category_ids":[],"product_ids":["p4"],"excluded_product_ids":[],"members":["p_gone"]}', 'active', 'sale', null, null, now() - interval '7 days'),
        ('plist_v4', 'Vypnutý', 'shop:vyprodej:{"type":"time","percent":10,"collection_ids":["col_a"],"category_ids":[],"product_ids":[],"excluded_product_ids":[],"members":[]}', 'draft', 'sale', null, null, now() - interval '6 days'),
        ('plist_sale7', 'Sleva 20 % — Talíř', 'shop:product-sale:p7:20', 'active', 'sale', null, null, now() - interval '5 days'),
        ('plist_sale7b', 'Sleva 10 % — Talíř', 'shop:product-sale:p7:10', 'active', 'sale', null, null, now() - interval '4 days');
      insert into price (id, price_set_id, currency_code, amount, raw_amount, rules_count, price_list_id) values
        ('pr_old', 'ps2', 'czk', 500, '{"value":"500","precision":20}', 0, 'plist_v1'),
        ('pr_sale7', 'ps7', 'czk', 240, '{"value":"240","precision":20}', 0, 'plist_sale7');`,
    tables: {
      ceniky: `select id, status, description, ends_at is not null as konci from price_list order by id`,
      ceny: `select price_list_id, price_set_id, currency_code, amount, raw_amount, rules_count, deleted_at is not null as smazano
               from price where price_list_id is not null order by price_list_id, smazano, price_set_id, currency_code`,
      vyrobky: `select id, discountable from product order by id`,
    },
  },

  // ── sync-currency-prices ──────────────────────────────────────────────────
  {
    name: "sync-currency-prices: eura z koruny kurzem ČNB (ceníky a jiné měny zůstávají), přepočet dopravy do zahraničí",
    job: "sync-currency-prices",
    tsFile: "sync-currency-prices",
    env: KATALOG_ENV,
    ignoreExt: ["/ext/obchod.test/api/revalidate"],
    replies: [{ route: `GET ${CNB}`, type: "text/plain", body: CNB_SHEET }],
    fixture: `
      ${store({})}
      insert into store_currency (id, store_id, currency_code, is_default, created_at) values
        ('stcur_1', 'store_check', 'czk', true, now() - interval '3 days'), ('stcur_2', 'store_check', 'eur', false, now() - interval '2 days'),
        ('stcur_3', 'store_check', 'pln', false, now() - interval '1 day');
      ${ZAHRANICI}
      insert into product (id, title, handle, status) values ('prod_1', 'Hrnek', 'h', 'published');
      insert into product_variant (id, title, product_id) values ('v1', 'A', 'prod_1'), ('v2', 'B', 'prod_1'), ('v3', 'C', 'prod_1'), ('v4', 'D', 'prod_1');
      insert into price_set (id) values ('ps1'), ('ps2'), ('ps3'), ('ps4');
      insert into product_variant_price_set (id, variant_id, price_set_id) values ('l1', 'v1', 'ps1'), ('l2', 'v2', 'ps2'), ('l3', 'v3', 'ps3'), ('l4', 'v4', 'ps4');
      insert into price_list (id, title, description, status, type) values ('plist_1', 'Akce', 'Akce', 'active', 'sale');
      insert into price (id, price_set_id, currency_code, amount, raw_amount, rules_count, price_list_id) values
        ('price_a1', 'ps1', 'czk', 1290, '{"value":"1290","precision":20}', 0, null),
        ('price_b1', 'ps2', 'czk', 645, '{"value":"645","precision":20}', 0, null),
        ('price_b2', 'ps2', 'eur', 26.56, '{"value":"26.56","precision":20}', 0, null),
        ('price_c1', 'ps3', 'czk', 1000, '{"value":"1000","precision":20}', 0, null),
        ('price_c2', 'ps3', 'eur', 30, '{"value":"30","precision":20}', 0, null),
        ('price_c3', 'ps3', 'usd', 44, '{"value":"44","precision":20}', 0, null),
        ('price_c4', 'ps3', 'czk', 800, '{"value":"800","precision":20}', 0, 'plist_1'),
        ('price_d1', 'ps4', 'eur', 10, '{"value":"10","precision":20}', 0, null);`,
    tables: {
      ceny: `select s.id as sada, p.currency_code, p.amount, p.raw_amount, p.rules_count, p.price_list_id, p.min_quantity, p.max_quantity, p.title
               from price p join price_set s on s.id = p.price_set_id where p.deleted_at is null order by 1, 2, p.amount`,
      smazane: `select count(*)::int as n from price where deleted_at is not null`,
      doprava: `select name, data from shipping_option order by id`,
    },
  },
  {
    name: "sync-currency-prices: jen koruna → ceny beze změny, doprava se přesto přepočte",
    job: "sync-currency-prices",
    tsFile: "sync-currency-prices",
    replies: [{ route: `GET ${CNB}`, type: "text/plain", body: CNB_SHEET }],
    fixture: `
      ${store({})}
      insert into store_currency (id, store_id, currency_code, is_default) values ('stcur_1', 'store_check', 'czk', true);
      ${ZAHRANICI}`,
    tables: { doprava: `select name, data from shipping_option order by id` },
  },

  // ── cp-cenik-zive ─────────────────────────────────────────────────────────
  {
    name: "cp-cenik-zive: v 1:00 stáhne ceník ČP (změna ceny, země bez produktu, chyba země) → data volby + e-maily vývojáři",
    job: "cp-cenik-zive",
    tsFile: "cp-cenik-zive",
    now: "2026-12-05T00:00:30.000Z",
    replies: [
      { route: `GET ${CPK}`, query: "weights&_calcsspconsignment_WAR_calcsspportlet_targetCountry=DE", body: { "2": "do 2 kg", "1": "do 1 kg" } },
      { route: `GET ${CPK}`, query: "weights&_calcsspconsignment_WAR_calcsspportlet_targetCountry=AT", body: { "1": "do 1 kg" } },
      { route: `GET ${CPK}`, query: "weights&_calcsspconsignment_WAR_calcsspportlet_targetCountry=CH", status: 500, body: { error: [{ value: "Služba je dočasně nedostupná" }] } },
      { route: `POST ${CPK}`, query: '"targetCountry":"DE","size":null,"weight":"1"', body: { parcelProducts: [{ productName: "EMS do zahraničí", roundedPriceWithVat: 520 }, { productName: "Standardní balík do zahraničí - prioritní", roundedPriceWithVat: "410" }], expressProducts: [{ productName: "", roundedPriceWithVat: 1 }] } },
      { route: `POST ${CPK}`, query: '"targetCountry":"DE","size":null,"weight":"2"', body: { parcelProducts: [{ productName: "EMS do zahraničí", roundedPriceWithVat: 600 }], expressProducts: [] } },
      { route: `POST ${CPK}`, query: '"targetCountry":"AT"', status: 400, body: { error: [{ value: "Zásilka neodpovídá žádnému produktu" }] } },
    ],
    fixture: `
      ${store({ dev_notification_email: "dev@obchod.test" })}
      ${ZAHRANICI}
      update shipping_option set data = data || '{"cenik_zive": {"fetched_at": "2026-12-03T23:30:00.000Z", "countries": {"de": {"EMS do zahraničí": [[1, 500], [2, 600]]}, "pl": {"EMS do zahraničí": [[1, 300]]}}}}'::jsonb
        where id = 'so_int';
      insert into region_country (iso_2, iso_3, num_code, name, display_name, region_id) values ('ch', 'che', '756', 'SWITZERLAND', 'Switzerland', 'reg_eu');`,
    tables: { notifications, doprava: `select name, data from shipping_option order by id`, beh: `select status from activity_event where action = 'job:cp-cenik-zive'` },
  },
  {
    name: "cp-cenik-zive: mimo 1:00 v Praze nic (ani deník)",
    job: "cp-cenik-zive",
    tsFile: "cp-cenik-zive",
    now: "2026-12-05T10:00:30.000Z",
    fixture: `${ZAHRANICI}`,
    tables: { doprava: `select name, data from shipping_option order by id`, beh: `select status from activity_event where action = 'job:cp-cenik-zive'` },
  },

  // ── course-awaiting-payment-email ─────────────────────────────────────────
  {
    name: "course-awaiting-payment-email: čeká na platbu, zrušená platba → „neprošla“, výjimky a okno 2–15 min",
    job: "course-awaiting-payment-email",
    tsFile: "course-awaiting-payment-email",
    env: COURSE_ENV,
    replies: [cg("C-PEND", "PENDING"), cg("C-CANC", "CANCELLED")],
    fixture: `
      ${store({ legal_facts: { "course.cancellation": "Do 48 hodin vracím celou částku." } })}
      ${courseTerm("ct_1", "now() + interval '5 days'")}
      ${cgSession("ps_pend", "C-PEND")} ${cgSession("ps_canc", "C-CANC")}
      ${courseRes("cr_wait", "ct_1", { created: "now() - interval '5 minutes'", session: "ps_pend", consents: { terms_version: "2026-01-01", accepted_at: "2026-12-05T08:00:00.000Z" }, party: 2, total: 1800 })}
      ${courseRes("cr_nosess", "ct_1", { name: "", created: "now() - interval '4 minutes'" })}
      ${courseRes("cr_canc", "ct_1", { created: "now() - interval '6 minutes'", session: "ps_canc", due: 1000 })}
      ${courseRes("cr_choice", "ct_1", { created: "now() - interval '6 minutes'", choice: true })}
      ${courseRes("cr_young", "ct_1", { created: "now() - interval '1 minute'" })}
      ${courseRes("cr_old", "ct_1", { created: "now() - interval '20 minutes'" })}
      ${courseRes("cr_site", "ct_1", { created: "now() - interval '5 minutes'", method: "on_site" })}`,
    tables: { notifications },
  },

  // ── course-reminders ──────────────────────────────────────────────────────
  {
    name: "course-reminders: připomínka 1–3 dny předem (na místě s částkou), bez e-mailu → seznam k obvolání",
    job: "course-reminders",
    tsFile: "course-reminders",
    env: COURSE_ENV,
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      ${courseTerm("ct_soon", "now() + interval '2 days'", { note: "Vezměte si zástěru." })}
      ${courseTerm("ct_far", "now() + interval '5 days'")}
      ${courseTerm("ct_draft", "now() + interval '2 days'", { status: "draft" })}
      ${courseRes("cr_1", "ct_soon", { pstatus: "paid" })}
      ${courseRes("cr_2", "ct_soon", { method: "on_site", email: "petr@example.test", name: "Petr", party: 3, total: 2700 })}
      ${courseRes("cr_3", "ct_soon", { email: null, name: "Eva", phone: "+420 777 111 222", party: 2 })}
      ${courseRes("cr_4", "ct_soon", { email: "", name: "Karel" })}
      ${courseRes("cr_5", "ct_soon", { status: "cancelled", email: "zrusena@example.test" })}
      ${courseRes("cr_6", "ct_far")} ${courseRes("cr_7", "ct_draft")}`,
    tables: { notifications },
  },

  // ── course-attendance-sheet ───────────────────────────────────────────────
  {
    name: "course-attendance-sheet: listina 12 h předem (zvonek + e-mail, PDF), jednou na termín; zrušené, vzdálené a prázdné ne",
    job: "course-attendance-sheet",
    tsFile: "course-attendance-sheet",
    env: { ...COURSE_ENV, OWNER_NOTIFICATION_EMAIL: "majitelka@obchod.test" },
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      ${courseTerm("ct_a", "now() + interval '6 hours'", { title: "Točení na kruhu pro začátečníky" })}
      ${courseTerm("ct_draft", "now() + interval '3 hours'", { status: "draft", title: "Glazování" })}
      ${courseTerm("ct_sent", "now() + interval '8 hours'")}
      ${courseTerm("ct_far", "now() + interval '20 hours'")}
      ${courseTerm("ct_cancel", "now() + interval '5 hours'", { status: "cancelled" })}
      ${courseTerm("ct_empty", "now() + interval '4 hours'")}
      ${courseRes("cr_1", "ct_a", { name: "Žofie Malá", pstatus: "paid", party: 2, total: 1800, paid: 1800 })}
      ${courseRes("cr_2", "ct_a", { name: "Adam Novák", method: "on_site", party: 3, total: 2700, phone: "+420 777 111 222" })}
      ${courseRes("cr_3", "ct_a", { name: "Čeněk Dvořák", email: null, total: 1234.5, paid: 500 })}
      ${courseRes("cr_4", "ct_a", { name: "  ", choice: true })}
      ${courseRes("cr_5", "ct_a", { name: "Zrušená", status: "cancelled" })}
      ${courseRes("cr_6", "ct_draft", { name: "Bára", pstatus: "paid", method: "on_site", total: 900 })}
      ${courseRes("cr_7", "ct_sent")} ${courseRes("cr_8", "ct_far")} ${courseRes("cr_9", "ct_cancel")}
      ${courseRes("cr_10", "ct_empty", { status: "cancelled" })}
      update course_reservation set note = 'Vegetariánka, přijde o 10 minut později' where id = 'cr_2';
      insert into notification (id, "to", channel, template, data, idempotency_key, status, created_at, updated_at)
        values ('noti_sent', '', 'feed', 'merchant-feed', '{"title":"x"}',
          'mn:course-attendance:ct_sent:' || to_char((now() + interval '8 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'success', now(), now());`,
    tables: { notifications },
    // PDF vykresluje u Rustu obchod (mock), u Medusy pdf-lib v procesu; HEAD přílohy jde u Medusy
    // přes pojistku na mock, Rust ho pošle na neexistující doménu `.test` — příloha ani tak nejde.
    ignoreCalls: ["/api/internal/pdf/render"],
    ignoreExt: ["/ext/admin.obchod.test/"],
  },

  // ── expire-course-payments ────────────────────────────────────────────────
  {
    name: "expire-course-payments: 24 h bez platby → zrušeno, e-mail, peníze, uvolněné místo čekatelům",
    job: "expire-course-payments",
    tsFile: "expire-course-payments",
    env: COURSE_ENV,
    fixture: `
      ${store({})}
      ${courseTerm("ct_1", "now() + interval '10 days'", { capacity: 4 })}
      ${courseTerm("ct_full", "now() + interval '10 days'", { capacity: 1 })}
      ${courseRes("cr_exp", "ct_1", { created: "now() - interval '25 hours'", party: 2, total: 1800, due: 1800 })}
      ${courseRes("cr_paidat", "ct_1", { created: "now() - interval '30 hours'", paid_at: "now() - interval '1 hour'" })}
      ${courseRes("cr_fresh", "ct_1", { created: "now() - interval '2 hours'" })}
      ${courseRes("cr_site", "ct_1", { created: "now() - interval '40 hours'", method: "on_site" })}
      ${courseRes("cr_full", "ct_full", { pstatus: "paid", method: "on_site" })}
      insert into course_waitlist (id, term_id, name, email, party_size, status, created_at) values
        ('cw_1', 'ct_1', 'Alena', 'alena@example.test', 2, 'waiting', now() - interval '3 days'),
        ('cw_2', 'ct_1', 'Bohdan', 'bohdan@example.test', 5, 'waiting', now() - interval '2 days'),
        ('cw_3', 'ct_1', 'Cyril', 'cyril@example.test', 1, 'approved', now() - interval '2 days'),
        ('cw_4', 'ct_full', 'Dana', 'dana@example.test', 1, 'waiting', now() - interval '2 days'),
        ('cw_5', 'ct_1', '', 'emil@example.test', 1, 'waiting', now() - interval '1 day');`,
    tables: {
      notifications,
      rezervace: `select id, status, cancel_reason, cancelled_at is not null as zruseno, paid_amount, raw_paid_amount, amount_due, raw_amount_due from course_reservation order by id`,
      cekatele: `select id, notified_at is not null as upozornen from course_waitlist order by id`,
    },
  },

  // ── reconcile-course-payments ─────────────────────────────────────────────
  {
    name: "reconcile-course-payments: zrušená platba → „neprošla“, zrušený doplatek se označí, čekající nic",
    job: "reconcile-course-payments",
    tsFile: "reconcile-course-payments",
    env: COURSE_ENV,
    replies: [cg("R-CANC", "CANCELLED"), cg("R-PEND", "PENDING"), cg("S-CANC", "CANCELLED"), cg("S-PEND", "PENDING"), cg("R-PAST", "CANCELLED")],
    fixture: `
      ${store({})}
      ${courseTerm("ct_1", "now() + interval '10 days'")}
      ${courseTerm("ct_past", "now() - interval '1 day'")}
      ${cgSession("ps_rc", "R-CANC")} ${cgSession("ps_rp", "R-PEND")} ${cgSession("ps_sc", "S-CANC")} ${cgSession("ps_sp", "S-PEND")} ${cgSession("ps_past", "R-PAST")}
      ${courseRes("cr_canc", "ct_1", { session: "ps_rc" })}
      ${courseRes("cr_pend", "ct_1", { session: "ps_rp" })}
      ${courseRes("cr_past", "ct_past", { session: "ps_past" })}
      ${courseRes("cr_cancelled", "ct_1", { session: "ps_rc", status: "cancelled" })}
      ${courseRes("cr_paid", "ct_1", { pstatus: "paid", due: 200, party: 2, total: 1200, paid: 1000 })}
      insert into course_payment_request (id, reservation_id, type, status, amount, raw_amount, party_size, total_price, raw_total_price, payment_session_id) values
        ('cpr_1', 'cr_paid', 'supplement', 'pending', 200, '{"value":"200","precision":20}', 2, 1200, '{"value":"1200","precision":20}', 'ps_sc'),
        ('cpr_2', 'cr_paid', 'supplement', 'pending', 200, '{"value":"200","precision":20}', 2, 1200, '{"value":"1200","precision":20}', 'ps_sp'),
        ('cpr_3', 'cr_paid', 'supplement', 'pending', 200, '{"value":"200","precision":20}', 2, 1200, '{"value":"1200","precision":20}', null);`,
    tables: {
      notifications,
      zadosti: `select id, status, note from course_payment_request order by id`,
    },
  },

  // ── privacy-retention ─────────────────────────────────────────────────────
  {
    name: "privacy-retention: lhůty (deník, poptávky, hlídání, recenze, souhlasy, oznámení, štítky) a nepoužívané účty",
    job: "privacy-retention",
    tsFile: "privacy-retention",
    fixture: `
      insert into activity_event (id, kind, action, status, created_at) values
        ('ae_old', 'web', 'stara', 'ok', now() - interval '31 days'), ('ae_new', 'web', 'nova', 'ok', now() - interval '29 days');
      insert into notification (id, "to", channel, template, idempotency_key, data, created_at, updated_at) values
        ('n1', '', 'feed', 'merchant-feed', 'mn:commission-inquiry:abc:1', '{}', now() - interval '400 days', now() - interval '400 days'),
        ('n2', 'm@x.test', 'email', 'merchant-notification', 'mn:commission-inquiry:abc:1:email', '{}', now() - interval '400 days', now() - interval '400 days'),
        ('n3', 'z@x.test', 'email', 'commission-inquiry', 'commission-inquiry:abc:z', '{}', now() - interval '400 days', now() - interval '400 days'),
        ('n4', '', 'feed', 'merchant-feed', 'mn:commission-inquiry:def:1', '{"inquiry_order": "order_1"}', now() - interval '400 days', now() - interval '400 days'),
        ('n5', '', 'feed', 'merchant-feed', 'mn:commission-inquiry:ghi:1', '{}', now() - interval '400 days', now() - interval '10 days'),
        ('n6', 'z@x.test', 'email', 'withdrawal-received', 'withdrawal-received:w1', '{}', now() - interval '1100 days', now()),
        ('n7', 'z@x.test', 'email', 'withdrawal-received', 'withdrawal-received:w2', '{}', now() - interval '1000 days', now()),
        ('n8', 'z@x.test', 'email', 'shipping-label', 'shipping-label:s1', '{}', now() - interval '400 days', now()),
        ('n9', 'z@x.test', 'email', 'x', 'jiny:1', '{}', now() - interval '4000 days', now());
      insert into restock_subscription (id, variant_id, sales_channel_id, email, created_at) values
        ('rs_old', 'v', 'sc', 'a@x.test', now() - interval '366 days'), ('rs_new', 'v', 'sc', 'b@x.test', now() - interval '300 days');
      insert into review (id, content, rating, first_name, last_name, product_id, status, updated_at) values
        ('rv_hidden_old', 'x', 1, 'A', 'B', 'p', 'zamítnuto', now() - interval '366 days'),
        ('rv_arch_new', 'x', 1, 'A', 'B', 'p', 'archivováno', now() - interval '10 days'),
        ('rv_ok_old', 'x', 5, 'A', 'B', 'p', 'schváleno', now() - interval '900 days');
      insert into consent_record (id, consent_id, version, preferences, analytics, marketing, decided_at) values
        ('cr_old', 'c1', '1', true, false, false, now() - interval '1096 days'), ('cr_new', 'c2', '1', true, false, false, now() - interval '10 days');
      insert into shipping_label (id, kind, request_key, title, data, created_at) values
        ('sl_old', 'post', 'k1', 'Štítek', '{}', now() - interval '397 days'), ('sl_new', 'address', 'k2', 'Štítek', '{}', now() - interval '100 days');
      insert into customer (id, email, first_name, last_name, phone, has_account, metadata, created_at) values
        ('cus_old', 'old@example.test', 'Olga', 'Stará', '+420 1', true, '{"locale": "en", "x": 1}', now() - interval '1200 days'),
        ('cus_noticed', 'Gone@Example.test', 'Gustav', 'Pryč', '+420 2', true, '{"inactive_notice_at": "2026-10-01T00:00:00.000Z", "y": "z"}', now() - interval '1300 days'),
        ('cus_back', 'back@example.test', 'Bára', null, null, true, '{"inactive_notice_at": "2026-11-25T00:00:00.000Z", "last_seen_at": "2026-12-01T00:00:00.000Z"}', now() - interval '1300 days'),
        ('cus_ordered', 'buy@example.test', 'Bohouš', null, null, true, null, now() - interval '1300 days'),
        ('cus_guest', 'guest@example.test', 'Host', null, null, false, null, now() - interval '1300 days');
      insert into "order" (id, region_id, currency_code, customer_id, created_at, version, status) values ('order_b', 'reg_1', 'czk', 'cus_ordered', now() - interval '300 days', 1, 'completed');
      insert into customer_address (id, customer_id, address_1, city) values ('cuaddr_1', 'cus_noticed', 'Ulice 1', 'Praha'), ('cuaddr_2', 'cus_old', 'Ulice 2', 'Brno');
      insert into auth_identity (id, app_metadata) values ('authid_1', '{"customer_id": "cus_noticed"}'), ('authid_2', null), ('authid_3', '{"customer_id": "cus_jiny"}'), ('authid_4', '{"customer_id": "cus_old"}');
      insert into provider_identity (id, entity_id, provider, auth_identity_id) values
        ('provid_1', 'gone@example.test', 'emailpass', 'authid_1'), ('provid_2', 'Gone@Example.test', 'emailpass', 'authid_2'),
        ('provid_3', 'GONE@example.test', 'emailpass', 'authid_3'), ('provid_4', 'old@example.test', 'emailpass', 'authid_4');`,
    tables: {
      notifications: `select "to", channel, template, data, idempotency_key, status from notification order by idempotency_key`,
      denik: `select id from activity_event where action not like 'job:%' order by id`,
      zbytek: `select 'rs:' || id as id from restock_subscription union all select 'rv:' || id from review union all select 'cr:' || id from consent_record
                 union all select 'sl:' || id from shipping_label order by 1`,
      zakaznici: `select id, email, first_name, last_name, phone, company_name, metadata, deleted_at is not null as smazano from customer order by id`,
      adresy: `select id, customer_id, deleted_at is not null as smazano from customer_address order by id`,
      prihlaseni: `select a.id, p.id as pid from auth_identity a left join provider_identity p on p.auth_identity_id = a.id order by 1, 2`,
    },
  },

  // ── request-reviews ───────────────────────────────────────────────────────
  {
    name: "request-reviews: sledovaná, osobní odběr (EN), nesledovaná +3 dny; reklamace, zrušená, odmítnutá, mimo okno",
    job: "request-reviews",
    tsFile: "request-reviews",
    env: { GOOGLE_PLACE_ID: "ChIJ test/1", GOOGLE_REVIEW_URL: "" },
    fixture: `
      ${store({})}
      insert into product (id, title, handle, status) values ('prod_r', 'Hrnek modrý', 'hrnek-modry', 'published');
      insert into product_variant (id, title, product_id) values ('var_r', 'Modrá', 'prod_r');
      ${ord("o_track", { display: 101, items: [[null, "Balné", null, null, { packaging_fee: true, packaging_variant_id: "var_r" }], ["Hrnek modrý", "Hrnek", "prod_r", "var_r", null]] })}
      ${ord("o_pickup", { display: 102, method: "Osobní odběr v dílně", meta: { locale: "en" }, cc: "de", items: [["Hrnek modrý", "Hrnek", "prod_r", "var_r", { title_en: "Blue mug" }]] })}
      ${shippedFul("o_pickup", "now() - interval '8 days'")}
      ${ord("o_untracked", { display: 103 })} ${shippedFul("o_untracked", "now() - interval '9 days'")}
      ${ord("o_untracked2", { display: 104, first: "", last: "", items: [] })} ${shippedFul("o_untracked2", "now() - interval '11 days'")}
      ${ord("o_claim", { display: 105 })} ${ord("o_never", { display: 106 })} ${ord("o_cancel", { display: 107, status: "canceled" })}
      ${ord("o_opt", { display: 108, email: "Nechci@Example.test" })} ${ord("o_old", { display: 109 })} ${ord("o_nodeliv", { display: 110 })}
      ${shippedFul("o_nodeliv", "now() - interval '11 days'")}
      insert into parcel_tracking (id, order_id, parcel_code, delivered_at, created_at) values
        ('pt_1', 'o_track', 'DR1', now() - interval '8 days', now() - interval '12 days'),
        ('pt_2', 'o_claim', 'DR2', now() - interval '8 days', now() - interval '12 days'),
        ('pt_3', 'o_never', 'DR3', now() - interval '9 days', now() - interval '12 days'),
        ('pt_4', 'o_cancel', 'DR4', now() - interval '9 days', now() - interval '12 days'),
        ('pt_5', 'o_opt', 'DR5', now() - interval '9 days', now() - interval '12 days'),
        ('pt_6', 'o_old', 'DR6', now() - interval '40 days', now() - interval '50 days'),
        ('pt_7', 'o_nodeliv', 'DR7', null, now() - interval '12 days');
      insert into return_request (id, order_id, order_display_id, reason, email, status, items, kind) values
        ('rr_1', 'o_claim', '105', 'Prasklé', 'x@x.test', 'pending', '[]', 'complaint'), ('rr_2', 'o_never', '106', 'Prasklé', 'x@x.test', 'rejected', '[]', 'complaint');
      insert into email_opt_out (id, email, kind) values ('eoo_1', 'nechci@example.test', 'review_request'), ('eoo_2', 'o_track@example.test', 'price_drop');`,
    tables: { notifications },
  },

  // ── reconcile-balance-payments ────────────────────────────────────────────
  {
    name: "reconcile-balance-payments: zaplacený doplatek, zrušená platba, čekající; „neprošla“ s odstupem a bez překrytí",
    job: "reconcile-balance-payments",
    tsFile: "reconcile-balance-payments",
    env: COURSE_ENV,
    // Zaúčtování + událost `made-to-order.balance-paid` (e-mail „payment-received“) dělá v Meduse
    // ověřené oznámení, které Rust volá — mock ho jen potvrdí, proto se ten e-mail nesrovnává.
    ignoreCalls: ["/hooks/payment/"],
    ignoreTemplates: ["payment-received"],
    onceRoutes: ["GET /ext/payments.comgate.cz/v2.0/payment/transId/B-PAID.json"],
    replies: [
      // Zaplacená relace má id Medusy a ComGate vrací `refId` = id relace (jako skutečná platba):
      // Rust zaúčtuje jen relaci, na kterou transakce ukazuje (cesta ověřeného oznámení).
      { ...cg("B-PAID", "PAID"), body: { ...cg("B-PAID", "PAID").body, refId: "payses_paid" } }, { ...cg("B-CANC", "CANCELLED"), body: { ...cg("B-CANC", "CANCELLED").body, paymentErrorReason: "NO_FUNDS" } }, cg("B-PEND", "PENDING"),
      { route: "POST /hooks/payment/pp_comgate_comgate", body: { received: true } },
    ],
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      ${ord("o_b", { display: 201 })} ${ord("o_c", { display: 202, meta: { locale: "en" }, cc: "de" })}
      ${prodOrder("po_1", "o_b", "awaiting_balance")} ${prodOrder("po_2", "o_b", "in_production")} ${prodOrder("po_3", "o_c", "awaiting_balance", { currency_code: "'eur'" })}
      ${cgSession("payses_paid", "B-PAID")} ${cgSession("ps_canc", "B-CANC")} ${cgSession("ps_pend", "B-PEND")} ${cgSession("ps_old", "B-OLD")}
      insert into production_payment_request (id, type, status, amount, raw_amount, currency_code, idempotency_key, production_order_id, payment_session_id, provider_status, updated_at) values
        ('rq_paid', 'balance', 'sent', 1500, '{"value":"1500","precision":20}', 'czk', 'k1', 'po_1', 'payses_paid', null, now() - interval '2 days'),
        ('rq_canc', 'balance', 'pending', 800, '{"value":"800","precision":20}', 'czk', 'k2', 'po_2', 'ps_canc', null, now() - interval '2 days'),
        ('rq_pend', 'deposit', 'pending', 300, '{"value":"300","precision":20}', 'czk', 'k3', 'po_2', 'ps_pend', null, now() - interval '2 days'),
        ('rq_fail', 'balance', 'expired', 52.5, '{"value":"52.5","precision":20}', 'eur', 'k4', 'po_3', 'ps_old', 'CANCELLED', now() - interval '1 hour'),
        ('rq_sup', 'balance', 'expired', 800, '{"value":"800","precision":20}', 'czk', 'k5', 'po_2', 'ps_old', 'EXPIRED', now() - interval '1 hour'),
        ('rq_young', 'balance', 'expired', 800, '{"value":"800","precision":20}', 'czk', 'k6', 'po_1', 'ps_old', 'ERROR', now() - interval '5 minutes'),
        ('rq_nosess', 'balance', 'pending', 800, '{"value":"800","precision":20}', 'czk', 'k7', 'po_1', null, null, now() - interval '2 days');
      update production_payment_request set provider_error_reason = 'platbu zamítla banka' where id = 'rq_fail';`,
    tables: {
      notifications: notifications.replace("from notification", "from notification where idempotency_key not like 'balpaid:%'"),
      zadosti: `select id, status, provider_status, provider_error_reason, paid_at is not null as zaplaceno, last_checked_at is not null as kontrola from production_payment_request order by id`,
      zakazky: `select id, stage, ready_to_ship_at is not null as pripraveno from production_order order by id`,
      // Zaúčtování zaplacené relace (platba + zachycení, stav kolekce) — obě strany nativně.
      platby: `select p.payment_collection_id, p.payment_session_id, p.amount::text as amount, p.provider_id, p.captured_at is not null as zachyceno,
                      (select count(*)::int from capture c where c.payment_id = p.id and c.deleted_at is null) as zachyceni,
                      (select status from payment_collection pc where pc.id = p.payment_collection_id) as kolekce
                 from payment p where p.deleted_at is null order by 1`,
    },
  },

  // ── watch-price-drops ─────────────────────────────────────────────────────
  {
    name: "watch-price-drops: pokles s úplnou historií → e-mail (CZ i EN, odmítnutí), bez historie ne, první snímek, úklid snímků",
    job: "watch-price-drops",
    tsFile: "watch-price-drops",
    fixture: `
      ${store({})}
      insert into product (id, title, handle, status, thumbnail) values ('prod_w', 'Váza zelená', 'vaza-zelena', 'published', 'https://img.test/vaza.jpg'),
        ('prod_x', '  ', 'bez-nazvu', 'published', null);
      insert into product_variant (id, title, product_id) values ('var_drop', 'Velká', 'prod_w'), ('var_new', 'Malá', 'prod_w'), ('var_nohist', 'Střední', 'prod_w'),
        ('var_up', 'Obří', 'prod_w'), ('var_noprice', 'Bez ceny', 'prod_w'), ('var_x', 'Jen varianta', 'prod_x');
      insert into price_set (id) values ('ps_drop'), ('ps_new'), ('ps_nohist'), ('ps_up'), ('ps_x');
      insert into product_variant_price_set (id, variant_id, price_set_id) values
        ('l1', 'var_drop', 'ps_drop'), ('l2', 'var_new', 'ps_new'), ('l3', 'var_nohist', 'ps_nohist'), ('l4', 'var_up', 'ps_up'), ('l5', 'var_x', 'ps_x');
      insert into price (id, price_set_id, currency_code, amount, raw_amount, rules_count) values
        ('p1', 'ps_drop', 'czk', 800, '{"value":"800","precision":20}', 0), ('p2', 'ps_new', 'czk', 300, '{"value":"300","precision":20}', 0),
        ('p3', 'ps_nohist', 'czk', 700, '{"value":"700","precision":20}', 0), ('p4', 'ps_up', 'czk', 650, '{"value":"650","precision":20}', 0),
        ('p5', 'ps_x', 'czk', 90, '{"value":"90","precision":20}', 0);
      insert into customer (id, email, first_name, last_name, metadata) values
        ('cus_a', 'anna@example.test', 'Anna', 'Malá', '{"locale": "en"}'), ('cus_b', 'bara@example.test', null, null, null),
        ('cus_c', 'Cyril@Example.test', 'Cyril', null, null);
      insert into wishlist (id, customer_id, sales_channel_id) values ('wl_a', 'cus_a', 'sc_1'), ('wl_a2', 'cus_a', 'sc_2'), ('wl_b', 'cus_b', 'sc_1'), ('wl_c', 'cus_c', 'sc_1');
      insert into wishlist_item (id, product_variant_id, wishlist_id, created_at) values
        ('wi_1', 'var_drop', 'wl_a', now() - interval '9 days'), ('wi_2', 'var_drop', 'wl_a2', now() - interval '8 days'), ('wi_3', 'var_drop', 'wl_b', now() - interval '7 days'),
        ('wi_4', 'var_drop', 'wl_c', now() - interval '6 days'), ('wi_5', 'var_new', 'wl_b', now() - interval '5 days'), ('wi_6', 'var_nohist', 'wl_b', now() - interval '4 days'),
        ('wi_7', 'var_up', 'wl_b', now() - interval '3 days'), ('wi_8', 'var_noprice', 'wl_b', now() - interval '2 days'), ('wi_9', 'var_x', 'wl_b', now() - interval '1 day');
      insert into email_opt_out (id, email, kind) values ('eoo_1', 'cyril@example.test', 'price_drop');
      insert into variant_price_snapshot (id, variant_id, currency_code, amount, raw_amount, product_title, captured_at) values
        ('vps_drop', 'var_drop', 'czk', 1000, '{"value":"1000","precision":20}', 'Váza', now() - interval '2 days'),
        ('vps_nohist', 'var_nohist', 'czk', 1000, '{"value":"1000","precision":20}', 'Váza', now() - interval '2 days'),
        ('vps_up', 'var_up', 'czk', 500, '{"value":"500","precision":20}', 'Váza', now() - interval '2 days'),
        ('vps_x', 'var_x', 'czk', 120, '{"value":"120","precision":20}', null, now() - interval '2 days'),
        ('vps_gone', 'var_gone', 'czk', 10, '{"value":"10","precision":20}', null, now() - interval '2 days');
      insert into price_history_entry (id, variant_id, currency_code, kind, amount, raw_amount, recorded_on)
        select 'phe_d' || g, 'var_drop', 'czk', 'base', case when g <= 1 then 800 else 1000 end, '{"value":"1","precision":20}',
               to_char((now() at time zone 'Europe/Prague')::date - g, 'YYYY-MM-DD') from generate_series(0, 45) g;
      insert into price_history_entry (id, variant_id, currency_code, kind, amount, raw_amount, recorded_on)
        select 'phe_n' || g, 'var_nohist', 'czk', 'base', case when g <= 1 then 700 else 1000 end, '{"value":"1","precision":20}',
               to_char((now() at time zone 'Europe/Prague')::date - g, 'YYYY-MM-DD') from generate_series(0, 10) g;
      insert into price_history_entry (id, variant_id, currency_code, kind, amount, raw_amount, recorded_on)
        select 'phe_x' || g, 'var_x', 'czk', 'base', case when g <= 1 then 90 else 150 end, '{"value":"1","precision":20}',
               to_char((now() at time zone 'Europe/Prague')::date - g, 'YYYY-MM-DD') from generate_series(0, 40) g;`,
    tables: {
      notifications,
      snimky: `select variant_id, currency_code, amount, raw_amount, product_title from variant_price_snapshot order by variant_id`,
    },
  },

  // Sledování zásilek ČP: veřejné sledování na mocku (TS přes guard, Rust CP_TRACKING_API_URL).
  // Objednávky v DB nejsou — předání jen zaloguje, fáze a upozornění jdou do zvonku.
  {
    name: "watch-parcel-tracking: nové události, nezná, vzdáno, nedostupné, hotové mimo",
    job: "watch-parcel-tracking",
    tsFile: "watch-parcel-tracking",
    env: { CP_TRACKING_API_URL: "{MOCK}/ext/b2c.cpost.cz/services/ParcelHistory/getDataAsJson" },
    fixture: `
      insert into parcel_tracking (id, order_id, carrier, parcel_code, service_code, phase, events, check_count, done, note, last_checked_at, created_at) values
        ('pt_fresh', 'order_x', 'ceska-posta', 'DR1', 'DR', 'label', '[]', 0, false, null, null, now() - interval '1 hour'),
        ('pt_seen', 'order_y', 'ceska-posta', 'DR4', 'NB', 'in_transit',
          '[{"id":"21","text":"Podaná zásilka","date":"2026-11-01","postoffice":"Brno 2","postcode":"60200","source":"cp","seen_at":"2026-11-01T10:00:00.000Z"}]',
          3, false, 'test label', now() - interval '2 hours', now() - interval '3 days'),
        ('pt_old', 'order_z', 'ceska-posta', 'DR2', 'DR', 'label', '[]', 5, false, null, now() - interval '1 hour', now() - interval '31 days'),
        ('pt_down', 'order_w', 'ceska-posta', 'DR3', 'DR', 'label', '[]', 1, false, null, now() - interval '3 hours', now() - interval '2 days'),
        ('pt_done', 'order_v', 'ceska-posta', 'DR5', 'DR', 'delivered', '[]', 9, true, null, now() - interval '9 hours', now() - interval '9 days');
      update parcel_tracking set handed_over_at = now() - interval '2 days' where id = 'pt_seen';`,
    replies: [
      { route: "GET /ext/b2c.cpost.cz/services/ParcelHistory/getDataAsJson", query: "idParcel=DR1", status: 200, body: [{ states: { state: [
        { id: "-M", date: "2026-11-30", text: "Obdrženy údaje k zásilce" },
        { id: "21", date: "2026-12-01", text: "Podaná zásilka", postoffice: "Brno 2", postcode: "60200" },
        { id: "8T", date: "2026-12-02", text: "Chybně směrovaná", postoffice: "Ostrava 30", postcode: "70030" },
      ] } }] },
      { route: "GET /ext/b2c.cpost.cz/services/ParcelHistory/getDataAsJson", query: "idParcel=DR4", status: 200, body: [{ states: { state: [
        { id: "21", date: "2026-11-01", text: "Podaná zásilka", postoffice: "Brno 2", postcode: "60200" },
        { id: "82", date: "2026-11-03", text: "Uložená", postoffice: "Praha 1", postcode: "11000" },
        { id: "8E", date: "2026-11-03", text: "Poškozená", postoffice: "Praha 1", postcode: "11000" },
        { id: "95", date: "2026-11-20", text: "Vrácená", postoffice: "Praha 1", postcode: "11000" },
      ] } }] },
      { route: "GET /ext/b2c.cpost.cz/services/ParcelHistory/getDataAsJson", query: "idParcel=DR2", status: 200, body: [{ states: { state: { id: "-3", date: "", text: "Zásilka tohoto podacího čísla není v evidenci." } } }] },
      { route: "GET /ext/b2c.cpost.cz/services/ParcelHistory/getDataAsJson", query: "idParcel=DR3", status: 503, body: { error: "down" } },
    ],
    tables: {
      sledovani: `select id, order_id, parcel_code, service_code, phase, events, handed_over_at, stored_at, delivered_at, returned_at, last_state_id, last_state_text,
                         last_checked_at, check_count, done, note from parcel_tracking order by id`,
      notifications: `select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status
                         from notification order by idempotency_key, channel`,
    },
  },
  // ── watch-production-deadlines (díl „claims“) ─────────────────────────────
  {
    name: "watch-production-deadlines: prošlý a blízký termín, doplatek 10 a 35 dnů (bez připomínky se neruší)",
    job: "watch-production-deadlines",
    tsFile: "watch-production-deadlines",
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      ${ord("o_d", { display: 301 })}
      ${prodOrder("po_over", "o_d", "in_production", { estimated_completion_at: "now() - interval '2 days'" })}
      ${prodOrder("po_due", "o_d", "confirmed", { estimated_completion_at: "now() + interval '50 hours'" })}
      ${prodOrder("po_far", "o_d", "confirmed", { estimated_completion_at: "now() + interval '20 days'" })}
      ${prodOrder("po_b10", "o_d", "awaiting_balance", { balance_requested_at: "now() - interval '10 days'" })}
      ${prodOrder("po_b35", "o_d", "awaiting_balance", { balance_requested_at: "now() - interval '35 days'" })}
      insert into production_payment_request (id, type, status, amount, raw_amount, currency_code, idempotency_key, production_order_id) values
        ('rq_b35', 'balance', 'pending', 1000, '{"value":"1000","precision":20}', 'czk', 'k35', 'po_b35');`,
    tables: {
      notifications: `select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status
                         from notification order by idempotency_key, channel`,
    },
  },
  {
    name: "watch-production-deadlines: Z6 — doplatek 40 dnů po výzvě i připomínce → zakázka zrušena, záloha ponechána",
    job: "watch-production-deadlines",
    tsFile: "watch-production-deadlines",
    env: { BACKEND_PUBLIC_URL: "https://admin.obchod.test" },
    // Protokol: Rust ho nechá vykreslit obchodu (bajty hlídá pdf-copies-check), Medusa kreslí sama.
    ignoreCalls: ["/api/internal/pdf/render"],
    fixture: `
      ${store({ owner_notification_email: "majitelka@obchod.test" })}
      ${ord("o_z", { display: 302, items: [["Váza na zakázku", "Váza", "prod_z", "var_z", { made_to_order: { specification: "modrá" } }]] })}
      ${prodOrder("po_z6", "o_z", "awaiting_balance", { balance_requested_at: "now() - interval '40 days'", production_start_notified_at: "now() - interval '60 days'",
          line_item_id: "'ordli_o_z_0'", line_title: "'Váza na zakázku'", deposit_amount: 500, agreed_total: 1500, original_total: 1500, line_quantity: 1 })}
      insert into production_payment_request (id, type, status, amount, raw_amount, currency_code, idempotency_key, production_order_id, paid_at, notification_sent_at) values
        ('rq_dep', 'deposit', 'paid', 500, '{"value":"500","precision":20}', 'czk', 'kd', 'po_z6', now() - interval '70 days', null),
        ('rq_bal', 'balance', 'sent', 1000, '{"value":"1000","precision":20}', 'czk', 'kb', 'po_z6', null, now() - interval '20 days');`,
    tables: {
      notifications: `select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status
                         from notification order by idempotency_key, channel`,
      zadosti: `select order_id, order_display_id, email, customer_name, reason, kind, line_items, status, resolution, decision_note, resolution_note, refund_amount, refund_method,
                        protocol_number, channel from return_request order by order_id`,
      zakazky: `select id, stage, cancelled_by, cancellation_phase, cancellation_refund_amount, deposit_refunded, cancelled_at is not null as zruseno from production_order order by id`,
      pozadavky: `select id, status from production_payment_request order by id`,
      objednavky: `select id, status, version, canceled_at is not null as zruseno from "order" order by id`,
    },
  },
]
