//! Nativní reklamace a výměny Medusy v adminu (`/admin/claims/**`, `/admin/exchanges/**`).
//! Zápisy: `order_engine::swaps` (a společné kroky vratek `order_engine::returns`).
//!
//! Odpovědi jako routy Medusy: `{order, claim|exchange}` po založení, `{order_preview,
//! claim|exchange}` u položek a dopravy, `{order_preview, return}` u vracených položek,
//! u dopravy vratky (přidání, smazání u reklamace) — `return` chybí, když reklamace / výměna
//! vratku nemá; smazání vracené položky reklamace vrací jen `{order_preview}` (Medusa hledá
//! vratku podle id reklamace). `{order_preview, claim|exchange, return}` po potvrzení,
//! `{id, object, deleted}` po zrušení rozpracované, `{}` po zrušení (workflow nic nevrací).
//! Detail `GET /admin/claims/:id` a `/admin/exchanges/:id` (`refetchEntity`).
//!
//! Dotaz: `fields` jako Medusa (výběr polí reklamace / výměny v odpovědi); filtry
//! (`id`, `status`, `created_at`…), které Medusa u zápisů přijme a odpověď jimi zúží, admin
//! neposílá — 400. Neplatné tělo = 400 s krátkou hláškou (ne text validátoru Medusy).
//! Bez Medusy: nic se nepřeposílá (vypnutý zápis = 503).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use rust_decimal::Decimal as D;
use serde_json::{json, Map, Value};

use super::{products::raw, returns::module_order, Raw};
use crate::{
    admin::{self as adm},
    auth::context::AuthContext,
    error::{ApiError, ApiResult},
    fields,
    order_engine::{events, preview, returns as rt, swaps as sw, swaps::Kind},
    provoz,
    store::orders::totals::dec,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    let r = r
        .route("/admin/claims", post(|s, c, q| begin(s, c, q, Kind::Claim)))
        .route("/admin/exchanges", post(|s, c, q| begin(s, c, q, Kind::Exchange)))
        .route("/admin/claims/{id}", get(|s, p, q| detail(s, p, q, Kind::Claim)))
        .route("/admin/exchanges/{id}", get(|s, p, q| detail(s, p, q, Kind::Exchange)));
    let r = r
        .route("/admin/claims/{id}/claim-items", post(claim_items))
        .route("/admin/claims/{id}/claim-items/{action_id}", post(update_claim_item).delete(remove_claim_item));
    let r = r
        .route("/admin/claims/{id}/inbound/items", post(|s, p, q| inbound_items(s, p, q, Kind::Claim)))
        .route("/admin/exchanges/{id}/inbound/items", post(|s, p, q| inbound_items(s, p, q, Kind::Exchange)))
        .route("/admin/claims/{id}/inbound/items/{action_id}", post(|s, p, q| update_inbound(s, p, q, Kind::Claim)).delete(|s, p, q| remove_inbound(s, p, q, Kind::Claim)))
        .route("/admin/exchanges/{id}/inbound/items/{action_id}", post(|s, p, q| update_inbound(s, p, q, Kind::Exchange)).delete(|s, p, q| remove_inbound(s, p, q, Kind::Exchange)));
    let r = r
        .route("/admin/claims/{id}/outbound/items", post(|s, p, q| outbound_items(s, p, q, Kind::Claim)))
        .route("/admin/exchanges/{id}/outbound/items", post(|s, p, q| outbound_items(s, p, q, Kind::Exchange)))
        .route("/admin/claims/{id}/outbound/items/{action_id}", post(|s, p, q| update_outbound(s, p, q, Kind::Claim)).delete(|s, p, q| remove_outbound(s, p, q, Kind::Claim)))
        .route("/admin/exchanges/{id}/outbound/items/{action_id}", post(|s, p, q| update_outbound(s, p, q, Kind::Exchange)).delete(|s, p, q| remove_outbound(s, p, q, Kind::Exchange)));
    let r = r
        .route("/admin/claims/{id}/inbound/shipping-method", post(|s, p, q| add_shipping(s, p, q, Kind::Claim, true)))
        .route("/admin/exchanges/{id}/inbound/shipping-method", post(|s, p, q| add_shipping(s, p, q, Kind::Exchange, true)))
        .route("/admin/claims/{id}/outbound/shipping-method", post(|s, p, q| add_shipping(s, p, q, Kind::Claim, false)))
        .route("/admin/exchanges/{id}/outbound/shipping-method", post(|s, p, q| add_shipping(s, p, q, Kind::Exchange, false)))
        .route(
            "/admin/claims/{id}/inbound/shipping-method/{action_id}",
            post(|s, p, q| update_shipping(s, p, q, Kind::Claim, true)).delete(|s, p, q| remove_shipping(s, p, q, Kind::Claim, true)),
        )
        .route(
            "/admin/exchanges/{id}/inbound/shipping-method/{action_id}",
            post(|s, p, q| update_shipping(s, p, q, Kind::Exchange, true)).delete(|s, p, q| remove_shipping(s, p, q, Kind::Exchange, true)),
        )
        .route(
            "/admin/claims/{id}/outbound/shipping-method/{action_id}",
            post(|s, p, q| update_shipping(s, p, q, Kind::Claim, false)).delete(|s, p, q| remove_shipping(s, p, q, Kind::Claim, false)),
        )
        .route(
            "/admin/exchanges/{id}/outbound/shipping-method/{action_id}",
            post(|s, p, q| update_shipping(s, p, q, Kind::Exchange, false)).delete(|s, p, q| remove_shipping(s, p, q, Kind::Exchange, false)),
        );
    r.route("/admin/claims/{id}/request", post(|s, p, c, q| confirm(s, p, c, q, Kind::Claim)).delete(|s, p, q| cancel_begin(s, p, q, Kind::Claim)))
        .route("/admin/exchanges/{id}/request", post(|s, p, c, q| confirm(s, p, c, q, Kind::Exchange)).delete(|s, p, q| cancel_begin(s, p, q, Kind::Exchange)))
        .route("/admin/claims/{id}/cancel", post(|s, p, q| cancel(s, p, q, Kind::Claim)))
        .route("/admin/exchanges/{id}/cancel", post(|s, p, q| cancel(s, p, q, Kind::Exchange)))
}

