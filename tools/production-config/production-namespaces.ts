function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Follow the same numeric pagination and production namespace predicate as Wrangler.
export async function verifyProductionNamespaces(fetchPage: (query: URLSearchParams) => Promise<unknown>, required: readonly string[]): Promise<void> {
  const found = new Set<string>();
  let observed = 0;
  let expectedTotal: number | undefined;
  let expectedSize: number | undefined;
  for (let page = 1; page <= 50; page++) {
    const reply = await fetchPage(new URLSearchParams({ per_page: '1000', page: String(page) }));
    if (!record(reply) || !Array.isArray(reply.result)) throw new Error('Invalid namespace response');
    for (const entry of reply.result) {
      if (record(entry) && entry.script === 'mail-backend' && typeof entry.class === 'string' &&
          entry.preview === undefined && entry.dispatch_namespace === undefined) found.add(entry.class);
    }
    const info = reply.result_info;
    observed += reply.result.length;
    if (info === undefined && page === 1) break;
    if (!record(info) || info.page !== page || typeof info.per_page !== 'number' || !Number.isSafeInteger(info.per_page) ||
        info.per_page < 1 || info.per_page > 1000 || typeof info.total_count !== 'number' || !Number.isSafeInteger(info.total_count) ||
        info.total_count < 0 || info.total_count > 50 * info.per_page) throw new Error('Invalid namespace pagination');
    expectedTotal ??= info.total_count;
    expectedSize ??= info.per_page;
    if (expectedTotal !== info.total_count || expectedSize !== info.per_page || observed > expectedTotal ||
        reply.result.length > expectedSize) throw new Error('Invalid namespace pagination');
    if (observed === expectedTotal) break;
    if (reply.result.length !== expectedSize || page === 50) throw new Error('Incomplete namespace pagination');
  }
  if (!required.every(name => found.has(name))) throw new Error('Backend production Durable Objects unavailable');
}
