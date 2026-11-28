function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Follow the same numeric pagination and production namespace predicate as Wrangler.
export async function verifyProductionNamespaces(fetchPage: (query: URLSearchParams) => Promise<unknown>, required: readonly string[]): Promise<void> {
  const found = new Set<string>();
  let observed = 0;
  let metadata: { total?: number; size?: number; pages?: number } | undefined;
  const valid = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
  for (let page = 1; page <= 50; page++) {
    const reply = await fetchPage(new URLSearchParams({ per_page: '1000', page: String(page) }));
    if (!record(reply) || !Array.isArray(reply.result) || reply.result.length > 1000) throw new Error('Invalid namespace response');
    for (const entry of reply.result) {
      if (record(entry) && entry.script === 'mail-backend' && typeof entry.class === 'string' &&
          entry.preview === undefined && entry.dispatch_namespace === undefined) found.add(entry.class);
    }
    const info = reply.result_info;
    observed += reply.result.length;
    if (info === undefined && page === 1) break;
    if (!record(info) || info.page !== page) throw new Error('Invalid namespace pagination');
    const { total_count: total, per_page: size, total_pages: pages } = info;
    if ((total !== undefined && !valid(total, 0, 50_000)) || (size !== undefined && !valid(size, 1, 1000)) ||
        (pages !== undefined && !valid(pages, 0, 50))) throw new Error('Invalid namespace pagination');
    if (pages === 0) {
      if (page === 1 && observed === 0 && (total === undefined || total === 0)) break;
      throw new Error('Invalid namespace pagination');
    }
    if (pages === undefined && total === undefined) throw new Error('Namespace pagination is missing total_pages and total_count');
    if (pages === undefined && size === undefined) throw new Error('Namespace pagination needs per_page with total_count');
    const derived = total !== undefined && size !== undefined ? Math.max(1, Math.ceil(total / size)) : undefined;
    const last = pages ?? derived;
    if (pages !== undefined && derived !== undefined && pages !== derived) {
      throw new Error('Namespace total_pages disagrees with total_count and per_page');
    }
    if (last === undefined || last > 50 || page > last ||
        (total !== undefined && observed > total) || (size !== undefined && reply.result.length > size)) {
      throw new Error('Invalid namespace pagination');
    }
    if (!metadata) metadata = { total, size, pages };
    else if (metadata.total !== total || metadata.size !== size || metadata.pages !== pages) throw new Error('Inconsistent namespace pagination');
    if (page === last) {
      if ((page > 1 && !reply.result.length) || (total !== undefined && observed !== total)) {
        throw new Error('Incomplete namespace pagination');
      }
      break;
    }
    if (!reply.result.length || (size !== undefined && reply.result.length !== size) ||
        (total !== undefined && observed === total)) throw new Error('Incomplete namespace pagination');
  }
  if (!required.every(name => found.has(name))) throw new Error('Backend production Durable Objects unavailable');
}
