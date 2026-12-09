//! Součty košíku — přepis `decorateCartTotals` z `@medusajs/utils` 2.18 (totals/cart,
//! line-item, shipping-method, adjustment, tax, credit-lines).
//!
//! Počítá se nad řádky z databáze (`raw_*` = přesné hodnoty). Výsledek se zapíše do
//! řádků stejně jako v Meduse (`Object.assign(item, totals)` + `createRawPropertiesFromBigNumber`):
//! čísla jako JSON čísla a vedle nich `raw_*` (`{ value, precision: 20 }`).

use serde_json::{Map, Value};

use super::bn::Bn;
use super::model::{CartGraph, Line};

/// Hodnota sloupce `bigNumber()` — z `raw_<k>`, jinak z `<k>`.
pub fn bn_of(row: &Map<String, Value>, k: &str) -> Bn {
    match row.get(&format!("raw_{k}")) {
        Some(v @ Value::Object(_)) => Bn::from_json(v),
        _ => row.get(k).map(Bn::from_json).unwrap_or(Bn::ZERO),
    }
}

fn set(row: &mut Map<String, Value>, k: &str, v: Bn) {
    row.insert(k.to_string(), v.json());
    row.insert(format!("raw_{k}"), v.raw());
}

/// Sazba daně řádku daně (`real` → JS číslo → BigNumber).
fn rate_of(tl: &Map<String, Value>) -> Bn {
    tl.get("rate").map(Bn::from_json).unwrap_or(Bn::ZERO)
}

/// `calculateTaxTotal` — se `set_field` zapíše částku daně do řádku daně.
fn tax_total(tax_lines: &mut [Map<String, Value>], taxable: Bn, set_field: Option<&str>, inclusive: bool) -> Bn {
    let mut total = Bn::ZERO;
    if inclusive {
        return total;
    }
    for tl in tax_lines.iter_mut() {
        let rate = rate_of(tl).div(Bn::int(100));
        let amount = taxable.mul(rate);
        if let Some(f) = set_field {
            set(tl, f, amount);
        }
        total = total.add(amount);
    }
    total
}

struct AdjTotals {
    total: Bn,
    subtotal: Bn,
    tax_total: Bn,
    subtotal_per_item: Bn,
}

/// `calculateAdjustmentTotal` — zapíše `subtotal`/`total` do každé slevy.
fn adjustment_totals(adjs: &mut [Map<String, Value>], tax_rate: Bn, quantity: Option<Bn>) -> AdjTotals {
    let (mut subtotal, mut total, mut tax) = (Bn::ZERO, Bn::ZERO, Bn::ZERO);
    for adj in adjs.iter_mut() {
        let present = adj.get("raw_amount").is_some_and(|v| !v.is_null()) || adj.get("amount").is_some_and(|v| !v.is_null());
        if !present {
            continue;
        }
        let amount = bn_of(adj, "amount");
        let inclusive = adj.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false);
        let adj_sub = if inclusive { amount.div(Bn::int(1).add(tax_rate)) } else { amount };
        let adj_tax = adj_sub.mul(tax_rate);
        let adj_total = adj_sub.add(adj_tax);
        subtotal = subtotal.add(adj_sub);
        tax = tax.add(adj_tax);
        total = total.add(adj_total);
        set(adj, "subtotal", adj_sub);
        set(adj, "total", adj_total);
    }
    let q = quantity.unwrap_or(Bn::int(1));
    let per = if q.is_zero() { Bn::ZERO } else { subtotal.div(q) };
    AdjTotals { total, subtotal, tax_total: tax, subtotal_per_item: per }
}

/// Součty jedné položky (`getLineItemTotals`).
pub struct ItemTotals {
    pub subtotal: Bn,
    pub total: Bn,
    pub original_total: Bn,
    pub tax_total: Bn,
    pub original_tax_total: Bn,
    pub discount_total: Bn,
    pub discount_subtotal: Bn,
    pub discount_tax_total: Bn,
}

