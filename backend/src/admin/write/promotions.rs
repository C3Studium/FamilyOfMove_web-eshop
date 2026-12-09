//! Slevové kódy — `createPromotionsWorkflow`, `updatePromotionsWorkflow`,
//! `deletePromotionsWorkflow`.
//!
//! Rust umí kód „na celou objednávku“ (procento / pevná částka, bez pravidel, bez kampaně):
//! řádek `promotion` + `promotion_application_method`. Úprava jen stavových polí (stav,
//! kód, automatická, limit), smazání = měkké smazání akce (metoda zůstane, jako v Meduse).
//! Díl 7: pravidla akce (`rules` — atribut, operátor, hodnoty: `promotion_rule`,
//! `promotion_rule_value`, spojení `promotion_promotion_rule`) a existující kampaň.
//! `rs/feat-admin`: celé založení akce (`createPromotions_`) — cílení na položky a dopravu
//! (`allocation`, `max_quantity`, `target_rules`), „kup X dostaneš Y“ (`buy_rules`,
//! `apply_to_quantity`, `buy_rules_min_quantity`), nová kampaň v těle i s rozpočtem (počet,
//! útrata v měně metody), limit použití; chyby modulu (`validateApplicationMethodAttributes`,
//! kampaň nenalezena, měna rozpočtu) jako Medusa. Medusa: tvar mimo zod (hlášky zodu),
//! obsazený kód nebo identifikátor kampaně.
//! Workflow akcí nevydávají události, které by projekt poslouchal (obchod obnoví jen
//! obecná obnova po zápisu).

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};

use super::{
    products::raw,
    Raw,
    wdb,
};
use crate::{error::ApiResult, ids, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/promotions", post(create)).route("/admin/promotions/{id}", post(update).delete(delete))
}

/// Odpověď jako `refetchPromotion` (GET detail s `fields` z dotazu).
async fn respond(state: Arc<AppState>, id: String, raw: &Raw) -> Response {
    let mut req = Request::new(Body::empty());
    *req.uri_mut() = raw.uri.clone();
    *req.headers_mut() = raw.headers.clone();
    crate::admin::special::promotion_retrieve(State(state), Path(id), req).await
}

async fn code_taken(state: &AppState, code: &str, except: &str) -> bool {
    sqlx::query_scalar::<_, i64>("select count(*) from promotion where code = $1 and deleted_at is null and id <> $2")
        .bind(code)
        .bind(except)
        .fetch_one(&state.db)
        .await
        .map(|n| n > 0)
        .unwrap_or(true)
}

