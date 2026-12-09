// Scénáře jobů, díl 3: provozní hlídka (`watch-provoz`, `send-provozni-souhrn`).
// Stejný tvar jako scenarios.mjs. Obchod (healthcheck, revalidate, párování) a Resend
// (`/domains`) jsou na mocku: obchod přímo (`STOREFRONT_PUBLIC_URL={MOCK}/ext/obchod.test`),
// Resend přes guard (TS) / `RESEND_API_URL` (Rust). `{MOCK}` jde i do těl odpovědí mocku.

const notifications = `select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status
                         from notification order by idempotency_key, channel, "to"`
const events = `select kind, action, status, actor, ref_type, ref_id, summary, detail
                  from activity_event order by kind, action, summary, detail::text`

const raw = (x) => `'{"value":"${x}","precision":20}'`

// Prostředí hlídky: všechno nastavené, služby na mocku. Co z backend/.env přesáhnout nesmí, je tu prázdné.
const ENV = {
  STOREFRONT_PUBLIC_URL: "{MOCK}/ext/obchod.test",
  MEDUSA_STOREFRONT_URL: "",
  REVALIDATE_SECRET: "reval-check",
  SERVICE_PAIR_SECRET: "pair-check",
  BACKEND_PUBLIC_URL: "https://admin.obchod.test",
  RAILWAY_PRIVATE_DOMAIN: "",
  RESEND_API_KEY: "re_check",
  RESEND_FROM_EMAIL: "Obchod <info@obchod.test>",
  RESEND_FROM: "",
  RESEND_BASE_URL: "",
  RESEND_DOMAIN_ID: "",
}

const OBCHOD = "/ext/obchod.test"
const ok = [
  { route: `GET ${OBCHOD}/api/healthcheck`, body: { status: "ok" } },
  { route: `POST ${OBCHOD}/api/revalidate`, body: { revalidated: true, paths: [] } },
  { route: `GET ${OBCHOD}/api/parovani`, body: { ja: `{MOCK}${OBCHOD}`, backend: "https://admin.obchod.test", revalidace: true } },
  { route: "GET /ext/api.resend.com/domains", body: { data: [{ id: "d_0123456789abcdef", name: "obchod.test", status: "verified" }] } },
]
const s = (route) => ok.find((r) => r.route === route)

// Objednávka: verze 1, sbírka plateb (stav, částka, zachyceno, poskytovatel relace), doprava.
const order = (id, o = {}) => {
  const v = { display: 100, created: "now() - interval '3 days'", status: "pending", meta: null, pc: null, ship: null, ...o }
  let sql = `
    insert into "order" (id, region_id, currency_code, email, status, version, display_id, metadata, created_at, is_draft_order)
      values ('${id}', 'reg_cz', 'czk', '${id}@example.test', '${v.status}', 1, ${v.display}, ${v.meta ? `'${JSON.stringify(v.meta)}'` : "null"}, ${v.created}, false);`
  if (v.pc) {
    const [st, amount, captured, provider] = v.pc
    sql += `
    insert into payment_collection (id, currency_code, amount, raw_amount, captured_amount, raw_captured_amount, status)
      values ('pc_${id}', 'czk', ${amount}, ${raw(amount)}, ${captured}, ${raw(captured)}, '${st}');
    insert into order_payment_collection (id, order_id, payment_collection_id) values ('opc_${id}', '${id}', 'pc_${id}');
    insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, status, payment_collection_id)
      values ('ps_${id}', 'czk', ${amount}, ${raw(amount)}, '${provider}', '{}', 'authorized', 'pc_${id}');`
  }
  if (v.ship) {
    const [name, data] = v.ship
    sql += `
    insert into order_shipping_method (id, name, amount, raw_amount, data) values ('osm_${id}', '${name}', 89, ${raw(89)}, '${JSON.stringify(data)}');
    insert into order_shipping (id, order_id, version, shipping_method_id) values ('os_${id}', '${id}', 1, 'osm_${id}');`
  }
  return sql
}
const stage = (orderId, st) => `insert into merchant_order_state (id, order_id, stage) values ('mos_${orderId}', '${orderId}', '${st}');`
const PO_NUMS = ["agreed_total", "original_total", "surcharge", "deposit_refunded", "cancellation_refund_amount", "deposit_amount", "line_quantity", "line_total", "order_extras_paid", "shipping_total", "packaging_total"]
const prodOrder = (id, orderId) => {
  const cols = { id: `'${id}'`, order_id: `'${orderId}'`, stage: "'in_production'", deposit_percentage: 50, currency_code: "'czk'" }
  for (const n of PO_NUMS) { cols[n] = 0; cols[`raw_${n}`] = raw(0) }
  return `insert into production_order (${Object.keys(cols).join(", ")}) values (${Object.values(cols).join(", ")});`
}

