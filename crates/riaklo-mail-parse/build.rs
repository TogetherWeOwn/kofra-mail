//! Generates the HTML entity table from the TypeScript table the Worker uses
//! today (`postal-mime-entities.ts`, PostalMime 2.7.6's map), so the two cannot
//! drift while both exist. The table moves into this crate when the TypeScript
//! is deleted.

use std::fmt::Write as _;
use std::path::PathBuf;

const EXPECTED_ENTRIES: usize = 2231;

fn main() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("manifest dir"));
    let source = manifest.join("../../workers/mail-backend/src/postal-mime-entities.ts");
    println!("cargo:rerun-if-changed={}", source.display());
    let text = std::fs::read_to_string(&source).expect("read the entity table");

    let mut entries: Vec<(String, Vec<u16>)> = Vec::new();
    for line in text.lines() {
        let Some(rest) = line.strip_prefix("    '&") else {
            continue;
        };
        let (name, rest) = rest.split_once("': '").expect("entity line shape");
        // The name is written into generated Rust source below, so it must not need escaping.
        assert!(
            name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b';'),
            "entity names are alphanumeric, with an optional ;"
        );
        let value = rest
            .strip_suffix("',")
            .or_else(|| rest.strip_suffix('\''))
            .expect("entity value end");
        let mut units = Vec::new();
        let mut escapes = value.split("\\u");
        assert_eq!(
            escapes.next(),
            Some(""),
            "entity values are only \\u escapes"
        );
        for hex in escapes {
            assert_eq!(hex.len(), 4, "entity escape width");
            units.push(u16::from_str_radix(hex, 16).expect("entity escape digits"));
        }
        entries.push((format!("&{name}"), units));
    }
    assert_eq!(entries.len(), EXPECTED_ENTRIES, "entity table size changed");
    entries.sort();
    entries.dedup_by(|a, b| a.0 == b.0);
    assert_eq!(entries.len(), EXPECTED_ENTRIES, "entity names are unique");

    let mut out = String::from("pub static ENTITIES: &[(&str, &[u16])] = &[\n");
    for (name, units) in &entries {
        let list: Vec<String> = units.iter().map(|u| format!("0x{u:04X}")).collect();
        writeln!(out, "    (\"{name}\", &[{}]),", list.join(", ")).expect("write");
    }
    out.push_str("];\n");
    let dest = PathBuf::from(std::env::var("OUT_DIR").expect("out dir")).join("entities.rs");
    std::fs::write(dest, out).expect("write the entity table");
}