/// Tvar těla, který projde zodem (`AdminCreatePromotion`); co ne → Medusa (i s hláškou zodu).
fn create_shape_ok(body: &wdb::Obj) -> bool {
    let keys_ok = body.keys().all(|k| matches!(k.as_str(), "code" | "type" | "status" | "is_automatic" | "is_tax_inclusive" | "application_method" | "rules" | "campaign_id" | "campaign" | "limit"));
    let rules_ok = |v: Option<&Value>| v.is_none_or(|r| r.as_array().is_some_and(|a| a.iter().all(rule_ok)));
    let opt_num = |v: Option<&Value>| v.is_none_or(|x| x.is_null() || x.is_number());
    let method_ok = body.get("application_method").and_then(Value::as_object).is_some_and(|m| {
        m.keys().all(|k| matches!(k.as_str(), "description" | "value" | "currency_code" | "max_quantity" | "type" | "target_type" | "allocation" | "target_rules" | "buy_rules" | "apply_to_quantity" | "buy_rules_min_quantity"))
            && m.get("value").is_some_and(Value::is_number)
            && matches!(m.get("type").and_then(Value::as_str), Some("fixed" | "percentage"))
            && matches!(m.get("target_type").and_then(Value::as_str), Some("order" | "items" | "shipping_methods"))
            && m.get("allocation").is_none_or(|a| matches!(a.as_str(), Some("each" | "across" | "once")))
            && m.get("description").is_none_or(|d| d.is_string() || d.is_null())
            && m.get("currency_code").is_none_or(|d| d.is_string() || d.is_null())
            && opt_num(m.get("max_quantity"))
            && opt_num(m.get("apply_to_quantity"))
            && opt_num(m.get("buy_rules_min_quantity"))
            && rules_ok(m.get("target_rules"))
            && rules_ok(m.get("buy_rules"))
    });
    let campaign_ok = body.get("campaign").is_none_or(|c| c.as_object().is_some_and(campaign_shape_ok));
    let code_ok = body.get("code").and_then(Value::as_str).is_some();
    let ty = body.get("type").and_then(Value::as_str);
    // `promoRefinement`: kampaň i `campaign_id` naráz ne; „kup X“ s pravidly nákupu a množstvími.
    let refine = !(body.get("campaign").is_some() && body.get("campaign_id").is_some_and(|c| !c.is_null() && c.as_str() != Some("")))
        && (ty != Some("buyget") || {
            let m = &body["application_method"];
            m.get("buy_rules").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) && m.get("apply_to_quantity").is_some() && m.get("buy_rules_min_quantity").is_some()
        });
    let limit_ok = body.get("limit").is_none_or(|l| l.is_null() || l.as_i64().is_some_and(|n| n >= 1) || l.as_f64().is_some_and(|n| n >= 1.0 && n.fract() == 0.0));
    let auto_limit = body.get("is_automatic").and_then(Value::as_bool) == Some(true) && body.get("limit").is_some_and(|l| !l.is_null());
    keys_ok
        && code_ok
        && matches!(ty, Some("standard" | "buyget"))
        && body.get("status").is_none_or(|s| matches!(s.as_str(), Some("draft" | "active" | "inactive")))
        && body.get("is_automatic").is_none_or(Value::is_boolean)
        && body.get("is_tax_inclusive").is_none_or(Value::is_boolean)
        && rules_ok(body.get("rules"))
        && body.get("campaign_id").is_none_or(|c| c.is_null() || c.is_string())
        && method_ok
        && campaign_ok
        && refine
        && limit_ok
        && !auto_limit
}

/// `CreateCampaign` (+ `CreateCampaignBudget` s upřesněními).
fn campaign_shape_ok(c: &wdb::Obj) -> bool {
    let date_ok = |v: Option<&Value>| v.is_none_or(|d| d.is_null() || d.as_str().is_some_and(|s| parse_date(s).is_some()));
    let budget_ok = c.get("budget").is_none_or(|b| {
        b.is_null()
            || b.as_object().is_some_and(|b| {
                let ty = b.get("type").and_then(Value::as_str);
                let cur = b.get("currency_code").and_then(Value::as_str).filter(|x| !x.is_empty());
                let attr = b.get("attribute").and_then(Value::as_str).filter(|x| !x.is_empty());
                b.keys().all(|k| matches!(k.as_str(), "type" | "limit" | "currency_code" | "attribute"))
                    && matches!(ty, Some("spend" | "usage" | "use_by_attribute" | "spend_by_attribute"))
                    && b.get("limit").is_none_or(|l| l.is_null() || l.is_number())
                    && b.get("currency_code").is_none_or(|x| x.is_null() || x.is_string())
                    && b.get("attribute").is_none_or(|x| x.is_null() || x.is_string())
                    && (ty != Some("spend") || cur.is_some())
                    && (ty != Some("usage") || cur.is_none())
                    && (attr.is_some() || !matches!(ty, Some("use_by_attribute" | "spend_by_attribute")))
            })
    });
    c.keys().all(|k| matches!(k.as_str(), "name" | "campaign_identifier" | "description" | "budget" | "starts_at" | "ends_at"))
        && c.get("name").is_some_and(Value::is_string)
        && c.get("campaign_identifier").is_some_and(Value::is_string)
        && c.get("description").is_none_or(|d| d.is_null() || d.is_string())
        && date_ok(c.get("starts_at"))
        && date_ok(c.get("ends_at"))
        && budget_ok
}

