//! E-maily aktivit rodičům a upozornění správci.
//!
//! Rodičům jde šablona storefrontu `activity-message` (předmět, oslovení, název, termín, místo, text,
//! odkaz do účtu; odesílatel = spolek z `act_settings`, ne prodávající e-shopu) — česky, jedna šablona pro všechny události aktivit, texty skládá Rust.
//! Správci jde běžné upozornění obchodu (`notify_merchant`: řádek v přehledu + e-mail majiteli).
//! Odeslání nikdy neshodí akci: chyba se jen zaloguje. Klíč e-mailu brání dvojímu odeslání.

use serde_json::{json, Map, Value};
use sqlx::PgPool;

use super::{json_query, kc_i, num};
use crate::AppState;

fn s(v: &Value) -> String {
    match v { Value::String(x) => x.clone(), Value::Null => String::new(), o => o.to_string() }
}

fn account_link(st: &AppState, page: &str) -> String {
    crate::email::storefront_base(&st.cfg).map(|b| format!("{b}/account{page}")).unwrap_or_default()
}

/// Spolek jako odesílatel (`act_settings.org_*`) — patička a kontakty v e-mailu, odpovědi na jeho adresu.
pub async fn sender(db: &PgPool) -> Value {
    let st = json_query(db, "select * from act_settings where id = 'fom'", &[]).await.ok().and_then(|mut v| v.pop()).unwrap_or(Value::Null);
    let pick = |k: &str, def: &str| st[k].as_str().map(str::trim).filter(|x| !x.is_empty()).unwrap_or(def).to_string();
    json!({
        "name": pick("org_name", "Family of move, z.s."), "ico": pick("org_ico", "06262112"), "address": pick("org_address", "Otavská 1072/2, 397 01 Písek"),
        "registry": pick("org_registry", ""), "email": pick("org_email", "info@familyofmove.cz"), "phone": pick("org_phone", ""),
    })
}

/// Data šablony `activity-message`.
#[allow(clippy::too_many_arguments)]
pub async fn mail_data(db: &PgPool, subject: &str, name: &str, title: &str, when: &str, place: &str, text: &str, link: &str) -> Map<String, Value> {
    let org = sender(db).await;
    let mut data = Map::new();
    data.insert("subject".into(), json!(subject));
    data.insert("customerName".into(), json!(name));
    data.insert("title".into(), json!(title));
    data.insert("when".into(), json!(when));
    data.insert("place".into(), json!(place));
    data.insert("message".into(), json!(text));
    data.insert("accountLink".into(), json!(link));
    data.insert("reply_to".into(), org["email"].clone());
    data.insert("sender".into(), org);
    data
}

/// Pošle e-mail rodiči (`customer_id`). Vrátí, jestli odešel.
pub async fn parent(st: &AppState, customer_id: &str, key: &str, subject: &str, title: &str, when: &str, place: &str, text: &str, page: &str) -> bool {
    let p = super::parents(&st.db, &[customer_id.to_string()]).await.ok().and_then(|mut m| m.remove(customer_id)).unwrap_or(json!({}));
    let Some(email) = p["email"].as_str().filter(|e| !e.is_empty()).map(String::from) else { return false };
    let data = mail_data(super::act_db(st), subject, p["name"].as_str().unwrap_or(""), title, when, place, text, &account_link(st, page)).await;
    let ctx = crate::provoz::Ctx::new(st.db.clone(), st.http.clone(), st.cfg.clone());
    match crate::provoz::customer_email::send_customer_email(
        &ctx,
        crate::provoz::customer_email::CustomerEmail { template: "activity-message".into(), to: Some(email), key: key.to_string(), data, order_id: None, locale: None },
    )
    .await
    {
        Ok(sent) => sent,
        Err(e) => {
            tracing::warn!("aktivity: e-mail {key}: {e:#}");
            false
        }
    }
}

