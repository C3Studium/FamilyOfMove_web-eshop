//! Akce a slevové kódy — přepis `PromotionModuleService.computeActions` a pomocníků
//! (`compute-actions/line-items`, `shipping-methods`, `usage`, `validations`,
//! `calculateAdjustmentAmountFromPromotion`) z Medusy 2.18.
//!
//! Typ `buyget` = `compute-actions/buy-get.js` (kup N, dostaneš M se slevou), včetně
//! řazení `sortByBuyGetType` a sdílení spotřebovaných kusů mezi akcemi.

use std::collections::HashMap;

use serde_json::Value;
use sqlx::{PgPool, Row};

use super::bn::Bn;
use crate::db::row_json;

#[derive(Clone, Debug)]
pub struct Rule {
    pub attribute: String,
    pub operator: String,
    pub values: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Promotion {
    pub code: String,
    pub is_automatic: bool,
    pub is_tax_inclusive: bool,
    pub ptype: String,
    pub limit: Option<i64>,
    pub used: i64,
    pub rules: Vec<Rule>,
    pub app: Option<AppMethod>,
    pub budget: Option<Budget>,
}

#[derive(Clone, Debug)]
pub struct AppMethod {
    pub value: Bn,
    pub max_quantity: Option<i64>,
    pub mtype: String,
    pub target_type: String,
    pub allocation: Option<String>,
    pub currency_code: Option<String>,
    pub target_rules: Vec<Rule>,
    /// `buyget`: kolik kusů se musí koupit, na kolik kusů se sleva uplatní, pravidla nákupu.
    pub buy_rules_min_quantity: Option<i64>,
    pub apply_to_quantity: Option<i64>,
    pub buy_rules: Vec<Rule>,
}

#[derive(Clone, Debug)]
pub struct Budget {
    pub id: String,
    pub btype: String,
    pub limit: Option<Bn>,
    pub used: Bn,
    pub attribute: Option<String>,
}

#[derive(Clone, Debug)]
pub enum Action {
    AddItem { item_id: String, amount: Bn, code: String, is_tax_inclusive: bool },
    RemoveItem { adjustment_id: String },
    AddShipping { method_id: String, amount: Bn, code: String },
    RemoveShipping { adjustment_id: String },
    Skipped,
}

async fn rules_for(pool: &PgPool, link_table: &str, owner_col: &str, owner_ids: &[String]) -> Result<HashMap<String, Vec<Rule>>, sqlx::Error> {
    let mut out: HashMap<String, Vec<Rule>> = HashMap::new();
    if owner_ids.is_empty() {
        return Ok(out);
    }
    let sql = format!(
        "select l.{owner_col} as owner, r.id, r.attribute, r.operator from {link_table} l \
         join promotion_rule r on r.id = l.promotion_rule_id and r.deleted_at is null where l.{owner_col} = any($1)"
    );
    let rows = sqlx::query(&sql).bind(owner_ids).fetch_all(pool).await?;
    let rule_ids: Vec<String> = rows.iter().map(|r| r.get::<String, _>("id")).collect();
    let mut values: HashMap<String, Vec<String>> = HashMap::new();
    for v in sqlx::query("select promotion_rule_id, value from promotion_rule_value where promotion_rule_id = any($1) and deleted_at is null")
        .bind(&rule_ids)
        .fetch_all(pool)
        .await?
    {
        values.entry(v.get(0)).or_default().push(v.get(1));
    }
    for r in rows {
        let id: String = r.get("id");
        out.entry(r.get("owner")).or_default().push(Rule {
            values: values.remove(&id).unwrap_or_default(),
            attribute: r.get("attribute"),
            operator: r.get("operator"),
        });
    }
    Ok(out)
}

/// Aktivní akce (`listActivePromotions_`) s kódem z `codes` nebo automatické, seřazené
/// podle hodnoty způsobu uplatnění sestupně (jako `order: { application_method: { value: DESC } }`).
pub async fn active_promotions(pool: &PgPool, codes: &[String], with_automatic: bool) -> Result<Vec<Promotion>, sqlx::Error> {
    let rows = sqlx::query(
        "select p.*, am.id as am_id, am.raw_value as am_raw_value, am.value::text as am_value, am.max_quantity as am_max_quantity, \
                am.type as am_type, am.target_type as am_target_type, am.allocation as am_allocation, am.currency_code as am_currency_code, \
                am.buy_rules_min_quantity as am_buy_min, am.apply_to_quantity as am_apply_to, \
                b.id as b_id, b.type as b_type, b.raw_limit as b_raw_limit, b.limit::text as b_limit, b.raw_used as b_raw_used, \
                b.used::text as b_used, b.attribute as b_attribute \
         from promotion p \
         left join promotion_application_method am on am.promotion_id = p.id and am.deleted_at is null \
         left join promotion_campaign c on c.id = p.campaign_id and c.deleted_at is null \
         left join promotion_campaign_budget b on b.campaign_id = c.id and b.deleted_at is null \
         where p.deleted_at is null and p.status = 'active' \
           and (p.code = any($1) or ($2 and p.is_automatic)) \
           and (p.campaign_id is null or (c.id is not null and (c.starts_at is null or c.starts_at <= now()) and (c.ends_at is null or c.ends_at > now()))) \
         order by am.value desc nulls last",
    )
    .bind(codes)
    .bind(with_automatic)
    .fetch_all(pool)
    .await?;
    let ids: Vec<String> = rows.iter().map(|r| r.get::<String, _>("id")).collect();
    let am_ids: Vec<String> = rows.iter().filter_map(|r| r.get::<Option<String>, _>("am_id")).collect();
    let mut prules = rules_for(pool, "promotion_promotion_rule", "promotion_id", &ids).await?;
    let mut trules = rules_for(pool, "application_method_target_rules", "application_method_id", &am_ids).await?;
    let mut brules = rules_for(pool, "application_method_buy_rules", "application_method_id", &am_ids).await?;
    let mut out = Vec::new();
    for r in rows {
        let row = row_json(&r);
        let id: String = r.get("id");
        let am_id: Option<String> = r.get("am_id");
        let app = am_id.map(|amid| AppMethod {
            value: match r.get::<Option<Value>, _>("am_raw_value") {
                Some(v) if !v.is_null() => Bn::from_json(&v),
                _ => r.get::<Option<String>, _>("am_value").and_then(|v| Bn::parse(&v)).unwrap_or(Bn::ZERO),
            },
            max_quantity: r.get::<Option<i32>, _>("am_max_quantity").map(i64::from),
            mtype: r.get::<Option<String>, _>("am_type").unwrap_or_default(),
            target_type: r.get::<Option<String>, _>("am_target_type").unwrap_or_default(),
            allocation: r.get("am_allocation"),
            currency_code: r.get("am_currency_code"),
            target_rules: trules.remove(&amid).unwrap_or_default(),
            buy_rules_min_quantity: r.get::<Option<i32>, _>("am_buy_min").map(i64::from),
            apply_to_quantity: r.get::<Option<i32>, _>("am_apply_to").map(i64::from),
            buy_rules: brules.remove(&amid).unwrap_or_default(),
        });
        let budget = r.get::<Option<String>, _>("b_id").map(|bid| Budget {
            id: bid,
            btype: r.get::<Option<String>, _>("b_type").unwrap_or_default(),
            limit: match r.get::<Option<Value>, _>("b_raw_limit") {
                Some(v) if !v.is_null() => Some(Bn::from_json(&v)),
                _ => r.get::<Option<String>, _>("b_limit").and_then(|v| Bn::parse(&v)),
            },
            used: match r.get::<Option<Value>, _>("b_raw_used") {
                Some(v) if !v.is_null() => Bn::from_json(&v),
                _ => r.get::<Option<String>, _>("b_used").and_then(|v| Bn::parse(&v)).unwrap_or(Bn::ZERO),
            },
            attribute: r.get("b_attribute"),
        });
        out.push(Promotion {
            code: row.get("code").and_then(Value::as_str).unwrap_or("").to_string(),
            is_automatic: row.get("is_automatic").and_then(Value::as_bool).unwrap_or(false),
            is_tax_inclusive: row.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false),
            ptype: row.get("type").and_then(Value::as_str).unwrap_or("").to_string(),
            limit: row.get("limit").and_then(Value::as_i64),
            used: row.get("used").and_then(Value::as_i64).unwrap_or(0),
            rules: prules.remove(&id).unwrap_or_default(),
            app,
            budget,
        });
    }
    Ok(out)
}

