# the PR's browser tests against main's page, new star tests only
mkdir -p ~/base && tar xzf rrkit/base.tgz -C ~/base; cp ~/base/apps/web/src/routes/+page.svelte apps/web/src/routes/+page.svelte
exec bash rrkit/web.sh "$1" --timeout=20000 --project=desktop-light -g "star|first click|Archive|says so and works"
