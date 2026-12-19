//! Zásilkovna (Packeta) — REST/XML API `https://www.zasilkovna.cz/api/rest`.
//! Přepis `backend/src/modules/zasilkovnaFulfillment/service.ts`:
//! `createPacket` (podání na výdejní místo) a `cancelPacket` (storno).
//!
//! Tělo stavíme stejně jako `xml2js` `Builder` (deklarace, odsazení 2 mezery,
//! prázdná hodnota = `<tag/>`), odpověď čteme jako `Parser({explicitArray:false})`.
//! Bez opakování (jako TS): podání je nevratné.

use std::time::Duration;

pub const API_URL: &str = "https://www.zasilkovna.cz/api/rest";

#[derive(Clone, Debug)]
pub struct Config {
    /// `PACKETA_API_KEY` — v XML jako `apiPassword`.
    pub api_password: String,
    pub base_url: String,
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct PacketaError(pub String);

/// Hodnota uzlu pro stavbu XML: text, nebo vnořené prvky (pořadí zachované).
#[derive(Clone, Debug, PartialEq)]
pub enum Node {
    Text(String),
    Empty,
    Children(Vec<(String, Node)>),
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn build_node(out: &mut String, name: &str, node: &Node, depth: usize) {
    let pad = "  ".repeat(depth);
    match node {
        // xmlbuilder: prázdný text = samouzavírací prvek (jako `null` / `undefined`).
        Node::Empty => out.push_str(&format!("{pad}<{name}/>")),
        Node::Text(t) if t.is_empty() => out.push_str(&format!("{pad}<{name}/>")),
        Node::Text(t) => out.push_str(&format!("{pad}<{name}>{}</{name}>", escape(t))),
        Node::Children(c) => {
            out.push_str(&format!("{pad}<{name}>"));
            for (k, v) in c {
                out.push('\n');
                build_node(out, k, v, depth + 1);
            }
            out.push_str(&format!("\n{pad}</{name}>"));
        }
    }
}

/// `new Builder().buildObject({root: …})`.
pub fn build_xml(root: &str, node: &Node) -> String {
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n");
    build_node(&mut out, root, node, 0);
    out
}

/// Zjednodušený strom odpovědi.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Element {
    pub name: String,
    pub text: String,
    pub children: Vec<Element>,
}

impl Element {
    pub fn child(&self, name: &str) -> Option<&Element> {
        self.children.iter().find(|c| c.name == name)
    }
    pub fn text_of(&self, name: &str) -> Option<String> {
        self.child(name).map(|c| c.text.trim().to_string())
    }
}

fn unescape(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// Malý parser XML odpovědí Zásilkovny (prvky a text; atributy, CDATA a
/// komentáře se přeskočí).
pub fn parse_xml(xml: &str) -> Result<Element, PacketaError> {
    let mut stack: Vec<Element> = vec![Element::default()];
    let mut rest = xml;
    while let Some(lt) = rest.find('<') {
        let text = &rest[..lt];
        if let Some(top) = stack.last_mut() {
            top.text.push_str(&unescape(text));
        }
        rest = &rest[lt..];
        let gt = rest.find('>').ok_or_else(|| PacketaError("Zásilkovna: neplatné XML".into()))?;
        let tag = &rest[1..gt];
        rest = &rest[gt + 1..];
        if tag.starts_with('?') || tag.starts_with('!') {
            continue;
        }
        if let Some(name) = tag.strip_prefix('/') {
            let el = stack.pop().ok_or_else(|| PacketaError("Zásilkovna: neplatné XML".into()))?;
            if el.name != name.trim() {
                return Err(PacketaError("Zásilkovna: neplatné XML".into()));
            }
            stack.last_mut().ok_or_else(|| PacketaError("Zásilkovna: neplatné XML".into()))?.children.push(el);
            continue;
        }
        let self_closing = tag.ends_with('/');
        let name = tag.trim_end_matches('/').split_whitespace().next().unwrap_or("").to_string();
        let el = Element { name, ..Default::default() };
        if self_closing {
            stack.last_mut().ok_or_else(|| PacketaError("Zásilkovna: neplatné XML".into()))?.children.push(el);
        } else {
            stack.push(el);
        }
    }
    if stack.len() != 1 {
        return Err(PacketaError("Zásilkovna: neplatné XML".into()));
    }
    stack.pop().and_then(|r| r.children.into_iter().next()).ok_or_else(|| PacketaError("Zásilkovna: prázdná odpověď".into()))
}

/// Údaje zásilky (`packetAttributes`).
#[derive(Clone, Debug, Default)]
pub struct PacketAttributes {
    pub number: String,
    pub name: Option<String>,
    pub surname: Option<String>,
    pub company: String,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub address_id: i64,
    pub cod: f64,
    pub value: f64,
    pub weight: f64,
    pub currency: String,
    pub eshop: String,
}

fn opt(v: &Option<String>) -> Node {
    v.as_ref().map(|s| Node::Text(s.clone())).unwrap_or(Node::Empty)
}

fn num(v: f64) -> String {
    if v.fract() == 0.0 { format!("{}", v as i64) } else { format!("{v}") }
}

/// Tělo `createPacket` jako v TS (pořadí polí i `sendLabelToEmail`).
pub fn create_packet_xml(cfg: &Config, a: &PacketAttributes) -> String {
    let attrs = vec![
        ("number".to_string(), Node::Text(a.number.clone())),
        ("name".to_string(), opt(&a.name)),
        ("surname".to_string(), opt(&a.surname)),
        ("company".to_string(), Node::Text(a.company.clone())),
        ("sendLabelToEmail".to_string(), Node::Text("true".into())),
        ("email".to_string(), opt(&a.email)),
        ("phone".to_string(), opt(&a.phone)),
        ("addressId".to_string(), Node::Text(a.address_id.to_string())),
        ("cod".to_string(), Node::Text(num(a.cod))),
        ("value".to_string(), Node::Text(num(a.value))),
        ("weight".to_string(), Node::Text(num(a.weight))),
        ("currency".to_string(), Node::Text(a.currency.clone())),
        ("eshop".to_string(), Node::Text(a.eshop.clone())),
    ];
    build_xml(
        "createPacket",
        &Node::Children(vec![
            ("apiPassword".into(), Node::Text(cfg.api_password.clone())),
            ("packetAttributes".into(), Node::Children(attrs)),
        ]),
    )
}

#[derive(Clone, Debug, PartialEq)]
pub struct Packet {
    pub id: Option<String>,
    pub barcode: Option<String>,
}

async fn post(http: &reqwest::Client, cfg: &Config, body: String) -> Result<(bool, Element), PacketaError> {
    let res = http
        .post(&cfg.base_url)
        .body(body)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| PacketaError(format!("Zásilkovna neodpovídá: {e}")))?;
    let ok = res.status().is_success();
    let text = res.text().await.unwrap_or_default();
    Ok((ok, parse_xml(&text)?))
}

/// `createFulfillment` → `createPacket`.
pub async fn create_packet(http: &reqwest::Client, cfg: &Config, a: &PacketAttributes) -> Result<Packet, PacketaError> {
    let (ok, r) = post(http, cfg, create_packet_xml(cfg, a)).await?;
    if !ok || r.text_of("status").as_deref() != Some("ok") {
        let why = r.text_of("fault").or_else(|| r.text_of("string")).unwrap_or_else(|| "neznámá chyba".into());
        return Err(PacketaError(format!("Zásilkovna podání odmítla: {why}")));
    }
    let result = r.child("result");
    Ok(Packet {
        id: result.and_then(|x| x.text_of("id")),
        barcode: result.and_then(|x| x.text_of("barcode")),
    })
}

/// `cancelFulfillment` → `cancelPacket`.
pub async fn cancel_packet(http: &reqwest::Client, cfg: &Config, packet_id: &str) -> Result<(), PacketaError> {
    let body = build_xml(
        "cancelPacket",
        &Node::Children(vec![
            ("apiPassword".into(), Node::Text(cfg.api_password.clone())),
            ("packetId".into(), Node::Text(packet_id.into())),
        ]),
    );
    let (_, r) = post(http, cfg, body).await?;
    if r.text_of("status").as_deref() != Some("ok") {
        return Err(PacketaError(format!(
            "Zásilkovnu se nepodařilo stornovat: {}",
            r.text_of("fault").unwrap_or_else(|| "neznámá chyba".into())
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integrations::mock::{MockServer, Reply};

    #[test]
    fn xml_like_xml2js_builder() {
        // Výstup `new Builder().buildObject(...)` z xml2js 0.6.2 (viz modul).
        let x = build_xml(
            "createPacket",
            &Node::Children(vec![
                ("apiPassword".into(), Node::Text("k&<".into())),
                (
                    "packetAttributes".into(),
                    Node::Children(vec![("number".into(), Node::Text("42".into())), ("surname".into(), Node::Empty)]),
                ),
            ]),
        );
        assert_eq!(
            x,
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<createPacket>\n  <apiPassword>k&amp;&lt;</apiPassword>\n  <packetAttributes>\n    <number>42</number>\n    <surname/>\n  </packetAttributes>\n</createPacket>"
        );
    }

    #[test]
    fn parses_fault_and_ok() {
        let f = parse_xml(r#"<?xml version="1.0"?><response><status>fault</status><fault>PacketAttributesFault</fault><string>Invalid</string><detail><attributes><fault><name>addressId</name></fault></attributes></detail></response>"#).unwrap();
        assert_eq!(f.text_of("fault").as_deref(), Some("PacketAttributesFault"));
        let ok = parse_xml("<response><status>ok</status><result><id>1234567890</id><barcode>Z1234567890</barcode></result></response>").unwrap();
        assert_eq!(ok.child("result").unwrap().text_of("barcode").as_deref(), Some("Z1234567890"));
    }

    #[tokio::test]
    async fn create_and_cancel_against_mock() {
        let mock = MockServer::start(vec![
            Reply::text("POST /api/rest", 200, "<response><status>ok</status><result><id>77</id><barcode>Z77</barcode></result></response>")
                .with_type("text/xml")
                .once(),
            Reply::text("POST /api/rest", 200, "<response><status>fault</status><fault>CancelNotAllowedFault</fault></response>").with_type("text/xml"),
        ])
        .await;
        let http = reqwest::Client::new();
        let cfg = Config { api_password: "heslo".into(), base_url: format!("{}/api/rest", mock.url) };
        let a = PacketAttributes {
            number: "1042".into(),
            name: Some("Jana".into()),
            surname: Some("Nováková".into()),
            company: "Family of Move".into(),
            email: Some("jana@example.test".into()),
            phone: None,
            address_id: 1234,
            cod: 0.0,
            value: 1290.0,
            weight: 1.0,
            currency: "CZK".into(),
            eshop: "familyofmove.cz".into(),
        };
        let p = create_packet(&http, &cfg, &a).await.unwrap();
        assert_eq!(p, Packet { id: Some("77".into()), barcode: Some("Z77".into()) });
        let sent = mock.calls()[0].text();
        assert!(sent.contains("<apiPassword>heslo</apiPassword>") && sent.contains("<surname>Nováková</surname>") && sent.contains("<phone/>"), "{sent}");
        let e = cancel_packet(&http, &cfg, "77").await.unwrap_err();
        assert_eq!(e.0, "Zásilkovnu se nepodařilo stornovat: CancelNotAllowedFault");
        assert!(mock.calls()[1].text().contains("<packetId>77</packetId>"));
    }
}
