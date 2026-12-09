//! Součty objednávky jako Medusa: `decorateCartTotals` (@medusajs/utils `totals/cart`)
//! a pomocníci `BigNumber` / `MathBN` / `createRawPropertiesFromBigNumber`.
//!
//! Medusa počítá v bignumber.js (dělení na 20 desetinných míst, zaokrouhlení
//! ROUND_HALF_UP), do JSONu dává `x` jako JS číslo (|x| ≤ 0,0001 → 0) a vedle
//! `raw_x = { value: toPrecision(20) bez koncových nul, precision: 20 }`.
//! Tady stejně nad `rust_decimal` (28 platných číslic — u cen v Kč/€ s rezervou).

use rust_decimal::{Decimal as D, RoundingStrategy};
use serde_json::{json, Map, Value};

/// Hodnota z `raw_x` (`{value}`), čísla nebo řetězce. Nic → 0 (`MathBN.convert(null)`).
pub fn dec(v: Option<&Value>) -> D {
    match v {
        Some(Value::Object(o)) => dec(o.get("value")),
        Some(Value::Number(n)) => parse(&n.to_string()),
        Some(Value::String(s)) => parse(s),
        _ => D::ZERO,
    }
}

fn parse(s: &str) -> D {
    s.parse::<D>().or_else(|_| D::from_scientific(s)).unwrap_or(D::ZERO)
}

/// `MathBN.div` — bignumber.js: 20 desetinných míst, polovina od nuly.
pub fn div(a: D, b: D) -> D {
    if b.is_zero() {
        return D::ZERO;
    }
    a.checked_div(b).unwrap_or(D::ZERO).round_dp_with_strategy(20, RoundingStrategy::MidpointAwayFromZero)
}

pub fn mul(a: D, b: D) -> D {
    a.checked_mul(b).unwrap_or(D::ZERO)
}

/// `trimZeros` z @medusajs/utils.
pub fn trim_zeros(value: &str) -> String {
    let Some((whole, fraction)) = value.split_once('.') else { return value.to_string() };
    let (dec_part, exp) = match fraction.split_once('e') {
        Some((d, e)) => (d, format!("e{e}")),
        None => (fraction, String::new()),
    };
    let dec_part = dec_part.trim_end_matches('0');
    if dec_part.is_empty() {
        format!("{whole}{exp}")
    } else {
        format!("{whole}.{dec_part}{exp}")
    }
}

/// bignumber.js `toPrecision(20)` (+ `trimZeros`, jak to dělá `createRawPropertiesFromBigNumber`).
pub fn precision20(d: D) -> String {
    if d.is_zero() {
        return "0".into();
    }
    let neg = d.is_sign_negative();
    let a = d.abs().normalize();
    // exponent = pozice první platné číslice (1234 → 3, 0.012 → -2)
    let s = a.to_string();
    let e: i64 = match s.split_once('.') {
        Some((w, f)) if w == "0" => -((f.len() - f.trim_start_matches('0').len()) as i64) - 1,
        Some((w, _)) => w.len() as i64 - 1,
        None => s.len() as i64 - 1,
    };
    let sign = if neg { "-" } else { "" };
    if e <= -7 {
        // exponenciální zápis: 20 platných číslic
        let shifted = a * D::from_i128_with_scale(1, 0) * pow10((-e) as u32);
        let r = shifted.round_dp_with_strategy(19, RoundingStrategy::MidpointAwayFromZero);
        return format!("{sign}{}e{e}", trim_zeros(&r.to_string()));
    }
    let dp = 19 - e;
    if dp < 0 {
        return format!("{sign}{}", a.round_dp(0));
    }
    let r = a.round_dp_with_strategy(dp.min(28) as u32, RoundingStrategy::MidpointAwayFromZero);
    format!("{sign}{}", trim_zeros(&r.to_string()))
}

fn pow10(n: u32) -> D {
    let mut x = D::ONE;
    for _ in 0..n {
        x *= D::TEN;
    }
    x
}

/// `BigNumber#toJSON`: JS číslo, |x| ≤ MEDUSA_EPSILON (0,0001) → 0.
pub fn num(d: D) -> Value {
    let f: f64 = d.to_string().parse().unwrap_or(0.0);
    if f.abs() <= 0.0001 {
        return Value::from(0);
    }
    crate::db::num_json(f)
}