/// `pickValueFromObject` — hodnota (nebo hodnoty přes pole) po cestě `a.b.c`.
pub fn pick(path: &str, obj: &Value) -> Option<Value> {
    let segs: Vec<&str> = path.split('.').collect();
    let mut cur = obj;
    for (i, seg) in segs.iter().enumerate() {
        let next = cur.get(*seg)?;
        if i == segs.len() - 1 {
            return Some(next.clone());
        }
        if let Value::Array(a) = next {
            let sub = segs[i + 1..].join(".");
            let mut flat = Vec::new();
            for it in a {
                match pick(&sub, it) {
                    Some(Value::Array(x)) => flat.extend(x),
                    Some(v) => flat.push(v),
                    None => flat.push(Value::Null),
                }
            }
            return Some(Value::Array(flat));
        }
        if !next.is_object() {
            return Some(next.clone());
        }
        cur = next;
    }
    Some(cur.clone())
}

fn js_str(v: &Value) -> String {
    match v {
        Value::Null => "undefined".into(),
        Value::Object(o) if o.contains_key("value") => o.get("value").map(crate::body::js_string).unwrap_or_default(),
        other => crate::body::js_string(other),
    }
}

/// `evaluateRuleValueCondition`.
fn condition(rule_values: &[String], op: &str, to_check: Option<Value>) -> bool {
    let vals: Vec<Value> = match to_check {
        Some(Value::Array(a)) => a,
        Some(v) => vec![v],
        None => vec![Value::Null],
    };
    // `undefined` z pickValue → [undefined]; `${undefined}` = "undefined".
    if vals.is_empty() {
        return op == "ne";
    }
    let set: std::collections::HashSet<&str> = rule_values.iter().map(String::as_str).collect();
    let num = |v: &Value| Bn::from_json(v);
    match op {
        "eq" => vals.iter().all(|v| set.contains(js_str(v).as_str())),
        "in" => vals.iter().any(|v| set.contains(js_str(v).as_str())),
        "ne" => vals.iter().all(|v| !set.contains(js_str(v).as_str())),
        "gt" => vals.iter().all(|v| rule_values.iter().any(|rv| num(v).gt(&Bn::parse(rv).unwrap_or(Bn::ZERO)))),
        "gte" => vals.iter().all(|v| rule_values.iter().any(|rv| num(v).gte(&Bn::parse(rv).unwrap_or(Bn::ZERO)))),
        "lt" => vals.iter().all(|v| rule_values.iter().any(|rv| num(v).lt(&Bn::parse(rv).unwrap_or(Bn::ZERO)))),
        "lte" => vals.iter().all(|v| rule_values.iter().any(|rv| num(v).lte(&Bn::parse(rv).unwrap_or(Bn::ZERO)))),
        _ => false,
    }
}

