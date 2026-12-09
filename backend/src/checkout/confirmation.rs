//! Potvrzení objednávky zákazníkovi — subscriber `order-placed-email` a workflow
//! `send-order-confirmation` (`backend/src/workflows/send-order-confirmation.ts`):
//! překlad názvů položek, objednávka v tvaru `query.graph`, doplatek zakázky
//! (`resolveBalanceStep`), smlouva a poučení (`resolveOrderLegalStep` — OP a poučení
//! v PDF, Potvrzení zakázky/objednávky, protokol glazury), odkazy se samoobsluhou
//! a notifikace `order-placed` s klíčem `order-placed:<id>`.

use std::time::Duration;

use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};

use super::{
    graph,
    legal::{self, Attachment},
};
use crate::{
    cart::project::truthy_js,
    provoz::{
        customer_email::{email_locale_of, to_number, LocaleSource},
        notify::{self, NewNotification},
        Ctx,
    },
};

type Obj = Map<String, Value>;

/// Pole objednávky pro potvrzení (`get-order-confirmation-details`).
pub const FIELDS: &[&str] = &[
    "id",
    "display_id",
    "email",
    "created_at",
    "currency_code",
    "total",
    "items.*",
    "items.product.metadata",
    "items.product.categories.handle",
    "items.product.description",
    "metadata",
    "shipping_address.*",
    "billing_address.*",
    "shipping_methods.*",
    "customer.*",
    "total",
    "subtotal",
    "discount_total",
    "shipping_total",
    "tax_total",
    "item_subtotal",
    "item_total",
    "item_tax_total",
    "payment_collections.payment_sessions.provider_id",
    "payment_collections.payment_sessions.status",
    "payment_collections.amount",
    "payment_collections.metadata",
];

// ── volání ven ──────────────────────────────────────────────────────────────────

/// Adresa služby mimo backend. `EXTERNAL_MOCK_URL` (jen srovnávací testy) přesměruje
/// každé volání na cizí hostitel na místní mock jako `/ext/<host><cesta>` — stejně jako
/// `guard.cjs` u Medusy, takže oba backendy volají mock stejnými cestami.
pub fn ext_url(url: &str) -> String {
    let Ok(mock) = std::env::var("EXTERNAL_MOCK_URL") else { return url.to_string() };
    let mock = mock.trim().trim_end_matches('/');
    if mock.is_empty() {
        return url.to_string();
    }
    let Ok(u) = url::Url::parse(url) else { return url.to_string() };
    let host = u.host_str().unwrap_or("");
    if ["localhost", "127.0.0.1", "::1", "[::1]"].contains(&host) {
        return url.to_string();
    }
    format!("{mock}/ext/{host}{}{}", u.path(), u.query().map(|q| format!("?{q}")).unwrap_or_default())
}

// ── odkazy ──────────────────────────────────────────────────────────────────────

fn secret(ctx: &Ctx) -> &str {
    if !ctx.cfg.jwt_secret.is_empty() { &ctx.cfg.jwt_secret } else { &ctx.cfg.cookie_secret }
}

pub fn hmac32(ctx: &Ctx, msg: &str) -> String {
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret(ctx).as_bytes()).expect("HMAC bere libovolný klíč");
    mac.update(msg.as_bytes());
    let hex: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect();
    hex[..32].to_string()
}

/// `orderEditUrl` / `orderRefundUrl` / `orderWithdrawalUrl` (`lib/order-access-link.ts`).
pub fn order_access_url(ctx: &Ctx, order_id: &str, page: &str) -> String {
    let base = crate::provoz::customer_email::storefront_base(ctx);
    if base.is_empty() || order_id.is_empty() {
        return String::new();
    }
    format!("{base}/order/{order_id}/{page}?token={}", hmac32(ctx, &format!("order-access:{order_id}")))
}

/// `balancePaymentUrl(orderId, productionOrderId?, part?)` (`lib/balance-payment-link.ts`).
pub fn balance_payment_url(ctx: &Ctx, order_id: &str, production_order_id: Option<&str>, deposit: bool) -> Option<String> {
    let base = ["BACKEND_PUBLIC_URL", "MEDUSA_BACKEND_URL"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))?;
    let base = base.trim_end_matches('/');
    let po = production_order_id.map(|p| format!("&production_order_id={}", crate::email::encode_uri_component(p))).unwrap_or_default();
    Some(format!(
        "{base}/made-to-order/{order_id}/pay-balance?token={}{po}{}",
        hmac32(ctx, &format!("balance:{order_id}")),
        if deposit { "&castka=zaloha" } else { "" }
    ))
}

