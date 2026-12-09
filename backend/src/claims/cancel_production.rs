//! „Zrušit zakázku“ ze žádosti (`lib/claims/cancel-production-action.ts`,
//! `cancelProductionForClaim`) — `POST /admin/return-requests/:id/cancel-production`
//! a poslední krok zrušení zakázky zákazníkem / po nezaplaceném doplatku.
//!
//! Pořadí jako v TS: kontrola žádosti a zálohy (vrácená, nebo výslovně ponechaná) →
//! výrobní příkaz `cancelled` se záznamem kdo a v jaké fázi → objednávka:
//! - **čistá zakázka** (žádné další zboží): bez zbylých zachycených peněz nativní zrušení
//!   (`cancelOrderNatively`), s ponechanou zálohou fáze Zrušeno a nativní dokončení,
//! - **smíšená objednávka**: řádek zakázky (a jeho balné) pryč nativní úpravou objednávky
//!   (`beginOrderEdit` → počet 0 → `confirmOrderEditRequest`), otevřená kolekce doplatku
//!   téhle zakázky smazaná; ostatní zboží jede dál,
//!
//! → žádost `resolution_note`, vyřízená, když už nic nečeká (protokol, e-mail o vyřízení).
//!
//! Úprava tu slevy nepřepočítává (`beginOrderEditOrderWorkflow` bez `carry_over_promotions` →
//! `computeAdjustmentsForPreviewWorkflow` nic nespočítá) — slevy zbylých řádků (i slevový kód)
//! se jen přenesou do nové verze. Smíšená objednávka se slevovým kódem proto jde stejnou cestou.

use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Map, Value};

use super::{
    admin::{self as adm, fmt, text},
    money::{money_state, order_requests},
    production::{self, deposit_refundable, paid_remaining},
    refund, request,
};
use crate::{
    error::{ApiError, ApiResult},
    provoz::{customer_email as ce, Ctx},
    store::orders::claims::rules::{is_claim_kind, is_mto_item, s, to_date, MONEY_EPSILON},
    AppState,
};

/// Záznam o zrušení na zakázce (`ProductionCancellationRecord`).
#[derive(Clone, Debug)]
pub struct Record {
    pub cancelled_by: String,
    /// `None` = podle `production_start_notified_at`.
    pub phase: Option<String>,
    pub refund_amount: f64,
}

#[derive(Clone, Debug, Default)]
pub struct Body {
    pub production_order_id: Option<String>,
    pub keep_deposit: bool,
    pub note: Option<String>,
    pub cancellation: Option<Record>,
}

/// Výsledek (`CancelProductionResult`).
pub struct Outcome {
    pub value: Value,
    pub order_cancelled: bool,
    pub items_removed: u32,
}

fn num(b: &Value, k: &str) -> f64 {
    ce::to_number(b.get(k))
}

