import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { mailInvocation } from './failures.ts';
import rustMimeModule from './rust/riaklo_mail_parse.wasm';
import { installRustMime } from './rust-mime.ts';
import { installRustContract } from './rust-contract.ts';
import { Mailbox as MailboxImpl } from './mailbox-do.ts';
import { Sweeper as SweeperImpl } from './sweeper-do.ts';
import { SendQuota as SendQuotaImpl } from './send-quota.ts';
import { MailAdmin as MailAdminImpl } from './admin.ts';
import { ContentLookup as ContentLookupImpl } from './content-lookup.ts';
import { LinkUsage as LinkUsageImpl } from './link-usage.ts';

installRustMime(rustMimeModule);
installRustContract(rustMimeModule);
export { default } from './worker.ts';

// Workers RPC exposes prototype methods, including TypeScript private helpers.
// Export only the supported calls and keep their implementations off the RPC
// prototype. Internal code still sees the original errors for retry decisions.
function expose<Context, Env, Method extends string, Impl extends Record<Method, (...args: never[]) => Promise<unknown>>>(
  name: string, Implementation: new (ctx: Context, env: Env) => Impl,
  Base: abstract new (ctx: Context, env: Env) => object, methods: readonly Method[],
) {
  class Endpoint extends Base {
    #impl: Impl;
    constructor(ctx: Context, env: Env) {
      super(ctx, env);
      try { this.#impl = new Implementation(ctx, env); }
      catch { throw new Error(`mail_${name}_startup_failed`); }
    }

    static {
      for (const method of methods) {
        Object.defineProperty(this.prototype, method, {
          value(this: Endpoint, ...args: never[]) {
            return mailInvocation(`${name}_${method}`, () => this.#impl[method](...args));
          },
        });
      }
    }
  }
  return Endpoint as new (ctx: Context, env: Env) => Endpoint & Pick<Impl, Method>;
}

export const Mailbox = expose('Mailbox', MailboxImpl, DurableObject, [
  'claimSend', 'markSend', 'authorizeDispatch', 'sendRequest', 'recordResult', 'delaySend', 'abandonClaim',
  'recordSendEvent', 'recordStoredResults', 'linkObjectDisposition', 'fileLinkTarget', 'chargeFileLink',
  'operatorRevokeLink', 'mailApi', 'contentRecord', 'mailContent', 'deliver', 'setLabel', 'setSetting',
  'setFlags', 'restoreFromBackup', 'alarm',
]);

export const Sweeper = expose('Sweeper', SweeperImpl, DurableObject, [
  'register', 'hold', 'holdProvisional', 'confirm', 'release', 'releaseTombstoned', 'registerSend', 'releaseSend',
  'rearm', 'alarm',
]);

export const SendQuota = expose('SendQuota', SendQuotaImpl, DurableObject, [
  'reserve', 'confirm', 'release', 'resetAt', 'alarm',
]);

export const MailAdmin = expose('MailAdmin', MailAdminImpl, WorkerEntrypoint, [
  'redriveDelivery', 'rearmSweeper', 'rewrapLinkCredentials', 'revokeFileLink', 'linkCredentialKeyVersions',
]);

export const ContentLookup = expose('ContentLookup', ContentLookupImpl, WorkerEntrypoint, [
  'mailboxOwner', 'messageRecord', 'linkReadCredential', 'fileLink', 'chargeFileLink', 'reportViewRefusal', 'reportFileLink',
]);

export const LinkUsage = expose('LinkUsage', LinkUsageImpl, WorkerEntrypoint, ['inUse']);
