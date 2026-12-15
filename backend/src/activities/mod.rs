//! Aktivity spolku (FOM): kroužky, tábory, děti, přihlášky, docházka, checklisty, doklady.
//! Vlastní modul Rustu (tabulky `act_*`, migrace `0003_activities`), zapíná `ACTIVITIES_ENABLED=1`.
//! Spec: `docs/aktivity-spec.md` (§1 datový model, §2 oprávnění, §3 API).
//!
//! Oprávnění (§2.3): Studio posílá token (`iss: valecms-studio`, HS256 `ACTIVITIES_SHARED_SECRET`,
//! jinak `STUDIO_SHARED_SECRET`): `owner`/`admin` = správce (vše), `member` s aktivním `act_staff`
//! (podle e-mailu) = trenér (jen routy pro trenéra a jen své skupiny), `member` bez něj = 403.
//! Běžný Bearer token správce obchodu (přihlášení e-mailem) = správce.

pub mod admin;
pub mod docs;
pub mod emails;
pub mod forms;
pub mod extras;
pub mod history;
pub mod io;
pub mod jobs;
pub mod library;
pub mod money;
pub mod notify;
pub mod payments;
pub mod registrations;
pub mod series;
pub mod sessions;
pub mod store;
pub mod trials;

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    Json, Router,
};
use serde_json::{json, Map, Value};
use sqlx::{postgres::PgRow, PgPool};

use crate::{auth::jwt, db::row_json, error::ApiError, AppState};

pub type Obj = Map<String, Value>;

pub fn enabled() -> bool {
    std::env::var("ACTIVITIES_ENABLED").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

/// Vlastní databáze aktivit (`ACTIVITIES_DATABASE_URL`) — aktivity a e-shop jsou oddělené
/// objekty; bez proměnné jde o tutéž databázi jako e-shop. Rodiče (`customer`) žijí v databázi
/// e-shopu, proto se jejich údaje dočítají zvlášť (`parents`), ne spojením tabulek.
static ACT_POOL: std::sync::OnceLock<Option<PgPool>> = std::sync::OnceLock::new();

pub fn act_db(s: &AppState) -> &PgPool {
    ACT_POOL
        .get_or_init(|| {
            std::env::var("ACTIVITIES_DATABASE_URL").ok().filter(|u| !u.trim().is_empty()).and_then(|u| {
                sqlx::postgres::PgPoolOptions::new().max_connections(5).connect_lazy(&u).map_err(|e| tracing::error!("aktivity: ACTIVITIES_DATABASE_URL: {e}")).ok()
            })
        })
        .as_ref()
        .unwrap_or(&s.db)
}

/// Tabulky aktivit ve vlastní databázi (nebo v databázi e-shopu) — při startu, jen se zápisem.
pub async fn ensure_schema(s: &AppState) {
    if !enabled() || !s.cfg.writes {
        return;
    }
    match crate::migrate::migrate_modules(act_db(s)).await {
        Ok(a) if !a.is_empty() => tracing::info!("aktivity: migrace {}", a.join(", ")),
        Ok(_) => {}
        Err(e) => tracing::error!("aktivity: migrace: {e:#}"),
    }
    // E-maily rodičům jdou kanálem `email` (poskytovatel `resend` = e-mailová služba storefrontu).
    // Databáze založená Medusou bez e-mailového modulu ho nemá — bez něj by žádný e-mail neodešel.
    if let Err(e) = sqlx::query(
        "insert into notification_provider (id, handle, name, is_enabled, channels, created_at, updated_at)
         select 'resend', 'resend', 'resend', true, '{email}', now(), now()
          where to_regclass('public.notification_provider') is not null
            and not exists (select 1 from notification_provider where 'email' = any(channels) and deleted_at is null)
         on conflict (id) do nothing",
    )
    .execute(&s.db)
    .await
    {
        tracing::warn!("aktivity: e-mailový poskytovatel: {e}");
    }
}

/// Rodiče z databáze e-shopu: `customer_id → {name, email, phone}`.
pub async fn parents(shop: &PgPool, ids: &[String]) -> Result<std::collections::HashMap<String, Value>, ApiError> {
    let rs = sqlx::query("select id, trim(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) as name, email, phone from customer where id = any($1)")
        .bind(ids)
        .fetch_all(shop)
        .await
        .map_err(db_err)?;
    use sqlx::Row;
    Ok(rs.iter().map(|r| (r.get::<String, _>("id"), json!({ "name": r.get::<Option<String>, _>("name"), "email": r.get::<Option<String>, _>("email"), "phone": r.get::<Option<String>, _>("phone") }))).collect())
}

/// Kdo volá admin aktivit.
#[derive(Clone, Debug)]
pub struct ActCtx {
    pub manager: bool,
    /// Majitel (role `owner` ve Studiu, nebo správce obchodu) — záloha dat.
    pub owner: bool,
    pub staff_id: Option<String>,
    /// Do auditu: `owner:<email>`, `staff:<id>`, `user:<id>`.
    pub actor: String,
}

impl ActCtx {
    pub fn require_manager(&self) -> Result<(), ApiError> {
        if self.manager { Ok(()) } else { Err(forbid("Tohle smí jen správce spolku.")) }
    }
}

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    if !enabled() {
        return Router::new();
    }
    let admin = admin::routes(Router::new())
        .merge(sessions::routes(Router::new()))
        .merge(series::routes(Router::new()))
        .merge(registrations::routes(Router::new()))
        .merge(money::routes(Router::new()))
        .merge(docs::routes(Router::new()))
        .merge(library::routes(Router::new()))
        .merge(io::routes(Router::new()))
        .merge(trials::admin_routes(Router::new()))
        .merge(extras::admin_routes(Router::new()))
        .merge(history::routes(Router::new()))
        .merge(emails::routes(Router::new()));
    // Podepsané odkazy na soubory (CSV, PDF) jsou mimo vrstvu oprávnění: oprávnění nese podpis.
    admin.route_layer(middleware::from_fn_with_state(state, act_auth)).merge(money::file_routes(Router::new()))
}

