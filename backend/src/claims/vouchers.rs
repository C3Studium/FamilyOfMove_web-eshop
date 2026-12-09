//! Dárkové poukazy při zrušení objednávky a při vrácení peněz
//! (`lib/gift-voucher-orders.ts`: `reverseVouchersForCanceledOrder`, `markVoucherRefunded`,
//! `voidVouchersForOrderRefund`).

use serde_json::{Map, Value};

use crate::{
    checkout::vouchers::{czk, sync_voucher_promotion_safe},
    db::row_json,
    provoz::{
        customer_email::to_number,
        notify::{notify_merchant, Audience, MerchantNotification},
        Ctx,
    },
};

type Obj = Map<String, Value>;

fn s<'a>(m: &'a Obj, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

fn set(m: &Obj, k: &str) -> bool {
    m.get(k).is_some_and(|v| !v.is_null())
}

async fn owner_alert(ctx: &Ctx, key: String, title: String, description: &str) {
    let _ = notify_merchant(
        ctx,
        &MerchantNotification { key, title, description: Some(description.into()), audience: Some(Audience::Owner), urgent: true, ..Default::default() },
    )
    .await;
}

/// Poukazy koupené v objednávce (s položkou) a jejich uplatnění.
async fn bought(ctx: &Ctx, order_id: &str) -> anyhow::Result<Vec<(Obj, Vec<Obj>)>> {
    let rows: Vec<Obj> = sqlx::query("select * from gift_voucher where order_id = $1 and deleted_at is null order by created_at, id")
        .bind(order_id)
        .fetch_all(&ctx.db)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let mut out = Vec::new();
    for v in rows {
        let red: Vec<Obj> = sqlx::query("select * from gift_voucher_redemption where voucher_id = $1 and deleted_at is null order by created_at, id")
            .bind(s(&v, "id"))
            .fetch_all(&ctx.db)
            .await?
            .iter()
            .map(row_json)
            .collect();
        out.push((v, red));
    }
    Ok(out)
}

/// `reverseVouchersForCanceledOrder` (odběratel `order.canceled`): vrátit uplatněné částky,
/// koupené poukazy zrušit (zaplacené = vrácené peníze → spotřebované natrvalo).
pub async fn reverse_for_canceled_order(ctx: &Ctx, order_id: &str) -> anyhow::Result<()> {
    let db = &ctx.db;
    let mut touched: Vec<String> = Vec::new();
    let redemptions: Vec<Obj> = sqlx::query("select * from gift_voucher_redemption where order_id = $1 and deleted_at is null order by created_at, id")
        .bind(order_id)
        .fetch_all(db)
        .await?
        .iter()
        .map(row_json)
        .collect();
    for r in redemptions.iter().filter(|r| !set(r, "reversed_at")) {
        // `reverseRedemption`: zůstatek poukazu + částka, uplatnění vrácené.
        let mut tx = db.begin().await?;
        let vid = s(r, "voucher_id").unwrap_or_default().to_string();
        let balance: Option<i32> = sqlx::query_scalar("select balance from gift_voucher where id = $1 and deleted_at is null for update").bind(&vid).fetch_optional(&mut *tx).await?;
        let Some(balance) = balance else { anyhow::bail!("Poukaz nebyl nalezen.") };
        let amount = r.get("amount").and_then(Value::as_i64).unwrap_or(0) as i32;
        sqlx::query("update gift_voucher set balance = $2, updated_at = now() where id = $1").bind(&vid).bind(balance + amount).execute(&mut *tx).await?;
        sqlx::query("update gift_voucher_redemption set reversed_at = now(), reverse_note = $2, updated_at = now() where id = $1")
            .bind(s(r, "id"))
            .bind("Objednávka zrušena — částka vrácena na poukaz")
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        if !touched.contains(&vid) {
            touched.push(vid);
        }
    }
    for (v, red) in bought(ctx, order_id).await? {
        if !set(&v, "order_line_item_id") || s(&v, "status") == Some("cancelled") {
            continue;
        }
        let vid = s(&v, "id").unwrap_or_default().to_string();
        if red.iter().any(|r| !set(r, "reversed_at")) {
            owner_alert(
                ctx,
                format!("mn:gift-voucher-cancel-spent:{vid}"),
                format!("Zrušená objednávka: poukaz {} už byl uplatněný", s(&v, "code").unwrap_or("")),
                "Poukaz z té objednávky se mezitím použil, proto zůstal platný. Rozhodněte prosím ručně.",
            )
            .await;
            continue;
        }
        if s(&v, "payment_status") == Some("paid") {
            mark_refunded(ctx, &vid, "Objednávka zrušena — peníze se vracejí").await?;
        } else {
            sqlx::query("update gift_voucher set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = $1").bind(&vid).execute(db).await?;
        }
        if !touched.contains(&vid) {
            touched.push(vid);
        }
    }
    for id in touched {
        sync_voucher_promotion_safe(ctx, &id).await;
    }
    Ok(())
}

