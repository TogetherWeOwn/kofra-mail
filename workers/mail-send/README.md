# Outbound mail Worker

`mail-send` consumes the `send` and `send-dlq` queues and is the only Worker that calls the email provider. It has no HTTP route. The send path is designed in [the outbound plan](../../docs/m3-outbound-plan.md); its tests live in `workers/mail-backend` (`npm test` there).

Only the **Sender allow-list** workflow deploys it ([tools/sender-allowlist](../../tools/sender-allowlist/README.md)); that job adds the `EMAIL` binding, so never add `send_email` to the template. Create the `send` and `send-dlq` queues in an environment before its first deploy.

An alert for an event the consumer detects on its own (not a committed mailbox outcome) is lost if the consumer crashes before it stages the alert.