/// E-mail na adresu mimo účty (zkušební hodina, poptávka z webu).
pub async fn guest(st: &AppState, email: &str, name: &str, key: &str, subject: &str, title: &str, when: &str, place: &str, text: &str) -> bool {
    let data = mail_data(super::act_db(st), subject, name, title, when, place, text, "").await;
    let ctx = crate::provoz::Ctx::new(st.db.clone(), st.http.clone(), st.cfg.clone());
    crate::provoz::customer_email::send_customer_email(
        &ctx,
        crate::provoz::customer_email::CustomerEmail { template: "activity-message".into(), to: Some(email.to_string()), key: key.to_string(), data, order_id: None, locale: None },
    )
    .await
    .unwrap_or(false)
}

/// E-mail rodiči z textu ve Studiu (`emails::MAILS`).
pub async fn parent_mail(st: &AppState, customer_id: &str, key: &str, mail: &str, vars: &[(&str, String)], title: &str, when: &str, place: &str, page: &str) -> bool {
    let (subject, text) = super::emails::compose(super::act_db(st), mail, vars).await;
    parent(st, customer_id, key, &subject, title, when, place, &text, page).await
}

/// E-mail na adresu mimo účty z textu ve Studiu.
pub async fn guest_mail(st: &AppState, email: &str, name: &str, key: &str, mail: &str, vars: &[(&str, String)], title: &str, when: &str, place: &str) -> bool {
    let (subject, text) = super::emails::compose(super::act_db(st), mail, vars).await;
    guest(st, email, name, key, &subject, title, when, place, &text).await
}

/// Upozornění správci z textu ve Studiu.
pub async fn admin_mail(st: &AppState, mail: &str, vars: &[(&str, String)]) {
    let (subject, text) = super::emails::compose(super::act_db(st), mail, vars).await;
    admin(st, &subject, &text).await
}

/// Upozornění správci spolku (přehled + e-mail majiteli).
pub async fn admin(st: &AppState, title: &str, text: &str) {
    let ctx = crate::provoz::Ctx::new(st.db.clone(), st.http.clone(), st.cfg.clone());
    let n = crate::provoz::notify::MerchantNotification {
        key: format!("activities:{}:{}", super::docs::slug(title), chrono::Utc::now().timestamp_millis()),
        title: title.to_string(),
        description: Some(text.to_string()),
        audience: Some(crate::provoz::notify::Audience::Owner),
        email: true,
        ..Default::default()
    };
    if let Err(e) = crate::provoz::notify::notify_merchant(&ctx, &n).await {
        tracing::warn!("aktivity: upozornění správci „{title}“: {e:#}");
    }
}

/// Údaje přihlášky pro e-mail: dítě, název, termín, místo, předpisy.
async fn reg_facts(db: &PgPool, reg_id: &str) -> Option<Value> {
    json_query(
        db,
        "select r.id, r.no, r.kind, r.state, r.customer_id, r.waitlist_pos, ch.first_name as child, coalesce(g.name, c.title) as title,
                coalesce(g.venue_name, c.place) as place, c.starts_on, c.ends_on, r.slot_ids,
                coalesce((select json_agg(json_build_object('no', x.no, 'title', x.title, 'amount_minor', x.amount_minor, 'vs', x.vs, 'due_on', x.due_on::text) order by x.created_at)
                   from act_charge x where x.registration_id = r.id and x.state = 'open'), '[]') as charges
           from act_registration r join act_child ch on ch.id = r.child_id left join act_group g on g.id = r.group_id left join act_camp c on c.id = r.camp_id
          where r.id = $1",
        &[reg_id.to_string()],
    )
    .await
    .ok()?
    .into_iter()
    .next()
}

async fn when_of(db: &PgPool, r: &Value) -> String {
    if r["kind"] == "camp" {
        let d = |k: &str| r[k].as_str().and_then(|x| chrono::NaiveDate::parse_from_str(x, "%Y-%m-%d").ok());
        return match (d("starts_on"), d("ends_on")) { (Some(a), Some(b)) => super::money::date_range_cs(a, b), _ => String::new() };
    }
    let ids: Vec<String> = r["slot_ids"].as_array().cloned().unwrap_or_default().iter().map(s).collect();
    super::money::slots_text(db, &ids).await.unwrap_or_default()
}

