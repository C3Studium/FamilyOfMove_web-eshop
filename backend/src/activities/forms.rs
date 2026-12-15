//! Formuláře spolku ve vzhledu značky: přihláška na kroužek, přihláška na tábor (s listem
//! účastníka a u příměstského tábora s prohlášením o odchodu), stvrzenka o úhradě, seznam dětí.
//!
//! Obsah vychází z papírových formulářů spolku (2026), vyplní se z údajů přihlášky. Stejné
//! skládání slouží třem cestám: přihláška z účtu (`act_registration`), přihláška bez účtu
//! (poptávka s `application`) a vzor / prázdný formulář k tisku ve Studiu (Dokumenty).
//!
//! Vstup je normalizovaný JSON (`Application`, viz `application_input`), výstup je vstup
//! vykreslovače `activity-doc` (storefront `lib/pdf/activity-doc.ts`).
//!
//! Znění souhlasů se nemění zpětně: nové znění = nová konstanta `FORM_VERSION`.

use chrono::{Datelike, Duration, NaiveDate};
use serde_json::{json, Value};

use super::docs::date_cs;
use super::money::date_range_cs;
use super::store::fmt_kc;

/// Verze znění formulářů (patička PDF).
pub const FORM_VERSION: &str = "2026-12";

fn s(v: &Value) -> String {
    match v { Value::String(x) => x.trim().to_string(), Value::Null => String::new(), Value::Bool(_) => String::new(), o => o.to_string() }
}

fn on(v: &Value) -> bool {
    v.as_bool().unwrap_or(false) || v == "yes" || v == "ano"
}

pub fn parse_date(v: &Value) -> Option<NaiveDate> {
    v.as_str().and_then(|x| NaiveDate::parse_from_str(&x[..x.len().min(10)], "%Y-%m-%d").ok())
}

/// ISO → „6. 7. 2026", jiný text nechá být.
fn d(v: &Value) -> String {
    parse_date(v).map(date_cs).unwrap_or_else(|| s(v))
}

fn field(label: &str, value: impl Into<String>) -> Value {
    json!({ "label": label, "value": value.into() })
}

// ── znění (z formulářů spolku) ───────────────────────────────────────────────

fn club_gdpr(org: &str) -> Vec<String> {
    vec![
        format!("Potvrzuji správnost údajů v přihlášce a na vyzvání je doložím. Dávám výslovný souhlas, aby {org} zpracovával osobní údaje z této přihlášky v souladu s nařízením Evropského parlamentu a Rady (EU) 2016/679 (GDPR). Správce je oprávněn zpracovávat osobní údaje prostřednictvím svých zpracovatelů; takto určení zpracovatelé již nepodléhají mému dalšímu souhlasu. Údaje se zpracovávají za účelem vedení evidence členské základny a souvisejících činností (např. žádosti o dotace, pojištění)."),
        "Správce předává osobní údaje těmto zpracovatelům: příslušnému okresnímu sdružení České unie sportu (SCS ČUS) a výkonnému výboru České unie sportu, z. s.".to_string(),
        "Souhlas uděluji do jeho odvolání. Beru na vědomí, že jej mohu kdykoli písemně odvolat a správce mé údaje do jednoho roku zlikviduje.".to_string(),
    ]
}

fn camp_gdpr(org: &str, address: &str, member: bool) -> Vec<String> {
    let mut v = vec![
        format!("Zákonní zástupci dítěte dávají souhlas správci, spolku {org}{}, aby zpracoval osobní údaje z přihlášky v souladu se zákonem č. 110/2019 Sb., o zpracování osobních údajů, a nařízením Evropského parlamentu a Rady (EU) 2016/679 (GDPR), přes určené zpracovatele (základní články sdružení a jejich nadřízené složky), a to pro organizování a zabezpečení zotavovací akce.", if address.is_empty() { String::new() } else { format!(" se sídlem {address}") }),
        "Berou na vědomí, že osobní údaje použije správce především pro spolupráci s orgány státní správy a samosprávy, hlavně pro bezproblémový provoz zotavovacích akcí. Souhlasí s archivací údajů podle archivační směrnice sdružení a s jejich skartací po uplynutí archivační doby.".to_string(),
        "Souhlasí s tím, že spolek a jeho organizační jednotky mohou pro vlastní potřebu (propagace apod.) používat zvukové, obrazové či jiné záznamy osob uvedených v části Dítě nebo záznamy jimi vytvořené, a že jim budou e-mailem chodit informace o akcích spolku. Souhlas mohou kdykoli písemně odvolat.".to_string(),
    ];
    if member {
        v.push(format!("Osobní údaje se zpracovávají také pro vedení evidence členské základny (žádosti o dotace, pojištění); správce je předává zpracovatelům České unie sportu, z. s. a SCS ČUS. Jako zákonný zástupce souhlasím se členstvím dítěte ve spolku {org}; stanovy jsou k nahlédnutí u předsedy spolku."));
    }
    v
}