const store = (settings, currencies = [["czk", true], ["eur", false]]) => `
  insert into sales_channel (id, name) values ('sc_1', 'Obchod');
  insert into store (id, name, metadata, default_sales_channel_id) values ('store_check', 'Obchod', '${JSON.stringify({ merchant_settings: settings })}', 'sc_1');
  ${currencies.map(([c, d], i) => `insert into store_currency (id, currency_code, is_default, store_id) values ('stcur_${i}', '${c}', ${d}, 'store_check');`).join("\n")}`
const region = (id, name, cur, countries) => `
  insert into region (id, name, currency_code) values ('${id}', '${name}', '${cur}');
  ${countries.map(([iso2, iso3, num, nm]) => `insert into region_country (iso_2, iso_3, num_code, name, display_name, region_id) values ('${iso2}', '${iso3}', '${num}', '${nm.toUpperCase()}', '${nm}', '${id}')
     on conflict (iso_2) do update set region_id = excluded.region_id, deleted_at = null;`).join("\n")}`

// Zdravý obchod: měny, region, sklad, zařazený výrobek, zaplacená a odeslaná objednávka, deník.
const ZDRAVY = `
  ${store({ dev_notification_email: "dev@obchod.test" })}
  ${region("reg_cz", "Česko", "czk", [["cz", "cze", "203", "Czech Republic"]])}
  insert into stock_location (id, name) values ('sloc_1', 'Dílna');
  insert into inventory_item (id, sku) values ('iitem_1', 'HRNEK-1');
  insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, raw_stocked_quantity) values ('ilev_1', 'iitem_1', 'sloc_1', 3, ${raw(3)});
  insert into product_collection (id, title, handle) values ('pcol_1', 'Hrnky', 'hrnky');
  insert into product (id, title, handle, status, collection_id) values ('prod_ok', 'Hrnek modrý', 'hrnek-modry', 'published', 'pcol_1'),
    ('prod_draft', 'Koncept', 'koncept', 'draft', null);
  insert into product_sales_channel (id, product_id, sales_channel_id) values ('prodsc_1', 'prod_ok', 'sc_1');
  ${order("order_sent", { display: 90, pc: ["completed", 1290, 1290, "pp_comgate_comgate"], meta: { idoklad_invoice_id: 77 }, ship: ["Česká pošta – Balík Do ruky", { service_code: "DR" }] })}
  ${stage("order_sent", "shipped")}
  insert into activity_event (id, kind, action, status, actor, summary, created_at) values
    ('ae_ok1', 'platba', 'capture', 'ok', 'systém', 'zachyceno', now() - interval '1 hour');`

