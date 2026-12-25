# web.sh SHARD [playwright args] : browser suite on the merge tree
bash rrkit/inst.sh $PWD || exit 9; export CI=1 WRANGLER_SEND_METRICS=false; npm exec -w @riaklo/mail-web -- svelte-kit sync >/dev/null 2>&1; npm exec -- playwright install --with-deps chromium >/tmp/pw 2>&1 || { tail -5 /tmp/pw; exit 9; }
s=$1; shift; cd apps/web; npx playwright test --shard=$s --reporter=line "$@" > /tmp/o 2>&1; x=$?; sed 's/\x1b\[[0-9;]*[A-Za-z]//g' /tmp/o | grep -aE "^ +[0-9]+ (passed|failed|skipped|flaky|did not run)|^ +\[.*›|Error:" | sort | uniq -c | cut -c1-230 | tail -40; echo "shard $s rc $x"; exit $x