/// Spočtená hodnota → (`x`, `raw_x`).
pub fn put(m: &mut Map<String, Value>, key: &str, d: D) {
    m.insert(key.into(), num(d));
    m.insert(format!("raw_{key}"), json!({ "value": precision20(d), "precision": 20 }));
}

/// `transformPropertiesToBigNumber` + `createRawPropertiesFromBigNumber` nad řádkem z DB:
/// každé `raw_x` s hodnotou dá `x` (číslo z `raw_x.value`) a `raw_x.value` bez koncových nul.
pub fn normalize_raw(m: &mut Map<String, Value>) {
    let keys: Vec<String> = m.keys().filter(|k| k.starts_with("raw_")).cloned().collect();
    for k in keys {
        let Some(Value::Object(raw)) = m.get(&k).cloned() else { continue };
        let Some(v) = raw.get("value") else { continue };
        let d = dec(Some(v));
        let mut raw2 = raw.clone();
        let s = match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        raw2.insert("value".into(), Value::String(trim_zeros(&s)));
        if !raw2.contains_key("precision") {
            raw2.insert("precision".into(), json!(20));
        }
        m.insert(k.clone(), Value::Object(raw2));
        m.insert(k["raw_".len()..].to_string(), num(d));
    }
}

/// Hodnota pole jako Decimal (z `raw_x`, jinak z `x`).
pub fn get(m: &Map<String, Value>, key: &str) -> D {
    match m.get(&format!("raw_{key}")) {
        Some(Value::Object(o)) if o.get("value").is_some() => dec(o.get("value")),
        _ => dec(m.get(key)),
    }
}

fn defined(m: &Map<String, Value>, key: &str) -> bool {
    matches!(m.get(key), Some(v) if !v.is_null())
}

fn rates(lines: &[Value]) -> D {
    lines.iter().filter_map(Value::as_object).fold(D::ZERO, |acc, t| acc + get(t, "rate"))
}

/// `calculateTaxTotal`: daň z částky, volitelně zapíše `total`/`subtotal` na daňové řádky.
fn tax_total(lines: &mut [Value], taxable: D, set: Option<&str>) -> D {
    let mut sum = D::ZERO;
    for t in lines.iter_mut().filter_map(Value::as_object_mut) {
        let amount = mul(taxable, div(get(t, "rate"), D::ONE_HUNDRED));
        if let Some(f) = set {
            put(t, f, amount);
        }
        sum += amount;
    }
    sum
}

struct Adj {
    total: D,
    subtotal: D,
    tax_total: D,
    subtotal_per_item: D,
}

/// `calculateAdjustmentTotal`.
fn adjustment_total(adjustments: &mut [Value], tax_rate: D, quantity: Option<D>) -> Adj {
    let (mut subtotal, mut total, mut tax) = (D::ZERO, D::ZERO, D::ZERO);
    for a in adjustments.iter_mut().filter_map(Value::as_object_mut) {
        if !defined(a, "amount") && !defined(a, "raw_amount") {
            continue;
        }
        let amount = get(a, "amount");
        let is_incl = a.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false);
        let sub = if is_incl { div(amount, D::ONE + tax_rate) } else { amount };
        let t = mul(sub, tax_rate);
        let tot = sub + t;
        subtotal += sub;
        tax += t;
        total += tot;
        put(a, "subtotal", sub);
        put(a, "total", tot);
    }
    let q = quantity.unwrap_or(D::ONE);
    let per = if q.is_zero() { D::ZERO } else { div(subtotal, q) };
    Adj { total, subtotal, tax_total: tax, subtotal_per_item: per }
}

fn arr<'a>(m: &'a mut Map<String, Value>, k: &str) -> &'a mut Vec<Value> {
    if !matches!(m.get(k), Some(Value::Array(_))) {
        m.insert(k.into(), Value::Array(vec![]));
    }
    match m.get_mut(k) {
        Some(Value::Array(a)) => a,
        _ => unreachable!(),
    }
}

const EXTRA_QUANTITY: &[(&str, &str)] = &[
    ("fulfilled_quantity", "fulfilled_total"),
    ("shipped_quantity", "shipped_total"),
    ("return_requested_quantity", "return_requested_total"),
    ("return_received_quantity", "return_received_total"),
    ("return_dismissed_quantity", "return_dismissed_total"),
    ("written_off_quantity", "write_off_total"),
];

