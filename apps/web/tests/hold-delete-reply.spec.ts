import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { expect, test } from '@playwright/test';
import { holdDeleteReply } from './fixtures/hold-delete-reply';

const updatePath = '/api/v1/threads/update?bound=1';

for (const outcome of ['success', 'failure'] as const) {
  test(`Delete hold drains through disposal and handles a late fetch ${outcome}`, { tag: '@once-per-layout' }, async ({ page }) => {
    const started = Promise.withResolvers<ServerResponse>();
    const server = createServer((request, response) => {
      if (request.headers['x-held-request']) started.resolve(response);
      else if (request.url === updatePath) response.writeHead(201).end();
      else response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>');
    }).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
      await page.goto(`http://127.0.0.1:${address.port}`);
      // Keep interception enabled while the helper removes its own route.
      await page.route('**/__kept-route', route => route.fallback());
      const post = (held = false) => page.evaluate(async ({ path, held }) => {
        try {
          const response = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(held ? { 'x-held-request': '1' } : {}) },
            body: JSON.stringify({ ids: ['target'], set: { folder: 'trash' } }),
          });
          return response.status;
        } catch {
          return undefined;
        }
      }, { path: updatePath, held });

      const reply = await holdDeleteReply(page, 'target');
      const first = post(true);
      void first.catch(() => {});
      const response = await started.promise;

      const observe = (promise: Promise<void>) => promise.then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error }),
      );
      let completed = false;
      let disposed = false;
      const completion = observe(reply.released).finally(() => { completed = true; });
      const disposal = observe(reply[Symbol.asyncDispose]()).finally(() => { disposed = true; });
      const repeated = observe(reply[Symbol.asyncDispose]());

      // A later matching write can finish while the first server response is still held.
      expect(await post()).toBe(201);
      const whileHeld = { completed, disposed };
      if (outcome === 'failure') response.destroy();
      else response.writeHead(202).end();

      expect.soft(whileHeld).toEqual({ completed: false, disposed: false });
      const results = await Promise.all([completion, disposal, repeated]);
      if (outcome === 'failure') {
        expect(results[0].error).toBeInstanceOf(Error);
        expect(results[0].error).toHaveProperty('message', expect.stringContaining('socket hang up'));
        expect(results[1].error).toBe(results[0].error);
        expect(results[2].error).toBe(results[0].error);
      } else {
        expect(results).toEqual(Array.from({ length: 3 }, () => ({ error: undefined })));
      }
      expect(await reply.saved).toBeUndefined();
      expect(await first).toBe(outcome === 'failure' ? undefined : 202);

      await using reused = await holdDeleteReply(page, 'target');
      const next = post();
      expect(await reused.saved).toBe(201);
      reused.release();
      await reused.released;
      expect(await next).toBe(201);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close(error => { if (error) reject(error); else resolve(); });
      });
    }
  });
}