// ── doplatek ────────────────────────────────────────────────────────────────────

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

/// Zakázky objednávky a jejich platební požadavky (`listProductionOrders` + requests).
pub async fn commissions_with_requests(ctx: &Ctx, order_id: &str) -> anyhow::Result<(Vec<Obj>, Vec<Obj>)> {
    let pos: Vec<Obj> = sqlx::query("select * from production_order where order_id = $1 and deleted_at is null order by created_at asc, id asc")
        .bind(order_id)
        .fetch_all(&ctx.db)
        .await?
        .iter()
        .map(crate::db::row_json)
        .collect();
    let ids: Vec<String> = pos.iter().filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_string)).collect();
    let reqs: Vec<Obj> = if ids.is_empty() {
        vec![]
    } else {
        sqlx::query("select * from production_payment_request where production_order_id = any($1) and deleted_at is null order by created_at asc, id asc")
            .bind(&ids)
            .fetch_all(&ctx.db)
            .await?
            .iter()
            .map(crate::db::row_json)
            .collect()
    };
    Ok((pos, reqs))
}

/// `checkoutBalanceFromCollections`.
pub fn checkout_balance_from_collections(collections: &[Value]) -> Option<f64> {
    let c = collections.iter().find(|c| {
        let m = c.get("metadata");
        m.and_then(|m| m.get("made_to_order")).is_some_and(truthy_js) && m.and_then(|m| m.get("production_lines")).and_then(Value::as_array).is_some_and(|a| !a.is_empty())
    })?;
    let original = to_number(c["metadata"].get("original_cart_total"));
    if original <= 0.0 {
        return None;
    }
    let charged = to_number(c.get("amount").filter(|v| !v.is_null()).or_else(|| c["metadata"].get("checkout_payment_amount")));
    Some(round2((original - charged).max(0.0)))
}

/// `resolveOrderOutstanding`.
pub fn resolve_order_outstanding(pos: &[Obj], reqs: &[Obj], collections: &[Value]) -> f64 {
    let from_checkout = checkout_balance_from_collections(collections);
    if pos.is_empty() {
        return from_checkout.unwrap_or(0.0);
    }
    let has_deposit = reqs.iter().any(|r| r.get("type").and_then(Value::as_str) == Some("deposit"));
    if !has_deposit {
        if let Some(b) = from_checkout {
            return b;
        }
    }
    round2(pos.iter().map(|p| {
        let own: Vec<Obj> = reqs.iter().filter(|r| r.get("production_order_id") == p.get("id")).cloned().collect();
        crate::store::orders::custom::outstanding_for(p, &own)
    }).sum())
}

// ── překlad názvů ───────────────────────────────────────────────────────────────

fn order_locale(order: &Obj) -> &'static str {
    let country = |k: &str| order.get(k).and_then(|a| a.get("country_code")).and_then(Value::as_str).map(str::to_string);
    email_locale_of(&LocaleSource { metadata: order.get("metadata").cloned(), shipping_country: country("shipping_address"), billing_country: country("billing_address") })
}

