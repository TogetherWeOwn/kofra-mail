function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The commit that a Worker serves, from the marks that a deploy puts on its version. Undefined when they do not name one.
export async function liveCommit(worker: string, read: (path: string) => Promise<unknown>): Promise<string | undefined> {
  return (await liveRelease(worker, read))?.commit;
}

export async function liveRelease(worker: string, read: (path: string) => Promise<unknown>) {
  const script = `/workers/scripts/${worker}`;
  const active = await read(`${script}/deployments`);
  const latest: unknown = record(active) && Array.isArray(active.deployments) ? active.deployments[0] : undefined;
  if (!record(latest) || !Array.isArray(latest.versions) || latest.versions.length !== 1) return undefined;
  const [served] = latest.versions as unknown[];
  if (!record(served) || served.percentage !== 100 || typeof served.version_id !== 'string') return undefined;
  const version = await read(`${script}/versions/${served.version_id}`);
  if (!record(version) || !record(version.resources) || !Array.isArray(version.resources.bindings)) return undefined;
  const bindings: unknown[] = version.resources.bindings;
  const text = (name: string) => {
    const marks = bindings.filter(binding => record(binding) && binding.name === name);
    const [mark] = marks;
    return marks.length === 1 && record(mark) && mark.type === 'plain_text' && typeof mark.text === 'string' ? mark.text : undefined;
  };
  const commit = text('RELEASE_SHA');
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return undefined;
  // A changed secret makes a version that keeps the variable and has no tag.
  const tag = record(version.annotations) ? version.annotations['workers/tag'] : undefined;
  return tag === undefined || tag === commit ? { commit, text } : undefined;
}