async fn bank_line(db: &PgPool) -> String {
    let st = json_query(db, "select bank_account, bank_name from act_settings where id = 'fom'", &[]).await.ok().and_then(|v| v.into_iter().next()).unwrap_or(json!({}));
    format!("Účet {}{}", s(&st["bank_account"]), if s(&st["bank_name"]).is_empty() { String::new() } else { format!(" ({})", s(&st["bank_name"])) })
}

fn charges_text(r: &Value, bank: &str) -> String {
    let list = r["charges"].as_array().cloned().unwrap_or_default();
    if list.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = list
        .iter()
        .map(|c| format!("• {} — {} Kč, VS {}, splatnost {}", s(&c["title"]), s(&kc_i(num(&c["amount_minor"]))), s(&c["vs"]), c["due_on"].as_str().and_then(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()).map(super::docs::date_cs).unwrap_or_default()))
        .collect();
    format!("\n\nK úhradě:\n{}\n{bank}. Zaplatit můžete i kartou nebo QR kódem v účtu (Platby).", lines.join("\n"))
}

/// Nová přihláška od rodiče: e-mail rodiči podle stavu + upozornění správci.
pub async fn registration_received(st: &AppState, reg_id: &str, state: &str) {
    let db = super::act_db(st);
    let Some(r) = reg_facts(db, reg_id).await else { return };
    let when = when_of(db, &r).await;
    let mail = match state {
        "confirmed" => return registration_confirmed(st, reg_id, false).await,
        "waitlist" => "act-reg-waitlist",
        "prereg" => "act-reg-prereg",
        _ => "act-reg-received",
    };
    let vars = [("dite", s(&r["child"])), ("nazev", s(&r["title"])), ("cislo", s(&r["no"])), ("poradi", num(&r["waitlist_pos"]).max(1).to_string()), ("stav", state.to_string())];
    parent_mail(st, &s(&r["customer_id"]), &format!("act-reg:{reg_id}:{state}"), mail, &vars, &s(&r["title"]), &when, &s(&r["place"]), "").await;
    admin_mail(st, "act-admin-registration", &vars).await;
}

/// Potvrzená přihláška (i po otevření plateb tábora a nabídce místa náhradníkovi).
pub async fn registration_confirmed(st: &AppState, reg_id: &str, spot_offered: bool) {
    let db = super::act_db(st);
    let Some(r) = reg_facts(db, reg_id).await else { return };
    let when = when_of(db, &r).await;
    let vars = [("dite", s(&r["child"])), ("nazev", s(&r["title"])), ("cislo", s(&r["no"])), ("platby", charges_text(&r, &bank_line(db).await))];
    parent_mail(st, &s(&r["customer_id"]), &format!("act-reg:{reg_id}:confirmed"), if spot_offered { "act-spot-offered" } else { "act-reg-confirmed" }, &vars, &s(&r["title"]), &when, &s(&r["place"]), "/platby").await;
}

pub async fn registration_cancelled(st: &AppState, reg_id: &str, refunded_minor: i64, fee_minor: i64) {
    let db = super::act_db(st);
    let Some(r) = reg_facts(db, reg_id).await else { return };
    let fee = if fee_minor > 0 { format!(" Storno poplatek {} Kč.", s(&kc_i(fee_minor))) } else { String::new() };
    let refund = if refunded_minor > 0 { format!(" Vrátíme vám {} Kč na účet, ze kterého jste platili.", s(&kc_i(refunded_minor))) } else { String::new() };
    let vars = [("dite", s(&r["child"])), ("nazev", s(&r["title"])), ("cislo", s(&r["no"])), ("poplatek", fee), ("vratka", refund)];
    parent_mail(st, &s(&r["customer_id"]), &format!("act-reg:{reg_id}:cancelled"), "act-reg-cancelled", &vars, &s(&r["title"]), &when_of(db, &r).await, &s(&r["place"]), "").await;
}

