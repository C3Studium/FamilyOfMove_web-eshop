//! `GET/POST /admin/merchant-orders/:id/label` — štítek České pošty pro widget na detailu
//! objednávky (`api/admin/merchant-orders/[orderId]/label/route.ts`).
//!
//! GET: kam zásilka jede (výdejna Balíkovny podle manuálu ČP), co widget předvyplní
//! (velikost podle výrobků, váha, křehké, počet balíků), uložený štítek z metadat a štítek
//! z expedice (`fulfillment.data.label_pdf_base64`, podací číslo). Bez přístupů ČP věta
//! „čekáme na přístupy“ se seznamem položek. Vícekusová zásilka: PDF rozdělené po
//! stránkách (`labelPerParcel`) kreslí storefront stejným kódem pdf-lib
//! (`document: "label-parcel"`, stránka po stránce).
//!
//! POST bez kompletních přístupů (šest `BALIKOVNA_API_*`) jen větou; s nimi celé
//! „Vygenerovat štítek“ (`generateCpLabelWorkflow`): volby widgetu do metadat, zámek,
//! brána A2, razítko dobírky, expedice s podáním u ČP přes nAPI (`order_engine::carriers`,
//! nevratné — jen testovací host / mock), kopie PDF do úložiště, metadata, sledování
//! zásilky, upozornění majitelce. `?test=1` = zkušební výdejna `cp_test_zip`.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    Extension,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use base64::Engine;
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::products::raw;
use crate::{
    auth::context::AuthContext,
    error::{ApiError, ApiResult},
    provoz::customer_email::{is_service_line, line_quantity_of, to_number},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/merchant-orders/{id}/label", get(get_label).post(post_label))
}

fn env_set(k: &str) -> bool {
    std::env::var(k).map(|v| !v.is_empty()).unwrap_or(false)
}

/// `cpCredentialsReady`: všech šest údajů.
fn credentials_ready() -> bool {
    ["BALIKOVNA_API_URL", "BALIKOVNA_API_TOKEN", "BALIKOVNA_API_SECRET", "BALIKOVNA_API_CUSTOMER_ID", "BALIKOVNA_API_POST_CODE", "BALIKOVNA_API_LOCATION_NUMBER"]
        .iter()
        .all(|k| env_set(k))
}

const FIELDS: &[&str] = &["id", "metadata", "items.*", "shipping_methods.*", "fulfillments.*", "fulfillments.labels.*"];

fn meta_str(order: &Value, k: &str) -> Option<String> {
    order.get("metadata").and_then(|m| m.get(k)).and_then(Value::as_str).map(str::to_string)
}

fn meta_nonempty(order: &Value, k: &str) -> Value {
    meta_str(order, k).filter(|s| !s.is_empty()).map(Value::String).unwrap_or(Value::Null)
}

/// `velikostPodleTrid` + `parcelDefaultsFor`.
fn parcel_defaults(items: &[Value], balikovna: bool, fragile: bool) -> Value {
    let goods: Vec<&Value> = items
        .iter()
        .filter(|i| {
            let m = i.get("metadata");
            !is_service_line(i)
                && !crate::cart::project::truthy_js(m.and_then(|m| m.get("packaging_fee")).unwrap_or(&Value::Null))
                && !crate::cart::project::truthy_js(m.and_then(|m| m.get("dobirka_fee")).unwrap_or(&Value::Null))
        })
        .collect();
    let classes: Vec<String> = goods.iter().map(|i| i.get("metadata").and_then(|m| m.get("ship_class")).map(crate::body::js_string).unwrap_or_default()).collect();
    let grams: f64 = goods.iter().map(|i| to_number(i.get("metadata").and_then(|m| m.get("ship_weight_g"))) * line_quantity_of(i)).sum();
    json!({
        "weight_kg": if grams > 0.0 { json!(crate::db::num_json(grams.round() / 1000.0)) } else { Value::Null },
        "fragile": fragile && !balikovna,
        "size": if classes.iter().any(|c| c == "velke") { "M" } else { "S" },
        "packages": 1,
        "max_packages": if balikovna { 1 } else { 5 },
    })
}