/// `z.coerce.date()` nad textem ISO (jiné tvary JS data → Medusa).
fn parse_date(s: &str) -> Option<String> {
    if let Ok(d) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(crate::db::iso(d.with_timezone(&chrono::Utc)));
    }
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok().and_then(|d| d.and_hms_opt(0, 0, 0)).map(|d| crate::db::iso(d.and_utc()))
}

/// `value || jiné` v JS: 0, `null` a chybějící se počítají jako nezadané.
fn truthy_num(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|n| *n != 0.0)
}

/// `validateApplicationMethodAttributes(data, promotion)` při založení (metoda akce ještě není).
fn validate_method(m: &Value, promo_type: &str) -> Result<(), String> {
    let buy_min = truthy_num(m.get("buy_rules_min_quantity"));
    let apply_to = truthy_num(m.get("apply_to_quantity"));
    let target = m.get("target_type").and_then(Value::as_str).unwrap_or("");
    let ty = m.get("type").and_then(Value::as_str).unwrap_or("");
    let value = m.get("value").and_then(Value::as_f64).unwrap_or(0.0);
    let max_q = truthy_num(m.get("max_quantity"));
    let allocation = m.get("allocation").and_then(Value::as_str).filter(|a| !a.is_empty());
    if ty == "percentage" && (value <= 0.0 || value > 100.0) {
        return Err("Application Method value should be a percentage number between 0 and 100".into());
    }
    if promo_type == "buyget" {
        if apply_to.is_none() {
            return Err("apply_to_quantity is a required field for Promotion type of buyget".into());
        }
        if buy_min.is_none() {
            return Err("buy_rules_min_quantity is a required field for Promotion type of buyget".into());
        }
        let Some(mq) = max_q else {
            return Err("application_method.max_quantity is a required field for Promotion type of buyget".into());
        };
        let at = apply_to.unwrap_or(0.0);
        if mq < at {
            return Err(format!("max_quantity ({}) must be greater than or equal to apply_to_quantity ({}) for BUYGET promotions.", crate::body::js_string(&json!(mq)), crate::body::js_string(&json!(at))));
        }
    }
    if allocation == Some("across") && max_q.is_some() {
        return Err("application_method.max_quantity is not allowed to be set for allocation (across)".into());
    }
    if matches!(target, "shipping_methods" | "items") && !matches!(allocation, Some("across" | "each" | "once")) {
        return Err("application_method.allocation should be either 'across OR each OR once' when application_method.target_type is either 'shipping_methods OR items'".into());
    }
    if matches!(allocation, Some("each" | "once")) && max_q.is_none() {
        return Err("application_method.max_quantity is required when application_method.allocation is 'each OR once'".into());
    }
    if allocation == Some("once") && target == "order" {
        return Err("application_method.allocation 'once' is not compatible with target_type 'order'".into());
    }
    Ok(())
}