/// Routy pro rodiče (`/store/activities/*`, publishable key) a notifikace ComGate aktivit.
pub fn public_router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    if !enabled() {
        return Router::new();
    }
    store::router(state).merge(payments::hooks(Router::new()))
}

fn bearer(req: &Request) -> Option<String> {
    let h = req.headers().get(axum::http::header::AUTHORIZATION)?.to_str().ok()?;
    let mut it = h.split_whitespace();
    let (ty, t) = (it.next()?, it.next()?);
    ty.eq_ignore_ascii_case("bearer").then(|| t.to_string())
}

fn unauthorized(msg: &str) -> Response {
    (StatusCode::UNAUTHORIZED, Json(json!({ "message": msg }))).into_response()
}
fn forbidden(msg: &str) -> Response {
    (StatusCode::FORBIDDEN, Json(json!({ "type": "not_allowed", "message": msg }))).into_response()
}

/// Vrstva oprávnění routeru aktivit (§2.3).
async fn act_auth(State(state): State<Arc<AppState>>, mut req: Request, next: Next) -> Response {
    let Some(token) = bearer(&req) else { return unauthorized("Unauthorized") };
    // 1) Běžný token správce obchodu.
    if let Ok(c) = jwt::verify(&token, &state.cfg.jwt_secret) {
        if c.get("actor_type").and_then(Value::as_str) == Some("user") && c.get("actor_id").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
            let id = c.get("actor_id").and_then(Value::as_str).unwrap_or_default();
            req.extensions_mut().insert(ActCtx { manager: true, owner: true, staff_id: None, actor: format!("user:{id}") });
            return next.run(req).await;
        }
    }
    // 2) Token Studia.
    let secret = act_secret();
    let Some(secret) = secret else { return unauthorized("Unauthorized") };
    const SKEW: i64 = 30;
    let now = chrono::Utc::now().timestamp();
    let Ok(c) = jwt::verify_at(&token, &secret, now - SKEW) else { return unauthorized("Unauthorized") };
    let (Some(iat), Some(exp)) = (c.get("iat").and_then(Value::as_i64), c.get("exp").and_then(Value::as_i64)) else { return unauthorized("Unauthorized") };
    if c.get("iss").and_then(Value::as_str) != Some("valecms-studio") || exp - iat > 60 || iat > now + SKEW {
        return unauthorized("Unauthorized");
    }
    let email = c.get("sub").and_then(Value::as_str).map(|s| s.trim().to_lowercase()).unwrap_or_default();
    if email.is_empty() {
        return unauthorized("Unauthorized");
    }
    let ctx = match c.get("role").and_then(Value::as_str) {
        Some(r @ ("owner" | "admin")) => ActCtx { manager: true, owner: r == "owner", staff_id: None, actor: format!("owner:{email}") },
        Some("member") => {
            let staff: Option<String> = sqlx::query_scalar("select id from act_staff where email = $1 and active and deleted_at is null")
                .bind(&email)
                .fetch_optional(act_db(&state))
                .await
                .ok()
                .flatten();
            match staff {
                Some(id) => ActCtx { manager: false, owner: false, staff_id: Some(id.clone()), actor: format!("staff:{id}") },
                None => return forbidden(&format!("Účet {email} není trenér spolku.")),
            }
        }
        _ => return unauthorized("Unauthorized"),
    };
    req.extensions_mut().insert(ctx);
    next.run(req).await
}

