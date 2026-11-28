export async function dispatchFreshCi(env, request = fetch) {
  if (env.BACKEND_HANDOFF !== 'true') return false;
  const { GITHUB_REF: ref, GITHUB_REPOSITORY: repo, GH_TOKEN: token } = env;
  if (ref !== 'refs/heads/main' || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !token) throw new Error('Invalid main CI hand-off context');
  const response = await request(`https://api.github.com/repos/${repo}/actions/workflows/ci.yml/dispatches`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    body: JSON.stringify({ ref: 'main' }),
  });
  if (response.status !== 204) {
    await response.body?.cancel();
    throw new Error('Fresh main CI hand-off failed');
  }
  return true;
}

if (import.meta.main) {
  try {
    if (await dispatchFreshCi(process.env)) console.log('Stale release handed off once to fresh main CI');
  } catch {
    console.error('Fresh main CI hand-off failed; dispatch CI manually on current main');
    process.exitCode = 1;
  }
}
