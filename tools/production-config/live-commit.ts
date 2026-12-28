function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The commit that a Worker serves, from the marks that a deploy puts on its version. Undefined when they do not name one.
export async function liveCommit(worker: string, read: (path: string) => Promise<unknown>): Promise<string | undefined> {
  const script = `/workers/scripts/${worker}`;
  const active = await read(`${script}/deployments`);
  const latest: unknown = record(active) && Array.isArray(active.deployments) ? active.deployments[0] : undefined;
  if (!record(latest) || !Array.isArray(latest.versions) || latest.versions.length !== 1) return undefined;
  const [served] = latest.versions as unknown[];
  if (!record(served) || served.percentage !== 100 || typeof served.version_id !== 'string') return undefined;
  const version = await read(`${script}/versions/${served.version_id}`);
  if (!record(version) || !record(version.resources) || !Array.isArray(version.resources.bindings)) return undefined;
  const marks = version.resources.bindings.filter(binding => record(binding) && binding.name === 'RELEASE_SHA');
  const commit: unknown = marks.length === 1 && marks[0].type === 'plain_text' ? marks[0].text : undefined;
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return undefined;
  // A changed secret makes a version that keeps the variable and has no tag.
  const tag = record(version.annotations) ? version.annotations['workers/tag'] : undefined;
  return tag === undefined || tag === commit ? commit : undefined;
}