/// `areRulesValidForContext`.
pub fn rules_valid(rules: &[Rule], ctx: &Value, scope: Option<&str>) -> bool {
    rules.iter().all(|r| {
        if r.attribute.is_empty() || r.values.is_empty() {
            return false;
        }
        let mut attr = r.attribute.clone();
        if let Some(sc) = scope {
            attr = attr.replacen(&format!("{sc}."), "", 1);
        }
        condition(&r.values, &r.operator, pick(&attr, ctx))
    })
}

/// Položka v kontextu výpočtu.
#[derive(Clone, Debug)]
pub struct CtxItem {
    pub id: String,
    pub quantity: Bn,
    pub subtotal: Bn,
    pub original_total: Bn,
    pub is_discountable: bool,
    /// Celý řádek (pro pravidla cíle `items.*`).
    pub json: Value,
}

#[derive(Clone, Debug)]
pub struct CtxMethod {
    pub id: String,
    pub subtotal: Bn,
    pub json: Value,
}

/// Existující slevy (kód → (id slevy, id položky/dopravy, je doprava)).
#[derive(Clone, Debug, Default)]
pub struct Existing {
    pub items: Vec<(String, String, String)>,
    pub shipping: Vec<(String, String, String)>,
}

tokio::task_local! {
    /// `options.skip_usage_limit_checks` (`computeActions`): přepočet slevy v úpravě objednávky
    /// nehlídá rozpočet „podle atributu“ ani limit použití akce.
    pub static SKIP_USAGE_LIMIT_CHECKS: bool;
}

fn skip_usage_limits() -> bool {
    SKIP_USAGE_LIMIT_CHECKS.try_with(|v| *v).unwrap_or(false)
}

fn budget_exceeded(p: &Promotion, amount: Bn) -> bool {
    let Some(b) = &p.budget else { return false };
    if b.btype == "use_by_attribute" {
        return false;
    }
    let total = if b.btype == "spend" { b.used.add(amount) } else { b.used.add(Bn::int(1)) };
    match &b.limit {
        Some(l) if !l.is_zero() => total.gt(l),
        _ => false,
    }
}

fn eps() -> Bn {
    Bn::parse("0.0001").unwrap_or(Bn::ZERO)
}

