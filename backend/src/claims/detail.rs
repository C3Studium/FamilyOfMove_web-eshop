//! `GET /admin/return-requests/:id/detail` — všechno pro stránku žádosti
//! (`backend/src/lib/claims/detail.ts` `buildClaimDetail`, `case.ts` `planClaimCase`,
//! `flags.ts`, `order-items.ts`).
//!
//! Žádost, objednávka (stav plateb a expedice jako `getLastPaymentStatus` /
//! `getLastFulfillmentStatus`), položky s tím, co se ještě dá vrátit, peníze, poštovné,
//! náhled „Vrátit vše“, účet pro převod, zakázka, vlajky, případ s kroky a povolenými akcemi.
//!
//! Balíček po komponentách (`claims::bundle`, `attachComponents`) a objednávka s víc
//! zakázkami (součet bloků `aggregateProductionBlocks`) od `rs/feat-admin` také v Rustu.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::{
    list::{classify, flags_of},
    money::{self, MoneyState},
    production, refund, request,
};
use crate::{
    admin::merchant_orders::is_pay_later,
    checkout::legal::is_made_to_order_item,
    db::{num_json, row_json},
    error::{ApiError, ApiResult},
    provoz::customer_email::{line_quantity_of, to_number},
    store::orders::claims::rules::{claim_line_items_of, is_damage_cause, parse_refund_account, request_refunds, resolution_label, round2, s, truthy, MONEY_EPSILON},
    AppState,
};

pub async fn detail(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    match detail_inner(&state, &id).await {
        Ok(Some(v)) => Json(v).into_response(),
        // Balíček i víc zakázek umí Rust (`rs/feat-admin`) — `None` už nenastává.
        Ok(None) => { let _ = req; ApiError::NotFound(request::NOT_FOUND.into()).into_response() }
        Err(e) => e.into_response(),
    }
}

fn iso(v: Option<&Value>) -> Value {
    match v {
        Some(Value::String(t)) if !t.is_empty() => chrono::DateTime::parse_from_rfc3339(t).map(|d| json!(crate::db::iso(d.with_timezone(&chrono::Utc)))).unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

/// `customerNameOf(order, fallback)`.
fn customer_name_of(order: &Value, fallback: Option<&Value>) -> Value {
    for k in ["customer", "shipping_address", "billing_address"] {
        let src = order.get(k);
        let parts: Vec<&str> = ["first_name", "last_name"].iter().filter_map(|f| src.and_then(|s| s.get(*f)).and_then(Value::as_str)).filter(|p| !p.trim().is_empty()).collect();
        let name = parts.join(" ").trim().to_string();
        if !name.is_empty() {
            return json!(name);
        }
    }
    fallback.filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null)
}

/// `parseRefundAccount(...).account` → (zobrazení, IBAN).
fn refund_account(v: Option<&Value>) -> Option<(String, String)> {
    let display = parse_refund_account(v)?.ok()?;
    let compact: String = v?.as_str()?.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_uppercase();
    let czech = regex::Regex::new(r"^(?:(\d{1,6})-)?(\d{2,10})/(\d{4})$").expect("regex");
    let iban = match czech.captures(&compact) {
        Some(c) => {
            let pad = |x: &str, n: usize| format!("{}{x}", "0".repeat(n.saturating_sub(x.len())));
            let bban = format!("{}{}{}", pad(&c[3], 4), pad(c.get(1).map(|m| m.as_str()).unwrap_or(""), 6), pad(&c[2], 10));
            let numeric: String = format!("{bban}CZ00").chars().map(|ch| if ch.is_ascii_uppercase() { (ch as u32 - 55).to_string() } else { ch.to_string() }).collect();
            let rem = numeric.chars().fold(0u32, |r, d| (r * 10 + d.to_digit(10).unwrap_or(0)) % 97);
            format!("CZ{:02}{bban}", 98 - rem)
        }
        None => compact,
    };
    Some((display, iban))
}

/// `formatIban`.
fn format_iban(iban: &str) -> String {
    iban.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).to_string()).collect::<Vec<_>>().join(" ").trim().to_string()
}

