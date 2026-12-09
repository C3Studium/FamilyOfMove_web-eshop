//! `check-restock` (0 0 * * *) — „Je zase skladem“ pro hlídače varianty.
//! Přepis `backend/src/jobs/check-restock.ts` a workflow
//! `send-restock-notifications` (kroky get-distinct-subscriptions, get-restocked,
//! send-restock-notification, delete-restock-subscriptions).
//!
//! - Dvojice (varianta, prodejní kanál) z odběrů — jako `getUniqueSubscriptions`
//!   (dotaz bez filtru smazaných, tak to dělá query builder modulu).
//! - Naskladněno = dostupnost v kanálu > 0 (`getVariantAvailability`, `store::inventory`).
//! - Odběry se pak vyberou podle seznamů variant a kanálů zvlášť (jako `useQueryGraphStep`
//!   s filtry `variant_id: [...]`, `sales_channel_id: [...]`), všem jeden
//!   `createNotifications` a pak se odběry smažou. Selže-li odeslání, workflow
//!   spadne před smazáním — odběry zůstanou na zítřek (odeslané přeskočí klíč).

use anyhow::Result;
use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    email::customer_locale_of,
    provoz::{
        notify::{self, NewNotification},
        Ctx,
    },
    store::inventory,
};

pub async fn run(ctx: &Ctx) -> Result<()> {
    let pairs: Vec<(String, String)> = sqlx::query_as("select distinct variant_id, sales_channel_id from restock_subscription")
        .fetch_all(&ctx.db)
        .await?;
    let mut variant_ids = vec![];
    let mut channel_ids = vec![];
    for (variant, channel) in &pairs {
        let a = inventory::for_channel(&ctx.db, std::slice::from_ref(variant), channel).await?;
        if a.get(variant).copied().flatten().unwrap_or(0) > 0 {
            variant_ids.push(variant.clone());
            channel_ids.push(channel.clone());
        }
    }
    let subs = sqlx::query(
        r#"select rs.id, rs.email, rs.customer_id, pv.title as variant_title, p.title as product_title, p.handle,
                  p.thumbnail, p.description
             from restock_subscription rs
             left join product_variant pv on pv.id = rs.variant_id and pv.deleted_at is null
             left join product p on p.id = pv.product_id and p.deleted_at is null
            where rs.variant_id = any($1) and rs.sales_channel_id = any($2) and rs.deleted_at is null
            order by rs.created_at, rs.id"#,
    )
    .bind(&variant_ids)
    .bind(&channel_ids)
    .fetch_all(&ctx.db)
    .await?;

    let base = crate::provoz::customer_email::storefront_base(ctx);
    let default_re = regex::Regex::new(r"(?i)^(standardní|výchozí|default(\s+variant)?)$").expect("regex");
    let mut list = vec![];
    let mut ids = vec![];
    for s in &subs {
        let id: String = s.get("id");
        let email: String = s.get("email");
        let customer_id: Option<String> = s.get("customer_id");
        // Jazyk zákazníka: podle id, jinak podle e-mailu (účet má přednost).
        let meta: Option<Value> = match &customer_id {
            Some(cid) => sqlx::query_scalar("select metadata from customer where id = $1 and deleted_at is null")
                .bind(cid)
                .fetch_optional(&ctx.db)
                .await?
                .flatten(),
            None => sqlx::query_scalar(
                "select metadata from customer where email = $1 and deleted_at is null order by has_account desc, created_at asc limit 1",
            )
            .bind(email.trim())
            .fetch_optional(&ctx.db)
            .await?
            .flatten(),
        };
        let locale = customer_locale_of(meta.as_ref());
        let foreign = locale.is_some_and(|l| l != "cs");
        let product_title: Option<String> = s.get("product_title");
        let v_title: Option<String> = s.get("variant_title");
        let variant_title = match (&v_title, &product_title) {
            (Some(v), p) if !v.is_empty() && Some(v) != p.as_ref() => v.clone(),
            _ => String::new(),
        };
        let handle: Option<String> = s.get("handle");
        let mut data = Map::new();
        data.insert(
            "product_title".into(),
            json!(product_title.clone().filter(|t| !t.is_empty()).or(v_title.clone().filter(|t| !t.is_empty())).unwrap_or_default()),
        );
        data.insert("variant_title".into(), json!(if foreign && default_re.is_match(&variant_title) { String::new() } else { variant_title }));
        data.insert("description".into(), json!(s.get::<Option<String>, _>("description").unwrap_or_default()));
        data.insert("thumbnail".into(), json!(s.get::<Option<String>, _>("thumbnail").unwrap_or_default()));
        data.insert(
            "product_url".into(),
            json!(match handle.filter(|h| !h.is_empty()) {
                Some(h) if !base.is_empty() => format!("{base}/products/{h}"),
                _ => String::new(),
            }),
        );
        if foreign {
            data.insert("locale".into(), json!(locale));
        }
        list.push(NewNotification {
            to: email,
            channel: "email".into(),
            template: "variant-restock".into(),
            idempotency_key: Some(format!("restock:{id}")),
            data: Value::Object(data),
            ..Default::default()
        });
        ids.push(id);
    }
    notify::create_notifications(ctx, list).await?;
    if !ids.is_empty() {
        sqlx::query("delete from restock_subscription where id = any($1)").bind(&ids).execute(&ctx.db).await?;
    }
    Ok(())
}
