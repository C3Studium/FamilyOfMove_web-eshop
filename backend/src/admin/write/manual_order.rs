//! Ruční objednávka (`POST /admin/orders/manual`, rozhodnutí D4 z 10. 12.): objednávka po
//! telefonu nebo záloha, když web nejde.
//!
//! Jde stejnou cestou jako nákup na webu — košík (`/store/carts…` s klíčem webu), položky,
//! adresa, doprava, platba systémovým poskytovatelem a dokončení košíku — takže vznikne
//! skutečná objednávka: číslo, rezervace skladu, fáze, upozornění majitelce. Ruční ceny
//! (`unit_price`, cena dopravy) se zapíšou do košíku jako vlastní cena (`is_custom_price`)
//! těsně před platbou. „Zaplaceno“ = zachycení platby routou adminu (jako tlačítko
//! „Objednávka zaplacena“) → faktura stávající cestou. `notify: false` = zákazník nedostane
//! potvrzení objednávky (`metadata.manual_order.notify`, čte `checkout::effects`).

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use crate::{
    admin::audit::{write_row, Caller},
    auth::context::AuthContext,
    error::ApiError,
    AppState,
};

type Obj = Map<String, Value>;

fn bad(msg: impl Into<String>, field: &str) -> ApiError {
    ApiError::Json(StatusCode::UNPROCESSABLE_ENTITY, json!({ "type": "invalid", "field": field, "message": msg.into() }))
}

#[derive(Debug, PartialEq)]
struct Item {
    variant_id: String,
    quantity: i64,
    unit_price: Option<f64>,
}

#[derive(Debug)]
struct Form {
    email: String,
    first_name: String,
    last_name: String,
    phone: Option<String>,
    address: Option<Obj>,
    items: Vec<Item>,
    method_id: Option<String>,
    shipping_price: f64,
    pay_method: String,
    pay_state: String,
    note: Option<String>,
    notify: bool,
}

fn s<'a>(o: &'a Value, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty())
}

fn kc(v: Option<&Value>, field: &str, what: &str) -> Result<Option<f64>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(v) => {
            let n = v.as_f64().or_else(|| v.as_str().and_then(|x| x.trim().replace(',', ".").replace(' ', "").parse().ok()));
            match n {
                Some(n) if n.is_finite() && n >= 0.0 && n <= 10_000_000.0 => Ok(Some((n * 100.0).round() / 100.0)),
                _ => Err(bad(format!("{what} musí být číslo v Kč (0 nebo víc)."), field)),
            }
        }
    }
}

