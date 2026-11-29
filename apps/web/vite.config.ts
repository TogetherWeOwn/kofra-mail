import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    sveltekit({ adapter: adapter(), preprocess: vitePreprocess(), version: { pollInterval: 0 } }),
    {
      name: 'mail-ssr-dev-dependencies',
      apply: 'serve',
      configEnvironment(name) {
        // Reloading newly optimized SSR dependencies can interrupt the first render on a cold cache.
        if (name === 'ssr') return { optimizeDeps: { noDiscovery: true } };
      },
    },
  ],
});