// Rozbitý obchod: každá kontrola kromě deníku má co hlásit.
const ROZBITY = `
  ${store({ dev_notification_email: "dev@obchod.test" }, [["czk", true], ["eur", false], ["usd", false]])}
  ${region("reg_cz", "Česko", "czk", [["cz", "cze", "203", "Czech Republic"]])}
  ${region("reg_pl", "Polsko", "pln", [["pl", "pol", "616", "Poland"], ["sk", "svk", "703", "Slovakia"]])}
  ${region("reg_prazdny", "Prázdný", "huf", [])}
  insert into stock_location (id, name) values ('sloc_1', 'Dílna');
  insert into inventory_item (id, sku) values ('iitem_1', 'HRNEK-1'), ('iitem_2', 'BEZ-UROVNE'), ('iitem_3', null);
  insert into inventory_level (id, inventory_item_id, location_id, stocked_quantity, raw_stocked_quantity) values ('ilev_1', 'iitem_1', 'sloc_1', 3, ${raw(3)});
  insert into product_collection (id, title, handle, deleted_at) values ('pcol_1', 'Hrnky', 'hrnky', null), ('pcol_smazana', 'Stará', 'stara', now());
  insert into product_category (id, name, handle, mpath, is_active, is_internal, metadata) values
    ('pcat_off', 'Vypnutá', 'vypnuta', 'pcat_off', false, false, null),
    ('pcat_ok', 'Mísy', 'misy', 'pcat_ok', true, false, '{"collection_id":"pcol_1"}'),
    ('pcat_gone', 'Smazaná', 'smazana', 'pcat_gone', true, false, null);
  update product_category set deleted_at = now() where id = 'pcat_gone';
  insert into product (id, title, handle, status, collection_id) values
    ('prod_bad', 'Mísa bez kanálu', 'misa', 'published', null),
    ('prod_gone_col', 'Talíř', 'talir', 'published', 'pcol_smazana'),
    ('prod_cat', 'Miska', 'miska', 'published', null);
  insert into product_sales_channel (id, product_id, sales_channel_id) values ('prodsc_2', 'prod_gone_col', 'sc_1'), ('prodsc_3', 'prod_cat', 'sc_1');
  insert into product_category_product (product_id, product_category_id) values ('prod_bad', 'pcat_off'), ('prod_cat', 'pcat_ok'), ('prod_cat', 'pcat_gone');
  ${order("order_auth", { display: 101, created: "now() - interval '3 hours'", pc: ["authorized", 1290.5, 0, "pp_comgate_comgate"] })}
  ${order("order_dob", { display: 102, created: "now() - interval '3 hours'", pc: ["authorized", 990, 0, "pp_dobirka_ceska-posta"] })}
  ${order("order_cancel", { display: 103, status: "canceled", created: "now() - interval '3 hours'", pc: ["authorized", 500, 0, "pp_comgate_comgate"] })}
  ${order("order_nodoc", { display: 104, created: "now() - interval '1 hour'", pc: ["completed", 500, 500, "pp_comgate_comgate"] })}
  ${order("order_err", { display: 105, created: "now() - interval '1 hour'", meta: { idoklad_invoice_error: "HTTP 500 od iDokladu", idoklad_balance_invoice_error: { code: 1 } } })}
  ${order("order_lezi", { display: 106, pc: ["completed", 800, 800, "pp_comgate_comgate"], meta: { idoklad_invoice_id: 1 }, ship: ["Česká pošta – Balík Do ruky", { service_code: "DR", personal_pickup: true }] })}
  ${order("order_nove", { display: 107, created: "now() - interval '4 days'", pc: ["completed", 800, 800, "pp_comgate_comgate"], meta: { idoklad_invoice_id: 2 }, ship: ["Balíkovna", {}] })}
  ${stage("order_nove", "received")}
  ${order("order_prace", { display: 108, created: "now() - interval '4 days'", pc: ["completed", 800, 800, "pp_comgate_comgate"], meta: { idoklad_invoice_id: 3 }, ship: ["Balíkovna", {}] })}
  ${stage("order_prace", "working")}
  ${order("order_zak", { display: 109, created: "now() - interval '4 days'", pc: ["completed", 800, 800, "pp_comgate_comgate"], meta: { idoklad_invoice_id: 4 }, ship: ["Balíkovna", {}] })}
  ${prodOrder("po_1", "order_zak")}
  ${order("order_odber", { display: 110, created: "now() - interval '4 days'", pc: ["completed", 800, 800, "pp_osobni-odber_pickup"], meta: { idoklad_invoice_id: 5 }, ship: ["Osobní odběr v dílně", {}] })}
  insert into notification (id, "to", channel, template, status, created_at) values
    ('noti_f1', 'jana@example.test', 'email', 'order-placed', 'failure', now() - interval '2 hours'),
    ('noti_f2', 'petr@example.test', 'email', null, 'failure', now() - interval '3 hours'),
    ('noti_f3', 'stary@example.test', 'email', 'x', 'failure', now() - interval '30 hours');
  insert into notification (id, "to", channel, template, status, created_at)
    select 'noti_d' || g, 'z' || g || '@example.test', 'email', 'order-placed', 'success', now() from generate_series(1, 83) g;
  insert into activity_event (id, kind, action, status, actor, summary, created_at) values
    ('ae_ok1', 'platba', 'capture', 'ok', 'systém', 'zachyceno', now() - interval '1 hour');`