pub async fn cancel_requested(st: &AppState, reg_id: &str) {
    let db = super::act_db(st);
    let Some(r) = reg_facts(db, reg_id).await else { return };
    admin_mail(st, "act-admin-cancel", &[("cislo", s(&r["no"])), ("dite", s(&r["child"])), ("nazev", s(&r["title"]))]).await;
}

/// Zaplacený předpis: e-mail s odkazem na doklad v účtu.
pub async fn payment_received(st: &AppState, charge_id: &str) {
    let db = super::act_db(st);
    let Some(c) = json_query(db, "select x.no, x.title, x.subtitle, x.amount_minor, x.customer_id, ch.first_name from act_charge x left join act_child ch on ch.id = x.child_id where x.id = $1", &[charge_id.to_string()])
        .await.ok().and_then(|v| v.into_iter().next()) else { return };
    let vars = [("cislo", s(&c["no"])), ("castka", super::store::fmt_kc(num(&c["amount_minor"]))), ("za", s(&c["title"])), ("dite", s(&c["first_name"]))];
    parent_mail(st, &s(&c["customer_id"]), &format!("act-chg:{}:paid", s(&c["no"])), "act-payment-received", &vars, &s(&c["title"]), &s(&c["subtitle"]), "", "/platby").await;
}

pub async fn payment_reminder(st: &AppState, no: &str, n: usize) -> bool {
    let db = super::act_db(st);
    let Some(c) = json_query(db, "select x.no, x.title, x.subtitle, x.amount_minor, x.vs, x.due_on::text as due_on, x.customer_id from act_charge x where x.no = $1", &[no.to_string()])
        .await.ok().and_then(|v| v.into_iter().next()) else { return false };
    let due = c["due_on"].as_str().and_then(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()).map(super::docs::date_cs).unwrap_or_default();
    let vars = [("castka", super::store::fmt_kc(num(&c["amount_minor"]))), ("za", s(&c["title"])), ("vs", s(&c["vs"])), ("splatnost", due), ("ucet", bank_line(db).await)];
    parent_mail(st, &s(&c["customer_id"]), &format!("act-chg:{no}:remind:{n}"), "act-payment-reminder", &vars, &s(&c["title"]), &s(&c["subtitle"]), "", "/platby").await
}

/// Zrušený trénink: e-mail rodičům dětí ve skupině.
pub async fn session_cancelled(st: &AppState, session_id: &str, reason: &str) -> usize {
    let db = super::act_db(st);
    let Some(se) = json_query(db, "select se.on_date, to_char(se.starts_time, 'HH24:MI') as t, g.name, g.venue_short, se.group_id, se.slot_id from act_session se join act_group g on g.id = se.group_id where se.id = $1", &[session_id.to_string()])
        .await.ok().and_then(|v| v.into_iter().next()) else { return 0 };
    let parents: Vec<String> = sqlx::query_scalar(
        "select distinct customer_id from act_registration where group_id = $1 and state = 'confirmed' and deleted_at is null and ($2::text is null or $2 = any(slot_ids))",
    )
    .bind(s(&se["group_id"])).bind(se["slot_id"].as_str()).fetch_all(db).await.unwrap_or_default();
    let date = se["on_date"].as_str().and_then(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok()).map(super::docs::date_cs).unwrap_or_default();
    let mut n = 0;
    for p in parents {
        let vars = [("datum", date.clone()), ("skupina", s(&se["name"])), ("duvod", reason.to_string())];
        if parent_mail(st, &p, &format!("act-ses:{session_id}:cancelled:{p}"), "act-session-cancelled", &vars, &s(&se["name"]), &format!("{date} {}", s(&se["t"])), &s(&se["venue_short"]), "/treninky").await {
            n += 1;
        }
    }
    n
}
