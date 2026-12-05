#!/usr/bin/env bash
# Builds the release wasm of the content crate and copies it where the mail-content Worker imports it.
# CI runs this and fails if the committed copy differs: run it and commit the result after any change
# to crates/riaklo-mail-content.
#
# The std library's panic locations are embedded in the module. A machine with the rust-src
# component writes its own sysroot path there, and one without writes /rustc/<hash>/..., so the
# sysroot path is remapped to the second form to make the output identical on every machine. The
# working directory and the cargo registry are remapped for the same reason.
set -euo pipefail
cd "$(dirname "$0")/../.."
sysroot="$(rustc --print sysroot)"
hash="$(rustc -vV | sed -n 's/^commit-hash: //p')"
export RUSTFLAGS="--remap-path-prefix=${sysroot}/lib/rustlib/src/rust=/rustc/${hash} --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}/registry/src=/cargo-registry --remap-path-prefix=$PWD=/src${RUSTFLAGS:+ $RUSTFLAGS}"
cargo build --locked --release --target wasm32-unknown-unknown -p riaklo-mail-content
cp target/wasm32-unknown-unknown/release/riaklo_mail_content.wasm workers/mail-content/src/rust/riaklo_mail_content.wasm
