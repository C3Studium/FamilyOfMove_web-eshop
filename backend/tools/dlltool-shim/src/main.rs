//! Náhrada `dlltool` pro Rust na Windows GNU bez MinGW.
//!
//! Minimální Rust (`--profile minimal`, GNU) má `dlltool.exe`, ale ten potřebuje
//! assembler `as.exe`, který chybí → crates s `raw-dylib` (windows-sys 0.60+, tokio,
//! chrono…) se nepřeloží. Tahle náhrada vyrobí importní knihovnu sama přes
//! `ar_archive_writer` (totéž, co rustc používá pro MSVC).
//!
//! rustc ji volá: dlltool -d X.def -D kernel32.dll -l out.lib -m i386:x86-64 -f --64 ...
//!
//! Instalace: `cargo build --release` tady a `target/release` dát do PATH
//! před toolchain (viz backend-rs/README.md).

use std::{fs, io::Cursor, process::exit};

use ar_archive_writer::{write_import_library, COFFShortExport, MachineTypes};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut def = None;
    let mut dll = None;
    let mut out = None;
    let mut machine = MachineTypes::AMD64;
    let mut i = 0;
    while i < args.len() {
        let next = args.get(i + 1).cloned();
        match args[i].as_str() {
            "-d" | "--input-def" => {
                def = next;
                i += 1
            }
            "-D" | "--dllname" => {
                dll = next;
                i += 1
            }
            "-l" | "--output-lib" => {
                out = next;
                i += 1
            }
            "-m" | "--machine" => {
                machine = match next.as_deref() {
                    Some("i386") => MachineTypes::I386,
                    Some("arm64") => MachineTypes::ARM64,
                    _ => MachineTypes::AMD64,
                };
                i += 1
            }
            "-f" | "--temp-prefix" | "-S" | "--as" => i += 1,
            _ => {}
        }
        i += 1;
    }
    let (Some(def), Some(dll), Some(out)) = (def, dll, out) else {
        eprintln!("dlltool-shim: potřebuji -d <def> -D <dll> -l <lib>");
        exit(1);
    };
    let text = fs::read_to_string(&def).unwrap_or_else(|e| {
        eprintln!("dlltool-shim: {def}: {e}");
        exit(1)
    });

    let mut exports = Vec::new();
    for line in text.lines() {
        let line = line.split(';').next().unwrap_or("").trim();
        if line.is_empty() || line.starts_with("LIBRARY") || line.starts_with("EXPORTS") || line.starts_with("NAME") {
            continue;
        }
        let mut toks = line.split_whitespace();
        let Some(name) = toks.next() else { continue };
        let mut e = COFFShortExport {
            name: name.to_string(),
            ext_name: None,
            symbol_name: None,
            import_name: None,
            export_as: None,
            ordinal: 0,
            noname: false,
            data: false,
            private: false,
            constant: false,
        };
        for t in toks {
            match t {
                "NONAME" | "@NONAME" => e.noname = true,
                "DATA" => e.data = true,
                "PRIVATE" => e.private = true,
                "CONSTANT" => e.constant = true,
                t if t.starts_with('@') => e.ordinal = t[1..].parse().unwrap_or(0),
                _ => {}
            }
        }
        exports.push(e);
    }

    let dll = unique_case(&dll, &out);
    let mut buf = Cursor::new(Vec::new());
    if let Err(e) = write_import_library(&mut buf, &dll, &exports, machine, true, true, &[]) {
        eprintln!("dlltool-shim: {e}");
        exit(1);
    }
    if let Err(e) = fs::write(&out, buf.into_inner()) {
        eprintln!("dlltool-shim: {out}: {e}");
        exit(1);
    }
}

/// Jméno DLL s velikostí písmen podle výstupní knihovny (`kernel32.dll` → `KeRNel32.dLl`).
///
/// Každá crate s `raw-dylib` (windows-link: windows-sys 0.60+, chrono…) dostane vlastní
/// importní knihovnu pro tutéž DLL. Symbol popisovače se odvozuje ze jména
/// (`__IMPORT_DESCRIPTOR_kernel32`), takže GNU ld vezme popisovač jen z první knihovny;
/// importy z druhé (`SORT(*)` je řadí podle archivu) zůstanou bez popisovače, loader je
/// nenaváže a program spadne hned při startu (skok na RVA jména, 0xc0000005).
/// Jiná velikost písmen = jiný symbol = každá knihovna má svůj popisovač; Windows
/// jména DLL porovnává bez ohledu na velikost písmen.
fn unique_case(dll: &str, salt: &str) -> String {
    // FNV-1a z cesty výstupu (obsahuje hash crate → stabilní a pro každou crate jiné).
    let mut h: u64 = 0xcbf29ce484222325;
    for b in salt.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    let mut bit = 0;
    dll.chars()
        .map(|c| {
            if !c.is_ascii_alphabetic() {
                return c;
            }
            let up = (h >> (bit % 64)) & 1 == 1;
            bit += 1;
            if up { c.to_ascii_uppercase() } else { c.to_ascii_lowercase() }
        })
        .collect()
}