const ROZBITE_SLUZBY = [
  { route: `GET ${OBCHOD}/api/healthcheck`, status: 503, type: "text/plain", body: "údržba" },
  { route: `POST ${OBCHOD}/api/revalidate`, status: 401, body: { message: "Unauthorized" } },
  { route: `GET ${OBCHOD}/api/parovani`, body: { ja: "https://jiny.test", backend: "https://jinde.test", revalidace: false } },
  { route: "GET /ext/api.resend.com/domains", body: { data: [{ id: "d_1", name: "jina.test", status: "verified" }, { id: "d_2" }] } },
]

const watch = (name, fixture, replies, env = {}) => ({
  name: `watch-provoz: ${name}`,
  job: "watch-provoz",
  tsFile: "watch-provoz",
  fixture,
  replies,
  env: { ...ENV, ...env },
  tables: { notifications, events },
})
const souhrn = (name, fixture, replies, env = {}) => ({
  name: `send-provozni-souhrn: ${name}`,
  job: "send-provozni-souhrn",
  tsFile: "send-provozni-souhrn",
  fixture,
  replies,
  env: { ...ENV, ...env },
  tables: { notifications, events },
})

// Deník za den (různé druhy, chyby s důvodem, odkazy), fronta alarmů a staré řádky k úklidu.
const DENIK = `
  insert into activity_event (id, kind, action, status, actor, ref_type, ref_id, summary, detail, created_at) values
    ('ae_d1', 'admin', 'POST /admin/products/:id', 'ok', 'user_1', null, null, null, null, now() - interval '2 hours'),
    ('ae_d2', 'admin', 'POST /admin/products/:id', 'ok', 'user_1', null, null, null, null, now() - interval '3 hours'),
    ('ae_d3', 'admin', 'DELETE /admin/products/:id', 'ok', 'user_1', null, null, null, null, now() - interval '4 hours'),
    ('ae_d4', 'admin', 'POST /admin/orders/:id', 'ok', 'user_1', null, null, null, null, now() - interval '5 hours'),
    ('ae_d5', 'admin', 'POST /admin/stock', 'ok', 'user_1', null, null, null, null, now() - interval '6 hours'),
    ('ae_d6', 'web', 'GET /cz/obchod', 'chyba', null, null, null, 'odpověď 500', '{"chyba":"odpověď 500"}', now() - interval '7 hours'),
    ('ae_d7', 'faktura', 'idoklad:issue', 'chyba', 'systém', 'order', 'order_x', 'iDoklad neodpověděl', '{"stav":503}', now() - interval '8 hours'),
    ('ae_d8', 'zkouska', 'neco', 'ok', null, null, null, null, null, now() - interval '9 hours'),
    ('ae_d9', 'Beta', 'neco', 'ok', null, null, null, null, null, now() - interval '10 hours'),
    ('ae_d10', 'email', 'order-placed', 'chyba', 'systém', null, null, 'limit', '{"chyba":{"kod":429}}', now() - interval '11 hours'),
    ('ae_d11', 'uloha', 'job:watch-provoz', 'ok', 'systém', null, null, null, null, now() - interval '12 hours'),
    ('ae_old1', 'uloha', 'job:x', 'ok', 'systém', null, null, 'před 2 dny', null, now() - interval '2 days'),
    ('ae_old2', 'uloha', 'job:x', 'ok', 'systém', null, null, 'před 31 dny', null, now() - interval '31 days'),
    ('ae_old3', 'web', 'GET /', 'chyba', null, null, null, 'před 40 dny', null, now() - interval '40 days');
  insert into activity_event (id, kind, action, status, actor, summary, detail, created_at) values
    ('ae_q1', 'alarm', 'alarm:ve-fronte', 'chyba', 'systém', 'Nefunguje: Platby', '{"klic":"mn:a","titulek":"Nefunguje: Platby — ComGate","popis":"Co selhalo: Platby"}', now() - interval '90 minutes'),
    ('ae_q2', 'alarm', 'alarm:ve-fronte', 'chyba', 'systém', 'Nefunguje: Platby', '{"klic":"mn:a","titulek":"Nefunguje: Platby — ComGate","popis":"Co selhalo: Platby znovu"}', now() - interval '30 minutes'),
    ('ae_q3', 'alarm', 'alarm:souhrn-odeslan', 'ok', 'systém', 'souhrn chyb', '{"do":"2000-01-01T00:00:00.000Z"}', now() - interval '3 hours');`