/// `ensureOrderTitleTranslations` — cizojazyčná objednávka: názvy položek přeložené
/// Googlem do `item.metadata.title_<jazyk>`. Bez klíče / česky nic. Nikdy nevyhodí.
pub async fn ensure_title_translations(ctx: &Ctx, order_id: &str) {
    let Some(key) = std::env::var("GOOGLE_TRANSLATE_API_KEY").ok().map(|k| k.trim().to_string()).filter(|k| !k.is_empty()) else { return };
    let Ok(Some(order)) = graph::order(&ctx.db, order_id, &["id", "metadata", "shipping_address.country_code", "billing_address.country_code", "items.id", "items.title", "items.product_title", "items.metadata"]).await else { return };
    let locale = order_locale(&order);
    if locale == "cs" {
        return;
    }
    let mkey = format!("title_{locale}");
    let czech = |i: &Value| i.get("product_title").filter(|v| !v.is_null()).or_else(|| i.get("title")).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let items: Vec<Value> = order
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !czech(i).is_empty() && !i.get("metadata").and_then(|m| m.get(&mkey)).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()))
        .collect();
    if items.is_empty() {
        return;
    }
    let mut unique: Vec<String> = Vec::new();
    for i in &items {
        let t = czech(i);
        if !unique.contains(&t) {
            unique.push(t);
        }
    }
    let mut map: Vec<(String, String)> = Vec::new();
    for chunk in unique.chunks(100) {
        let url = ext_url(&format!("https://translation.googleapis.com/language/translate/v2?key={}", crate::email::encode_uri_component(&key)));
        let Ok(res) = ctx.http.post(&url).json(&json!({ "q": chunk, "source": "cs", "target": locale, "format": "text" })).timeout(Duration::from_secs(4)).send().await else { continue };
        if !res.status().is_success() {
            continue;
        }
        let body: Value = res.json().await.unwrap_or(Value::Null);
        let tr = body["data"]["translations"].as_array().cloned().unwrap_or_default();
        for (i, t) in chunk.iter().enumerate() {
            let s = tr.get(i).and_then(|x| x["translatedText"].as_str()).unwrap_or("");
            let s = s.replace("&#39;", "'").replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&").trim().to_string();
            if !s.is_empty() {
                map.push((t.clone(), s));
            }
        }
    }
    for i in items {
        let Some((_, t)) = map.iter().find(|(c, _)| *c == czech(&i)) else { continue };
        let id = i["id"].as_str().unwrap_or("");
        let _ = sqlx::query("update order_line_item set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object($2::text, $3::text), updated_at = now() where id = $1")
            .bind(id)
            .bind(&mkey)
            .bind(t)
            .execute(&ctx.db)
            .await;
    }
}

// ── protokol glazury ────────────────────────────────────────────────────────────

/// `hasFoodClaim(description)`.
pub fn has_food_claim(d: &str) -> bool {
    let l = d.to_lowercase();
    let words: Vec<&str> = l.split_whitespace().collect();
    let claim = l.contains("zdravotně nezávadn")
        || words.windows(2).any(|w| w[0].starts_with("nezávadn") && ["ý", "á", "é", "í"].iter().any(|s| w[0]["nezávadn".len()..].starts_with(s)) && (w[1].starts_with("materi") || w[1].starts_with("glaz")))
        || l.contains("pro styk s potravin")
        || {
            // `zdravotně\s+nezávadn` / `pro\s+styk\s+s\s+potravin` s víc mezerami
            let squashed = words.join(" ");
            squashed.contains("zdravotně nezávadn") || squashed.contains("pro styk s potravin")
        };
    if !claim {
        return false;
    }
    // FOOD_CLAIM_NEGATED: „není/neni“ jako slovo, dál ve větě potravin|nezávadn; nebo „nevhodn“.
    if l.contains("nevhodn") {
        return false;
    }
    for sentence in l.split('.') {
        let mut seen_neni = false;
        let mut prev_letter = false;
        let chars: Vec<char> = sentence.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if !prev_letter && (c == 'n') && i + 3 < chars.len() + 1 {
                let w: String = chars[i..chars.len().min(i + 4)].iter().collect();
                let next = chars.get(i + 4).copied();
                if (w == "není" || w == "neni") && !next.is_some_and(char::is_alphabetic) {
                    seen_neni = true;
                }
            }
            if seen_neni {
                let rest: String = chars[i..].iter().collect();
                if rest.starts_with("potravin") || rest.starts_with("nezávadn") {
                    return false;
                }
            }
            prev_letter = c.is_alphabetic();
            i += 1;
        }
    }
    true
}

/// `fetchGlazeProtocols` — protokoly ze Studia přes storefront (`/api/certifikaty`, 3 s).
/// Medusa si je drží 5 minut v paměti; Rust se ptá pokaždé (potvrzení objednávky je řídké).
pub async fn fetch_glaze_protocols(ctx: &Ctx) -> Vec<Value> {
    let base = legal::storefront_origin(ctx);
    if base.is_empty() {
        return vec![];
    }
    let Ok(res) = ctx.http.get(ext_url(&format!("{base}/api/certifikaty"))).timeout(Duration::from_secs(3)).send().await else { return vec![] };
    if !res.status().is_success() {
        return vec![];
    }
    let body: Value = res.json().await.unwrap_or(Value::Null);
    body["glazes"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|r| {
            let s = |k: &str| r.get(k).map(crate::body::js_string).unwrap_or_default();
            let number = r.get("number").filter(|v| truthy_js(v)).map(crate::body::js_string);
            json!({ "glaze": s("glaze").trim(), "laboratory": s("laboratory").trim(), "issuedAt": s("issuedAt"), "number": number, "url": s("url") })
        })
        .filter(|r| !r["glaze"].as_str().unwrap_or("").is_empty() && r["url"].as_str().is_some_and(|u| u.to_ascii_lowercase().starts_with("http://") || u.to_ascii_lowercase().starts_with("https://")))
        .collect()
}

