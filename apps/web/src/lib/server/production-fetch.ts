// Matching static assets are served before the Worker. Don't forward misses
// (including arbitrary /_app/immutable/* paths) to the adapter's ASSETS.fetch.
// A SvelteKit hook runs too late to protect those requests.
const paths = new Set([
  '/', '/__data.json', '/__route.js', '/_app/routes/__route.js',
  '/api/v1/session', '/api/v1/views', '/api/v1/threads', '/api/v1/thread',
  '/api/v1/threads/update', '/api/v1/labels', '/api/v1/label', '/api/staff/attachment',
]);

export async function productionFetch(request: Request, dispatch: () => Promise<Response>): Promise<Response> {
  if (!paths.has(new URL(request.url).pathname)) return new Response(null, { status: 404 });
  try { return await dispatch(); }
  catch { throw new Error('mail_web_fetch_failed'); }
}
