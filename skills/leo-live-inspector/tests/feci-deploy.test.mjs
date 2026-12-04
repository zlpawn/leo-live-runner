import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFeciJobMeta, saveFeciJobMeta } from '../scripts/common/services.js';
import {
  parseBuddhaTarget,
  normalizeGitRepoKey,
  selectBuddhaJob,
  isBuddhaProdJob,
  extractCandidateDeployEnvs,
  findAdoptableBuild,
  buildBuddhaDeployPayload,
  createBuddhaFeciClient
} from '../scripts/common/buddha_feci.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FECI_SCRIPT = path.join(__dirname, '..', 'scripts', 'feci_deploy.js');

test('feci_deploy CLI should render help with usage instructions', () => {
  const output = execSync(`node ${FECI_SCRIPT} --help`, { encoding: 'utf8' });
  assert.ok(output.includes('青蝉'), 'Should mention Qingchan / FeCI');
  assert.ok(output.includes('--search'), 'Should support --search');
  assert.ok(output.includes('--dry-run'), 'Should support --dry-run');
});

test('saveFeciJobMeta and getFeciJobMeta should persist and retrieve job metadata', () => {
  saveFeciJobMeta('test-demo-fe', {
    jobId: 9999,
    jobName: 'test-demo-fe',
    gitUrl: 'git@git.intra.ke.com:test/test-demo-fe.git'
  });

  const meta = getFeciJobMeta('test-demo-fe');
  assert.ok(meta, 'Meta should be found');
  assert.equal(meta.jobId, 9999);
  assert.equal(meta.jobName, 'test-demo-fe');

  // Should also match without -fe suffix
  const strippedMeta = getFeciJobMeta('test-demo');
  assert.ok(strippedMeta, 'Stripped meta should match');
  assert.equal(strippedMeta.jobId, 9999);
});

test('feci_deploy CLI should block production deployments with safety advice', () => {
  try {
    execSync(`node ${FECI_SCRIPT} smart-customer-service-fe --env prod`, {
      encoding: 'utf8',
      stdio: 'pipe'
    });
    assert.fail('Should have exited with non-zero status');
  } catch (err) {
    assert.ok(err.stdout.includes('安全红线拦截'), 'Should output safety intercept warning');
    assert.ok(err.stdout.includes('delivery-list'), 'Should output delivery portal link');
  }
});

test('feci_deploy CLI should run deploy-only dry-run correctly', () => {
  const output = execSync(`node ${FECI_SCRIPT} smart-customer-service-fe --deploy-only --dry-run`, {
    encoding: 'utf8'
  });
  assert.ok(output.includes('Pre-flight 预检确认 (纯部署模式)'), 'Should output pre-flight check');
  assert.ok(output.includes('--deploy-only'), 'Should indicate deploy-only mode');
});

test('buddha_feci: parseBuddhaTarget parses URLs and shorthand job IDs', () => {
  const fromUrl = parseBuddhaTarget('https://buddha.ke.com/micro-fe/feci/job/8799/builds?service_id=3976');
  assert.deepEqual(fromUrl, {
    isBuddha: true,
    jobId: 8799,
    serviceId: 3976,
    url: 'https://buddha.ke.com/micro-fe/feci/job/8799/builds?service_id=3976'
  });

  const fromShort = parseBuddhaTarget('buddha:8799@3976');
  assert.deepEqual(fromShort, { isBuddha: true, jobId: 8799, serviceId: 3976 });

  assert.equal(parseBuddhaTarget('iot-platform-fe'), null);
});

test('buddha_feci: normalizeGitRepoKey handles SSH and HTTPS git URLs', () => {
  assert.deepEqual(normalizeGitRepoKey('git@git.lianjia.com:home/iot-platform-fe.git'), {
    pathWithNamespace: 'home/iot-platform-fe',
    repoName: 'iot-platform-fe'
  });
  assert.deepEqual(normalizeGitRepoKey('https://git.lianjia.com/home/iot-platform-fe.git'), {
    pathWithNamespace: 'home/iot-platform-fe',
    repoName: 'iot-platform-fe'
  });
});

test('buddha_feci: selectBuddhaJob picks test job over prod and respects branch/active flags', () => {
  const jobs = [
    { id: 8807, name: '生产发布', env_type: 1, branch: 'master', is_active: 0, is_delete: 0 },
    { id: 8799, name: '测试', env_type: 0, branch: 'qa', is_active: 1, is_delete: 0 }
  ];
  const picked = selectBuddhaJob(jobs, { envType: 'test', branch: 'qa' });
  assert.equal(picked.id, 8799);
  assert.equal(isBuddhaProdJob(picked, 'test'), false);
  assert.equal(isBuddhaProdJob(jobs[0], 'test'), true);
});

