//! Zákazník v databázi Medusy — načtení ve tvaru Store API a zápisy, které dnes dělá
//! Medusa i vlastní kód projektu (`backend/src/lib/*`): ověření e-mailu, připojení
//! objednávek hosta, poslední návštěva účtu.

use chrono::Utc;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use crate::{
    db::{iso, row_json},
    error::ApiResult,
    fields::{self, Sel},
    ids,
};

/// Výchozí pole `/store/customers*` (`defaultStoreCustomersFields`).
pub const DEFAULTS: &[&str] = &[
    "id",
    "email",
    "company_name",
    "first_name",
    "last_name",
    "phone",
    "metadata",
    "has_account",
    "deleted_at",
    "created_at",
    "updated_at",
    "*addresses",
];

/// Výchozí pole adresy (`defaultStoreCustomerAddressFields`).
pub const ADDRESS_DEFAULTS: &[&str] = &[
    "id",
    "address_name",
    "company",
    "customer_id",
    "first_name",
    "last_name",
    "address_1",
    "address_2",
    "city",
    "province",
    "postal_code",
    "country_code",
    "phone",
    "metadata",
    "is_default_shipping",
    "is_default_billing",
    "created_at",
    "updated_at",
];

/// `refetchCustomer(id, fields)` — zákazník (nesmazaný) s vybranými vztahy.
/// Adresy i objednávky bez řazení, stejně jako vztahy v Meduse (pořadí řádků v tabulce).
pub async fn load(pool: &PgPool, id: &str, sel: &Sel) -> ApiResult<Option<Value>> {
    let Some(row) = sqlx::query("select * from customer where id = $1 and deleted_at is null")
        .bind(id)
        .fetch_optional(pool)
        .await?
    else {
        return Ok(None);
    };
    let mut c = row_json(&row);
    if sel.wants_relation("addresses") {
        let rows = sqlx::query("select * from customer_address where customer_id = $1 and deleted_at is null")
            .bind(id)
            .fetch_all(pool)
            .await?;
        c.insert("addresses".into(), Value::Array(rows.iter().map(|r| Value::Object(row_json(r))).collect()));
    }
    if sel.wants_relation("orders") {
        // Odkaz jen pro čtení order.customer_id → customer (link-modules `order-customer`).
        let rows = sqlx::query(r#"select * from "order" where customer_id = $1 and deleted_at is null"#)
            .bind(id)
            .fetch_all(pool)
            .await?;
        c.insert("orders".into(), Value::Array(rows.iter().map(|r| Value::Object(row_json(r))).collect()));
    }
    Ok(Some(fields::project(&Value::Object(c), sel)))
}

/// `mergeMetadata` z Medusy: klíče se přepíší, `""` klíč smaže. Neprázdný objekt se
/// slučuje se starými metadaty, cokoli jiného (null, `{}`) je přímo nová hodnota.
pub fn merge_metadata(old: Option<&Value>, update: &Value) -> Value {
    match update {
        Value::Object(upd) if !upd.is_empty() => {
            let mut merged = match old {
                Some(Value::Object(m)) => m.clone(),
                _ => Map::new(),
            };
            for (k, v) in upd {
                if v.as_str() == Some("") {
                    merged.remove(k);
                } else {
                    merged.insert(k.clone(), v.clone());
                }
            }
            Value::Object(merged)
        }
        other => other.clone(),
    }
}

async fn update_metadata(pool: &PgPool, id: &str, old: Option<&Value>, update: Value) -> ApiResult<()> {
    sqlx::query("update customer set metadata = $2, updated_at = now() where id = $1")
        .bind(id)
        .bind(merge_metadata(old, &update))
        .execute(pool)
        .await?;
    Ok(())
}

/// Ověřený e-mail (`overitEmailPoObnove`, `verify-email`): metadata všech záznamů s adresou.
pub async fn mark_email_verified(pool: &PgPool, email: &str, only_accounts: bool) -> ApiResult<()> {
    let rows = sqlx::query(
        "select id, metadata from customer where email = $1 and deleted_at is null and ($2 = false or has_account = true)",
    )
    .bind(email)
    .bind(only_accounts)
    .fetch_all(pool)
    .await?;
    for r in rows {
        let meta: Option<Value> = r.get("metadata");
        if meta.as_ref().and_then(|m| m.get("email_verified")) == Some(&Value::Bool(true)) {
            continue;
        }
        let id: String = r.get("id");
        let update = json!({ "email_verified": true, "email_verification_token": null, "email_verification_expires_at": null });
        update_metadata(pool, &id, meta.as_ref(), update).await?;
    }
    Ok(())
}

/// Poslední návštěva účtu (`stampCustomerLastSeen`): `metadata.last_seen_at`, nejvýš jednou denně.
/// Vrací `true`, když se zapisovalo.
pub async fn stamp_last_seen(pool: &PgPool, id: &str) -> ApiResult<bool> {
    let Some(row) = sqlx::query("select metadata from customer where id = $1 and deleted_at is null")
        .bind(id)
        .fetch_optional(pool)
        .await?
    else {
        return Ok(false);
    };
    let meta: Option<Value> = row.get("metadata");
    if !last_seen_due(meta.as_ref()) {
        return Ok(false);
    }
    update_metadata(pool, id, meta.as_ref(), json!({ "last_seen_at": iso(Utc::now()) })).await?;
    Ok(true)
}

/// Je čas zapsat poslední návštěvu? (Poslední zápis starší než den nebo žádný.)
pub fn last_seen_due(meta: Option<&Value>) -> bool {
    let last = meta
        .and_then(|m| m.get("last_seen_at"))
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());
    match last {
        Some(t) => Utc::now().signed_duration_since(t) >= chrono::Duration::days(1),
        None => true,
    }
}

