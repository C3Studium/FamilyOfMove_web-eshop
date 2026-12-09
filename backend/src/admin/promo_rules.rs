//! `GET /admin/promotions/:id/:rule_type` (`rules`, `target-rules`, `buy-rules`) — pravidla
//! akce s popisky pro formulář adminu (`api/admin/promotions/[id]/[rule_type]/route.js`):
//!
//! - akce se načte s výchozími poli detailu (`defaultAdminPromotionFields`, jen podle `id`),
//! - `getRuleAttributesMap` podle typu akce / metody (z akce, jinak z parametrů dotazu),
//! - skrytá pravidla (`currency_code`, `apply_to_quantity`, `buy_rules_min_quantity`) z metody,
//! - hodnoty pravidel dostanou popisky (`ruleQueryConfigurations`: název regionu, výrobku…).
//!
//! Zvláštnost Medusy (kopírovaná): skryté pravidlo měny se v cyklu doplní o popisek měny
//! (stejný objekt, `hydrate`), ostatní skrytá pravidla zůstanou s hodnotou z metody.
//! Neznámé parametry / `fields` → Medusa.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::{graph, PROMOTIONS};
use crate::{db::row_json, error::ApiError, fields, proxy, store::catalog::query_pairs, AppState};

fn op(id: &str) -> Value {
    let label = match id {
        "in" => "In",
        "eq" => "Equals",
        "ne" => "Not In",
        _ => return Value::Null,
    };
    json!({ "id": id, "value": id, "label": label })
}

fn operators_all() -> Value {
    json!([op("in"), op("eq"), op("ne")])
}

fn attr(id: &str, value: &str, label: &str) -> Map<String, Value> {
    json!({ "id": id, "value": value, "label": label, "required": false, "field_type": "multiselect", "operators": operators_all() })
        .as_object()
        .cloned()
        .unwrap_or_default()
}

/// `getRuleAttributesMap({promotionType, applicationMethodType, applicationMethodTargetType})[ruleType]`.
fn rule_attributes(rule_type: &str, promotion_type: Option<&str>, am_type: Option<&str>, target_type: Option<&str>) -> Vec<Map<String, Value>> {
    let items = || {
        vec![
            attr("product", "items.product.id", "Product"),
            attr("product_category", "items.product.categories.id", "Product Category"),
            attr("product_collection", "items.product.collection_id", "Product Collection"),
            attr("product_type", "items.product.type_id", "Product Type"),
            attr("product_tag", "items.product.tags.id", "Product Tag"),
        ]
    };
    let shipping = || vec![attr("shipping_option_type", "shipping_methods.shipping_option.shipping_option_type_id", "Shipping Option Type")];
    let disguised = |id: &str, label: &str, field_type: &str, required: bool, hydrate: bool| {
        let mut m = json!({ "id": id, "value": id, "label": label, "field_type": field_type, "required": required, "disguised": true, "operators": [op("eq")] })
            .as_object()
            .cloned()
            .unwrap_or_default();
        if hydrate {
            m.insert("hydrate".into(), json!(true));
        }
        m
    };
    let buyget = promotion_type == Some("buyget");
    match rule_type {
        "rules" => {
            let mut v = vec![
                attr("customer_group", "customer.groups.id", "Customer Group"),
                attr("region", "region.id", "Region"),
                attr("country", "shipping_address.country_code", "Country"),
                attr("sales_channel", "sales_channel_id", "Sales Channel"),
            ];
            v.push(disguised("currency_code", "Currency Code", "select", am_type == Some("fixed"), true));
            v
        }
        "target-rules" => {
            let mut v = if target_type == Some("shipping_methods") { shipping() } else { items() };
            if buyget {
                v.push(disguised("apply_to_quantity", "Quantity of items promotion will apply to", "number", true, false));
            }
            v
        }
        _ => {
            let mut v = if target_type == Some("shipping_methods") { shipping() } else { items() };
            if buyget {
                v.push(disguised("buy_rules_min_quantity", "Minimum quantity of items", "number", true, false));
            }
            v
        }
    }
}

