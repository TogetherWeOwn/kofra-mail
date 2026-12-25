# inst.sh DIR : installs one checkout in place and gives it a git repository
cd $1 || exit 9; export WRANGLER_SEND_METRICS=false CI=1; git init -q . 2>/dev/null; printf 'rrkit\n' >> .git/info/exclude; git add -A; git -c user.name=v -c user.email=v@example.com commit -q --no-verify -m x
npm ci --ignore-scripts --no-audit --no-fund >/tmp/i 2>&1 && npm ci --prefix workers/mail-backend --ignore-scripts --no-audit --no-fund >>/tmp/i 2>&1 || { tail -5 /tmp/i; exit 9; }; echo "installed $1 node $(node -v)"