fn adjustment_amount(item: &CtxItem, app: &AppMethod, tax_incl: bool, applied: Bn, max_q: Option<Bn>, allocation: &str, items_amount: Bn) -> Bn {
    let base_total = if tax_incl { item.original_total } else { item.subtotal };
    let applied_base = if tax_incl { applied.mul(item.original_total.div(item.subtotal)) } else { applied };
    let value_of = |applicable: Bn| -> Bn {
        if app.mtype == "percentage" {
            return app.value.div(Bn::int(100)).mul(applicable);
        }
        if allocation == "across" {
            let for_item = applicable.div(items_amount).mul(app.value);
            if for_item.lte(&applicable) {
                return for_item;
            }
            let pct = applicable.mul(Bn::int(100)).div(for_item);
            return for_item.mul(pct.div(Bn::int(100)));
        }
        let max_quantity = item.quantity.min(max_q.unwrap_or(Bn::int(1)));
        app.value.mul(max_quantity).min(applicable)
    };
    if allocation == "across" {
        let qty = match max_q {
            Some(m) if !m.is_zero() && !item.quantity.is_zero() => item.quantity.min(m),
            _ => item.quantity,
        };
        let per = if tax_incl { item.original_total.div(item.quantity) } else { item.subtotal.div(item.quantity) };
        let line_amount = per.mul(qty);
        let applicable = line_amount.sub(applied_base);
        if applicable.lte(&eps()) {
            return Bn::ZERO;
        }
        let r = value_of(applicable).min(applicable);
        return if r.lte(&eps()) { Bn::ZERO } else { r };
    }
    let remaining = base_total.sub(applied_base);
    let item_amount = base_total.div(item.quantity);
    let max_amount = item_amount.mul(max_q.unwrap_or(Bn::int(1)));
    let applicable = remaining.min(max_amount);
    if applicable.lte(&eps()) {
        return Bn::ZERO;
    }
    let r = value_of(applicable).min(applicable);
    if r.lte(&eps()) {
        Bn::ZERO
    } else {
        r
    }
}

fn actions_for_items(p: &Promotion, app: &AppMethod, items: &[CtxItem], applied: &mut HashMap<String, Bn>, allocation_override: Option<&str>) -> Vec<Action> {
    let mut out = Vec::new();
    let allocation = app.allocation.clone().or(allocation_override.map(str::to_string)).unwrap_or_default();
    if items.is_empty() || app.target_type.is_empty() {
        return out;
    }
    let mut valid: Vec<&CtxItem> = items
        .iter()
        .filter(|i| i.is_discountable && i.subtotal.gt(&Bn::ZERO))
        .filter(|i| app.target_rules.is_empty() || rules_valid(&app.target_rules, &i.json, Some("items")))
        .collect();
    if valid.is_empty() {
        return out;
    }
    if allocation == "once" {
        valid.sort_by(|a, b| {
            let pa = a.subtotal.div(a.quantity);
            let pb = b.subtotal.div(b.quantity);
            if pa.lt(&pb) {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            }
        });
    }
    let max_q = app.max_quantity.map(Bn::int);
    let mut remaining_quota = app.max_quantity.unwrap_or(0);
    let mut items_amount = Bn::ZERO;
    if allocation == "across" {
        for i in &valid {
            let base = if p.is_tax_inclusive { i.original_total } else { i.subtotal };
            let applied_excl = applied.get(&i.id).copied().unwrap_or(Bn::ZERO);
            let applied_base = if p.is_tax_inclusive { applied_excl.mul(i.original_total.div(i.subtotal)) } else { applied_excl };
            items_amount = items_amount.add(base).sub(applied_base);
        }
        if items_amount.lte(&Bn::ZERO) {
            return out;
        }
    }
    for i in valid {
        if allocation == "once" && remaining_quota <= 0 {
            break;
        }
        let base = if p.is_tax_inclusive { i.original_total } else { i.subtotal };
        if base.lte(&Bn::ZERO) {
            continue;
        }
        let applied_v = applied.get(&i.id).copied().unwrap_or(Bn::ZERO);
        let qty_n = i.quantity.to_f64() as i64;
        let eff_max = if allocation == "once" { Some(Bn::int(remaining_quota.min(qty_n))) } else { max_q };
        let eff_alloc = if allocation == "once" { "each" } else { allocation.as_str() };
        let amount = adjustment_amount(i, app, p.is_tax_inclusive, applied_v, eff_max, eff_alloc, items_amount);
        if amount.lte(&Bn::ZERO) {
            continue;
        }
        if budget_exceeded(p, amount) {
            out.push(Action::Skipped);
            continue;
        }
        let applied_excl = if p.is_tax_inclusive { amount.mul(i.subtotal.div(i.original_total)) } else { amount };
        applied.insert(i.id.clone(), applied_v.add(applied_excl));
        if allocation == "once" {
            let used = eff_max.map(|m| m.to_f64() as i64).unwrap_or(0).min(qty_n);
            remaining_quota -= used;
        }
        if app.target_type == "items" || app.target_type == "order" {
            out.push(Action::AddItem { item_id: i.id.clone(), amount, code: p.code.clone(), is_tax_inclusive: p.is_tax_inclusive });
        }
    }
    out
}