fn parse(b: &Value) -> Result<Form, ApiError> {
    if !b.is_object() {
        return Err(bad("Tělo požadavku musí být objekt JSON.", ""));
    }
    let c = b.get("customer").filter(|c| c.is_object()).ok_or_else(|| bad("Vyplňte zákazníka (jméno a e-mail).", "customer"))?;
    let email = s(c, "email").map(str::to_lowercase).ok_or_else(|| bad("Vyplňte e-mail zákazníka.", "customer.email"))?;
    let at = email.find('@');
    if email.len() > 200 || email.contains(char::is_whitespace) || !at.is_some_and(|i| i > 0 && email[i + 1..].contains('.') && !email.ends_with('.')) {
        return Err(bad("E-mail zákazníka nevypadá správně.", "customer.email"));
    }
    let name = s(c, "name").ok_or_else(|| bad("Vyplňte jméno zákazníka.", "customer.name"))?;
    if name.chars().count() > 120 {
        return Err(bad("Jméno je moc dlouhé.", "customer.name"));
    }
    let (first_name, last_name) = match name.rsplit_once(' ') {
        Some((f, l)) => (f.trim().to_string(), l.trim().to_string()),
        None => (name.to_string(), String::new()),
    };
    let phone = s(c, "phone").map(str::to_string);
    let address = match c.get("address") {
        None | Some(Value::Null) => None,
        Some(Value::Object(a)) => {
            let mut out = Obj::new();
            for k in ["address_1", "address_2", "city", "postal_code", "company", "country_code"] {
                if let Some(v) = a.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty()) {
                    out.insert(k.into(), json!(if k == "country_code" { v.to_lowercase() } else { v.to_string() }));
                }
            }
            for (k, what) in [("address_1", "ulici a číslo"), ("city", "město"), ("postal_code", "PSČ")] {
                if !out.contains_key(k) {
                    return Err(bad(format!("V adrese chybí {what}."), &format!("customer.address.{k}")));
                }
            }
            Some(out)
        }
        Some(_) => return Err(bad("Adresa musí být objekt.", "customer.address")),
    };
    let raw_items = b.get("items").and_then(Value::as_array).filter(|a| !a.is_empty()).ok_or_else(|| bad("Přidejte aspoň jednu položku.", "items"))?;
    if raw_items.len() > 100 {
        return Err(bad("Moc položek (nejvýš 100).", "items"));
    }
    let mut items = Vec::new();
    for (i, it) in raw_items.iter().enumerate() {
        let f = |k: &str| format!("items.{i}.{k}");
        let variant_id = s(it, "variant_id").ok_or_else(|| bad(format!("Položka {}: vyberte výrobek.", i + 1), &f("variant_id")))?.to_string();
        let quantity = it.get("quantity").and_then(Value::as_f64).filter(|q| q.fract() == 0.0 && *q >= 1.0 && *q <= 1000.0).ok_or_else(|| bad(format!("Položka {}: počet kusů musí být celé číslo 1–1000.", i + 1), &f("quantity")))? as i64;
        let unit_price = kc(it.get("unit_price"), &f("unit_price"), &format!("Položka {}: cena za kus", i + 1))?;
        items.push(Item { variant_id, quantity, unit_price });
    }
    let sh = b.get("shipping").cloned().unwrap_or(json!({}));
    let method_id = s(&sh, "method_id").map(str::to_string);
    let shipping_price = kc(sh.get("price"), "shipping.price", "Cena dopravy")?.unwrap_or(0.0);
    let p = b.get("payment").filter(|p| p.is_object()).ok_or_else(|| bad("Vyberte platbu.", "payment"))?;
    let pay_method = s(p, "method").filter(|m| ["cash", "transfer", "card_terminal"].contains(m)).ok_or_else(|| bad("Platba: hotově, převodem, nebo kartou na terminálu.", "payment.method"))?.to_string();
    let pay_state = s(p, "state").filter(|m| ["paid", "pending"].contains(m)).ok_or_else(|| bad("Platba: zaplaceno, nebo čeká na zaplacení.", "payment.state"))?.to_string();
    let note = match b.get("note") {
        None | Some(Value::Null) => None,
        Some(Value::String(t)) if t.chars().count() <= 2000 => Some(t.trim().to_string()).filter(|t| !t.is_empty()),
        _ => return Err(bad("Poznámka je moc dlouhá (nejvýš 2000 znaků).", "note")),
    };
    let notify = match b.get("notify") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(x)) => *x,
        _ => return Err(bad("„notify“ musí být ano/ne.", "notify")),
    };
    Ok(Form { email, first_name, last_name, phone, address, items, method_id, shipping_price, pay_method, pay_state, note, notify })
}

// ── volání obchodu ───────────────────────────────────────────────────────────

struct Store<'a> {
    state: &'a AppState,
    key: String,
}

impl Store<'_> {
    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, ApiError> {
        let url = format!("http://127.0.0.1:{}{}", self.state.cfg.port, path);
        let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| ApiError::Other(anyhow::anyhow!(e)))?;
        let mut rq = self.state.http.request(m, url).timeout(std::time::Duration::from_secs(60)).header("x-publishable-api-key", &self.key);
        if let Some(b) = body {
            rq = rq.json(&b);
        }
        let r = rq.send().await.map_err(|e| ApiError::Other(anyhow::anyhow!("ruční objednávka: {e}")))?;
        let st = r.status().as_u16();
        let v = r.json::<Value>().await.unwrap_or(Value::Null);
        if !(200..300).contains(&st) {
            let msg = v.get("message").and_then(Value::as_str).unwrap_or("Obchod objednávku nepřijal.").to_string();
            return Err(ApiError::Json(StatusCode::UNPROCESSABLE_ENTITY, json!({ "type": "store", "message": msg, "step": path })));
        }
        Ok(v)
    }
}