fn line_item_totals(line: &mut Line, include_tax: bool) -> ItemTotals {
    let row = &line.row;
    let inclusive = row.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(include_tax);
    let unit_price = bn_of(row, "unit_price");
    let quantity = row.get("quantity").map(Bn::from_json).unwrap_or(Bn::ZERO);
    let sum_tax = line.tax_lines.iter().fold(Bn::ZERO, |a, tl| a.add(rate_of(tl)));
    let sum_rate = sum_tax.div(Bn::int(100));
    let total_price = unit_price.mul(quantity);
    let subtotal = if inclusive { total_price.div(Bn::int(1).add(sum_rate)) } else { total_price };
    let adj = adjustment_totals(&mut line.adjustments, sum_rate, Some(quantity));
    // Košík nemá vrácené kusy — „current" = celé množství.
    let current_sub = subtotal;
    let current_disc = adj.subtotal_per_item.mul(quantity);
    let tax = tax_total(&mut line.tax_lines, current_sub.sub(current_disc), Some("total"), false);
    let original_tax = tax_total(&mut line.tax_lines, current_sub, Some("subtotal"), false);
    let original_total = if inclusive { total_price } else { current_sub.add(original_tax) };
    let original_subtotal = original_total.sub(original_tax);
    let total = current_sub.sub(current_disc).add(tax);
    let disc_tax = original_tax.sub(tax);
    let t = ItemTotals {
        subtotal: current_sub,
        total,
        original_total,
        tax_total: tax,
        original_tax_total: original_tax,
        discount_total: current_disc.add(disc_tax),
        discount_subtotal: current_disc,
        discount_tax_total: disc_tax,
    };
    let row = &mut line.row;
    set(row, "unit_price", unit_price);
    set(row, "subtotal", t.subtotal);
    set(row, "total", t.total);
    set(row, "original_subtotal", original_subtotal);
    set(row, "original_total", t.original_total);
    set(row, "discount_subtotal", t.discount_subtotal);
    set(row, "discount_tax_total", t.discount_tax_total);
    set(row, "discount_total", t.discount_total);
    set(row, "tax_total", t.tax_total);
    set(row, "original_tax_total", t.original_tax_total);
    let _ = adj.total;
    t
}

struct MethodTotals {
    subtotal: Bn,
    total: Bn,
    original_total: Bn,
    tax_total: Bn,
    original_tax_total: Bn,
    discount_total: Bn,
    discount_subtotal: Bn,
    discount_tax_total: Bn,
}

fn shipping_method_totals(line: &mut Line, include_tax: bool) -> MethodTotals {
    let row = &line.row;
    let inclusive = row.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(include_tax);
    let amount = bn_of(row, "amount");
    let sum_tax = line.tax_lines.iter().fold(Bn::ZERO, |a, tl| a.add(rate_of(tl)));
    let sum_rate = sum_tax.div(Bn::int(100));
    let subtotal = if inclusive { amount.div(Bn::int(1).add(sum_rate)) } else { amount };
    let adj = adjustment_totals(&mut line.adjustments, sum_rate, None);
    let tax = tax_total(&mut line.tax_lines, subtotal.sub(adj.subtotal), Some("total"), false);
    let original_tax = tax_total(&mut line.tax_lines, subtotal, Some("subtotal"), false);
    let original_total = if inclusive { amount } else { subtotal.add(original_tax) };
    let t = MethodTotals {
        subtotal,
        total: subtotal.sub(adj.subtotal).add(tax),
        original_total,
        tax_total: tax,
        original_tax_total: original_tax,
        discount_total: adj.total,
        discount_subtotal: adj.subtotal,
        discount_tax_total: adj.tax_total,
    };
    let row = &mut line.row;
    set(row, "amount", amount);
    set(row, "subtotal", t.subtotal);
    set(row, "total", t.total);
    set(row, "original_subtotal", t.original_total.sub(t.original_tax_total));
    set(row, "original_total", t.original_total);
    set(row, "discount_total", t.discount_total);
    set(row, "discount_subtotal", t.discount_subtotal);
    set(row, "discount_tax_total", t.discount_tax_total);
    set(row, "tax_total", t.tax_total);
    set(row, "original_tax_total", t.original_tax_total);
    t
}

