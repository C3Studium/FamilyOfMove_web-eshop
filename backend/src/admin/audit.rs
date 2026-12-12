//! Historie obchodu pro Studio (Historie → E-shop; plán „Studio sides and history“, 10. 12.).
//!
//! - vrstva `zapis` nad zápisy adminu: každý úspěšný POST/DELETE = řádek `shop_audit`
//!   (kdo, kdy, co, stav před a po). Stav se čte stejnými GET routami, jaké používá Studio,
//!   s přihlášením volajícího — žádný druhý popis tabulek, jen projekce polí, která se dají vrátit;
//! - `GET /admin/audit` — seznam, nejnovější první, filtry jako u aktivit;
//! - `POST /admin/audit/{id}/restore` — zapíše stav „před“ zpět běžnou zápisovou routou
//!   (stejná kontrola, obnova obchodu i nový řádek historie). Jen výrobek, varianta a cena,
//!   kategorie, texty a slevy; když se věc mezitím změnila, 409 a nic se nezapíše.
//!   Objednávky, platby a sklad jsou jen záznam (e-maily, peníze a pohyby skladu nejdou „odestát“).

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{header, HeaderMap, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{auth::context::AuthContext, error::ApiError, AppState};

pub const RESTORE_HEADER: &str = "x-audit-restore";
const CHANGED: &str = "Mezitím se to změnilo — otevřete a upravte ručně.";

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/audit", get(list)).route("/admin/audit/{id}/restore", post(restore))
}

// ── kam se dívat ─────────────────────────────────────────────────────────────

/// Kde stav věci číst a kam ho vrátit.
#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    Product(String),
    Variant(String, String),
    Variants(String),
    Category(String),
    Texts,
    Promotion(String),
    Sale(String),
}

impl Target {
    fn to_json(&self) -> Value {
        match self {
            Target::Product(id) => json!({ "kind": "product", "id": id }),
            Target::Variant(p, v) => json!({ "kind": "variant", "product_id": p, "id": v }),
            Target::Variants(p) => json!({ "kind": "variants", "product_id": p }),
            Target::Category(id) => json!({ "kind": "category", "id": id }),
            Target::Texts => json!({ "kind": "texts" }),
            Target::Promotion(id) => json!({ "kind": "promotion", "id": id }),
            Target::Sale(p) => json!({ "kind": "sale", "product_id": p }),
        }
    }
    fn from_json(v: &Value) -> Option<Target> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        Some(match v.get("kind")?.as_str()? {
            "product" => Target::Product(s("id")?),
            "variant" => Target::Variant(s("product_id")?, s("id")?),
            "variants" => Target::Variants(s("product_id")?),
            "category" => Target::Category(s("id")?),
            "texts" => Target::Texts,
            "promotion" => Target::Promotion(s("id")?),
            "sale" => Target::Sale(s("product_id")?),
            _ => return None,
        })
    }
}

/// Co zápis je: entita pro Studio, akce, id a (u vratných) kde je stav.
#[derive(Debug, PartialEq)]
pub struct Kind {
    pub entity: &'static str,
    pub action: String,
    pub id: String,
    pub target: Option<Target>,
}

/// Zápisy, které se nezapisují: čtení přes POST, náhledy, samotná historie a záloha,
/// ruční objednávka (zapíše si řádek sama), nahrávání souborů.
fn skip(path: &str) -> bool {
    const SKIP: &[&str] = &[
        "/admin/audit", "/admin/export", "/admin/orders/manual", "/admin/workbench/vyprodej-preview", "/admin/workbench/zkusebni-emaily",
        "/admin/uploads", "/admin/notifications", "/admin/operations/provoz",
    ];
    SKIP.iter().any(|p| path == *p || path.starts_with(&format!("{p}/"))) || path.contains("/preview") || path.ends_with("/query")
}