type B = Map<String, Value>;
type St = State<Arc<AppState>>;
type Ac = Option<Extension<AuthContext>>;

fn actor(a: &Ac) -> Option<String> {
    a.as_ref().map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty())
}

fn bad(msg: impl Into<String>) -> ApiError {
    ApiError::Invalid(msg.into())
}

/// Vypnutý zápis (`ENGINE_WRITE`) = 503, nic se nepřeposílá.
fn writes_off(state: &AppState) -> Option<Response> {
    (!state.cfg.writes).then(|| ApiError::message(StatusCode::SERVICE_UNAVAILABLE, "Zápis je vypnutý (ENGINE_WRITE).").into_response())
}

/// Dotaz zápisu: jen `fields` (výběr polí entity v odpovědi).
fn query_fields(raw: &Raw) -> ApiResult<Option<String>> {
    let mut f = None;
    for (k, v) in raw.query() {
        if k != "fields" {
            return Err(bad(format!("Parametr dotazu `{k}` tu není podporovaný.")));
        }
        f = Some(v);
    }
    Ok(f)
}

/// Zápis s tělem: přepínač zápisu, dotaz (`fields`) a tělo jako JSON objekt.
async fn prepare(state: &AppState, req: Request) -> Result<(Option<String>, B), Response> {
    if let Some(r) = writes_off(state) {
        return Err(r);
    }
    let raw = raw(req).await;
    let f = query_fields(&raw).map_err(IntoResponse::into_response)?;
    let Some(body) = raw.json() else { return Err(bad("Tělo požadavku musí být JSON objekt.").into_response()) };
    Ok((f, body))
}

/// Zápis bez těla (DELETE).
async fn prepare_empty(state: &AppState, req: Request) -> Result<Option<String>, Response> {
    if let Some(r) = writes_off(state) {
        return Err(r);
    }
    query_fields(&raw(req).await).map_err(IntoResponse::into_response)
}

// ── kontrola těla (zod schémata validátorů Medusy, hlášky vlastní) ──────────────

#[derive(Clone, Copy, PartialEq)]
enum T {
    Str,
    /// `string().nullish()`
    NStr,
    Num,
    /// `number().nullish()`
    NNum,
    Bool,
    /// `record().optional()`
    Rec,
    /// `record().nullish()`
    NRec,
    /// pole objektů (kontroluje volající)
    Arr,
}