fn glaze_file_name(p: &Value, index: usize) -> String {
    let glaze = p["glaze"].as_str().unwrap_or("");
    let mut slug = String::new();
    for c in legal::fold_diacritics(glaze).to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-').to_string();
    let url = p["url"].as_str().unwrap_or("").to_lowercase();
    let ext = [".png", ".jpg", ".jpeg", ".webp"].iter().find(|e| url.contains(*e) && (url.ends_with(*e) || url.contains(&format!("{e}?")))).map(|e| e.to_string()).unwrap_or_else(|| ".pdf".into());
    format!("Protokol-glazura-{}{ext}", if slug.is_empty() { (index + 1).to_string() } else { slug })
}

pub struct Glaze {
    pub item_ids: Vec<String>,
    pub documents: Vec<Value>,
    pub attachments: Vec<Attachment>,
}

pub fn glaze_for_order(order: &Obj, protocols: &[Value]) -> Glaze {
    let ids: Vec<String> = order
        .get("items")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter(|i| i.get("product").and_then(|p| p.get("description")).and_then(Value::as_str).is_some_and(has_food_claim)).map(|i| crate::body::js_string(&i["id"])).collect())
        .unwrap_or_default();
    if ids.is_empty() || protocols.is_empty() {
        return Glaze { item_ids: vec![], documents: vec![], attachments: vec![] };
    }
    Glaze {
        item_ids: ids,
        documents: protocols.iter().map(|p| json!({ "glaze": p["glaze"], "laboratory": p["laboratory"], "issued_at": p["issuedAt"], "number": p["number"], "url": p["url"] })).collect(),
        attachments: protocols
            .iter()
            .filter(|p| p["url"].as_str().is_some_and(|u| u.to_ascii_lowercase().starts_with("https://")))
            .enumerate()
            .map(|(i, p)| Attachment { filename: glaze_file_name(p, i), url: p["url"].as_str().unwrap_or("").to_string() })
            .collect(),
    }
}

// ── potvrzení ───────────────────────────────────────────────────────────────────

/// Výsledek: které PDF Potvrzení zakázky šly opravdu v příloze.
pub struct Sent {
    pub commission_attached_urls: Vec<String>,
}

