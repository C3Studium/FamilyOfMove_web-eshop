//! Texty e-mailů aktivit — upravitelné ve Studiu (stejná smlouva jako `/admin/email-texty` e-shopu).
//!
//! - `GET  /admin/activities/email-texty` → `{emaily, kategorie}`,
//! - `POST /admin/activities/email-texty` `{template, values}` → totéž (prázdná hodnota = výchozí, `{}` = celé zpět),
//! - `POST /admin/activities/email-texty/nahled` `{template, values}` → `{subject, html}` s ukázkovými daty.
//!
//! Každý e-mail má předmět a text s proměnnými `{{dite}}`, `{{castka}}`…; úpravy jsou v
//! `act_settings.email_texts` (`{template: {subject?, text?}}`). Rodičům jde šablona storefrontu
//! `activity-message`, správci `merchant-notification`. Náhled označí text e-mailu značkami (`mark_copy`),
//! storefront z nich udělá `data-copy-key="text"` — Studio pak pustí psaní přímo do e-mailu.

use std::sync::Arc;

use axum::{body::Bytes, extract::State, response::Response, routing::{get, post}, Extension, Router};
use serde_json::{json, Map, Value};
use sqlx::PgPool;

use super::{body_obj, db_err, err, ok, ActCtx};
use crate::{error::ApiError, AppState};

type St = State<Arc<AppState>>;

pub struct Mail {
    pub id: &'static str,
    pub title: &'static str,
    pub audience: &'static str,
    pub category: &'static str,
    pub when: &'static str,
    pub subject: &'static str,
    pub text: &'static str,
    pub vars: &'static str,
}

