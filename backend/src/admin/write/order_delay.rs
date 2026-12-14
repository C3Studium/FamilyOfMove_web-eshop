//! „Oznámit zpoždění“ — `POST /admin/orders/:id/delay`
//! (`api/admin/orders/[id]/delay/route.ts` + `lib/order-delay.ts`).
//!
//! Lucie zaškrtne výrobky, kvůli kterým se objednávka zdrží, zadá nový termín
//! (a důvod) a zákazník dostane JEDEN e-mail `order-delayed` se seznamem.
//! Zakázkám mezi vybranými (`production_order` s tímto `line_item_id`
//! v potvrzeném / rozpracovaném stavu) se posune `estimated_completion_at`
//! bez dalšího e-mailu. Historie je v `order.metadata.order_delays`
//! (nejnovější poslední); GET je v `admin::orders::delay`.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use chrono::Utc;
use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    checkout::vouchers::prague_end_of_day_str,
    error::ApiError,
    provoz::{customer_email as ce, Ctx},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/orders/{id}/delay", post(announce))
}

const DELAY_STAGES: [&str; 3] = ["confirmed", "in_production", "awaiting_balance"];

fn bad(m: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "message": m }))).into_response()
}

/// Ověřený vstup (zod `Body` z route.ts).
#[derive(Debug, PartialEq)]
struct Input {
    item_ids: Vec<String>,
    item_quantities: HashMap<String, i64>,
    new_date: String,
    reason: Option<String>,
}

fn is_iso_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10 && b[4] == b'-' && b[7] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

fn parse_input(body: &Value) -> Result<Input, &'static str> {
    let ids: Vec<String> = body
        .get("item_ids")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).collect())
        .unwrap_or_default();
    if ids.is_empty() {
        return Err("Vyberte aspoň jeden výrobek.");
    }
    let new_date = body.get("new_date").and_then(Value::as_str).unwrap_or("").to_string();
    if !is_iso_date(&new_date) {
        return Err("Nový termín zadejte jako datum.");
    }
    let mut item_quantities = HashMap::new();
    if let Some(q) = body.get("item_quantities").and_then(Value::as_object) {
        for (k, v) in q {
            match v.as_i64() {
                Some(n) if (1..=999).contains(&n) => {
                    item_quantities.insert(k.clone(), n);
                }
                _ => return Err("Zkontrolujte prosím vyplněné údaje."),
            }
        }
    }
    let reason = match body.get("reason") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.chars().count() > 500 {
                return Err("Zkontrolujte prosím vyplněné údaje.");
            }
            (!t.is_empty()).then(|| t.to_string())
        }
        Some(_) => return Err("Zkontrolujte prosím vyplněné údaje."),
    };
    Ok(Input { item_ids: ids, item_quantities, new_date, reason })
}

/// Řádek do historie / e-mailu (`itemLabel`).
fn item_label(title: &str, quantity: i64, of: i64, locale: &str) -> String {
    let ks = if locale == "en" { "pcs" } else { "ks" };
    if of > quantity {
        let z = if locale == "en" { "of" } else { "z" };
        format!("{title} · {quantity} {z} {of} {ks}")
    } else if quantity > 1 {
        format!("{title} · {quantity} {ks}")
    } else {
        title.to_string()
    }
}

fn shown_variant(v: &str, locale: &str) -> bool {
    let t = v.trim();
    if t.is_empty() || t == "Default variant" {
        return false;
    }
    !(locale != "cs" && ["default variant", "standardní", "výchozí"].contains(&t.to_lowercase().as_str()))
}

async fn announce(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, Json(body): Json<Value>) -> Response {
    let input = match parse_input(&body) {
        Ok(i) => i,
        Err(m) => return bad(m),
    };
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    run(&ctx, &order_id, input).await.unwrap_or_else(|e| e.into_response())
}