fn actions_for_shipping(p: &Promotion, app: &AppMethod, methods: &[CtxMethod], applied: &mut HashMap<String, Bn>) -> Vec<Action> {
    let mut out = Vec::new();
    let mut list: Vec<&CtxMethod> = methods.iter().filter(|m| rules_valid(&app.target_rules, &m.json, Some("shipping_methods"))).collect();
    let allocation = app.allocation.clone().unwrap_or_default();
    if allocation == "once" {
        list.sort_by(|a, b| if a.subtotal.lt(&b.subtotal) { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater });
    }
    let mut quota = app.max_quantity.unwrap_or(0);
    if allocation == "each" || allocation == "once" {
        for m in &list {
            if allocation == "once" && quota <= 0 {
                break;
            }
            if m.subtotal.is_zero() {
                continue;
            }
            let applied_v = applied.get(&m.id).copied().unwrap_or(Bn::ZERO);
            let applicable = m.subtotal.sub(applied_v);
            let mut value = app.value;
            if app.mtype == "percentage" {
                value = value.div(Bn::int(100)).mul(applicable);
            }
            let amount = value.min(applicable);
            if amount.lte(&Bn::ZERO) {
                continue;
            }
            if budget_exceeded(p, amount) {
                out.push(Action::Skipped);
                continue;
            }
            applied.insert(m.id.clone(), applied_v.add(amount));
            if allocation == "once" {
                quota -= 1;
            }
            out.push(Action::AddShipping { method_id: m.id.clone(), amount, code: p.code.clone() });
        }
    }
    if allocation == "across" {
        let total = list.iter().fold(Bn::ZERO, |a, m| a.add(m.subtotal.sub(applied.get(&m.id).copied().unwrap_or(Bn::ZERO))));
        if total.lte(&Bn::ZERO) {
            return out;
        }
        for m in &list {
            if m.subtotal.is_zero() {
                continue;
            }
            let applied_v = applied.get(&m.id).copied().unwrap_or(Bn::ZERO);
            let applicable = m.subtotal.sub(applied_v);
            let mut value = applicable.div(total).mul(app.value);
            if app.mtype == "percentage" {
                value = app.value.div(Bn::int(100)).mul(applicable);
            }
            let amount = value.min(applicable);
            if amount.lte(&Bn::ZERO) {
                continue;
            }
            if budget_exceeded(p, amount) {
                out.push(Action::Skipped);
                continue;
            }
            applied.insert(m.id.clone(), applied_v.add(amount));
            out.push(Action::AddShipping { method_id: m.id.clone(), amount, code: p.code.clone() });
        }
    }
    out
}

/// Uplatnění na budget „podle atributu" (zákazník / e-mail) — `None` = nelze rozhodnout bez DB.
async fn attribute_budget_exceeded(pool: &PgPool, p: &Promotion, ctx: &Value) -> Result<Result<bool, String>, sqlx::Error> {
    let Some(b) = &p.budget else { return Ok(Ok(false)) };
    if b.btype != "use_by_attribute" {
        return Ok(Ok(false));
    }
    let attr = b.attribute.clone().unwrap_or_default();
    let value = match attr.as_str() {
        "customer_id" => ctx.get("customer_id").and_then(Value::as_str).or_else(|| ctx.get("customer").and_then(|c| c.get("id")).and_then(Value::as_str)),
        "customer_email" => ctx.get("email").and_then(Value::as_str),
        _ => None,
    };
    let Some(value) = value.map(str::to_string) else {
        return Ok(Err(format!("Attribute value for \"{attr}\" is required by promotion campaing budget")));
    };
    let used: Option<Value> = sqlx::query_scalar(
        "select to_jsonb(used) from promotion_campaign_budget_usage where budget_id = $1 and attribute_value = $2 and deleted_at is null limit 1",
    )
    .bind(&b.id)
    .bind(&value)
    .fetch_optional(pool)
    .await?;
    let Some(used) = used else { return Ok(Ok(false)) };
    let total = Bn::from_json(&used).add(Bn::int(1));
    Ok(Ok(matches!(&b.limit, Some(l) if !l.is_zero() && total.gt(l))))
}