/// `createPromotionsWorkflow` → `promotionModule.createPromotions_` pro jednu akci: akce,
/// metoda, pravidla akce, nová kampaň (+ rozpočet) nebo existující, pravidla cílení a nákupu
/// (`application_method_target_rules` / `_buy_rules`).
async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response() };
    let code = body.get("code").and_then(Value::as_str).unwrap_or("").to_string();
    if !create_shape_ok(&body) || code.is_empty() {
        return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response();
    }
    // Obsazený kód / identifikátor kampaně: chyba unikátního indexu (`Promotion with code: …,
    // already exists.`) — kód při založení akce, kampaň až po metodě a pravidlech.
    let code_dup = code_taken(&state, &code, "").await;
    let campaign_dup: Option<String> = match body.get("campaign").and_then(|c| c.get("campaign_identifier")).and_then(Value::as_str) {
        Some(ident) => sqlx::query_scalar::<_, bool>("select exists(select 1 from promotion_campaign where campaign_identifier = $1 and deleted_at is null)")
            .bind(ident)
            .fetch_one(&state.db)
            .await
            .unwrap_or(true)
            .then(|| ident.to_string()),
        None => None,
    };
    let promo_type = body.get("type").and_then(Value::as_str).unwrap_or("standard").to_string();
    let campaign_id = body.get("campaign_id").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_string);
    let campaign = body.get("campaign").and_then(Value::as_object).cloned();
    let m = body["application_method"].clone();
    let rules_of = |v: &Value, k: &str| v.get(k).and_then(Value::as_array).cloned().unwrap_or_default();
    let target_rules = rules_of(&m, "target_rules");
    let buy_rules = rules_of(&m, "buy_rules");
    // Chyba modulu → 400/404 jako Medusa (zápis v transakci se zahodí).
    let r: ApiResult<String> = async {
        let mut tx = state.db.begin().await?;
        if let Some(c) = &campaign_id {
            let found: bool = sqlx::query_scalar("select exists(select 1 from promotion_campaign where id = $1 and deleted_at is null)").bind(c).fetch_one(&mut *tx).await.map_err(crate::error::ApiError::from)?;
            if !found {
                return Err(crate::error::ApiError::NotFound(format!("Could not find campaign with id - {c}")).into());
            }
        }
        // Rozpočet za útratu jen u nové kampaně (u `campaign_id` Medusa měnu nehlídá).
        if let Some(b) = campaign.as_ref().and_then(|c| c.get("budget")).filter(|b| b.get("type").and_then(Value::as_str) == Some("spend")) {
            if b.get("currency_code").and_then(Value::as_str).filter(|x| !x.is_empty()) != m.get("currency_code").and_then(Value::as_str) {
                return Err(crate::error::ApiError::Invalid("Currency between promotion and campaigns should match".into()).into());
            }
        }
        let pid = ids::entity_id("promo");
        if code_dup {
            return Err(crate::error::ApiError::Invalid(format!("Promotion with code: {code}, already exists.")));
        }
        let mut p = wdb::Obj::new();
        p.insert("id".into(), json!(pid));
        p.insert("code".into(), json!(code));
        p.insert("campaign_id".into(), json!(campaign_id));
        p.insert("is_automatic".into(), body.get("is_automatic").cloned().unwrap_or(json!(false)));
        p.insert("is_tax_inclusive".into(), body.get("is_tax_inclusive").cloned().unwrap_or(json!(false)));
        p.insert("type".into(), json!(promo_type));
        p.insert("status".into(), body.get("status").cloned().unwrap_or(json!("draft")));
        p.insert("limit".into(), body.get("limit").cloned().unwrap_or(Value::Null));
        p.insert("used".into(), json!(0));
        p.insert("metadata".into(), Value::Null);
        wdb::insert(&mut tx, "promotion", &p).await?;
        if m.get("target_type").and_then(Value::as_str) == Some("order") && !target_rules.is_empty() {
            return Err(crate::error::ApiError::Invalid("Target rules for application method with target type (order) is not allowed".into()).into());
        }
        if promo_type == "buyget" && target_rules.is_empty() {
            return Err(crate::error::ApiError::Invalid("Target rules are required for buyget promotion type".into()).into());
        }
        validate_method(&m, &promo_type).map_err(crate::error::ApiError::Invalid)?;
        insert_rules(&mut tx, &pid, body.get("rules").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])).await?;
        let aid = ids::entity_id("proappmet");
        let mut a = wdb::Obj::new();
        a.insert("id".into(), json!(aid));
        a.insert("value".into(), m["value"].clone());
        a.insert("raw_value".into(), json!({ "value": crate::body::js_string(&m["value"]), "precision": 20 }));
        a.insert("currency_code".into(), m.get("currency_code").cloned().unwrap_or(Value::Null));
        for k in ["max_quantity", "apply_to_quantity", "buy_rules_min_quantity"] {
            a.insert(k.into(), m.get(k).cloned().unwrap_or(Value::Null));
        }
        a.insert("type".into(), m["type"].clone());
        a.insert("target_type".into(), m["target_type"].clone());
        a.insert("allocation".into(), m.get("allocation").cloned().unwrap_or(Value::Null));
        a.insert("promotion_id".into(), json!(pid));
        // `description` metody tabulka nemá (MikroORM ho zahodí).
        wdb::insert(&mut tx, "promotion_application_method", &a).await?;
        if let Some(c) = &campaign {
            if let Some(ci) = &campaign_dup {
                return Err(crate::error::ApiError::Invalid(format!("Promotion campaign with campaign_identifier: {ci}, already exists.")));
            }
            let cid = ids::entity_id("procamp");
            let mut row = wdb::Obj::new();
            row.insert("id".into(), json!(cid));
            row.insert("name".into(), c["name"].clone());
            row.insert("campaign_identifier".into(), c["campaign_identifier"].clone());
            row.insert("description".into(), c.get("description").cloned().unwrap_or(Value::Null));
            for k in ["starts_at", "ends_at"] {
                row.insert(k.into(), c.get(k).and_then(Value::as_str).and_then(parse_date).map(Value::String).unwrap_or(Value::Null));
            }
            wdb::insert(&mut tx, "promotion_campaign", &row).await?;
            if let Some(b) = c.get("budget").and_then(Value::as_object) {
                let mut row = wdb::Obj::new();
                row.insert("id".into(), json!(ids::entity_id("probudg")));
                row.insert("type".into(), b["type"].clone());
                row.insert("campaign_id".into(), json!(cid));
                let limit = b.get("limit").cloned().unwrap_or(Value::Null);
                row.insert("raw_limit".into(), if limit.is_null() { Value::Null } else { json!({ "value": crate::body::js_string(&limit), "precision": 20 }) });
                row.insert("limit".into(), limit);
                row.insert("used".into(), json!(0));
                row.insert("raw_used".into(), json!({ "value": "0", "precision": 20 }));
                row.insert("currency_code".into(), b.get("currency_code").cloned().unwrap_or(Value::Null));
                row.insert("attribute".into(), b.get("attribute").cloned().unwrap_or(Value::Null));
                wdb::insert(&mut tx, "promotion_campaign_budget", &row).await?;
            }
            // `addPromotionsToCampaign`.
            sqlx::query("update promotion set campaign_id = $2, updated_at = now() where id = $1").bind(&pid).bind(&cid).execute(&mut *tx).await.map_err(crate::error::ApiError::from)?;
        }
        insert_method_rules(&mut tx, &aid, "application_method_target_rules", &target_rules).await?;
        if !buy_rules.is_empty() {
            if promo_type == "standard" {
                return Err(crate::error::ApiError::Invalid("Can't add buy rules to a standard promotion".into()).into());
            }
            insert_method_rules(&mut tx, &aid, "application_method_buy_rules", &buy_rules).await?;
        }
        tx.commit().await.map_err(crate::error::ApiError::from)?;
        Ok(pid)
    }
    .await;
    match r {
        Ok(id) => respond(state, id, &raw).await,
        Err(e) => e.into_response(),
    }
}
async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response() };
    let ok = body.iter().all(|(k, v)| match k.as_str() {
        "status" => matches!(v.as_str(), Some("draft" | "active" | "inactive")),
        "code" => v.as_str().is_some_and(|s| !s.is_empty()),
        "is_automatic" | "is_tax_inclusive" => v.is_boolean(),
        _ => false,
    });
    if !ok {
        return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response();
    }
    let dup_code = match body.get("code").and_then(Value::as_str) {
        Some(c) if code_taken(&state, c, &id).await => Some(c.to_string()),
        _ => None,
    };
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = wdb::get(&mut tx, "promotion", &id).await?.filter(|p| p.get("deleted_at").is_none_or(Value::is_null)) else {
            return Err(crate::error::ApiError::NotFound(format!("Promotion id not found: {id}")));
        };
        if let Some(c) = dup_code {
            return Err(crate::error::ApiError::Invalid(format!("Promotion with code: {c}, already exists.")));
        }
        wdb::update(&mut tx, "promotion", &cur, &body).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    match r {
        Ok(()) => respond(state, id, &raw).await,
        Err(e) => e.into_response(),
    }
}

