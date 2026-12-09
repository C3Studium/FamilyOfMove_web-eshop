//! Notifikace jako notifikační modul Medusy (`createNotifications`) a oznámení
//! majitelce (`backend/src/lib/notify.ts`, `notifyMerchant`).
//!
//! `create_notifications` dělá totéž co Medusa 2.18
//! (`@medusajs/notification/dist/services/notification-module-service.js`):
//!
//! 1. klíč idempotence, který už má řádek a ten NENÍ `failure` → přeskočit,
//! 2. nové řádky založit se stavem `pending` a `provider_id` podle kanálu
//!    (`notification_provider.channels`), pak poslat a přepsat na
//!    `success`/`failure` (+ `external_id` z odpovědi),
//! 3. chyba kteréhokoli odeslání = chyba celého volání (po zápisu stavů).
//!
//! Rozdíl proti Meduse (její chyba, neopakuje se): u klíče, jehož řádek je
//! `failure`, Medusa pošle znovu pod NOVÝM id, které nikdy nezaloží, a pak
//! padne na `update` neexistujícího řádku — e-mail odejde, řádek zůstane
//! `failure` a volání vyhodí. Rust pošle znovu a přepíše ten původní řádek.
//!
//! Kanál `feed` (zvonek) = poskytovatel `local`: nic neposílá, jen `success`.
//! Kanál `email` = poskytovatel `resend` (`backend/src/modules/resend/service.ts`):
//! předá e-mail službě obchodu (`/api/internal/email/send`) s id řádku jako
//! klíčem idempotence, vlastním zněním z nastavení (`texts`), právními údaji
//! do patičky (`legal_facts`) a denním stropem.

use std::{sync::Mutex, time::Duration};

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{settings, Ctx};
use crate::ids;

/// Jedna notifikace (`CreateNotificationDTO`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NewNotification {
    pub to: String,
    pub channel: String,
    pub template: String,
    pub data: Value,
    pub trigger_type: Option<String>,
    pub resource_id: Option<String>,
    pub resource_type: Option<String>,
    pub receiver_id: Option<String>,
    /// Opakované odeslání: první řádek řetězu (`watch-failed-emails`).
    pub original_notification_id: Option<String>,
    pub idempotency_key: Option<String>,
}

/// Výsledek: id řádků, které se zakládaly nebo posílaly znovu.
#[derive(Debug, Default)]
pub struct Created {
    pub ids: Vec<String>,
}

struct Provider {
    id: String,
    enabled: bool,
    channels: Vec<String>,
}

async fn providers(ctx: &Ctx) -> Result<Vec<Provider>> {
    let rows = sqlx::query("select id, is_enabled, channels from notification_provider where deleted_at is null")
        .fetch_all(&ctx.db)
        .await?;
    Ok(rows
        .iter()
        .map(|r| Provider { id: r.get("id"), enabled: r.get("is_enabled"), channels: r.get("channels") })
        .collect())
}