/// Součty celého košíku — zapíše je do `g.cart`, položek, doprav, slev a daní.
/// `include_tax` = `region.automatic_taxes` (u položek rozhoduje jejich `is_tax_inclusive`).
pub fn decorate(g: &mut CartGraph, include_tax: bool) {
    let mut subtotal = Bn::ZERO;
    let (mut disc_total, mut disc_sub, mut disc_tax) = (Bn::ZERO, Bn::ZERO, Bn::ZERO);
    let (mut items_total, mut items_orig_total, mut items_sub, mut items_tax, mut items_orig_tax, mut items_disc) =
        (Bn::ZERO, Bn::ZERO, Bn::ZERO, Bn::ZERO, Bn::ZERO, Bn::ZERO);
    for line in g.items.iter_mut() {
        let t = line_item_totals(line, include_tax);
        subtotal = subtotal.add(t.subtotal);
        disc_total = disc_total.add(t.discount_total);
        disc_sub = disc_sub.add(t.discount_subtotal);
        disc_tax = disc_tax.add(t.discount_tax_total);
        items_total = items_total.add(t.total);
        items_orig_total = items_orig_total.add(t.original_total);
        items_sub = items_sub.add(t.subtotal);
        items_tax = items_tax.add(t.tax_total);
        items_orig_tax = items_orig_tax.add(t.original_tax_total);
        items_disc = items_disc.add(t.discount_total);
    }
    let (mut ship_sub, mut ship_total, mut ship_orig_total, mut ship_tax, mut ship_orig_tax, mut ship_disc) =
        (Bn::ZERO, Bn::ZERO, Bn::ZERO, Bn::ZERO, Bn::ZERO, Bn::ZERO);
    for line in g.methods.iter_mut() {
        let t = shipping_method_totals(line, include_tax);
        subtotal = subtotal.add(t.subtotal);
        disc_total = disc_total.add(t.discount_total);
        disc_sub = disc_sub.add(t.discount_subtotal);
        disc_tax = disc_tax.add(t.discount_tax_total);
        ship_sub = ship_sub.add(t.subtotal);
        ship_total = ship_total.add(t.total);
        ship_orig_total = ship_orig_total.add(t.original_total);
        ship_tax = ship_tax.add(t.tax_total);
        ship_orig_tax = ship_orig_tax.add(t.original_tax_total);
        ship_disc = ship_disc.add(t.discount_total);
    }
    // Dobropisy: sazba daně 0 (TODO v Meduse), `includesTax: false`.
    let (mut cl_total, mut cl_sub) = (Bn::ZERO, Bn::ZERO);
    for cl in g.credit_lines.iter_mut() {
        if !cl.get("raw_amount").is_some_and(|v| !v.is_null()) && !cl.get("amount").is_some_and(|v| !v.is_null()) {
            continue;
        }
        let amount = bn_of(cl, "amount");
        cl_sub = cl_sub.add(amount);
        set(cl, "subtotal", amount);
        set(cl, "total", amount);
        cl_total = cl_total.add(amount);
    }
    // Epsilon měny (`getEpsilonFromDecimalPrecision`): koruna i euro mají 2 desetiny.
    let eps = Bn::parse("0.01").unwrap_or(Bn::ZERO);
    let (cl_total, cl_sub) = if cl_total.lte(&eps) { (Bn::ZERO, Bn::ZERO) } else { (cl_total, cl_sub) };

    let tax_total = items_tax.add(ship_tax);
    let orig_tax = items_orig_tax.add(ship_orig_tax);
    let orig_total = items_orig_total.add(ship_orig_total);
    let orig_subtotal = items_sub.add(ship_sub);
    let total = subtotal.add(tax_total).sub(disc_sub).sub(cl_total);
    let c = &mut g.cart;
    set(c, "total", total);
    set(c, "subtotal", subtotal);
    set(c, "tax_total", tax_total);
    set(c, "discount_total", disc_total);
    set(c, "discount_subtotal", disc_sub);
    set(c, "discount_tax_total", disc_tax);
    set(c, "credit_line_total", cl_total);
    set(c, "credit_line_subtotal", cl_sub);
    set(c, "credit_line_tax_total", Bn::ZERO);
    set(c, "original_total", orig_total);
    set(c, "original_subtotal", orig_subtotal);
    set(c, "original_tax_total", orig_tax);
    set(c, "item_total", items_total);
    set(c, "item_subtotal", items_sub);
    set(c, "item_tax_total", items_tax);
    set(c, "item_discount_total", items_disc);
    set(c, "original_item_total", items_orig_total);
    set(c, "original_item_subtotal", items_sub);
    set(c, "original_item_tax_total", items_orig_tax);
    set(c, "shipping_total", ship_total);
    set(c, "shipping_subtotal", ship_sub);
    set(c, "shipping_tax_total", ship_tax);
    set(c, "shipping_discount_total", ship_disc);
    set(c, "original_shipping_tax_total", ship_orig_tax);
    set(c, "original_shipping_subtotal", ship_sub);
    set(c, "original_shipping_total", ship_orig_total);
}

