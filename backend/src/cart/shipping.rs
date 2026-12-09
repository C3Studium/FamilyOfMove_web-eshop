//! Volby dopravy pro košík — `listShippingOptionsForCartWorkflow` (Store API),
//! `listShippingOptionsForCartWithPricingWorkflow` (přidání a přepočet dopravy)
//! a `validateFulfillmentData` poskytovatelů projektu (Česká pošta, osobní odběr,
//! Zásilkovna).
//!
//! Volby: prodejní kanál košíku → sklady → sady plnění → zóny (geografická shoda
//! s doručovací adresou) → volby s pravidly splněnými kontextem
//! (`is_return`, `enabled_in_store`). Pevná cena z cenové sady volby.
//! Počítaná cena (`price_type = calculated`) se počítá jen u České pošty (balíky
//! podle třídy zásilky); volby do zahraničí řeší Medusa (proxy výš).

use std::collections::HashMap;

use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use super::{
    model::{s, Obj},
    pricing,
};
use crate::db::row_json;

/// Volba dopravy se vším, co odpověď a workflow potřebují.
#[derive(Clone, Debug, Default)]
pub struct OptionInfo {
    /// Sloupce `shipping_option` + načtené vztahy (`service_zone`, `type`, `provider`, `rules`,
    /// `prices`, `calculated_price`) pod svými jmény.
    pub obj: Obj,
    pub stock_location: Value,
}