async fn get_label(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let r: ApiResult<Option<Value>> = async {
        let order = crate::checkout::graph::order(&state.db, &id, FIELDS).await.map_err(ApiError::Other)?.map(Value::Object);
        let methods: Vec<serde_json::Map<String, Value>> = order.as_ref().and_then(|o| o.get("shipping_methods")).and_then(Value::as_array).map(|a| a.iter().filter_map(|m| m.as_object().cloned()).collect()).unwrap_or_default();
        let via_balikovna = methods.iter().any(crate::checkout::project::is_balikovna_pickup);
        let empty = Value::Null;
        let o = order.as_ref().unwrap_or(&empty);
        let zip = meta_str(o, "balikovna_point_zip");
        let name = meta_str(o, "balikovna_point_name");
        let destination = if via_balikovna {
            json!({
                "type": "balikovna", "zip": zip, "name": name, "address": meta_str(o, "balikovna_point_address"),
                "address_line": match (&zip, &name) { (Some(z), Some(n)) if !z.is_empty() && !n.is_empty() => json!(format!("BALÍKOVNA, {z} {n}")), _ => Value::Null },
            })
        } else {
            Value::Null
        };
        let mut warnings: Vec<&str> = Vec::new();
        if via_balikovna && (zip.as_deref().unwrap_or("").is_empty() || name.as_deref().unwrap_or("").is_empty()) {
            warnings.push("Objednávka jede do Balíkovny, ale nemá uložené výdejní místo — bez něj štítek nepůjde vystavit. Zkontrolujte, že zákazník místo vybral (metadata objednávky).");
        }
        let items: Vec<Value> = o.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
        let fragile = methods.iter().any(|m| m.get("data").and_then(|d| d.get("fragile")) == Some(&Value::Bool(true)));
        let ctx = json!({
            "parcel_defaults": parcel_defaults(&items, via_balikovna, fragile),
            "destination": destination,
            "warnings": warnings,
            "credentials_ready": credentials_ready(),
            "label_url": meta_nonempty(o, "cp_label_url"),
            "filename": meta_nonempty(o, "cp_label_filename"),
            "generated_at": meta_nonempty(o, "cp_label_generated_at"),
        });
        let with = |body: Value| -> Value {
            let mut b = body.as_object().cloned().unwrap_or_default();
            for (k, v) in ctx.as_object().cloned().unwrap_or_default() {
                b.insert(k, v);
            }
            Value::Object(b)
        };
        let parcel = match crate::store::orders::access::single_param(&raw.query(), "parcel") {
            Some("stock") => "stock",
            Some("zakazka") => "zakazka",
            _ => "all",
        };
        let is_commission = |i: &Value| crate::cart::project::truthy_js(i.get("metadata").and_then(|m| m.get("made_to_order")).unwrap_or(&Value::Null));
        let parcel_items: Vec<&Value> = items.iter().filter(|i| parcel == "all" || (parcel == "zakazka") == is_commission(i)).collect();
        if order.is_none() {
            return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
        }
        if parcel != "all" && parcel_items.is_empty() {
            let reason = if parcel == "zakazka" {
                "V objednávce žádná zakázka není — stačí jeden lístek."
            } else {
                "V objednávce nejsou skladové položky — stačí jeden lístek."
            };
            return Ok(Some(with(json!({ "available": false, "reason": reason, "labels": [] }))));
        }
        if !env_set("BALIKOVNA_API_TOKEN") || !env_set("BALIKOVNA_API_SECRET") {
            let mut b = with(json!({
                "available": false,
                "reason": "Podací lístek zatím nejde vytvořit — čekáme na přístupy k České poště (B2B účet). Jakmile budou, tlačítko začne fungovat samo.",
                "labels": [],
            }));
            b["parcel"] = json!(parcel);
            b["items"] = json!(parcel_items.iter().map(|i| json!({ "title": i.get("title"), "quantity": crate::db::num_json(line_quantity_of(i)) })).collect::<Vec<_>>());
            return Ok(Some(b));
        }
        // Plnění se štítkem, jinak první se zbožím.
        let live: Vec<&Value> = o
            .get("fulfillments")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|f| f.get("canceled_at").is_none_or(Value::is_null) && f.get("requires_shipping") != Some(&Value::Bool(false)))
            .collect();
        let pdf_of = |f: &Value| f.get("data").and_then(|d| d.get("label_pdf_base64")).and_then(Value::as_str).map(str::to_string);
        let Some(f) = live.iter().find(|f| pdf_of(f).is_some()).or(live.first()).copied() else {
            return Ok(Some(with(json!({ "available": false, "labels": [] }))));
        };
        let pdf = pdf_of(f).filter(|p| !p.is_empty());
        let mut labels: Vec<Value> = f
            .get("labels")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|l| l.get("url").and_then(Value::as_str).is_some_and(|u| !u.is_empty()) || pdf.is_some())
            .enumerate()
            .map(|(i, l)| json!({ "url": l.get("url").and_then(Value::as_str).unwrap_or(""), "tracking_number": l.get("tracking_number").cloned().unwrap_or(Value::Null), "pdf_base64": if i == 0 { json!(pdf) } else { Value::Null } }))
            .collect();
        // Dřívější odeslání smazala řádky štítků (viz `create_shipment`), PDF z podání
        // ale v `data` zůstalo — štítek se ukáže z něj, s číslem zásilky.
        if labels.is_empty() {
            if let Some(p) = &pdf {
                let d = f.get("data");
                let code = d
                    .and_then(|d| d.get("parcel_code"))
                    .and_then(Value::as_str)
                    .or_else(|| d.and_then(|d| d.get("parcel_codes")).and_then(Value::as_array).and_then(|a| a.first()).and_then(Value::as_str));
                labels.push(json!({ "url": "", "tracking_number": code, "pdf_base64": p }));
            }
        }
        if labels.is_empty() {
            let record_only = f.get("data").and_then(|d| d.get("mode")).and_then(Value::as_str) == Some("manual");
            let reason = if record_only {
                "Zásilka zatím není podaná u České pošty, takže štítek neexistuje. Podejte ji v portálu České pošty — jakmile bude e-shop napojený, štítek se stáhne odsud."
            } else {
                "Dopravce zatím štítek nevrátil. Zkuste to prosím za chvíli."
            };
            return Ok(Some(with(json!({ "available": false, "reason": reason, "labels": [] }))));
        }
        let data = f.get("data").cloned().unwrap_or(Value::Null);
        // `Math.max(1, Number(parcel_count) || codes.length || 1)`
        let codes = data.get("parcel_codes").and_then(Value::as_array).map(|a| a.len()).unwrap_or(usize::from(data.get("parcel_code").is_some_and(Value::is_string)));
        let pc = to_number(data.get("parcel_count"));
        let count = if pc.is_finite() && pc != 0.0 { pc.max(1.0) as usize } else { codes.max(1) };
        if pdf.is_some() && count > 1 {
            let parcels = label_per_parcel(&state, pdf.as_deref().unwrap_or(""), &sent_parcel_of(f).2).await;
            let size = data.get("size_category").and_then(Value::as_str).map(str::to_string);
            return Ok(Some(with(json!({ "available": true, "labels": labels, "parcel": { "size": size, "count": count }, "parcels": parcels }))));
        }
        let size = data.get("size_category").and_then(Value::as_str).map(str::to_string);
        Ok(Some(with(json!({ "available": true, "labels": labels, "parcel": { "size": size, "count": count }, "parcels": [] }))))
    }
    .await;
    match r {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => ApiError::NotFound("Objednávka nebyla nalezena.".into()).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `labelPerParcel` — stránky štítku jako samostatná PDF. Kreslí storefront stejným kódem
/// pdf-lib (`document: "label-parcel"`); jeden balík nebo chyba = `[]`.
pub async fn label_per_parcel(state: &AppState, pdf: &str, codes: &[String]) -> Vec<Value> {
    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let mut pages: Vec<String> = Vec::new();
    loop {
        let input = json!({ "pdf_base64": pdf, "page": pages.len() });
        match crate::checkout::documents::render_pdf(&ctx, "label-parcel", &input, None, None).await {
            Ok(bytes) => pages.push(base64::engine::general_purpose::STANDARD.encode(bytes)),
            Err(_) => break,
        }
        if pages.len() > 50 {
            break;
        }
    }
    let total = pages.len();
    if total <= 1 {
        return vec![];
    }
    pages
        .into_iter()
        .enumerate()
        .map(|(i, b)| json!({ "index": i + 1, "total": total, "tracking_number": codes.get(i), "pdf_base64": b }))
        .collect()
}

/// `sentParcelOf(fulfillment)` → (velikost, počet, čísla).
fn sent_parcel_of(f: &Value) -> (Option<String>, usize, Vec<String>) {
    let data = f.get("data").cloned().unwrap_or(Value::Null);
    let codes: Vec<String> = match (data.get("parcel_codes"), data.get("parcel_code")) {
        (Some(Value::Array(a)), _) => a.iter().map(crate::body::js_string).collect(),
        (_, Some(Value::String(c))) => vec![c.clone()],
        _ => vec![],
    };
    let pc = to_number(data.get("parcel_count"));
    let count = if pc.is_finite() && pc != 0.0 { pc.max(1.0) as usize } else { codes.len().max(1) };
    (data.get("size_category").and_then(Value::as_str).map(str::to_string), count, codes)
}

fn fold(v: &str) -> String {
    crate::store::orders::claims::rules::bez_diakritiky(v)
}

/// `labelFilenameFor(order)`: `Stitek-jmeno-prijmeni-<číslo>.pdf`.
fn label_filename(o: &Value) -> String {
    let pick = |a: &str, k: &str| o.get(a).and_then(|x| x.get(k)).filter(|v| crate::cart::project::truthy_js(v)).map(crate::body::js_string);
    let name = [pick("shipping_address", "first_name").or_else(|| pick("customer", "first_name")), pick("shipping_address", "last_name").or_else(|| pick("customer", "last_name"))]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string();
    let folded = fold(if name.is_empty() { "zakaznik" } else { &name });
    let mut slug = String::new();
    for c in folded.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug: String = slug.trim_matches('-').chars().take(60).collect();
    let id = match o.get("display_id").filter(|v| !v.is_null()) {
        Some(d) => crate::body::js_string(d),
        None => {
            let s = o.get("id").and_then(Value::as_str).unwrap_or("");
            s.chars().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect()
        }
    };
    format!("Stitek-{}-{id}.pdf", if slug.is_empty() { "zakaznik" } else { &slug })
}

fn no_credentials() -> Response {
    Json(json!({
        "available": false,
        "labels": [],
        "credentials_ready": false,
        "reason": "Štítek zatím nejde vytvořit — chybí kompletní přístupy k České poště. Potřeba je BALIKOVNA_API_URL, TOKEN, SECRET, CUSTOMER_ID, POST_CODE a LOCATION_NUMBER (to se tahá z ČP endpointu podle CONTRACT_NUMBER). Jakmile budou nastavené, tlačítko začne fungovat.",
    }))
    .into_response()
}

/// `updateOrders([{ id, metadata }])` — sloučení metadat (`""` klíč smaže).
async fn merge_order_metadata(db: &sqlx::PgPool, id: &str, patch: &Map<String, Value>) -> ApiResult<()> {
    let old: Option<Value> = sqlx::query_scalar(r#"select metadata from "order" where id = $1"#).bind(id).fetch_optional(db).await?.flatten();
    let merged = super::products::merge_metadata(old.as_ref(), patch);
    sqlx::query(r#"update "order" set metadata = $2, updated_at = now() where id = $1"#).bind(id).bind(&merged).execute(db).await?;
    Ok(())
}

/// `pocetKusu(value, "DR")`.
fn packages_of(v: Option<&Value>) -> i64 {
    crate::order_engine::carriers::pocet_kusu(Some(v.unwrap_or(&json!(1))), "DR")
}

async fn post_label(State(state): State<Arc<AppState>>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return raw.forward(&state).await;
    }
    if !credentials_ready() {
        return no_credentials();
    }
    let actor = ctx.map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty());
    match generate(&state, &raw, actor).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Celé „Vygenerovat štítek“ (`POST`): volby z widgetu do metadat, `generateCpLabelWorkflow`
/// (zámek, brána A2, razítko dobírky, expedice s podáním u ČP), trvalá kopie PDF, metadata,
/// sledování zásilky, upozornění majitelce.
async fn generate(state: &Arc<AppState>, raw: &super::Raw, actor: Option<String>) -> ApiResult<Value> {
    let id = raw.uri.path().trim_end_matches("/label").rsplit('/').next().unwrap_or("").to_string();
    let db = &state.db;
    let order = crate::checkout::graph::order(db, &id, &["id", "display_id", "email", "metadata", "shipping_address.*", "customer.*", "shipping_methods.*", "fulfillments.*"])
        .await
        .map_err(ApiError::Other)?
        .map(Value::Object);
    let Some(order) = order else { return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())) };
    // Doprava s volbou (`shipping_methods.shipping_option.provider_id`).
    let mut methods: Vec<Value> = order.get("shipping_methods").and_then(Value::as_array).cloned().unwrap_or_default();
    for m in methods.iter_mut() {
        let so = m.get("shipping_option_id").and_then(Value::as_str).unwrap_or("").to_string();
        let provider: Option<String> = sqlx::query_scalar("select provider_id from shipping_option where id = $1").bind(&so).fetch_optional(db).await?.flatten();
        m["shipping_option"] = json!({ "provider_id": provider });
    }
    let with_methods = json!({ "shipping_methods": methods });
    if crate::admin::merchant_orders::is_personal_pickup(&with_methods) {
        return Err(ApiError::NotAllowed("Objednávka je na osobní odběr — žádný štítek se nevystavuje.".into()));
    }
    let international = methods.iter().any(|m| {
        let d = m.get("data").cloned().unwrap_or(Value::Null);
        d.get("international") == Some(&Value::Bool(true)) || d.get("service_code") == Some(&json!("INT"))
    });
    if international {
        return Err(ApiError::NotAllowed("Balík do zahraničí se podává ručně na poště — štítek se odsud nevytváří. Po podání potvrďte předání dopravci.".into()));
    }
    let via_cp = methods.iter().any(|m| {
        let provider = m.get("shipping_option").and_then(|o| o.get("provider_id")).map(crate::body::js_string).unwrap_or_default();
        let name = fold(&m.get("name").map(crate::body::js_string).unwrap_or_default());
        provider.contains("ceska-posta") || name.contains("balikovna") || name.contains("balik") || name.contains("posta")
    });
    if !via_cp {
        return Err(ApiError::NotAllowed("Tahle objednávka nejede Českou poštou — štítek odsud vytvořit nejde.".into()));
    }
    let q = raw.query();
    let test = crate::store::orders::access::single_param(&q, "test").is_some_and(|t| t == "1" || t == "true");
    let volba = raw.json().unwrap_or_default();
    let vaha = match volba.get("weight_kg") {
        None => f64::NAN,
        Some(v) => carriers_number(v),
    };
    let na_vydejnu = methods.iter().filter_map(|m| m.as_object()).any(crate::checkout::project::is_balikovna_pickup);
    let size = volba.get("size").and_then(Value::as_str).filter(|s| ["S", "M", "L", "XL"].contains(s));
    let mut patch = Map::new();
    patch.insert("cp_parcel_size".into(), json!(size.unwrap_or("")));
    patch.insert("cp_parcel_count".into(), json!(if na_vydejnu { 1 } else { packages_of(volba.get("packages")) }));
    patch.insert("cp_parcel_weight".into(), if vaha.is_finite() && vaha > 0.0 && vaha <= 50.0 { crate::db::num_json(vaha) } else { json!("") });
    patch.insert(
        "cp_parcel_fragile".into(),
        match volba.get("fragile") {
            Some(Value::Bool(b)) if !na_vydejnu => json!(if *b { "1" } else { "0" }),
            _ => json!(""),
        },
    );
    if test {
        patch.insert("cp_test_zip".into(), json!("10000"));
    }
    // `{ ...order.metadata, ...volby }` — uložená metadata se znovu zapíšou (sloučení).
    merge_order_metadata(db, &id, &patch).await?;

    let run = generate_workflow(state, &id, actor).await;
    if test {
        let mut p = Map::new();
        p.insert("cp_test_zip".into(), json!(""));
        let _ = merge_order_metadata(db, &id, &p).await;
    }
    run?;

    // Po podání: štítek z expedice.
    let after = crate::checkout::graph::order(db, &id, &["id", "display_id", "metadata", "shipping_address.*", "customer.*", "fulfillments.*"])
        .await
        .map_err(ApiError::Other)?
        .map(Value::Object)
        .unwrap_or(Value::Null);
    let live: Vec<&Value> = after
        .get("fulfillments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|f| f.get("canceled_at").is_none_or(Value::is_null) && f.get("requires_shipping") != Some(&Value::Bool(false)))
        .collect();
    let pdf_of = |f: &Value| f.get("data").and_then(|d| d.get("label_pdf_base64")).and_then(Value::as_str).map(str::to_string);
    let f = live.iter().find(|f| pdf_of(f).is_some()).or(live.first()).copied().cloned().unwrap_or(Value::Null);
    let pdf = pdf_of(&f).filter(|p| !p.is_empty());
    let tracking = f.get("data").and_then(|d| d.get("parcel_code")).and_then(Value::as_str).map(str::to_string);
    let Some(pdf) = pdf else {
        let record_only = f.get("data").and_then(|d| d.get("mode")).and_then(Value::as_str) == Some("manual");
        let carrier_error = f.get("data").and_then(|d| d.get("carrier_error")).and_then(Value::as_str);
        let reason = if record_only {
            match carrier_error {
                Some(e) => format!("Zásilka se podala jen jako záznam — Česká pošta ji nepřijala: {e}"),
                None => "Zásilka se podala jen jako záznam (bez napojení na ČP) — štítek nevznikl. Nejspíš chybí přístupy (BALIKOVNA_API_POST_CODE / LOCATION_NUMBER). Zkontrolujte ČP přístupy.".into(),
            }
        } else {
            "Česká pošta zatím štítek nevrátila. Zkuste to prosím za chvíli.".into()
        };
        return Ok(json!({ "available": false, "labels": [], "credentials_ready": credentials_ready(), "reason": reason }));
    };

    let filename = label_filename(&after);
    let bytes = base64::engine::general_purpose::STANDARD.decode(pdf.as_bytes()).unwrap_or_default();
    let label_url = crate::store::orders::upload::create_file(&state.http, &filename, "application/pdf", bytes, true).await.ok();
    let generated_at = crate::db::iso(chrono::Utc::now());
    let mut patch = Map::new();
    patch.insert("cp_label_url".into(), json!(label_url));
    patch.insert("cp_label_filename".into(), json!(filename));
    patch.insert("cp_label_tracking".into(), json!(tracking));
    patch.insert("cp_label_generated_at".into(), json!(generated_at));
    let _ = merge_order_metadata(db, &id, &patch).await;

    if let Some(code) = &tracking {
        let service = match f.get("data").and_then(|d| d.get("service_code")).and_then(Value::as_str) {
            Some(s) => Some(s.to_uppercase()),
            None => methods.iter().filter_map(|m| m.get("data").and_then(|d| d.get("service_code")).and_then(Value::as_str)).find(|s| !s.is_empty()).map(str::to_string),
        };
        if let Err(e) = crate::order_engine::parcel::ensure(db, &id, code, service, Some(test.then(|| "test label".to_string()))).await {
            tracing::warn!("[sledování] Záznam sledování pro {code} se nepodařilo založit: {e:?}");
        }
    }
    let disp = after.get("display_id").filter(|v| !v.is_null()).map(crate::body::js_string).unwrap_or_default();
    let description = [Some(filename.clone()), tracking.as_ref().map(|t| format!("podací číslo {t}")), label_url.as_ref().map(|u| format!("stáhnout: {u}"))]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ");
    let pctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let _ = crate::provoz::notify::notify_merchant(
        &pctx,
        &crate::provoz::notify::MerchantNotification {
            key: format!("mn:cp-label:{id}:{}", &generated_at[..10]),
            title: format!("Štítek České pošty je připravený — objednávka #{disp}"),
            description: Some(description),
            audience: Some(crate::provoz::notify::Audience::Owner),
            email: true,
            resource: Some((id.clone(), "order".into())),
            ..Default::default()
        },
    )
    .await;

    let (size, count, codes) = sent_parcel_of(&f);
    let parcels = if count > 1 { label_per_parcel(state, &pdf, &codes).await } else { vec![] };
    Ok(json!({
        "available": true,
        "credentials_ready": true,
        "label_url": label_url,
        "filename": filename,
        "generated_at": generated_at,
        "parcel": { "size": size, "count": count },
        "parcels": parcels,
        "labels": [{ "url": label_url.clone().unwrap_or_default(), "tracking_number": tracking, "pdf_base64": pdf }],
    }))
}

fn carriers_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `generateCpLabelWorkflow`: zámek, brána A2, razítko dobírky, expedice (podání u ČP).
async fn generate_workflow(state: &Arc<AppState>, id: &str, actor: Option<String>) -> ApiResult<()> {
    let db = &state.db;
    let Some(lock) = crate::checkout::complete::Lock::acquire(db, &format!("merchant-order:{id}"), std::time::Duration::from_secs(10)).await? else {
        return Err(ApiError::Other(anyhow::anyhow!("Timed-out acquiring lock.")));
    };
    let r = async {
        let (code, reason) = crate::admin::write::merchant_orders::ship_gate_verdict(db, id).await.map_err(ApiError::Other)?;
        if code.is_some() {
            return Err(ApiError::NotAllowed(reason.unwrap_or_else(|| "Objednávku zatím nelze odeslat.".into())));
        }
        // `stampDobirkaStep`
        let o = crate::checkout::graph::order(db, id, &["id", "total", "payment_collections.payments.provider_id"]).await.map_err(ApiError::Other)?.unwrap_or_default();
        let je = o.get("payment_collections").and_then(Value::as_array).into_iter().flatten().any(|c| {
            c.get("payments").and_then(Value::as_array).into_iter().flatten().any(|p| p.get("provider_id").and_then(Value::as_str) == Some("pp_dobirka_ceska-posta"))
        });
        let celkem = to_number(o.get("total"));
        if je && celkem.is_nan() | (celkem <= 0.0) {
            let total = o.get("total").cloned().unwrap_or(Value::Null);
            return Err(ApiError::Invalid(format!(
                "Objednávka {id} je na dobírku, ale částka k vybrání se nepodařila zjistit (celkem = {total}). Zásilka se nepodá — bez částky by odešla bez dobírky a peníze by nepřišly. Zkontrolujte celkovou cenu objednávky."
            )));
        }
        let castka = if je { (celkem + 0.5).floor() } else { 0.0 };
        let email: Option<String> = sqlx::query_scalar(r#"select email from "order" where id = $1"#).bind(id).fetch_optional(db).await?.flatten();
        let email = email.map(|e| e.trim().to_string()).filter(|e| !e.is_empty());
        let mut p = Map::new();
        p.insert("cp_dobirka_zjistena".into(), json!(true));
        p.insert("cp_dobirka".into(), json!(je));
        p.insert("cp_dobirka_czk".into(), crate::db::num_json(castka));
        p.insert("cp_email".into(), json!(email));
        merge_order_metadata(db, id, &p).await?;
        // Plán: zboží k vyskladnění, otevřená expedice se znovupoužije.
        let rows = sqlx::query(
            r#"select li.id, oi.quantity::float8 as q, coalesce(oi.fulfilled_quantity, 0)::float8 as f
                 from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
                 join order_line_item li on li.id = oi.item_id and li.deleted_at is null
                where oi.order_id = $1 and oi.deleted_at is null and li.requires_shipping order by oi.ctid"#,
        )
        .bind(id)
        .fetch_all(db)
        .await?;
        let items: Vec<(String, Value)> = rows
            .iter()
            .map(|r| (r.get::<String, _>("id"), r.get::<f64, _>("q") - r.get::<f64, _>("f")))
            .filter(|(_, q)| *q > 0.0)
            .map(|(i, q)| (i, crate::db::num_json(q)))
            .collect();
        let open: bool = sqlx::query_scalar(
            "select exists(select 1 from order_fulfillment ofu join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null
              where ofu.order_id = $1 and ofu.deleted_at is null and f.canceled_at is null and f.shipped_at is null and f.requires_shipping is distinct from false)",
        )
        .bind(id)
        .fetch_one(db)
        .await?;
        if !items.is_empty() && !open {
            let input = crate::order_engine::fulfillment::FulfillInput { items, created_by: actor, cp_book: true, ..Default::default() };
            let done = crate::order_engine::fulfillment::create_fulfillment(db, id, &input).await?;
            let mut res = done.reservations_deleted.clone();
            res.extend(done.reservations_updated.clone());
            crate::order_engine::events::emit_stock(state, &done.level_ids, &res);
        }
        Ok(())
    }
    .await;
    lock.release().await;
    r
}
