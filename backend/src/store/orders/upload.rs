//! Nahrání souboru do úložiště jako modul souborů Medusy s poskytovatelem projektu
//! `modules/minio-file` (`createFiles` → `upload`): klíč = slug jména + `-` + ULID +
//! přípona, `PUT` do veřejného nebo soukromého bucketu (S3 SigV4, region `auto`),
//! adresa = `R2_PUBLIC_URL/<klíč>`, soukromý soubor `BACKEND_PUBLIC_URL/admin/soubory?klic=`.
//! Bez nastaveného úložiště (`R2_*`) vrátí chybu — volající s tím počítají (Medusa by
//! tehdy ukládala na disk; obchod i testy úložiště mají).

use anyhow::{anyhow, bail, Result};
use chrono::Utc;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// `toAscii`: diakritika pryč, ostatní ne-ASCII → `_`.
pub fn to_ascii(v: &str) -> String {
    crate::store::orders::claims::rules::bez_diakritiky_keep_case(v)
        .chars()
        .map(|c| if (' '..='~').contains(&c) { c } else { '_' })
        .collect()
}

/// `slugifyFilename`.
pub fn slugify(v: &str) -> String {
    let lower = to_ascii(v).to_lowercase();
    let mut out = String::new();
    let mut dash = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let t: String = out.trim_matches('-').chars().take(80).collect();
    if t.is_empty() { "soubor".into() } else { t }
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut m = Hmac::<Sha256>::new_from_slice(key).expect("HMAC");
    m.update(data.as_bytes());
    m.finalize().into_bytes().to_vec()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn uri_escape(s: &str, keep_slash: bool) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') || (keep_slash && b == b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `PUT /<bucket>/<key>` s podpisem SigV4 (cesta, ne virtuální hostitel — jako minio klient).
async fn put_object(http: &reqwest::Client, bucket: &str, key: &str, body: Vec<u8>, content_type: &str, meta_name: &str) -> Result<()> {
    let endpoint = env("R2_ENDPOINT").ok_or_else(|| anyhow!("R2_ENDPOINT chybí"))?;
    let access = env("R2_ACCESS_KEY_ID").ok_or_else(|| anyhow!("R2_ACCESS_KEY_ID chybí"))?;
    let secret = env("R2_SECRET_ACCESS_KEY").ok_or_else(|| anyhow!("R2_SECRET_ACCESS_KEY chybí"))?;
    let raw = if endpoint.to_ascii_lowercase().starts_with("http") { endpoint } else { format!("https://{endpoint}") };
    let url = url::Url::parse(&raw)?;
    let host = match (url.host_str(), url.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_string(),
        _ => bail!("neplatný R2_ENDPOINT"),
    };
    let path = format!("/{}/{}", uri_escape(bucket, false), uri_escape(key, true));
    let now = Utc::now();
    let long = now.format("%Y%m%dT%H%M%SZ").to_string();
    let short = now.format("%Y%m%d").to_string();
    let payload_hash = hex(&Sha256::digest(&body));
    let headers = [
        ("content-type", content_type.to_string()),
        ("host", host.clone()),
        ("x-amz-content-sha256", payload_hash.clone()),
        ("x-amz-date", long.clone()),
        ("x-amz-meta-original-filename", meta_name.to_string()),
    ];
    let canonical_headers: String = headers.iter().map(|(k, v)| format!("{k}:{}\n", v.trim())).collect();
    let signed: Vec<&str> = headers.iter().map(|(k, _)| *k).collect();
    let signed = signed.join(";");
    let canonical = format!("PUT\n{path}\n\n{canonical_headers}\n{signed}\n{payload_hash}");
    let scope = format!("{short}/auto/s3/aws4_request");
    let to_sign = format!("AWS4-HMAC-SHA256\n{long}\n{scope}\n{}", hex(&Sha256::digest(canonical.as_bytes())));
    let k = hmac(format!("AWS4{secret}").as_bytes(), &short);
    let k = hmac(&k, "auto");
    let k = hmac(&k, "s3");
    let k = hmac(&k, "aws4_request");
    let sig = hex(&hmac(&k, &to_sign));
    let auth = format!("AWS4-HMAC-SHA256 Credential={access}/{scope}, SignedHeaders={signed}, Signature={sig}");
    let res = http
        .put(format!("{}://{host}{path}", url.scheme()))
        .header("content-type", content_type)
        .header("x-amz-content-sha256", payload_hash)
        .header("x-amz-date", long)
        .header("x-amz-meta-original-filename", meta_name)
        .header("authorization", auth)
        .body(body)
        .send()
        .await?;
    if !res.status().is_success() {
        bail!("úložiště odmítlo soubor: HTTP {}", res.status().as_u16());
    }
    Ok(())
}

/// `safeName` / `safePhotoName` z rout s fotkami: diakritika pryč, jiné než `[A-Za-z0-9._-]`
/// → `-`, pomlčky sloučené, posledních 120 znaků, prázdné = `fallback`.
pub fn safe_name(name: &str, fallback: &str) -> String {
    let folded = crate::store::orders::claims::rules::bez_diakritiky_keep_case(name);
    let mut out = String::new();
    for c in folded.chars() {
        let c = if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' };
        if c == '-' && out.ends_with('-') {
            continue;
        }
        out.push(c);
    }
    let chars: Vec<char> = out.chars().collect();
    let tail: String = chars[chars.len().saturating_sub(120)..].iter().collect();
    if tail.is_empty() { fallback.into() } else { tail }
}

/// `fileModule.createFiles([{filename, mimeType, content, access}])` → adresa souboru.
pub async fn create_file(http: &reqwest::Client, filename: &str, mime: &str, bytes: Vec<u8>, private: bool) -> Result<String> {
    create_file_with_key(http, filename, mime, bytes, private).await.map(|(_, url)| url)
}

/// Totéž, i s klíčem souboru (`id` v odpovědi modulu souborů; soukromý s předponou `private/`).
pub async fn create_file_with_key(http: &reqwest::Client, filename: &str, mime: &str, bytes: Vec<u8>, private: bool) -> Result<(String, String)> {
    let (stem, ext) = match filename.rfind('.') {
        Some(i) if i > 0 => (&filename[..i], filename[i..].to_lowercase()),
        _ => (filename, String::new()),
    };
    let key = format!("{}-{}{ext}", slugify(stem), crate::ids::ulid());
    let private_bucket = env("R2_PRIVATE_BUCKET").filter(|_| private);
    let bucket = match &private_bucket {
        Some(b) => b.clone(),
        None => env("R2_BUCKET").ok_or_else(|| anyhow!("R2_BUCKET chybí"))?,
    };
    put_object(http, &bucket, &key, bytes, mime, &to_ascii(filename)).await?;
    if private_bucket.is_some() {
        let base = env("BACKEND_PUBLIC_URL").or_else(|| env("MEDUSA_BACKEND_URL")).unwrap_or_default();
        let url = format!("{}/admin/soubory?klic={}", base.trim_end_matches('/'), crate::email::encode_uri_component(&key));
        return Ok((format!("private/{key}"), url));
    }
    let public = env("R2_PUBLIC_URL").ok_or_else(|| anyhow!("R2_PUBLIC_URL chybí"))?;
    let encoded = key.split('/').map(crate::email::encode_uri_component).collect::<Vec<_>>().join("/");
    Ok((key, format!("{public}/{encoded}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_jako_minio() {
        assert_eq!(slugify("Protokol-REK-2026-75"), "protokol-rek-2026-75");
        assert_eq!(slugify("Růže v zahradě (1)"), "ruze-v-zahrade-1");
        assert_eq!(slugify("🌹"), "soubor");
    }
}