pub const MAILS: &[Mail] = &[
    // ── rodičům ──
    Mail { id: "act-reg-received", title: "Přihláška přijata", audience: "customer", category: "prihlasky", when: "Rodič odešle přihlášku na kroužek (čeká na potvrzení).",
        subject: "Přihláška přijata — {{nazev}}", text: "Děkujeme za přihlášku {{cislo}} pro {{dite}}. Zkontrolujeme ji a do pár dní potvrdíme. Přihlášku najdete v účtu.", vars: "dite, nazev, cislo" },
    Mail { id: "act-reg-waitlist", title: "Náhradník", audience: "customer", category: "prihlasky", when: "Kapacita je plná — dítě je mezi náhradníky.",
        subject: "{{dite}} je náhradník — {{nazev}}", text: "Děkujeme za přihlášku {{cislo}}. Kapacita je teď plná, {{dite}} je na {{poradi}}. místě mezi náhradníky. Jakmile se místo uvolní, ozveme se.", vars: "dite, nazev, cislo, poradi" },
    Mail { id: "act-reg-prereg", title: "Předregistrace", audience: "customer", category: "prihlasky", when: "Předregistrace na tábor (platby ještě nejsou otevřené).",
        subject: "Předregistrace přijata — {{nazev}}", text: "Děkujeme, předregistraci {{cislo}} pro {{dite}} máme. Zatím nic neplaťte — až otevřeme platby, pošleme zálohu a platební údaje.", vars: "dite, nazev, cislo" },
    Mail { id: "act-reg-confirmed", title: "Přihláška potvrzena", audience: "customer", category: "prihlasky", when: "Správce potvrdí přihlášku, nebo se otevřou platby tábora.",
        subject: "Potvrzeno: {{nazev}} — {{dite}}", text: "Přihláška {{cislo}} je potvrzená.{{platby}}", vars: "dite, nazev, cislo, platby" },
    Mail { id: "act-spot-offered", title: "Uvolnilo se místo", audience: "customer", category: "prihlasky", when: "Náhradník dostal místo.",
        subject: "Uvolnilo se místo — {{nazev}}", text: "Uvolnilo se místo — {{dite}} je přihlášen(a).{{platby}}", vars: "dite, nazev, cislo, platby" },
    Mail { id: "act-reg-cancelled", title: "Přihláška zrušena", audience: "customer", category: "prihlasky", when: "Správce zruší přihlášku.",
        subject: "Zrušeno: {{nazev}}", text: "Přihláška {{cislo}} pro {{dite}} je zrušená.{{poplatek}}{{vratka}}", vars: "dite, nazev, cislo, poplatek, vratka" },
    Mail { id: "act-payment-received", title: "Platba přijata", audience: "customer", category: "platby", when: "Platba kartou nebo převodem je připsaná.",
        subject: "Platba přijata — {{cislo}}", text: "Děkujeme, platbu {{castka}} za {{za}} ({{dite}}) jsme přijali. Doklad o zaplacení najdete v účtu v Platbách.", vars: "cislo, castka, za, dite" },
    Mail { id: "act-payment-reminder", title: "Připomínka platby", audience: "customer", category: "platby", when: "Před splatností a po ní (automaticky), nebo tlačítkem ve Studiu.",
        subject: "Připomínka platby — {{za}}", text: "Připomínáme platbu {{castka}} za {{za}} (VS {{vs}}, splatnost {{splatnost}}). {{ucet}}. Zaplatit můžete i kartou nebo QR kódem v účtu. Pokud už je zaplaceno, děkujeme a tento e-mail prosím ignorujte.", vars: "castka, za, vs, splatnost, ucet" },
    Mail { id: "act-session-cancelled", title: "Trénink se ruší", audience: "customer", category: "treninky", when: "Trenér nebo správce zruší trénink.",
        subject: "Trénink {{datum}} se ruší", text: "Trénink {{datum}} se nekoná. Důvod: {{duvod}}", vars: "datum, skupina, duvod" },
    Mail { id: "act-session-changed", title: "Trénink se přesouvá", audience: "customer", category: "treninky", when: "Správce změní den nebo čas jednoho tréninku.",
        subject: "Trénink {{skupina}} se přesouvá", text: "Trénink skupiny {{skupina}} původně {{puvodne}} se koná {{nove}}. Děkujeme za pochopení.", vars: "skupina, puvodne, nove" },
    Mail { id: "act-series-changed", title: "Nový rozvrh tréninků", audience: "customer", category: "treninky", when: "Správce změní den nebo čas pravidelných tréninků skupiny.",
        subject: "Nový rozvrh tréninků — {{skupina}}", text: "Od {{od}} trénuje skupina {{skupina}} {{termin}}. Rozvrh najdete i v účtu na webu.", vars: "skupina, od, termin" },
    Mail { id: "act-child-invite", title: "Pozvánka dítěte do účtu", audience: "customer", category: "web", when: "Rodič pozve staršího dítě do vlastního účtu na webu.",
        subject: "{{dite}}, máš vlastní účet u Family of move", text: "Rodič ti založil přístup k tréninkům. Zaregistruj se na webu s tímhle e-mailem a uvidíš svůj rozvrh, docházku a akce: {{odkaz}}", vars: "dite, odkaz" },
    Mail { id: "act-camp-info", title: "Informace k táboru", audience: "customer", category: "treninky", when: "Pár dní před táborem (podle nastavení tábora).",
        subject: "Informace k táboru {{nazev}}", text: "Blíží se tábor! Informace pro rodiče — program, co s sebou, dokumenty a platba — najdete tady (odkaz platí 14 dní) i v účtu: {{odkaz}}", vars: "nazev, odkaz" },
    Mail { id: "act-insurance", title: "Potvrzení pro pojišťovnu", audience: "customer", category: "platby", when: "Rodič si nechá potvrzení poslat e-mailem.",
        subject: "Potvrzení pro pojišťovnu {{cislo}}", text: "Posíláme potvrzení o úhradě pro zdravotní pojišťovnu. Stáhnete ho tady (odkaz platí 7 dní): {{odkaz}}", vars: "cislo, odkaz" },
    Mail { id: "act-trial", title: "Zkušební trénink", audience: "customer", category: "web", when: "Někdo se z webu zapíše na trénink zdarma.",
        subject: "Zkušební trénink {{datum}}", text: "Těšíme se na {{dite}}! První trénink je zdarma. Stačí sportovní oblečení, pevná obuv a pití. Kdyby to nevyšlo, odpovězte prosím na tento e-mail.", vars: "dite, datum, termin, misto" },
    Mail { id: "act-inquiry", title: "Poptávka přijata", audience: "customer", category: "web", when: "Poptávka workshopu nebo akce z webu.",
        subject: "Poptávka {{cislo}} přijata", text: "Děkujeme, poptávku máme. Ozveme se do pár dní s návrhem termínu a ceny.", vars: "cislo, co" },
    // ── správci ──
    Mail { id: "act-admin-registration", title: "Nová přihláška", audience: "owner", category: "spravce", when: "Rodič podá přihlášku.",
        subject: "Nová přihláška {{cislo}} — {{nazev}}", text: "{{dite}}, stav: {{stav}}. Potvrďte ve Studiu (Aktivity → Přihlášky).", vars: "cislo, nazev, dite, stav" },
    Mail { id: "act-admin-cancel", title: "Žádost o zrušení", audience: "owner", category: "spravce", when: "Rodič požádá o zrušení potvrzené přihlášky.",
        subject: "Žádost o zrušení {{cislo}}", text: "{{dite}} — {{nazev}}. Rozhodněte ve Studiu (Přihlášky → Zrušit, náhled storna).", vars: "cislo, dite, nazev" },
    Mail { id: "act-admin-insurance", title: "Formulář pojišťovny", audience: "owner", category: "spravce", when: "Rodič nahraje formulář pojišťovny k potvrzení.",
        subject: "Formulář pojišťovny {{cislo}}", text: "Rodič nahrál formulář pojišťovny k potvrzení — Studio → Aktivity → Pojišťovny.", vars: "cislo" },
    Mail { id: "act-admin-trial", title: "Zkušební trénink (správce)", audience: "owner", category: "spravce", when: "Zápis na trénink zdarma z webu.",
        subject: "Zkušební hodina — {{dite}}", text: "{{skupina}} · {{termin}} · rodič {{rodic}} {{telefon}}", vars: "dite, skupina, termin, rodic, telefon" },
    Mail { id: "act-admin-inquiry", title: "Nová poptávka", audience: "owner", category: "spravce", when: "Poptávka z webu.",
        subject: "Nová poptávka {{cislo}} — {{co}}", text: "{{kontakt}}{{zprava}}", vars: "cislo, co, kontakt, zprava" },
    Mail { id: "act-admin-digest", title: "Denní souhrn", audience: "owner", category: "spravce", when: "Každé ráno, když je co řešit.",
        subject: "Aktivity {{datum}}: co čeká", text: "{{souhrn}}. Vše ve Studiu → Aktivity → Přehled.", vars: "datum, souhrn" },
    // ── vývojáři (Studio je neukazuje) ──
    Mail { id: "act-dev-payment", title: "Platba nesedí", audience: "owner", category: "vyvoj", when: "ComGate vrátí jinou částku nebo měnu.",
        subject: "Platba aktivit nesedí", text: "{{detail}}", vars: "detail" },
];