/// Pole součtů košíku (`shouldIncludeTotals` v modulu košíku).
pub const CART_TOTAL_FIELDS: &[&str] = &[
    "total",
    "subtotal",
    "tax_total",
    "discount_total",
    "discount_tax_total",
    "original_total",
    "original_tax_total",
    "item_total",
    "item_subtotal",
    "item_tax_total",
    "original_item_total",
    "original_item_subtotal",
    "original_item_tax_total",
    "shipping_total",
    "shipping_subtotal",
    "shipping_tax_total",
    "original_shipping_tax_total",
    "original_shipping_subtotal",
    "original_shipping_total",
];

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(row: serde_json::Value, adj: Vec<serde_json::Value>, tax: Vec<serde_json::Value>) -> Line {
        Line {
            row: row.as_object().cloned().unwrap(),
            adjustments: adj.into_iter().map(|a| a.as_object().cloned().unwrap()).collect(),
            tax_lines: tax.into_iter().map(|a| a.as_object().cloned().unwrap()).collect(),
        }
    }

    #[test]
    fn item_with_tax_and_discount_like_medusa() {
        // 2 × 100 Kč, daň 21 %, sleva 30 Kč bez daně.
        let mut g = CartGraph::default();
        g.items.push(line(
            json!({ "id": "i1", "quantity": 2, "unit_price": 100, "raw_unit_price": { "value": "100", "precision": 20 }, "is_tax_inclusive": false }),
            vec![json!({ "id": "a1", "amount": 30, "raw_amount": { "value": "30", "precision": 20 }, "is_tax_inclusive": false })],
            vec![json!({ "id": "t1", "rate": 21 })],
        ));
        decorate(&mut g, false);
        let i = &g.items[0].row;
        assert_eq!(i["subtotal"], json!(200));
        assert_eq!(i["tax_total"], json!(35.7));
        assert_eq!(i["total"], json!(205.7));
        assert_eq!(i["discount_total"], json!(36.3));
        assert_eq!(g.cart["total"], json!(205.7));
        assert_eq!(g.cart["raw_discount_tax_total"], json!({ "value": "6.3", "precision": 20 }));
        assert_eq!(g.items[0].tax_lines[0]["total"], json!(35.7));
        assert_eq!(g.items[0].adjustments[0]["total"], json!(36.3));
    }

    #[test]
    fn tax_inclusive_item_splits_price() {
        let mut g = CartGraph::default();
        g.items.push(line(
            json!({ "id": "i1", "quantity": 1, "unit_price": 121, "raw_unit_price": { "value": "121", "precision": 20 }, "is_tax_inclusive": true }),
            vec![],
            vec![json!({ "id": "t1", "rate": 21 })],
        ));
        decorate(&mut g, false);
        assert_eq!(g.items[0].row["subtotal"], json!(100));
        assert_eq!(g.items[0].row["original_total"], json!(121));
        assert_eq!(g.cart["total"], json!(121));
    }
}
