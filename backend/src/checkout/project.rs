//! Pravidla projektu kolem placení a dokončení košíku:
//!
//! - země doručení (`lib/delivery-countries.ts` `requireDeliveryCountry`),
//! - chybějící úrovně skladu před dokončením (`lib/require-stockable-cart.ts`),
//! - doběrečné (`lib/dobirka-fee.ts` `syncDobirkaFeeForCart`, `dobirkaFeeCompletionProblem`),
//! - systémová platba jen za 0 Kč (`lib/zero-payment-guard.ts`),
//! - háček `completeCartWorkflow.hooks.validate` (`workflows/hooks/validate-dobirka.ts`).

use serde_json::{json, Map, Value};
use sqlx::PgPool;

use super::{dbx, payment, providers};
use crate::{
    cart::{
        model,
        project::{self as cp, truthy_js},
    },
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
    provoz::Ctx,
};

type Obj = Map<String, Value>;

const CZ_ONLY: &str = "Doručujeme pouze v České republice. Pokud nakupujete ze zahraničí, zvolte českou doručovací adresu, Balíkovnu nebo osobní odběr v provozovně.";
const REGION_OFF: &str = "Nákup v této části obchodu je dočasně vypnutý. Přepněte prosím obchod na Česko — doručujeme na adresy v České republice, do Balíkovny i k osobnímu odběru v provozovně.";
const OTHER_COUNTRY: &str = "Na adresu v této zemi nedoručujeme. Zvolte prosím doručovací adresu v zemi, kam zboží posíláme.";

fn region_off(meta: Option<&Value>) -> bool {
    matches!(meta.and_then(|m| m.get("sales_disabled")), Some(Value::Bool(true))) || meta.and_then(|m| m.get("sales_disabled")).and_then(Value::as_str) == Some("true")
}

/// `refusalForCart` — `None` = smí se platit / dokončit.
pub async fn delivery_refusal(pool: &PgPool, cart_id: &str) -> ApiResult<Option<String>> {
    let Some(row) = sqlx::query(
        "select r.metadata as region_metadata, a.country_code from cart c left join region r on r.id = c.region_id
           left join cart_address a on a.id = c.shipping_address_id where c.id = $1 and c.deleted_at is null",
    )
    .bind(cart_id)
    .fetch_optional(pool)
    .await?
    else {
        return Ok(None);
    };
    let m = row_json(&row);
    if region_off(m.get("region_metadata")) {
        return Ok(Some(REGION_OFF.into()));
    }
    let country = m.get("country_code").and_then(Value::as_str).unwrap_or("").to_lowercase();
    if country.is_empty() {
        return Ok(None);
    }
    let regions = sqlx::query("select r.metadata, rc.iso_2 from region r left join region_country rc on rc.region_id = r.id where r.deleted_at is null")
        .fetch_all(pool)
        .await?;
    let mut enabled: Vec<String> = Vec::new();
    for r in regions.iter().map(row_json) {
        if region_off(r.get("metadata")) {
            continue;
        }
        if let Some(c) = r.get("iso_2").and_then(Value::as_str) {
            enabled.push(c.to_lowercase());
        }
    }
    enabled.sort();
    enabled.dedup();
    if enabled.contains(&country) {
        return Ok(None);
    }
    Ok(Some(if enabled.len() == 1 && enabled[0] == "cz" { CZ_ONLY } else { OTHER_COUNTRY }.into()))
}

