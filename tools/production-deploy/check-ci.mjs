const commit = /^[a-f0-9]{40}$/;

function complete(reply, field) {
  const list = reply?.[field];
  return Array.isArray(list) && list.length <= 100 && reply.total_count === list.length ? list : [];
}

export async function qualifiedCi(sha, workflows, checks, readAttemptJobs) {
  if (!commit.test(sha)) return false;
  // The endpoint is pinned to ci.yml. GitHub numbers runs within a workflow
  // and increments run_attempt on reruns, which can reuse the check suite.
  const positive = value => Number.isSafeInteger(value) && value > 0;
  const runs = complete(workflows, 'workflow_runs').filter(run => run?.head_sha === sha &&
    run.head_branch === 'main' && ['push', 'workflow_dispatch'].includes(run.event));
  if (runs.some(run => !positive(run.id) || !positive(run.run_number) || !positive(run.run_attempt) ||
      !positive(run.check_suite_id))) return false;
  const latestRun = runs.sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)[0];
  if (latestRun?.status !== 'completed' || latestRun.conclusion !== 'success') return false;

  // Do not drop checks from unknown suites before choosing the latest one:
  // a concurrent check read can see a newer run than the workflow read did.
  const candidates = complete(checks, 'check_runs').filter(check => check?.name === 'Check' && check.head_sha === sha &&
    check.app?.slug === 'github-actions');
  if (candidates.some(check => !positive(check.id))) return false;
  const latestCheck = candidates.sort((a, b) => b.id - a.id)[0];
  if (latestCheck?.check_suite?.id !== latestRun.check_suite_id || latestCheck.status !== 'completed' ||
      latestCheck.conclusion !== 'success' || typeof latestCheck.url !== 'string' ||
      !latestCheck.url.endsWith(`/check-runs/${latestCheck.id}`)) return false;

  // Do not count an older check from the same suite after a rerun.
  const jobs = complete(await readAttemptJobs(latestRun.id, latestRun.run_attempt), 'jobs').filter(job => job?.name === 'Check');
  const [job] = jobs;
  return jobs.length === 1 && job.run_id === latestRun.id && job.run_attempt === latestRun.run_attempt &&
    job.head_sha === sha && job.check_run_url === latestCheck.url && job.status === 'completed' && job.conclusion === 'success';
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
      read(`/commits/${sha}/check-runs`, { check_name: 'Check', filter: 'latest', per_page: '100' }),
    ]);
    const attemptJobs = (run, attempt) => read(`/actions/runs/${run}/attempts/${attempt}/jobs`, { per_page: '100' });
    if (!await qualifiedCi(sha, workflows, checks, attemptJobs)) throw new Error('CI not successful');
    console.log('Latest main CI attempt and Check: PASS');
  } catch {
    console.error('Latest main CI attempt and Check were not verified successful; no production job was admitted. Start a fresh dispatch.');
    process.exitCode = 1;
  }
}