/// `cancelProductionForClaim`.
pub async fn cancel_for_claim(state: &Arc<AppState>, ctx: &Ctx, request_id: &str, body: &Body, actor: Option<String>, send_email: bool) -> ApiResult<Outcome> {
    let r = request::retrieve(&ctx.db, request_id).await?;
    if !is_claim_kind(s(&r, "kind")) && s(&r, "kind") != Some("zruseni_zakazky") {
        return Err(ApiError::NotAllowed("Zakázku lze zrušit jen ze žádosti o odstoupení, vrácení zboží nebo reklamaci.".into()));
    }
    if matches!(s(&r, "status"), Some("rejected" | "cancelled")) {
        return Err(ApiError::NotAllowed("Žádost byla zamítnuta nebo stornována — zakázka se neruší.".into()));
    }
    if s(&r, "status") == Some("pending") {
        return Err(ApiError::NotAllowed("Žádost napřed schvalte — zakázka se ruší až po rozhodnutí.".into()));
    }
    let order_id = s(&r, "order_id").unwrap_or("").to_string();
    let Some(m) = refund::load(ctx, &order_id).await? else { return Err(ApiError::NotFound("Objednávka k této žádosti nebyla nalezena.".into())) };
    let order = m.order.clone();
    let productions = production::load_all(&ctx.db, &order_id).await?;
    if productions.is_empty() {
        return Err(ApiError::NotFound("K této objednávce není zakázková výroba — není co rušit.".into()));
    }
    // `commissionIdFromRequestLines`: řádek žádosti ↔ `production_order.line_item_id`.
    let target = body.production_order_id.clone().or_else(|| {
        let lines: Vec<String> = r.get("line_items").and_then(Value::as_array).into_iter().flatten().filter_map(|l| l.get("line_item_id").map(crate::body::js_string)).filter(|x| !x.is_empty()).collect();
        let matched: Vec<&production::Loaded> = productions.iter().filter(|p| s(&p.po, "line_item_id").is_some_and(|li| lines.iter().any(|x| x == li))).collect();
        (matched.len() == 1).then(|| s(&matched[0].po, "id").unwrap_or("").to_string())
    });
    let Some(l) = production::load_single(&ctx.db, &order_id, target.as_deref(), "zrušení zakázky").await? else {
        return Err(ApiError::NotFound("K této objednávce není zakázková výroba — není co rušit.".into()));
    };
    if s(&l.block, "stage") == Some("cancelled") {
        return Err(ApiError::NotAllowed("Zakázka už je zrušená.".into()));
    }
    let currency = s(&order, "currency_code").unwrap_or("czk").to_string();
    let requests = order_requests(&ctx.db, &order_id).await?;
    let st = money_state(&order, &requests);
    let left = deposit_refundable(&l.block);
    if left > MONEY_EPSILON && !body.keep_deposit {
        return Err(ApiError::NotAllowed(format!("Nejdřív rozhodněte o záloze {}: vraťte ji („Vrátit zálohu“), nebo výslovně zvolte „Zálohu nevracet“.", fmt(left, &currency))));
    }
    let user_note = body.note.as_deref().map(str::trim).filter(|n| !n.is_empty()).map(String::from);
    let deposit = if left > MONEY_EPSILON { "kept" } else if num(&l.block, "deposit_paid") > MONEY_EPSILON { "refunded" } else { "none" };
    let deposit_text = match deposit {
        "kept" => format!("Záloha ponechána: {}", fmt(left, &currency)),
        "refunded" => "Záloha vrácena".into(),
        _ => "Záloha nebyla zaplacena".into(),
    };
    let resolution_note = [Some(deposit_text.clone()), user_note].into_iter().flatten().collect::<Vec<_>>().join(" — ");

    // Řádky, které jdou z objednávky pryč (§ 0c: jen řádek zakázky a jeho balné).
    let items: Vec<Value> = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let goods: Vec<&Value> = items.iter().filter(|i| !ce::is_service_line(i)).collect();
    let own_id = s(&l.po, "line_item_id").filter(|x| !x.is_empty()).map(String::from);
    let own = own_id.as_deref().and_then(|id| goods.iter().find(|i| s(i, "id") == Some(id)).copied());
    let remove: Vec<(String, f64)> = match &own_id {
        Some(id) => {
            let mut v = Vec::new();
            if let Some(o) = own {
                v.push((id.clone(), ce::line_quantity_of(o)));
                if let Some(variant) = s(o, "variant_id") {
                    if let Some(p) = items.iter().find(|i| ce::is_packaging_line(i) && i.get("metadata").and_then(|m| m.get("packaging_variant_id")).map(crate::body::js_string).as_deref() == Some(variant)) {
                        v.push((s(p, "id").unwrap_or("").to_string(), ce::line_quantity_of(p)));
                    }
                }
            }
            v
        }
        None => goods.iter().filter(|i| is_mto_item(Some(i))).map(|i| (s(i, "id").unwrap_or("").to_string(), ce::line_quantity_of(i))).collect(),
    };
    let has_regular = match &own_id {
        Some(id) => goods.iter().any(|i| s(i, "id") != Some(id.as_str())),
        None => goods.iter().any(|i| !is_mto_item(Some(i))),
    };

    // 1) výrobní strana.
    let po_id = s(&l.po, "id").unwrap_or("").to_string();
    let record = body.cancellation.clone().unwrap_or(Record {
        cancelled_by: "seller".into(),
        phase: None,
        refund_amount: if has_regular { num(&l.block, "deposit_refunded") } else { st.refunded },
    });
    let phase = record.phase.clone().unwrap_or_else(|| if to_date(l.po.get("production_start_notified_at")).is_some() { "after_production".into() } else { "before_production".into() });
    production::cancel_stage(&ctx.db, &po_id, Some((&record.cancelled_by, &phase, Some(record.refund_amount)))).await?;
    let mut msgs = vec![format!("Zakázka zrušena, výrobní příkaz uzavřen ({}).", if deposit == "kept" { format!("záloha {} ponechána", fmt(left, &currency)) } else { deposit_text.to_lowercase() })];

    // 2) objednávka.
    let display = crate::body::js_string(order.get("display_id").unwrap_or(&Value::Null));
    let (mut order_cancelled, mut order_completed, mut removed) = (false, false, 0u32);
    if !has_regular {
        if st.remaining > MONEY_EPSILON {
            let _ = crate::admin::write::merchant_orders::reconcile_stage_by(ctx, &order_id, "cancelled", actor.as_deref()).await;
            let ost = s(&order, "status").unwrap_or("");
            let canceled_at: Option<Option<chrono::DateTime<Utc>>> = sqlx::query_scalar(r#"select canceled_at from "order" where id = $1"#).bind(&order_id).fetch_optional(&ctx.db).await?;
            if ost == "canceled" || ost == "completed" || canceled_at.flatten().is_some() {
                msgs.push(format!("Objednávka #{display} už je {}, záloha {} ponechána.", if ost == "completed" { "dokončená" } else { "zrušená" }, fmt(left, &currency)));
            } else {
                sqlx::query(r#"update "order" set status = 'completed', updated_at = now() where id = $1"#).bind(&order_id).execute(&ctx.db).await?;
                crate::order_engine::events::dispatch(state, crate::order_engine::events::OrderEvent::OrderCompleted { order_id: order_id.clone() }).await;
                order_completed = true;
                msgs.push(format!("Objednávka #{display} dokončena, záloha {} ponechána — faktura za zálohu platí.", fmt(left, &currency)));
            }
        } else {
            let res = super::routes::cancel_order_natively(state, &order_id, &display, actor.clone()).await;
            order_cancelled = res.get("cancelled") == Some(&json!(true));
            msgs.push(s(&res, "message").unwrap_or("").to_string());
        }
    } else {
        if remove.is_empty() {
            msgs.push("Objednávka zůstává — ostatní položky jedou dál.".into());
        } else {
            match remove_order_lines(ctx, &order_id, &remove, actor.as_deref()).await {
                Ok(()) => {
                    removed = remove.len() as u32;
                    msgs.push(format!("Zakázková položka odebrána z objednávky úpravou ({removed} {}), ostatní položky zůstávají.", if removed == 1 { "řádek" } else { "řádky" }));
                }
                Err(e) => msgs.push(format!("Zakázkovou položku se nepodařilo z objednávky odebrat ({}) — odeberte ji ručně úpravou objednávky.", error_text(&e))),
            }
        }
        // Otevřená výzva k doplatku TÉTO zakázky by držela ostatní zboží na bráně odeslání.
        if let Some(pc) = crate::checkout::commission::open_balance_collection(&ctx.db, &order_id, Some(&po_id)).await? {
            match delete_collection(ctx, &pc).await {
                Ok(()) => msgs.push("Otevřená výzva k doplatku zrušena.".into()),
                Err(e) => msgs.push(format!("Otevřenou výzvu k doplatku se nepodařilo zrušit ({}).", error_text(&e))),
            }
        }
    }

    // 3) žádost — vyřídit, když už nic nečeká.
    let has_selection = !crate::store::orders::claims::rules::claim_line_items_of(r.get("line_items")).is_empty();
    let regular_pending = refund::regular_pending(&order, &requests, &r);
    let resolve_now = s(&r, "status") == Some("resolved") || !has_regular || st.remaining <= MONEY_EPSILON || (has_selection && !regular_pending);
    let now = Utc::now();
    let mut pt = Map::new();
    pt.insert("resolution_note".into(), json!(resolution_note));
    let was_resolved = s(&r, "status") == Some("resolved");
    if resolve_now && !was_resolved {
        pt.insert("status".into(), json!("resolved"));
        pt.insert("resolved_at".into(), json!(crate::db::iso(now)));
        pt.insert("resolution".into(), json!(text(&r, "resolution").unwrap_or_else(|| "refund".into())));
    }
    let mut updated = request::update(&ctx.db, request_id, pt).await?;
    if resolve_now && !was_resolved {
        let url = adm::regenerate_protocol(
            ctx,
            &updated,
            adm::Regen { outcome: adm::decision_outcome(&updated), note: Some(resolution_note.clone()), decided_at: now, confirmation: true, refunds: adm::protocol_refunds_of(&updated, &currency) },
        )
        .await;
        if send_email {
            adm::send_resolved_email(ctx, &updated, url.as_deref(), &currency, Some(&resolution_note), None).await;
            msgs.push("Žádost je vyřízená, zákazník dostal potvrzení.".into());
        } else {
            msgs.push("Žádost je vyřízená.".into());
        }
        updated = request::retrieve(&ctx.db, request_id).await?;
        if let Some(u) = url {
            updated["protocol_url"] = json!(u);
        }
    } else if !resolve_now {
        msgs.push("Žádost zůstává otevřená — zbývá vyřídit běžné položky (vrátit peníze za vybrané položky, nebo „Vyřízeno“).".into());
    }
    let value = json!({
        "cancelled": true,
        "order_cancelled": order_cancelled,
        "order_completed": order_completed,
        "items_removed": removed,
        "deposit": deposit,
        "status": s(&updated, "status"),
        "return_request": updated,
        "message": msgs.join(" "),
    });
    let _ = paid_remaining;
    Ok(Outcome { value, order_cancelled, items_removed: removed })
}

fn error_text(e: &ApiError) -> String {
    match e {
        ApiError::Json(_, v) => s(v, "message").unwrap_or("").to_string(),
        ApiError::Db(_) | ApiError::Other(_) => "An unknown error occurred.".into(),
        other => other.to_string(),
    }
}

/// `removeOrderLines`: nativní úprava objednávky — změna `edit` (popis „Zrušení zakázky —
/// odebrání zakázkové položky…“) s akcemi `ITEM_UPDATE` na 0 ks, pak
/// `confirmOrderEditRequestWorkflow` (nová verze, rezervace, platební kolekce). Při chybě
/// se rozpracovaná úprava zruší.
async fn remove_order_lines(ctx: &Ctx, order_id: &str, lines: &[(String, f64)], actor: Option<&str>) -> ApiResult<()> {
    let mut tx = ctx.db.begin().await?;
    let version: i32 = sqlx::query_scalar(r#"select version from "order" where id = $1"#).bind(order_id).fetch_one(&mut *tx).await?;
    let active: bool = sqlx::query_scalar("select exists(select 1 from order_change where order_id = $1 and status::text in ('pending', 'requested') and deleted_at is null)")
        .bind(order_id)
        .fetch_one(&mut *tx)
        .await?;
    if active {
        return Err(ApiError::Invalid(format!("Order ({order_id}) already has an existing active order change")));
    }
    let change_id = crate::ids::entity_id("ordch");
    let mut c = Map::new();
    c.insert("id".into(), json!(change_id));
    c.insert("order_id".into(), json!(order_id));
    c.insert("version".into(), json!(version + 1));
    c.insert("change_type".into(), json!("edit"));
    c.insert("description".into(), json!("Zrušení zakázky — odebrání zakázkové položky (Reklamace a zrušení)"));
    c.insert("created_by".into(), json!(actor));
    c.insert("status".into(), json!("pending"));
    crate::admin::write::wdb::insert(&mut *tx, "order_change", &c).await?;
    for (id, q) in lines {
        let mut a = Map::new();
        a.insert("id".into(), json!(crate::ids::entity_id("ordchact")));
        a.insert("order_change_id".into(), json!(change_id));
        a.insert("order_id".into(), json!(order_id));
        a.insert("version".into(), json!(version + 1));
        a.insert("action".into(), json!("ITEM_UPDATE"));
        a.insert("details".into(), json!({ "reference_id": id, "quantity": 0, "quantity_diff": crate::db::num_json(-q) }));
        a.insert("applied".into(), json!(false));
        crate::admin::write::wdb::insert(&mut *tx, "order_change_action", &a).await?;
    }
    tx.commit().await?;
    if let Err(e) = crate::order_engine::edit::confirm_edit(ctx, &change_id, actor).await {
        // `cancelBeginOrderEditWorkflow`: změna i akce měkce pryč.
        let mut tx = ctx.db.begin().await?;
        crate::order_engine::returns::soft_delete_change(&mut tx, &change_id).await?;
        tx.commit().await?;
        return Err(e);
    }
    Ok(())
}

/// `deleteOrderPaymentCollections`: odkazy (objednávka, košík) a kolekce s relacemi měkce pryč.
pub(crate) async fn delete_collection(ctx: &Ctx, pc_id: &str) -> ApiResult<()> {
    let mut tx = ctx.db.begin().await?;
    for (table, col) in [("order_payment_collection", "payment_collection_id"), ("cart_payment_collection", "payment_collection_id"), ("payment_session", "payment_collection_id")] {
        let ids: Vec<String> = sqlx::query_scalar(&format!("select id from {table} where {col} = $1 and deleted_at is null")).bind(pc_id).fetch_all(&mut *tx).await?;
        crate::admin::write::wdb::soft_delete_ids(&mut tx, table, &ids).await?;
    }
    crate::admin::write::wdb::soft_delete_ids(&mut tx, "payment_collection", &[pc_id.to_string()]).await?;
    tx.commit().await?;
    Ok(())
}