/// `computeActions(codes, context)`. `Err(zpráva)` = chyba jako `MedusaError INVALID_DATA`.
pub async fn compute(
    pool: &PgPool,
    codes: &[String],
    ctx: &Value,
    items: &[CtxItem],
    methods: &[CtxMethod],
    existing: &Existing,
    currency: &str,
) -> Result<Result<Vec<Action>, String>, sqlx::Error> {
    let mut actions = Vec::new();
    let mut applied_codes: Vec<String> = Vec::new();
    for (code, _, _) in existing.items.iter().chain(existing.shipping.iter()) {
        if !applied_codes.contains(code) {
            applied_codes.push(code.clone());
        }
    }
    let mut unique: Vec<String> = codes.to_vec();
    for c in &applied_codes {
        if !unique.contains(c) {
            unique.push(c.clone());
        }
    }
    let promotions = active_promotions(pool, &unique, true).await?;
    for (code, adj_id, _) in &existing.items {
        let _ = code;
        actions.push(Action::RemoveItem { adjustment_id: adj_id.clone() });
    }
    for (code, adj_id, _) in &existing.shipping {
        let _ = code;
        actions.push(Action::RemoveShipping { adjustment_id: adj_id.clone() });
    }
    // Odstranění se v Meduse řadí podle kódu (Map podle prvního výskytu).
    let mut ordered = Vec::new();
    for code in &applied_codes {
        for (c, adj, _) in &existing.items {
            if c == code {
                ordered.push(Action::RemoveItem { adjustment_id: adj.clone() });
            }
        }
        for (c, adj, _) in &existing.shipping {
            if c == code {
                ordered.push(Action::RemoveShipping { adjustment_id: adj.clone() });
            }
        }
    }
    actions = ordered;

    let mut sorted: Vec<&Promotion> = promotions.iter().filter(|p| codes.contains(&p.code) || p.is_automatic).collect();
    js_sort(&mut sorted, |a, b| sort_by_buyget_type(a, b));
    let mut applied: HashMap<String, Bn> = HashMap::new();
    let mut eligible_buy: Vec<(String, Vec<(String, Bn)>)> = Vec::new();
    let mut eligible_target: Vec<(String, Vec<(String, Bn)>)> = Vec::new();
    for p in sorted {
        let Some(app) = &p.app else { continue };
        let skip = skip_usage_limits();
        match if skip { Ok(Ok(false)) } else { attribute_budget_exceeded(pool, p, ctx).await } ? {
            Err(msg) => return Ok(Err(msg)),
            Ok(true) => {
                actions.push(Action::Skipped);
                continue;
            }
            Ok(false) => {}
        }
        if let (Some(limit), false) = (p.limit, skip) {
            if p.used >= limit {
                actions.push(Action::Skipped);
                continue;
            }
        }
        let currency_ok = app.currency_code.as_deref().filter(|c| !c.is_empty()).map(|c| c == currency).unwrap_or(true);
        if !rules_valid(&p.rules, ctx, None) || !currency_ok {
            continue;
        }
        if p.ptype == "buyget" {
            actions.extend(actions_for_buyget(p, app, items, &mut applied, &mut eligible_buy, &mut eligible_target));
        } else if p.ptype == "standard" {
            let target_order = app.target_type == "order";
            if target_order || app.target_type == "items" {
                actions.extend(actions_for_items(p, app, items, &mut applied, if target_order { Some("across") } else { None }));
            }
            if app.target_type == "shipping_methods" {
                actions.extend(actions_for_shipping(p, app, methods, &mut applied));
            }
        }
    }
    Ok(Ok(actions))
}

// ── buyget (`compute-actions/buy-get.js`) ───────────────────────────────────────

/// `Array.prototype.sort` z V8 (TimSort) pro krátká pole: běh + binární vkládání.
/// Na pořadí záleží, protože srovnávače Medusy nejsou konzistentní (shoda = -1).
pub fn js_sort<T, F: Fn(&T, &T) -> i32>(v: &mut [T], cmp: F) {
    let n = v.len();
    if n < 2 {
        return;
    }
    if n > 64 {
        v.sort_by(|a, b| cmp(a, b).cmp(&0));
        return;
    }
    // CountAndMakeRun(0, n)
    let mut run = 2;
    let descending = cmp(&v[1], &v[0]) < 0;
    for i in 2..n {
        let o = cmp(&v[i], &v[i - 1]);
        if (descending && o >= 0) || (!descending && o < 0) {
            break;
        }
        run += 1;
    }
    if descending {
        v[..run].reverse();
    }
    // BinaryInsertionSort(0, run, n)
    for start in run..n {
        let (mut left, mut right) = (0, start);
        while left < right {
            let mid = left + ((right - left) >> 1);
            if cmp(&v[start], &v[mid]) < 0 {
                right = mid;
            } else {
                left = mid + 1;
            }
        }
        v[left..=start].rotate_right(1);
    }
}

/// `sortByBuyGetType`.
fn sort_by_buyget_type(a: &Promotion, b: &Promotion) -> i32 {
    let (ab, bb) = (a.ptype == "buyget", b.ptype == "buyget");
    if ab && !bb {
        return -1;
    }
    if !ab && bb {
        return 1;
    }
    if a.ptype != b.ptype {
        return 0;
    }
    let (Some(x), Some(y)) = (&a.app, &b.app) else { return 0 };
    if x.value.lt(&y.value) {
        return 1;
    }
    if x.value.gt(&y.value) {
        return -1;
    }
    if ab {
        // `undefined < číslo` je v JS false — chybějící hodnota se nepřehazuje.
        let cmp_opt = |p: Option<i64>, q: Option<i64>| match (p, q) {
            (Some(p), Some(q)) if p < q => 1,
            (Some(p), Some(q)) if p > q => -1,
            _ => 0,
        };
        let c = cmp_opt(x.buy_rules_min_quantity, y.buy_rules_min_quantity);
        if c != 0 {
            return c;
        }
        return cmp_opt(x.apply_to_quantity, y.apply_to_quantity);
    }
    0
}

