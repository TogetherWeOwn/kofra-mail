import assert from 'node:assert/strict';
import test from 'node:test';
import { MAIL_ALERT_CODES, mailAlert } from '../src/alerts.ts';

test('a send-invariant alert describes the release hold without assuming a registration', async () => {
  let payload: unknown;
  const send = mailAlert({ async fetch(_request, init) {
    payload = JSON.parse(String(init?.body));
    return new Response(null, { status: 204 });
  } });
  await send({ code: 'send_invariant', key: 'mailbox-fixture' });
  assert.deepEqual(payload, {
    source: 'mail:send_invariant', key: 'mailbox-fixture', title: 'A send is held after a release invariant failed',
  });
});

test('a view-refused alert names only the reason and the message id (M3-14b)', async () => {
  let payload: unknown;
  const send = mailAlert({ async fetch(_request, init) {
    payload = JSON.parse(String(init?.body));
    return new Response(null, { status: 204 });
  } });
  await send({ code: 'view_refused', key: 'html_to_text:01KBN8ZJ7G0000000000000000' });
  assert.deepEqual(payload, {
    source: 'mail:view_refused', key: 'html_to_text:01KBN8ZJ7G0000000000000000',
    title: 'A stored message cannot be shown within the parser memory bounds',
  });
});

// A pinned copy of the codes the operator alerts receiver accepts as
// `mail:<code>`: MAIL_TITLES in velmora's workers/alerts/src/index.js, at
// velmora main 4a399794c2122a323dc53171801405a9f348d5ad. A code it does not
// list is refused with a 400, so the alert is never sent. Update this copy
// with the receiver.
const RECEIVER_CODES = new Set([
  'delivery_dlq', 'delivery_failed', 'delivery_stuck', 'restore_skipped', 'restore_refused', 'view_refused', 'backup_stale', 'restore_blocked',
  'backup_conflict', 'holder_confirm_stale', 'holder_source_lost', 'send_invariant', 'handoff_stuck', 'link_reported', 'link_confirm_stale',
  'delete_failed', 'send_dlq', 'send_outage', 'send_unknown_error', 'send_ambiguous_cap', 'send_deadline', 'send_held', 'send_result_unapplied',
  'send_result_stuck', 'send_quota_release', 'send_quota_failed', 'send_quota_gate_hit', 'send_stale_release_failed', 'send_request_invalid',
  'send_stalled', 'send_suppressed',
]);
// Codes this repository sends that the receiver does not accept yet. Each must
// be registered there; this list may only shrink.
const NOT_YET_RECEIVED = new Set<string>();

test('every mail alert code is accepted by the alerts receiver', () => {
  for (const code of ['restore_refused', 'view_refused']) assert.ok(MAIL_ALERT_CODES.includes(code), code);
  const missing = MAIL_ALERT_CODES.filter(code => !RECEIVER_CODES.has(code));
  assert.deepEqual(missing.sort(), [...NOT_YET_RECEIVED].sort(), 'codes the receiver refuses');
  for (const code of NOT_YET_RECEIVED) assert.ok(!RECEIVER_CODES.has(code), `${code} is received now: remove it from NOT_YET_RECEIVED`);
});