async fn run(ctx: &Ctx, order_id: &str, input: Input) -> Result<Response, ApiError> {
    let pool = &ctx.db;
    let Some(o) = sqlx::query(
        r#"select o.id, o.display_id, o.email, o.status::text status, o.metadata,
                  c.first_name c_first, c.last_name c_last,
                  sa.first_name s_first, sa.last_name s_last, sa.country_code s_cc, ba.country_code b_cc
             from "order" o
             left join customer c on c.id = o.customer_id and c.deleted_at is null
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(order_id)
    .fetch_optional(pool)
    .await?
    else {
        return Ok((StatusCode::NOT_FOUND, Json(json!({ "message": "Objednávka nebyla nalezena." }))).into_response());
    };
    if o.get::<Option<String>, _>("status").as_deref() == Some("canceled") {
        return Ok(bad("Objednávka je zrušená — zpoždění se neoznamuje."));
    }
    let Some(new_deadline) = prague_end_of_day_str(&input.new_date) else {
        return Ok(bad("Nový termín zadejte jako datum."));
    };
    if new_deadline < Utc::now() {
        return Ok(bad("Nový termín nemůže být v minulosti."));
    }

    let items: Vec<Value> = sqlx::query_scalar(
        r#"select jsonb_build_object('id', li.id, 'title', li.title, 'variant_title', li.variant_title,
                  'product_title', li.product_title, 'product_id', li.product_id, 'variant_id', li.variant_id,
                  'metadata', li.metadata, 'quantity', oi.quantity)
             from order_item oi
             join "order" o on o.id = oi.order_id and oi.version = o.version
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where oi.order_id = $1 and oi.deleted_at is null
            order by li.created_at, li.id"#,
    )
    .bind(order_id)
    .fetch_all(pool)
    .await?;
    let goods: Vec<&Value> = items.iter().filter(|i| !ce::is_service_line(i)).collect();
    let wanted: HashSet<&str> = input.item_ids.iter().map(String::as_str).collect();
    let selected: Vec<&Value> = goods.iter().copied().filter(|i| i["id"].as_str().is_some_and(|id| wanted.contains(id))).collect();
    if selected.is_empty() {
        return Ok(bad("Vyberte aspoň jeden výrobek, kvůli kterému se objednávka zdrží."));
    }
    if selected.len() != wanted.len() {
        return Ok(bad("Některý z vybraných výrobků k objednávce nepatří."));
    }

    // Zakázky mezi vybranými: posunout smluvní termín (bez vlastního e-mailu).
    let mut commissions_moved = 0usize;
    let mut commission_previous: Option<chrono::DateTime<Utc>> = None;
    let pos = sqlx::query(
        "select id, line_item_id, stage::text stage, estimated_completion_at from production_order
          where order_id = $1 and deleted_at is null order by created_at, id",
    )
    .bind(order_id)
    .fetch_all(pool)
    .await;
    match pos {
        Ok(rows) => {
            for r in rows {
                let line: Option<String> = r.get("line_item_id");
                let stage: Option<String> = r.get("stage");
                if !line.as_deref().is_some_and(|l| wanted.contains(l)) || !stage.as_deref().is_some_and(|s| DELAY_STAGES.contains(&s)) {
                    continue;
                }
                if commission_previous.is_none() {
                    commission_previous = r.get("estimated_completion_at");
                }
                let id: String = r.get("id");
                if let Err(e) = sqlx::query("update production_order set estimated_completion_at = $2, updated_at = now() where id = $1")
                    .bind(&id)
                    .bind(new_deadline)
                    .execute(pool)
                    .await
                {
                    tracing::warn!("[zpoždění] Termín zakázky {id} u {order_id} se nepodařilo posunout: {e}");
                    continue;
                }
                commissions_moved += 1;
            }
        }
        Err(e) => tracing::warn!("[zpoždění] Termín zakázek u {order_id} se nepodařilo posunout: {e}"),
    }

    let metadata: Value = o.get::<Option<Value>, _>("metadata").filter(Value::is_object).unwrap_or_else(|| json!({}));
    let history: Vec<Value> = metadata.get("order_delays").and_then(Value::as_array).cloned().unwrap_or_default();
    let previous_date: Option<String> = history
        .last()
        .and_then(|l| l.get("new_date"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| commission_previous.map(|d| d.format("%Y-%m-%d").to_string()));

    let locale = ce::email_locale_of(&ce::LocaleSource {
        metadata: Some(metadata.clone()),
        shipping_country: o.get("s_cc"),
        billing_country: o.get("b_cc"),
    });

    let mut entries = Vec::new();
    let mut email_items = Vec::new();
    for item in &selected {
        let of = (ce::line_quantity_of(item).round() as i64).max(1);
        let quantity = input.item_quantities.get(item["id"].as_str().unwrap_or("")).map(|q| (*q).clamp(1, of)).unwrap_or(of);
        let title = item["title"].as_str().unwrap_or("");
        let variant = item["variant_title"].as_str().unwrap_or("");
        let cs_title = [Some(title), Some(variant).filter(|v| !v.is_empty() && *v != "Default variant")]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" — ");
        let mail_title = if locale == "cs" {
            cs_title.clone()
        } else {
            let base = Some(ce::localized_line_title(item, locale)).filter(|s| !s.is_empty()).unwrap_or_else(|| title.to_string());
            [Some(base.as_str()), Some(variant).filter(|v| shown_variant(v, locale))].into_iter().flatten().collect::<Vec<_>>().join(" — ")
        };
        email_items.push(item_label(&mail_title, quantity, of, locale));
        entries.push(json!({ "id": item["id"], "title": cs_title, "quantity": quantity, "of": of }));
    }
    let all_commission = commissions_moved > 0 && commissions_moved == selected.len() && selected.len() == goods.len();

    let name = ce::customer_name(&[
        (o.get("c_first"), o.get("c_last")),
        (o.get("s_first"), o.get("s_last")),
    ]);
    let display: Option<i32> = o.get("display_id");
    let mut keyed: Vec<String> = entries.iter().map(|e| format!("{}x{}", e["id"].as_str().unwrap_or(""), e["quantity"])).collect();
    keyed.sort();
    let mut data = Map::new();
    data.insert("customerName".into(), json!(name));
    data.insert("orderNumber".into(), json!(display.filter(|d| *d != 0).map(|d| d.to_string()).unwrap_or_default()));
    data.insert("orderLink".into(), json!(ce::order_link(ctx, order_id)));
    if let Some(prev) = previous_date.as_deref().and_then(prague_end_of_day_str) {
        data.insert("originalDeliveryDate".into(), json!(crate::jobs::privacy::email_date(prev, locale)));
    }
    data.insert("newDeliveryDate".into(), json!(crate::jobs::privacy::email_date(new_deadline, locale)));
    if let Some(r) = &input.reason {
        data.insert("delayReason".into(), json!(r));
    }
    data.insert("delayedItems".into(), json!(email_items));
    data.insert("wholeOrder".into(), json!(selected.len() == goods.len()));
    data.insert("isCommission".into(), json!(all_commission));

    let email: Option<String> = o.get("email");
    let emailed = ce::send_customer_email(
        ctx,
        ce::CustomerEmail {
            template: "order-delayed".into(),
            to: email.clone(),
            key: format!("order-delay:{order_id}:{}:{}", input.new_date, keyed.join(",")),
            data,
            order_id: Some(order_id.to_string()),
            locale: Some(locale),
        },
    )
    .await?;

    let entry = json!({
        "announced_at": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "new_date": input.new_date,
        "previous_date": previous_date,
        "reason": input.reason,
        "items": entries,
        "emailed_to": if emailed { email.map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
    });
    let mut next = history;
    next.push(entry.clone());
    sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('order_delays', $2::jsonb), updated_at = now() where id = $1"#)
        .bind(order_id)
        .bind(Value::Array(next))
        .execute(pool)
        .await?;
    Ok(Json(json!({ "entry": entry, "commissionsMoved": commissions_moved, "emailed": emailed })).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_validation() {
        assert_eq!(parse_input(&json!({"new_date": "2026-12-20"})), Err("Vyberte aspoň jeden výrobek."));
        assert_eq!(parse_input(&json!({"item_ids": ["a"], "new_date": "20. 12."})), Err("Nový termín zadejte jako datum."));
        assert_eq!(
            parse_input(&json!({"item_ids": ["a"], "new_date": "2026-12-20", "item_quantities": {"a": 0}})),
            Err("Zkontrolujte prosím vyplněné údaje.")
        );
        let ok = parse_input(&json!({"item_ids": ["a"], "new_date": "2026-12-20", "item_quantities": {"a": 2}, "reason": "  pec  "})).unwrap();
        assert_eq!(ok.reason.as_deref(), Some("pec"));
        assert_eq!(ok.item_quantities.get("a"), Some(&2));
        assert_eq!(parse_input(&json!({"item_ids": ["a"], "new_date": "2026-12-20", "reason": "   "})).unwrap().reason, None);
    }

    #[test]
    fn labels() {
        assert_eq!(item_label("Hrnek", 1, 3, "cs"), "Hrnek · 1 z 3 ks");
        assert_eq!(item_label("Hrnek", 2, 2, "cs"), "Hrnek · 2 ks");
        assert_eq!(item_label("Mug", 1, 1, "en"), "Mug");
        assert_eq!(item_label("Mug", 1, 2, "en"), "Mug · 1 of 2 pcs");
        assert!(!shown_variant("Standardní", "en"));
        assert!(shown_variant("Standardní", "cs"));
    }
}
