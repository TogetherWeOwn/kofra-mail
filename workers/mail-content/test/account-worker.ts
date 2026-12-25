import { WorkerEntrypoint } from 'cloudflare:workers';

type AccountEnv = { USERS: string[]; CONTROL?: string };
const epochs = new Map<string, number | 'throw'>();

export class CredentialEpoch extends WorkerEntrypoint<AccountEnv> {
  credentialEpoch(sub: string) {
    const ep = epochs.get(sub) ?? 1;
    if (ep === 'throw') throw new Error('fixture epoch lookup failed');
    return this.env.USERS.includes(sub) ? ep : null;
  }
}

export default {
  async fetch(request: Request, env: AccountEnv) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/__epoch' ||
        !env.CONTROL || request.headers.get('x-fixture-control') !== env.CONTROL) return new Response(null, { status: 404 });
    const [sub, ep] = await request.json<[string, number | 'throw']>();
    epochs.set(sub, ep);
    return new Response(null, { status: 204 });
  },
};