pub fn classify(method: &Method, path: &str) -> Option<Kind> {
    if !matches!(*method, Method::POST | Method::PUT | Method::PATCH | Method::DELETE) || skip(path) {
        return None;
    }
    let seg: Vec<&str> = path.trim_matches('/').split('/').collect();
    if seg.first() != Some(&"admin") {
        return None;
    }
    let del = *method == Method::DELETE;
    let k = |entity: &'static str, action: &str, id: &str, target: Option<Target>| Some(Kind { entity, action: action.to_string(), id: id.to_string(), target });
    let upd = if del { "delete" } else { "update" };
    match &seg[1..] {
        ["products"] => k("product", "create", "", None),
        ["products", id] => k("product", upd, id, (!del).then(|| Target::Product(id.to_string()))),
        ["products", pid, "variants", "batch"] => k("variant", "batch", pid, Some(Target::Variants(pid.to_string()))),
        ["products", pid, "variants"] => k("variant", "create", pid, None),
        ["products", pid, "variants", vid] => k("variant", upd, vid, (!del).then(|| Target::Variant(pid.to_string(), vid.to_string()))),
        ["products", pid, ..] => k("product", "update", pid, None),
        ["workbench", "products", id, "flags"] => k("product", "flags", id, Some(Target::Product(id.to_string()))),
        ["workbench", "products", id, "sale"] => k("discount", if del { "sale.delete" } else { "sale" }, id, Some(Target::Sale(id.to_string()))),
        ["workbench", "products", id, ..] => k("product", "update", id, None),
        ["product-categories"] => k("category", "create", "", None),
        ["product-categories", id] => k("category", upd, id, (!del).then(|| Target::Category(id.to_string()))),
        ["product-categories", id, ..] => k("category", "update", id, None),
        ["collections", rest @ ..] => k("category", if rest.is_empty() { "create" } else { upd }, rest.first().copied().unwrap_or(""), None),
        ["texty"] => k("text", "update", "texty", Some(Target::Texts)),
        ["promotions"] => k("discount", "create", "", None),
        ["promotions", id] => k("discount", upd, id, (!del).then(|| Target::Promotion(id.to_string()))),
        ["promotions", id, ..] | ["campaigns", id, ..] | ["price-lists", id, ..] => k("discount", upd, id, None),
        ["campaigns"] | ["price-lists"] => k("discount", "create", "", None),
        ["workbench", "vyprodeje", rest @ ..] => k("discount", if rest.is_empty() { "create" } else { upd }, rest.first().copied().unwrap_or(""), None),
        ["inventory-items", rest @ ..] | ["stock-locations", rest @ ..] | ["reservations", rest @ ..] => k("stock", upd, rest.first().copied().unwrap_or(""), None),
        ["workbench", "inventory", ..] => k("stock", "update", "", None),
        ["payments", id, ..] | ["payment-collections", id, ..] | ["refund-reasons", id, ..] => k("payment", seg.last().copied().unwrap_or(upd), id, None),
        ["orders", id, ..] | ["merchant-orders", id, ..] | ["order-edits", id, ..] | ["returns", id, ..] | ["claims", id, ..] | ["exchanges", id, ..] => {
            k("order", &if seg.len() > 3 { seg[3..].join(".") } else { upd.to_string() }, id, None)
        }
        ["made-to-order", "orders", id, ..] => k("order", "made_to_order", id, None),
        ["shipping-labels", ..] | ["fulfillments", ..] => k("order", "shipping_label", seg.get(2).copied().unwrap_or(""), None),
        ["customers", rest @ ..] => k("customer", upd, rest.first().copied().unwrap_or(""), None),
        ["gift-vouchers", rest @ ..] => k("voucher", upd, rest.first().copied().unwrap_or(""), None),
        _ => k("settings", upd, seg.get(2).copied().unwrap_or(""), None),
    }
}

// ── volání sebe sama (stejné routy, stejné přihlášení) ──────────────────────

#[derive(Clone, Default)]
pub struct Caller {
    authorization: Option<String>,
    cookie: Option<String>,
}

impl Caller {
    pub fn of(h: &HeaderMap) -> Caller {
        let s = |n: header::HeaderName| h.get(n).and_then(|v| v.to_str().ok()).map(str::to_string);
        Caller { authorization: s(header::AUTHORIZATION), cookie: s(header::COOKIE) }
    }
    /// Hlavičky přihlášení pro volání sebe sama.
    pub fn headers(&self) -> Vec<(&'static str, String)> {
        let mut h = Vec::new();
        if let Some(a) = &self.authorization {
            h.push(("authorization", a.clone()));
        }
        if let Some(c) = &self.cookie {
            h.push(("cookie", c.clone()));
        }
        h
    }
}