/// `createNotifications(data)`.
pub async fn create_notifications(ctx: &Ctx, list: Vec<NewNotification>) -> Result<Created> {
    if list.is_empty() {
        return Ok(Created::default());
    }
    let keys: Vec<String> = list.iter().filter_map(|n| n.idempotency_key.clone()).collect();
    let existing: Vec<(String, String, String)> = if keys.is_empty() {
        vec![]
    } else {
        sqlx::query_as(
            "select id, idempotency_key, status from notification where idempotency_key = any($1) and deleted_at is null",
        )
        .bind(&keys)
        .fetch_all(&ctx.db)
        .await?
    };
    let providers = providers(ctx).await?;

    // Co poslat: bez klíče, nový klíč, nebo klíč s nezdařeným řádkem.
    let mut work: Vec<(String, NewNotification, Option<&Provider>)> = Vec::new();
    let mut seen_new_keys: Vec<String> = Vec::new();
    for n in list {
        let prior = n.idempotency_key.as_ref().and_then(|k| existing.iter().find(|(_, ek, _)| ek == k));
        let id = match prior {
            Some((_, _, status)) if status != "failure" => continue,
            Some((id, _, _)) => id.clone(),
            None => {
                // Dva stejné nové klíče v jednom volání: Medusa je založí oba.
                if let Some(k) = &n.idempotency_key {
                    seen_new_keys.push(k.clone());
                }
                let id = ids::entity_id("noti");
                let provider = providers.iter().find(|p| p.channels.contains(&n.channel));
                sqlx::query(
                    r#"insert into notification ("id", "to", "channel", "template", "data", "trigger_type", "resource_id",
                         "resource_type", "idempotency_key", "provider_id", "receiver_id", "original_notification_id", "status")
                       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending')"#,
                )
                .bind(&id)
                .bind(&n.to)
                .bind(&n.channel)
                .bind(&n.template)
                .bind(&n.data)
                .bind(&n.trigger_type)
                .bind(&n.resource_id)
                .bind(&n.resource_type)
                .bind(&n.idempotency_key)
                .bind(provider.map(|p| p.id.clone()))
                .bind(&n.receiver_id)
                .bind(&n.original_notification_id)
                .execute(&ctx.db)
                .await?;
                id
            }
        };
        let provider = providers.iter().find(|p| p.channels.contains(&n.channel));
        work.push((id, n, provider));
    }

    let mut errors = Vec::new();
    let mut out = Created::default();
    for (id, n, provider) in work {
        let result = match provider {
            None => Err(anyhow!(
                "Could not find a notification provider for channel: {} for notification id {id}",
                n.channel
            )),
            Some(p) if !p.enabled => Err(anyhow!(
                "Notification provider {} is not enabled. To enable it, configure it as a provider in the notification module options.",
                p.id
            )),
            Some(p) => send(ctx, &p.id, &id, &n).await.map_err(|e| anyhow!("Failed to send notification with id {id}:\n{e}")),
        };
        let (status, external) = match &result {
            Ok(ext) => ("success", ext.clone()),
            Err(_) => ("failure", None),
        };
        sqlx::query("update notification set status = $2, external_id = coalesce($3, external_id), updated_at = now() where id = $1")
            .bind(&id)
            .bind(status)
            .bind(external)
            .execute(&ctx.db)
            .await?;
        if let Err(e) = result {
            errors.push(e.to_string());
        }
        out.ids.push(id);
    }
    if !errors.is_empty() {
        bail!(errors.join("\n"));
    }
    Ok(out)
}

/// Denní strop e-mailů (`lib/email-quota.ts`) — v paměti procesu, jako v Meduse.
struct Quota {
    day: String,
    sent: f64,
    warned: bool,
}

static QUOTA: Mutex<Option<Quota>> = Mutex::new(None);

enum QuotaDecision {
    Send,
    SendWarning,
    Stop,
}

fn quota_decide(ctx: &Ctx, is_warning: bool) -> (QuotaDecision, String) {
    let day = ctx.now().format("%Y-%m-%d").to_string();
    let limit = ctx.env.email_daily_quota;
    let mut q = QUOTA.lock().unwrap_or_else(|p| p.into_inner());
    if q.as_ref().map(|q| q.day != day).unwrap_or(true) {
        *q = Some(Quota { day: day.clone(), sent: 0.0, warned: false });
    }
    let q = q.as_mut().expect("nastaveno výš");
    let d = if is_warning || !limit.is_finite() || limit <= 0.0 || q.sent < limit - 1.0 {
        QuotaDecision::Send
    } else if !q.warned {
        q.warned = true;
        q.sent += 1.0;
        QuotaDecision::SendWarning
    } else {
        QuotaDecision::Stop
    };
    (d, day)
}

fn quota_count_sent() {
    if let Some(q) = QUOTA.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
        q.sent += 1.0;
    }
}

/// Odpověď služby obchodu.
#[derive(Debug, Clone, PartialEq)]
pub struct EmailSent {
    pub id: Option<String>,
    pub status: String,
}

