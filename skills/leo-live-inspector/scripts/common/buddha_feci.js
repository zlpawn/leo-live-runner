/**
 * 🚀 贝壳浮屠前端 CI/CD 平台 (Buddha / 老青蝉: buddha.ke.com) 通用引擎模块
 *
 * 覆盖完整闭环：
 *   1. URL / Git 仓库 / Job ID 自动发现与解析；
 *   2. 智能认领自动构建（is_active=1 且分支匹配时按 commit SHA 复用 webhook 构建，避免重复打包）；
 *   3. 触发构建（支持分支与 commitId）、轮询进度与失败构建日志抓取；
 *   4. 多发布渠道 env 发布（简易发布/大禹发布/多环境等），生产环境代码级硬拦截；
 *   5. 发布进度轮询与 deployer 实时发布日志抓取。
 */

export const BUDDHA_HOST = 'https://buddha.ke.com';
export const BUDDHA_FECI_API_PREFIX = '/api/micro-fe/feci';

export const BUDDHA_DEPLOY_PLATFORMS = {
  1: '发布平台 (生产)',
  3: 'jenkins（不推荐）',
  4: '简易发布',
  7: '大禹发布',
  9: 'noah发布',
  10: '多环境发布',
  12: '应用中心'
};

export const BUDDHA_ENV_TYPES = {
  0: '测试环境',
  1: '生产环境',
  3: '预发/其他环境'
};

export const BUDDHA_BUILD_STATUS = {
  0: '等待中',
  1: '构建中',
  2: '已完成',
  3: '构建失败',
  4: '已取消',
  5: '已终止'
};

export const BUDDHA_DEPLOY_STATUS = {
  0: '等待中',
  1: '发布中',
  2: '已完成',
  3: '发布失败',
  4: '已取消'
};

export function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * 解析浮屠青蝉页面 URL 或 buddha:<jobId> 快捷写法
 * 例如: https://buddha.ke.com/micro-fe/feci/job/8799/builds?service_id=3976
 */