async fn delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        wdb::soft_delete_ids(&mut tx, "promotion", std::slice::from_ref(&id)).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    match r {
        Ok(()) => Json(json!({ "id": id, "object": "promotion", "deleted": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Pravidlo z těla (`AdminCreatePromotionRule` + `validatePromotionRuleAttributes`).
fn rule_ok(r: &Value) -> bool {
    let Some(o) = r.as_object() else { return false };
    o.keys().all(|k| matches!(k.as_str(), "attribute" | "operator" | "values" | "description"))
        && o.get("attribute").and_then(Value::as_str).is_some_and(|a| !a.is_empty())
        && matches!(o.get("operator").and_then(Value::as_str), Some("gte" | "lte" | "gt" | "lt" | "eq" | "ne" | "in"))
        && match o.get("values") {
            Some(Value::String(_)) => true,
            Some(Value::Array(a)) => a.iter().all(Value::is_string),
            _ => false,
        }
        && o.get("description").is_none_or(|d| d.is_string() || d.is_null())
}

/// `createPromotionRulesAndValues_` (`rules` akce): pravidlo, spojení s akcí, hodnoty.
async fn insert_rules(tx: &mut sqlx::PgConnection, promotion_id: &str, rules: &[Value]) -> ApiResult<()> {
    let mut values: Vec<(String, String)> = Vec::new();
    for r in rules {
        let rid = ids::entity_id("prorul");
        let mut row = wdb::Obj::new();
        row.insert("id".into(), json!(rid));
        row.insert("description".into(), r.get("description").cloned().unwrap_or(Value::Null));
        row.insert("attribute".into(), r["attribute"].clone());
        row.insert("operator".into(), r["operator"].clone());
        wdb::insert(tx, "promotion_rule", &row).await?;
        sqlx::query("insert into promotion_promotion_rule (promotion_id, promotion_rule_id) values ($1, $2)").bind(promotion_id).bind(&rid).execute(&mut *tx).await?;
        match &r["values"] {
            Value::Array(a) => values.extend(a.iter().filter_map(Value::as_str).map(|v| (rid.clone(), v.to_string()))),
            Value::String(v) => values.push((rid.clone(), v.clone())),
            _ => {}
        }
    }
    for (rid, v) in values {
        let mut row = wdb::Obj::new();
        row.insert("id".into(), json!(ids::entity_id("prorulval")));
        row.insert("promotion_rule_id".into(), json!(rid));
        row.insert("value".into(), json!(v));
        wdb::insert(tx, "promotion_rule_value", &row).await?;
    }
    Ok(())
}

/// `createPromotionRulesAndValues_` pro pravidla metody (`method_target_rules` /
/// `method_buy_rules`): pravidlo, spojení s metodou, hodnoty.
async fn insert_method_rules(tx: &mut sqlx::PgConnection, method_id: &str, link: &str, rules: &[Value]) -> ApiResult<()> {
    let mut values: Vec<(String, String)> = Vec::new();
    for r in rules {
        let rid = ids::entity_id("prorul");
        let mut row = wdb::Obj::new();
        row.insert("id".into(), json!(rid));
        row.insert("description".into(), r.get("description").cloned().unwrap_or(Value::Null));
        row.insert("attribute".into(), r["attribute"].clone());
        row.insert("operator".into(), r["operator"].clone());
        wdb::insert(tx, "promotion_rule", &row).await?;
        sqlx::query(&format!("insert into {link} (application_method_id, promotion_rule_id) values ($1, $2)")).bind(method_id).bind(&rid).execute(&mut *tx).await?;
        match &r["values"] {
            Value::Array(a) => values.extend(a.iter().filter_map(Value::as_str).map(|v| (rid.clone(), v.to_string()))),
            Value::String(v) => values.push((rid.clone(), v.clone())),
            _ => {}
        }
    }
    for (rid, v) in values {
        let mut row = wdb::Obj::new();
        row.insert("id".into(), json!(ids::entity_id("prorulval")));
        row.insert("promotion_rule_id".into(), json!(rid));
        row.insert("value".into(), json!(v));
        wdb::insert(tx, "promotion_rule_value", &row).await?;
    }
    Ok(())
}