// ── pomocné ──────────────────────────────────────────────────────────────────

pub fn rows(rs: Vec<PgRow>) -> Vec<Value> {
    rs.iter().map(|r| Value::Object(row_json(r))).collect()
}

/// Výpis přes `to_jsonb` (Postgres sám převede datumy a časy na text).
pub async fn json_rows(db: &PgPool, sql: &str) -> Result<Vec<Value>, ApiError> {
    sqlx::query_scalar(&format!("select to_jsonb(t) from ({sql}) t")).fetch_all(db).await.map_err(db_err)
}

pub fn list(items: Vec<Value>, count: i64) -> Response {
    Json(json!({ "items": items, "count": count })).into_response()
}

pub fn ok(v: Value) -> Response {
    Json(v).into_response()
}

pub fn err(e: impl Into<ApiError>) -> Response {
    e.into().into_response()
}

/// Tělo požadavku jako objekt (prázdné tělo = `{}`).
pub fn body_obj(bytes: &[u8]) -> Result<Obj, ApiError> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(Obj::new());
    }
    match serde_json::from_slice::<Value>(bytes) {
        Ok(Value::Object(m)) => Ok(m),
        _ => Err(ApiError::Invalid("Tělo požadavku musí být objekt JSON.".into())),
    }
}

/// Jen povolená pole; neznámé pole = 400.
pub fn pick(b: &Obj, allowed: &[&str]) -> Result<Obj, ApiError> {
    let mut out = Obj::new();
    for (k, v) in b {
        if !allowed.contains(&k.as_str()) {
            return Err(ApiError::Invalid(format!("Neznámé pole '{k}'.")));
        }
        out.insert(k.clone(), v.clone());
    }
    Ok(out)
}

/// `insert into <table> (<keys>) select <keys> from jsonb_populate_record(null::<table>, $1)` —
/// typy sloupců převede Postgres. Vrátí celý řádek.
pub async fn insert_row(db: &PgPool, table: &str, fields: &Obj) -> Result<Value, ApiError> {
    let cols: Vec<String> = fields.keys().map(|k| format!("\"{k}\"")).collect();
    let sql = format!(
        "insert into {table} ({c}) select {c} from jsonb_populate_record(null::{table}, $1) returning to_jsonb({table}.*)",
        c = cols.join(", ")
    );
    let v: Value = sqlx::query_scalar(&sql).bind(Value::Object(fields.clone())).fetch_one(db).await.map_err(db_err)?;
    Ok(v)
}

/// Změna vybraných sloupců (+ `updated_at`). `None` = řádek nenalezen.
pub async fn update_row(db: &PgPool, table: &str, id: &str, fields: &Obj) -> Result<Option<Value>, ApiError> {
    if fields.is_empty() {
        return sqlx::query_scalar(&format!("select to_jsonb(t) from {table} t where id = $1")).bind(id).fetch_optional(db).await.map_err(db_err);
    }
    let cols: Vec<String> = fields.keys().map(|k| format!("\"{k}\"")).collect();
    let sql = format!(
        "update {table} set ({c}, updated_at) = (select {c}, now() from jsonb_populate_record(null::{table}, $1)) where id = $2 returning to_jsonb({table}.*)",
        c = cols.join(", ")
    );
    sqlx::query_scalar(&sql).bind(Value::Object(fields.clone())).bind(id).fetch_optional(db).await.map_err(db_err)
}

/// Chyby databáze srozumitelně (unikátní hodnota, chybějící odkaz, neplatná hodnota).
pub fn db_err(e: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(d) = &e {
        let code = d.code().map(|c| c.to_string()).unwrap_or_default();
        let msg = d.message().to_string();
        return match code.as_str() {
            "23505" => ApiError::Duplicate(format!("Záznam už existuje ({}).", d.constraint().unwrap_or("unikátní hodnota"))),
            "23503" => ApiError::Invalid(format!("Odkaz na neexistující záznam ({}).", d.constraint().unwrap_or(""))),
            "23502" | "23514" | "22P02" | "22007" | "22008" | "22023" => ApiError::Invalid(format!("Neplatná hodnota: {msg}")),
            _ => ApiError::Other(anyhow::anyhow!(e)),
        };
    }
    ApiError::Other(anyhow::anyhow!(e))
}