fn bn_max0(v: Bn) -> Bn {
    if v.lt(&Bn::ZERO) {
        Bn::ZERO
    } else {
        v
    }
}

/// `filterItemsByPromotionRules` — položky, na které pravidla sedí, od nejdražšího řádku.
fn filter_by_rules<'a>(items: &'a [CtxItem], rules: &[Rule]) -> Vec<&'a CtxItem> {
    let mut out: Vec<&CtxItem> = items.iter().filter(|i| rules_valid(rules, &i.json, Some("items"))).collect();
    js_sort(&mut out, |a, b| if a.subtotal.lt(&b.subtotal) { 1 } else { -1 });
    out
}

/// `calculateRemainingQuantities`.
fn remaining_quantities(eligible: &[&CtxItem], used: &[(String, Vec<(String, Bn)>)], code: &str) -> Vec<(String, Bn)> {
    eligible
        .iter()
        .map(|i| {
            let consumed = used
                .iter()
                .filter(|(c, _)| c != code)
                .flat_map(|(_, list)| list.iter())
                .filter(|(id, _)| *id == i.id)
                .fold(Bn::ZERO, |a, (_, q)| a.add(*q));
            (i.id.clone(), bn_max0(i.quantity.sub(consumed)))
        })
        .collect()
}

fn get_q(m: &[(String, Bn)], id: &str) -> Option<Bn> {
    m.iter().find(|(k, _)| k == id).map(|(_, v)| *v)
}

fn set_q(m: &mut Vec<(String, Bn)>, id: &str, v: Bn) {
    match m.iter_mut().find(|(k, _)| k == id) {
        Some(x) => x.1 = v,
        None => m.push((id.to_string(), v)),
    }
}

