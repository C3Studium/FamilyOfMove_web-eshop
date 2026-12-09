//! Balíček po komponentách v Reklamacích a zrušení (`lib/claims/bundle-components.ts`,
//! docs/reklamace-a-zruseni.md §13.5): řádek objednávky, jehož výrobek je sada
//! (`product.metadata.is_bundle`), dostane rozpis komponent s poměrnou cenou
//! (`splitUnitShare`) a stropem kusů (`buildClaimComponents`).
//!
//! Zdroje jako `loadBundleComponentSources`: všechny sady (`query.graph` bez filtru), sada
//! podle výrobku řádku, položky podle `display_order`, cena varianty v regionu a měně
//! objednávky (`calculated_price`), u „zákazník vybírá“ nejlevnější varianta.

use std::collections::HashMap;

use serde_json::{json, Value};

use crate::{
    db::num_json,
    error::ApiResult,
    provoz::customer_email::to_number,
    store::orders::claims::rules::{request_refunds, round2, s, MONEY_EPSILON},
};

pub const EVEN_SPLIT_NOTE: &str = "Cena komponent není k dispozici — cena balíčku rozdělena rovným dílem po kusech.";

/// `BundleComponentSource`.
#[derive(Clone, Debug)]
pub struct Source {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub title: String,
    pub thumbnail: Option<String>,
    pub quantity: f64,
    pub price: Option<f64>,
}

/// `splitUnitShare` — poměrné ceny tak, aby Σ `share × quantity` = `unit_total`.
pub fn split_unit_share(unit_total: f64, comps: &[Source]) -> (Vec<f64>, Option<&'static str>) {
    let total = round2(unit_total).max(0.0);
    let qty: Vec<f64> = comps.iter().map(|c| c.quantity.max(0.0)).collect();
    let pieces: f64 = qty.iter().sum();
    if comps.is_empty() || pieces <= 0.0 {
        return (comps.iter().map(|_| 0.0).collect(), None);
    }
    let all_priced = comps.iter().all(|c| c.price.is_some_and(|p| p.is_finite() && p >= 0.0));
    let weighted: f64 = if all_priced { comps.iter().zip(&qty).map(|(c, q)| c.price.unwrap_or(0.0) * q).sum() } else { 0.0 };
    let mut note = None;
    let mut shares: Vec<f64> = if all_priced && weighted > MONEY_EPSILON {
        let factor = total / weighted;
        comps.iter().map(|c| round2(c.price.unwrap_or(0.0) * factor)).collect()
    } else {
        note = Some(EVEN_SPLIT_NOTE);
        let per = round2(total / pieces);
        qty.iter().map(|_| per).collect()
    };
    let sum = round2(shares.iter().zip(&qty).map(|(s, q)| s * q).sum());
    let drift = round2(total - sum);
    if drift.abs() >= 0.01 {
        for i in (0..shares.len()).rev() {
            if qty[i] > 0.0 {
                shares[i] = round2(shares[i] + drift / qty[i]);
                break;
            }
        }
    }
    (shares, note)
}

/// `refundedComponentQuantitiesOf` — kusy komponent vrácené přes všechny žádosti.
pub fn refunded_quantities(requests: &[Value]) -> HashMap<String, f64> {
    let mut t = HashMap::new();
    for r in requests {
        for e in request_refunds(r) {
            for l in e.get("lines").and_then(Value::as_array).into_iter().flatten() {
                if s(l, "type") != Some("component") {
                    continue;
                }
                let (Some(li), Some(p)) = (s(l, "line_item_id").filter(|x| !x.is_empty()), s(l, "product_id").filter(|x| !x.is_empty())) else { continue };
                *t.entry(format!("{li}:{p}")).or_insert(0.0) += to_number(l.get("quantity")).max(0.0);
            }
        }
    }
    t
}

/// `attachComponents` nad položkami detailu (JSON `ClaimOrderItemDetail`).
pub fn attach(items: &mut [Value], sources: &HashMap<String, Vec<Source>>, requests: &[Value]) {
    let refunded = refunded_quantities(requests);
    for item in items.iter_mut() {
        if item.get("is_bundle").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let li = s(item, "line_item_id").unwrap_or("").to_string();
        let Some(src) = sources.get(&li).filter(|v| !v.is_empty()) else { continue };
        let (shares, note) = split_unit_share(to_number(item.get("unit_total")), src);
        let refundable_qty = to_number(item.get("refundable_quantity"));
        let comps: Vec<Value> = src
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let done = refunded.get(&format!("{li}:{}", c.product_id)).copied().unwrap_or(0.0);
                json!({
                    "product_id": c.product_id,
                    "variant_id": c.variant_id,
                    "title": c.title,
                    "thumbnail": c.thumbnail,
                    "quantity": num_json(c.quantity),
                    "unit_share": num_json(shares.get(i).copied().unwrap_or(0.0)),
                    "refunded_quantity": num_json(done),
                    "refundable_quantity": num_json((c.quantity * refundable_qty - done).max(0.0)),
                })
            })
            .collect();
        if let Some(m) = item.as_object_mut() {
            m.insert("components".into(), Value::Array(comps));
            m.insert("pricing_note".into(), note.map(|n| json!(n)).unwrap_or(Value::Null));
        }
    }
}

/// `loadBundleComponentSources` — zdroje komponent pro položky-balíčky (podle `line_item_id`).
/// Best-effort jako TS: chyba = prázdná mapa.
pub async fn sources(db: &sqlx::PgPool, region_id: Option<&str>, currency: &str, items: &[Value]) -> HashMap<String, Vec<Source>> {
    load(db, region_id, currency, items).await.unwrap_or_default()
}