/// Záznam do `act_audit` (chyba se jen zaloguje — audit nesmí shodit akci).
pub async fn audit(db: &PgPool, ctx: &ActCtx, action: &str, entity: &str, entity_id: &str, diff: Value) {
    if let Err(e) = sqlx::query("insert into act_audit (actor, action, entity, entity_id, diff) values ($1, $2, $3, $4, $5)")
        .bind(&ctx.actor)
        .bind(action)
        .bind(entity)
        .bind(entity_id)
        .bind(diff)
        .execute(db)
        .await
    {
        tracing::warn!("aktivity: audit {action} {entity} {entity_id}: {e}");
    }
}

/// Další číslo v řadě (`series`, rok) pod zámkem řádku.
pub async fn next_number(db: &PgPool, series: &str, year: i32) -> Result<i32, ApiError> {
    let n: i32 = sqlx::query_scalar(
        "insert into act_sequence (series, year, last) values ($1, $2, 1)
         on conflict (series, year) do update set last = act_sequence.last + 1 returning last",
    )
    .bind(series)
    .bind(year as i16)
    .fetch_one(db)
    .await
    .map_err(db_err)?;
    Ok(n)
}

/// 403 pro trenéra mimo jeho routy / skupiny (smlouva Studia: „403 trenérovi mimo jeho routy“).
pub fn forbid(msg: &str) -> ApiError {
    ApiError::Json(axum::http::StatusCode::FORBIDDEN, json!({ "type": "not_allowed", "message": msg }))
}

/// Výpis přes `to_jsonb` s parametry (všechny jako text; přetypování dělá SQL, např. `$1::date`).
pub async fn json_query(db: &PgPool, sql: &str, binds: &[String]) -> Result<Vec<Value>, ApiError> {
    let wrapped = format!("select to_jsonb(t) from ({sql}) t");
    let mut q = sqlx::query_scalar::<_, Value>(&wrapped);
    for b in binds {
        q = q.bind(b);
    }
    q.fetch_all(db).await.map_err(db_err)
}

/// Tajemství aktivit (podpis tokenů Studia i odkazů na soubory).
pub fn act_secret() -> Option<String> {
    std::env::var("ACTIVITIES_SHARED_SECRET").ok().filter(|s| s.len() >= 16).or_else(|| std::env::var("STUDIO_SHARED_SECRET").ok().filter(|s| s.len() >= 16))
}

/// Veřejná adresa backendu pro odkazy (`BACKEND_PUBLIC_URL`).
pub fn public_base() -> String {
    ["BACKEND_PUBLIC_URL", "MEDUSA_BACKEND_URL"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()))
        .unwrap_or_else(|| "http://localhost:9000".into())
        .trim_end_matches('/')
        .to_string()
}

/// Podepsaný odkaz na soubor aktivit, platí 5 minut: `{url, filename}` (smlouva Studia).
pub fn file_link(kind: &str, params: Value, filename: &str) -> Result<Value, ApiError> {
    file_link_ttl(kind, params, filename, "5m")
}

/// Totéž s jinou platností (`7d` pro odkaz v e-mailu).
pub fn file_link_ttl(kind: &str, params: Value, filename: &str, ttl: &str) -> Result<Value, ApiError> {
    let secret = act_secret().ok_or_else(|| ApiError::Other(anyhow::anyhow!("chybí ACTIVITIES_SHARED_SECRET")))?;
    let mut c = Obj::new();
    c.insert("k".into(), json!(kind));
    c.insert("p".into(), params);
    c.insert("f".into(), json!(filename));
    let tok = jwt::issue(c, &format!("files:{secret}"), ttl, None);
    Ok(json!({ "url": format!("{}/activities/files/{tok}", public_base()), "filename": filename }))
}

/// Ověří odkaz z `file_link` → `(kind, params, filename)`.
pub fn file_claims(token: &str) -> Option<(String, Value, String)> {
    let secret = act_secret()?;
    let c = jwt::verify(token, &format!("files:{secret}")).ok()?;
    Some((c.get("k")?.as_str()?.to_string(), c.get("p").cloned().unwrap_or(Value::Null), c.get("f")?.as_str()?.to_string()))
}

/// Dnešní datum (místní čas spolku).
pub fn today() -> chrono::NaiveDate {
    chrono::Local::now().date_naive()
}

/// Haléře → Kč (číslo; celé koruny jako celé číslo).
pub fn kc_i(minor: i64) -> Value {
    if minor % 100 == 0 { json!(minor / 100) } else { json!(minor as f64 / 100.0) }
}

/// Číslo z JSON (i z `numeric`, které `to_jsonb` vrací jako číslo).
pub fn num(v: &Value) -> i64 {
    v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)).or_else(|| v.as_str().and_then(|s| s.parse().ok())).unwrap_or(0)
}