struct ItemTotals {
    subtotal: D,
    total: D,
    original_total: D,
    tax_total: D,
    original_tax_total: D,
    discount_total: D,
    discount_subtotal: D,
    discount_tax_total: D,
    extra: Vec<(&'static str, D)>,
}

/// `getLineItemTotals` (+ `setRefundableTotal`) — zapíše součty na položku.
fn line_item_totals(item: &mut Map<String, Value>) -> ItemTotals {
    let tax_inclusive = item.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false);
    let quantity = get(item, "quantity");
    let unit_price = get(item, "unit_price");
    let mut tax_lines = std::mem::take(arr(item, "tax_lines"));
    let mut adjustments = std::mem::take(arr(item, "adjustments"));
    let sum_rate = div(rates(&tax_lines), D::ONE_HUNDRED);
    let total_price = mul(unit_price, quantity);
    let subtotal = if tax_inclusive { div(total_price, D::ONE + sum_rate) } else { total_price };
    let adj = adjustment_total(&mut adjustments, sum_rate, Some(quantity));

    let detail = item.get("detail").and_then(Value::as_object).cloned();
    let dq = |k: &str| detail.as_ref().map(|d| get(d, k)).unwrap_or(D::ZERO);
    let returned = dq("return_received_quantity") + dq("return_dismissed_quantity");
    let current_q = quantity - returned;
    let current_price = mul(unit_price, current_q);
    let current_sub = if tax_inclusive { div(current_price, D::ONE + sum_rate) } else { current_price };
    let current_disc = mul(adj.subtotal_per_item, current_q);
    let tax = tax_total(&mut tax_lines, current_sub - current_disc, Some("total"));
    let original_tax = tax_total(&mut tax_lines, current_sub, Some("subtotal"));
    let full_taxable = subtotal - adj.subtotal;
    let tax_full = tax_total(&mut tax_lines, full_taxable, None);
    let full_net = full_taxable + tax_full;

    let total = current_sub - current_disc + tax;
    let original_total = if tax_inclusive { current_price } else { current_sub + original_tax };
    let t = ItemTotals {
        subtotal: current_sub,
        total,
        original_total,
        tax_total: tax,
        original_tax_total: original_tax,
        discount_subtotal: current_disc,
        discount_tax_total: original_tax - tax,
        discount_total: current_disc + (original_tax - tax),
        extra: Vec::new(),
    };
    put(item, "subtotal", t.subtotal);
    put(item, "total", t.total);
    put(item, "original_subtotal", original_total - original_tax);
    put(item, "original_total", original_total);
    put(item, "discount_subtotal", t.discount_subtotal);
    put(item, "discount_tax_total", t.discount_tax_total);
    put(item, "discount_total", t.discount_total);
    put(item, "tax_total", t.tax_total);
    put(item, "original_tax_total", t.original_tax_total);

    let mut t = t;
    if let Some(d) = &detail {
        if ["return_requested_quantity", "return_received_quantity", "return_dismissed_quantity"]
            .iter()
            .any(|k| defined(d, k) || defined(d, &format!("raw_{k}")))
        {
            // setRefundableTotal
            let all_returned = dq("return_requested_quantity") + dq("return_received_quantity") + dq("return_dismissed_quantity");
            let cur = quantity - all_returned;
            let discount = if tax_inclusive { adj.total } else { adj.subtotal };
            let per_unit_disc = div(discount, quantity);
            let refundable_sub = mul(cur, unit_price) - mul(cur, per_unit_disc);
            let refundable_tax = if tax_inclusive { D::ZERO } else { tax_total(&mut tax_lines, refundable_sub, None) };
            let refundable = refundable_sub + refundable_tax;
            put(item, "refundable_total_per_unit", if cur.is_zero() { D::ZERO } else { div(refundable, cur) });
            put(item, "refundable_total", refundable);
        }
        let per_unit = div(full_net, if quantity.is_zero() { D::ONE } else { quantity });
        for (q, field) in EXTRA_QUANTITY {
            if defined(d, q) || defined(d, &format!("raw_{q}")) {
                let v = mul(per_unit, get(d, q));
                put(item, field, v);
                t.extra.push((field, v));
            }
        }
    }
    item.insert("tax_lines".into(), Value::Array(tax_lines));
    item.insert("adjustments".into(), Value::Array(adjustments));
    t
}

struct MethodTotals {
    subtotal: D,
    total: D,
    original_total: D,
    tax_total: D,
    original_tax_total: D,
    discount_total: D,
    discount_subtotal: D,
    discount_tax_total: D,
}