/// `requireStockableCart` — kusům se skladem bez úrovně na jediném skladu doplní nulu.
pub async fn fill_inventory_levels(pool: &PgPool, cart_id: &str) -> ApiResult<()> {
    let items: Vec<String> = sqlx::query_scalar(
        "select distinct l.inventory_item_id from cart_line_item i join product_variant v on v.id = i.variant_id and v.deleted_at is null and v.manage_inventory
           join product_variant_inventory_item l on l.variant_id = v.id and l.deleted_at is null
          where i.cart_id = $1 and i.deleted_at is null",
    )
    .bind(cart_id)
    .fetch_all(pool)
    .await?;
    if items.is_empty() {
        return Ok(());
    }
    let locs: Vec<String> = sqlx::query_scalar("select id from stock_location where deleted_at is null limit 5").fetch_all(pool).await?;
    if locs.len() != 1 {
        return Ok(());
    }
    let have: Vec<String> = sqlx::query_scalar("select inventory_item_id from inventory_level where inventory_item_id = any($1) and location_id = $2 and deleted_at is null")
        .bind(&items)
        .bind(&locs[0])
        .fetch_all(pool)
        .await?;
    let missing: Vec<&String> = items.iter().filter(|i| !have.contains(i)).collect();
    for inv in &missing {
        let mut x = Obj::new();
        x.insert("id".into(), json!(ids::entity_id("ilev")));
        x.insert("inventory_item_id".into(), json!(inv));
        x.insert("location_id".into(), json!(locs[0]));
        for k in ["stocked_quantity", "reserved_quantity", "incoming_quantity"] {
            dbx::money(&mut x, k, &crate::cart::bn::Bn::ZERO);
        }
        dbx::insert(pool, "inventory_level", &x).await?;
    }
    if !missing.is_empty() {
        tracing::warn!(
            "[sklad] Košík {cart_id}: {} kusům chyběla úroveň zásoby, doplnil jsem nulu, aby šel dokončit.",
            missing.len()
        );
    }
    Ok(())
}

/// Nastavení obchodu (`getMerchantSetting`) s výchozími hodnotami.
async fn setting(pool: &PgPool, key: &str) -> ApiResult<Value> {
    let raw: Option<Value> = sqlx::query_scalar("select metadata->'merchant_settings' from store where deleted_at is null order by created_at limit 1")
        .fetch_optional(pool)
        .await?
        .flatten();
    let v = raw.as_ref().and_then(|m| m.get(key)).cloned();
    Ok(match key {
        "dobirka_fee_czk" => v.filter(|x| x.as_f64().is_some_and(|n| (0.0..=2000.0).contains(&n))).unwrap_or(json!(39)),
        "dobirka_enabled" => v.filter(Value::is_boolean).unwrap_or(json!(true)),
        _ => v.unwrap_or(Value::Null),
    })
}

pub async fn dobirka_fee_czk(pool: &PgPool) -> ApiResult<f64> {
    Ok(setting(pool, "dobirka_fee_czk").await?.as_f64().unwrap_or(39.0))
}

fn num(v: Option<&Value>) -> f64 {
    crate::provoz::customer_email::to_number(v)
}

/// `syncDobirkaFeeForCart` — položka doběrečného podle zvolené platby. Vrací, jestli se něco změnilo.
pub async fn sync_dobirka_fee(ctx: &Ctx, cart_id: &str, provider_id: &str) -> ApiResult<bool> {
    let Some(g) = model::load(&ctx.db, cart_id).await? else { return Ok(false) };
    let fee = if provider_id == providers::DOBIRKA { dobirka_fee_czk(&ctx.db).await? } else { 0.0 };
    let applies = provider_id == providers::DOBIRKA && g.str("currency_code").unwrap_or("").eq_ignore_ascii_case("czk") && fee > 0.0;
    let fee_lines: Vec<&Obj> = g.items.iter().map(|l| &l.row).filter(|r| cp::is_dobirka_fee_line(r)).collect();
    let mut remove: Vec<String> = Vec::new();
    let mut update: Option<String> = None;
    let mut add = false;
    if !applies {
        remove = fee_lines.iter().filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string)).collect();
    } else {
        let mut it = fee_lines.iter();
        match it.next() {
            None => add = true,
            Some(kept) => {
                let price_ok = (num(kept.get("unit_price")) - fee).abs() < 0.005;
                let qty_ok = num(kept.get("quantity")) == 1.0;
                if !(price_ok && qty_ok) {
                    update = kept.get("id").and_then(Value::as_str).map(str::to_string);
                }
            }
        }
        remove.extend(it.filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string)));
    }
    let mut changed = false;
    if !remove.is_empty() {
        crate::cart::flows::hard_delete_items(&ctx.db, &remove).await?;
        changed = true;
    }
    let price = crate::cart::bn::Bn::from_f64(fee);
    if let Some(id) = update {
        let mut ch = Obj::new();
        dbx::money(&mut ch, "unit_price", &price);
        ch.insert("quantity".into(), json!(1));
        dbx::update(&ctx.db, "cart_line_item", &id, &ch).await?;
        changed = true;
    }
    if add {
        let mut x = Obj::new();
        x.insert("id".into(), json!(ids::entity_id("cali")));
        x.insert("cart_id".into(), json!(cart_id));
        x.insert("title".into(), json!("Doběrečné"));
        x.insert("quantity".into(), json!(1));
        dbx::money(&mut x, "unit_price", &price);
        x.insert("is_custom_price".into(), json!(true));
        x.insert("is_discountable".into(), json!(false));
        x.insert("requires_shipping".into(), json!(false));
        x.insert("is_tax_inclusive".into(), json!(false));
        x.insert("is_giftcard".into(), json!(false));
        x.insert("metadata".into(), json!({ "dobirka_fee": true }));
        dbx::insert(&ctx.db, "cart_line_item", &x).await?;
        changed = true;
    }
    if changed {
        payment::refresh_collection_for_cart(ctx, cart_id).await?;
    }
    Ok(changed)
}