async fn call(state: &AppState, who: &Caller, method: &str, path: &str, body: Option<&Value>, restore_of: Option<i64>) -> Result<(u16, Value), ApiError> {
    let url = format!("http://127.0.0.1:{}{}", state.cfg.port, path);
    let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| ApiError::Other(anyhow::anyhow!(e)))?;
    let mut rq = state.http.request(m, url).timeout(std::time::Duration::from_secs(30));
    if let Some(a) = &who.authorization {
        rq = rq.header("authorization", a);
    }
    if let Some(c) = &who.cookie {
        rq = rq.header("cookie", c);
    }
    if let Some(id) = restore_of {
        rq = rq.header(RESTORE_HEADER, id.to_string());
    }
    if let Some(b) = body {
        rq = rq.json(b);
    }
    let r = rq.send().await.map_err(|e| ApiError::Other(anyhow::anyhow!("historie: {e}")))?;
    let st = r.status().as_u16();
    let v = r.json::<Value>().await.unwrap_or(Value::Null);
    Ok((st, v))
}

/// Čísla vždy jako desetinná (420 a 420.0 jsou stejná cena).
fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => n.as_f64().map(|f| json!(f)).unwrap_or_else(|| v.clone()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(m) => Value::Object(m.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        _ => v.clone(),
    }
}

fn pick(src: &Value, keys: &[&str]) -> Value {
    let mut m = Map::new();
    for k in keys {
        m.insert((*k).to_string(), norm(src.get(*k).unwrap_or(&Value::Null)));
    }
    Value::Object(m)
}

/// Základní ceny varianty (bez ceníků a pravidel), seřazené podle měny.
fn base_prices(v: &Value) -> Value {
    let mut p: Vec<Value> = v
        .get("prices")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|p| p.get("price_list_id").is_none_or(Value::is_null) && p.get("rules").is_none_or(|r| r.as_object().is_none_or(Map::is_empty)))
                .map(|p| json!({ "currency_code": p["currency_code"], "amount": norm(&p["amount"]) }))
                .collect()
        })
        .unwrap_or_default();
    p.sort_by(|a, b| a["currency_code"].as_str().cmp(&b["currency_code"].as_str()));
    Value::Array(p)
}

const PRODUCT_KEYS: &[&str] = &["title", "subtitle", "description", "handle", "status", "discountable", "thumbnail", "collection_id", "metadata"];
const VARIANT_KEYS: &[&str] = &["title", "sku", "manage_inventory", "allow_backorder"];
const CATEGORY_KEYS: &[&str] = &["name", "handle", "description", "is_active", "is_internal", "parent_category_id"];

fn variant_view(v: &Value) -> Value {
    let mut o = pick(v, VARIANT_KEYS);
    o["prices"] = base_prices(v);
    o
}

/// Stav věci teď (projekce polí, která se dají vrátit) + čitelný název.
async fn snapshot(state: &AppState, who: &Caller, t: &Target) -> Option<(Value, String)> {
    let get = |p: String| async move { call(state, who, "GET", &p, None, None).await.ok().filter(|(st, _)| *st == 200).map(|(_, v)| v) };
    match t {
        Target::Product(id) => {
            let v = get(format!("/admin/products/{id}?fields=id,title,subtitle,description,handle,status,discountable,thumbnail,collection_id,metadata,*categories")).await?;
            let p = &v["product"];
            let mut o = pick(p, PRODUCT_KEYS);
            let mut cats: Vec<String> = p["categories"].as_array().map(|a| a.iter().filter_map(|c| c["id"].as_str().map(str::to_string)).collect()).unwrap_or_default();
            cats.sort();
            o["categories"] = json!(cats);
            Some((o, p["title"].as_str().unwrap_or(id).to_string()))
        }
        Target::Variant(pid, vid) => {
            let v = get(format!("/admin/products/{pid}/variants/{vid}?fields=id,title,sku,manage_inventory,allow_backorder,*prices,product.title")).await?;
            let var = &v["variant"];
            let title = product_title(state, pid).await;
            Some((variant_view(var), format!("{title} · {}", var["title"].as_str().unwrap_or(vid))))
        }
        Target::Variants(pid) => {
            let v = get(format!("/admin/products/{pid}?fields=id,title,*variants,*variants.prices")).await?;
            let p = &v["product"];
            let mut vars = Map::new();
            for var in p["variants"].as_array().into_iter().flatten() {
                if let Some(id) = var["id"].as_str() {
                    vars.insert(id.to_string(), variant_view(var));
                }
            }
            Some((json!({ "variants": vars }), p["title"].as_str().unwrap_or(pid).to_string()))
        }
        Target::Category(id) => {
            let v = get(format!("/admin/product-categories/{id}")).await?;
            let c = &v["product_category"];
            Some((pick(c, CATEGORY_KEYS), c["name"].as_str().unwrap_or(id).to_string()))
        }
        Target::Texts => {
            let v = get("/admin/texty".into()).await?;
            Some((json!({ "texty": norm(&v["ulozene"]), "vypnute": norm(&v["vypnute"]) }), "Texty obchodu".into()))
        }
        Target::Promotion(id) => {
            let v = get(format!("/admin/promotions/{id}")).await?;
            let p = &v["promotion"];
            Some((pick(p, &["code", "status", "is_automatic"]), format!("Slevový kód {}", p["code"].as_str().unwrap_or(id))))
        }
        Target::Sale(pid) => {
            let v = get(format!("/admin/workbench/products/{pid}/sale")).await?;
            let s = &v["sale"];
            let o = if s.is_null() { json!({ "sale": null }) } else { json!({ "sale": pick(s, &["percent", "status", "starts_at", "ends_at"]) }) };
            Some((o, format!("Sleva · {}", product_title(state, pid).await)))
        }
    }
}