/// `getShippingMethodTotals`.
fn shipping_method_totals(sm: &mut Map<String, Value>) -> MethodTotals {
    let tax_inclusive = sm.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false);
    let amount = get(sm, "amount");
    let mut tax_lines = std::mem::take(arr(sm, "tax_lines"));
    let mut adjustments = std::mem::take(arr(sm, "adjustments"));
    let sum_rate = div(rates(&tax_lines), D::ONE_HUNDRED);
    let subtotal = if tax_inclusive { div(amount, D::ONE + sum_rate) } else { amount };
    let adj = adjustment_total(&mut adjustments, sum_rate, None);
    let tax = tax_total(&mut tax_lines, subtotal - adj.subtotal, Some("total"));
    let original_tax = tax_total(&mut tax_lines, subtotal, Some("subtotal"));
    let original_total = if tax_inclusive { amount } else { subtotal + original_tax };
    let t = MethodTotals {
        subtotal,
        total: subtotal - adj.subtotal + tax,
        original_total,
        tax_total: tax,
        original_tax_total: original_tax,
        discount_total: adj.total,
        discount_subtotal: adj.subtotal,
        discount_tax_total: adj.tax_total,
    };
    put(sm, "amount", amount);
    put(sm, "subtotal", t.subtotal);
    put(sm, "total", t.total);
    put(sm, "original_subtotal", original_total - original_tax);
    put(sm, "original_total", t.original_total);
    put(sm, "discount_total", t.discount_total);
    put(sm, "discount_subtotal", t.discount_subtotal);
    put(sm, "discount_tax_total", t.discount_tax_total);
    put(sm, "tax_total", t.tax_total);
    put(sm, "original_tax_total", t.original_tax_total);
    sm.insert("tax_lines".into(), Value::Array(tax_lines));
    sm.insert("adjustments".into(), Value::Array(adjustments));
    t
}

/// Nejmenší krok měny (`getEpsilonFromDecimalPrecision`): Kč i € mají 2 místa.
pub fn currency_epsilon(_currency: Option<&str>) -> D {
    D::new(1, 2)
}