/// `sendOrderConfirmationWorkflow.run({ id, commission_confirmations })`.
pub async fn send_order_confirmation(ctx: &Ctx, id: &str, commissions: Vec<Attachment>) -> anyhow::Result<Sent> {
    ensure_title_translations(ctx, id).await;
    let Some(order) = graph::order(&ctx.db, id, FIELDS).await? else { anyhow::bail!("objednávka {id} neexistuje") };
    let disp = order.get("display_id").map(crate::body::js_string).unwrap_or_else(|| "?".into());
    let collections: Vec<Value> = order.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();

    // resolveBalanceStep
    let (pos, reqs) = commissions_with_requests(ctx, id).await?;
    let outstanding = resolve_order_outstanding(&pos, &reqs, &collections);
    let balance_currency = pos
        .first()
        .and_then(|p| p.get("currency_code").and_then(Value::as_str).filter(|s| !s.is_empty()))
        .or_else(|| order.get("currency_code").and_then(Value::as_str).filter(|s| !s.is_empty()))
        .unwrap_or("czk")
        .to_lowercase();

    // resolveOrderLegalStep
    let live = legal::live_facts(ctx).await;
    let (mut legal_info, legal_att) = legal::order_legal_info(ctx, &order, live.as_ref());
    let commission_att: Vec<Attachment> = commissions.into_iter().filter(|a| !a.url.is_empty()).collect();
    let glaze = glaze_for_order(&order, &fetch_glaze_protocols(ctx).await);
    let attachments: Vec<Attachment> = commission_att.iter().chain(legal_att.iter()).chain(glaze.attachments.iter()).cloned().collect();
    let (reachable, failed) = legal::check_attachment_urls(ctx, &attachments).await;
    for (a, reason) in &failed {
        tracing::warn!("[order-placed] PDF {} ({}) není ke stažení ({reason}) — potvrzení objednávky #{disp} půjde s odkazem místo přílohy.", a.filename, a.url);
    }
    for k in ["terms", "withdrawal"] {
        let d = &legal_info[k];
        if d.is_null() {
            continue;
        }
        if !truthy_js(&d["in_manifest"]) {
            tracing::warn!("[order-placed] „{}\" verze {} (uložená u objednávky) v manifestu backendu není — potvrzení objednávky #{disp} ji uvádí bez PDF.", d["title"].as_str().unwrap_or(""), d["version"].as_str().unwrap_or(""));
        } else if d["pdf_url"].is_null() {
            tracing::warn!("[order-placed] „{}\" verze {} nemá PDF s veřejnou adresou — potvrzení objednávky #{disp} jde jen s odkazem na stránku.", d["title"].as_str().unwrap_or(""), d["version"].as_str().unwrap_or(""));
        }
    }
    if legal_info["terms"].is_null() {
        tracing::warn!("[order-placed] Manifest právních dokumentů nezná žádnou verzi obchodních podmínek — potvrzení objednávky #{disp} je bez nich.");
    }
    legal::mark_attached(&mut legal_info, &reachable);
    legal::with_commission_confirmations(&mut legal_info, &commission_att, &reachable);
    let glaze_reachable: Vec<&str> = reachable.iter().filter(|r| glaze.attachments.iter().any(|g| g.url == r.url)).map(|r| r.url.as_str()).collect();
    let glaze_protocol = if glaze.item_ids.is_empty() {
        Value::Null
    } else {
        json!({
            "item_ids": glaze.item_ids,
            "documents": glaze.documents.iter().map(|d| {
                let mut d = d.clone();
                d["attached"] = json!(glaze_reachable.contains(&d["url"].as_str().unwrap_or("")));
                d
            }).collect::<Vec<_>>(),
        })
    };
    let commission_attached_urls: Vec<String> = legal_info["commission_confirmations"]
        .as_array()
        .map(|a| a.iter().filter(|x| truthy_js(&x["attached"])).filter_map(|x| x["url"].as_str().map(str::to_string)).collect())
        .unwrap_or_default();

    // notificationData
    let provider_ids: Vec<String> = collections
        .iter()
        .flat_map(|c| c.get("payment_sessions").and_then(Value::as_array).cloned().unwrap_or_default())
        .filter(|s| s.get("status").and_then(Value::as_str) != Some("canceled"))
        .map(|s| s.get("provider_id").map(crate::body::js_string).unwrap_or_default())
        .collect();
    let locale = order_locale(&order);
    let en = locale == "en";
    let payment_method = if provider_ids.iter().any(|p| p.starts_with("pp_dobirka")) {
        Some(if en { "Cash on delivery — you pay when the parcel arrives" } else { "Dobírka — zaplatíte při převzetí" })
    } else if provider_ids.iter().any(|p| p.starts_with("pp_comgate")) {
        Some(if en { "Online payment via the ComGate payment gateway" } else { "Online platba přes platební bránu ComGate" })
    } else {
        None
    };
    let checkout = collections.iter().find(|c| c.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy_js) && c["metadata"].get("production_lines").is_some_and(Value::is_array));
    let paid_now = checkout.map(|c| to_number(c.get("amount").filter(|v| !v.is_null()).or_else(|| c["metadata"].get("checkout_payment_amount"))));
    let deposit_now = checkout.map(|c| c["metadata"]["production_lines"].as_array().map(|a| a.iter().map(|l| to_number(l.get("deposit_amount"))).sum::<f64>()).unwrap_or(0.0));

    let mut data = Obj::new();
    data.insert("order".into(), Value::Object(order.clone()));
    data.insert("balance_due".into(), crate::store::orders::custom::js(outstanding));
    data.insert("balance_currency".into(), json!(balance_currency));
    if let Some(p) = paid_now.filter(|p| *p > 0.0) {
        data.insert("paid_now".into(), crate::store::orders::custom::js(p));
        data.insert("deposit_now".into(), crate::store::orders::custom::js(deposit_now.unwrap_or(0.0)));
    }
    if let Some(m) = payment_method {
        data.insert("payment_method".into(), json!(m));
    }
    if locale != "cs" {
        data.insert("locale".into(), json!(locale));
    }
    data.insert("edit_order_url".into(), json!(order_access_url(ctx, id, "edit")));
    data.insert("refund_url".into(), json!(order_access_url(ctx, id, "refund")));
    data.insert("withdrawal_url".into(), if truthy_js(&legal_info["all_made_to_order"]) { Value::Null } else { json!(order_access_url(ctx, id, "odstoupeni")) });
    data.insert("balance_payment_url".into(), if outstanding > 0.0 { balance_payment_url(ctx, id, None, false).map(Value::String).unwrap_or(Value::Null) } else { Value::Null });
    data.insert("legal".into(), Value::Object(legal_info));
    data.insert("glaze_protocol".into(), glaze_protocol);
    if !reachable.is_empty() {
        data.insert("__attachments".into(), Value::Array(reachable.iter().map(Attachment::json).collect()));
    }

    notify::create_notifications(
        ctx,
        vec![NewNotification {
            to: order.get("email").and_then(Value::as_str).unwrap_or("").to_string(),
            channel: "email".into(),
            template: "order-placed".into(),
            data: Value::Object(data),
            resource_id: Some(id.to_string()),
            resource_type: Some("order".into()),
            idempotency_key: Some(format!("order-placed:{id}")),
            ..Default::default()
        }],
    )
    .await?;
    Ok(Sent { commission_attached_urls })
}