/// Neznámá pole, povinná pole a typy (`strict()` schéma).
fn check(b: &B, spec: &[(&str, T, bool)], at: &str) -> ApiResult<()> {
    if let Some(k) = b.keys().find(|k| !spec.iter().any(|(n, _, _)| n == k)) {
        return Err(bad(format!("Neznámé pole `{at}{k}`.")));
    }
    for (name, t, required) in spec {
        let ok = match (b.get(*name), t) {
            (None, _) => !required,
            (Some(Value::Null), T::NStr | T::NNum | T::NRec) => true,
            (Some(Value::String(_)), T::Str | T::NStr) => true,
            (Some(Value::Number(_)), T::Num | T::NNum) => true,
            (Some(Value::Bool(_)), T::Bool) => true,
            (Some(Value::Object(_)), T::Rec | T::NRec) => true,
            (Some(Value::Array(_)), T::Arr) => true,
            _ => false,
        };
        if !ok {
            return Err(bad(if b.contains_key(*name) { format!("Pole `{at}{name}` má špatný typ.") } else { format!("Chybí pole `{at}{name}`.") }));
        }
    }
    Ok(())
}

/// Položky pole `items` (každá podle `spec`).
fn check_items<'a>(b: &'a B, spec: &[(&str, T, bool)]) -> ApiResult<Vec<&'a B>> {
    let mut out = Vec::new();
    for (i, it) in b.get("items").and_then(Value::as_array).into_iter().flatten().enumerate() {
        let Some(o) = it.as_object() else { return Err(bad(format!("Pole `items.{i}` musí být objekt."))) };
        check(o, spec, &format!("items.{i}."))?;
        out.push(o);
    }
    Ok(out)
}

fn str_of(b: &B, k: &str) -> Option<String> {
    b.get(k).and_then(Value::as_str).map(str::to_string)
}
/// `Some(None)` = poslané `null`.
fn nstr_of(b: &B, k: &str) -> Option<Option<String>> {
    b.get(k).map(|v| v.as_str().map(str::to_string))
}

fn respond(r: ApiResult<Value>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Výchozí pole detailu (`retrieveTransformQueryConfig`).
fn defaults(kind: Kind) -> &'static [&'static str] {
    match kind {
        Kind::Claim => &[
            "id", "type", "order_id", "return_id", "display_id", "order_version", "refund_amount", "created_by", "created_at", "updated_at", "canceled_at",
            "additional_items.*", "claim_items.*", "claim_items.reason.*",
        ],
        Kind::Exchange => &["id", "order_id", "return_id", "display_id", "order_version", "created_by", "created_at", "updated_at", "canceled_at", "additional_items.*"],
    }
}

/// Reklamace / výměna jako `remoteQuery` s poli dotazu nebo výchozími poli detailu
/// (`additional_items` = jen nové položky, `claim_items` = jen reklamované). `None` = není.
async fn entity_of(state: &AppState, kind: Kind, id: &str, f: Option<&str>) -> ApiResult<Option<Value>> {
    let sel = fields::parse(f, defaults(kind));
    let ent = adm::graph::entity(kind.table());
    let Some(mut v) = adm::retrieve_sel(state, ent, id, &sel, false).await? else { return Ok(None) };
    if let Some(o) = v.as_object_mut() {
        for (key, additional) in [("additional_items", true), ("claim_items", false)] {
            if let Some(Value::Array(list)) = o.get_mut(key) {
                if kind == Kind::Claim {
                    list.retain(|i| i.get("is_additional_item").and_then(Value::as_bool).unwrap_or(false) == additional);
                }
            }
        }
    }
    super::returns::item_details(state, &mut v, &["additional_items", "claim_items"]).await?;
    Ok(Some(v))
}

