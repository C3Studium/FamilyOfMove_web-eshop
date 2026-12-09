//! Úložiště souborů (R2 / MinIO) — jen to, co joby potřebují: smazání souboru
//! jako `deleteFiles([id])` modulu souborů Medusy (`backend/src/modules/minio-file`,
//! `delete` → `removeObject`). S3 REST, path-style, podpis AWS SigV4 (čistý Rust).
//!
//! Nastavení stejné jako `medusa-config.js`: `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`,
//! `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_PRIVATE_BUCKET` (region `auto`), jinak
//! `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET`
//! (výchozí `medusa-media`, region `us-east-1`). Bez nich soubory leží na disku
//! Medusy (`@medusajs/file-local`) a Rust k nim nemá přístup — vrací chybu.
//! Klíč s předponou `private/` patří do soukromého bucketu.

use anyhow::{anyhow, bail, Result};
use chrono::Utc;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::provoz::Ctx;

const PRIVATE_KEY_PREFIX: &str = "private/";

struct Store {
    endpoint: String,
    access: String,
    secret: String,
    bucket: String,
    private_bucket: Option<String>,
    region: String,
}

fn var(n: &str) -> Option<String> {
    std::env::var(n).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn store() -> Option<Store> {
    if let (Some(e), Some(a), Some(s), Some(b), Some(_)) =
        (var("R2_ENDPOINT"), var("R2_ACCESS_KEY_ID"), var("R2_SECRET_ACCESS_KEY"), var("R2_BUCKET"), var("R2_PUBLIC_URL"))
    {
        return Some(Store { endpoint: e, access: a, secret: s, bucket: b, private_bucket: var("R2_PRIVATE_BUCKET"), region: "auto".into() });
    }
    if let (Some(e), Some(a), Some(s)) = (var("MINIO_ENDPOINT"), var("MINIO_ACCESS_KEY"), var("MINIO_SECRET_KEY")) {
        return Some(Store {
            endpoint: e,
            access: a,
            secret: s,
            bucket: var("MINIO_BUCKET").unwrap_or_else(|| "medusa-media".into()),
            private_bucket: None,
            region: "us-east-1".into(),
        });
    }
    None
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn hmac(key: &[u8], msg: &str) -> Vec<u8> {
    let mut m = Hmac::<Sha256>::new_from_slice(key).expect("hmac");
    m.update(msg.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// URI encoding podle SigV4 (zachová `/` v cestě).
fn uri_encode(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~/".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// `fileModule.deleteFiles([fileKey])` — chybějící objekt není chyba (S3 vrací 204).
pub async fn delete_file(ctx: &Ctx, file_key: &str) -> Result<()> {
    if file_key.is_empty() {
        bail!("No file key provided");
    }
    let st = store().ok_or_else(|| anyhow!("soubory leží na disku Medusy (file-local) — Rust je smazat neumí"))?;
    let (bucket, key) = match (&st.private_bucket, file_key.strip_prefix(PRIVATE_KEY_PREFIX)) {
        (Some(pb), Some(rest)) => (pb.clone(), rest.to_string()),
        _ => (st.bucket.clone(), file_key.to_string()),
    };
    let base = if st.endpoint.contains("://") { st.endpoint.trim_end_matches('/').to_string() } else { format!("https://{}", st.endpoint) };
    let url = reqwest::Url::parse(&base)?;
    let host = match url.port() {
        Some(p) => format!("{}:{p}", url.host_str().unwrap_or("")),
        None => url.host_str().unwrap_or("").to_string(),
    };
    let path = uri_encode(&format!("/{bucket}/{key}"));
    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let day = now.format("%Y%m%d").to_string();
    let payload = hex(&Sha256::digest(b""));
    let canonical = format!("DELETE\n{path}\n\nhost:{host}\nx-amz-content-sha256:{payload}\nx-amz-date:{amz_date}\n\nhost;x-amz-content-sha256;x-amz-date\n{payload}");
    let scope = format!("{day}/{}/s3/aws4_request", st.region);
    let to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}", hex(&Sha256::digest(canonical.as_bytes())));
    let k = hmac(&hmac(&hmac(&hmac(format!("AWS4{}", st.secret).as_bytes(), &day), &st.region), "s3"), "aws4_request");
    let signature = hex(&hmac(&k, &to_sign));
    let res = ctx
        .http
        .delete(format!("{}://{host}{path}", url.scheme()))
        .header("x-amz-date", &amz_date)
        .header("x-amz-content-sha256", &payload)
        .header(
            "authorization",
            format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature={signature}", st.access),
        )
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await;
    // Jako provider Medusy: neúspěch se zaloguje, nevyhazuje se.
    match res {
        Ok(r) if r.status().is_success() || r.status().as_u16() == 404 => {
            tracing::info!("Successfully deleted file {key} from bucket {bucket}")
        }
        Ok(r) => tracing::warn!("Failed to delete file {file_key}: HTTP {}", r.status().as_u16()),
        Err(e) => tracing::warn!("Failed to delete file {file_key}: {e}"),
    }
    Ok(())
}
