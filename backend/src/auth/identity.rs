//! Tabulky auth modulu Medusy: `auth_identity` (+ `app_metadata` s `customer_id`),
//! `provider_identity` (`entity_id` = e-mail, heslo v `provider_metadata.password`)
//! a `auth_password_reset_token` (jednorázové tokeny obnovy hesla, otisk SHA-256 z `jti`).

use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Row, Transaction};

use crate::{
    auth::jwt,
    error::{ApiError, ApiResult},
    ids,
};

pub const EMAILPASS: &str = "emailpass";

#[derive(Clone, Debug)]
pub struct Identity {
    pub auth_identity_id: String,
    pub app_metadata: Option<Value>,
    pub provider_identity_id: String,
    pub entity_id: String,
    pub provider_metadata: Option<Value>,
    pub user_metadata: Option<Value>,
}

impl Identity {
    pub fn password_hash(&self) -> Option<&str> {
        self.provider_metadata.as_ref()?.get("password")?.as_str()
    }
}

const SELECT: &str = "select a.id as auth_identity_id, a.app_metadata, p.id as provider_identity_id, p.entity_id, \
     p.provider_metadata, p.user_metadata \
     from provider_identity p join auth_identity a on a.id = p.auth_identity_id \
     where p.deleted_at is null and a.deleted_at is null";

fn from_row(r: &sqlx::postgres::PgRow) -> Identity {
    Identity {
        auth_identity_id: r.get("auth_identity_id"),
        app_metadata: r.get("app_metadata"),
        provider_identity_id: r.get("provider_identity_id"),
        entity_id: r.get("entity_id"),
        provider_metadata: r.get("provider_metadata"),
        user_metadata: r.get("user_metadata"),
    }
}

/// `authIdentityService.retrieve({ entity_id })` providera — e-mail přesně, jak přišel.
pub async fn find(pool: &PgPool, entity_id: &str, provider: &str) -> ApiResult<Option<Identity>> {
    let rows = sqlx::query(&format!("{SELECT} and p.entity_id = $1 and p.provider = $2"))
        .bind(entity_id)
        .bind(provider)
        .fetch_all(pool)
        .await?;
    if rows.len() > 1 {
        return Err(ApiError::Invalid(format!("Multiple authIdentities found for entity_id \"{entity_id}\"")));
    }
    Ok(rows.first().map(from_row))
}

/// Identita podle id a její provider (pro obnovu tokenu).
pub async fn find_by_auth_identity(pool: &PgPool, auth_identity_id: &str, provider: &str) -> ApiResult<Option<Identity>> {
    let row = sqlx::query(&format!("{SELECT} and a.id = $1 and p.provider = $2 limit 1"))
        .bind(auth_identity_id)
        .bind(provider)
        .fetch_optional(pool)
        .await?;
    Ok(row.as_ref().map(from_row))
}

/// `app_metadata` identity (bez ohledu na providera) — `None`, když identita neexistuje.
pub async fn app_metadata(pool: &PgPool, auth_identity_id: &str) -> ApiResult<Option<Option<Value>>> {
    let row = sqlx::query("select app_metadata from auth_identity where id = $1 and deleted_at is null")
        .bind(auth_identity_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|r| r.get("app_metadata")))
}

/// Registrace: nová `auth_identity` (bez `app_metadata`) + `provider_identity` s heslem.
pub async fn create(pool: &PgPool, entity_id: &str, provider: &str, password_hash: &str) -> ApiResult<Identity> {
    let auth_id = ids::entity_id("authid");
    let prov_id = ids::ulid();
    let meta = json!({ "password": password_hash });
    let mut tx = pool.begin().await?;
    sqlx::query("insert into auth_identity (id, app_metadata, created_at, updated_at) values ($1, null, now(), now())")
        .bind(&auth_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "insert into provider_identity (id, entity_id, provider, auth_identity_id, user_metadata, provider_metadata, created_at, updated_at) \
         values ($1, $2, $3, $4, null, $5, now(), now())",
    )
    .bind(&prov_id)
    .bind(entity_id)
    .bind(provider)
    .bind(&auth_id)
    .bind(&meta)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Identity {
        auth_identity_id: auth_id,
        app_metadata: None,
        provider_identity_id: prov_id,
        entity_id: entity_id.to_string(),
        provider_metadata: Some(meta),
        user_metadata: None,
    })
}

/// Nové heslo: `provider_metadata = {...staré, password}` (jako emailpass `update`).
pub async fn set_password(pool: &PgPool, identity: &Identity, password_hash: &str) -> ApiResult<()> {
    let mut meta = match &identity.provider_metadata {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    };
    meta.insert("password".into(), Value::from(password_hash));
    sqlx::query("update provider_identity set provider_metadata = $2, updated_at = now() where id = $1")
        .bind(&identity.provider_identity_id)
        .bind(Value::Object(meta))
        .execute(pool)
        .await?;
    Ok(())
}