async fn product_title(state: &AppState, id: &str) -> String {
    sqlx::query_scalar::<_, String>("select title from product where id = $1").bind(id).fetch_optional(&state.db).await.ok().flatten().unwrap_or_else(|| id.to_string())
}

/// Zápis, který vrátí `before` (podle toho, jak věc vypadá teď).
fn restore_request(t: &Target, before: &Value, current: &Value) -> Option<(&'static str, String, Option<Value>)> {
    match t {
        Target::Product(id) => {
            let mut b = before.as_object()?.clone();
            // `metadata` se slučuje: klíče, které přibyly, se smažou prázdným textem.
            let mut meta = before.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
            for k in current.get("metadata").and_then(Value::as_object).into_iter().flat_map(|m| m.keys()) {
                meta.entry(k.clone()).or_insert(json!(""));
            }
            b.insert("metadata".into(), Value::Object(meta));
            let cats: Vec<Value> = before["categories"].as_array().cloned().unwrap_or_default().into_iter().map(|id| json!({ "id": id })).collect();
            b.insert("categories".into(), Value::Array(cats));
            b.retain(|_, v| !v.is_null());
            for k in ["subtitle", "description", "thumbnail", "collection_id"] {
                b.entry(k.to_string()).or_insert(Value::Null);
            }
            Some(("POST", format!("/admin/products/{id}"), Some(Value::Object(b))))
        }
        Target::Variant(pid, vid) => Some(("POST", format!("/admin/products/{pid}/variants/{vid}"), Some(variant_body(before)))),
        Target::Variants(pid) => {
            let b = before["variants"].as_object()?;
            let c = current["variants"].as_object()?;
            // Jen úprava týchž variant; přidané nebo smazané varianty se tudy nevrací.
            if b.keys().collect::<Vec<_>>() != c.keys().collect::<Vec<_>>() {
                return None;
            }
            let update: Vec<Value> = b.iter().filter(|(id, v)| c.get(*id) != Some(*v)).map(|(id, v)| { let mut x = variant_body(v); x["id"] = json!(id); x }).collect();
            Some(("POST", format!("/admin/products/{pid}/variants/batch"), Some(json!({ "update": update }))))
        }
        Target::Category(id) => Some(("POST", format!("/admin/product-categories/{id}"), Some(before.clone()))),
        Target::Texts => {
            // Uložené texty a vypnuté věty se slučují: co přibylo, se vrátí na výchozí ("" / false).
            let fill = |key: &str, empty: Value| {
                let mut m = before.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
                for k in current.get(key).and_then(Value::as_object).into_iter().flat_map(|c| c.keys()) {
                    m.entry(k.clone()).or_insert(empty.clone());
                }
                Value::Object(m)
            };
            Some(("POST", "/admin/texty".into(), Some(json!({ "texty": fill("texty", json!("")), "vypnute": fill("vypnute", json!(false)) }))))
        }
        Target::Promotion(id) => Some(("POST", format!("/admin/promotions/{id}"), Some(before.clone()))),
        Target::Sale(pid) => match &before["sale"] {
            Value::Null => Some(("DELETE", format!("/admin/workbench/products/{pid}/sale"), None)),
            s => Some((
                "POST",
                format!("/admin/workbench/products/{pid}/sale"),
                Some(json!({ "percent": s["percent"], "starts_at": s["starts_at"], "ends_at": s["ends_at"], "enabled": s["status"] == "active" })),
            )),
        },
    }
}

fn variant_body(v: &Value) -> Value {
    let mut b = v.as_object().cloned().unwrap_or_default();
    b.retain(|k, x| k == "prices" || !x.is_null());
    Value::Object(b)
}