fn s(v: &Map<String, Value>, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string)
}

fn complete(a: Option<&Map<String, Value>>) -> bool {
    a.is_some_and(|a| ["address_1", "city", "postal_code", "country_code"].iter().all(|k| s(a, k).is_some()))
}

/// `pripojitObjednavkyHosta`: objednávky z nákupů bez účtu se stejnou adresou se převedou
/// na účet a prázdný profil se doplní z nejnovější objednávky (jméno, telefon, adresa).
pub async fn attach_guest_orders(pool: &PgPool, account_id: &str, email: &str) -> ApiResult<usize> {
    let email = email.trim().to_lowercase();
    let guests: Vec<String> = sqlx::query_scalar(
        "select id from customer where email = $1 and has_account = false and deleted_at is null and id <> $2",
    )
    .bind(&email)
    .bind(account_id)
    .fetch_all(pool)
    .await?;
    if guests.is_empty() {
        return Ok(0);
    }
    let orders = sqlx::query(
        r#"select o.id, o.created_at, to_jsonb(b) as billing, to_jsonb(s) as shipping from "order" o
           left join order_address b on b.id = o.billing_address_id
           left join order_address s on s.id = o.shipping_address_id
           where o.customer_id = any($1) and o.deleted_at is null
           order by o.created_at desc limit 500"#,
    )
    .bind(&guests)
    .fetch_all(pool)
    .await?;
    for o in &orders {
        sqlx::query(r#"update "order" set customer_id = $2, updated_at = now() where id = $1"#)
            .bind(o.get::<String, _>("id"))
            .bind(account_id)
            .execute(pool)
            .await?;
    }
    let Some(newest) = orders.first() else { return Ok(0) };
    let billing: Option<Value> = newest.get("billing");
    let shipping: Option<Value> = newest.get("shipping");
    let (b, sh) = (billing.as_ref().and_then(Value::as_object), shipping.as_ref().and_then(Value::as_object));
    let source = if complete(b) { b } else if complete(sh) { sh } else { b.or(sh) };

    let account = sqlx::query("select first_name, last_name, phone from customer where id = $1")
        .bind(account_id)
        .fetch_one(pool)
        .await?;
    let has = |k: &str| account.get::<Option<String>, _>(k).is_some_and(|v| !v.is_empty());
    let phone = b.and_then(|a| s(a, "phone")).or_else(|| sh.and_then(|a| s(a, "phone")));
    let mut profile = Map::new();
    if let Some(src) = source {
        for k in ["first_name", "last_name"] {
            if let (false, Some(v)) = (has(k), s(src, k)) {
                profile.insert(k.into(), Value::from(v));
            }
        }
    }
    if let (false, Some(p)) = (has("phone"), phone.clone()) {
        profile.insert("phone".into(), Value::from(p));
    }
    for (k, v) in &profile {
        sqlx::query(&format!("update customer set {k} = $2, updated_at = now() where id = $1"))
            .bind(account_id)
            .bind(v.as_str())
            .execute(pool)
            .await?;
    }
    let has_addresses: bool =
        sqlx::query_scalar("select exists(select 1 from customer_address where customer_id = $1 and deleted_at is null)")
            .bind(account_id)
            .fetch_one(pool)
            .await?;
    if let (false, Some(src)) = (has_addresses, source.filter(|a| complete(Some(a)))) {
        // Účet zatím žádnou adresu nemá, takže výchozí není co rušit.
        let g = |k: &str| src.get(k).and_then(Value::as_str).map(str::to_string);
        sqlx::query(
            "insert into customer_address (id, customer_id, address_name, is_default_shipping, is_default_billing, company, \
             first_name, last_name, address_1, address_2, city, country_code, postal_code, phone, created_at, updated_at) \
             values ($1, $2, 'Z objednávky', true, true, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), now())",
        )
        .bind(ids::entity_id("cuaddr"))
        .bind(account_id)
        .bind(g("company"))
        .bind(g("first_name"))
        .bind(g("last_name"))
        .bind(g("address_1"))
        .bind(g("address_2"))
        .bind(g("city"))
        .bind(g("country_code"))
        .bind(g("postal_code"))
        .bind(phone)
        .execute(pool)
        .await?;
    }
    Ok(orders.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_merge_like_medusa() {
        let old = json!({"a": 1, "b": 2});
        assert_eq!(merge_metadata(Some(&old), &json!({"b": 3, "c": 4})), json!({"a": 1, "b": 3, "c": 4}));
        assert_eq!(merge_metadata(Some(&old), &json!({"a": ""})), json!({"b": 2}));
        assert_eq!(merge_metadata(Some(&old), &json!({})), json!({}));
        assert_eq!(merge_metadata(Some(&old), &Value::Null), Value::Null);
        assert_eq!(merge_metadata(None, &json!({"x": null})), json!({"x": null}));
    }

    #[test]
    fn last_seen_once_a_day() {
        assert!(last_seen_due(None));
        assert!(!last_seen_due(Some(&json!({"last_seen_at": iso(Utc::now())}))));
        assert!(last_seen_due(Some(&json!({"last_seen_at": "2020-01-01T00:00:00.000Z"}))));
    }
}
