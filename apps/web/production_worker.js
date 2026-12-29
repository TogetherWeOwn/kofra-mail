import kit from './.svelte-kit/cloudflare/_worker.js';
import { productionFetch } from './src/lib/server/production-fetch.ts';

export default {
  fetch(request, env, ctx) {
    return productionFetch(request, () => kit.fetch(request, env, ctx));
  },
};