async fn return_id_of(state: &AppState, kind: Kind, id: &str) -> ApiResult<Option<String>> {
    Ok(sqlx::query_scalar::<_, Option<String>>(&format!(r#"select return_id from "{}" where id = $1 and deleted_at is null"#, kind.table()))
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .flatten())
}

/// Vratka reklamace / výměny pro kroky vratky (`updateRequestItemReturnWorkflow`…);
/// bez reklamace 404 jako `throwIfKeyNotFound`, bez vratky 400 (admin to nevolá).
async fn need_return(state: &AppState, kind: Kind, id: &str) -> ApiResult<String> {
    let exists: bool = sqlx::query_scalar(&format!(r#"select exists(select 1 from "{}" where id = $1 and deleted_at is null)"#, kind.table())).bind(id).fetch_one(&state.db).await?;
    if !exists {
        return Err(ApiError::NotFound(format!("{} id not found: {id}", kind.table())));
    }
    return_id_of(state, kind, id).await?.ok_or_else(|| bad(format!("{} {id} nemá vratku.", kind.name())))
}

fn key(kind: Kind) -> &'static str {
    match kind {
        Kind::Claim => "claim",
        Kind::Exchange => "exchange",
    }
}

async fn preview_of(state: &AppState, order_id: &str) -> ApiResult<Value> {
    Ok(preview::preview(&state.db, order_id).await?.map(Value::Object).unwrap_or(Value::Null))
}

/// `{order_preview, claim|exchange}` (entita chybí = klíč chybí, jako `undefined`).
async fn with_entity(state: &AppState, kind: Kind, id: &str, order_id: &str, f: Option<&str>) -> Response {
    respond(
        async {
            let mut out = Map::new();
            out.insert("order_preview".into(), preview_of(state, order_id).await?);
            if let Some(e) = entity_of(state, kind, id, f).await? {
                out.insert(key(kind).into(), e);
            }
            Ok(Value::Object(out))
        }
        .await,
    )
}

/// `{order_preview, return}` — vratka reklamace / výměny; bez vratky klíč chybí.
async fn with_return(state: &AppState, kind: Kind, id: &str, order_id: &str) -> Response {
    respond(
        async {
            let mut out = Map::new();
            out.insert("order_preview".into(), preview_of(state, order_id).await?);
            if let Some(rid) = return_id_of(state, kind, id).await? {
                out.insert("return".into(), super::returns::return_of(state, &rid).await?);
            }
            Ok(Value::Object(out))
        }
        .await,
    )
}

macro_rules! tx {
    ($state:expr, |$c:ident| $body:expr) => {{
        async {
            let mut tx = $state.db.begin().await?;
            let $c: &mut sqlx::PgConnection = &mut tx;
            match $body {
                Ok(v) => {
                    tx.commit().await?;
                    Ok(v)
                }
                Err(e) => Err(e),
            }
        }
        .await
    }};
}

/// Úprava s kompenzací: akce se zapíše i při chybě náhledu (jako v Meduse), proto
/// transakce končí potvrzením vždy.
macro_rules! tx_always {
    ($state:expr, |$c:ident| $body:expr) => {{
        async {
            let mut tx = $state.db.begin().await?;
            let $c: &mut sqlx::PgConnection = &mut tx;
            let out = $body;
            tx.commit().await?;
            out
        }
        .await
    }};
}

// ── routy ───────────────────────────────────────────────────────────────────────

/// `GET /admin/claims/:id` / `GET /admin/exchanges/:id` (`refetchEntity` s poli dotazu).
/// Filtry dotazu reklamace (`AdminGetOrdersOrderParams`) Medusa přijme a nepoužije.
async fn detail(State(state): St, Path(id): Path<String>, req: Request, kind: Kind) -> Response {
    let raw = raw(req).await;
    let mut f = None;
    for (k, v) in raw.query() {
        let base = k.split('[').next().unwrap_or_default();
        match base {
            "fields" => f = Some(v),
            "id" | "status" | "created_at" | "updated_at" | "deleted_at" if kind == Kind::Claim => {}
            _ => return bad(format!("Parametr dotazu `{k}` tu není podporovaný.")).into_response(),
        }
    }
    match entity_of(&state, kind, &id, f.as_deref()).await {
        Ok(Some(v)) => Json(json!({ key(kind): v })).into_response(),
        Ok(None) => ApiError::NotFound(format!("{} with id: {id} was not found", kind.name())).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn begin(State(state): St, ctx: Ac, req: Request, kind: Kind) -> Response {
    let (f, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    let checked = match kind {
        // `reason_id` validátor přijme, workflow ho nepoužije.
        Kind::Claim => check(&b, &[("type", T::Str, true), ("order_id", T::Str, true), ("description", T::Str, false), ("internal_note", T::Str, false), ("reason_id", T::NStr, false), ("metadata", T::NRec, false)], ""),
        Kind::Exchange => check(&b, &[("order_id", T::Str, true), ("description", T::Str, false), ("internal_note", T::Str, false), ("metadata", T::NRec, false)], ""),
    };
    if let Err(e) = checked {
        return e.into_response();
    }
    let claim_type = match kind {
        Kind::Claim => match str_of(&b, "type") {
            Some(t) if t == "refund" || t == "replace" => Some(t),
            _ => return bad("Pole `type` musí být `refund` nebo `replace`.").into_response(),
        },
        Kind::Exchange => None,
    };
    let order_id = str_of(&b, "order_id").unwrap_or_default();
    let input = sw::Begin {
        order_id: order_id.clone(),
        claim_type,
        description: str_of(&b, "description"),
        internal_note: str_of(&b, "internal_note"),
        metadata: b.get("metadata").cloned(),
        created_by: actor(&ctx),
    };
    let r: ApiResult<String> = tx!(state, |c| sw::begin(c, kind, &input).await);
    match r {
        Ok(id) => respond(
            async {
                let mut out = Map::new();
                out.insert("order".into(), module_order(&state, &order_id).await?);
                if let Some(e) = entity_of(&state, kind, &id, f.as_deref()).await? {
                    out.insert(key(kind).into(), e);
                }
                Ok(Value::Object(out))
            }
            .await,
        ),
        Err(e) => e.into_response(),
    }
}

async fn claim_items(State(state): St, Path(id): Path<String>, req: Request) -> Response {
    let (f, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    let parsed = (|| -> ApiResult<Vec<sw::ClaimItem>> {
        check(&b, &[("items", T::Arr, true)], "")?;
        let spec = [("id", T::Str, true), ("quantity", T::Num, true), ("reason", T::Str, false), ("description", T::Str, false), ("internal_note", T::Str, false), ("metadata", T::NRec, false)];
        let mut out = Vec::new();
        for o in check_items(&b, &spec)? {
            let reason = str_of(o, "reason");
            if reason.as_deref().is_some_and(|r| !["missing_item", "wrong_item", "production_failure", "other"].contains(&r)) {
                return Err(bad("Pole `reason` musí být missing_item, wrong_item, production_failure nebo other."));
            }
            out.push(sw::ClaimItem {
                id: str_of(o, "id").unwrap_or_default(),
                quantity: o.get("quantity").cloned().unwrap_or(Value::Null),
                reason,
                internal_note: str_of(o, "internal_note"),
                metadata: o.get("metadata").cloned(),
            });
        }
        Ok(out)
    })();
    let items = match parsed {
        Ok(i) => i,
        Err(e) => return e.into_response(),
    };
    let pool = state.db.clone();
    let r: ApiResult<String> = tx!(state, |c| sw::claim_items(c, &pool, &id, &items).await);
    match r {
        Ok(order_id) => with_entity(&state, Kind::Claim, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

/// `AdminPostClaimsRequestItemsActionReqSchema` (úprava reklamované, vracené i nové položky
/// reklamace): `reason_id` a `metadata` validátor přijme, workflow je nepoužije.
const CLAIM_ACTION: &[(&str, T, bool)] = &[("quantity", T::Num, false), ("internal_note", T::NStr, false), ("reason_id", T::NStr, false), ("metadata", T::NRec, false)];

async fn update_claim_item(State(state): St, Path((id, action_id)): Path<(String, String)>, req: Request) -> Response {
    let (f, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    if let Err(e) = check(&b, CLAIM_ACTION, "") {
        return e.into_response();
    }
    let (q, note) = (b.get("quantity").cloned(), nstr_of(&b, "internal_note"));
    let pool = state.db.clone();
    let r: ApiResult<String> = tx_always!(state, |c| sw::update_claim_item(c, &pool, &id, &action_id, q, note).await);
    match r {
        Ok(order_id) => with_entity(&state, Kind::Claim, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

async fn remove_claim_item(State(state): St, Path((id, action_id)): Path<(String, String)>, req: Request) -> Response {
    let f = match prepare_empty(&state, req).await {
        Ok(f) => f,
        Err(r) => return r,
    };
    let r: ApiResult<String> = tx!(state, |c| sw::remove_claim_item(c, &id, &action_id).await);
    match r {
        Ok(order_id) => with_entity(&state, Kind::Claim, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

async fn inbound_items(State(state): St, Path(id): Path<String>, req: Request, kind: Kind) -> Response {
    let (_, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    let parsed = (|| -> ApiResult<Vec<rt::InItem>> {
        check(&b, &[("items", T::Arr, true), ("location_id", T::Str, false)], "")?;
        let spec = [("id", T::Str, true), ("quantity", T::Num, true), ("description", T::Str, false), ("internal_note", T::Str, false), ("reason_id", T::Str, false), ("metadata", T::Rec, false)];
        Ok(check_items(&b, &spec)?
            .into_iter()
            .map(|o| rt::InItem {
                id: str_of(o, "id").unwrap_or_default(),
                quantity: o.get("quantity").cloned().unwrap_or(Value::Null),
                reason_id: str_of(o, "reason_id"),
                internal_note: str_of(o, "internal_note"),
                metadata: o.get("metadata").cloned(),
            })
            .collect())
    })();
    let items = match parsed {
        Ok(i) => i,
        Err(e) => return e.into_response(),
    };
    let loc = str_of(&b, "location_id");
    let pool = state.db.clone();
    let r: ApiResult<String> = tx!(state, |c| sw::inbound_items(c, &pool, kind, &id, &items, loc.as_deref()).await);
    match r {
        Ok(order_id) => with_return(&state, kind, &id, &order_id).await,
        Err(e) => e.into_response(),
    }
}

async fn update_inbound(State(state): St, Path((id, action_id)): Path<(String, String)>, req: Request, kind: Kind) -> Response {
    let (_, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    // Reklamace: `AdminPostClaimsRequestItemsActionReqSchema`, výměna: `…RequestItemsReturnAction…` (stejná pole).
    if let Err(e) = check(&b, CLAIM_ACTION, "") {
        return e.into_response();
    }
    let rid = match need_return(&state, kind, &id).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let (q, note, reason) = (b.get("quantity").cloned(), nstr_of(&b, "internal_note"), nstr_of(&b, "reason_id"));
    let pool = state.db.clone();
    let r: ApiResult<String> = tx_always!(state, |c| rt::update_request_item(c, &pool, &rid, &action_id, q, reason, note).await);
    match r {
        Ok(order_id) => with_return(&state, kind, &id, &order_id).await,
        Err(e) => e.into_response(),
    }
}

async fn remove_inbound(State(state): St, Path((id, action_id)): Path<(String, String)>, req: Request, kind: Kind) -> Response {
    if let Err(r) = prepare_empty(&state, req).await {
        return r;
    }
    let rid = match need_return(&state, kind, &id).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let r: ApiResult<String> = tx!(state, |c| rt::remove_request_item(c, &rid, &action_id).await);
    match r {
        // Reklamace: Medusa hledá vratku podle id reklamace (`refetchEntity({…, id})`) → `return` chybí.
        Ok(order_id) if kind == Kind::Claim => respond(async { Ok(json!({ "order_preview": preview_of(&state, &order_id).await? })) }.await),
        Ok(order_id) => with_return(&state, kind, &id, &order_id).await,
        Err(e) => e.into_response(),
    }
}

async fn outbound_items(State(state): St, Path(id): Path<String>, req: Request, kind: Kind) -> Response {
    let (f, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    let parsed = (|| -> ApiResult<Vec<sw::OutItem>> {
        check(&b, &[("items", T::Arr, true)], "")?;
        // Výměna přijme i `allow_backorder` (do řádku objednávky se nepromítne).
        let spec: &[(&str, T, bool)] = match kind {
            Kind::Claim => &[("variant_id", T::Str, true), ("quantity", T::Num, true), ("unit_price", T::Num, false), ("internal_note", T::Str, false), ("metadata", T::Rec, false)],
            Kind::Exchange => &[
                ("variant_id", T::Str, true), ("quantity", T::Num, true), ("unit_price", T::Num, false), ("internal_note", T::Str, false), ("allow_backorder", T::Bool, false), ("metadata", T::Rec, false),
            ],
        };
        let mut out = Vec::new();
        for o in check_items(&b, spec)? {
            let Some(q) = o.get("quantity").and_then(Value::as_i64) else { return Err(bad("Pole `quantity` musí být celé číslo.")) };
            out.push(sw::OutItem {
                variant_id: str_of(o, "variant_id").unwrap_or_default(),
                quantity: q,
                // Vlastní cena: `is_custom_price` a cena v řádku i v akci (`item.unit_price ?? …`).
                unit_price: o.get("unit_price").map(|v| dec(Some(v))),
                internal_note: str_of(o, "internal_note"),
                metadata: o.get("metadata").cloned(),
            });
        }
        Ok(out)
    })();
    let items = match parsed {
        Ok(i) => i,
        Err(e) => return e.into_response(),
    };
    let pool = state.db.clone();
    let r: ApiResult<String> = tx!(state, |c| sw::outbound_items(c, &pool, kind, &id, &items).await);
    match r {
        Ok(order_id) => with_entity(&state, kind, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

async fn update_outbound(State(state): St, Path((id, action_id)): Path<(String, String)>, req: Request, kind: Kind) -> Response {
    let (f, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    let checked = match kind {
        Kind::Claim => check(&b, CLAIM_ACTION, ""),
        Kind::Exchange => check(&b, &[("quantity", T::Num, false), ("internal_note", T::NStr, false)], ""),
    };
    if let Err(e) = checked {
        return e.into_response();
    }
    let (q, note) = (b.get("quantity").cloned(), nstr_of(&b, "internal_note"));
    let pool = state.db.clone();
    let r: ApiResult<String> = tx_always!(state, |c| sw::update_outbound(c, &pool, kind, &id, &action_id, q, note).await);
    match r {
        Ok(order_id) => with_entity(&state, kind, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

async fn remove_outbound(State(state): St, Path((id, action_id)): Path<(String, String)>, req: Request, kind: Kind) -> Response {
    let f = match prepare_empty(&state, req).await {
        Ok(f) => f,
        Err(r) => return r,
    };
    let r: ApiResult<String> = tx!(state, |c| sw::remove_outbound(c, kind, &id, &action_id).await);
    match r {
        Ok(order_id) => with_entity(&state, kind, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

async fn add_shipping(State(state): St, Path(id): Path<String>, req: Request, kind: Kind, inbound: bool) -> Response {
    let (f, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    let spec = [("shipping_option_id", T::Str, true), ("custom_amount", T::Num, false), ("description", T::Str, false), ("internal_note", T::Str, false), ("metadata", T::Rec, false)];
    if let Err(e) = check(&b, &spec, "") {
        return e.into_response();
    }
    let option = str_of(&b, "shipping_option_id").unwrap_or_default();
    let custom: Option<D> = b.get("custom_amount").map(|v| dec(Some(v)));
    let r: ApiResult<String> = tx!(state, |c| sw::add_shipping(c, kind, &id, &option, custom, inbound).await);
    match r {
        // Doprava vratky: vratka podle `order_change.return_id` (bez vratky klíč chybí).
        Ok(order_id) if inbound => with_return(&state, kind, &id, &order_id).await,
        Ok(order_id) => with_entity(&state, kind, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

async fn update_shipping(State(state): St, Path((id, action_id)): Path<(String, String)>, req: Request, kind: Kind, inbound: bool) -> Response {
    let (f, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    if let Err(e) = check(&b, &[("custom_amount", T::NNum, false), ("internal_note", T::NStr, false), ("metadata", T::NRec, false)], "") {
        return e.into_response();
    }
    let reset = matches!(b.get("custom_amount"), Some(Value::Null));
    let custom: Option<D> = b.get("custom_amount").filter(|v| !v.is_null()).map(|v| dec(Some(v)));
    let (note, meta) = (nstr_of(&b, "internal_note"), b.get("metadata").cloned());
    let rid = if inbound {
        match need_return(&state, kind, &id).await {
            Ok(r) => Some(r),
            Err(e) => return e.into_response(),
        }
    } else {
        None
    };
    let r: ApiResult<String> = tx!(state, |c| async {
        // `custom_amount: null` = zpět na cenu volby (`calculated_price` volby v měně objednávky).
        let custom = if reset {
            let cur = sw::currency_of(c, kind, &id).await?;
            Some(sw::reset_price(c, &action_id, &cur).await?.unwrap_or(D::ZERO))
        } else {
            custom
        };
        match &rid {
            Some(rid) => {
                let out = rt::update_shipping(c, rid, &action_id, custom, note, meta).await?;
                if reset {
                    sw::clear_custom_flag(c, &action_id).await?;
                }
                Ok(out)
            }
            None => sw::update_shipping(c, kind, &id, &action_id, custom, reset, note, meta).await,
        }
    }
    .await);
    match r {
        // Úprava dopravy (i vratky) vrací reklamaci / výměnu (jako routy Medusy).
        Ok(order_id) => with_entity(&state, kind, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

async fn remove_shipping(State(state): St, Path((id, action_id)): Path<(String, String)>, req: Request, kind: Kind, inbound: bool) -> Response {
    let f = match prepare_empty(&state, req).await {
        Ok(f) => f,
        Err(r) => return r,
    };
    // Výměna maže dopravu vratky přes vratku, reklamace vlastním workflow.
    let r: ApiResult<String> = if inbound && kind == Kind::Exchange {
        let rid = match need_return(&state, kind, &id).await {
            Ok(r) => r,
            Err(e) => return e.into_response(),
        };
        tx!(state, |c| rt::remove_shipping(c, &rid, &action_id).await)
    } else {
        tx!(state, |c| sw::remove_shipping(c, kind, &id, &action_id).await)
    };
    match r {
        Ok(order_id) if inbound => with_return(&state, kind, &id, &order_id).await,
        Ok(order_id) => with_entity(&state, kind, &id, &order_id, f.as_deref()).await,
        Err(e) => e.into_response(),
    }
}

/// Potvrzení: route tělo nevaliduje ani nepoužije (`no_notification` se do workflow nedostane).
async fn confirm(State(state): St, Path(id): Path<String>, ctx: Ac, req: Request, kind: Kind) -> Response {
    let f = match prepare_empty(&state, req).await {
        Ok(f) => f,
        Err(r) => return r,
    };
    // Doprava vratky = vratná expedice u poskytovatele: poskytovatelé projektu ji neumí
    // (500 a osiřelá adresa jako v Meduse).
    let by = actor(&ctx);
    let shipped: ApiResult<bool> = tx!(state, |c| sw::confirm_return_shipping(c, kind, &id, by.as_deref()).await);
    match shipped {
        Ok(true) => {
            // Naměřeno (rs/feat-admin): u reklamace / výměny kompenzace nevrátí `updated_at` objednávky.
            let _ = sqlx::query(&format!(r#"update "order" set updated_at = now() where id = (select order_id from "{}" where id = $1)"#, kind.table())).bind(&id).execute(&state.db).await;
            return ApiError::Other(anyhow::anyhow!("poskytovatel dopravy neumí vratnou expedici (createReturnFulfillment)")).into_response();
        }
        Ok(false) => {}
        Err(e) => return e.into_response(),
    }
    let order_id: Option<String> = sqlx::query_scalar(&format!(r#"select order_id from "{}" where id = $1 and deleted_at is null"#, kind.table())).bind(&id).fetch_optional(&state.db).await.ok().flatten();
    let before = match &order_id {
        Some(o) => preview::preview(&state.db, o).await.ok().flatten(),
        None => None,
    };
    let r: ApiResult<sw::Confirmed> = tx!(state, |c| sw::confirm(c, kind, &id, by.as_deref()).await);
    match r {
        Ok(done) => {
            let pctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
            if let Err(e) = crate::order_engine::edit::create_or_update_collection(&pctx, &done.order_id).await {
                return e.into_response();
            }
            if !done.reservations.is_empty() {
                events::emit_stock(&state, &[], &done.reservations);
            }
            respond(
                async {
                    let mut out = Map::new();
                    out.insert("order_preview".into(), before.map(Value::Object).unwrap_or(Value::Null));
                    // `throwIfKeyNotFound` + vratka podle `return_id` vybraného v polích dotazu.
                    let ent = entity_of(&state, kind, &id, f.as_deref()).await?.ok_or_else(|| ApiError::NotFound(format!("{} id not found: {id}", kind.table())))?;
                    let rid = ent.get("return_id").and_then(Value::as_str).map(str::to_string);
                    out.insert(key(kind).into(), ent);
                    if let Some(rid) = rid {
                        out.insert("return".into(), super::returns::return_of(&state, &rid).await?);
                    }
                    Ok(Value::Object(out))
                }
                .await,
            )
        }
        Err(e) => e.into_response(),
    }
}

async fn cancel_begin(State(state): St, Path(id): Path<String>, req: Request, kind: Kind) -> Response {
    if let Some(r) = writes_off(&state) {
        return r;
    }
    // Route bez validátoru dotazu i těla.
    drop(req);
    let r: ApiResult<()> = tx!(state, |c| sw::cancel_begin(c, kind, &id).await);
    match r {
        Ok(()) => Json(json!({ "id": id, "object": key(kind), "deleted": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn cancel(State(state): St, Path(id): Path<String>, req: Request, kind: Kind) -> Response {
    let (_, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(r) => return r,
    };
    if let Err(e) = check(&b, &[("no_notification", T::Bool, false)], "") {
        return e.into_response();
    }
    let r: ApiResult<sw::Canceled> = tx!(state, |c| sw::cancel(c, kind, &id).await);
    match r {
        Ok(done) => {
            if !done.reservations.is_empty() {
                events::emit_stock(&state, &[], &done.reservations);
            }
            Json(json!({})).into_response()
        }
        Err(e) => e.into_response(),
    }
}