impl OptionInfo {
    pub fn id(&self) -> &str {
        s(&self.obj, "id").unwrap_or("")
    }
    pub fn calculated_amount(&self) -> Option<Value> {
        self.obj.get("calculated_price").and_then(|c| c.get("calculated_amount")).filter(|v| !v.is_null()).cloned()
    }
    pub fn tax_inclusive(&self) -> bool {
        self.obj
            .get("calculated_price")
            .and_then(|c| c.get("is_calculated_price_tax_inclusive"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }
}

/// Adresa pro geografickou shodu.
#[derive(Clone, Debug, Default)]
pub struct Addr {
    pub country_code: Option<String>,
    pub province: Option<String>,
    pub city: Option<String>,
    pub postal_code: Option<String>,
}

impl Addr {
    pub fn from_obj(a: Option<&Obj>) -> Addr {
        let g = |k: &str| a.and_then(|a| s(a, k)).filter(|v| !v.is_empty()).map(str::to_string);
        Addr { country_code: g("country_code"), province: g("province"), city: g("city"), postal_code: g("postal_code") }
    }
}

fn geo_ok(zones: &[Obj], a: &Addr) -> bool {
    // `$or` od nejužší (zip) po zemi; zóna musí mít daný typ a shodné vlastnosti.
    let Some(country) = &a.country_code else { return true };
    let eq = |z: &Obj, k: &str, v: &Option<String>| s(z, k).map(str::to_string) == *v;
    zones.iter().any(|z| match s(z, "type") {
        Some("country") => s(z, "country_code") == Some(country.as_str()),
        Some("province") => a.province.is_some() && s(z, "country_code") == Some(country.as_str()) && eq(z, "province_code", &a.province),
        Some("city") => {
            a.city.is_some()
                && s(z, "country_code") == Some(country.as_str())
                && (a.province.is_none() || eq(z, "province_code", &a.province))
                && eq(z, "city", &a.city)
        }
        Some("zip") => {
            a.postal_code.is_some()
                && s(z, "country_code") == Some(country.as_str())
                && (a.province.is_none() || eq(z, "province_code", &a.province))
                && (a.city.is_none() || eq(z, "city", &a.city))
                && z.get("postal_expression") == Some(&Value::String(a.postal_code.clone().unwrap_or_default()))
        }
        _ => false,
    })
}

/// Pravidlo volby proti kontextu (`isContextValid`): hodnota kontextu jako řetězec.
fn rule_ok(rule: &Obj, ctx: &Map<String, Value>) -> bool {
    let attr = s(rule, "attribute").unwrap_or("");
    let op = s(rule, "operator").unwrap_or("");
    let cv = match ctx.get(attr) {
        Some(Value::String(x)) => x.clone(),
        Some(v) => crate::body::js_string(v),
        None => "undefined".into(),
    };
    let rv = rule.get("value").cloned().unwrap_or(Value::Null);
    let rv_str = match &rv {
        Value::String(x) => x.clone(),
        v => crate::body::js_string(v),
    };
    let num = |x: &str| x.parse::<f64>().unwrap_or(f64::NAN);
    match op {
        "eq" => cv == rv_str,
        "ne" => cv != rv_str,
        "in" => rv.as_array().is_some_and(|a| a.iter().any(|x| x.as_str() == Some(cv.as_str()))),
        "nin" => !rv.as_array().is_some_and(|a| a.iter().any(|x| x.as_str() == Some(cv.as_str()))),
        "gt" => num(&cv) > num(&rv_str),
        "gte" => num(&cv) >= num(&rv_str),
        "lt" => num(&cv) < num(&rv_str),
        "lte" => num(&cv) <= num(&rv_str),
        _ => false,
    }
}

/// Volby dostupné košíku. `option_ids` zúží na dané; ceny v měně/regionu košíku.
pub async fn options_for_cart(
    pool: &PgPool,
    sales_channel_id: &str,
    currency: &str,
    region_id: Option<&str>,
    address: &Addr,
    option_ids: Option<&[String]>,
    is_return: bool,
    pricing_ctx: &Value,
) -> Result<Vec<OptionInfo>, sqlx::Error> {
    // Sklady kanálu a jejich sady plnění.
    let locs = sqlx::query(
        "select l.stock_location_id, lfs.fulfillment_set_id from sales_channel_stock_location l \
         join stock_location sl on sl.id = l.stock_location_id and sl.deleted_at is null \
         join location_fulfillment_set lfs on lfs.stock_location_id = l.stock_location_id and lfs.deleted_at is null \
         where l.sales_channel_id = $1 and l.deleted_at is null",
    )
    .bind(sales_channel_id)
    .fetch_all(pool)
    .await?;
    let mut set_location: HashMap<String, String> = HashMap::new();
    for r in &locs {
        set_location.insert(r.get("fulfillment_set_id"), r.get("stock_location_id"));
    }
    let set_ids: Vec<String> = set_location.keys().cloned().collect();
    if set_ids.is_empty() {
        return Ok(vec![]);
    }
    let options: Vec<Obj> = sqlx::query(
        "select so.* from shipping_option so join service_zone sz on sz.id = so.service_zone_id and sz.deleted_at is null \
         join fulfillment_set fs on fs.id = sz.fulfillment_set_id and fs.deleted_at is null \
         where so.deleted_at is null and fs.id = any($1) and ($2::text[] is null or so.id = any($2)) order by so.id",
    )
    .bind(&set_ids)
    .bind(option_ids)
    .fetch_all(pool)
    .await?
    .iter()
    .map(row_json)
    .collect();
    if options.is_empty() {
        return Ok(vec![]);
    }
    let zone_ids: Vec<String> = options.iter().filter_map(|o| s(o, "service_zone_id").map(str::to_string)).collect();
    let opt_ids: Vec<String> = options.iter().filter_map(|o| s(o, "id").map(str::to_string)).collect();
    let zones: HashMap<String, Obj> = sqlx::query("select * from service_zone where id = any($1)")
        .bind(&zone_ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .filter_map(|z| s(&z, "id").map(|id| (id.to_string(), z.clone())))
        .collect();
    let mut geo: HashMap<String, Vec<Obj>> = HashMap::new();
    for g in sqlx::query("select * from geo_zone where service_zone_id = any($1) and deleted_at is null").bind(&zone_ids).fetch_all(pool).await? {
        let g = row_json(&g);
        geo.entry(s(&g, "service_zone_id").unwrap_or("").to_string()).or_default().push(g);
    }
    let sets: HashMap<String, Obj> = sqlx::query("select * from fulfillment_set where id = any($1)")
        .bind(&set_ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .filter_map(|z| s(&z, "id").map(|id| (id.to_string(), z.clone())))
        .collect();
    let mut rules: HashMap<String, Vec<Obj>> = HashMap::new();
    for r in sqlx::query("select * from shipping_option_rule where shipping_option_id = any($1) and deleted_at is null")
        .bind(&opt_ids)
        .fetch_all(pool)
        .await?
    {
        let r = row_json(&r);
        rules.entry(s(&r, "shipping_option_id").unwrap_or("").to_string()).or_default().push(r);
    }
    let ctx: Map<String, Value> = json!({
        "is_return": if is_return { "true" } else { "false" },
        "enabled_in_store": "true",
    })
    .as_object()
    .cloned()
    .unwrap_or_default();

    let mut out = Vec::new();
    for o in options {
        let zid = s(&o, "service_zone_id").unwrap_or("").to_string();
        if address.country_code.is_some() && !geo_ok(geo.get(&zid).map(Vec::as_slice).unwrap_or(&[]), address) {
            continue;
        }
        let oid = s(&o, "id").unwrap_or("").to_string();
        let orules = rules.get(&oid).cloned().unwrap_or_default();
        if !orules.is_empty() && !orules.iter().all(|r| rule_ok(r, &ctx)) {
            continue;
        }
        out.push((o, orules));
    }
    // Vztahy a ceny.
    let ids: Vec<String> = out.iter().filter_map(|(o, _)| s(o, "id").map(str::to_string)).collect();
    let types: HashMap<String, Obj> = by_id(pool, "select * from shipping_option_type where id = any($1)", out.iter().filter_map(|(o, _)| s(o, "shipping_option_type_id").map(str::to_string)).collect()).await?;
    let providers: HashMap<String, Obj> =
        by_id(pool, "select * from fulfillment_provider where id = any($1)", out.iter().filter_map(|(o, _)| s(o, "provider_id").map(str::to_string)).collect()).await?;
    let price_sets: HashMap<String, String> = sqlx::query(
        "select shipping_option_id, price_set_id from shipping_option_price_set where shipping_option_id = any($1) and deleted_at is null",
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| (r.get::<String, _>(0), r.get::<String, _>(1)))
    .collect();
    let ps_ids: Vec<String> = price_sets.values().cloned().collect();
    let mut prices: HashMap<String, Vec<Obj>> = HashMap::new();
    for p in sqlx::query("select * from price where price_set_id = any($1) and deleted_at is null").bind(&ps_ids).fetch_all(pool).await? {
        let mut p = row_json(&p);
        for k in ["amount", "min_quantity", "max_quantity"] {
            if let Some(raw) = p.get(&format!("raw_{k}")).cloned().filter(|v| !v.is_null()) {
                p.insert(k.into(), super::bn::Bn::from_json(&raw).json());
            }
        }
        let rules: Vec<Value> = vec![];
        p.insert("price_rules".into(), Value::Array(rules));
        prices.entry(s(&p, "price_set_id").unwrap_or("").to_string()).or_default().push(p);
    }
    let price_rule_ids: Vec<String> = prices.values().flatten().filter_map(|p| s(p, "id").map(str::to_string)).collect();
    let mut price_rules: HashMap<String, Vec<Obj>> = HashMap::new();
    for r in sqlx::query("select * from price_rule where price_id = any($1) and deleted_at is null").bind(&price_rule_ids).fetch_all(pool).await? {
        let r = row_json(&r);
        price_rules.entry(s(&r, "price_id").unwrap_or("").to_string()).or_default().push(r);
    }
    let loc_ids: Vec<String> = set_location.values().cloned().collect();
    let locations: HashMap<String, Obj> = by_id(pool, "select * from stock_location where id = any($1) and deleted_at is null", loc_ids).await?;
    let addr_ids: Vec<String> = locations.values().filter_map(|l| s(l, "address_id").map(str::to_string)).collect();
    let addresses: HashMap<String, Obj> = by_id(pool, "select * from stock_location_address where id = any($1) and deleted_at is null", addr_ids).await?;

    let available = pricing::rule_attributes(pool).await?;
    let mut result = Vec::new();
    for (mut o, orules) in out {
        let oid = s(&o, "id").unwrap_or("").to_string();
        let zid = s(&o, "service_zone_id").unwrap_or("").to_string();
        let mut zone = zones.get(&zid).cloned().unwrap_or_default();
        let set_id = s(&zone, "fulfillment_set_id").unwrap_or("").to_string();
        let mut set = sets.get(&set_id).cloned().unwrap_or_default();
        let loc_id = set_location.get(&set_id).cloned();
        let mut location = loc_id.as_ref().and_then(|l| locations.get(l)).cloned().unwrap_or_default();
        let address = s(&location, "address_id").and_then(|a| addresses.get(a)).cloned();
        location.insert("address".into(), address.map(Value::Object).unwrap_or(Value::Null));
        set.insert("location".into(), Value::Object(location.clone()));
        zone.insert("fulfillment_set".into(), Value::Object(set));
        zone.insert("geo_zones".into(), Value::Array(geo.get(&zid).cloned().unwrap_or_default().into_iter().map(Value::Object).collect()));
        o.insert("service_zone".into(), Value::Object(zone));
        o.insert(
            "type".into(),
            s(&o, "shipping_option_type_id").and_then(|t| types.get(t)).cloned().map(Value::Object).unwrap_or(Value::Null),
        );
        o.insert("provider".into(), s(&o, "provider_id").and_then(|p| providers.get(p)).cloned().map(Value::Object).unwrap_or(Value::Null));
        o.insert("rules".into(), Value::Array(orules.into_iter().map(Value::Object).collect()));
        let ps = price_sets.get(&oid).cloned();
        let mut plist = ps.as_ref().and_then(|p| prices.get(p)).cloned().unwrap_or_default();
        for p in plist.iter_mut() {
            let pr = s(p, "id").and_then(|id| price_rules.get(id)).cloned().unwrap_or_default();
            p.insert("price_rules".into(), Value::Array(pr.into_iter().map(Value::Object).collect()));
        }
        o.insert("prices".into(), Value::Array(plist.into_iter().map(Value::Object).collect()));
        let calc = match (s(&o, "price_type"), &ps) {
            (Some("flat"), Some(ps)) => {
                let ctx = pricing::PriceCtx {
                    currency: currency.to_string(),
                    region_id: region_id.map(str::to_string),
                    quantity: None,
                    attrs: pricing::cart_context_attrs(pricing_ctx, &available),
                    nums: pricing::cart_context_nums(pricing_ctx, &available),
                };
                pricing::calculate(pool, ps, &ctx).await?
            }
            _ => None,
        };
        o.insert("calculated_price".into(), calc.unwrap_or(Value::Null));
        result.push(OptionInfo { obj: o, stock_location: Value::Object(location) });
    }
    Ok(result)
}

/// Kontext ceny voleb dopravy (`calculated_price.context` v `listShippingOptionsForCart*`):
/// pole košíku `cartFieldsForPricingContext` se součty — `item_total` a `total` jako čísla,
/// takže pravidla cen typu „zdarma od X“ (`item_total gte X`) platí jako v Meduse.
pub async fn pricing_context(pool: &PgPool, g: &super::model::CartGraph) -> Result<Value, sqlx::Error> {
    let mut d = g.clone();
    super::totals::decorate(&mut d, false);
    let num = |k: &str| d.cart.get(k).map(|v| crate::db::num_json(crate::provoz::customer_email::to_number(Some(v)))).unwrap_or(Value::Null);
    let groups: Vec<Value> = match g.str("customer_id") {
        Some(cid) => sqlx::query_scalar::<_, String>("select customer_group_id from customer_group_customer where customer_id = $1 and deleted_at is null")
            .bind(cid)
            .fetch_all(pool)
            .await?
            .into_iter()
            .map(|id| json!({ "id": id }))
            .collect(),
        None => vec![],
    };
    Ok(json!({
        "id": g.id(),
        "sales_channel_id": g.str("sales_channel_id"),
        "currency_code": g.str("currency_code"),
        "region_id": g.str("region_id"),
        "shipping_address": g.shipping_address.as_ref().map(|a| json!({
            "city": a.get("city"), "country_code": a.get("country_code"), "province": a.get("province"), "postal_code": a.get("postal_code"),
        })),
        "item_total": num("item_total"),
        "total": num("total"),
        "locale": g.cart.get("locale"),
        "email": g.cart.get("email"),
        "customer": g.str("customer_id").map(|c| json!({ "id": c, "groups": groups })),
        "customer_id": g.str("customer_id"),
    }))
}

async fn by_id(pool: &PgPool, sql: &str, ids: Vec<String>) -> Result<HashMap<String, Obj>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(sqlx::query(sql)
        .bind(&ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .filter_map(|r| s(&r, "id").map(|id| (id.to_string(), r.clone())))
        .collect())
}

/// Pole voleb, která `listShippingOptionsForCartWorkflow` přidává vždy.
pub const STORE_OPTION_FIELDS: &[&str] = &[
    "id",
    "name",
    "price_type",
    "service_zone_id",
    "shipping_profile_id",
    "provider_id",
    "data",
    "service_zone.fulfillment_set_id",
    "service_zone.fulfillment_set.type",
    "service_zone.fulfillment_set.location.id",
    "service_zone.fulfillment_set.location.address.*",
    "type.id",
    "type.label",
    "type.description",
    "type.code",
    "provider.id",
    "provider.is_enabled",
    "rules.attribute",
    "rules.value",
    "rules.operator",
    "calculated_price.*",
    "prices.*",
    "prices.price_rules.*",
];

/// `validateFulfillmentData` poskytovatelů projektu. `items` = řádky košíku (metadata).
pub fn validate_fulfillment_data(provider_id: &str, option_data: &Value, data: &Value, items: &[Obj]) -> Value {
    let mut out = data.as_object().cloned().unwrap_or_default();
    if provider_id.starts_with("ceska-posta-fulfillment") {
        let cart_fragile = items.iter().any(|i| i.get("metadata").and_then(|m| m.get("ship_fragile")) == Some(&Value::Bool(true)));
        out.insert("service_code".into(), option_data.get("service_code").cloned().unwrap_or(Value::Null));
        if option_data.get("fragile").is_some_and(|f| crate::cart::project::truthy_js(f)) || cart_fragile {
            out.insert("fragile".into(), Value::Bool(true));
        }
        if super::project::is_international_option(option_data) {
            out.insert("international".into(), Value::Bool(true));
        }
    } else if provider_id.starts_with("pickup") {
        out.insert("service_code".into(), json!("PICKUP"));
        out.insert("personal_pickup".into(), json!(true));
    } else if provider_id.starts_with("packeta") {
        // Zásilkovna: `{ ...optionData, ...data }`.
        let mut merged = option_data.as_object().cloned().unwrap_or_default();
        for (k, v) in out {
            merged.insert(k, v);
        }
        return Value::Object(merged);
    } else if provider_id.starts_with("manual") {
        // ManualFulfillmentService: data beze změny.
    }
    Value::Object(out)
}