async fn admin_call(state: &AppState, who: &Caller, path: &str) -> Result<(u16, Value), ApiError> {
    let url = format!("http://127.0.0.1:{}{}", state.cfg.port, path);
    let mut rq = state.http.post(url).timeout(std::time::Duration::from_secs(60)).json(&json!({}));
    for (k, v) in who.headers() {
        rq = rq.header(k, v);
    }
    let r = rq.send().await.map_err(|e| ApiError::Other(anyhow::anyhow!("ruční objednávka: {e}")))?;
    let st = r.status().as_u16();
    Ok((st, r.json::<Value>().await.unwrap_or(Value::Null)))
}

const METHODS: &[(&str, &str)] = &[("cash", "hotově"), ("transfer", "převodem"), ("card_terminal", "kartou na terminálu")];

pub async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let ctx = req.extensions().get::<AuthContext>().cloned();
    let who = Caller::of(req.headers());
    let body: Value = match axum::body::to_bytes(req.into_body(), 1024 * 1024).await {
        Ok(b) if b.iter().all(u8::is_ascii_whitespace) => json!({}),
        Ok(b) => serde_json::from_slice(&b).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    };
    let r = run(&state, ctx.as_ref(), &who, &body).await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn run(state: &AppState, ctx: Option<&AuthContext>, who: &Caller, body: &Value) -> Result<Value, ApiError> {
    let f = parse(body)?;
    let db = &state.db;
    // Varianty musí existovat (čitelná chyba dřív, než vznikne košík).
    let ids: Vec<String> = f.items.iter().map(|i| i.variant_id.clone()).collect();
    let found: Vec<String> = sqlx::query_scalar("select v.id from product_variant v join product p on p.id = v.product_id and p.deleted_at is null where v.id = any($1) and v.deleted_at is null")
        .bind(&ids)
        .fetch_all(db)
        .await?;
    if let Some((i, it)) = f.items.iter().enumerate().find(|(_, it)| !found.contains(&it.variant_id)) {
        return Err(bad(format!("Položka {}: výrobek {} v obchodě není.", i + 1, it.variant_id), &format!("items.{i}.variant_id")));
    }
    let key: String = sqlx::query_scalar("select token from api_key where type = 'publishable' and revoked_at is null and deleted_at is null order by created_at limit 1")
        .fetch_optional(db)
        .await?
        .ok_or_else(|| ApiError::Other(anyhow::anyhow!("obchod nemá klíč webu (publishable)")))?;
    let country = f.address.as_ref().and_then(|a| a.get("country_code")).and_then(Value::as_str).unwrap_or("cz").to_string();
    let region: String = sqlx::query_scalar("select r.id from region r join region_country rc on rc.region_id = r.id where rc.iso_2 = $1 and r.deleted_at is null limit 1")
        .bind(&country)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| bad(format!("Do země „{country}“ obchod neprodává."), "customer.address.country_code"))?;
    // Doprava: zvolená, jinak osobní odběr.
    let option: Option<(String, String, Option<String>)> = match &f.method_id {
        Some(id) => sqlx::query_as("select id, name, data->>'id' from shipping_option where id = $1 and deleted_at is null").bind(id).fetch_optional(db).await?,
        None => sqlx::query_as("select id, name, data->>'id' from shipping_option where deleted_at is null and (data->>'id' = 'personal-pickup' or provider_id like 'pickup%') order by created_at limit 1").fetch_optional(db).await?,
    };
    let (option_id, option_name, option_kind) = option.ok_or_else(|| bad(if f.method_id.is_some() { "Taková doprava v obchodě není." } else { "Vyberte dopravu (osobní odběr obchod nemá)." }, "shipping.method_id"))?;
    let pickup = option_kind.as_deref() == Some("personal-pickup");
    if option_kind.as_deref() == Some("balikovna") {
        return Err(bad("Balíkovnu ručně zadat nejde — vyberte dopravu na adresu nebo osobní odběr.", "shipping.method_id"));
    }
    if !pickup && f.address.is_none() {
        return Err(bad("Pro doručení vyplňte adresu zákazníka.", "customer.address"));
    }

    let store = Store { state, key };
    let actor_email: Option<String> = match ctx {
        Some(c) => sqlx::query_scalar(r#"select email from "user" where id = $1"#).bind(c.actor_id()).fetch_optional(db).await.ok().flatten(),
        None => None,
    };
    let manual = json!({ "method": f.pay_method, "state": f.pay_state, "note": f.note, "notify": f.notify, "by": actor_email, "at": chrono::Utc::now() });
    let cart = store.call("POST", "/store/carts", Some(json!({ "region_id": region, "email": f.email, "metadata": { "manual_order": manual } }))).await?;
    let cart_id = cart["cart"]["id"].as_str().ok_or_else(|| ApiError::Other(anyhow::anyhow!("košík bez id")))?.to_string();
    for it in &f.items {
        store.call("POST", &format!("/store/carts/{cart_id}/line-items"), Some(json!({ "variant_id": it.variant_id, "quantity": it.quantity }))).await?;
    }
    let mut addr = json!({ "first_name": f.first_name, "last_name": f.last_name, "phone": f.phone, "country_code": country });
    if let Some(a) = &f.address {
        for (k, v) in a {
            addr[k] = v.clone();
        }
    }
    store.call("POST", &format!("/store/carts/{cart_id}"), Some(json!({ "shipping_address": addr, "billing_address": addr }))).await?;
    store.call("POST", &format!("/store/carts/{cart_id}/shipping-methods"), Some(json!({ "option_id": option_id }))).await?;

    // Ruční ceny: vlastní cena položky a doprava podle formuláře (až po posledním přepočtu košíku).
    let mut tx = db.begin().await?;
    for it in f.items.iter().filter(|i| i.unit_price.is_some()) {
        let p = it.unit_price.unwrap_or(0.0);
        sqlx::query("update cart_line_item set unit_price = $3, raw_unit_price = jsonb_build_object('value', $4::text, 'precision', 20), is_custom_price = true, updated_at = now() where cart_id = $1 and variant_id = $2 and deleted_at is null")
            .bind(&cart_id)
            .bind(&it.variant_id)
            .bind(p)
            .bind(crate::body::js_string(&json!(p)))
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("update cart_shipping_method set amount = $2, raw_amount = jsonb_build_object('value', $3::text, 'precision', 20), metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('manual_amount', $2), updated_at = now() where cart_id = $1 and deleted_at is null")
        .bind(&cart_id)
        .bind(f.shipping_price)
        .bind(crate::body::js_string(&json!(f.shipping_price)))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let pc = store.call("POST", "/store/payment-collections", Some(json!({ "cart_id": cart_id }))).await?;
    let pc_id = pc["payment_collection"]["id"].as_str().ok_or_else(|| ApiError::Other(anyhow::anyhow!("platba bez id")))?.to_string();
    // Platba systémovým poskytovatelem přímo (ne přes web): web ji pro objednávku nad 0 Kč
    // nepustí — to je pojistka proti objednávce bez placení, ruční objednávka ji obchází jen tady.
    crate::checkout::payment::create_session(&crate::checkout::ctx(&state.db), &pc_id, crate::checkout::providers::SYSTEM, None, None).await?;
    let done = store.call("POST", &format!("/store/carts/{cart_id}/complete"), Some(json!({}))).await?;
    let order = done.get("order").cloned().filter(|o| o.get("id").is_some()).ok_or_else(|| {
        let msg = done.pointer("/error/message").and_then(Value::as_str).unwrap_or("Objednávku se nepodařilo dokončit.").to_string();
        ApiError::Json(StatusCode::UNPROCESSABLE_ENTITY, json!({ "type": "store", "message": msg, "step": "complete" }))
    })?;
    let order_id = order["id"].as_str().unwrap_or_default().to_string();
    let display = order["display_id"].clone();
    let number = format!("#{}", crate::body::js_string(&display));

    // Zaplaceno: zachytit platbu (faktura stávající cestou).
    let mut captured = false;
    let mut capture_error: Option<String> = None;
    if f.pay_state == "paid" {
        let pid: Option<String> = sqlx::query_scalar(
            "select p.id from payment p join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id and opc.deleted_at is null
              where opc.order_id = $1 and p.deleted_at is null and p.captured_at is null and p.canceled_at is null order by p.created_at limit 1",
        )
        .bind(&order_id)
        .fetch_optional(db)
        .await?;
        match pid {
            Some(pid) => match admin_call(state, who, &format!("/admin/payments/{pid}/capture")).await {
                Ok((st, _)) if (200..300).contains(&st) => captured = true,
                Ok((_, v)) => capture_error = Some(v.get("message").and_then(Value::as_str).unwrap_or("platba se nezapsala").to_string()),
                Err(e) => capture_error = Some(e.to_string()),
            },
            None => capture_error = Some("objednávka nemá platbu k zapsání".into()),
        }
    }
    let total: Option<f64> = sqlx::query_scalar("select (totals->>'current_order_total')::float8 from order_summary where order_id = $1 and deleted_at is null order by version desc limit 1")
        .bind(&order_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    let account: Option<String> = sqlx::query_scalar("select metadata->'merchant_settings'->'legal_facts'->>'bank.account' from store where deleted_at is null order by created_at limit 1")
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .flatten();
    let method_cz = METHODS.iter().find(|(k, _)| *k == f.pay_method).map(|(_, v)| *v).unwrap_or("");
    let payment = json!({
        "method": f.pay_method,
        "state": if captured { "paid" } else { "pending" },
        "label": format!("{method_cz}, {}", if captured { "zaplaceno" } else { "čeká na zaplacení" }),
        "vs": (f.pay_method == "transfer").then(|| crate::body::js_string(&display)),
        "account": if f.pay_method == "transfer" { account.map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
        "capture_error": capture_error,
    });
    let summary = json!({
        "order_id": order_id, "number": number, "email": f.email, "name": format!("{} {}", f.first_name, f.last_name).trim(),
        "items": f.items.iter().map(|i| json!({ "variant_id": i.variant_id, "quantity": i.quantity, "unit_price": i.unit_price })).collect::<Vec<_>>(),
        "shipping": { "method_id": option_id, "name": option_name, "price": f.shipping_price },
        "payment": payment, "note": f.note, "notify": f.notify, "total": total,
    });
    write_row(state, ctx, "manual_order", "order", &order_id, &format!("Objednávka {number}"), None, Some(summary), None, false, None, "POST", "/admin/orders/manual").await;
    Ok(json!({
        "order": { "id": order_id, "display_id": display, "number": number, "total": total, "currency_code": order["currency_code"] },
        "payment": payment,
        "shipping": { "method_id": option_id, "name": option_name, "price": f.shipping_price },
        "notified": f.notify,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok_body() -> Value {
        json!({ "customer": { "email": "Jana@Example.cz", "name": "Jana Nováková" }, "items": [{ "variant_id": "v1", "quantity": 2, "unit_price": "390,50" }],
                "shipping": { "price": 0 }, "payment": { "method": "cash", "state": "paid" }, "notify": false })
    }

    #[test]
    fn parses_phone_order() {
        let f = parse(&ok_body()).unwrap();
        assert_eq!(f.email, "jana@example.cz");
        assert_eq!((f.first_name.as_str(), f.last_name.as_str()), ("Jana", "Nováková"));
        assert_eq!(f.items, vec![Item { variant_id: "v1".into(), quantity: 2, unit_price: Some(390.5) }]);
        assert!(!f.notify);
    }

    #[test]
    fn readable_errors() {
        let msg = |b: Value| match parse(&b) {
            Err(ApiError::Json(st, v)) => (st.as_u16(), v["message"].as_str().unwrap_or("").to_string(), v["field"].as_str().unwrap_or("").to_string()),
            _ => (0, String::new(), String::new()),
        };
        let mut b = ok_body();
        b["items"] = json!([]);
        assert_eq!(msg(b), (422, "Přidejte aspoň jednu položku.".into(), "items".into()));
        let mut b = ok_body();
        b["items"][0]["quantity"] = json!(1.5);
        assert_eq!(msg(b).2, "items.0.quantity");
        let mut b = ok_body();
        b["payment"]["method"] = json!("bitcoin");
        assert_eq!(msg(b).2, "payment.method");
        let mut b = ok_body();
        b["customer"]["email"] = json!("jana@");
        assert_eq!(msg(b).1, "E-mail zákazníka nevypadá správně.");
        let mut b = ok_body();
        b["customer"]["address"] = json!({ "address_1": "Hlavní 1", "city": "Písek" });
        assert_eq!(msg(b), (422, "V adrese chybí PSČ.".into(), "customer.address.postal_code".into()));
    }
}