const HEALTH_DECLARATION: &str = "Já, níže podepsaný(á), čestně prohlašuji, že uvedené údaje o zdravotním stavu dítěte jsou pravdivé a nezatajil(a) jsem nic, co by mohlo mít vliv na zdraví a vývoj dítěte. Jsem si vědom(a) právní zodpovědnosti za případné zatajení informací.";

const INFECTION_FREE: &str = "Prohlašuji, že ošetřující lékař nenařídil dítěti změnu režimu. Dítě nejeví známky akutního onemocnění (průjem, chřipka apod.) a okresní hygienik ani ošetřující lékař mu nenařídil karanténní opatření. Není mi známo, že by v posledních dvou týdnech přišlo do styku s osobami, které onemocněly přenosnou nemocí.";

const LAW_92F: &str = "Jsem si vědom(a) právních následků, které by mě postihly, kdyby toto prohlášení nebylo pravdivé, zejména toho, že bych se v takovém případě dopustil(a) přestupku podle § 92f odst. 5 písm. b) zákona č. 258/2000 Sb.";

// ── přihláška ────────────────────────────────────────────────────────────────

/// Přihláška (kroužek nebo tábor) z normalizovaných údajů.
///
/// `a`: `{ kind: "club"|"camp", no, created, terms_version, blank,
///   child: {name, born, address, city, zip, phone, insurer, swimmer, tshirt, health},
///   parent: {name, email, phone}, parents: [{name, phone, email}], contacts: [{name, rel, tel}],
///   club: {title, group, slots, venue, period, season, choice: "wed"|"thu"|"both"|null},
///   camp: {title, kind: "day"|"residential", from, to, place, daily_time, docs: [{label, done}], tiers: [..]},
///   pickup: {alone: bool|null, persons: [names]}, health: {allergies, medication, restrictions, diet, note},
///   consents: {photo, alone, share, terms, health_processing}, payments: [[no, za, vs, splatnost, částka]], note }`
pub fn application(org: &Value, st: &Value, a: &Value) -> Value {
    tidy(if a["kind"] == "camp" { camp_application(org, st, a) } else { club_application(org, st, a) })
}

/// „z.s.." → „z.s." (název spolku končí tečkou a stojí na konci věty).
fn tidy(v: Value) -> Value {
    match v {
        Value::String(x) => Value::String(x.replace("...", "\u{2026}").replace("..", ".").replace('\u{2026}', "...")),
        Value::Array(a) => Value::Array(a.into_iter().map(tidy).collect()),
        Value::Object(o) => Value::Object(o.into_iter().map(|(k, v)| (k, tidy(v))).collect()),
        o => o,
    }
}

fn account_text(st: &Value) -> String {
    let acc = s(&st["bank_account"]);
    if acc.is_empty() { "na účet spolku".into() } else { format!("na účet {acc}") }
}

fn payments_block(blocks: &mut Vec<Value>, st: &Value, a: &Value) {
    let rows = a["payments"].as_array().cloned().unwrap_or_default();
    if rows.is_empty() {
        return;
    }
    blocks.push(json!({ "type": "heading", "text": "Platba" }));
    blocks.push(json!({ "type": "table", "columns": [{ "label": "Předpis", "weight": 2 }, { "label": "Za", "weight": 4 }, { "label": "VS", "weight": 2 }, { "label": "Splatnost", "weight": 2 }, { "label": "Částka", "weight": 2, "align": "right" }], "rows": rows }));
    blocks.push(json!({ "type": "text", "text": format!("Platit {} · variabilní symbol podle předpisu.", account_text(st)), "muted": true }));
}

fn footer(a: &Value) -> String {
    let tv = s(&a["terms_version"]);
    format!("Znění formuláře {FORM_VERSION}{}", if tv.is_empty() { String::new() } else { format!(" · podmínky {tv}") })
}

