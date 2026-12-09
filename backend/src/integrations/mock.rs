//! Místní mock server pro testy klientů a jobů — nikdy se nevolají skutečné
//! služby. Odpovědi jsou podle trasy `"METODA /cesta"` (bez query; `*` na konci
//! = předpona), každé volání se zaznamená (metoda, cesta, query, hlavičky, tělo).

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{body::Bytes, extract::State, http::HeaderMap, response::IntoResponse, Router};
use serde_json::Value;

#[derive(Clone, Debug)]
pub struct Reply {
    pub route: String,
    pub status: u16,
    pub body: Vec<u8>,
    pub content_type: String,
    pub delay: Option<Duration>,
    /// Kolikrát se smí použít (pak přijde na řadu další se stejnou trasou).
    pub times: Option<usize>,
}

impl Reply {
    pub fn json(route: &str, status: u16, body: Value) -> Self {
        Self {
            route: route.into(),
            status,
            body: body.to_string().into_bytes(),
            content_type: "application/json".into(),
            delay: None,
            times: None,
        }
    }

    pub fn text(route: &str, status: u16, body: &str) -> Self {
        Self {
            route: route.into(),
            status,
            body: body.as_bytes().to_vec(),
            content_type: "text/plain; charset=utf-8".into(),
            delay: None,
            times: None,
        }
    }

    pub fn with_type(mut self, ct: &str) -> Self {
        self.content_type = ct.into();
        self
    }

    pub fn delay_ms(mut self, ms: u64) -> Self {
        self.delay = Some(Duration::from_millis(ms));
        self
    }

    pub fn once(mut self) -> Self {
        self.times = Some(1);
        self
    }

    fn matches(&self, method: &str, path: &str) -> bool {
        let want = format!("{method} {path}");
        match self.route.strip_suffix('*') {
            Some(prefix) => want.starts_with(prefix),
            None => self.route == want,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Call {
    pub method: String,
    pub path: String,
    pub query: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Call {
    pub fn header(&self, name: &str) -> Option<String> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone())
    }

    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

#[derive(Default)]
struct Inner {
    replies: Vec<Reply>,
    calls: Vec<Call>,
}

pub struct MockServer {
    pub url: String,
    inner: Arc<Mutex<Inner>>,
    _task: tokio::task::JoinHandle<()>,
}

async fn handle(
    State(inner): State<Arc<Mutex<Inner>>>,
    method: axum::http::Method,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let call = Call {
        method: method.to_string(),
        path: uri.path().to_string(),
        query: uri.query().unwrap_or("").to_string(),
        headers: headers.iter().map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string())).collect(),
        body: body.to_vec(),
    };
    let reply = {
        let mut g = inner.lock().unwrap();
        let idx = g.replies.iter().position(|r| r.matches(&call.method, &call.path) && r.times != Some(0));
        let reply = idx.map(|i| {
            if let Some(t) = g.replies[i].times.as_mut() {
                *t -= 1;
            }
            g.replies[i].clone()
        });
        g.calls.push(call);
        reply
    };
    let Some(r) = reply else {
        return (axum::http::StatusCode::NOT_FOUND, [("content-type", "application/json".to_string())], b"{\"message\":\"mock: no route\"}".to_vec())
            .into_response();
    };
    if let Some(d) = r.delay {
        tokio::time::sleep(d).await;
    }
    (axum::http::StatusCode::from_u16(r.status).unwrap(), [("content-type", r.content_type)], r.body).into_response()
}

impl MockServer {
    pub async fn start(replies: Vec<Reply>) -> Self {
        let inner = Arc::new(Mutex::new(Inner { replies, calls: vec![] }));
        let app = Router::new().fallback(handle).with_state(inner.clone());
        let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self { url, inner, _task: task }
    }

    pub fn calls(&self) -> Vec<Call> {
        self.inner.lock().unwrap().calls.clone()
    }

    /// Volání na trasu (`"POST /api/internal/email/send"`).
    pub fn calls_to(&self, route: &str) -> Vec<Call> {
        self.calls().into_iter().filter(|c| format!("{} {}", c.method, c.path) == route).collect()
    }

    pub fn add(&self, r: Reply) {
        self.inner.lock().unwrap().replies.push(r);
    }
}