/// `requireZeroAmountForSystemProvider` → `Some(odpověď 400)` když se nesmí.
pub async fn zero_guard(pool: &PgPool, pc_id: &str, provider_id: &str) -> ApiResult<Option<ApiError>> {
    if !provider_id.starts_with(providers::SYSTEM) {
        return Ok(None);
    }
    let amount = payment::collection(pool, pc_id).await?.map(|pc| payment::bn(&pc, "amount").to_f64());
    match amount {
        Some(a) if a.abs() < 0.005 => Ok(None),
        _ => Ok(Some(ApiError::Json(
            axum::http::StatusCode::BAD_REQUEST,
            json!({ "type": "not_allowed", "message": "Bez platby lze odeslat jen objednávku za 0 Kč. Zvolte prosím platbu kartou." }),
        ))),
    }
}

// ── háček validate ──────────────────────────────────────────────────────────────

pub fn fold(s: &str) -> String {
    // NFD + bez diakritiky pro české znaky (stačí pro názvy doprav).
    s.chars()
        .map(|c| match c {
            'á' | 'Á' => 'a',
            'č' | 'Č' => 'c',
            'ď' | 'Ď' => 'd',
            'é' | 'É' | 'ě' | 'Ě' => 'e',
            'í' | 'Í' => 'i',
            'ň' | 'Ň' => 'n',
            'ó' | 'Ó' => 'o',
            'ř' | 'Ř' => 'r',
            'š' | 'Š' => 's',
            'ť' | 'Ť' => 't',
            'ú' | 'Ú' | 'ů' | 'Ů' => 'u',
            'ý' | 'Ý' => 'y',
            'ž' | 'Ž' => 'z',
            c => c,
        })
        .collect::<String>()
        .to_lowercase()
}

fn data_str(m: &Obj, k: &str) -> String {
    m.get("data").and_then(|d| d.get(k)).map(crate::body::js_string).filter(|s| s != "undefined" && s != "null").unwrap_or_default()
}

/// `isPersonalPickupOrder` nad dopravami (s `provider_id` volby).
pub fn is_personal_pickup(methods: &[(Obj, String)]) -> bool {
    methods.iter().any(|(m, provider)| {
        let code = data_str(m, "service_code");
        if !code.is_empty() && code != "PICKUP" {
            return false;
        }
        if m.get("data").and_then(|d| d.get("personal_pickup")) == Some(&Value::Bool(true)) || code == "PICKUP" {
            return true;
        }
        let name = fold(m.get("name").and_then(Value::as_str).unwrap_or(""));
        provider.contains("pickup") || name.contains("osobni") || name.contains("odber")
    })
}

pub fn is_balikovna_pickup(m: &Obj) -> bool {
    let id = data_str(m, "id");
    if id == "balikovna" {
        return true;
    }
    if id == "balikovna-address" {
        return false;
    }
    let name = fold(m.get("name").and_then(Value::as_str).unwrap_or(""));
    name.contains("balikovna") && !name.contains("adres")
}