/// `setAuthAppMetadataStep`: `app_metadata.<actor>_id = value`; obsazený klíč je chyba.
pub async fn link_actor(tx: &mut Transaction<'_, Postgres>, auth_identity_id: &str, actor_type: &str, value: &str) -> ApiResult<()> {
    let row = sqlx::query("select app_metadata from auth_identity where id = $1 and deleted_at is null for update")
        .bind(auth_identity_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("AuthIdentity with id: {auth_identity_id} was not found")))?;
    let mut meta = match row.get::<Option<Value>, _>("app_metadata") {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let key = format!("{actor_type}_id");
    if meta.contains_key(&key) {
        return Err(ApiError::Other(anyhow::anyhow!("Key {key} already exists in app metadata")));
    }
    meta.insert(key, Value::from(value));
    sqlx::query("update auth_identity set app_metadata = $2, updated_at = now() where id = $1")
        .bind(auth_identity_id)
        .bind(Value::Object(meta))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Obsah přihlašovacího tokenu (`generateJwtTokenForAuthIdentity`). `with_actor = false`
/// je „actorless“ token (registrace): `actor_id` prázdné.
pub fn token_claims(identity: &Identity, actor_type: &str, provider: &str, with_actor: bool) -> Map<String, Value> {
    let key = format!("{actor_type}_id");
    let mut app = match &identity.app_metadata {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    };
    let entity = if with_actor { app.get(&key).cloned() } else { None };
    // `{...app_metadata, [key]: entityId}` — undefined v JSON zmizí, null zůstane.
    match &entity {
        Some(v) => {
            app.insert(key, v.clone());
        }
        None => {
            app.remove(&key);
        }
    }
    let actor_id = match &entity {
        Some(Value::Null) | None => Value::from(""),
        Some(v) => v.clone(),
    };
    let mut c = Map::new();
    c.insert("actor_id".into(), actor_id);
    c.insert("actor_type".into(), Value::from(actor_type));
    c.insert("auth_identity_id".into(), Value::from(identity.auth_identity_id.clone()));
    c.insert("auth_provider".into(), Value::from(provider));
    c.insert("app_metadata".into(), Value::Object(app));
    c.insert(
        "user_metadata".into(),
        match &identity.user_metadata {
            Some(v @ Value::Object(_)) => v.clone(),
            Some(v) if !v.is_null() => v.clone(),
            _ => Value::Object(Map::new()),
        },
    );
    c
}

/// Má identita zapnutý druhý faktor? (Pak přihlášení vyřizuje Medusa — výzva žije v její cache.)
pub async fn has_mfa(pool: &PgPool, auth_identity_id: &str) -> ApiResult<bool> {
    let n: i64 = sqlx::query_scalar(
        "select count(*) from auth_mfa_factor where auth_identity_id = $1 and status = 'enabled' and deleted_at is null",
    )
    .bind(auth_identity_id)
    .fetch_one(pool)
    .await?;
    Ok(n > 0)
}

pub fn token_hash(jti: &str) -> String {
    Sha256::digest(jti.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Platnost tokenu obnovy hesla (`RESET_PASSWORD_TOKEN_TTL_SECONDS`).
pub const RESET_TTL_SECS: i64 = 15 * 60;

/// `generateResetPasswordTokenWorkflow`: smaže staré tokeny identity, uloží otisk nového
/// `jti` a vrátí podepsaný JWT `{entity_id, provider, actor_type, purpose: "reset"}`.
pub async fn create_reset_token(
    pool: &PgPool,
    identity: &Identity,
    actor_type: &str,
    provider: &str,
    secret: &str,
) -> ApiResult<(String, String)> {
    let jti = ids::uuid_v4();
    let expires: DateTime<Utc> = Utc::now() + chrono::Duration::seconds(RESET_TTL_SECS);
    let mut tx = pool.begin().await?;
    sqlx::query("delete from auth_password_reset_token where provider_identity_id = $1")
        .bind(&identity.provider_identity_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "insert into auth_password_reset_token (id, auth_identity_id, provider_identity_id, entity_id, token_hash, expires_at, created_at, updated_at) \
         values ($1, $2, $3, $4, $5, $6, now(), now())",
    )
    .bind(ids::entity_id("authprt"))
    .bind(&identity.auth_identity_id)
    .bind(&identity.provider_identity_id)
    .bind(&identity.entity_id)
    .bind(token_hash(&jti))
    .bind(expires)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut c = Map::new();
    c.insert("entity_id".into(), Value::from(identity.entity_id.clone()));
    c.insert("provider".into(), Value::from(provider));
    c.insert("actor_type".into(), Value::from(actor_type));
    c.insert("purpose".into(), Value::from("reset"));
    let token = jwt::issue(c, secret, &format!("{RESET_TTL_SECS}s"), Some(&jti));
    Ok((token, jti))
}

/// `consumePasswordResetToken`: jednorázově spotřebuje token (smaže řádek). `false` = neplatný.
pub async fn consume_reset_token(pool: &PgPool, jti: &str, provider: &str, entity_id: &str) -> ApiResult<bool> {
    let mut tx = pool.begin().await?;
    let row = sqlx::query(
        "select t.id, t.expires_at, p.provider, p.entity_id from auth_password_reset_token t \
         join provider_identity p on p.id = t.provider_identity_id \
         where t.token_hash = $1 and t.deleted_at is null limit 1 for update of t",
    )
    .bind(token_hash(jti))
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else { return Ok(false) };
    let id: String = row.get("id");
    let expires: DateTime<Utc> = row.get("expires_at");
    if expires <= Utc::now() {
        sqlx::query("delete from auth_password_reset_token where id = $1").bind(&id).execute(&mut *tx).await?;
        tx.commit().await?;
        return Ok(false);
    }
    if row.get::<String, _>("provider") != provider || row.get::<String, _>("entity_id") != entity_id {
        return Ok(false);
    }
    sqlx::query("delete from auth_password_reset_token where id = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ident(app: Option<Value>) -> Identity {
        Identity {
            auth_identity_id: "authid_1".into(),
            app_metadata: app,
            provider_identity_id: "01X".into(),
            entity_id: "a@b.cz".into(),
            provider_metadata: None,
            user_metadata: None,
        }
    }

    #[test]
    fn claims_like_medusa_login() {
        let c = token_claims(&ident(Some(json!({"customer_id": "cus_1"}))), "customer", "emailpass", true);
        assert_eq!(
            Value::Object(c),
            json!({"actor_id":"cus_1","actor_type":"customer","auth_identity_id":"authid_1","auth_provider":"emailpass",
                   "app_metadata":{"customer_id":"cus_1"},"user_metadata":{}})
        );
    }

    #[test]
    fn claims_before_customer_exists() {
        let c = token_claims(&ident(None), "customer", "emailpass", true);
        assert_eq!(c["actor_id"], "");
        assert_eq!(c["app_metadata"], json!({}));
        let c = token_claims(&ident(Some(json!({"customer_id": "cus_1"}))), "customer", "emailpass", false);
        assert_eq!(c["actor_id"], "");
        assert_eq!(c["app_metadata"], json!({}));
    }

    #[test]
    fn reset_hash_is_sha256_hex() {
        assert_eq!(token_hash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}

/// Správce obchodu pro Studio (9. 12. 2026, FOM bez Medusy): `ADMIN_BOOTSTRAP_EMAIL` založí při
/// startu `user` + emailpass identitu s `app_metadata.user_id`, když pro ten e-mail ještě není.
/// Studio se hlásí tokenem (`STUDIO_SHARED_SECRET`, sub = e-mail), heslo je náhodné a nikde se
/// nepoužívá. Existujícího správce nechá být. Vrací `true`, když někoho založil.
/// Víc správců (majitel klienta, vývojář) = e-maily oddělené čárkou.
pub async fn ensure_bootstrap_admin(pool: &PgPool) -> ApiResult<bool> {
    let list = std::env::var("ADMIN_BOOTSTRAP_EMAIL").unwrap_or_default();
    let mut any = false;
    for email in list.split(',').map(|e| e.trim().to_lowercase()).filter(|e| e.contains('@')) {
        any |= ensure_admin_email(pool, &email).await?;
    }
    Ok(any)
}

async fn ensure_admin_email(pool: &PgPool, email: &str) -> ApiResult<bool> {
    let email = email.to_string();
    if find(pool, &email, "emailpass").await?.is_some() {
        return Ok(false);
    }
    let existing: Option<String> = sqlx::query_scalar("select id from \"user\" where lower(email) = $1 and deleted_at is null limit 1")
        .bind(&email)
        .fetch_optional(pool)
        .await?;
    let user_id = match existing {
        Some(id) => id,
        None => {
            let id = ids::entity_id("user");
            sqlx::query("insert into \"user\" (id, email, first_name, created_at, updated_at) values ($1, $2, 'Správce', now(), now())")
                .bind(&id)
                .bind(&email)
                .execute(pool)
                .await?;
            id
        }
    };
    let random = format!("{}{}", ids::ulid(), ids::ulid());
    let identity = create(pool, &email, "emailpass", &crate::auth::password::hash(&random)).await?;
    sqlx::query("update auth_identity set app_metadata = $2, updated_at = now() where id = $1")
        .bind(&identity.auth_identity_id)
        .bind(json!({ "user_id": user_id }))
        .execute(pool)
        .await?;
    Ok(true)
}