export const scenarios3 = [
  watch("všechno v pořádku → žádný alarm", ZDRAVY, ok),
  watch("každá kontrola hlásí chybu → alarmy do fronty", ROZBITY, ROZBITE_SLUZBY),
  watch("nic nenastavené, prázdný deník", store({ dev_notification_email: "dev@obchod.test" }, []), [], {
    STOREFRONT_PUBLIC_URL: "", REVALIDATE_SECRET: "", SERVICE_PAIR_SECRET: "", RESEND_API_KEY: "",
  }),
  watch("obchod nedostupný, doména v Resendu neověřená", ZDRAVY,
    [{ route: "GET /ext/api.resend.com/domains", body: { data: [{ id: "d_1", name: "obchod.test", status: "pending" }] } }],
    { STOREFRONT_PUBLIC_URL: "http://127.0.0.1:9/obchod/" }),
  watch("Resend odmítá klíč, párování nečitelné, obnova 404", ZDRAVY, [
    s(`GET ${OBCHOD}/api/healthcheck`),
    { route: `POST ${OBCHOD}/api/revalidate`, status: 404, type: "text/html", body: "<h1>Not found</h1>" },
    { route: `GET ${OBCHOD}/api/parovani`, type: "text/html", body: "<html>WordPress</html>" },
    { route: "GET /ext/api.resend.com/domains", status: 401, body: { message: "API key is invalid" } },
  ]),
  watch("jiný účet Resend, obchod čte ze soukromé sítě jiné služby, párování 401", ZDRAVY, [
    s(`GET ${OBCHOD}/api/healthcheck`), s(`POST ${OBCHOD}/api/revalidate`), s("GET /ext/api.resend.com/domains"),
    { route: `GET ${OBCHOD}/api/parovani`, status: 401, body: { message: "bad secret" } },
  ], { RESEND_DOMAIN_ID: "d_produkce_999" }),
  watch("soukromá síť Railway jiné služby → nesoulad; Resend v sandboxu", ZDRAVY, [
    s(`GET ${OBCHOD}/api/healthcheck`), s(`POST ${OBCHOD}/api/revalidate`),
    { route: `GET ${OBCHOD}/api/parovani`, body: { ja: `{MOCK}${OBCHOD}`, backend: "http://backend.railway.internal:9000", revalidace: true } },
  ], { RESEND_BASE_URL: "http://127.0.0.1:9/resend", RAILWAY_PRIVATE_DOMAIN: "jiny.railway.internal" }),
  watch("soukromá síť Railway bez RAILWAY_PRIVATE_DOMAIN → v pořádku", ZDRAVY, [
    s(`GET ${OBCHOD}/api/healthcheck`), s(`POST ${OBCHOD}/api/revalidate`), s("GET /ext/api.resend.com/domains"),
    { route: `GET ${OBCHOD}/api/parovani`, body: { ja: `{MOCK}${OBCHOD}`, backend: "http://Backend.railway.internal:9000" } },
  ]),
  souhrn("rozbitý obchod + fronta + deník za den, úklid starých záznamů", `${ROZBITY}${DENIK}`, ROZBITE_SLUZBY),
  souhrn("všechno funguje, prázdná fronta", ZDRAVY, ok),
  souhrn("bez vývojářské adresy → nic", `${ZDRAVY.replace("dev@obchod.test", "")}${DENIK}`, ok),
]
