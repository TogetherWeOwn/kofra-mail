const commit = /^[a-f0-9]{40}$/;

function complete(reply, field) {
  const list = reply?.[field];
  return Array.isArray(list) && list.length <= 100 && reply.total_count === list.length ? list : [];
}

export function qualifiedCi(sha, workflows, checks) {
  if (!commit.test(sha)) return false;
  // The workflow endpoint is pinned to ci.yml. Link its same-SHA main run
  // to the actual Actions check suite; a check with the same name is not enough.
  const suites = new Set(complete(workflows, 'workflow_runs').filter(run =>
    run?.head_sha === sha && run.head_branch === 'main' && ['push', 'workflow_dispatch'].includes(run.event) &&
      Number.isSafeInteger(run.check_suite_id) && run.check_suite_id > 0).map(run => run.check_suite_id));
  const candidates = complete(checks, 'check_runs').filter(check => check?.name === 'ci-ok' && check.head_sha === sha &&
    check.app?.slug === 'github-actions' && suites.has(check.check_suite?.id) && Number.isSafeInteger(check.id) && check.id > 0);
  const latest = candidates.sort((a, b) => b.id - a.id)[0];
  return latest?.status === 'completed' && latest.conclusion === 'success';
}

if (import.meta.main) {
  try {
    const { GITHUB_SHA: sha, GITHUB_REPOSITORY: repository, GH_TOKEN: token } = process.env;
    if (!commit.test(sha ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !token) throw new Error('missing context');
    const prefix = `https://api.github.com/repos/${repository}`;
    async function read(path, query) {
      const response = await fetch(`${prefix}${path}?${new URLSearchParams(query)}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error('CI read failed');
      return response.json();
    }
    const [workflows, checks] = await Promise.all([
      read('/actions/workflows/ci.yml/runs', { head_sha: sha, branch: 'main', per_page: '100' }),
      read(`/commits/${sha}/check-runs`, { check_name: 'ci-ok', filter: 'latest', per_page: '100' }),
    ]);
    if (!qualifiedCi(sha, workflows, checks)) throw new Error('CI not successful');
    console.log('Current main ci-ok: PASS');
  } catch {
    console.error('Current main has no verified successful ci-ok; no production job was admitted');
    process.exitCode = 1;
  }
}
