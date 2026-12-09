//! Parametr `fields` jako v Meduse (`FieldParser` z `@medusajs/framework`):
//!
//! - chybí → výchozí pole routy,
//! - `+pole` / ` pole` (mezera) / `*vztah` / `vztah.*` přidá k výchozím, `-pole` odebere
//!   (i všechno pod ním: `-variants` smaže `*variants` i `variants.title`),
//! - jakékoli holé `pole` nahradí výchozí úplně (předpony se pak jen odříznou),
//! - `id` je vždy, jakmile `fields` přišlo (i prázdné),
//! - `*vztah` = vztah se všemi svými poli — a se vším, co k němu Medusa (MikroORM)
//!   při serializaci přibalí; to už je věc sestavení JSONu, `project` to nechá být.
//!
//! Výsledek je strom, kterým se ořízne hotový JSON entity (`project`).

use std::collections::BTreeMap;

use serde_json::{Map, Value};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sel {
    /// Všechna pole téhle úrovně (`*vztah`).
    pub all: bool,
    pub children: BTreeMap<String, Sel>,
}

impl Sel {
    /// Přidá cestu `a.b.c`; `star` = poslední článek je vztah se všemi poli.
    fn add_path(&mut self, path: &str, star: bool) {
        let mut node = self;
        for part in path.split('.').filter(|p| !p.is_empty()) {
            node = node.children.entry(part.to_string()).or_default();
        }
        if star {
            node.all = true;
        }
    }

    /// Je klíč vybraný? (`all` pokrývá skaláry; vztahy musí být vyjmenované.)
    pub fn wants(&self, key: &str) -> bool {
        self.children.contains_key(key) || self.all
    }

    pub fn child(&self, key: &str) -> Option<&Sel> {
        self.children.get(key)
    }

    /// Chce volající vztah `key` (do hloubky)? Podle toho se rozhoduje, co načíst.
    pub fn wants_relation(&self, key: &str) -> bool {
        self.children.contains_key(key)
    }

    /// Chce vztah po cestě `a.b`?
    pub fn wants_path(&self, path: &str) -> bool {
        let mut node = self;
        for part in path.split('.') {
            match node.children.get(part) {
                Some(n) => node = n,
                None => return false,
            }
        }
        true
    }

    /// Přidá vztah se všemi poli (např. `variants.calculated_price`, když přijde `region_id`).
    pub fn add_star(&mut self, path: &str) {
        self.add_path(path, true);
    }
}

/// Sada polí po zpracování parametru — přesně jako `FieldParser.parse`:
/// (obyčejná pole, vztahy se všemi poli).
pub fn parse_list(fields: Option<&str>, defaults: &[&str]) -> (Vec<String>, Vec<String>) {
    let mut all: Vec<String> = defaults.iter().map(|s| s.to_string()).collect();
    if let Some(f) = fields {
        let custom: Vec<&str> = f.split(',').filter(|s| !s.is_empty()).collect();
        let modifier =
            |t: &str| t.starts_with('-') || t.starts_with('+') || t.starts_with(' ') || t.starts_with('*') || t.ends_with(".*");
        let replace = custom.is_empty() || custom.iter().any(|t| !modifier(t));
        if replace {
            all.clear();
            for t in &custom {
                let t = t.strip_prefix(['+', ' ', '-']).unwrap_or(t);
                push_unique(&mut all, t.to_string());
            }
        } else {
            for t in &custom {
                if t.starts_with('+') || t.starts_with(' ') {
                    let t = t.trim();
                    push_unique(&mut all, t.strip_prefix('+').unwrap_or(t).to_string());
                } else if let Some(name) = t.strip_prefix('-') {
                    all.retain(|f| {
                        let f = f.strip_prefix('*').unwrap_or(f);
                        !(f == name || f.starts_with(&format!("{name}.")))
                    });
                } else {
                    push_unique(&mut all, t.to_string());
                }
            }
        }
        push_unique(&mut all, "id".into());
    }
    let mut plain = Vec::new();
    let mut star = Vec::new();
    for f in all {
        if let Some(s) = f.strip_prefix('*') {
            push_unique(&mut star, s.to_string());
        } else if let Some(s) = f.strip_suffix(".*") {
            push_unique(&mut star, s.to_string());
        } else {
            plain.push(f);
        }
    }
    (plain, star)
}

fn push_unique(v: &mut Vec<String>, s: String) {
    if !v.contains(&s) {
        v.push(s);
    }
}