/// `getComputedActionsForBuyGet`.
fn actions_for_buyget(
    p: &Promotion,
    app: &AppMethod,
    items: &[CtxItem],
    applied: &mut HashMap<String, Bn>,
    eligible_buy_map: &mut Vec<(String, Vec<(String, Bn)>)>,
    eligible_target_map: &mut Vec<(String, Vec<(String, Bn)>)>,
) -> Vec<Action> {
    let mut out = Vec::new();
    let min_buy = Bn::int(app.buy_rules_min_quantity.unwrap_or(0));
    if items.is_empty() || min_buy.lte(&Bn::ZERO) || app.buy_rules.is_empty() {
        return out;
    }
    let target_apply = Bn::int(app.apply_to_quantity.unwrap_or(0));
    let max_apply = Bn::int(app.max_quantity.unwrap_or(1));
    let buy_items = filter_by_rules(items, &app.buy_rules);
    let target_items = filter_by_rules(items, &app.target_rules);
    let mut rem_buy = remaining_quantities(&buy_items, eligible_buy_map, &p.code);
    let mut rem_target = remaining_quantities(&target_items, eligible_target_map, &p.code);
    let mut total_buy: Vec<(String, Bn)> = Vec::new();
    let mut total_target: Vec<(String, Bn)> = Vec::new();
    let mut amounts: Vec<(String, Bn)> = Vec::new();
    let mut applied_qty = Bn::ZERO;
    for _ in 0..1000 {
        // preparePromotionApplicationState
        let total_rem_buy = rem_buy.iter().fold(Bn::ZERO, |a, (_, q)| a.add(*q));
        if total_rem_buy.lt(&min_buy) {
            break;
        }
        let mut buy_sel: Vec<(String, Bn)> = Vec::new();
        let mut acc = Bn::ZERO;
        for i in &buy_items {
            if acc.gte(&min_buy) {
                break;
            }
            let avail = get_q(&rem_buy, &i.id).unwrap_or(Bn::ZERO);
            if avail.lte(&Bn::ZERO) {
                continue;
            }
            let reservable = avail.min(min_buy.sub(acc));
            if reservable.lte(&Bn::ZERO) {
                continue;
            }
            buy_sel.push((i.id.clone(), Bn::from_f64(reservable.to_f64())));
            acc = acc.add(reservable);
        }
        if acc.lt(&min_buy) {
            break;
        }
        let mut used_in_buy: Vec<(String, Bn)> = Vec::new();
        for (id, q) in &buy_sel {
            let cur = get_q(&used_in_buy, id).unwrap_or(Bn::ZERO);
            set_q(&mut used_in_buy, id, cur.add(*q));
        }
        let mut target_sel: Vec<(String, Bn)> = Vec::new();
        let mut avail_target = Bn::ZERO;
        for i in &target_items {
            let avail = get_q(&rem_target, &i.id).unwrap_or(Bn::ZERO);
            let applicable = avail.sub(get_q(&used_in_buy, &i.id).unwrap_or(Bn::ZERO));
            if applicable.lte(&Bn::ZERO) {
                continue;
            }
            let needed = target_apply.sub(avail_target);
            let allowance = max_apply.sub(applied_qty);
            let fulfillable = needed.min(applicable).min(allowance);
            if fulfillable.lte(&Bn::ZERO) {
                continue;
            }
            target_sel.push((i.id.clone(), Bn::from_f64(fulfillable.to_f64())));
            avail_target = avail_target.add(fulfillable);
            if avail_target.gte(&target_apply) {
                break;
            }
        }
        if !avail_target.gte(&target_apply) {
            break;
        }
        // applyPromotionToTargetItems
        let mut applied_now = Bn::ZERO;
        let mut remaining_to_apply = target_apply;
        for (id, q) in &target_sel {
            if remaining_to_apply.lte(&Bn::ZERO) {
                break;
            }
            let Some(item) = items.iter().find(|i| i.id == *id) else { continue };
            let promo_value = applied.get(id).copied().unwrap_or(Bn::ZERO);
            let multiplier = q.min(remaining_to_apply);
            let per_unit = item.subtotal.div(item.quantity);
            let applicable_amount = per_unit.mul(multiplier);
            let amount = if app.mtype == "fixed" {
                app.value.mul(multiplier).min(applicable_amount)
            } else {
                applicable_amount.mul(app.value).div(Bn::int(100))
            };
            if amount.lte(&Bn::ZERO) {
                continue;
            }
            remaining_to_apply = remaining_to_apply.sub(multiplier);
            if budget_exceeded(p, amount) {
                out.push(Action::Skipped);
                continue;
            }
            // `methodIdPromoValueMap` drží JS číslo (`toNumber()`).
            applied.insert(id.clone(), Bn::from_f64(promo_value.add(amount).to_f64()));
            let cur = get_q(&amounts, id).unwrap_or(Bn::ZERO);
            set_q(&mut amounts, id, cur.add(amount));
            applied_now = applied_now.add(multiplier);
        }
        applied_qty = applied_qty.add(applied_now);
        // updateEligibleItemQuantities
        let mut consumed: Vec<(String, Bn)> = Vec::new();
        for (id, q) in buy_sel.iter().chain(target_sel.iter()) {
            let cur = get_q(&consumed, id).unwrap_or(Bn::ZERO);
            set_q(&mut consumed, id, cur.add(*q));
        }
        for (id, q) in &consumed {
            if let Some(cur) = get_q(&rem_buy, id) {
                set_q(&mut rem_buy, id, cur.sub(*q));
            }
            if let Some(cur) = get_q(&rem_target, id) {
                set_q(&mut rem_target, id, cur.sub(*q));
            }
        }
        for (list, total) in [(&buy_sel, &mut total_buy), (&target_sel, &mut total_target)] {
            for (id, q) in list {
                let cur = get_q(total, id);
                set_q(total, id, cur.map(|c| Bn::from_f64(c.add(*q).to_f64())).unwrap_or(*q));
            }
        }
    }
    for (id, total) in amounts {
        if total.gt(&Bn::ZERO) {
            out.push(Action::AddItem { item_id: id, amount: total, code: p.code.clone(), is_tax_inclusive: false });
        }
    }
    set_list(eligible_buy_map, &p.code, total_buy);
    set_list(eligible_target_map, &p.code, total_target);
    out
}

fn set_list(m: &mut Vec<(String, Vec<(String, Bn)>)>, code: &str, v: Vec<(String, Bn)>) {
    match m.iter_mut().find(|(c, _)| c == code) {
        Some(x) => x.1 = v,
        None => m.push((code.to_string(), v)),
    }
}

/// Existují kódy (v jakémkoli stavu)? Vrátí ty, které chybí.
pub async fn unknown_codes(pool: &PgPool, codes: &[String]) -> Result<Vec<String>, sqlx::Error> {
    if codes.is_empty() {
        return Ok(vec![]);
    }
    let found: Vec<String> = sqlx::query_scalar("select code from promotion where deleted_at is null and code = any($1)")
        .bind(codes)
        .fetch_all(pool)
        .await?;
    Ok(codes.iter().filter(|c| !found.contains(c)).cloned().collect())
}

/// `id` akcí podle kódů.
pub async fn ids_by_code(pool: &PgPool, codes: &[String]) -> Result<HashMap<String, String>, sqlx::Error> {
    if codes.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(sqlx::query("select code, id from promotion where deleted_at is null and code = any($1)")
        .bind(codes)
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get::<String, _>(0), r.get::<String, _>(1)))
        .collect())
}