fn shipping_class(meta: Option<&Value>) -> String {
    let stored = meta.and_then(|m| m.get("shipping_class")).and_then(Value::as_str).unwrap_or("");
    if ["male", "velke", "poukaz"].contains(&stored) {
        return stored.to_string();
    }
    if cp::is_gift_voucher_product(meta) || cp::is_custom_amount_voucher(meta) {
        "poukaz".into()
    } else {
        "male".into()
    }
}

/// `giftVoucherSetupProblem`.
fn voucher_setup_problem(product_meta: Option<&Value>, item_meta: Option<&Value>, unit_price: Option<f64>, currency: Option<&str>) -> Option<String> {
    if !cp::is_gift_voucher_product(product_meta) {
        return None;
    }
    let kind = item_meta.and_then(|m| m.get("gift_voucher_kind")).and_then(Value::as_str);
    if !matches!(kind, Some("electronic" | "physical")) {
        return Some("Dárkový poukaz ještě není nastavený — v košíku zvolte prosím jeho podobu (elektronický, nebo vytištěný).".into());
    }
    let email = item_meta.and_then(|m| m.get("gift_voucher_recipient_email")).map(crate::body::js_string).unwrap_or_default();
    let email = email.trim();
    if !email.is_empty() && email != "undefined" && email != "null" && !valid_email(email) {
        return Some("E-mail obdarovaného nevypadá správně — opravte ho prosím v košíku, nebo ho nechte prázdný.".into());
    }
    if !cp::is_custom_amount_voucher(product_meta) {
        return None;
    }
    if cp::voucher_amount_pending(item_meta) {
        return Some("Dárkový poukaz ještě nemá zvolenou hodnotu — zadejte ji prosím v košíku.".into());
    }
    match cp::validate_voucher_amount(item_meta.and_then(|m| m.get("voucher_amount")), &cp::voucher_config(product_meta), currency) {
        Err(m) => Some(m),
        Ok(a) if unit_price.is_some_and(|p| p != a as f64) => Some("Cena poukazu nesouhlasí se zvolenou hodnotou. Nastavte ho prosím v košíku znovu.".into()),
        Ok(_) => None,
    }
}

/// `isValidVoucherEmail`: `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`.
fn valid_email(e: &str) -> bool {
    let Some((a, b)) = e.split_once('@') else { return false };
    let ok = |x: &str| !x.is_empty() && !x.chars().any(|c| c.is_whitespace() || c == '@');
    ok(a) && b.rsplit_once('.').is_some_and(|(d, t)| ok(d) && ok(t))
}

fn na(msg: &str) -> ApiError {
    ApiError::NotAllowed(msg.to_string())
}