pub fn mail(id: &str) -> Option<&'static Mail> {
    MAILS.iter().find(|m| m.id == id)
}

async fn overrides(db: &PgPool) -> Result<Map<String, Value>, ApiError> {
    let v: Option<Value> = sqlx::query_scalar("select email_texts from act_settings where id = 'fom'").fetch_optional(db).await.map_err(db_err)?;
    Ok(v.and_then(|v| v.as_object().cloned()).unwrap_or_default())
}

fn fill(t: &str, vars: &[(&str, String)]) -> String {
    let mut out = t.to_string();
    for (k, v) in vars {
        out = out.replace(&format!("{{{{{k}}}}}"), v);
    }
    out
}

/// Předmět a text e-mailu s úpravami ze Studia a dosazenými proměnnými.
pub async fn compose(db: &PgPool, id: &str, vars: &[(&str, String)]) -> (String, String) {
    let Some(m) = mail(id) else { return (String::new(), String::new()) };
    let o = overrides(db).await.unwrap_or_default();
    let own = o.get(id);
    let pick = |k: &str, def: &str| own.and_then(|x| x.get(k)).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty()).unwrap_or(def).to_string();
    (fill(&pick("subject", m.subject), vars), fill(&pick("text", m.text), vars))
}

fn list_json(o: &Map<String, Value>) -> Value {
    let emaily: Vec<Value> = MAILS
        .iter()
        .map(|m| {
            let own = o.get(m.id);
            let val = |k: &str| own.and_then(|x| x.get(k)).cloned().unwrap_or(Value::Null);
            json!({
                "id": m.id, "template": m.id, "title": m.title, "audience": m.audience, "category": m.category, "when": m.when,
                "readOnly": m.category == "vyvoj", "editableSubject": true,
                "subject": { "default": m.subject, "value": val("subject") },
                "fields": [{ "key": "text", "label": format!("Text e-mailu (proměnné: {})", m.vars), "default": m.text, "value": val("text"), "multiline": true }],
                "variables": m.vars.split(", ").collect::<Vec<_>>(),
            })
        })
        .collect();
    json!({
        "emaily": emaily,
        "kategorie": [
            { "key": "prihlasky", "label": "Přihlášky", "audience": "customer" },
            { "key": "platby", "label": "Platby a doklady", "audience": "customer" },
            { "key": "treninky", "label": "Tréninky a tábory", "audience": "customer" },
            { "key": "web", "label": "Z webu", "audience": "customer" },
            { "key": "spravce", "label": "Pro správce spolku", "audience": "owner" },
            { "key": "vyvoj", "label": "Vývoj", "audience": "owner" },
        ],
    })
}

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/activities/email-texty", get(read).post(save)).route("/admin/activities/email-texty/nahled", post(preview))
}