export function parseBuddhaTarget(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();

  const prefixMatch = trimmed.match(/^buddha:(\d+)(?:@(\d+))?$/i);
  if (prefixMatch) {
    return {
      isBuddha: true,
      jobId: Number(prefixMatch[1]),
      serviceId: prefixMatch[2] ? Number(prefixMatch[2]) : null
    };
  }

  if (/^https?:\/\/buddha\.ke\.com\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const jobMatch = url.pathname.match(/\/feci\/job\/(\d+)/i);
      const serviceIdRaw = url.searchParams.get('service_id');
      return {
        isBuddha: true,
        jobId: jobMatch ? Number(jobMatch[1]) : null,
        serviceId: serviceIdRaw && /^\d+$/.test(serviceIdRaw) ? Number(serviceIdRaw) : null,
        url: trimmed
      };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * 从 Git SSH/HTTPS URL 提取 path_with_namespace 与 repoName
 */
export function normalizeGitRepoKey(gitUrl) {
  if (!gitUrl || typeof gitUrl !== 'string') return { pathWithNamespace: '', repoName: '' };
  const cleaned = gitUrl.trim().replace(/\.git$/i, '');
  let pathWithNamespace = '';
  const sshMatch = cleaned.match(/^[^@]+@[^:]+:(.+)$/);
  if (sshMatch) {
    pathWithNamespace = sshMatch[1].replace(/^\/+/, '');
  } else {
    try {
      const u = new URL(cleaned);
      pathWithNamespace = u.pathname.replace(/^\/+/, '');
    } catch {
      pathWithNamespace = cleaned.replace(/^\/+/, '');
    }
  }
  const parts = pathWithNamespace.split('/').filter(Boolean);
  const repoName = parts.length > 0 ? parts[parts.length - 1] : '';
  return { pathWithNamespace, repoName };
}

/**
 * 判断 Job 或环境参数是否属于线上生产环境（严格禁止自动部署）
 */
export function isBuddhaProdJob(job, requestedEnv = 'test') {
  const normEnv = String(requestedEnv || '').trim().toLowerCase();
  if (['prod', 'production', 'online', 'prd'].includes(normEnv)) return true;
  if (!job) return false;
  return Number(job.env_type) === 1 || Number(job.deploy_platform) === 1;
}

export function buildBuddhaJobUrl(jobId, serviceId = null) {
  const base = `${BUDDHA_HOST}/micro-fe/feci/job/${jobId}/builds`;
  return serviceId ? `${base}?service_id=${serviceId}` : base;
}

/**
 * 从同一 Git 项目的多个青蝉 Job 中选出最匹配目标环境的 Job
 */
export function selectBuddhaJob(jobs = [], { envType = 'test', branch = null } = {}) {
  const activeJobs = (Array.isArray(jobs) ? jobs : []).filter(j => Number(j.is_delete || 0) !== 1);
  if (activeJobs.length === 0) return null;

  const normEnv = String(envType || 'test').trim().toLowerCase();
  const desiredEnvType = ['preview', 'prev', 'pre', 'staging'].includes(normEnv)
    ? 3
    : (['prod', 'production', 'online'].includes(normEnv) ? 1 : 0);

  const byEnv = activeJobs.filter(j => Number(j.env_type) === desiredEnvType);
  const pool = byEnv.length > 0 ? byEnv : activeJobs.filter(j => Number(j.env_type) !== 1);
  if (pool.length === 0) return activeJobs[0];

  if (branch) {
    const exactBranch = pool.find(j => j.branch === branch);
    if (exactBranch) return exactBranch;
  }

  const autoEnabled = pool.find(j => Number(j.is_active) === 1);
  return autoEnabled || pool[0];
}

/**
 * 根据 Job 配置与近期发布记录，推导默认发布环境与候选环境列表
 */
export function extractCandidateDeployEnvs(job, recentDeploys = []) {
  const candidates = [];
  const pushUnique = (val) => {
    const s = String(val || '').trim();
    if (s && !candidates.includes(s)) candidates.push(s);
  };

  const platform = Number(job?.deploy_platform ?? 4);
  const tunnels = safeJsonParse(job?.promote_tunnels, []) || [];
  const ranchers = safeJsonParse(job?.rancher_configs, []) || [];
  const mutiCommands = safeJsonParse(job?.deploy_muti_commands, []) || [];

  // 1. 优先参考最近一次成功发布的环境名（贴合团队日常实际使用习惯）
  let recentEnv = '';
  if (Array.isArray(recentDeploys)) {
    const lastSuccess = recentDeploys.find(d => Number(d.status) === 2 && (d.env_name || d.test_env));
    if (lastSuccess) {
      recentEnv = String(lastSuccess.env_name || lastSuccess.test_env).trim();
      pushUnique(recentEnv);
    }
  }

  // 2. 按发布渠道补全标准候选环境
  if (platform === 4 || platform === 3 || platform === 7) {
    pushUnique('default');
  }
  if (Array.isArray(tunnels)) {
    for (const t of tunnels) {
      if (t?.env) pushUnique(t.env);
    }
  }
  if (platform === 7 && Array.isArray(ranchers)) {
    for (const r of ranchers) {
      if (r?.cluster && r?.namespace) pushUnique(`${r.cluster}/${r.namespace}`);
      else if (r?.namespace) pushUnique(r.namespace);
    }
  }
  if (platform === 10 && Array.isArray(mutiCommands)) {
    for (const item of mutiCommands) {
      if (item?.name) pushUnique(item.name);
      else if (item?.env) pushUnique(item.env);
    }
  }

  const defaultEnv = recentEnv || candidates[0] || 'default';
  const source = recentEnv ? 'recent-deploy' : (candidates.length > 0 ? 'job-config' : 'fallback');
  return { defaultEnv, candidates, source };
}

/**
 * 在构建列表中查找可复用的构建记录（用于 push 自动构建认领，避免重复打包）
 */
export function findAdoptableBuild(builds = [], { branch = null, commitSha = null, includeInProgress = true } = {}) {
  const list = Array.isArray(builds) ? builds : [];
  const sha = String(commitSha || '').trim().toLowerCase();
  const validStatuses = includeInProgress ? new Set([0, 1, 2]) : new Set([2]);

  for (const b of list) {
    if (!validStatuses.has(Number(b.status))) continue;
    if (branch && b.branch && b.branch !== branch) continue;

    if (sha) {
      const bSha = String(b.checkout_sha || '').trim().toLowerCase();
      if (bSha && (bSha.startsWith(sha) || sha.startsWith(bSha))) {
        return { build: b, reason: 'commit-match' };
      }
    }
  }
  return null;
}

/**
 * 组装 POST /api/micro-fe/feci/api/build/deploy 的标准请求体
 */
export function buildBuddhaDeployPayload({
  job,
  build,
  env = 'default',
  domain = '',
  customEnvName = ''
}) {
  const envType = Number(job?.env_type ?? 0);
  return {
    id: Number(build.id),
    job_id: Number(job.id),
    env: String(env ?? 'default').trim(),
    domain: String(domain || '').trim(),
    is_divide_block: 0,
    env_type: envType,
    kegate_env_type: envType,
    branch: build.branch || job?.branch || '',
    deploy_platform: Number(job?.deploy_platform ?? 4),
    custom_env_name: String(customEnvName || '').trim(),
    serverWorkLoad: '',
    serverWorkLoadName: '',
    clientSubmodule: '',
    serverImagePath: ''
  };
}

export function isBuddhaAuthError(res) {
  if (!res) return true;
  if (res.statusCode === 401) return true;
  if (res.statusCode >= 300 && res.statusCode < 400) return true;
  if (res.statusCode === 200 && typeof res.raw === 'string' && /<html|<!doctype/i.test(res.raw)) return true;
  const code = res.json?.code;
  return code === 401 || code === 4000 || code === 10001;
}

function assertBuddhaOk(res, actionLabel) {
  if (res.error) {
    throw new Error(`${actionLabel}网络请求失败: ${res.error}`);
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`${actionLabel}返回 HTTP ${res.statusCode}`);
  }
  if (!res.json || typeof res.json !== 'object') {
    throw new Error(`${actionLabel}响应非 JSON（可能登录态失效或页面重定向）`);
  }
  if (res.json.code !== 0 && res.json.code !== 200) {
    throw new Error(`${actionLabel}失败: ${res.json.msg || res.json.message || JSON.stringify(res.json)}`);
  }
  return res.json.data;
}

/**
 * 创建绑定到 doRequest (credentialSession) 的浮屠青蝉客户端
 */
export function createBuddhaFeciClient(doRequest) {
  const api = (pathname) => `${BUDDHA_HOST}${pathname}`;
  const feciApi = (pathname) => `${BUDDHA_HOST}${BUDDHA_FECI_API_PREFIX}${pathname}`;

  async function getCurrentUser() {
    const res = await doRequest(feciApi('/api/user/current'), { method: 'GET' });
    return assertBuddhaOk(res, '获取浮屠青蝉当前用户');
  }

  async function searchGitProjects(keyword) {
    const res = await doRequest(
      feciApi(`/api/git/project/list?search=${encodeURIComponent(keyword)}`),
      { method: 'GET' }
    );
    const data = assertBuddhaOk(res, `搜索 Git 仓库 [${keyword}]`);
    return Array.isArray(data) ? data : [];
  }

  async function listJobsByGit(gitId) {
    const res = await doRequest(
      api(`/api/feci/jobs-by-git?all=true&git_id=${encodeURIComponent(gitId)}`),
      { method: 'GET' }
    );
    const data = assertBuddhaOk(res, `查询 Git(${gitId}) 下青蝉任务`);
    return Array.isArray(data) ? data : [];
  }

  async function getJobById(jobId) {
    const res = await doRequest(
      feciApi(`/api/job/index-inner?id=${encodeURIComponent(jobId)}`),
      { method: 'GET' }
    );
    const data = assertBuddhaOk(res, `获取浮屠青蝉任务详情 #${jobId}`);
    const job = Array.isArray(data) ? data[0] : data;
    if (!job || !job.id) {
      throw new Error(`未找到浮屠青蝉任务 #${jobId}`);
    }
    return job;
  }

  async function listBuilds(jobId, { page = 0, pageSize = 10, filterBranch = '' } = {}) {
    const qs = new URLSearchParams({
      job_id: String(jobId),
      page_size: String(pageSize),
      page: String(page),
      with_deploy_info: 'true',
      filter_branch: filterBranch || ''
    });
    const res = await doRequest(feciApi(`/api/build/list-inner?${qs.toString()}`), { method: 'GET' });
    const data = assertBuddhaOk(res, `获取任务 #${jobId} 构建列表`);
    return {
      list: Array.isArray(data?.list) ? data.list : [],
      total: Number(data?.total || 0)
    };
  }

  async function getBuildById(buildId) {
    const res = await doRequest(
      feciApi(`/api/build/index-inner?id=${encodeURIComponent(buildId)}`),
      { method: 'GET' }
    );
    const data = assertBuddhaOk(res, `获取构建详情 #${buildId}`);
    return Array.isArray(data) ? data[0] : data;
  }

  async function getBuildLog(buildId) {
    const res = await doRequest(
      feciApi(`/api/build/buildLog?id=${encodeURIComponent(buildId)}`),
      { method: 'GET' }
    );
    const data = assertBuddhaOk(res, `获取构建日志 #${buildId}`);
    return typeof data === 'string' ? data : JSON.stringify(data || '');
  }

  async function createBuild({
    jobId,
    gitId,
    branch,
    commitId = '',
    customEnvName = '',
    mutiEnvMapString = ''
  }) {
    const res = await doRequest(feciApi('/api/build/create'), {
      method: 'POST',
      headers: { Referer: `${BUDDHA_HOST}/micro-fe/feci/job/${jobId}/builds` },
      body: {
        job_id: Number(jobId),
        git_id: String(gitId),
        branch: String(branch),
        commit_id: String(commitId || ''),
        custom_env_name: String(customEnvName || ''),
        muti_env_map_string: String(mutiEnvMapString || '')
      }
    });
    return assertBuddhaOk(res, `创建浮屠青蝉构建 (job=${jobId}, branch=${branch})`);
  }

  async function deployBuild(payload) {
    const res = await doRequest(feciApi('/api/build/deploy'), {
      method: 'POST',
      headers: { Referer: `${BUDDHA_HOST}/micro-fe/feci/job/${payload.job_id}/builds` },
      body: payload
    });
    return assertBuddhaOk(res, `触发浮屠青蝉 env 发布 (build=${payload.id}, env=${payload.env})`);
  }

  async function listDeploys(buildId) {
    const res = await doRequest(
      feciApi(`/api/deploy/list?build_id=${encodeURIComponent(buildId)}`),
      { method: 'GET' }
    );
    const data = assertBuddhaOk(res, `查询构建 #${buildId} 发布记录`);
    return Array.isArray(data) ? data : [];
  }

  async function getDeployLog(deployId) {
    const res = await doRequest(
      feciApi(`/api/deploy/log?id=${encodeURIComponent(deployId)}`),
      { method: 'GET' }
    );
    const data = assertBuddhaOk(res, `获取发布日志 #${deployId}`);
    return typeof data === 'string' ? data : JSON.stringify(data || '');
  }

  async function listLatestTestEnvs(jobId) {
    const res = await doRequest(
      feciApi(`/api/deploy/latest-test-env-list?job_id=${encodeURIComponent(jobId)}`),
      { method: 'GET' }
    );
    const data = assertBuddhaOk(res, `查询任务 #${jobId} 最新测试环境发布`);
    return Array.isArray(data) ? data : [];
  }

  /**
   * 通用目标解析：支持 URL / 数字 Job ID / 缓存元数据 / Git 仓库模糊检索
   */
  async function resolveJob({
    rawTarget,
    envType = 'test',
    branch = null,
    localGitUrl = '',
    cachedMeta = null
  }) {
    const parsedUrl = parseBuddhaTarget(rawTarget);
    if (parsedUrl?.jobId) {
      const job = await getJobById(parsedUrl.jobId);
      return {
        job,
        allJobs: [job],
        serviceId: parsedUrl.serviceId || null,
        source: 'url'
      };
    }

    if (rawTarget && /^\d+$/.test(String(rawTarget).trim())) {
      const job = await getJobById(Number(rawTarget));
      return {
        job,
        allJobs: [job],
        serviceId: null,
        source: 'job-id'
      };
    }

    if (cachedMeta?.platform === 'buddha' && cachedMeta?.jobId) {
      try {
        const job = await getJobById(cachedMeta.jobId);
        return {
          job,
          allJobs: [job],
          serviceId: cachedMeta.serviceId || null,
          source: 'cache'
        };
      } catch {
        // 缓存失效时自动回退到动态检索
      }
    }

    const { pathWithNamespace, repoName } = normalizeGitRepoKey(localGitUrl || '');
    const searchTerm = (rawTarget || repoName || '').trim();
    if (!searchTerm) {
      throw new Error('未能识别目标前端仓库，请传入项目名、Job ID 或浮屠青蝉页面 URL');
    }

    let projects = await searchGitProjects(searchTerm);
    if (projects.length === 0 && searchTerm.includes('/')) {
      projects = await searchGitProjects(searchTerm.split('/').pop());
    }
    if (projects.length === 0 && searchTerm.endsWith('-fe')) {
      projects = await searchGitProjects(searchTerm.replace(/-fe$/, ''));
    }
    if (projects.length === 0) {
      throw new Error(`在浮屠青蝉未检索到与 [${searchTerm}] 匹配的 Git 仓库`);
    }

    const lowerTerm = searchTerm.toLowerCase();
    const lowerPath = pathWithNamespace.toLowerCase();
    const matchedProject =
      projects.find(p => lowerPath && String(p.path_with_namespace || '').toLowerCase() === lowerPath) ||
      projects.find(p => String(p.path_with_namespace || '').toLowerCase() === lowerTerm) ||
      projects.find(p => String(p.name || '').toLowerCase() === lowerTerm) ||
      projects[0];

    const allJobs = await listJobsByGit(matchedProject.id);
    const selected = selectBuddhaJob(allJobs, { envType, branch });
    if (!selected) {
      throw new Error(`Git 仓库 ${matchedProject.path_with_namespace} (${matchedProject.id}) 下未配置青蝉构建任务`);
    }

    // 通过 index-inner 补齐完整字段（如 disable_cache 等）
    const fullJob = await getJobById(selected.id);
    return {
      job: fullJob,
      allJobs,
      gitProject: matchedProject,
      serviceId: null,
      source: 'git-search'
    };
  }

  /**
   * 轮询单次构建直至终态（支持新创建构建与认领已有构建）
   */
  async function pollBuild({
    jobId,
    buildId = null,
    branch = '',
    commitSha = '',
    previousLatestId = null,
    timeoutMs = 600000,
    intervalMs = 5000,
    onTick = null
  }) {
    const startTime = Date.now();
    let targetBuildId = buildId ? Number(buildId) : null;

    while (Date.now() - startTime < timeoutMs) {
      const elapsedSec = Math.round((Date.now() - startTime) / 1000);
      let current = null;

      if (!targetBuildId) {
        const { list } = await listBuilds(jobId, { page: 0, pageSize: 5, filterBranch: branch });
        if (commitSha) {
          const adopted = findAdoptableBuild(list, { branch, commitSha, includeInProgress: true });
          if (adopted) {
            current = adopted.build;
            targetBuildId = Number(current.id);
          }
        }
        if (!targetBuildId && previousLatestId) {
          const newer = list.find(b => Number(b.id) > Number(previousLatestId));
          if (newer) {
            current = newer;
            targetBuildId = Number(newer.id);
          }
        } else if (!targetBuildId && !commitSha && list.length > 0) {
          current = list[0];
          targetBuildId = Number(current.id);
        }
      } else {
        current = await getBuildById(targetBuildId);
      }

      if (!current) {
        if (onTick) onTick({ elapsedSec, buildId: null, status: -1, statusMessage: '等待构建任务入队...' });
        await new Promise(r => setTimeout(r, intervalMs));
        continue;
      }

      const status = Number(current.status);
      const statusMessage = current.status_message || BUDDHA_BUILD_STATUS[status] || `状态(${status})`;
      if (onTick) onTick({ elapsedSec, buildId: targetBuildId, status, statusMessage, build: current });

      if (status === 2) {
        return {
          status: 'SUCCESS',
          build: current,
          buildId: targetBuildId,
          elapsedSec
        };
      }

      if (status === 3 || status === 4 || status === 5) {
        let logTail = '';
        try {
          const fullLog = await getBuildLog(targetBuildId);
          logTail = fullLog.split(/\r?\n/).slice(-40).join('\n');
        } catch {}
        const err = new Error(`浮屠青蝉构建失败 (#${targetBuildId}): ${statusMessage}`);
        err.buildId = targetBuildId;
        err.logTail = logTail;
        throw err;
      }

      await new Promise(r => setTimeout(r, intervalMs));
    }

    throw new Error(`浮屠青蝉构建轮询超时 (${Math.round(timeoutMs / 1000)} 秒)`);
  }

  /**
   * 轮询单次 env 发布直至终态
   */
  async function pollDeploy({
    buildId,
    deployId = null,
    previousLatestDeployId = null,
    timeoutMs = 300000,
    intervalMs = 3000,
    onTick = null
  }) {
    const startTime = Date.now();
    let targetDeployId = deployId ? Number(deployId) : null;

    while (Date.now() - startTime < timeoutMs) {
      const elapsedSec = Math.round((Date.now() - startTime) / 1000);
      const records = await listDeploys(buildId);
      let current = null;

      if (targetDeployId) {
        current = records.find(r => Number(r.id) === targetDeployId) || null;
      } else if (previousLatestDeployId) {
        current = records.find(r => Number(r.id) > Number(previousLatestDeployId)) || null;
        if (current) targetDeployId = Number(current.id);
      } else if (records.length > 0) {
        current = records[0];
        targetDeployId = Number(current.id);
      }

      if (!current) {
        if (onTick) onTick({ elapsedSec, deployId: null, status: -1, statusMessage: '等待发布记录生成...' });
        await new Promise(r => setTimeout(r, intervalMs));
        continue;
      }

      const status = Number(current.status);
      const statusMessage = current.status_message || BUDDHA_DEPLOY_STATUS[status] || `状态(${status})`;
      if (onTick) onTick({ elapsedSec, deployId: targetDeployId, status, statusMessage, deploy: current });

      if (status === 2) {
        return {
          status: 'SUCCESS',
          deploy: current,
          deployId: targetDeployId,
          elapsedSec
        };
      }

      if (status === 3 || status === 4) {
        let logTail = '';
        try {
          const fullLog = await getDeployLog(targetDeployId);
          logTail = fullLog.split(/\r?\n/).slice(-40).join('\n');
        } catch {}
        const err = new Error(`浮屠青蝉 env 发布失败 (deployId=#${targetDeployId}): ${statusMessage}`);
        err.deployId = targetDeployId;
        err.logTail = logTail;
        throw err;
      }

      await new Promise(r => setTimeout(r, intervalMs));
    }

    throw new Error(`浮屠青蝉发布轮询超时 (${Math.round(timeoutMs / 1000)} 秒)`);
  }

  return {
    getCurrentUser,
    searchGitProjects,
    listJobsByGit,
    getJobById,
    listBuilds,
    getBuildById,
    getBuildLog,
    createBuild,
    deployBuild,
    listDeploys,
    getDeployLog,
    listLatestTestEnvs,
    resolveJob,
    pollBuild,
    pollDeploy
  };
}