/// U varianty: změnily se jen ceny → „price“.
fn refine_entity(kind: &Kind, before: &Option<Value>, after: &Option<Value>) -> &'static str {
    if let (Some(Target::Variant(..)), Some(b), Some(a)) = (&kind.target, before, after) {
        let strip = |v: &Value| { let mut o = v.clone(); if let Some(m) = o.as_object_mut() { m.remove("prices"); } o };
        if strip(b) == strip(a) && b["prices"] != a["prices"] {
            return "price";
        }
    }
    kind.entity
}

// ── vrstva ───────────────────────────────────────────────────────────────────

/// Kdo: `user:<id>` + jméno (nebo e-mail) správce.
async fn actor(state: &AppState, ctx: Option<&AuthContext>) -> (String, String) {
    let Some(c) = ctx.filter(|c| !c.actor_id().is_empty()) else { return (String::new(), "neznámý".into()) };
    let id = c.actor_id().to_string();
    let name: Option<String> = sqlx::query_scalar(r#"select coalesce(nullif(trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), ''), email) from "user" where id = $1"#)
        .bind(&id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
    (format!("{}:{id}", if c.actor_type().is_empty() { "user" } else { c.actor_type() }), name.unwrap_or_else(|| "správce obchodu".into()))
}

/// Řádek historie (chyba se jen zaloguje — historie nesmí shodit zápis).
#[allow(clippy::too_many_arguments)]
pub async fn write_row(state: &AppState, ctx: Option<&AuthContext>, action: &str, entity: &str, entity_id: &str, title: &str, before: Option<Value>, after: Option<Value>, target: Option<Value>, restorable: bool, restored_from: Option<i64>, method: &str, path: &str) {
    let (actor_id, actor_name) = actor(state, ctx).await;
    if let Err(e) = sqlx::query(
        "insert into shop_audit (actor_id, actor_name, action, entity, entity_id, title, before, after, target, restorable, restored_from, method, path)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
    )
    .bind(actor_id)
    .bind(actor_name)
    .bind(action)
    .bind(entity)
    .bind(entity_id)
    .bind(title)
    .bind(before)
    .bind(after)
    .bind(target)
    .bind(restorable)
    .bind(restored_from)
    .bind(method)
    .bind(path)
    .execute(&state.db)
    .await
    {
        tracing::warn!("historie obchodu: {action} {entity} {entity_id}: {e}");
    }
}

/// Čitelný název zapsané věci bez snímku (objednávka, vytvořený výrobek, sklad…).
async fn plain_title(state: &AppState, kind: &Kind, response: &Value) -> String {
    let one = |sql: &'static str, id: String| async move { sqlx::query_scalar::<_, String>(sql).bind(id).fetch_optional(&state.db).await.ok().flatten() };
    let created = |k: &str| response.get(k).and_then(|o| o.get("title").or_else(|| o.get("name")).or_else(|| o.get("code"))).and_then(Value::as_str).map(str::to_string);
    let t = match kind.entity {
        "order" if !kind.id.is_empty() => one(r#"select 'Objednávka #' || display_id from "order" where id = $1"#, kind.id.clone()).await,
        "product" if !kind.id.is_empty() => one("select title from product where id = $1", kind.id.clone()).await,
        "product" => created("product"),
        "variant" => one("select title from product where id = $1", kind.id.clone()).await.or_else(|| created("variant")),
        "category" => created("product_category").or(created("collection")),
        "discount" => created("promotion").or(created("price_list")).or(created("campaign")),
        _ => None,
    };
    t.unwrap_or_else(|| match kind.entity {
        "stock" => "Sklad".into(),
        "settings" => "Nastavení obchodu".into(),
        "customer" => "Zákazník".into(),
        "voucher" => "Dárkový poukaz".into(),
        _ => kind.id.clone(),
    })
}

/// Tělo zápisu do historie: bez hesel a tokenů, velké soubory zkrácené.
fn clean_body(v: Value) -> Value {
    match v {
        Value::Object(m) => Value::Object(
            m.into_iter()
                .map(|(k, v)| {
                    let l = k.to_lowercase();
                    if l.contains("password") || l.contains("token") || l.contains("secret") {
                        (k, json!("•••"))
                    } else {
                        (k, clean_body(v))
                    }
                })
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.into_iter().map(clean_body).collect()),
        Value::String(s) if s.len() > 2000 => Value::String(format!("{}…", &s[..s.char_indices().nth(500).map(|(i, _)| i).unwrap_or(s.len())])),
        v => v,
    }
}

pub async fn zapis(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let Some(kind) = classify(req.method(), req.uri().path()) else { return next.run(req).await };
    let method = req.method().as_str().to_string();
    let path = req.uri().path().to_string();
    let who = Caller::of(req.headers());
    let restore_of: Option<i64> = req.headers().get(RESTORE_HEADER).and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
    let ctx = req.extensions().get::<AuthContext>().cloned();
    let before = match &kind.target {
        Some(t) => snapshot(&state, &who, t).await,
        None => None,
    };
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 64 * 1024 * 1024).await.unwrap_or_default();
    let res = next.run(Request::from_parts(parts, Body::from(bytes.clone()))).await;
    if !res.status().is_success() {
        return res;
    }
    // Odpověď se přečte (id a název nové věci) a vrátí beze změny.
    let (rparts, rbody) = res.into_parts();
    let rbytes = axum::body::to_bytes(rbody, 64 * 1024 * 1024).await.unwrap_or_default();
    let response: Value = serde_json::from_slice(&rbytes).unwrap_or(Value::Null);
    let after = match &kind.target {
        Some(t) => snapshot(&state, &who, t).await,
        None => None,
    };
    let request_body = serde_json::from_slice::<Value>(&bytes).ok().map(clean_body);
    let (bv, av) = (before.as_ref().map(|b| b.0.clone()), after.as_ref().map(|a| a.0.clone()));
    let title = after.as_ref().or(before.as_ref()).map(|x| x.1.clone()).unwrap_or_default();
    let title = if title.is_empty() { plain_title(&state, &kind, &response).await } else { title };
    let entity = refine_entity(&kind, &bv, &av);
    let restorable = kind.target.is_some() && bv.is_some() && av.is_some() && bv != av;
    let entity_id = if kind.id.is_empty() {
        ["product", "product_category", "promotion", "price_list", "collection", "campaign", "variant"]
            .iter()
            .find_map(|k| response.get(*k).and_then(|o| o.get("id")).and_then(Value::as_str))
            .unwrap_or("")
            .to_string()
    } else {
        kind.id.clone()
    };
    let (action, after_v) = match (&kind.target, restore_of) {
        (_, Some(_)) => ("restore".to_string(), av),
        (Some(_), None) => (kind.action.clone(), av),
        (None, None) => (kind.action.clone(), request_body),
    };
    let target = kind.target.as_ref().map(Target::to_json);
    write_row(&state, ctx.as_ref(), &action, entity, &entity_id, &title, bv, after_v, target, restorable, restore_of, &method, &path).await;
    Response::from_parts(rparts, Body::from(rbytes))
}

// ── seznam ───────────────────────────────────────────────────────────────────

fn bound(v: Option<&String>, end: bool) -> Result<Option<String>, ApiError> {
    let Some(v) = v.map(|s| s.trim()).filter(|s| !s.is_empty()) else { return Ok(None) };
    if let Ok(d) = chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d") {
        let d = if end { d.succ_opt().unwrap_or(d) } else { d };
        return Ok(Some(format!("{d} 00:00:00 Europe/Prague")));
    }
    chrono::DateTime::parse_from_rfc3339(v).map(|t| Some(t.to_rfc3339())).map_err(|_| ApiError::Invalid(format!("Neplatné datum „{v}“ (čekám RRRR-MM-DD).")))
}

pub fn label(action: &str, entity: &str) -> String {
    match (action, entity) {
        ("restore", _) => "Vráceno zpět".into(),
        ("export", _) => "Stažena záloha".into(),
        ("manual_order", _) => "Ruční objednávka".into(),
        ("create", "product") => "Výrobek přidán".into(),
        ("update", "product") => "Výrobek upraven".into(),
        ("delete", "product") => "Výrobek smazán".into(),
        ("flags", _) => "Nastavení výrobku".into(),
        ("update", "price") => "Cena změněna".into(),
        ("update", "variant") | ("batch", _) => "Varianty upraveny".into(),
        ("create", "variant") => "Varianta přidána".into(),
        ("delete", "variant") => "Varianta smazána".into(),
        ("create", "category") => "Kategorie přidána".into(),
        ("update", "category") => "Kategorie upravena".into(),
        ("delete", "category") => "Kategorie smazána".into(),
        ("update", "text") => "Texty obchodu změněny".into(),
        ("sale", _) => "Sleva u výrobku".into(),
        ("sale.delete", _) => "Sleva u výrobku zrušena".into(),
        ("create", "discount") => "Sleva přidána".into(),
        ("update", "discount") => "Sleva upravena".into(),
        ("delete", "discount") => "Sleva smazána".into(),
        (_, "stock") => "Sklad".into(),
        (a, "payment") if a.contains("capture") => "Platba přijata".into(),
        (a, "payment") if a.contains("refund") => "Platba vrácena".into(),
        (_, "payment") => "Platba".into(),
        (a, "order") if a.contains("cancel") => "Objednávka zrušena".into(),
        (a, "order") if a.contains("fulfillment") || a.contains("shipment") || a.contains("label") => "Odeslání objednávky".into(),
        (_, "order") => "Objednávka upravena".into(),
        (_, "customer") => "Zákazník upraven".into(),
        (_, "voucher") => "Dárkový poukaz".into(),
        _ => "Nastavení obchodu".into(),
    }
}

fn item(r: &sqlx::postgres::PgRow) -> Value {
    let action: String = r.get("action");
    let entity: String = r.get("entity");
    json!({
        "id": r.get::<i64, _>("id").to_string(),
        "at": r.get::<chrono::DateTime<chrono::Utc>, _>("at"),
        "actor": { "id": r.get::<String, _>("actor_id"), "name": r.get::<String, _>("actor_name") },
        "action": action,
        "label": label(&action, &entity),
        "entity": entity,
        "entity_id": r.get::<String, _>("entity_id"),
        "title": r.get::<String, _>("title"),
        "before": r.get::<Option<Value>, _>("before"),
        "after": r.get::<Option<Value>, _>("after"),
        "restorable": r.get::<bool, _>("restorable"),
        "restored_from": r.get::<Option<i64>, _>("restored_from").map(|i| i.to_string()),
    })
}

async fn list(State(state): State<Arc<AppState>>, Query(q): Query<std::collections::HashMap<String, String>>) -> Response {
    let r: Result<Value, ApiError> = async {
        let from = bound(q.get("from"), false)?;
        let to = bound(q.get("to"), true)?;
        let entities: Option<Vec<String>> = q.get("entity").map(|e| e.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()).filter(|v: &Vec<String>| !v.is_empty());
        let actor = q.get("actor").map(|a| a.trim().to_string()).filter(|a| !a.is_empty());
        let search = q.get("q").map(|t| t.trim()).filter(|t| !t.is_empty()).map(|t| format!("%{}%", t.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")));
        let limit = q.get("limit").and_then(|s| s.parse().ok()).unwrap_or(50i64).clamp(1, 500);
        let offset = q.get("offset").and_then(|s| s.parse().ok()).unwrap_or(0i64).max(0);
        let rs = sqlx::query(
            "select *, count(*) over () as total from shop_audit
              where ($1::text is null or at >= $1::text::timestamptz) and ($2::text is null or at < $2::text::timestamptz)
                and ($3::text[] is null or entity = any($3)) and ($4::text is null or actor_id = $4)
                and ($5::text is null or title ilike $5 or actor_name ilike $5 or entity_id ilike $5 or action ilike $5)
              order by id desc limit $6 offset $7",
        )
        .bind(from)
        .bind(to)
        .bind(entities)
        .bind(actor)
        .bind(search)
        .bind(limit)
        .bind(offset)
        .fetch_all(&state.db)
        .await?;
        let total: i64 = rs.first().map(|r| r.get("total")).unwrap_or(0);
        Ok(json!({ "items": rs.iter().map(item).collect::<Vec<_>>(), "count": total, "limit": limit, "offset": offset }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── vrácení ──────────────────────────────────────────────────────────────────

fn conflict(msg: &str) -> ApiError {
    ApiError::Json(StatusCode::CONFLICT, json!({ "type": "conflict", "message": msg }))
}

async fn restore(State(state): State<Arc<AppState>>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let who = Caller::of(&headers);
    let r: Result<Value, ApiError> = async {
        let id: i64 = id.parse().map_err(|_| ApiError::NotFound("Záznam historie nenalezen.".into()))?;
        let row = sqlx::query("select * from shop_audit where id = $1").bind(id).fetch_optional(&state.db).await?.ok_or_else(|| ApiError::NotFound("Záznam historie nenalezen.".into()))?;
        let entity: String = row.get("entity");
        let restorable: bool = row.get("restorable");
        let target = row.get::<Option<Value>, _>("target").as_ref().and_then(Target::from_json);
        let (Some(target), Some(before), Some(after), true) = (target, row.get::<Option<Value>, _>("before"), row.get::<Option<Value>, _>("after"), restorable) else {
            return Err(ApiError::Json(
                StatusCode::UNPROCESSABLE_ENTITY,
                json!({ "type": "not_restorable", "message": match entity.as_str() { "order" | "payment" | "stock" => "Objednávky, platby a sklad se nevracejí — upravte je na jejich stránce.", _ => "Tenhle záznam se vrátit nedá." } }),
            ));
        };
        let (current, _) = snapshot(&state, &who, &target).await.ok_or_else(|| conflict(CHANGED))?;
        if norm(&current) != norm(&after) {
            return Err(conflict(CHANGED));
        }
        let (method, path, body) = restore_request(&target, &before, &current).ok_or_else(|| conflict(CHANGED))?;
        let (st, v) = call(&state, &who, method, &path, body.as_ref(), Some(id)).await?;
        if !(200..300).contains(&st) {
            let msg = v.get("message").and_then(Value::as_str).unwrap_or("Vrácení se nepovedlo.").to_string();
            return Err(ApiError::Json(StatusCode::from_u16(st).unwrap_or(StatusCode::BAD_REQUEST), json!({ "type": "restore_failed", "message": msg })));
        }
        let new = sqlx::query("select * from shop_audit where restored_from = $1 order by id desc limit 1").bind(id).fetch_optional(&state.db).await?;
        Ok(json!({ "restored": id.to_string(), "item": new.as_ref().map(item) }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_writes() {
        let k = classify(&Method::POST, "/admin/products/prod_1").unwrap();
        assert_eq!((k.entity, k.action.as_str(), k.id.as_str(), k.target), ("product", "update", "prod_1", Some(Target::Product("prod_1".into()))));
        let k = classify(&Method::POST, "/admin/products/prod_1/variants/variant_2").unwrap();
        assert_eq!(k.target, Some(Target::Variant("prod_1".into(), "variant_2".into())));
        assert_eq!(classify(&Method::DELETE, "/admin/products/prod_1").unwrap().target, None);
        assert_eq!(classify(&Method::POST, "/admin/orders/order_1/cancel").unwrap().entity, "order");
        assert_eq!(classify(&Method::POST, "/admin/payments/pay_1/capture").unwrap().action, "capture");
        assert_eq!(classify(&Method::POST, "/admin/workbench/inventory/add-stock").unwrap().entity, "stock");
        assert_eq!(classify(&Method::POST, "/admin/texty").unwrap().target, Some(Target::Texts));
        assert!(classify(&Method::GET, "/admin/products/prod_1").is_none());
        assert!(classify(&Method::POST, "/admin/audit/5/restore").is_none());
        assert!(classify(&Method::POST, "/admin/orders/manual").is_none());
        assert!(classify(&Method::POST, "/admin/workbench/vyprodej-preview").is_none());
    }

    #[test]
    fn price_only_change_is_price() {
        let k = classify(&Method::POST, "/admin/products/p/variants/v").unwrap();
        let b = json!({ "title": "M", "sku": "X", "prices": [{ "currency_code": "czk", "amount": 390.0 }] });
        let a = json!({ "title": "M", "sku": "X", "prices": [{ "currency_code": "czk", "amount": 420.0 }] });
        assert_eq!(refine_entity(&k, &Some(b.clone()), &Some(a)), "price");
        let a2 = json!({ "title": "L", "sku": "X", "prices": [{ "currency_code": "czk", "amount": 390.0 }] });
        assert_eq!(refine_entity(&k, &Some(b), &Some(a2)), "variant");
    }

    #[test]
    fn product_restore_clears_added_metadata() {
        let before = json!({ "title": "Hrnek", "metadata": { "a": 1 }, "categories": ["pcat_1"], "subtitle": null });
        let current = json!({ "title": "Hrnek 2", "metadata": { "a": 1, "b": true }, "categories": [] });
        let (_, path, body) = restore_request(&Target::Product("p".into()), &before, &current).unwrap();
        let body = body.unwrap();
        assert_eq!(path, "/admin/products/p");
        assert_eq!(body["metadata"], json!({ "a": 1, "b": "" }));
        assert_eq!(body["categories"], json!([{ "id": "pcat_1" }]));
        assert_eq!(body["subtitle"], Value::Null);
        assert_eq!(norm(&json!({ "x": 420 })), norm(&json!({ "x": 420.0 })));
    }
}
