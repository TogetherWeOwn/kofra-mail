# Mail limiter verification (R2)

Run from the repository root with Node.js 24. The clients print only `bucket PASS` or `bucket FAIL` and exit 1 if any selected bucket fails. Save those lines as the environment's receipt. **Running any of these checks against production requires the owner's approval.** No tool enables a flag or deploys a Worker.

## Step 1: both outbound flags off

1. Put `CLOUDFLARE_ACCOUNT_ID` and a Workers-settings read token in `CLOUDFLARE_API_TOKEN`. Set `PROBE_CONFIG_PATH` to a new private file outside the checkout, then run:

   ```sh
   node tools/limiter-verify/check-config.ts MAIL_WEB_SCRIPT_NAME --write-probe-config "$PROBE_CONFIG_PATH"
   ```

   This proves the binding names, distinct namespaces, limits and periods. Only if every bucket passes does it write the probe config. Omit `--write-probe-config` to run the check alone.
2. Deploy the temporary probe Worker **only from that generated config**. Do not override the account, edit its rate limit bindings, commit the file, or attach mail data bindings. Set the Worker secret `R2_PROBE_SECRET`, put the same value in the client's environment, and run:

   ```sh
   node tools/limiter-verify/probe-client.ts https://probe.example
   ```

   Remove the probe Worker and its config afterwards.

## Step 2: relevant flag on, before user traffic

The deployed gateway serves none of the routes these buckets use, so run this step against a local fixture until one does; turning on a flag alone does not expose them. Use a dedicated operator account with a provisioned mailbox and a clean limiter window. The `admin_writes` check needs a workspace admin session reauthenticated within the last 10 minutes and a clean workspace counter. Put the full Cookie header in `R2_MAIL_COOKIE` and the session's CSRF value in `R2_MAIL_CSRF`. Run only buckets whose routes are enabled:

```sh
# Base API buckets (also the default if no buckets are listed)
node tools/limiter-verify/http-check.ts https://mail.example reads writes admin_writes
# When MAIL_DRAFT_UPLOADS_ENABLED is on
node tools/limiter-verify/http-check.ts https://mail.example uploads
# When MAIL_SEND_ENABLED is on
node tools/limiter-verify/http-check.ts https://mail.example sends undo
node tools/limiter-verify/http-check.ts https://mail.example undo_flood
```

Start the `undo_flood` command in a fresh flood-counter window (no undo requests for one full period) or with another operator account: the `undo` check spends the same counter. Do not admit user traffic until every enabled bucket passes.

## Reading a result

The runtime checks prove a bucket is wired and enforcing, not its exact number: Cloudflare's counters are approximate, per location, and an attempt can straddle a window. The exact limit and period are proved by Step 1. A 429 shows the route is limited, not which bucket refused; the gateway's own tests prove the route-to-bucket mapping. A healthy bucket can FAIL when both of its attempts straddle a window, so rerun a FAIL once before treating it as a defect, and check the flag, session and window first. A failed run is never an enablement receipt.