async fn detail_inner(state: &AppState, id: &str) -> ApiResult<Option<Value>> {
    let ctx = crate::checkout::ctx(&state.db);
    let req = request::retrieve(&state.db, id).await?;
    let order_id = s(&req, "order_id").unwrap_or("").to_string();
    let Some(loaded) = refund::load(&ctx, &order_id).await? else {
        return Err(ApiError::NotFound("Objednávka k této žádosti nebyla nalezena.".into()));
    };
    let mut order = loaded.order;
    let requests = loaded.requests;
    let st: MoneyState = loaded.state;
    // Balíček po komponentách: `attachComponents` níž (zdroje jen u objednávky s balíčkem).
    let items_arr: Vec<Value> = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let is_bundle = |i: &Value| truthy(i.get("product").and_then(|p| p.get("metadata")).and_then(|m| m.get("is_bundle")));
    // Víc zakázek bez výběru = součet (`aggregateProductionBlocks`).
    let prod = production::load_claim(&state.db, &order_id, None).await?.map(|(p, _, _)| p);

    // Doplnit, co detail čte navíc (`CLAIM_DETAIL_ORDER_FIELDS`).
    let o = sqlx::query(r#"select canceled_at, region_id from "order" where id = $1"#).bind(&order_id).fetch_one(&state.db).await?;
    let o = row_json(&o);
    let plan = crate::store::orders::model::plan(Some("id,subtotal,total"), false).expect("plán objednávky");
    let base = sqlx::query(r#"select *, status::text as status from "order" where id = $1"#).bind(&order_id).fetch_one(&state.db).await?;
    let built = crate::store::orders::model::build(&state.db, vec![row_json(&base)], &plan).await?.pop().unwrap_or(Value::Null);
    let pcs = sqlx::query(
        r#"select pc.id, pc.status::text as status, pc.amount, pc.raw_amount, pc.captured_amount, pc.raw_captured_amount, pc.refunded_amount, pc.raw_refunded_amount, pc.metadata
             from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id and pc.deleted_at is null
            where l.order_id = $1 and l.deleted_at is null order by l.created_at"#,
    )
    .bind(&order_id)
    .fetch_all(&state.db)
    .await?;
    let fq = sqlx::query(
        r#"select oi.item_id, oi.fulfilled_quantity, oi.raw_fulfilled_quantity from order_item oi join "order" o on o.id = oi.order_id and o.version = oi.version
            where oi.order_id = $1 and oi.deleted_at is null"#,
    )
    .bind(&order_id)
    .fetch_all(&state.db)
    .await?;
    let fq: Vec<Map<String, Value>> = fq.iter().map(row_json).collect();
    let packed = sqlx::query(
        "select f.id, f.packed_at from order_fulfillment ofu join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null where ofu.order_id = $1 and ofu.deleted_at is null",
    )
    .bind(&order_id)
    .fetch_all(&state.db)
    .await?;
    let packed: Vec<Map<String, Value>> = packed.iter().map(row_json).collect();
    if let Some(m) = order.as_object_mut() {
        m.insert("canceled_at".into(), o.get("canceled_at").cloned().unwrap_or(Value::Null));
        m.insert("region_id".into(), o.get("region_id").cloned().unwrap_or(Value::Null));
        m.insert("subtotal".into(), built.get("subtotal").cloned().unwrap_or(json!(0)));
        // platby z načtení reklamací + údaje kolekce (stav, částky) pro `getLastPaymentStatus`
        let old: Vec<Value> = m.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
        let merged: Vec<Value> = pcs
            .iter()
            .enumerate()
            .map(|(i, r)| {
                let mut pc = row_json(r);
                pc.insert("payments".into(), old.get(i).and_then(|c| c.get("payments")).cloned().unwrap_or(json!([])));
                Value::Object(pc)
            })
            .collect();
        m.insert("payment_collections".into(), Value::Array(merged));
        if let Some(Value::Array(fs)) = m.get_mut("fulfillments") {
            for f in fs.iter_mut() {
                let p = packed.iter().find(|x| x.get("id") == f.get("id")).and_then(|x| x.get("packed_at")).cloned().unwrap_or(Value::Null);
                if let Some(fo) = f.as_object_mut() {
                    fo.insert("packed_at".into(), p);
                }
            }
        }
        if let Some(Value::Array(items)) = m.get_mut("items") {
            for it in items.iter_mut() {
                let row = fq.iter().find(|x| x.get("item_id") == it.get("id"));
                if let (Some(row), Some(io)) = (row, it.as_object_mut()) {
                    let mut det = io.get("detail").and_then(Value::as_object).cloned().unwrap_or_default();
                    det.insert("fulfilled_quantity".into(), row.get("fulfilled_quantity").cloned().unwrap_or(Value::Null));
                    det.insert("raw_fulfilled_quantity".into(), row.get("raw_fulfilled_quantity").cloned().unwrap_or(Value::Null));
                    io.insert("detail".into(), Value::Object(det));
                }
            }
        }
    }

    let block = prod.as_ref().map(|p| p.block.clone());
    let flags = flags_of(&order, st.captured, block.is_some());
    let all_payments: Vec<&Value> = order.get("payment_collections").and_then(Value::as_array).into_iter().flatten().flat_map(|c| c.get("payments").and_then(Value::as_array).into_iter().flatten()).collect();
    let paid_online = money::captured_payments(&order).iter().any(|p| !is_pay_later(s(p, "provider_id")));
    let pay_later = all_payments.iter().any(|p| is_pay_later(s(p, "provider_id")));

    // Položky (`buildClaimOrderItems`) — výpočet sdílený s vrácením peněz.
    let commission_paid = block.as_ref().map(production::paid_remaining);
    let base_items = refund::build_items(&order, &requests, &req, commission_paid);
    let src_items: Vec<&Value> = items_arr.iter().filter(|i| s(i, "id").is_some_and(|x| !x.is_empty())).collect();
    let mut items: Vec<Value> = base_items
        .iter()
        .zip(src_items.iter())
        .map(|(it, src)| {
            let q = line_quantity_of(src);
            json!({
                "line_item_id": it.id,
                "product_id": s(src, "product_id").filter(|p| !p.is_empty()),
                "title": it.title,
                "variant_title": s(src, "variant_title").map(str::trim).filter(|v| !v.is_empty()),
                "thumbnail": s(src, "thumbnail").filter(|t| !t.is_empty()),
                "quantity": num_json(q),
                "unit_total": num_json(it.unit),
                "line_total": num_json(round2(it.unit * q)),
                "is_made_to_order": is_made_to_order_item(src),
                "is_bundle": is_bundle(src),
                "refunded_quantity": num_json(it.refunded_qty),
                "refundable_quantity": num_json(it.refundable_qty),
                "refundable_amount": num_json(it.refundable_amount),
                "selected_in_claim": num_json(it.selected),
                "variant_id": src.get("variant_id").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
                "packaging_for_variant_id": it.packaging_for,
            })
        })
        .collect();
    // Balíček po komponentách (§13.5) — dotaz na sady jen když objednávka nějaký má.
    if items.iter().any(|i| i.get("is_bundle").and_then(Value::as_bool) == Some(true) && s(i, "product_id").is_some()) {
        let cur = s(&order, "currency_code").unwrap_or("czk").to_string();
        let src = super::bundle::sources(&state.db, s(&order, "region_id").filter(|r| !r.is_empty()), &cur, &items).await;
        super::bundle::attach(&mut items, &src, &requests);
    }

    let kind = s(&req, "kind");
    let shipping = refund::shipping_state(&order, &requests, matches!(kind, Some("odstoupeni" | "vraceni")));
    let currency = s(&order, "currency_code").unwrap_or("czk").to_lowercase();
    let refund_all = {
        let products_only = !shipping.allowed;
        let raw = refund::refund_all_lines(&base_items, &shipping, st.remaining);
        if raw.is_empty() {
            json!({ "amount": 0, "lines": [], "products_only": products_only, "problem": null })
        } else {
            match refund::price_lines(&base_items, None, &shipping, &raw, st.remaining, true, &currency) {
                Ok((lines, amount, _)) => json!({ "amount": num_json(amount), "lines": lines, "products_only": products_only, "problem": null }),
                Err(m) => json!({ "amount": 0, "lines": [], "products_only": products_only, "problem": m }),
            }
        }
    };
    let account = refund_account(req.get("refund_account"));

    let flags_json = json!({
        "goods_shipped": flags.goods_shipped,
        "is_commission": flags.is_commission,
        "is_mixed": flags.is_mixed,
        "paid_online": paid_online,
        "pay_later": pay_later,
        "nothing_captured": flags.nothing_captured,
    });
    let plan = plan_claim_case(&req, &flags, paid_online, &st, block.as_ref(), &order, &items);

    // Žádost a objednávka pro stránku.
    let mut request_out = req.as_object().cloned().unwrap_or_default();
    let line_items = claim_line_items_of(req.get("line_items"));
    request_out.insert("line_items".into(), if line_items.is_empty() { Value::Null } else { Value::Array(line_items) });
    request_out.insert("damage_cause".into(), if is_damage_cause(s(&req, "damage_cause")) { req["damage_cause"].clone() } else { Value::Null });
    request_out.insert("refunds".into(), Value::Array(request_refunds(&req)));
    request_out.insert("currency_code".into(), json!(currency));
    request_out.insert("captured_total".into(), num_json(st.captured));
    request_out.insert("refunded_total".into(), num_json(st.refunded));
    request_out.insert("remaining".into(), num_json(st.remaining));
    request_out.insert("suggested_amount".into(), num_json(crate::admin::merchant_orders::suggested_refund_amount(st.remaining, req.get("line_items"))));
    request_out.insert("goods_shipped".into(), json!(flags.goods_shipped));

    let om = order.as_object().cloned().unwrap_or_default();
    let methods: Vec<Value> = order.get("shipping_methods").and_then(Value::as_array).cloned().unwrap_or_default();
    let shipping_method = methods.first().map(|m| {
        let objs: Vec<Map<String, Value>> = methods.iter().filter_map(|x| x.as_object().cloned()).collect();
        let balikovna = objs.iter().any(crate::checkout::project::is_balikovna_pickup);
        let pairs: Vec<(Map<String, Value>, String)> = objs.iter().map(|x| (x.clone(), x.get("shipping_option").and_then(|o| o.get("provider_id")).and_then(Value::as_str).unwrap_or("").to_string())).collect();
        let pickup = !balikovna && crate::checkout::project::is_personal_pickup(&pairs);
        json!({ "name": m.get("name").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null), "is_pickup": pickup })
    });
    let order_out = json!({
        "id": order["id"],
        "display_id": order.get("display_id").cloned().unwrap_or(Value::Null),
        "status": order.get("status").cloned().unwrap_or(Value::Null),
        "email": order.get("email").cloned().unwrap_or(Value::Null),
        "customer_name": customer_name_of(&order, req.get("customer_name")),
        "currency_code": currency,
        "total": num_json(to_number(order.get("total"))),
        "subtotal": num_json(to_number(order.get("subtotal"))),
        "shipping_total": num_json(to_number(order.get("shipping_total"))),
        "created_at": order.get("created_at").cloned().unwrap_or(Value::Null),
        "canceled_at": order.get("canceled_at").cloned().unwrap_or(Value::Null),
        "payment_status": crate::store::orders::model::payment_status(&om),
        "fulfillment_status": crate::store::orders::model::fulfillment_status(&om),
        "shipping_method": shipping_method,
    });

    let mut out = Map::new();
    out.insert("request".into(), Value::Object(request_out));
    out.insert("order".into(), order_out);
    out.insert("items".into(), Value::Array(items));
    out.insert(
        "money".into(),
        json!({ "captured": num_json(st.captured), "refunded": num_json(st.refunded), "remaining": num_json(st.remaining), "refunds": order_refunds_of(&order, &requests) }),
    );
    out.insert(
        "shipping".into(),
        json!({ "total": num_json(shipping.total), "refunded": num_json(shipping.refunded), "refundable": num_json(shipping.refundable), "allowed": shipping.allowed }),
    );
    out.insert("refund_all".into(), refund_all);
    out.insert(
        "refund_account".into(),
        json!({
            "needed": crate::store::orders::claims::rules::refund_account_needed(&order),
            "display": account.as_ref().map(|(d, _)| d.clone()),
            "iban": account.as_ref().map(|(_, i)| format_iban(i)),
        }),
    );
    out.insert("production".into(), block.unwrap_or(Value::Null));
    out.insert("flags".into(), flags_json);
    for (k, v) in plan {
        out.insert(k, v);
    }
    Ok(Some(Value::Object(out)))
}

/// `orderRefundsOf` — refundace ze žádostí (s `request_id`) + historie mimo žádosti, podle času.
fn order_refunds_of(order: &Value, requests: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for r in requests {
        for mut e in request_refunds(r) {
            if let Some(m) = e.as_object_mut() {
                m.insert("request_id".into(), r.get("id").cloned().unwrap_or(Value::Null));
            }
            out.push(e);
        }
    }
    for e in money::refund_history_of(order) {
        if truthy(e.get("return_request_id")) {
            continue;
        }
        out.push(json!({
            "amount": num_json(to_number(e.get("amount"))),
            "method": if s(&e, "method") == Some("comgate") { "comgate" } else { "manual" },
            "at": match e.get("refunded_at") { None | Some(Value::Null) => json!(""), Some(v) => v.clone() },
            "note": e.get("reason").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
            "scope": null,
            "items": null,
            "request_id": null,
        }));
    }
    let key = |v: &Value| match v.get("at") {
        Some(Value::String(t)) => t.clone(),
        Some(Value::Null) | None => String::new(),
        Some(x) => crate::body::js_string(x),
    };
    out.sort_by_key(key);
    out
}

// ── case.ts ────────────────────────────────────────────────────────────────────

const DEPOSIT_KEPT_NOTE_PREFIX: &str = "Záloha ponechána";

struct Draft {
    key: &'static str,
    label: String,
    done: bool,
    at: Value,
    skipped: bool,
    optional: bool,
}

fn draft(key: &'static str, label: impl Into<String>, done: bool, at: Value) -> Draft {
    Draft { key, label: label.into(), done, at, skipped: false, optional: false }
}

/// Nejpozdější `at` (ISO) z refundací.
fn latest_at(refunds: &[&Value]) -> Value {
    refunds.iter().filter_map(|r| iso(r.get("at")).as_str().map(str::to_string)).max().map(Value::String).unwrap_or(Value::Null)
}

fn finalize(drafts: Vec<Draft>, status: &str) -> Vec<Value> {
    let dead = status == "rejected" || status == "cancelled";
    let resolved = status == "resolved";
    let mut current_taken = false;
    drafts
        .into_iter()
        .map(|d| {
            let (state, at) = if d.done {
                ("done", d.at)
            } else if d.skipped || dead {
                ("skipped", Value::Null)
            } else if resolved {
                (if d.optional { "upcoming" } else { "skipped" }, Value::Null)
            } else if !current_taken {
                current_taken = true;
                ("current", Value::Null)
            } else {
                ("upcoming", Value::Null)
            };
            json!({ "key": d.key, "label": d.label, "state": state, "at": at })
        })
        .collect()
}

/// `canRefund(..., {}).allowed` (bez `skip_goods_check`).
fn can_refund(kind: Option<&str>, status: &str, resolution: Option<&str>, goods_shipped: bool) -> bool {
    if request::is_final(Some(status)) || status == "pending" || (status != "approved" && status != "received") {
        return false;
    }
    if matches!(kind, Some("odstoupeni" | "vraceni")) {
        return !(status == "approved" && goods_shipped);
    }
    if status == "approved" {
        return matches!(resolution, Some("refund" | "discount"));
    }
    true
}

/// `planClaimCase` → `{case, steps, actions}`.
#[allow(clippy::too_many_arguments)]
fn plan_claim_case(req: &Value, flags: &super::list::Flags, _paid_online: bool, money: &MoneyState, production: Option<&Value>, order: &Value, items: &[Value]) -> Vec<(String, Value)> {
    let status = s(req, "status").unwrap_or("").to_string();
    let kind = s(req, "kind");
    let decided = status != "pending" && !status.is_empty();
    let refunds_v = request_refunds(req);
    let refunds: Vec<&Value> = refunds_v.iter().collect();
    let claim_case = classify(kind, flags);
    let n = |v: &Value, k: &str| to_number(v.get(k));
    let order_cancelled = truthy(order.get("canceled_at")) || s(order, "status") == Some("canceled");
    let deposit_paid = production.map(|p| n(p, "deposit_paid").max(0.0)).unwrap_or(0.0);
    let deposit_left = production.map(|p| round2(n(p, "deposit_paid") - n(p, "deposit_refunded")).max(0.0)).unwrap_or(0.0);
    let stage = production.and_then(|p| s(p, "stage"));
    let deposit_kept = s(req, "resolution_note").unwrap_or("").starts_with(DEPOSIT_KEPT_NOTE_PREFIX) || (stage == Some("cancelled") && deposit_left > MONEY_EPSILON);
    let resolution = s(req, "resolution");
    let resolution_text = resolution_label(resolution);

    let received = draft("received", "Přijato", true, iso(req.get("created_at")));
    let approved = || draft("approved", "Schváleno", decided, iso(req.get("decided_at")));
    let decided_step = draft("decided", if resolution_text.is_empty() { "Rozhodnuto (způsob)".to_string() } else { format!("Rozhodnuto — {resolution_text}") }, decided, iso(req.get("decided_at")));
    let goods_received = || Draft {
        skipped: !truthy(req.get("goods_received_at")) && resolution == Some("discount"),
        ..draft("goods_received", "Zboží přijato", truthy(req.get("goods_received_at")), iso(req.get("goods_received_at")))
    };
    let settled = !refunds.is_empty() && (money.remaining <= MONEY_EPSILON || status == "resolved");
    let refunded = || draft("refunded", "Peníze vráceny", settled, if settled { latest_at(&refunds) } else { Value::Null });
    let resolved_step = || draft("resolved", "Vyřízeno", status == "resolved", iso(req.get("resolved_at")));
    let order_cancelled_step = || Draft { optional: true, ..draft("order_cancelled", "Objednávka zrušena", order_cancelled, iso(order.get("canceled_at"))) };
    let deposit_refunds: Vec<&Value> = refunds.iter().copied().filter(|r| s(r, "scope") == Some("deposit")).collect();
    let deposit_step = || match production {
        Some(p) if deposit_paid > MONEY_EPSILON => {
            if deposit_left <= MONEY_EPSILON {
                let at = p.get("deposit_refunded_at").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| latest_at(&deposit_refunds));
                draft("deposit", "Záloha vrácena", true, at)
            } else if deposit_kept {
                let at = p.get("cancelled_at").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| iso(req.get("resolved_at")));
                draft("deposit", "Záloha ponechána", true, at)
            } else {
                draft("deposit", "Záloha: vrácena / ponechána", false, Value::Null)
            }
        }
        _ => Draft { skipped: true, ..draft("deposit", "Záloha (nebyla zaplacena)", false, Value::Null) },
    };
    let production_cancelled = || Draft {
        optional: true,
        ..draft("production_cancelled", "Zakázka zrušena", stage == Some("cancelled"), production.and_then(|p| p.get("cancelled_at")).filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null))
    };

    let mut drafts: Vec<Draft> = match claim_case {
        "cancel_unpaid" => vec![received, approved(), order_cancelled_step()],
        "cancel_paid_unshipped" => vec![received, approved(), refunded(), order_cancelled_step()],
        "withdrawal_shipped" | "return_shipped" => vec![received, approved(), goods_received(), refunded(), resolved_step(), order_cancelled_step()],
        "commission_cancel" => vec![received, approved(), deposit_step(), production_cancelled()],
        "mixed_cancel" => {
            let product_refunds: Vec<&Value> = refunds.iter().copied().filter(|r| s(r, "scope") != Some("deposit")).collect();
            let products_settled = !product_refunds.is_empty() && (round2(money.remaining - deposit_left) <= MONEY_EPSILON || status == "resolved");
            let refunded_products = Draft {
                skipped: !products_settled && product_refunds.is_empty() && round2(money.captured - deposit_paid) <= MONEY_EPSILON,
                ..draft("refunded_items", "Peníze vráceny za produkty", products_settled, if products_settled { latest_at(&product_refunds) } else { Value::Null })
            };
            let mut v = vec![received, approved()];
            if flags.goods_shipped {
                v.push(goods_received());
            }
            v.extend([refunded_products, deposit_step(), production_cancelled(), resolved_step()]);
            v
        }
        "edit_refund" => {
            let expected = round2(claim_line_items_of(req.get("line_items")).iter().map(|l| to_number(l.get("total"))).sum());
            let here = round2(refunds.iter().map(|r| to_number(r.get("amount"))).sum());
            let ok = !refunds.is_empty() && (here >= expected - MONEY_EPSILON || status == "resolved");
            vec![received, draft("refunded", "Peníze vráceny", ok, if ok { latest_at(&refunds) } else { Value::Null }), resolved_step()]
        }
        _ => {
            let money_resolution = matches!(resolution, Some("refund" | "discount"));
            let resolved_label = if !money_resolution && !resolution_text.is_empty() { format!("Vyřízeno — {resolution_text}") } else { "Vyřízeno".to_string() };
            let mut v = vec![received, decided_step, goods_received()];
            if money_resolution || !refunds.is_empty() {
                v.push(refunded());
            }
            v.push(Draft { label: resolved_label, ..resolved_step() });
            v
        }
    };

    if status == "rejected" {
        for d in drafts.iter_mut() {
            if d.key == "approved" || d.key == "decided" {
                *d = draft("rejected", "Zamítnuto", true, iso(req.get("decided_at")));
            }
        }
    } else if status == "cancelled" {
        let last_done = drafts.iter().rposition(|d| d.done).map(|i| i + 1).unwrap_or(0);
        drafts.insert(last_done, draft("cancelled", "Žádost stornována", true, iso(req.get("updated_at"))));
    }

    let open = !request::is_final(Some(&status));
    let pending = status == "pending";
    let refundable = can_refund(kind, &status, resolution, flags.goods_shipped) && money.remaining > MONEY_EPSILON;
    let pure_commission = flags.is_commission && !flags.is_mixed;
    let edit_refund = kind == Some("uprava");
    let withdrawal = matches!(kind, Some("odstoupeni" | "vraceni"));
    let refund_items = refundable && items.iter().any(|i| to_number(i.get("refundable_quantity")) > 0.0 && to_number(i.get("refundable_amount")) > MONEY_EPSILON);
    let actions = json!({
        "approve": pending,
        "reject": pending,
        "received": status == "approved" && !edit_refund && !(withdrawal && !flags.goods_shipped),
        "refund_items": refund_items,
        "refund_all": refundable && !edit_refund,
        "refund_deposit": refundable && production.is_some() && deposit_left > MONEY_EPSILON,
        "resolve": status == "approved" || status == "received",
        "cancel_order": withdrawal && decided && status != "rejected" && status != "cancelled" && (status == "resolved" || money.remaining <= MONEY_EPSILON) && !order_cancelled && !(pure_commission && production.is_some()),
        "cancel_production": production.is_some() && stage != Some("cancelled") && (matches!(kind, Some("reklamace" | "vraceni" | "odstoupeni")) || kind == Some("zruseni_zakazky")) && matches!(status.as_str(), "approved" | "received" | "resolved"),
        "cancel_request": open,
    });
    vec![("case".into(), json!(claim_case)), ("steps".into(), Value::Array(finalize(drafts, &status))), ("actions".into(), actions)]
}