/// `markVoucherRefunded` — poukaz spotřebovaný natrvalo (OP čl. XI).
pub async fn mark_refunded(ctx: &Ctx, voucher_id: &str, note: &str) -> anyhow::Result<()> {
    let db = &ctx.db;
    let Some(v) = sqlx::query("select * from gift_voucher where id = $1 and deleted_at is null").bind(voucher_id).fetch_optional(db).await?.as_ref().map(row_json) else {
        return Ok(());
    };
    if set(&v, "refunded_at") {
        return Ok(());
    }
    sqlx::query("update gift_voucher set status = 'cancelled', cancelled_at = coalesce(cancelled_at, now()), refunded_at = now(), refund_note = $2, updated_at = now() where id = $1")
        .bind(voucher_id)
        .bind(note)
        .execute(db)
        .await?;
    sync_voucher_promotion_safe(ctx, voucher_id).await;
    let spent: Vec<f64> = sqlx::query_scalar("select amount::float8 from gift_voucher_redemption where voucher_id = $1 and deleted_at is null and reversed_at is null")
        .bind(voucher_id)
        .fetch_all(db)
        .await?;
    if !spent.is_empty() {
        owner_alert(
            ctx,
            format!("mn:gift-voucher-refund-spent:{voucher_id}"),
            format!("Vrácené peníze za poukaz {}, který už byl zčásti uplatněný", s(&v, "code").unwrap_or("")),
            &format!(
                "Z poukazu se už odečetlo {}. Poukaz je teď zneplatněný; zkontrolujte prosím, jestli vrácená částka odpovídá.",
                czk(spent.iter().sum(), "cs")
            ),
        )
        .await;
    }
    Ok(())
}

/// `voidVouchersForOrderRefund` — poukazy koupené v objednávce, za které odcházejí peníze.
pub async fn void_for_order_refund(ctx: &Ctx, order_id: &str, lines: &[Value], note: &str) -> anyhow::Result<()> {
    let mut list: Vec<(Obj, usize, bool)> = bought(ctx, order_id)
        .await?
        .into_iter()
        .filter(|(v, _)| set(v, "order_line_item_id") && !set(v, "refunded_at"))
        .map(|(v, r)| (v, r.len(), false))
        .collect();
    if list.is_empty() {
        return Ok(());
    }
    let mut unmatched = false;
    for line in lines {
        let ty = line.get("type").and_then(Value::as_str);
        let li = line.get("line_item_id").and_then(Value::as_str).filter(|x| !x.is_empty());
        if ty == Some("item") && li.is_some() {
            let prefix = format!("{}#", li.unwrap_or_default());
            let mut idx: Vec<usize> = (0..list.len()).filter(|&i| s(&list[i].0, "order_line_item_id").is_some_and(|x| x.starts_with(&prefix)) && !list[i].2).collect();
            // Stabilní řazení podle počtu uplatnění (nejdřív nepoužité), jako `sort` v JS.
            idx.sort_by_key(|&i| list[i].1);
            // `Math.max(1, Math.round(Number(quantity ?? 1)))`.
            let q = match line.get("quantity") {
                None | Some(Value::Null) => 1.0,
                v => to_number(v),
            };
            let take = (q.round() as i64).max(1) as usize;
            for i in idx.into_iter().take(take) {
                let id = s(&list[i].0, "id").unwrap_or_default().to_string();
                mark_refunded(ctx, &id, note).await?;
                list[i].2 = true;
            }
        } else if ty == Some("custom") {
            unmatched = true;
        }
    }
    if unmatched && list.iter().any(|(_, _, done)| !done) {
        owner_alert(
            ctx,
            format!("mn:gift-voucher-refund-custom:{order_id}:{}", chrono::Utc::now().timestamp_millis()),
            "Vrácení peněz u objednávky s dárkovým poukazem".into(),
            "Vracela se ruční částka bez výběru položek a objednávka obsahuje dárkový poukaz. Jestli se vracely peníze i za poukaz, zneplatněte ho na stránce Poukazy (Vrátit peníze), ať ho nejde použít znovu.",
        )
        .await;
    }
    Ok(())
}