async fn load(db: &sqlx::PgPool, region_id: Option<&str>, currency: &str, items: &[Value]) -> ApiResult<HashMap<String, Vec<Source>>> {
    use sqlx::Row;
    let mut out = HashMap::new();
    let lines: Vec<(String, String)> = items
        .iter()
        .filter(|i| i.get("is_bundle").and_then(Value::as_bool) == Some(true))
        .filter_map(|i| Some((s(i, "line_item_id")?.to_string(), s(i, "product_id").filter(|p| !p.is_empty())?.to_string())))
        .collect();
    if lines.is_empty() {
        return Ok(out);
    }
    // Sada podle výrobku (u víc sad na jednom výrobku vyhraje poslední, jako `Map.set`).
    let bundles = sqlx::query(
        "select b.id, b.title, p.id as product_id from bundle b
           join bundledproduct_bundle_product_product l on l.bundle_id = b.id and l.deleted_at is null
           join product p on p.id = l.product_id and p.deleted_at is null
          where b.deleted_at is null order by b.id",
    )
    .fetch_all(db)
    .await?;
    let mut by_product: HashMap<String, (String, String)> = HashMap::new();
    for b in &bundles {
        by_product.insert(b.get::<String, _>("product_id"), (b.get::<String, _>("id"), b.get::<String, _>("title")));
    }
    for (line_id, product_id) in lines {
        let Some((bundle_id, bundle_title)) = by_product.get(&product_id).cloned() else { continue };
        let entries = sqlx::query(
            "select i.id, i.quantity, i.display_order, i.variant_mode,
                    p.id as product_id, p.title as product_title, p.thumbnail,
                    fv.id as fixed_id, fv.title as fixed_title
               from bundle_item i
               left join bundledproduct_bundle_item_product_product lp on lp.bundle_item_id = i.id and lp.deleted_at is null
               left join product p on p.id = lp.product_id and p.deleted_at is null
               left join bundledproduct_bundle_item_product_product_variant lv on lv.bundle_item_id = i.id and lv.deleted_at is null
               left join product_variant fv on fv.id = lv.product_variant_id and fv.deleted_at is null
              where i.bundle_id = $1 and i.deleted_at is null order by i.id",
        )
        .bind(&bundle_id)
        .fetch_all(db)
        .await?;
        let mut entries: Vec<_> = entries.iter().collect();
        entries.sort_by_key(|e| e.get::<i32, _>("display_order"));
        let mut srcs = Vec::new();
        for e in entries {
            let pid: Option<String> = e.get("product_id");
            let Some(pid) = pid else { continue };
            let variants: Vec<(String, Option<String>, Option<String>)> = sqlx::query(
                "select v.id, v.title, ps.price_set_id from product_variant v
                   left join product_variant_price_set ps on ps.variant_id = v.id and ps.deleted_at is null
                  where v.product_id = $1 and v.deleted_at is null order by v.id",
            )
            .bind(&pid)
            .fetch_all(db)
            .await?
            .iter()
            .map(|r| (r.get("id"), r.get("title"), r.get("price_set_id")))
            .collect();
            let fixed_id: Option<String> = e.get("fixed_id");
            let mut psets: Vec<String> = variants.iter().filter_map(|(_, _, p)| p.clone()).collect();
            if let Some(f) = &fixed_id {
                if let Some(p) = sqlx::query_scalar::<_, String>("select price_set_id from product_variant_price_set where variant_id = $1 and deleted_at is null").bind(f).fetch_optional(db).await? {
                    psets.push(p);
                }
            }
            let prices = crate::store::pricing::calculate(db, &psets, region_id, currency).await?;
            let price_of = |ps: Option<&String>| -> Option<f64> { ps.and_then(|p| prices.get(p)).and_then(|c| c.get("calculated_amount")).and_then(Value::as_f64).filter(|n| n.is_finite()) };
            let (chosen_id, chosen_price) = if e.get::<String, _>("variant_mode") == "fixed_variant" && fixed_id.is_some() {
                let f = fixed_id.clone().unwrap_or_default();
                let ps: Option<String> = sqlx::query_scalar("select price_set_id from product_variant_price_set where variant_id = $1 and deleted_at is null").bind(&f).fetch_optional(db).await?;
                (Some(f), price_of(ps.as_ref()))
            } else {
                // Nejlevnější s cenou (ostře menší vyhraje), jinak první varianta.
                let mut best: Option<(&String, f64)> = None;
                for (id, _, ps) in &variants {
                    if let Some(p) = price_of(ps.as_ref()) {
                        if best.is_none_or(|(_, bp)| p < bp) {
                            best = Some((id, p));
                        }
                    }
                }
                match best {
                    Some((id, p)) => (Some(id.clone()), Some(p)),
                    None => match variants.first() {
                        Some((id, _, ps)) => (Some(id.clone()), price_of(ps.as_ref())),
                        None => (None, None),
                    },
                }
            };
            let title: Option<String> = e.get("product_title");
            let q = e.get::<i32, _>("quantity") as f64;
            srcs.push(Source {
                product_id: pid,
                variant_id: chosen_id,
                title: title.unwrap_or_else(|| if bundle_title.is_empty() { "Komponenta".into() } else { bundle_title.clone() }),
                thumbnail: e.get("thumbnail"),
                quantity: if q.trunc() >= 1.0 { q.trunc() } else { 1.0 },
                price: chosen_price,
            });
        }
        if !srcs.is_empty() {
            out.insert(line_id, srcs);
        }
    }
    Ok(out)
}
