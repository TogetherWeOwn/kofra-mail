declare namespace App {
  interface Locals { mailContentOrigin?: string; requestId?: string }
  interface Error { requestId?: string }
}

declare module 'cloudflare:workers' {
  export const env: import('./lib/server/mail-api').MailApiEnvironment;
  export function waitUntil(task: Promise<unknown>): void;
}