/// `ruleQueryConfigurations` → (tabulka, sloupec popisku, sloupec hodnoty).
fn query_config(id: &str) -> Option<(&'static str, &'static str, &'static str)> {
    Some(match id {
        "region" => ("region", "name", "id"),
        "currency_code" => ("currency", "name", "code"),
        "customer_group" => ("customer_group", "name", "id"),
        "sales_channel" => ("sales_channel", "name", "id"),
        "country" => ("region_country", "display_name", "iso_2"),
        "product" => ("product", "title", "id"),
        "product_category" => ("product_category", "name", "id"),
        "product_collection" => ("product_collection", "title", "id"),
        "product_type" => ("product_type", "value", "id"),
        "product_tag" => ("product_tag", "value", "id"),
        "shipping_option_type" => ("shipping_option_type", "label", "id"),
        _ => return None,
    })
}

pub async fn rules(State(state): State<Arc<AppState>>, Path((id, rule_type)): Path<(String, String)>, req: Request) -> Response {
    // Statické routy Medusy se stejným tvarem cesty.
    if id == "rule-attribute-options" || id == "rule-value-options" {
        return proxy::forward(&state, req).await;
    }
    let q = query_pairs(&req);
    let allowed = ["promotion_type", "application_method_type", "application_method_target_type"];
    if q.iter().any(|(k, _)| !allowed.contains(&k.as_str())) || allowed.iter().any(|k| q.iter().filter(|(a, _)| a == k).count() > 1) {
        return proxy::forward(&state, req).await;
    }
    let param = |k: &str| q.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
    if !["rules", "target_rules", "buy_rules"].contains(&rule_type.replace('-', "_").as_str()) {
        return ApiError::Invalid(format!("Invalid param rule_type ({rule_type})")).into_response();
    }
    match build(&state, &id, &rule_type, param("promotion_type"), param("application_method_type"), param("application_method_target_type")).await {
        Ok(v) => Json(json!({ "rules": v })).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn build(state: &AppState, id: &str, rule_type: &str, p_type: Option<String>, p_am: Option<String>, p_target: Option<String>) -> Result<Vec<Value>, ApiError> {
    let ent = graph::entity("promotion");
    let mut sel = fields::parse(None, PROMOTIONS.defaults);
    graph::normalize(ent, &mut sel);
    let mut rows: Vec<graph::Row> = sqlx::query("select t.* from promotion t where t.id = $1 and t.deleted_at is null").bind(id).fetch_all(&state.db).await?.iter().map(row_json).collect();
    graph::attach(&state.db, ent, &mut rows, &sel, Vec::new(), graph::Opts::default()).await?;
    let promotion: Option<Value> = rows.into_iter().next().map(|r| fields::project(&Value::Object(r), &sel));
    let am = promotion.as_ref().and_then(|p| p.get("application_method")).filter(|v| v.is_object()).cloned();
    let s = |v: Option<&Value>| v.and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string);
    let p_type = s(promotion.as_ref().and_then(|p| p.get("type"))).or(p_type);
    let am_type = s(am.as_ref().and_then(|m| m.get("type"))).or(p_am);
    let target = s(am.as_ref().and_then(|m| m.get("target_type"))).or(p_target);
    let attrs = rule_attributes(rule_type, p_type.as_deref(), am_type.as_deref(), target.as_deref());
    let mut promotion_rules: Vec<Map<String, Value>> = match rule_type {
        "rules" => promotion.as_ref().and_then(|p| p.get("rules")),
        "target-rules" => am.as_ref().and_then(|m| m.get("target_rules")),
        _ => am.as_ref().and_then(|m| m.get("buy_rules")),
    }
    .and_then(Value::as_array)
    .map(|a| a.iter().filter_map(|r| r.as_object().cloned()).collect())
    .unwrap_or_default();
    // Skrytá pravidla (z metody).
    let mut transformed: Vec<Map<String, Value>> = vec![];
    for d in attrs.iter().filter(|a| a.get("disguised") == Some(&Value::Bool(true))) {
        let did = d.get("id").and_then(Value::as_str).unwrap_or("");
        let record = am.as_ref().and_then(|m| m.get(did)).cloned().unwrap_or(Value::Null);
        let truthy = match &record {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
            Value::String(x) => !x.is_empty(),
            _ => true,
        };
        let values = if d.get("field_type").and_then(Value::as_str) == Some("number") {
            record.clone()
        } else if truthy {
            json!([{ "label": record, "value": record }])
        } else {
            json!([])
        };
        let required = d.get("required").and_then(Value::as_bool).unwrap_or(true);
        if required || truthy {
            let mut m = d.clone();
            m.remove("id");
            m.remove("value");
            m.insert("attribute".into(), json!(did));
            m.insert("attribute_label".into(), d.get("label").cloned().unwrap_or(Value::Null));
            m.insert("operator".into(), json!("eq"));
            m.insert("operator_label".into(), json!("Equals"));
            if !values.is_null() {
                m.insert("values".into(), values);
            }
            transformed.push(m);
        }
    }
    let disguised_n = transformed.len();
    // Cyklus přes [...pravidla akce, ...skrytá]: skrytá se mění na místě (stejný objekt).
    let total = promotion_rules.len() + disguised_n;
    let mut pushed: Vec<Map<String, Value>> = vec![];
    for i in 0..total {
        let rule: &mut Map<String, Value> = if i < promotion_rules.len() { &mut promotion_rules[i] } else { &mut transformed[i - promotion_rules.len()] };
        let attribute = rule.get("attribute").cloned().unwrap_or(Value::Null);
        let Some(cur) = attrs.iter().find(|a| a.get("value") == Some(&attribute)) else { continue };
        let cid = cur.get("id").and_then(Value::as_str).unwrap_or("");
        let Some((table, label_col, value_col)) = query_config(cid) else { continue };
        let vals: Option<Vec<Value>> = rule.get("values").and_then(Value::as_array).map(|a| a.iter().map(|v| v.get("value").cloned().unwrap_or(Value::Null)).collect());
        let wanted: Vec<String> = vals.iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect();
        let sql = format!(r#"select "{label_col}"::text l, "{value_col}"::text v from "{table}" where "{value_col}" = any($1) and deleted_at is null"#);
        let pairs: Vec<(Option<String>, String)> = sqlx::query_as(&sql).bind(&wanted).fetch_all(&state.db).await?;
        if let Some(vals) = vals {
            let mapped: Vec<Value> = vals
                .into_iter()
                .map(|v| {
                    let label = v.as_str().and_then(|s| pairs.iter().find(|(_, x)| x == s)).and_then(|(l, _)| l.clone()).filter(|l| !l.is_empty());
                    json!({ "value": v, "label": label.map(Value::String).unwrap_or(v.clone()) })
                })
                .collect();
            rule.insert("values".into(), Value::Array(mapped));
        }
        if cur.get("hydrate") != Some(&Value::Bool(true)) {
            let mut m = cur.clone();
            for (k, v) in rule.iter() {
                m.insert(k.clone(), v.clone());
            }
            m.insert("attribute_label".into(), cur.get("label").cloned().unwrap_or(Value::Null));
            let op_label = rule.get("operator").and_then(Value::as_str).and_then(|o| op(o).get("label").cloned()).unwrap_or_else(|| rule.get("operator").cloned().unwrap_or(Value::Null));
            m.insert("operator_label".into(), op_label);
            pushed.push(m);
        }
    }
    transformed.extend(pushed);
    Ok(transformed.into_iter().map(Value::Object).collect())
}
