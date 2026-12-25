# the content tests against the wasm that this source builds, as CI's "Rust content wasm" job does
bash rrkit/inst.sh $PWD || exit 9; tools/rust-mime/build-content-wasm.sh >/tmp/b 2>&1; x=$?; echo "build wasm rc $x"; [ $x = 0 ] || { tail -15 /tmp/b; exit 9; }
echo "committed wasm changed by the build: $(git diff --stat -- workers/mail-content/src/rust | wc -l)"; npm run test:rust -w @riaklo/mail-content >/tmp/t 2>&1; x=$?; grep -aE "^ℹ (tests|pass|fail|skipped)|^✖" /tmp/t | head; echo "content rust tests rc $x"; exit $x