/// `isCommissionCheckoutOrder` nad kolekcemi objednávky.
pub fn is_commission_checkout(collections: &[Value]) -> bool {
    collections.iter().any(|c| {
        let m = c.get("metadata");
        m.and_then(|m| m.get("made_to_order")).is_some_and(truthy_js) && m.and_then(|m| m.get("production_lines")).and_then(Value::as_array).is_some_and(|a| !a.is_empty())
    })
}

/// Subscriber `order-placed-email`: zakázku potvrdí `commission-confirmation` (s PDF
/// Potvrzení zakázky), ostatní objednávky hned — s PDF potvrzení objednávky, když se
/// povede (jinak bez něj).
pub async fn on_order_placed(ctx: &Ctx, id: &str) -> anyhow::Result<()> {
    if let Ok(Some(o)) = graph::order(&ctx.db, id, &["id", "display_id", "payment_collections.metadata"]).await {
        let pcs: Vec<Value> = o.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
        if is_commission_checkout(&pcs) {
            tracing::info!("[order-placed] Objednávka #{} je zakázka — potvrzení pošle commission-confirmation s PDF Potvrzení zakázky.", o.get("display_id").map(crate::body::js_string).unwrap_or_default());
            return Ok(());
        }
    }
    super::shipping_name::ensure_international_method_name(ctx, id).await;
    let mut atts = Vec::new();
    match super::documents::build_order_confirmation(ctx, id).await {
        Ok(built) => {
            if let Err(e) = super::documents::save_order_confirmation_pdf(ctx, id, &built).await {
                tracing::warn!("[potvrzení objednávky] uložení adresy PDF k {id}: {e}");
            }
            atts.push(built.attachment);
        }
        Err(e) => tracing::error!("[potvrzení objednávky] PDF k objednávce {id} se nepodařilo vytvořit: {e} — potvrzení objednávky odchází bez něj."),
    }
    // `pickup-shipping-address` je v Meduse rychlejší než vykreslení PDF: PDF má ještě
    // adresu z košíku, e-mail už výdejnu. Stejné pořadí tady (zápis je idempotentní).
    super::pickup::apply_pickup_address(ctx, id).await;
    send_order_confirmation(ctx, id, atts).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn food_claim() {
        assert!(has_food_claim("Glazura je zdravotně nezávadná."));
        assert!(has_food_claim("Vhodné pro styk s potravinami."));
        assert!(!has_food_claim("Není určeno pro styk s potravinami."));
        assert!(!has_food_claim("Hrnek je dekorativní, nevhodný pro styk s potravinami."));
        assert!(!has_food_claim("Krásný hrnek."));
        assert!(has_food_claim("Použitá nezávadná glazura."));
    }

    #[test]
    fn ext_url_rewrites_only_foreign_hosts() {
        std::env::set_var("EXTERNAL_MOCK_URL", "http://127.0.0.1:1");
        assert_eq!(ext_url("https://obchod.test/api/certifikaty?x=1"), "http://127.0.0.1:1/ext/obchod.test/api/certifikaty?x=1");
        assert_eq!(ext_url("http://127.0.0.1:9900/a"), "http://127.0.0.1:9900/a");
        std::env::remove_var("EXTERNAL_MOCK_URL");
    }
}
