//! `POST /admin/uploads` — nahrání fotek a souborů (Medusa `api/admin/uploads`,
//! `uploadFilesWorkflow` → modul souborů s poskytovatelem projektu `minio-file`).
//!
//! Tělo `multipart/form-data` s poli `files` (multer `upload.array("files")`). Každý soubor
//! jde do veřejného bucketu pod klíčem `slug-jména-ULID.přípona` (`store::orders::upload`),
//! odpověď `{files: [{id: klíč, url}]}` v pořadí souborů. Do databáze se nic nezapisuje.
//! Cokoli neobvyklého (jiné pole se souborem, `filename*`, chybějící typ, žádný soubor)
//! vyřídí Medusa — i s její přesnou chybou.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::json;

use super::Raw;
use crate::{error::ApiError, store::orders::upload, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/uploads", post(uploads))
}

/// Jeden soubor z formuláře.
pub struct Part {
    pub field: String,
    pub filename: Option<String>,
    pub content_type: Option<String>,
    pub data: Vec<u8>,
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    (from..=hay.len() - needle.len()).find(|&i| &hay[i..i + needle.len()] == needle)
}

/// Parametr hlavičky `name="…"` (bez `filename*` — ten → `None` celé části).
fn header_param(line: &str, key: &str) -> Option<String> {
    let pat = format!("{key}=\"");
    let mut search = 0;
    while let Some(i) = line[search..].find(&pat).map(|i| i + search) {
        // `name=` nesmí být konec `filename=`.
        let before = line[..i].chars().last();
        if before.is_none() || matches!(before, Some(' ' | ';')) {
            let rest = &line[i + pat.len()..];
            let end = rest.find('"')?;
            return Some(rest[..end].to_string());
        }
        search = i + pat.len();
    }
    None
}

/// Rozbor `multipart/form-data`. `None` = tvar, se kterým si poradí jen Medusa.
pub fn parse_multipart(content_type: &str, body: &[u8]) -> Option<Vec<Part>> {
    let boundary = content_type.split(';').map(str::trim).find_map(|p| p.strip_prefix("boundary="))?.trim_matches('"').to_string();
    if !content_type.trim_start().to_ascii_lowercase().starts_with("multipart/form-data") || boundary.is_empty() {
        return None;
    }
    let delim = format!("--{boundary}").into_bytes();
    let mut parts = Vec::new();
    let mut pos = find(body, &delim, 0)? + delim.len();
    loop {
        if body.get(pos..pos + 2) == Some(b"--") {
            break;
        }
        // CRLF za oddělovačem.
        if body.get(pos..pos + 2) != Some(b"\r\n") {
            return None;
        }
        pos += 2;
        let head_end = find(body, b"\r\n\r\n", pos)?;
        let head = std::str::from_utf8(&body[pos..head_end]).ok()?;
        let next = find(body, &[b"\r\n".as_slice(), &delim].concat(), head_end + 4)?;
        let data = body[head_end + 4..next].to_vec();
        let (mut field, mut filename, mut ctype) = (None, None, None);
        for line in head.split("\r\n") {
            let (k, v) = line.split_once(':')?;
            match k.trim().to_ascii_lowercase().as_str() {
                "content-disposition" => {
                    if v.contains("filename*") {
                        return None;
                    }
                    field = header_param(v, "name");
                    filename = header_param(v, "filename");
                }
                "content-type" => ctype = Some(v.trim().to_string()),
                _ => {}
            }
        }
        parts.push(Part { field: field?, filename, content_type: ctype, data });
        pos = next + 2 + delim.len();
    }
    Some(parts)
}

async fn uploads(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 64 * 1024 * 1024).await.unwrap_or_default();
    let raw = Raw { method: parts.method, uri: parts.uri, headers: parts.headers, body: bytes };
    let ct = raw.headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    // Jiné tělo než formulář = žádné soubory (jako multer).
    let form = parse_multipart(&ct, &raw.body).unwrap_or_default();
    let files: Vec<&Part> = form.iter().filter(|p| p.filename.is_some()).collect();
    // Soubor v jiném poli multer odmítne („Unexpected field“ → 500 neznámá chyba).
    if files.iter().any(|p| p.field != "files") {
        return ApiError::Json(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "code": "unknown_error", "type": "unknown_error", "message": "An unknown error occurred." }),
        )
        .into_response();
    }
    let files: Vec<&Part> = files.into_iter().filter(|p| p.filename.as_deref() != Some("")).collect();
    if files.is_empty() {
        return ApiError::Invalid("No files were uploaded".into()).into_response();
    }
    let mut out = Vec::with_capacity(files.len());
    for f in files {
        let name = f.filename.clone().unwrap_or_default();
        let mime = f.content_type.clone().unwrap_or_else(|| "text/plain".into());
        match upload::create_file_with_key(&state.http, &name, &mime, f.data.clone(), false).await {
            Ok((key, url)) => out.push(json!({ "id": key, "url": url })),
            Err(e) => return ApiError::Json(axum::http::StatusCode::INTERNAL_SERVER_ERROR, json!({ "type": "unexpected_state", "message": format!("Failed to upload file: {e}") })).into_response(),
        }
    }
    Json(json!({ "files": out })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formular_se_dvema_soubory() {
        let body = b"--XB\r\nContent-Disposition: form-data; name=\"files\"; filename=\"R\xc5\xafze.JPG\"\r\nContent-Type: image/jpeg\r\n\r\nABC\r\n--XB\r\nContent-Disposition: form-data; name=\"files\"; filename=\"b.png\"\r\nContent-Type: image/png\r\n\r\n\r\nX\r\n--XB--\r\n";
        let parts = parse_multipart("multipart/form-data; boundary=XB", body).unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].filename.as_deref(), Some("Růze.JPG"));
        assert_eq!(parts[0].data, b"ABC");
        assert_eq!(parts[1].data, b"\r\nX");
        assert_eq!(parts[1].field, "files");
    }
}