/// `callEmailService("send", body)`: chyba sítě, HTTP ≠ 2xx i nečitelná odpověď = chyba.
pub async fn post_email(ctx: &Ctx, body: &Value) -> Result<EmailSent> {
    let base = ctx
        .cfg
        .storefront_internal_url
        .as_deref()
        .or(ctx.cfg.storefront_public_url.as_deref())
        .map(|u| u.trim_end_matches('/').to_string());
    let (Some(base), Some(secret)) = (base, ctx.cfg.service_pair_secret.clone()) else {
        bail!(
            "E-mailová služba storefrontu není nastavená — chybí STOREFRONT_INTERNAL_URL/STOREFRONT_PUBLIC_URL nebo SERVICE_PAIR_SECRET/REVALIDATE_SECRET."
        );
    };
    let url = format!("{base}/api/internal/email/send");
    let res = ctx
        .http
        .post(&url)
        .bearer_auth(secret)
        .json(body)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| anyhow!("E-mailová služba storefrontu neodpovídá ({url}): {e}"))?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    let parsed: Option<Value> = serde_json::from_str(&text).ok();
    if !status.is_success() {
        let msg = parsed
            .as_ref()
            .and_then(|p| p.get("message"))
            .and_then(Value::as_str)
            .filter(|m| !m.is_empty())
            .map(String::from)
            .unwrap_or_else(|| {
                let short: String = text.chars().take(200).collect();
                if short.is_empty() { format!("HTTP {}", status.as_u16()) } else { format!("HTTP {}: {short}", status.as_u16()) }
            });
        bail!(msg);
    }
    let Some(p) = parsed else { bail!("E-mailová služba vrátila neplatnou odpověď ({url}).") };
    Ok(EmailSent {
        id: p.get("id").and_then(Value::as_str).map(String::from),
        status: p.get("status").and_then(Value::as_str).unwrap_or("").to_string(),
    })
}

const ZNACKA_VAROVANI: &str = "__kvota_varovani";

/// `ResendNotificationProviderService.send` — e-mail přes službu obchodu.
async fn send_email(ctx: &Ctx, row_id: &str, n: &NewNotification) -> Result<Option<String>> {
    // `resolvePrivateUrls(data, PRIVATE_TTL.email)` — soukromé doklady (přílohy, odkazy)
    // jdou službě obchodu jako podepsané adresy na 7 dní. Jako v TS jen řetězec, který je
    // celý trvalou adresou dokladu (ne adresa uvnitř delšího textu).
    let mut data = n.data.clone();
    crate::store::private_files::sign_value(&mut data, crate::store::private_files::EMAIL_TTL);
    let is_warning = data.get(ZNACKA_VAROVANI).and_then(Value::as_bool).unwrap_or(false);
    let (decision, day) = quota_decide(ctx, is_warning);
    let limit = ctx.env.email_daily_quota;
    match decision {
        QuotaDecision::Send => {}
        QuotaDecision::SendWarning | QuotaDecision::Stop => {
            if matches!(decision, QuotaDecision::SendWarning) {
                send_quota_warning(ctx, limit, &day).await;
            }
            bail!(
                "Denní strop {} e-mailů je vyčerpaný (den {day} UTC). Zpráva se neodeslala; po půlnoci UTC ji jde poslat znovu.",
                crate::db::num_json(limit)
            );
        }
    }

    let locale = crate::email::parse_email_locale(data.get("locale"));
    let loaded = settings::load(&ctx.db).await.ok();
    let texts = if locale.is_some_and(|l| l != "cs") {
        None
    } else {
        loaded
            .as_ref()
            .and_then(|s| s.email_texts.get(&n.template).cloned())
            .filter(|v| v.as_object().is_some_and(|o| !o.is_empty()))
    };
    // Právní údaje do patičky (`loadEmailLegalFacts`): z nastavení obchodu;
    // když nejde přečíst (žádný obchod), `null` = storefront vezme manifest.
    let legal_facts = loaded.as_ref().map(|s| super::legal_facts::resolve(s.raw.get("legal_facts"))).unwrap_or(Value::Null);
    let mut body = Map::new();
    body.insert("template".into(), json!(n.template));
    body.insert("to".into(), json!(n.to));
    body.insert("data".into(), data);
    body.insert("idempotency_key".into(), json!(row_id));
    if let Some(from) = &ctx.env.email_from {
        body.insert("from".into(), json!(from));
    }
    if let Some(t) = texts {
        body.insert("texts".into(), t);
    }
    body.insert("legal_facts".into(), legal_facts);

    let sent = post_email(ctx, &Value::Object(body)).await.map_err(|e| {
        anyhow!("Resend odmítl e-mail \"{}\" pro {}: {e}", n.template, n.to)
    })?;
    if sent.status == "sent" {
        quota_count_sent();
    }
    Ok(sent.id)
}