async fn read(State(st): St, Extension(ctx): Extension<ActCtx>) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    match overrides(super::act_db(&st)).await { Ok(o) => ok(list_json(&o)), Err(e) => err(e) }
}

async fn save(State(st): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let t = b.get("template").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Chybí template.".into()))?.to_string();
        if mail(&t).is_none_or(|m| m.category == "vyvoj") {
            return Err(ApiError::Invalid(format!("E-mail {t} nejde upravit.")));
        }
        let values = b.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
        let clean: Map<String, Value> = values
            .into_iter()
            .filter(|(k, v)| (k == "subject" || k == "text") && v.as_str().is_some_and(|x| !x.trim().is_empty()))
            .collect();
        let db = super::act_db(&st);
        sqlx::query("insert into act_settings (id) values ('fom') on conflict do nothing").execute(db).await.map_err(db_err)?;
        let sql = if clean.is_empty() {
            "update act_settings set email_texts = email_texts - $1, updated_at = now() where id = 'fom'"
        } else {
            "update act_settings set email_texts = jsonb_set(email_texts, array[$1], $2), updated_at = now() where id = 'fom'"
        };
        let mut q = sqlx::query(sql).bind(&t);
        if !clean.is_empty() {
            q = q.bind(Value::Object(clean.clone()));
        }
        q.execute(db).await.map_err(db_err)?;
        super::audit(db, &ctx, "email_texts.save", "act_settings", &t, Value::Object(clean)).await;
        Ok(list_json(&overrides(db).await?))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}

