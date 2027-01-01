import type { Page, Request as PageRequest, Route } from '@playwright/test';

export async function holdDeleteReply(page: Page, id: string) {
  const url = '**/api/v1/threads/update?bound=1';
  const saved = Promise.withResolvers<number | undefined>();
  const resume = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const released = finished.promise.finally(() => {
    page.off('close', release).off('crash', release);
  });
  // A handler can fail before the caller starts awaiting either signal.
  void saved.promise.catch(() => {});
  void released.catch(() => {});
  let armed = true;
  let heldRequest: PageRequest | undefined;

  async function disarm() {
    armed = false;
    page.off('request', onNavigation);
    if (!page.isClosed()) await page.unroute(url, intercept);
  }
  function release() {
    saved.resolve(undefined); // Interrupted before the server replied.
    resume.resolve();
    // An intercepted request settles completion after it handles the response.
    if (armed) finished.resolve(disarm());
  }
  function onNavigation(request: PageRequest) {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) release();
  }
  async function intercept(route: Route) {
    const request = route.request();
    if (!armed || request.method() !== 'POST') return route.fallback();
    const { ids, set } = request.postDataJSON();
    if (ids?.length !== 1 || ids[0] !== id || set?.folder !== 'trash') return route.fallback();
    heldRequest = request;
    try {
      // Remove only this handler before fetching. Later writes must not wait for this reply.
      await disarm();
      const response = await route.fetch();
      saved.resolve(response.status());
      await resume.promise;
      if (!page.isClosed()) await route.fulfill({ response });
    } catch (error) {
      saved.reject(error);
      // Let the browser request finish and preserve the original failure.
      await route.abort().catch(() => {});
      finished.reject(error);
      return;
    }
    finished.resolve();
  }
  await page.route(url, intercept);
  page.on('close', release).on('crash', release);
  if (armed) page.on('request', onNavigation);
  if (page.isClosed()) release();
  return {
    saved: saved.promise, released, release,
    get request() { return heldRequest; },
    [Symbol.asyncDispose]() {
      release();
      return released;
    },
  };
}