/// `decorateCartTotals(order)` — položky, doprava, dobropisy, souhrn.
pub fn decorate(order: &mut Map<String, Value>) {
    let currency = order.get("currency_code").and_then(Value::as_str).map(str::to_string);
    let eps = currency_epsilon(currency.as_deref());
    let mut subtotal = D::ZERO;
    let mut discount_total = D::ZERO;
    let mut discount_subtotal = D::ZERO;
    let mut discount_tax_total = D::ZERO;
    let (mut it_sub, mut it_total, mut it_orig_total, mut it_orig_sub, mut it_tax, mut it_orig_tax, mut it_disc) =
        (D::ZERO, D::ZERO, D::ZERO, D::ZERO, D::ZERO, D::ZERO, D::ZERO);
    let mut extra: Vec<(&'static str, D)> = Vec::new();
    let has_items = matches!(order.get("items"), Some(Value::Array(_)));
    let mut return_requested = D::ZERO;
    if let Some(Value::Array(items)) = order.get_mut("items") {
        for item in items.iter_mut().filter_map(Value::as_object_mut) {
            let t = line_item_totals(item);
            subtotal += t.subtotal;
            discount_total += t.discount_total;
            discount_subtotal += t.discount_subtotal;
            discount_tax_total += t.discount_tax_total;
            it_total += t.total;
            it_orig_total += t.original_total;
            it_orig_sub += t.subtotal;
            it_sub += t.subtotal;
            it_tax += t.tax_total;
            it_orig_tax += t.original_tax_total;
            it_disc += t.discount_total;
            for (k, v) in t.extra {
                match extra.iter_mut().find(|(e, _)| *e == k) {
                    Some((_, sum)) => *sum += v,
                    None => extra.push((k, v)),
                }
                if k == "return_requested_total" {
                    return_requested += v;
                }
            }
        }
    }
    let (mut sh_sub, mut sh_total, mut sh_orig_total, mut sh_orig_sub, mut sh_tax, mut sh_orig_tax, mut sh_disc) =
        (D::ZERO, D::ZERO, D::ZERO, D::ZERO, D::ZERO, D::ZERO, D::ZERO);
    let has_methods = matches!(order.get("shipping_methods"), Some(Value::Array(_)));
    if let Some(Value::Array(methods)) = order.get_mut("shipping_methods") {
        for sm in methods.iter_mut().filter_map(Value::as_object_mut) {
            let t = shipping_method_totals(sm);
            subtotal += t.subtotal;
            discount_total += t.discount_total;
            discount_subtotal += t.discount_subtotal;
            discount_tax_total += t.discount_tax_total;
            sh_sub += t.subtotal;
            sh_total += t.total;
            sh_orig_total += t.original_total;
            sh_orig_sub += t.subtotal;
            sh_tax += t.tax_total;
            sh_orig_tax += t.original_tax_total;
            sh_disc += t.discount_total;
        }
    }
    // calculateCreditLinesTotal (includesTax: false, sazba 0)
    let (mut cl_total, mut cl_sub) = (D::ZERO, D::ZERO);
    if let Some(Value::Array(lines)) = order.get_mut("credit_lines") {
        for cl in lines.iter_mut().filter_map(Value::as_object_mut) {
            if !defined(cl, "amount") && !defined(cl, "raw_amount") {
                continue;
            }
            let amount = get(cl, "amount");
            cl_sub += amount;
            put(cl, "subtotal", amount);
            put(cl, "total", amount);
            cl_total += amount;
        }
    }
    let cl_tax = D::ZERO;
    if cl_total <= eps {
        cl_total = D::ZERO;
        cl_sub = D::ZERO;
    }
    let tax = it_tax + sh_tax;
    let orig_tax = it_orig_tax + sh_orig_tax;
    let total = subtotal + tax - discount_subtotal - cl_total;
    put(order, "total", total);
    put(order, "subtotal", subtotal);
    put(order, "tax_total", tax);
    put(order, "discount_total", discount_total);
    put(order, "discount_subtotal", discount_subtotal);
    put(order, "discount_tax_total", discount_tax_total);
    put(order, "credit_line_total", cl_total);
    put(order, "credit_line_subtotal", cl_sub);
    put(order, "credit_line_tax_total", cl_tax);
    put(order, "original_total", it_orig_total + sh_orig_total);
    put(order, "original_subtotal", it_orig_sub + sh_orig_sub);
    put(order, "original_tax_total", orig_tax);
    if has_items {
        put(order, "item_total", it_total);
        put(order, "item_subtotal", it_sub);
        put(order, "item_tax_total", it_tax);
        put(order, "item_discount_total", it_disc);
        put(order, "original_item_total", it_orig_total);
        put(order, "original_item_subtotal", it_orig_sub);
        put(order, "original_item_tax_total", it_orig_tax);
        for (k, v) in extra {
            put(order, k, v);
        }
    }
    if has_methods {
        put(order, "shipping_total", sh_total);
        put(order, "shipping_subtotal", sh_sub);
        put(order, "shipping_tax_total", sh_tax);
        put(order, "shipping_discount_total", sh_disc);
        put(order, "original_shipping_tax_total", sh_orig_tax);
        put(order, "original_shipping_subtotal", sh_orig_sub);
        put(order, "original_shipping_total", sh_orig_total);
    }
    if let Some(Value::Object(summary)) = order.get_mut("summary") {
        let pending = total - return_requested - get(summary, "transaction_total");
        let pending = if pending.abs() <= eps { D::ZERO } else { pending };
        put(summary, "pending_difference", pending);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn precision_like_bignumber_js() {
        assert_eq!(precision20("1154.53263315828956666667".parse().unwrap()), "1154.5326331582895667");
        assert_eq!(precision20("3676".parse().unwrap()), "3676");
        assert_eq!(precision20("0.00012340000".parse().unwrap()), "0.0001234");
        assert_eq!(precision20("500.00000000000000000001".parse().unwrap()), "500");
        assert_eq!(precision20("-12.5".parse().unwrap()), "-12.5");
        assert_eq!(precision20("0.00000000000000000001".parse().unwrap()), "1e-20");
    }

    #[test]
    fn division_rounds_to_20_places() {
        let d = div("3463.5978994748687".parse().unwrap(), D::from(3));
        assert_eq!(d.to_string(), "1154.53263315828956666667");
    }

    #[test]
    fn epsilon_in_json() {
        assert_eq!(num("0.00001".parse().unwrap()), json!(0));
        assert_eq!(num("141.5978994748687".parse().unwrap()), json!(141.5978994748687));
    }

    #[test]
    fn trim() {
        assert_eq!(trim_zeros("1.2300"), "1.23");
        assert_eq!(trim_zeros("5.000"), "5");
        assert_eq!(trim_zeros("1.0000e-7"), "1e-7");
    }
}