/// Ukázková data pro náhled.
fn sample_vars() -> Vec<(&'static str, String)> {
    [
        ("dite", "Ema Nováková"), ("nazev", "Parkourový kroužek · Začátečníci"), ("cislo", "PK-2026-0012"), ("poradi", "2"),
        ("platby", "\n\nK úhradě:\n• Kurzovné · 1. pololetí 2026/27 — 2 000 Kč, VS 1260000012, splatnost 21. 12. 2026\nÚčet 2501267570/2010 (Fio banka)."),
        ("poplatek", " Storno poplatek 0 Kč."), ("vratka", " Vrátíme vám 2 000 Kč na účet, ze kterého jste platili."),
        ("castka", "2 000 Kč"), ("za", "Kurzovné · 1. pololetí 2026/27"), ("vs", "1260000012"), ("splatnost", "21. 12. 2026"),
        ("ucet", "Účet 2501267570/2010 (Fio banka)"), ("datum", "9. 12. 2026"), ("skupina", "Začátečníci"), ("duvod", "nemoc trenéra"),
        ("odkaz", "https://familyofmove.cz/…"), ("termin", "9. 12. 2026 · 16:00–17:00"), ("misto", "Písek · ZŠ E. Beneše"), ("co", "workshop"),
        ("stav", "submitted"), ("rodic", "Jana Nováková"), ("telefon", "+420 600 000 000"), ("kontakt", "Jana Nováková jana@example.cz"),
        ("zprava", " · Chceme workshop pro třídu."), ("souhrn", "2 přihlášek k potvrzení, 1 plateb po splatnosti"), ("detail", "ComGate …"),
    ]
    .into_iter()
    .map(|(k, v)| (k, v.to_string()))
    .collect()
}

async fn preview(State(st): St, Extension(ctx): Extension<ActCtx>, body: Bytes) -> Response {
    if let Err(e) = ctx.require_manager() { return err(e) }
    let r: Result<Value, ApiError> = async {
        let b = body_obj(&body)?;
        let t = b.get("template").and_then(Value::as_str).ok_or_else(|| ApiError::Invalid("Chybí template.".into()))?.to_string();
        let m = mail(&t).ok_or_else(|| ApiError::NotFound(format!("E-mail {t} neexistuje.")))?;
        let values = b.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
        let pick = |k: &str, def: &str| values.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty()).unwrap_or(def).to_string();
        let vars = sample_vars();
        let (subject, text) = (fill(&pick("subject", m.subject), &vars), fill(&pick("text", m.text), &vars));
        let marked = format!("\u{e000}text\u{e001}{text}\u{e002}");
        let (template, data) = if m.audience == "customer" {
            let link = crate::email::storefront_base(&st.cfg).map(|b| format!("{b}/account")).unwrap_or_default();
            let d = super::notify::mail_data(super::act_db(&st), &subject, "Jana Nováková", "Parkourový kroužek · Začátečníci", "St 16:00", "Písek · ZŠ E. Beneše", &marked, &link).await;
            ("activity-message", Value::Object(d))
        } else {
            ("merchant-notification", json!({ "title": subject, "description": marked }))
        };
        let var = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let (Some(base), Some(secret)) = (var("STOREFRONT_INTERNAL_URL").or_else(|| var("STOREFRONT_PUBLIC_URL")), var("SERVICE_PAIR_SECRET").or_else(|| var("REVALIDATE_SECRET"))) else {
            return Ok(json!({ "subject": subject, "html": format!("<pre>{}</pre>", text.replace('<', "&lt;")) }));
        };
        let url = format!("{}/api/internal/email/render", base.trim_end_matches('/'));
        // Storefront nedostupný = náhled aspoň textem (Studio nesmí spadnout).
        let plain = format!("<div style=\"font-family:sans-serif;white-space:pre-wrap\">{}</div>", text.replace('&', "&amp;").replace('<', "&lt;"));
        let html = match st.http.post(&url).bearer_auth(&secret).json(&json!({ "template": template, "data": data, "mark_copy": true })).timeout(std::time::Duration::from_secs(30)).send().await {
            Ok(res) if res.status().is_success() => res.json::<Value>().await.ok().and_then(|v| v.get("html").cloned()).filter(|h| h.is_string()).unwrap_or(json!(plain)),
            Ok(res) => {
                tracing::warn!("aktivity: náhled e-mailu {t}: storefront HTTP {}", res.status());
                json!(plain)
            }
            Err(e) => {
                tracing::warn!("aktivity: náhled e-mailu {t}: {e}");
                json!(plain)
            }
        };
        Ok(json!({ "subject": subject, "html": html }))
    }
    .await;
    match r { Ok(v) => ok(v), Err(e) => err(e) }
}
