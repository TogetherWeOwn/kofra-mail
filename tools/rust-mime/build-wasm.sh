#!/usr/bin/env bash
# Builds the release wasm of the parse crate and copies it where the Worker imports it.
# CI rebuilds it and fails if the committed copy differs: run this and commit the result
# after any change to crates/riaklo-mail-parse or the entity table.
set -euo pipefail
cd "$(dirname "$0")/../.."
cargo build --locked --release --target wasm32-unknown-unknown -p riaklo-mail-parse
cp target/wasm32-unknown-unknown/release/riaklo_mail_parse.wasm workers/mail-backend/src/rust/riaklo_mail_parse.wasm