/// `completeCartWorkflow.hooks.validate` (validate-dobirka.ts).
pub async fn validate_complete(pool: &PgPool, cart_id: &str) -> ApiResult<()> {
    let Some(g) = model::load(pool, cart_id).await? else { return Ok(()) };
    let currency = g.str("currency_code").map(str::to_string);
    let pids: Vec<String> = g.items.iter().filter_map(|l| l.str("product_id").map(str::to_string)).collect();
    let prods = sqlx::query("select id, title, metadata from product where id = any($1) and deleted_at is null").bind(&pids).fetch_all(pool).await?;
    let pmeta: std::collections::HashMap<String, Obj> = prods.iter().map(row_json).map(|m| (m["id"].as_str().unwrap_or("").to_string(), m)).collect();
    let meta_of = |l: &crate::cart::model::Line| l.str("product_id").and_then(|p| pmeta.get(p)).and_then(|p| p.get("metadata")).filter(|v| !v.is_null()).cloned();
    for l in &g.items {
        let unit = l.row.get("unit_price").and_then(Value::as_f64);
        if let Some(p) = voucher_setup_problem(meta_of(l).as_ref(), l.row.get("metadata"), unit, currency.as_deref()) {
            return Err(ApiError::NotAllowed(p));
        }
    }
    let mut methods: Vec<(Obj, String)> = Vec::new();
    for m in &g.methods {
        let provider: Option<String> = match m.str("shipping_option_id") {
            Some(id) => sqlx::query_scalar("select provider_id from shipping_option where id = $1").bind(id).fetch_optional(pool).await?.flatten(),
            None => None,
        };
        methods.push((m.row.clone(), provider.unwrap_or_default()));
    }
    let pickup = is_personal_pickup(&methods);
    let has_por = g.items.iter().any(|l| meta_of(l).is_some_and(|m| cp::is_price_on_request(Some(&m))));
    if has_por && !methods.is_empty() && !pickup {
        return Err(na("U výrobku s cenou po domluvě zvolte prosím osobní odběr — poštovné domluvíme spolu s cenou a pošleme ho v e-mailu k zaplacení."));
    }
    let fragile = g.items.iter().any(|l| meta_of(l).and_then(|m| m.get("fragile").cloned()).is_some_and(|v| truthy_js(&v)));
    if fragile && !pickup && methods.iter().any(|(m, _)| data_str(m, "id") == "balikovna") {
        return Err(na("Křehký výrobek nejde poslat do výdejního místa ani BOXu Balíkovny — zvolte prosím Balíkovnu na adresu, Českou poštu nebo osobní odběr."));
    }
    let goods: Vec<&crate::cart::model::Line> = g
        .items
        .iter()
        .filter(|l| l.str("product_id").is_some_and(|p| pmeta.contains_key(p)))
        .filter(|l| {
            let md = l.row.get("metadata");
            !md.and_then(|m| m.get("packaging_fee")).is_some_and(truthy_js) && !md.and_then(|m| m.get("dobirka_fee")).is_some_and(truthy_js)
        })
        .collect();
    let ids: Vec<String> = methods.iter().map(|(m, _)| data_str(m, "id")).collect();
    if ids.iter().any(|i| i == "balikovna") && goods.iter().any(|l| shipping_class(meta_of(l).as_ref()) == "velke") {
        return Err(na("Velký výrobek se do výdejního místa ani BOXu Balíkovny nevejde — zvolte prosím Balíkovnu na adresu, Českou poštu nebo osobní odběr."));
    }
    if ids.iter().any(|i| i == "cp-letter") && goods.iter().any(|l| shipping_class(meta_of(l).as_ref()) != "poukaz") {
        return Err(na("Dopisem jde poslat jen dárkový poukaz — pro výrobky zvolte prosím jinou dopravu."));
    }
    let sessions = match model::payment_collection_id(pool, cart_id).await? {
        Some(pc) => payment::sessions(pool, &pc).await?,
        None => vec![],
    };
    let active = |p: &str| sessions.iter().any(|s| s.get("provider_id").and_then(Value::as_str) == Some(p) && s.get("status").and_then(Value::as_str) != Some("canceled"));
    let uses_dobirka = active(providers::DOBIRKA);
    let pay_later = uses_dobirka || active(providers::PICKUP) || active("pp_pickup_pickup");
    let non_fee_products: Vec<String> = g
        .items
        .iter()
        .filter(|l| !cp::is_dobirka_fee_line(&l.row))
        .filter_map(|l| l.str("product_id").map(str::to_string))
        .collect();
    if pay_later && products_have_mto(pool, &non_fee_products).await? {
        return Err(na("U zakázky je záloha povinná a platí se předem kartou. Osobní odběr i dobírka zálohu nepokryjí — zvolte prosím platbu kartou (u osobního odběru pak zbytek doplatíte při vyzvednutí)."));
    }
    let fee = if uses_dobirka { dobirka_fee_czk(pool).await? } else { 0.0 };
    let fee_lines: Vec<&Obj> = g.items.iter().map(|l| &l.row).filter(|r| cp::is_dobirka_fee_line(r)).collect();
    if !uses_dobirka {
        if !fee_lines.is_empty() {
            return Err(na("Košík obsahuje doběrečné, ale platba dobírkou není zvolená. Vraťte se prosím o krok zpět a zvolte způsob platby znovu."));
        }
        return Ok(());
    }
    if fee_lines.len() > 1 || fee_lines.iter().any(|r| num(r.get("quantity")) != 1.0) {
        return Err(na("Doběrečné je v košíku vícekrát. Vraťte se prosím o krok zpět a zvolte způsob platby znovu."));
    }
    if currency.as_deref().unwrap_or("").eq_ignore_ascii_case("czk") && fee > 0.0 && fee_lines.is_empty() {
        return Err(na("K platbě na dobírku patří doběrečné, které v košíku chybí. Vraťte se prosím o krok zpět a zvolte způsob platby znovu."));
    }
    if setting(pool, "dobirka_enabled").await? == json!(false) {
        return Err(na("Dobírka je teď dočasně nedostupná. Zvolte prosím platbu kartou nebo jiný způsob platby."));
    }
    let country = g.shipping_address.as_ref().and_then(|a| a.get("country_code")).and_then(Value::as_str).unwrap_or("").to_lowercase();
    if country != "cz" {
        return Err(na("Dobírka funguje jen pro doručení v rámci České republiky. Zvolte prosím platbu kartou."));
    }
    if !methods.iter().any(|(_, p)| p.starts_with("ceska-posta-fulfillment")) {
        return Err(na("Dobírka jde jen s dopravou Českou poštou. Zvolte prosím platbu kartou, nebo změňte dopravu."));
    }
    if methods.iter().any(|(m, _)| data_str(m, "service_code").to_uppercase() == "NB" || is_balikovna_pickup(m)) {
        return Err(ApiError::NotAllowed(crate::checkout::project::DOBIRKA_PICKUP_POINT_MESSAGE.into()));
    }
    if ids.iter().any(|i| i == "cp-letter") {
        return Err(na("Poukaz poslaný dopisem nejde zaplatit na dobírku — zvolte prosím platbu předem."));
    }
    if g.items.iter().any(|l| matches!(l.row.get("metadata").and_then(|m| m.get("gift_voucher_kind")).and_then(Value::as_str), Some("electronic" | "physical"))) {
        return Err(na("Dárkový poukaz se na dobírku neposílá — platí se předem, jinak by do převzetí zásilky nebyl platný. Zvolte prosím platbu kartou."));
    }
    let mut uniq = non_fee_products.clone();
    uniq.sort();
    uniq.dedup();
    if uniq.is_empty() {
        return Ok(());
    }
    let rows = sqlx::query(
        "select p.id, p.title, p.metadata, exists(select 1 from product_category_product pcp join product_category c on c.id = pcp.product_category_id
                 where pcp.product_id = p.id and c.handle = 'zakazkova-vyroba' and c.deleted_at is null) as mto_cat
           from product p where p.id = any($1) and p.deleted_at is null",
    )
    .bind(&uniq)
    .fetch_all(pool)
    .await?;
    // Pořadí jako `query.graph` (podle id) — názvy ve zprávě.
    let mut blocked: Vec<(String, String)> = Vec::new();
    for r in rows.iter().map(row_json) {
        let meta = r.get("metadata").filter(|v| !v.is_null());
        let cod_off = meta.and_then(|m| m.get("cod_allowed")) == Some(&Value::Bool(false));
        let mto = meta.and_then(|m| m.get("made_to_order")).is_some_and(truthy_js);
        if cod_off || mto || cp::is_gift_voucher_product(meta) || r.get("mto_cat") == Some(&Value::Bool(true)) {
            blocked.push((r["id"].as_str().unwrap_or("").to_string(), r["title"].as_str().unwrap_or("").to_string()));
        }
    }
    if !blocked.is_empty() {
        blocked.sort();
        let names: Vec<String> = blocked.iter().map(|(_, t)| format!("„{t}\"")).collect();
        return Err(ApiError::NotAllowed(format!("{} nelze poslat na dobírku. Zvolte prosím platbu kartou.", names.join(", "))));
    }
    Ok(())
}

pub const DOBIRKA_PICKUP_POINT_MESSAGE: &str =
    "Na výdejní místo Balíkovny posíláme jen s platbou předem kartou — dobírka jde jen při doručení na adresu. Zvolte prosím platbu kartou, nebo doručení na adresu.";

/// `productsHaveMadeToOrder` — aspoň jeden výrobek se zapnutým výrobním profilem.
pub async fn products_have_mto(pool: &PgPool, ids: &[String]) -> ApiResult<bool> {
    if ids.is_empty() {
        return Ok(false);
    }
    Ok(sqlx::query_scalar("select exists(select 1 from product_production_profile where product_id = any($1) and enabled and deleted_at is null)")
        .bind(ids)
        .fetch_one(pool)
        .await?)
}