async fn send_quota_warning(ctx: &Ctx, limit: f64, day: &str) {
    let Some(to) = ctx.env.owner_email.clone() else {
        tracing::error!("[resend] Denní strop e-mailů je vyčerpaný, ale nemám komu to říct — OWNER_NOTIFICATION_EMAIL není nastavená.");
        return;
    };
    let title = "Došel denní limit odesílání e-mailů";
    let popis = format!(
        "Za dnešek ({day} UTC) se vyčerpal denní strop {} e-mailů u služby Resend. Tenhle e-mail je poslední, který se do stropu vešel.\n\n\
         Do půlnoci UTC neodejdou žádná potvrzení objednávek, obnovení hesla ani ověřovací e-maily — zákazníkům se zobrazí, že akce proběhla, ale zpráva jim nepřijde. \
         V administraci je uvidíte v Přehled → Odeslané e-maily jako nezdařené a půjde je poslat znovu.\n\n\
         Co s tím: buď počkat na půlnoc UTC, kdy se strop obnoví, nebo navýšit tarif u Resendu.",
        crate::db::num_json(limit)
    );
    let mut body = json!({
        "template": "merchant-notification",
        "to": to,
        "data": {"title": title, "description": popis, "urgent": true, "subject": title, ZNACKA_VAROVANI: true},
    });
    if let Some(from) = &ctx.env.email_from {
        body["from"] = json!(from);
    }
    if let Err(e) = post_email(ctx, &body).await {
        tracing::error!("[resend] Varování o vyčerpaném stropu se nepodařilo odeslat: {e}");
    }
}

async fn send(ctx: &Ctx, provider: &str, row_id: &str, n: &NewNotification) -> Result<Option<String>> {
    match provider {
        // @medusajs/notification-local: jen zaloguje.
        "local" => Ok(None),
        "resend" => send_email(ctx, row_id, n).await,
        other => bail!("poskytovatel notifikací {other} v Rustu není"),
    }
}

// ---------------------------------------------------------------------------
// notifyMerchant

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Audience {
    Owner,
    Dev,
}

