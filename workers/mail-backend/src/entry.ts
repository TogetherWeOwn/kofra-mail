import rustMimeModule from './rust/riaklo_mail_parse.wasm';
import { installRustMime } from './rust-mime.ts';
import { installRustContract } from './rust-contract.ts';

installRustMime(rustMimeModule);
installRustContract(rustMimeModule);
export { default } from './worker.ts';
export { Mailbox } from './mailbox-do.ts';
export { Sweeper } from './sweeper-do.ts';
export { SendQuota } from './send-quota.ts';
export { MailAdmin } from './admin.ts';
export { ContentLookup } from './content-lookup.ts';
export { LinkUsage } from './link-usage.ts';