/// Sestaví výběr z výchozích polí routy a parametru `fields`.
pub fn parse(fields: Option<&str>, defaults: &[&str]) -> Sel {
    let (plain, star) = parse_list(fields, defaults);
    let mut sel = Sel::default();
    for p in &plain {
        sel.add_path(p, false);
    }
    for s in &star {
        sel.add_path(s, true);
    }
    sel
}

/// Ořízne objekt (nebo pole objektů) podle výběru. Skaláry podle `all` nebo jména;
/// vztahy (objekty / pole objektů) jen vyjmenované — kromě úrovně `all` (`*vztah`):
/// tam Medusa nechává všechno, co serializace vztahu přinesla, tak to necháme také.
pub fn project(v: &Value, sel: &Sel) -> Value {
    match v {
        Value::Array(items) => Value::Array(items.iter().map(|x| project(x, sel)).collect()),
        Value::Object(obj) => {
            let mut out = Map::new();
            for (k, val) in obj {
                let is_rel = matches!(val, Value::Array(a) if a.iter().any(Value::is_object))
                    || (val.is_object() && !is_json_column(k));
                if is_rel {
                    match sel.child(k) {
                        Some(child) => {
                            out.insert(k.clone(), project(val, child));
                        }
                        None if sel.all => {
                            out.insert(k.clone(), val.clone());
                        }
                        None => {}
                    }
                } else if sel.wants(k) {
                    out.insert(k.clone(), val.clone());
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Sloupce typu JSON (ne vztahy) — projdou jako skalár.
fn is_json_column(k: &str) -> bool {
    // `raw_*` = BigNumber Medusy (`raw_amount`, `raw_rounding`…), ostatní JSON sloupce podle jména.
    k.starts_with("raw_")
        || matches!(
            k,
            "metadata" | "data" | "context" | "rules" | "execution" | "configuration" | "app_metadata" | "user_metadata" | "provider_metadata"
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const REGION_DEFAULTS: &[&str] = &["id", "name", "currency_code", "created_at", "updated_at", "deleted_at", "metadata", "*countries"];

    fn region() -> Value {
        json!({"id":"reg_1","name":"CZ","currency_code":"czk","automatic_taxes":true,"metadata":{"a":1},
               "created_at":"t","updated_at":"t","deleted_at":null,
               "countries":[{"iso_2":"cz","name":"CZECH REPUBLIC","region_id":"reg_1"}]})
    }

    #[test]
    fn defaults_drop_unlisted_columns() {
        let v = project(&region(), &parse(None, REGION_DEFAULTS));
        assert!(v.get("automatic_taxes").is_none());
        assert_eq!(v["countries"][0]["iso_2"], "cz");
        assert_eq!(v["metadata"]["a"], 1);
    }

    #[test]
    fn plain_fields_replace_defaults() {
        let v = project(&region(), &parse(Some("id,name"), REGION_DEFAULTS));
        assert_eq!(v, json!({"id":"reg_1","name":"CZ"}));
    }

    #[test]
    fn plus_and_minus_modify_defaults() {
        let v = project(&region(), &parse(Some("+automatic_taxes,-metadata"), REGION_DEFAULTS));
        assert_eq!(v["automatic_taxes"], true);
        assert!(v.get("metadata").is_none());
        assert!(v.get("countries").is_some());
    }

    #[test]
    fn minus_removes_relation_and_its_subfields() {
        let sel = parse(Some("-countries"), REGION_DEFAULTS);
        assert!(!sel.wants_relation("countries"));
    }

    #[test]
    fn nested_field_selects_inside_relation() {
        let v = project(&region(), &parse(Some("id,countries.iso_2"), REGION_DEFAULTS));
        assert_eq!(v, json!({"id":"reg_1","countries":[{"iso_2":"cz"}]}));
    }

    #[test]
    fn leading_space_is_additive_like_medusa() {
        // Storefront posílá "*a, *b" — mezera za čárkou je modifikátor, ne náhrada.
        let (plain, star) = parse_list(Some("*category_children, *products"), &["id", "name"]);
        assert_eq!(plain, vec!["id", "name"]);
        assert_eq!(star, vec!["category_children", "products"]);
    }

    #[test]
    fn star_relation_keeps_nested_relations() {
        let v = json!({"id":"p","categories":[{"id":"c","parent_category":{"id":"x"}}]});
        let out = project(&v, &parse(Some("*categories"), &["id"]));
        assert_eq!(out["categories"][0]["parent_category"]["id"], "x");
    }
}