#[derive(Clone, Debug, Default)]
pub struct MerchantNotification {
    pub key: String,
    pub title: String,
    pub description: Option<String>,
    pub audience: Option<Audience>,
    pub urgent: bool,
    pub email: bool,
    pub resource: Option<(String, String)>,
    pub souhrn: bool,
    /// Souhrn objednávky do e-mailu (`buildMerchantOrderSummary`, pokladna).
    pub order: Option<Value>,
    /// PDF přílohy e-mailu jako odkazy (`data.__attachments`, list pro dílnu).
    pub attachments: Vec<Value>,
    /// Odpověď z e-mailu jde sem (`replyTo`, poptávka zakázky → zákazník).
    pub reply_to: Option<String>,
    /// Obrázky do e-mailu (`images`, fotky poptávky).
    pub images: Vec<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum EmailOutcome {
    Sent,
    Queued,
    NotRequested,
    NoRecipient,
}

fn trigger_type(key: &str) -> String {
    key.split(':').nth(1).unwrap_or(key).to_string()
}

pub fn feed_notification(input: &MerchantNotification) -> NewNotification {
    let mut data = Map::new();
    data.insert("title".into(), json!(input.title));
    if let Some(d) = input.description.as_ref().filter(|d| !d.is_empty()) {
        data.insert("description".into(), json!(d));
    }
    NewNotification {
        to: String::new(),
        channel: "feed".into(),
        template: "merchant-feed".into(),
        data: Value::Object(data),
        trigger_type: Some(trigger_type(&input.key)),
        resource_id: input.resource.as_ref().map(|r| r.0.clone()),
        resource_type: input.resource.as_ref().map(|r| r.1.clone()),
        idempotency_key: Some(input.key.clone()),
        ..Default::default()
    }
}

pub fn email_notification(input: &MerchantNotification, to: &str) -> NewNotification {
    let mut data = Map::new();
    data.insert("subject".into(), json!(input.title));
    data.insert("title".into(), json!(input.title));
    if let Some(d) = input.description.as_ref().filter(|d| !d.is_empty()) {
        data.insert("description".into(), json!(d));
    }
    if let Some(r) = input.reply_to.as_ref().filter(|r| !r.is_empty()) {
        data.insert("reply_to".into(), json!(r));
    }
    if !input.images.is_empty() {
        data.insert("images".into(), json!(input.images));
    }
    if !input.attachments.is_empty() {
        data.insert("__attachments".into(), Value::Array(input.attachments.clone()));
    }
    if let Some(o) = &input.order {
        data.insert("order".into(), o.clone());
    }
    data.insert("urgent".into(), json!(input.urgent));
    NewNotification {
        to: to.to_string(),
        channel: "email".into(),
        template: "merchant-notification".into(),
        data: Value::Object(data),
        trigger_type: Some(trigger_type(&input.key)),
        resource_id: input.resource.as_ref().map(|r| r.0.clone()),
        resource_type: input.resource.as_ref().map(|r| r.1.clone()),
        idempotency_key: Some(format!("{}:email", input.key)),
        ..Default::default()
    }
}

/// `resolveRecipient(audience, addresses)`.
pub fn resolve_recipient(audience: Audience, dev: &Option<String>, owner: &Option<String>) -> Option<String> {
    let v = match audience {
        Audience::Dev => dev,
        Audience::Owner => owner,
    };
    v.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(String::from)
}

/// `resolveSummaryRecipients`: majitelka, jinak vývojář.
pub fn summary_recipients(dev: &Option<String>, owner: &Option<String>) -> Vec<String> {
    resolve_recipient(Audience::Owner, dev, owner)
        .or_else(|| resolve_recipient(Audience::Dev, dev, owner))
        .into_iter()
        .collect()
}

/// `notifyMerchant(container, input)`: vždy zvonek, e-mail u urgentních nebo
/// vyžádaných; vývojářský e-mail jde do fronty souhrnu (`hlidka::zarad_do_fronty`).
pub async fn notify_merchant(ctx: &Ctx, input: &MerchantNotification) -> Result<EmailOutcome> {
    let audience = input.audience.unwrap_or(Audience::Owner);
    let mut payloads = vec![feed_notification(input)];
    let wants_email = input.urgent || input.email;

    if wants_email && audience == Audience::Dev && !input.souhrn {
        create_notifications(ctx, payloads.clone()).await?;
        let queued = super::hlidka::zarad_do_fronty(
            ctx,
            &input.key,
            &input.title,
            input.description.as_deref(),
            input.resource.as_ref(),
        )
        .await;
        if queued {
            return Ok(EmailOutcome::Queued);
        }
        payloads.clear();
    }

    let mut outcome = EmailOutcome::NotRequested;
    if wants_email {
        let (dev, owner) = settings::notification_addresses(&ctx.db, &ctx.env).await;
        match resolve_recipient(audience, &dev, &owner) {
            Some(to) => {
                payloads.push(email_notification(input, &to));
                outcome = EmailOutcome::Sent;
            }
            None => {
                outcome = EmailOutcome::NoRecipient;
                tracing::warn!(
                    "Skipping the {} e-mail for \"{}\" — {} is not set. The bell entry was still created.",
                    if audience == Audience::Dev { "dev" } else { "owner" },
                    input.title,
                    if audience == Audience::Dev { "DEV_NOTIFICATION_EMAIL" } else { "OWNER_NOTIFICATION_EMAIL" }
                );
            }
        }
    }
    if !payloads.is_empty() {
        create_notifications(ctx, payloads).await?;
    }
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feed_and_email_shapes_like_notify_ts() {
        let n = MerchantNotification {
            key: "mn:low-stock:2026-12-05".into(),
            title: "Dochází zboží".into(),
            description: Some("3 výrobky".into()),
            audience: Some(Audience::Owner),
            urgent: false,
            email: true,
            resource: None,
            souhrn: false,
            order: None,
            attachments: vec![],
            reply_to: None,
            images: vec![],
        };
        let f = feed_notification(&n);
        assert_eq!(f.to, "");
        assert_eq!(f.trigger_type.as_deref(), Some("low-stock"));
        assert_eq!(f.data, json!({"title": "Dochází zboží", "description": "3 výrobky"}));
        let e = email_notification(&n, "m@o.test");
        assert_eq!(e.idempotency_key.as_deref(), Some("mn:low-stock:2026-12-05:email"));
        assert_eq!(
            e.data,
            json!({"subject": "Dochází zboží", "title": "Dochází zboží", "description": "3 výrobky", "urgent": false})
        );
    }

    #[test]
    fn summary_goes_to_owner_first() {
        assert_eq!(summary_recipients(&Some("d@x.cz".into()), &Some(" o@x.cz ".into())), vec!["o@x.cz"]);
        assert_eq!(summary_recipients(&Some("d@x.cz".into()), &None), vec!["d@x.cz"]);
        assert!(summary_recipients(&None, &Some("  ".into())).is_empty());
    }
}