test('buddha_feci: extractCandidateDeployEnvs prefers recent successful deploy env and includes tunnels', () => {
  const job = {
    id: 8799,
    deploy_platform: 4,
    promote_tunnels: JSON.stringify([{ env: 'test', branch: '', whole_submodule: 'iot-operation-pc' }])
  };
  const withRecent = extractCandidateDeployEnvs(job, [{ status: 2, env_name: 'default' }]);
  assert.equal(withRecent.defaultEnv, 'default');
  assert.equal(withRecent.source, 'recent-deploy');
  assert.ok(withRecent.candidates.includes('default'));
  assert.ok(withRecent.candidates.includes('test'));

  const withoutRecent = extractCandidateDeployEnvs(job, []);
  assert.equal(withoutRecent.defaultEnv, 'default');
  assert.ok(withoutRecent.candidates.includes('test'));
});

test('buddha_feci: findAdoptableBuild matches webhook auto-build by commit SHA and branch', () => {
  const builds = [
    { id: 1801300, branch: 'qa', status: 2, checkout_sha: '3e105c18324769defeea65bb28bd23d2b5ce8c7b' },
    { id: 1800684, branch: 'qa', status: 2, checkout_sha: '82365282aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
  ];
  const hit = findAdoptableBuild(builds, { branch: 'qa', commitSha: '3e105c18' });
  assert.ok(hit);
  assert.equal(hit.build.id, 1801300);

  const missWrongBranch = findAdoptableBuild(builds, { branch: 'master', commitSha: '3e105c18' });
  assert.equal(missWrongBranch, null);
});

test('buddha_feci: buildBuddhaDeployPayload builds exact deploy request schema', () => {
  const payload = buildBuddhaDeployPayload({
    job: { id: 8799, env_type: 0, deploy_platform: 4, branch: 'qa' },
    build: { id: 1801300, branch: 'qa' },
    env: 'default'
  });
  assert.equal(payload.id, 1801300);
  assert.equal(payload.job_id, 8799);
  assert.equal(payload.env, 'default');
  assert.equal(payload.env_type, 0);
  assert.equal(payload.deploy_platform, 4);
  assert.equal(payload.branch, 'qa');
});

test('buddha_feci: client resolveJob + pollBuild + pollDeploy end-to-end with mocked API', async () => {
  let buildPollCalls = 0;
  let deployPollCalls = 0;
  const mockRequest = async (urlStr, options = {}) => {
    const u = new URL(urlStr);
    if (u.pathname === '/api/micro-fe/feci/api/git/project/list') {
      return { statusCode: 200, json: { code: 0, data: [{ id: 35830, name: 'iot-platform-fe', path_with_namespace: 'home/iot-platform-fe', http_url_to_repo: 'https://git.lianjia.com/home/iot-platform-fe.git' }] } };
    }
    if (u.pathname === '/api/feci/jobs-by-git') {
      return { statusCode: 200, json: { code: 0, data: [{ id: 8799, name: '测试', env_type: 0, branch: 'qa', is_active: 1, deploy_platform: 4 }] } };
    }
    if (u.pathname === '/api/micro-fe/feci/api/job/index-inner') {
      return { statusCode: 200, json: { code: 0, data: [{ id: 8799, name: '测试', git_id: '35830', git_name: 'home/iot-platform-fe', env_type: 0, branch: 'qa', is_active: 1, is_auto_promote: 0, deploy_platform: 4 }] } };
    }
    if (u.pathname === '/api/micro-fe/feci/api/build/index-inner') {
      buildPollCalls++;
      return { statusCode: 200, json: { code: 0, data: { id: 1801300, branch: 'qa', status: buildPollCalls >= 2 ? 2 : 1, status_message: buildPollCalls >= 2 ? '已完成' : '构建中' } } };
    }
    if (u.pathname === '/api/micro-fe/feci/api/deploy/list') {
      deployPollCalls++;
      return { statusCode: 200, json: { code: 0, data: [{ id: 1455001, build_id: 1801300, env_name: 'default', status: deployPollCalls >= 2 ? 2 : 1, status_message: deployPollCalls >= 2 ? '已完成' : '发布中' }] } };
    }
    throw new Error(`Unexpected mock request: ${options.method} ${urlStr}`);
  };

  const client = createBuddhaFeciClient(mockRequest);
  const resolved = await client.resolveJob({ rawTarget: 'iot-platform-fe', envType: 'test', branch: 'qa' });
  assert.equal(resolved.job.id, 8799);

  const buildRes = await client.pollBuild({ jobId: 8799, buildId: 1801300, intervalMs: 5, timeoutMs: 2000 });
  assert.equal(buildRes.status, 'SUCCESS');
  assert.equal(buildPollCalls, 2);

  const deployRes = await client.pollDeploy({ buildId: 1801300, deployId: 1455001, intervalMs: 5, timeoutMs: 2000 });
  assert.equal(deployRes.status, 'SUCCESS');
  assert.equal(deployPollCalls, 2);
});