fn club_application(org: &Value, st: &Value, a: &Value) -> Value {
    let org_name = s(&org["name"]);
    let blank = on(&a["blank"]);
    let ch = &a["child"];
    let p = &a["parent"];
    let c = &a["club"];
    let choice = s(&c["choice"]);
    let mut blocks = vec![
        json!({ "type": "heading", "text": "Dítě" }),
        json!({ "type": "fields", "columns": 2, "lines": true, "items": [
            field("Jméno a příjmení", s(&ch["name"])), field("Datum narození", d(&ch["born"])),
            field("Rodné číslo (doplňte ručně)", ""), field("Zdravotní pojišťovna", s(&ch["insurer"])),
            field("Adresa bydliště", [s(&ch["address"]), s(&ch["zip"]), s(&ch["city"])].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(", ")),
            field("Telefon na dítě", s(&ch["phone"])) ] }),
        json!({ "type": "heading", "text": "Zákonný zástupce" }),
        json!({ "type": "fields", "columns": 3, "lines": true, "items": [field("Jméno a příjmení", s(&p["name"])), field("Telefon", s(&p["phone"])), field("E-mail", s(&p["email"]))] }),
        json!({ "type": "heading", "text": "Volba tréninků" }),
        json!({ "type": "choices", "items": [
            { "label": "1× týdně, středa", "on": choice == "wed" }, { "label": "1× týdně, čtvrtek", "on": choice == "thu" }, { "label": "2× týdně", "on": choice == "both" } ],
            "note": "Den i čas jde během roku změnit — s účtem sami v účtu na webu, bez účtu zprávou nebo telefonem." }),
    ];
    if !blank {
        blocks.push(json!({ "type": "fields", "columns": 2, "items": [
            field("Skupina", s(&c["group"])), field("Čas tréninků", s(&c["slots"])), field("Místo", s(&c["venue"])), field("Období", s(&c["period"])) ] }));
    }
    let cons = &a["consents"];
    blocks.push(json!({ "type": "heading", "text": "Zdraví" }));
    blocks.push(json!({ "type": "fields", "columns": 1, "lines": true, "items": [field("Zdravotní omezení, alergie, léky — co má trenér vědět", s(&ch["health"]))] }));
    blocks.push(json!({ "type": "legal", "title": "Čestné prohlášení o zdravotní způsobilosti", "paragraphs": [HEALTH_DECLARATION] }));
    blocks.push(json!({ "type": "heading", "text": "Souhlasy" }));
    blocks.push(json!({ "type": "legal", "title": "Zpracování osobních údajů", "paragraphs": club_gdpr(&org_name) }));
    blocks.push(json!({ "type": "choices", "label": "Fotografování — pořizování a zveřejnění fotografií dítěte pro dokumentaci činnosti spolku (čl. 6 odst. 1 písm. a) GDPR)",
        "items": [{ "label": "Souhlasím", "on": !blank && on(&cons["photo"]) }, { "label": "Nesouhlasím", "on": !blank && !on(&cons["photo"]) }] }));
    blocks.push(json!({ "type": "choices", "label": "Cesta z tréninku",
        "items": [{ "label": "Odchází samo", "on": !blank && on(&cons["alone"]) }, { "label": "Vyzvedává rodič nebo pověřená osoba", "on": !blank && !on(&cons["alone"]) }] }));
    blocks.push(json!({ "type": "notice", "text": format!("Jako zákonný zástupce souhlasím se členstvím dítěte ve spolku {org_name}. Stanovy spolku jsou k nahlédnutí u předsedy spolku{}.", if s(&st["org_email"]).is_empty() { String::new() } else { format!(" ({})", s(&st["org_email"])) }) }));
    blocks.push(json!({ "type": "legal", "title": "Platba a docházka", "paragraphs": [format!(
        "Souhlasím se stanovenou částkou na náklady kroužku a včas ji uhradím {} spolku {org_name}. Prohlašuji, že budu dítě pravidelně posílat do kroužku a nepřítomnost včas omluvím u lektora. Za cestu dítěte na trénink a zpět přebírám plnou zodpovědnost.", account_text(st))] }));
    payments_block(&mut blocks, st, a);
    if !s(&a["note"]).is_empty() {
        blocks.push(json!({ "type": "text", "text": format!("Poznámka: {}", s(&a["note"])), "muted": true }));
    }
    blocks.push(json!({ "type": "signatures", "items": [{ "label": "Datum", "value": if blank { String::new() } else { d(&a["created"]) } }, { "label": "Podpis zákonného zástupce", "name": s(&p["name"]) }] }));
    let title = if s(&c["title"]).is_empty() { "Kroužek parkouru".to_string() } else { s(&c["title"]) };
    let mut sub = Vec::new();
    if !blank {
        sub.push([s(&c["group"]), if s(&c["season"]).is_empty() { String::new() } else { format!("sezóna {}", s(&c["season"])) }].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · "));
        if !s(&a["created"]).is_empty() { sub.push(format!("Přihlášeno {}", d(&a["created"]))); }
    }
    json!({ "org": org, "number": a["no"], "kicker": "Závazná přihláška na kroužek", "title": title, "subtitle": sub, "blocks": blocks, "footer": footer(a) })
}

/// „16:00" z „8:00–16:00".
fn end_time(daily: &str) -> String {
    daily.rsplit(['–', '-']).next().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).unwrap_or_else(|| "konec programu".into())
}

