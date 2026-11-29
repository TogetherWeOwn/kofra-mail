declare namespace App {
  interface Locals { mailContentOrigin?: string }
}

declare module 'cloudflare:workers' {
  export const env: import('./lib/server/mail-api').MailApiEnvironment;
}