fn camp_application(org: &Value, st: &Value, a: &Value) -> Value {
    let org_name = s(&org["name"]);
    let blank = on(&a["blank"]);
    let ch = &a["child"];
    let p = &a["parent"];
    let c = &a["camp"];
    let day = c["kind"] == "day";
    let from = parse_date(&c["from"]);
    let to = parse_date(&c["to"]);
    let range = match (from, to) { (Some(f), Some(t)) => date_range_cs(f, t), _ => String::new() };
    let place = s(&c["place"]);
    let held = [if range.is_empty() { String::new() } else { format!("Pořádaný {range}") }, place.clone()].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ");
    let h = &a["health"];

    let mut blocks = vec![
        json!({ "type": "heading", "text": "Provozovatel" }),
        json!({ "type": "fields", "columns": 3, "items": [field("Název", org_name.clone()), field("IČO", s(&st["org_ico"])), field("Sídlo", s(&st["org_address"]))] }),
        json!({ "type": "legal", "title": "Poučení", "paragraphs": camp_gdpr(&org_name, &s(&st["org_address"]), !day) }),
        json!({ "type": "heading", "text": "Dítě" }),
        json!({ "type": "fields", "columns": 2, "lines": true, "items": [
            field("Jméno a příjmení", s(&ch["name"])), field("Datum narození", d(&ch["born"])),
            field("Ulice bydliště", s(&ch["address"])), field("Město a PSČ", [s(&ch["city"]), s(&ch["zip"])].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ")),
            field("E-mail rodiče", s(&p["email"])), field("Zdravotní pojišťovna", s(&ch["insurer"])),
            field("Plavec", if blank { String::new() } else { s(&ch["swimmer"]) }), field("Velikost trička", s(&ch["tshirt"])) ] }),
        json!({ "type": "heading", "text": "Rodiče a kontakty" }),
    ];
    let mut people: Vec<Value> = a["parents"].as_array().cloned().unwrap_or_default().iter().filter(|x| !s(&x["name"]).is_empty()).map(|x| json!([s(&x["name"]), "rodič", s(&x["phone"]), s(&x["email"])])).collect();
    people.extend(a["contacts"].as_array().cloned().unwrap_or_default().iter().filter(|x| !s(&x["name"]).is_empty()).map(|x| json!([s(&x["name"]), s(&x["rel"]), s(&x["tel"]), ""])));
    if people.is_empty() && !s(&p["name"]).is_empty() {
        people.push(json!([s(&p["name"]), "rodič", s(&p["phone"]), s(&p["email"])]));
    }
    blocks.push(json!({ "type": "table", "row_height": 22, "fill_to": if blank { 3 } else { 0 }, "columns": [{ "label": "Jméno", "weight": 3 }, { "label": "Vztah", "weight": 1.5 }, { "label": "Telefon", "weight": 2 }, { "label": "E-mail", "weight": 3 }], "rows": people }));
    blocks.push(json!({ "type": "heading", "text": "Zdraví" }));
    blocks.push(json!({ "type": "fields", "columns": 2, "lines": true, "items": [
        field("Alergie", s(&h["allergies"])), field("Léky (dávkování)", s(&h["medication"])),
        field("Omezení", s(&h["restrictions"])), field("Strava", s(&h["diet"])) ] }));
    let docs: Vec<Value> = c["docs"].as_array().cloned().unwrap_or_default();
    if !docs.is_empty() {
        blocks.push(json!({ "type": "heading", "text": "S sebou na tábor" }));
        blocks.push(json!({ "type": "checklist", "items": docs }));
    }
    let tiers: Vec<String> = c["tiers"].as_array().cloned().unwrap_or_default().iter().map(s).filter(|x| !x.is_empty()).collect();
    if !tiers.is_empty() {
        blocks.push(json!({ "type": "text", "text": format!("Storno podmínky: {}.", tiers.join("; ")), "muted": true }));
    }
    payments_block(&mut blocks, st, a);
    blocks.push(json!({ "type": "choices", "label": "Fotografie z tábora", "items": [{ "label": "Souhlasím se zveřejněním", "on": !blank && on(&a["consents"]["photo"]) }, { "label": "Nesouhlasím", "on": !blank && !on(&a["consents"]["photo"]) }] }));
    blocks.push(json!({ "type": "notice", "text": format!("Přihlašuji své dítě na tábor a svým podpisem souhlasím s podmínkami a táborovým řádem{}.", if day { "" } else { " zotavovací akce" }) }));
    blocks.push(json!({ "type": "signatures", "items": [{ "label": "V (místo)" }, { "label": "Dne", "value": if blank { String::new() } else { d(&a["created"]) } }, { "label": "Podpis zákonného zástupce", "name": s(&p["name"]) }] }));

    // List účastníka — podepisuje se až těsně před odjezdem.
    let eve = from.map(|f| date_cs(f - Duration::days(1))).unwrap_or_default();
    blocks.push(json!({ "type": "page", "kicker": "Odevzdává se při nástupu", "title": "List účastníka tábora", "subtitle": [held.clone()] }));
    blocks.push(json!({ "type": "fields", "columns": 2, "lines": true, "items": [field("Jméno a příjmení dítěte", s(&ch["name"])), field("Rodné číslo (doplňte ručně)", "")] }));
    blocks.push(json!({ "type": "heading", "text": "Prohlášení rodiče, popř. zákonného zástupce" }));
    blocks.push(json!({ "type": "text", "text": INFECTION_FREE }));
    blocks.push(json!({ "type": "text", "text": format!("Dítě je schopno zúčastnit se tábora konaného {}{}.", if range.is_empty() { "v uvedeném termínu".to_string() } else { range.clone() }, if place.is_empty() { String::new() } else { format!(", {place}") }) }));
    blocks.push(json!({ "type": "notice", "text": LAW_92F }));
    blocks.push(json!({ "type": "heading", "text": "Spojení na rodiče po dobu tábora" }));
    let reach: Vec<Value> = a["parents"].as_array().cloned().unwrap_or_default().iter().chain(a["contacts"].as_array().cloned().unwrap_or_default().iter())
        .filter(|x| !s(&x["name"]).is_empty()).take(2).enumerate()
        .map(|(i, x)| json!([format!("{}.", i + 1), s(&x["name"]), if s(&x["phone"]).is_empty() { s(&x["tel"]) } else { s(&x["phone"]) }])).collect();
    blocks.push(json!({ "type": "table", "row_height": 24, "fill_to": 2, "columns": [{ "label": "", "weight": 0.5 }, { "label": "Příjmení a jméno", "weight": 5 }, { "label": "Mobil", "weight": 3 }], "rows": reach }));
    blocks.push(json!({ "type": "fields", "columns": 1, "lines": true, "items": [
        field("U svého dítěte upozorňuji na", [s(&h["restrictions"]), s(&h["note"])].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ")),
        field("Alergie na", s(&h["allergies"])), field("Používá léky (dávkování)", s(&h["medication"])),
        field("Zdravotní pojišťovna (průkaz / kopii přikládám)", s(&ch["insurer"])) ] }));
    blocks.push(json!({ "type": "text", "text": "Prohlášení podepište nejdříve den před nástupem — se starším datem neplatí.", "muted": true }));
    blocks.push(json!({ "type": "signatures", "items": [{ "label": "V (místo)" }, { "label": "Dne", "value": eve }, { "label": "Podpis zákonného zástupce", "name": s(&p["name"]) }] }));

    if day {
        let pk = &a["pickup"];
        let persons: Vec<String> = pk["persons"].as_array().cloned().unwrap_or_default().iter().map(|x| if x.is_object() { s(&x["name"]) } else { s(x) }).filter(|x| !x.is_empty()).collect();
        let alone = pk["alone"].as_bool();
        let year = parse_date(&ch["born"]).map(|b| b.year().to_string()).unwrap_or_default();
        blocks.push(json!({ "type": "page", "kicker": "Pro hlavního vedoucího", "title": "Prohlášení rodičů o odchodu dítěte", "subtitle": [held] }));
        blocks.push(json!({ "type": "fields", "columns": 2, "lines": true, "items": [field("Syn / dcera", s(&ch["name"])), field("Rok narození", year)] }));
        blocks.push(json!({ "type": "text", "text": format!("Pro hlavního vedoucího tábora {} tímto potvrzuji, že moje dítě bude po skončení programu ({}) odcházet domů:", s(&c["title"]), end_time(&s(&c["daily_time"]))) }));
        blocks.push(json!({ "type": "choices", "items": [
            { "label": "samostatně", "on": !blank && alone == Some(true) },
            { "label": "s doprovodem zákonného zástupce", "on": !blank && alone == Some(false) && persons.is_empty() },
            { "label": "s pověřenou osobou", "on": !blank && !persons.is_empty() } ] }));
        blocks.push(json!({ "type": "fields", "columns": 1, "lines": true, "items": [field("Jméno pověřené osoby", persons.join(", "))] }));
        blocks.push(json!({ "type": "signatures", "items": [{ "label": "V (místo)" }, { "label": "Dne", "value": if blank { String::new() } else { d(&a["created"]) } }, { "label": "Podpis", "name": s(&p["name"]) }] }));
    }

    let mut sub = vec![held_line(&range, &place, &s(&c["daily_time"]))];
    if !blank && !s(&a["created"]).is_empty() {
        sub.push(format!("Přihlášeno {}", d(&a["created"])));
    }
    json!({ "org": org, "number": a["no"], "kicker": if day { "Závazná přihláška na příměstský tábor" } else { "Závazná přihláška na tábor" }, "title": s(&c["title"]), "subtitle": sub, "blocks": blocks, "footer": footer(a) })
}

fn held_line(range: &str, place: &str, time: &str) -> String {
    [if range.is_empty() { String::new() } else { format!("Pořádaný {range}") }, place.to_string(), time.to_string()].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" · ")
}

// ── stvrzenka ────────────────────────────────────────────────────────────────

/// `r`: `{ no, date, amount_minor, from, method, purpose, ref }`.
pub fn receipt(org: &Value, st: &Value, r: &Value) -> Value {
    tidy(receipt_raw(org, st, r))
}

fn receipt_raw(org: &Value, st: &Value, r: &Value) -> Value {
    let vat = if s(&st["vat_note"]).is_empty() { "Nejsme plátci DPH.".to_string() } else { s(&st["vat_note"]) };
    let signer = if s(&st["signer_role"]).is_empty() { "Vydal — za spolek".to_string() } else { format!("Vydal — {}", s(&st["signer_role"])) };
    json!({
        "org": org,
        "number": r["no"],
        "kicker": "Doklad o přijetí platby",
        "title": "Stvrzenka o úhradě",
        "subtitle": [format!("ze dne {}", d(&r["date"]))],
        "blocks": [
            { "type": "amount", "label": "Celková částka", "value": fmt_kc(r["amount_minor"].as_i64().unwrap_or(0)), "note": vat },
            { "type": "fields", "columns": 2, "items": [field("Přijato od", s(&r["from"])), field("Způsob", s(&r["method"]))] },
            { "type": "fields", "columns": 1, "items": [field("Účel platby", s(&r["purpose"])), field("Předpis / variabilní symbol", s(&r["ref"]))] },
            { "type": "signatures", "items": [{ "label": signer, "name": st["signer_name"] }, { "label": "Razítko" }] }
        ],
    })
}

// ── seznam dětí ──────────────────────────────────────────────────────────────

/// `rows`: `[{ child, born, parent_first, parent_last, address, city, zip, email, phone, item, cost, paid, form }]`.
pub fn roster(org: &Value, title: &str, subtitle: Vec<String>, rows: &[Value]) -> Value {
    let trs: Vec<Value> = rows
        .iter()
        .enumerate()
        .map(|(i, r)| json!([format!("{}.", i + 1), { "text": s(&r["child"]), "bold": true }, d(&r["born"]), s(&r["parent_first"]), s(&r["parent_last"]), s(&r["address"]), s(&r["city"]), s(&r["zip"]), s(&r["email"]), s(&r["phone"]), s(&r["item"]), s(&r["cost"]),
            if on(&r["paid"]) { "P" } else { "" }, if on(&r["form"]) { "P" } else { "" }]))
        .collect();
    json!({
        "orientation": "landscape",
        "org": org,
        "kicker": "Seznam dětí",
        "title": title,
        "subtitle": subtitle,
        "blocks": [{ "type": "table", "zebra": true, "fill_to": 30, "row_height": 15, "size": 7.4,
            "columns": [{ "label": "", "weight": 0.6 }, { "label": "Jméno dítěte", "weight": 3.2 }, { "label": "Datum nar.", "weight": 1.8 }, { "label": "Jméno rodiče", "weight": 1.8 }, { "label": "Příjmení rodiče", "weight": 2 },
                        { "label": "Adresa", "weight": 2.6 }, { "label": "Město", "weight": 1.8 }, { "label": "PSČ", "weight": 1 }, { "label": "E-mail", "weight": 3.2 }, { "label": "Telefon", "weight": 1.9 },
                        { "label": "Položka", "weight": 1.6 }, { "label": "Cena", "weight": 1.6, "align": "right" }, { "label": "Zapl.", "weight": 1, "mark": true }, { "label": "Přihl.", "weight": 1.1, "mark": true }],
            "rows": trs }],
        "legend": "Zapl. = předpis uhrazen celý · Přihl. = potvrzená přihláška ve spolku. Prázdné řádky na ruční doplnění.",
    })
}

// ── vzory pro Studio (Dokumenty) ─────────────────────────────────────────────

/// Šablony dokumentů, které Studio ukáže v Dokumentech.
pub fn templates() -> Value {
    json!([
        { "kind": "club_application", "title": "Přihláška na kroužek", "description": "Závazná přihláška s volbou tréninků, souhlasy (GDPR, ČUS, fotky), čestným prohlášením o zdraví a platebními údaji.", "audience": "rodič", "filled_by": "auto" },
        { "kind": "camp_application", "title": "Přihláška na pobytový tábor", "description": "Část A provozovatel + poučení, část B dítě, kontakty, zdraví; druhá strana list účastníka s prohlášením o bezinfekčnosti.", "audience": "rodič", "filled_by": "auto" },
        { "kind": "daycamp_application", "title": "Přihláška na příměstský tábor", "description": "Jako pobytový tábor a navíc prohlášení rodičů o odchodu dítěte (samo / s rodičem / s pověřenou osobou).", "audience": "rodič", "filled_by": "auto" },
        { "kind": "receipt", "title": "Stvrzenka o úhradě", "description": "Doklad o přijetí platby za kroužek nebo tábor — částka, od koho, účel, „Nejsme plátci DPH“.", "audience": "rodič", "filled_by": "auto" },
        { "kind": "insurance_confirmation", "title": "Potvrzení pro pojišťovnu", "description": "Potvrzení o úhradě pohybové aktivity dítěte pro příspěvek zdravotní pojišťovny.", "audience": "rodič", "filled_by": "auto" },
        { "kind": "roster", "title": "Seznam dětí", "description": "Seznam skupiny s kontakty rodičů, položkou, cenou a stavem platby a přihlášky.", "audience": "spolek", "filled_by": "auto" },
        { "kind": "attendance", "title": "Prezenční listina", "description": "Docházka skupiny po týdnech — přítomen, nepřítomen, omluven.", "audience": "spolek", "filled_by": "auto" }
    ])
}

/// Ukázková přihláška (vzor s daty) nebo prázdná k tisku.
pub fn demo_application(kind: &str, blank: bool) -> Value {
    if blank {
        let camp = kind != "club_application";
        return json!({
            "kind": if camp { "camp" } else { "club" }, "blank": true, "no": null,
            "camp": { "title": if kind == "daycamp_application" { "Příměstský tábor" } else { "Letní tábor" }, "kind": if kind == "daycamp_application" { "day" } else { "residential" } },
            "child": {}, "parent": {}, "parents": [], "contacts": [], "health": {}, "consents": {}, "pickup": {}
        });
    }
    let base = json!({
        "no": "PK-2026-0042", "created": "2026-08-31", "terms_version": "2026-08",
        "child": { "name": "Štěpán Marek", "born": "2016-04-12", "address": "Chrastiny 55", "city": "Dolní Novosedly", "zip": "397 01", "phone": "", "insurer": "111 · VZP", "swimmer": "ano", "tshirt": "146", "health": "Astma — inhalátor má v batohu." },
        "parent": { "name": "Jana Marková", "email": "jana.markova@example.cz", "phone": "+420 777 123 456" },
        "parents": [{ "name": "Jana Marková", "phone": "+420 777 123 456", "email": "jana.markova@example.cz" }, { "name": "Petr Marek", "phone": "+420 603 987 654", "email": "" }],
        "contacts": [], "consents": { "photo": true, "alone": false, "share": true, "terms": true },
        "health": { "allergies": "pyl (sezónně)", "medication": "Ventolin dle potřeby", "restrictions": "astma — při námaze pauza", "diet": "bez omezení", "note": "" },
        "pickup": { "alone": false, "persons": ["Marie Marková (babička)"] },
    });
    let mut a = base;
    match kind {
        "club_application" => {
            a["kind"] = json!("club");
            a["club"] = json!({ "title": "Parkour Písek", "group": "Středa 16:00", "slots": "středa 16:00–17:00", "venue": "Sokolovna Písek", "period": "1. pololetí", "season": "2026/27", "choice": "wed" });
            a["payments"] = json!([["PK-2026-0042-1", "Kroužek parkour — 1. pololetí", "2026042", "14. 9. 2026", { "text": "2 000 Kč", "bold": true }]]);
        }
        k => {
            let day = k == "daycamp_application";
            a["kind"] = json!("camp");
            a["no"] = json!(if day { "TP-2026-0007" } else { "TS-2026-0019" });
            a["created"] = json!(if day { "2026-04-14" } else { "2026-03-02" });
            a["camp"] = if day {
                json!({ "title": "Příměstský parkour tábor Písek", "kind": "day", "from": "2026-07-06", "to": "2026-07-10", "place": "Písek, Sokolovna", "daily_time": "8:00–16:00",
                        "docs": [{ "label": "Kopie kartičky pojišťovny", "done": true }, { "label": "Sportovní obuv do haly", "done": false }], "tiers": ["30 a méně dní před začátkem: 50 % ceny", "7 a méně dní: 100 % ceny"] })
            } else {
                json!({ "title": "Parkour camp Štědronín 2026", "kind": "residential", "from": "2026-07-18", "to": "2026-07-25", "place": "Štědronín", "daily_time": "",
                        "docs": [{ "label": "Kopie kartičky pojišťovny", "done": true }, { "label": "List účastníka podepsaný den před odjezdem", "done": false }, { "label": "Posudek o zdravotní způsobilosti", "done": true }], "tiers": ["30 a méně dní před začátkem: 50 % ceny", "7 a méně dní: 100 % ceny"] })
            };
            a["payments"] = json!([["TS-2026-0019-1", "Záloha tábora", "2026119", "15. 3. 2026", { "text": "2 000 Kč", "bold": true }], ["TS-2026-0019-2", "Doplatek tábora", "2026120", "15. 6. 2026", { "text": "4 900 Kč", "bold": true }]]);
        }
    }
    a
}

pub fn demo_receipt() -> Value {
    json!({ "no": "ST-2026-0118", "date": "2026-08-31", "amount_minor": 200000, "from": "Jana Marková", "method": "převodem",
            "purpose": "Poplatek za pohybový kroužek — parkour na 1. pololetí (Štěpán Marek, bydlištěm Chrastiny 55, 397 01 Dolní Novosedly)", "ref": "PK-2026-0042-1 / VS 2026042" })
}

pub fn demo_roster(blank: bool) -> Vec<Value> {
    if blank {
        return vec![];
    }
    vec![
        json!({ "child": "Štěpán Marek", "born": "2016-04-12", "parent_first": "Jana", "parent_last": "Marková", "address": "Chrastiny 55", "city": "Dolní Novosedly", "zip": "39701", "email": "jana.markova@example.cz", "phone": "777 123 456", "item": "1. pololetí", "cost": "2 000 Kč", "paid": true, "form": true }),
        json!({ "child": "Ema Novotná", "born": "2015-11-02", "parent_first": "Lucie", "parent_last": "Novotná", "address": "Budějovická 12", "city": "Písek", "zip": "39701", "email": "lucie.n@example.cz", "phone": "604 222 333", "item": "celý rok", "cost": "3 800 Kč", "paid": true, "form": true }),
        json!({ "child": "Tobiáš Kříž", "born": "2017-02-20", "parent_first": "Martin", "parent_last": "Kříž", "address": "Nábřeží 1. máje 8", "city": "Písek", "zip": "39701", "email": "kriz.m@example.cz", "phone": "731 444 555", "item": "1. pololetí", "cost": "2 000 Kč", "paid": false, "form": true }),
        json!({ "child": "Adéla Šimková", "born": "2014-06-09", "parent_first": "Petra", "parent_last": "Šimková", "address": "Topělecká 3", "city": "Putim", "zip": "39701", "email": "simkova@example.cz", "phone": "608 999 111", "item": "1. pololetí", "cost": "2 000 Kč", "paid": false, "form": false }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn end_time_from_daily() {
        assert_eq!(end_time("8:00–16:00"), "16:00");
        assert_eq!(end_time(""), "konec programu");
    }

    #[test]
    fn daycamp_has_three_pages() {
        let org = json!({ "name": "Family of move, z.s.", "lines": [] });
        let v = application(&org, &json!({}), &demo_application("daycamp_application", false));
        let pages = v["blocks"].as_array().unwrap().iter().filter(|b| b["type"] == "page").count();
        assert_eq!(pages, 2);
        let stay = application(&org, &json!({}), &demo_application("camp_application", false));
        assert_eq!(stay["blocks"].as_array().unwrap().iter().filter(|b| b["type"] == "page").count(), 1);
    }

    #[test]
    fn blank_club_has_no_ticks() {
        let org = json!({ "name": "Family of move, z.s." });
        let v = application(&org, &json!({}), &demo_application("club_application", true));
        let ticked = v["blocks"].as_array().unwrap().iter().filter(|b| b["type"] == "choices").flat_map(|b| b["items"].as_array().cloned().unwrap()).filter(|i| i["on"] == true).count();
        assert_eq!(ticked, 0);
    }
}
