#!/usr/bin/env node

/**
 * 🚀 Leo Live Inspector - 贝壳前端 CI/CD 平台 (FeCI 新青蝉 + 浮屠老青蝉 Buddha) 双引擎通用构建与部署脚本
 *
 * 核心设计：
 *   1. 【全工程通用 (Zero-Hardcoding)】：绝不绑定单一项目，同时支持新青蝉 (feci-next.ke.com + 服务云)
 *      与浮屠老青蝉 (buddha.ke.com/micro-fe/feci + env发布)；
 *   2. 【零配置自适应与自学习 (Auto-Discovery & Self-Learning)】：
 *      - 自动从本地 Git 仓库探测前端项目名、Git 地址、分支与 HEAD commit；
 *      - 支持直接传入浮屠青蝉 URL (https://buddha.ke.com/micro-fe/feci/job/8799/builds?service_id=3976)；
 *      - 成功后自动沉淀至 ~/.shrimp/skills/live-inspector/feci_catalog.json，越用越快；
 *   3. 【智能认领自动构建 (Smart Webhook Adoption)】：
 *      - 对已开启自动构建 (is_active=1) 的浮屠青蝉任务，按 commit SHA 自动认领 webhook 触发的构建，避免重复打包，并自动补齐未开启自动发布 (is_auto_promote=0) 的 env 发布闭环；
 *   4. 【多维度调试与安全红线】：
 *      - 支持 --dry-run 预检、--list 历史构建、--logs 拉取构建与发布日志、--build-id 历史包直发；
 *      - 生产环境 (prod/online / env_type=1) 代码级物理阻断自动部署。
 */

import https from 'node:https';
import { createCredentialSession, isLoginFailure } from './common/browser_credentials.js';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { URL } from 'node:url';
import {
  loadFeciCookie,
  saveFeciCookie,
  loadBuddhaCookie,
  saveBuddhaCookie,
  loadCloudCookie,
  saveCloudCookie,
  loadShipwrightCookie,
  saveShipwrightCookie
} from './common/credentials.js';
import { getFeciJobMeta, saveFeciJobMeta } from './common/services.js';
import {
  BUDDHA_HOST,
  BUDDHA_DEPLOY_PLATFORMS,
  BUDDHA_ENV_TYPES,
  BUDDHA_BUILD_STATUS,
  BUDDHA_DEPLOY_STATUS,
  parseBuddhaTarget,
  normalizeGitRepoKey,
  isBuddhaProdJob,
  buildBuddhaJobUrl,
  extractCandidateDeployEnvs,
  findAdoptableBuild,
  buildBuddhaDeployPayload,
  isBuddhaAuthError,
  createBuddhaFeciClient
} from './common/buddha_feci.js';

const FECI_HOST = 'https://feci-next.ke.com';


const credentialSessions = new Map();
async function doRequest(urlStr, options = {}, ignoredCookie = '') {
  const url = new URL(urlStr.startsWith('http') ? urlStr : `${FECI_HOST}${urlStr}`);
  let session = credentialSessions.get(url.origin);
  if (!session) {
    const configs = {
      'https://cloud.intra.ke.com': {
        load: loadCloudCookie,
        save: saveCloudCookie,
        explicit: Boolean(process.env.CLOUD_COOKIE),
        preflight: async ({ run }) => {
          await run('https://cloud.intra.ke.com/apis/ci/v1/deployment/images/self-check?pageNumber=1&pageSize=1', c => rawDoRequest('https://cloud.intra.ke.com/apis/ci/v1/deployment/images/self-check?pageNumber=1&pageSize=1', { method: 'GET' }, c), { readOnly: true });
        }
      },
      'https://shipwright.ke.com': {
        load: loadShipwrightCookie,
        save: saveShipwrightCookie,
        explicit: Boolean(process.env.SHIPWRIGHT_COOKIE),
        preflight: async ({ run }) => {
          await run('https://shipwright.ke.com/workflow-context/v1/workflows/query?pageNumber=1&pageSize=1', c => rawDoRequest('https://shipwright.ke.com/workflow-context/v1/workflows/query?pageNumber=1&pageSize=1', {
            method: 'POST',
            body: { pageNumber: 1, pageSize: 1 }
          }, c), { readOnly: true });
        }
      },
      'https://feci-next.ke.com': {
        load: loadFeciCookie,
        save: saveFeciCookie,
        explicit: Boolean(process.env.FECI_COOKIE),
        isAuthFailure: r => isLoginFailure(r) || r.json?.code === 4000,
        preflight: async ({ run }) => {
          await run(`${FECI_HOST}/api/job/list?page=1&pageSize=1`, c => rawDoRequest(`${FECI_HOST}/api/job/list?page=1&pageSize=1`, { method: 'GET' }, c), { readOnly: true });
        }
      },
      'https://buddha.ke.com': {
        load: loadBuddhaCookie,
        save: saveBuddhaCookie,
        explicit: Boolean(process.env.BUDDHA_COOKIE),
        isAuthFailure: r => isLoginFailure(r) || isBuddhaAuthError(r),
        preflight: async ({ run }) => {
          await run(
            `${BUDDHA_HOST}/api/micro-fe/feci/api/user/current`,
            c => rawDoRequest(`${BUDDHA_HOST}/api/micro-fe/feci/api/user/current`, { method: 'GET', headers: { Referer: `${BUDDHA_HOST}/` } }, c),
            { readOnly: true }
          );
        }
      }
    };
    if (!configs[url.origin]) throw new Error('不支持的凭据目标站点');
    session = createCredentialSession(configs[url.origin]);
    credentialSessions.set(url.origin, session);
  }
  const method = options.method || (options.body ? 'POST' : 'GET');
  const readOnly = method === 'GET' || (method === 'POST' && /^\/apis\/cloud-application\/list\/virtual-service\/integration\/record(?:\/[^/]+)?$/.test(url.pathname));
  return session.run(url.href, cookie => rawDoRequest(url.href,options,cookie), {readOnly});
}

// ---------------- 基础 HTTP 请求封装 ----------------

function rawDoRequest(urlStr, options = {}, cookie = '') {
  return new Promise((resolve) => {
    const url = new URL(urlStr.startsWith('http') ? urlStr : `${FECI_HOST}${urlStr}`);
    const postBody = options.body;
    const bodyStr = postBody
      ? (typeof postBody === 'string' ? postBody : JSON.stringify(postBody))
      : null;

    const headers = {
      'Accept': 'application/json, text/plain, */*',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)',
      ...(cookie ? { 'Cookie': cookie } : {}),
      ...(options.headers || {})
    };

    if (bodyStr) {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json;charset=UTF-8';
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = https.request({
      hostname: url.hostname,
      port: 443,
      path: url.pathname + url.search,
      method: options.method || (bodyStr ? 'POST' : 'GET'),
      headers,
      timeout: options.timeout || 15000
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => raw += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers,
          data: json !== null ? json : raw,
          json,
          raw
        });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ statusCode: 504, error: 'Request Timeout (15s)' });
    });

    req.on('error', (err) => {
      resolve({ statusCode: 500, error: err.message });
    });

    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// ---------------- 凭证缺失与过期引导 ----------------

function printCredentialGuide(reason = '未配置登录凭证') {
  console.log(`\n❌ 【FeCI / 青蝉平台凭证错误】: ${reason}`);
  console.log(`💡 FeCI 平台构建与部署需要独立登录态凭证 (feci-next.ke.com)`);
  console.log(`\n🔑 【请任选一种方式快速配置】:`);
  console.log(`1. 命令行快速写入:`);
  console.log(`   node scripts/feci_deploy.js --set-cookie "<完整的 Cookie 字符串>"`);
  console.log(`2. 浏览器开发者工具 (F12) 手动获取:`);
  console.log(`   在已登录的 https://feci-next.ke.com 页面按 F12 ➜ Network ➜ 复制任意接口的 Cookie 标头。`);
  console.log(`3. Chrome 扩展一键导出:`);
  console.log(`   在页面点击 "Leo cookie.txt Locally" 扩展 ➜ 下载 cookies.txt (放置在 ~/Downloads 自动识别)。\n`);
}

// ---------------- 本地 Git 工程与分支自嗅探 ----------------

function detectLocalContext() {
  let detectedApp = null;
  let detectedBranch = null;
  let detectedGitUrl = null;
  let detectedCommitSha = null;

  try {
    const remoteUrl = execSync('git remote get-url origin 2>/dev/null', { encoding: 'utf8' }).trim();
    if (remoteUrl) {
      detectedGitUrl = remoteUrl;
      const match = remoteUrl.match(/\/([^/]+?)(?:\.git)?$/);
      if (match) detectedApp = match[1];
    }
  } catch {}

  if (!detectedApp) {
    try {
      const pkgPath = path.join(process.cwd(), 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg.name) detectedApp = pkg.name;
      }
    } catch {}
  }

  if (!detectedApp) {
    detectedApp = path.basename(process.cwd());
  }

  try {
    detectedBranch = execSync('git rev-parse --abbrev-ref HEAD 2>/dev/null', { encoding: 'utf8' }).trim();
  } catch {}

  try {
    detectedCommitSha = execSync('git rev-parse HEAD 2>/dev/null', { encoding: 'utf8' }).trim();
  } catch {}

  return { detectedApp, detectedBranch, detectedGitUrl, detectedCommitSha };
}

function parseDurationMs(raw, fallbackMs) {
  if (!raw) return fallbackMs;
  const m = String(raw).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!m) return fallbackMs;
  const val = Number(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  if (unit === 'ms') return Math.round(val);
  if (unit === 'm') return Math.round(val * 60 * 1000);
  if (unit === 'h') return Math.round(val * 3600 * 1000);
  return Math.round(val * 1000);
}

function parseCliArgs(args) {
  const opts = {
    rawTarget: null,
    branch: null,
    env: 'test',
    platform: 'auto',
    deployEnv: null,
    buildId: null,
    commit: null,
    search: null,
    hasSearch: false,
    list: false,
    logs: false,
    logsBuildId: null,
    dryRun: false,
    deployOnly: false,
    ciOnly: false,
    adopt: false,
    forceBuild: false,
    webhookWaitSec: null,
    timeoutMs: 600000,
    json: false,
    help: false,
    setCookie: null,
    hasSetCookie: false,
    setCloudCookie: null,
    hasSetCloudCookie: false,
    setBuddhaCookie: null,
    hasSetBuddhaCookie: false
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') { opts.help = true; continue; }
    if (a === '-l' || a === '--list') { opts.list = true; continue; }
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (a === '--deploy-only') { opts.deployOnly = true; continue; }
    if (a === '--ci-only' || a === '--build-only') { opts.ciOnly = true; continue; }
    if (a === '--adopt') { opts.adopt = true; continue; }
    if (a === '--force-build') { opts.forceBuild = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--logs') {
      opts.logs = true;
      if (args[i + 1] && /^\d+$/.test(args[i + 1])) {
        opts.logsBuildId = Number(args[++i]);
      }
      continue;
    }
    if (a === '-b' || a === '--branch') { opts.branch = args[++i] || null; continue; }
    if (a === '-e' || a === '--env') { opts.env = (args[++i] || 'test').toLowerCase(); continue; }
    if (a === '--platform') { opts.platform = (args[++i] || 'auto').toLowerCase(); continue; }
    if (a === '--deploy-env') { opts.deployEnv = args[++i] || null; continue; }
    if (a === '--build-id') { opts.buildId = args[++i] ? Number(args[i]) : null; continue; }
    if (a === '--commit') { opts.commit = args[++i] || null; continue; }
    if (a === '--webhook-wait') { opts.webhookWaitSec = Number(args[++i] || 0); continue; }
    if (a === '--timeout') { opts.timeoutMs = parseDurationMs(args[++i], 600000); continue; }
    if (a === '-s' || a === '--search') { opts.hasSearch = true; opts.search = args[++i] || ''; continue; }
    if (a === '--set-cookie') { opts.hasSetCookie = true; opts.setCookie = args[++i] || ''; continue; }
    if (a === '--set-cloud-cookie') { opts.hasSetCloudCookie = true; opts.setCloudCookie = args[++i] || ''; continue; }
    if (a === '--set-buddha-cookie') { opts.hasSetBuddhaCookie = true; opts.setBuddhaCookie = args[++i] || ''; continue; }
    if (!a.startsWith('-') && !opts.rawTarget) {
      opts.rawTarget = a;
    }
  }
  return opts;
}

// ---------------- 浮屠青蝉 (buddha.ke.com) 通用执行引擎 ----------------

async function runBuddhaWorkflow(opts, localCtx) {
  const client = createBuddhaFeciClient(doRequest);
  const log = (...m) => { if (!opts.json) console.log(...m); };

  // 1. 搜索模式
  if (opts.hasSearch) {
    if (!opts.search) {
      console.log(`❌ 请指定搜索关键词: node scripts/feci_deploy.js --platform buddha --search <keyword>`);
      process.exit(1);
    }
    log(`🔍 正在浮屠青蝉 (buddha.ke.com) 检索 Git 仓库与构建任务: [${opts.search}]...`);
    const projects = await client.searchGitProjects(opts.search);
    const enriched = [];
    for (const p of projects.slice(0, 10)) {
      let jobs = [];
      try {
        jobs = (await client.listJobsByGit(p.id)).filter(j => Number(j.is_delete || 0) !== 1);
      } catch {}
      enriched.push({
        gitId: p.id,
        pathWithNamespace: p.path_with_namespace,
        gitUrl: p.http_url_to_repo,
        jobs: jobs.map(j => ({
          id: j.id,
          name: j.name,
          branch: j.branch,
          envType: j.env_type,
          envLabel: BUDDHA_ENV_TYPES[j.env_type] || String(j.env_type),
          deployPlatform: j.deploy_platform,
          deployPlatformLabel: BUDDHA_DEPLOY_PLATFORMS[j.deploy_platform] || String(j.deploy_platform),
          autoBuild: Number(j.is_active) === 1,
          autoPromote: Number(j.is_auto_promote) === 1,
          url: buildBuddhaJobUrl(j.id)
        }))
      });
    }

    if (opts.json) {
      console.log(JSON.stringify({ platform: 'buddha', keyword: opts.search, projects: enriched }, null, 2));
      return;
    }
    if (enriched.length === 0) {
      console.log(`未在浮屠青蝉找到与 [${opts.search}] 匹配的 Git 仓库。`);
      return;
    }
    console.log(`\n📋 命中 ${enriched.length} 个 Git 仓库:`);
    console.log(`| Git 仓库 | Git ID | Job ID | 任务名称 | 环境 | 分支 | 自动构建 | 自动发布 | 发布渠道 |`);
    console.log(`|---|---|---|---|---|---|---|---|---|`);
    for (const item of enriched) {
      if (item.jobs.length === 0) {
        console.log(`| ${item.pathWithNamespace} | ${item.gitId} | - | (无青蝉任务) | - | - | - | - | - |`);
      } else {
        for (const j of item.jobs) {
          console.log(`| ${item.pathWithNamespace} | ${item.gitId} | ${j.id} | ${j.name} | ${j.envLabel} | ${j.branch || '-'} | ${j.autoBuild ? '是' : '否'} | ${j.autoPromote ? '是' : '否'} | ${j.deployPlatformLabel} |`);
        }
      }
    }
    console.log('');
    return;
  }

  // 2. 解析目标 Job
  const targetInput = opts.rawTarget || localCtx.detectedApp;
  const cachedMeta = targetInput ? getFeciJobMeta(targetInput) : null;
  const resolved = await client.resolveJob({
    rawTarget: targetInput,
    envType: opts.env,
    branch: opts.branch,
    localGitUrl: localCtx.detectedGitUrl,
    cachedMeta
  });
  const job = resolved.job;
  const jobId = Number(job.id);
  const serviceId = resolved.serviceId || cachedMeta?.serviceId || null;
  const jobUrl = buildBuddhaJobUrl(jobId, serviceId);
  const { pathWithNamespace: jobGitPath, repoName: jobRepoName } = normalizeGitRepoKey(job.git_url || job.git_name || '');
  const { pathWithNamespace: localGitPath, repoName: localRepoName } = normalizeGitRepoKey(localCtx.detectedGitUrl || '');
  const isLocalMatchingRepo = Boolean(
    localGitPath && jobGitPath && localGitPath.toLowerCase() === jobGitPath.toLowerCase()
  ) || Boolean(
    localRepoName && jobRepoName && localRepoName.toLowerCase() === jobRepoName.toLowerCase()
  );

  // 沉淀至本地自学习目录（兼容 appName 与 gitName 两种检索键）
  const learnedMeta = {
    platform: 'buddha',
    jobId,
    jobName: job.name,
    gitId: String(job.git_id || ''),
    gitName: job.git_name || jobGitPath,
    gitUrl: job.git_url || '',
    serviceId,
    deployPlatform: Number(job.deploy_platform ?? 4),
    envType: Number(job.env_type ?? 0),
    branch: job.branch || ''
  };
  if (jobRepoName) saveFeciJobMeta(jobRepoName, learnedMeta);
  if (targetInput && !/^https?:\/\//i.test(targetInput) && !/^\d+$/.test(targetInput) && !targetInput.startsWith('buddha:')) {
    saveFeciJobMeta(targetInput, learnedMeta);
  }

  // 决定构建分支与 commit：只有当前目录确实是该前端仓库时，才自动带入本地分支与 HEAD commit
  const effectiveBranch = opts.branch || (isLocalMatchingRepo && localCtx.detectedBranch ? localCtx.detectedBranch : (job.branch || 'master'));
  const effectiveCommitSha = opts.commit || (isLocalMatchingRepo && effectiveBranch === localCtx.detectedBranch ? localCtx.detectedCommitSha : '');
  const isProdJob = isBuddhaProdJob(job, opts.env);
  const isAutoBuild = Number(job.is_active) === 1;
  const isAutoPromote = Number(job.is_auto_promote) === 1;
  const deployPlatformName = BUDDHA_DEPLOY_PLATFORMS[Number(job.deploy_platform)] || `platform(${job.deploy_platform})`;
  const envTypeName = BUDDHA_ENV_TYPES[Number(job.env_type)] || `env(${job.env_type})`;

  // 3. --list 模式：列出构建历史 + 最近测试环境发布状态
  if (opts.list) {
    const [{ list: builds }, latestEnvs] = await Promise.all([
      client.listBuilds(jobId, { page: 0, pageSize: 10, filterBranch: opts.branch || '' }),
      client.listLatestTestEnvs(jobId).catch(() => [])
    ]);

    if (opts.json) {
      console.log(JSON.stringify({
        platform: 'buddha',
        job: {
          id: jobId,
          name: job.name,
          gitName: job.git_name,
          branch: job.branch,
          envType: job.env_type,
          envLabel: envTypeName,
          deployPlatform: job.deploy_platform,
          deployPlatformLabel: deployPlatformName,
          autoBuild: isAutoBuild,
          autoPromote: isAutoPromote,
          url: jobUrl
        },
        builds: builds.map(b => ({
          id: b.id,
          branch: b.branch,
          commit: b.checkout_sha?.slice(0, 8) || '',
          status: b.status,
          statusMessage: b.status_message || BUDDHA_BUILD_STATUS[b.status] || String(b.status),
          isAuto: Number(b.is_auto) === 1,
          deployCount: Number(b.deploy_count || 0),
          deploying: Boolean(b.deploying),
          durationSec: b.duration ?? b.build_duration ?? null,
          updateTime: b.update_time || b.build_start_time || ''
        })),
        latestTestEnvs: latestEnvs
      }, null, 2));
      return;
    }

    console.log(`\n📋 浮屠青蝉 [${job.name}] (Job #${jobId} | ${job.git_name || jobRepoName}) 最近构建记录:`);
    console.log(`   分支配置: ${job.branch || '-'} | 自动构建: ${isAutoBuild ? '是' : '否'} | 自动发布: ${isAutoPromote ? '是' : '否'} | 渠道: ${deployPlatformName}`);
    console.log(`   页面直达: ${jobUrl}\n`);
    console.log(`| buildId | 分支 | Commit | 触发方式 | 构建状态 | 发布状态 | 耗时 | 更新时间 |`);
    console.log(`|---|---|---|---|---|---|---|---|`);
    for (const b of builds) {
      const sha = b.checkout_sha ? b.checkout_sha.slice(0, 8) : '-';
      const statusMsg = b.status_message || BUDDHA_BUILD_STATUS[b.status] || String(b.status);
      const deployStr = b.deploying ? '发布中' : (Number(b.deploy_count) > 0 ? `已发布(${b.deploy_count})` : '未发布');
      const dur = b.duration ? `${b.duration}s` : (b.build_duration ? `${b.build_duration}s` : '-');
      const time = b.update_time || b.build_start_time || '-';
      console.log(`| #${b.id} | ${b.branch || '-'} | ${sha} | ${Number(b.is_auto) === 1 ? '自动' : '手动'} | ${statusMsg} | ${deployStr} | ${dur} | ${time} |`);
    }
    if (Array.isArray(latestEnvs) && latestEnvs.length > 0) {
      console.log(`\n🌐 测试环境最新发布记录:`);
      for (const e of latestEnvs) {
        console.log(`   - 环境 [${e.env_name || e.test_env || '-'}] -> buildId #${e.build_id} (${e.branch || '-'}) | ${e.status_message || '-'} | ${e.end_time || e.update_time || '-'} (${e.username || '-'})`);
      }
    }
    console.log('');
    return;
  }

  // 4. --logs 模式：拉取指定或最新构建日志及发布日志
  if (opts.logs) {
    let targetBuildId = opts.logsBuildId || opts.buildId;
    if (!targetBuildId) {
      const { list } = await client.listBuilds(jobId, { page: 0, pageSize: 1 });
      if (!list.length) throw new Error(`任务 #${jobId} 暂无构建记录`);
      targetBuildId = Number(list[0].id);
    }
    const [buildLog, deploys] = await Promise.all([
      client.getBuildLog(targetBuildId).catch(e => `获取构建日志失败: ${e.message}`),
      client.listDeploys(targetBuildId).catch(() => [])
    ]);
    let deployLog = '';
    const latestDeploy = deploys[0] || null;
    if (latestDeploy?.id) {
      deployLog = await client.getDeployLog(latestDeploy.id).catch(e => `获取发布日志失败: ${e.message}`);
    }

    if (opts.json) {
      console.log(JSON.stringify({
        platform: 'buddha',
        jobId,
        buildId: targetBuildId,
        buildLogTail: buildLog.split(/\r?\n/).slice(-80).join('\n'),
        latestDeploy,
        deployLogTail: deployLog ? deployLog.split(/\r?\n/).slice(-80).join('\n') : ''
      }, null, 2));
      return;
    }

    console.log(`\n📜 浮屠青蝉构建日志 (Job #${jobId} / Build #${targetBuildId}) [尾部 60 行]:`);
    console.log('------------------------------------------------------------');
    console.log(buildLog.split(/\r?\n/).slice(-60).join('\n'));
    if (latestDeploy) {
      console.log(`\n🚀 最近发布日志 (Deploy #${latestDeploy.id} | 环境: ${latestDeploy.env_name || latestDeploy.test_env || '-'} | 状态: ${latestDeploy.status_message || '-'}) [尾部 60 行]:`);
      console.log('------------------------------------------------------------');
      console.log(deployLog.split(/\r?\n/).slice(-60).join('\n'));
    }
    console.log('');
    return;
  }

  // 5. 读取近期构建列表 & 推导发布环境（供 --dry-run 和正式执行共用）
  const { list: recentBuilds } = await client.listBuilds(jobId, { page: 0, pageSize: 10, filterBranch: opts.deployOnly ? '' : effectiveBranch });
  let recentDeploys = [];
  const latestDeployedBuild = recentBuilds.find(b => Number(b.deploy_count || 0) > 0);
  if (latestDeployedBuild) {
    recentDeploys = await client.listDeploys(latestDeployedBuild.id).catch(() => []);
  }
  const envInfo = extractCandidateDeployEnvs(job, recentDeploys);
  const targetDeployEnv = opts.deployEnv || envInfo.defaultEnv;

  // 判断智能认领候选
  const shouldAutoAdopt = !opts.forceBuild && (opts.adopt || (isAutoBuild && effectiveBranch === job.branch && Boolean(effectiveCommitSha)));
  const adoptMatch = shouldAutoAdopt
    ? findAdoptableBuild(recentBuilds, { branch: effectiveBranch, commitSha: effectiveCommitSha, includeInProgress: true })
    : null;

  let deployOnlyBuild = null;
  if (opts.deployOnly) {
    if (opts.buildId) {
      deployOnlyBuild =
        recentBuilds.find(b => Number(b.id) === Number(opts.buildId)) ||
        await client.getBuildById(opts.buildId);
      if (deployOnlyBuild && deployOnlyBuild.deploy_count === undefined) {
        const deps = await client.listDeploys(deployOnlyBuild.id).catch(() => []);
        deployOnlyBuild = { ...deployOnlyBuild, deploy_count: deps.length };
      }
    } else {
      deployOnlyBuild = recentBuilds.find(b => Number(b.status) === 2 && (!opts.branch || b.branch === opts.branch)) || recentBuilds.find(b => Number(b.status) === 2) || null;
    }
  }

  // 6. --dry-run 预检确认（零写操作）
  if (opts.dryRun) {
    const planAction = opts.deployOnly
      ? (deployOnlyBuild ? `复用构建 #${deployOnlyBuild.id} 直接触发 env发布 -> [${targetDeployEnv}]` : '⚠️ 未找到可发布的已完成构建包')
      : (adoptMatch
          ? `认领已有构建 #${adoptMatch.build.id} (状态: ${adoptMatch.build.status_message || BUDDHA_BUILD_STATUS[adoptMatch.build.status]})${opts.ciOnly ? '' : ` -> env发布 [${targetDeployEnv}]`}`
          : `${shouldAutoAdopt ? '等待 webhook 自动构建（超时兜底手动创建）' : '手动创建新构建'}${opts.ciOnly ? '' : ` -> env发布 [${targetDeployEnv}]`}`);

    const summary = {
      platform: 'buddha',
      mode: opts.deployOnly ? 'deploy-only' : (opts.ciOnly ? 'ci-only' : 'build-and-deploy'),
      job: {
        id: jobId,
        name: job.name,
        gitId: String(job.git_id || ''),
        gitName: job.git_name || jobGitPath,
        gitUrl: job.git_url || '',
        defaultBranch: job.branch || '',
        envType: Number(job.env_type ?? 0),
        envLabel: envTypeName,
        deployPlatform: Number(job.deploy_platform ?? 4),
        deployPlatformLabel: deployPlatformName,
        autoBuild: isAutoBuild,
        autoPromote: isAutoPromote,
        isProd: isProdJob,
        url: jobUrl
      },
      execution: {
        branch: effectiveBranch,
        commitSha: effectiveCommitSha || null,
        localRepoMatched: isLocalMatchingRepo,
        adoptCandidate: adoptMatch ? {
          buildId: adoptMatch.build.id,
          status: adoptMatch.build.status,
          statusMessage: adoptMatch.build.status_message,
          deployCount: Number(adoptMatch.build.deploy_count || 0),
          commit: adoptMatch.build.checkout_sha?.slice(0, 8) || ''
        } : null,
        deployOnlyBuild: deployOnlyBuild ? {
          buildId: deployOnlyBuild.id,
          branch: deployOnlyBuild.branch,
          status: deployOnlyBuild.status,
          deployCount: Number(deployOnlyBuild.deploy_count || 0),
          commit: deployOnlyBuild.checkout_sha?.slice(0, 8) || ''
        } : null,
        targetDeployEnv,
        candidateDeployEnvs: envInfo.candidates,
        deployEnvSource: opts.deployEnv ? 'cli-arg' : envInfo.source,
        planAction
      }
    };

    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log(`\n📋 【Pre-flight 预检确认 (浮屠青蝉 Buddha FeCI)】:`);
    console.log(`   - 前端仓库: ${job.git_name || jobRepoName} (git_id: ${job.git_id})`);
    console.log(`   - 任务名称: ${job.name} (Job ID: ${jobId} | ${envTypeName})`);
    console.log(`   - 自动配置: 自动构建=${isAutoBuild ? '是' : '否'} | 自动发布=${isAutoPromote ? '是' : '否'} | 渠道=${deployPlatformName}`);
    console.log(`   - 目标分支: ${effectiveBranch}${effectiveCommitSha ? ` (Commit: ${effectiveCommitSha.slice(0, 8)})` : ''}`);
    if (opts.deployOnly && deployOnlyBuild) {
      console.log(`   - 待发产物: Build #${deployOnlyBuild.id} (分支: ${deployOnlyBuild.branch}, Commit: ${deployOnlyBuild.checkout_sha?.slice(0, 8) || '-'}, 已发布次数: ${deployOnlyBuild.deploy_count || 0})`);
    } else if (adoptMatch) {
      console.log(`   - 智能认领: 命中已有构建 Build #${adoptMatch.build.id} (状态: ${adoptMatch.build.status_message || BUDDHA_BUILD_STATUS[adoptMatch.build.status]}, 已发布次数: ${adoptMatch.build.deploy_count || 0})`);
    }
    if (!opts.ciOnly) {
      console.log(`   - 发布环境: ${targetDeployEnv} (候选: ${envInfo.candidates.join(', ') || 'default'} | 推导依据: ${opts.deployEnv ? '显式参数' : envInfo.source})`);
    }
    console.log(`   - 预计动作: ${planAction}`);
    console.log(`   - 页面直达: ${jobUrl}`);
    if (isProdJob) {
      console.log(`   - ⚠️ 安全提示: 该任务为生产任务 (env_type=1 / 发布平台)，已锁定禁止自动部署，仅支持只读探查。`);
    } else {
      console.log(`   ✅ 预检通过，确认后可去掉 --dry-run 执行。`);
    }
    console.log('');
    return;
  }

  // 7. 生产安全红线硬拦截（正式执行前再次校验 Job 本身的 env_type / deploy_platform）
  if (isProdJob && !opts.ciOnly) {
    console.log(`\n🛑 【安全红线拦截】: 浮屠青蝉生产任务 [${job.name} (#${jobId})] 禁止全自动部署到生产环境!`);
    console.log(`💡 请前往官方控制台走生产发布审批流程:`);
    console.log(`   👉 浮屠青蝉任务页: ${jobUrl}`);
    console.log(`   👉 服务云交付中心: https://cloud.intra.ke.com/console/project/cloud/application/delivery-list?envType=online\n`);
    process.exit(1);
  }

  // 8. 执行构建阶段（除非 --deploy-only）
  let finalBuild = null;
  let buildAction = 'reused';
  let buildElapsedSec = 0;

  if (opts.deployOnly) {
    if (!deployOnlyBuild) {
      throw new Error(`任务 #${jobId} 未找到状态为「已完成」的构建包，请先构建或显式指定 --build-id`);
    }
    if (Number(deployOnlyBuild.status) !== 2) {
      throw new Error(`指定构建 #${deployOnlyBuild.id} 当前状态为 [${deployOnlyBuild.status_message || deployOnlyBuild.status}]，尚未完成构建，无法发布`);
    }
    finalBuild = deployOnlyBuild;
    log(`\n📦 【跳过构建 (--deploy-only)】复用已有完成产物 Build #${finalBuild.id} (分支: ${finalBuild.branch}, Commit: ${finalBuild.checkout_sha?.slice(0, 8) || '-'})`);
  } else {
    log(`\n======================================================`);
    log(`🚀 开始执行浮屠青蝉 [${job.name}] 前端构建${opts.ciOnly ? '' : '与发布'}流水线`);
    log(`   仓库: ${job.git_name || jobRepoName} | Job ID: ${jobId} | 分支: ${effectiveBranch}`);
    log(`======================================================`);

    let targetBuildId = null;
    let previousLatestId = recentBuilds[0] ? Number(recentBuilds[0].id) : null;

    if (adoptMatch) {
      targetBuildId = Number(adoptMatch.build.id);
      buildAction = Number(adoptMatch.build.status) === 2 ? 'adopted-completed' : 'adopted-running';
      log(`\n⚡ 【智能认领自动构建】命中匹配 Commit (${effectiveCommitSha.slice(0, 8)}) 的构建 #${targetBuildId}，跳过重复打包！`);
    } else if (shouldAutoAdopt && effectiveCommitSha) {
      const waitSec = opts.webhookWaitSec !== null ? opts.webhookWaitSec : 15;
      if (waitSec > 0) {
        log(`\n👀 任务已开启 push 自动构建，等待 ${waitSec}s 检查 GitLab webhook 是否已自动触发 Commit (${effectiveCommitSha.slice(0, 8)})...`);
        const waitDeadline = Date.now() + waitSec * 1000;
        while (Date.now() < waitDeadline) {
          const { list: fresh } = await client.listBuilds(jobId, { page: 0, pageSize: 5, filterBranch: effectiveBranch });
          const found = findAdoptableBuild(fresh, { branch: effectiveBranch, commitSha: effectiveCommitSha, includeInProgress: true });
          if (found) {
            targetBuildId = Number(found.build.id);
            buildAction = Number(found.build.status) === 2 ? 'adopted-completed' : 'adopted-running';
            log(`   ⚡ 已认领 webhook 自动构建 #${targetBuildId}！`);
            break;
          }
          await new Promise(r => setTimeout(r, 3000));
        }
      }
    }

    if (!targetBuildId) {
      buildAction = 'created';
      log(`\n📦 【步骤 1/2: 触发浮屠青蝉构建】`);
      log(`   Job ID: ${jobId} | Git ID: ${job.git_id} | 分支: ${effectiveBranch}${opts.commit ? ` | Commit: ${opts.commit}` : ''}`);
      const created = await client.createBuild({
        jobId,
        gitId: job.git_id,
        branch: effectiveBranch,
        commitId: opts.commit || ''
      });
      if (created && (created.id || created.build_id)) {
        targetBuildId = Number(created.id || created.build_id);
      }
      log(`   ✅ 构建请求已下发${targetBuildId ? ` (Build #${targetBuildId})` : ''}`);
    }

    if (buildAction === 'adopted-completed') {
      finalBuild = adoptMatch.build;
    } else {
      log(`\n⏳ 【轮询构建进度】(超时限制: ${Math.round(opts.timeoutMs / 1000)}s)`);
      const buildRes = await client.pollBuild({
        jobId,
        buildId: targetBuildId,
        branch: effectiveBranch,
        commitSha: buildAction.startsWith('adopted') ? effectiveCommitSha : '',
        previousLatestId,
        timeoutMs: opts.timeoutMs,
        intervalMs: 5000,
        onTick: ({ elapsedSec, buildId, statusMessage }) => {
          log(`   [${elapsedSec}s] Build ${buildId ? `#${buildId}` : '(排队中)'} | 状态: ${statusMessage}`);
        }
      });
      finalBuild = buildRes.build;
      buildElapsedSec = buildRes.elapsedSec;
      log(`   🎉 构建完成! Build #${finalBuild.id} (轮询耗时: ${buildElapsedSec}s)`);
    }
  }

  // 9. 执行 env 发布阶段（除非 --ci-only）
  let deployResult = null;
  if (!opts.ciOnly) {
    log(`\n🚀 【步骤 2/2: 触发浮屠青蝉 env 发布】`);
    log(`   Build ID: #${finalBuild.id} | 目标环境: ${targetDeployEnv} | 渠道: ${deployPlatformName}`);

    const existingDeploys = await client.listDeploys(finalBuild.id).catch(() => []);
    const previousLatestDeployId = existingDeploys[0] ? Number(existingDeploys[0].id) : null;

    const payload = buildBuddhaDeployPayload({
      job,
      build: finalBuild,
      env: targetDeployEnv
    });
    const deployResp = await client.deployBuild(payload);
    const createdDeployId = deployResp?.deploy_id || deployResp?.id || null;
    log(`   ✅ env 发布指令已下发${createdDeployId ? ` (Deploy #${createdDeployId})` : ''}`);

    log(`   ⏳ 正在轮询 env 发布状态...`);
    deployResult = await client.pollDeploy({
      buildId: finalBuild.id,
      deployId: createdDeployId,
      previousLatestDeployId,
      timeoutMs: 300000,
      intervalMs: 3000,
      onTick: ({ elapsedSec, deployId, statusMessage }) => {
        log(`   [${elapsedSec}s] Deploy ${deployId ? `#${deployId}` : '(初始化)'} | 状态: ${statusMessage}`);
      }
    });
    log(`   🎉 env 发布完成! Deploy #${deployResult.deployId} (耗时: ${deployResult.elapsedSec}s)`);
  }

  // 10. 交付报告
  const report = {
    platform: 'buddha',
    success: true,
    jobId,
    jobName: job.name,
    gitName: job.git_name || jobRepoName,
    branch: finalBuild.branch || effectiveBranch,
    buildId: Number(finalBuild.id),
    buildAction,
    buildElapsedSec,
    commit: finalBuild.checkout_sha || effectiveCommitSha || '',
    deployEnv: opts.ciOnly ? null : targetDeployEnv,
    deployId: deployResult?.deployId || null,
    deployElapsedSec: deployResult?.elapsedSec || 0,
    url: jobUrl
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\n🎉 ================== 浮屠青蝉前端交付报告 ==================`);
  console.log(`前端仓库: ${report.gitName}`);
  console.log(`青蝉任务: ${report.jobName} (Job ID: ${jobId} | ${deployPlatformName})`);
  console.log(`构建分支: ${report.branch}${report.commit ? ` (${report.commit.slice(0, 8)})` : ''}`);
  console.log(`构建产物: Build #${report.buildId} (${buildAction})`);
  if (deployResult) {
    console.log(`发布环境: ${targetDeployEnv} (Deploy #${deployResult.deployId} | 耗时 ${deployResult.elapsedSec}s)`);
  }
  console.log(`青蝉直达: ${jobUrl}`);
  console.log(`============================================================\n`);
}

// ---------------- 动态任务检索与自适应解析 ----------------

async function searchJobs(keyword, cookie) {
  const queryUrl = `/api/job/list?name=${encodeURIComponent(keyword)}&page=1&pageSize=20`;
  const res = await doRequest(queryUrl, { method: 'GET' }, cookie);
  if (res.json?.code === 4000) {
    printCredentialGuide('未登录或登录会话已过期');
    process.exit(1);
  }
  return res.json?.data?.list || [];
}

async function resolveFeciJobId(target, cookie) {
  // 1. 如果传入的是纯数字 ID，直接使用并反查验证
  if (/^\d+$/.test(target)) {
    const id = Number(target);
    const detail = await getJobDetail(id, cookie);
    if (detail) {
      const appName = detail.name || `job-${id}`;
      saveFeciJobMeta(appName, { jobId: id, jobName: detail.name, gitUrl: detail.gitUrl });
    }
    return id;
  }

  const appName = target.trim();

  // 2. 检查本地持久化自学习缓存 (feci_catalog.json)
  const cachedMeta = getFeciJobMeta(appName);
  if (cachedMeta?.jobId) {
    console.log(`⚡ 命中本地自学习资产库: [${appName}] -> Job ID: ${cachedMeta.jobId} (${cachedMeta.jobName || '-'})`);
    return cachedMeta.jobId;
  }

  // 3. 动态调用平台 API 进行自适应嗅探
  console.log(`🔍 正在 FeCI 平台动态检索微服务 [${appName}] 对应的流水线任务...`);
  let list = await searchJobs(appName, cookie);

  // 如果带 -fe 搜不到，尝试去除 -fe 检索
  if ((!list || list.length === 0) && appName.endsWith('-fe')) {
    const stripped = appName.replace(/-fe$/, '');
    list = await searchJobs(stripped, cookie);
  }

  if (!list || list.length === 0) {
    throw new Error(`在 FeCI 平台未检索到与 [${appName}] 相关的构建任务，请使用 --search <关键词> 查询任务列表`);
  }

  // 4. 精准匹配候选：优先匹配 gitUrl 包含工程名的任务，其次匹配任务名称
  const exactGit = list.find(j => j.gitUrl && (j.gitUrl.includes(`/${appName}.git`) || j.gitUrl.includes(`/${appName}/`) || j.gitUrl.endsWith(`/${appName}`)));
  const exactName = list.find(j => j.name && j.name.toLowerCase() === appName.toLowerCase());
  const fuzzy = list[0];

  const matched = exactGit || exactName || fuzzy;

  console.log(`✅ 自动嗅探到目标流水线: ${matched.name} (Job ID: ${matched.id})`);
  console.log(`   代码仓库: ${matched.gitUrl || '-'}`);

  // 5. 静默沉淀至本地自学习缓存
  saveFeciJobMeta(appName, {
    jobId: matched.id,
    jobName: matched.name,
    gitUrl: matched.gitUrl
  });

  return matched.id;
}

// ---------------- FeCI API 业务接口 ----------------

async function getJobDetail(jobId, cookie) {
  const res = await doRequest(`/api/job/detail?id=${jobId}`, { method: 'GET' }, cookie);
  if (res.json?.code === 4000) {
    printCredentialGuide('未登录或登录会话已过期');
    process.exit(1);
  }
  if (res.json?.code !== 0 && res.json?.code !== 200) {
    throw new Error(`获取任务详情失败: ${res.json?.msg || JSON.stringify(res.data)}`);
  }
  return res.json.data;
}

async function listBuildRecords(jobId, cookie, page = 1, pageSize = 5) {
  const res = await doRequest(`/api/build/list?id=${jobId}&page=${page}&pageSize=${pageSize}`, { method: 'GET' }, cookie);
  if (res.json?.code === 4000) {
    printCredentialGuide('未登录或登录会话已过期');
    process.exit(1);
  }
  return res.json?.data?.list || [];
}

async function triggerBuild(jobId, branch, cookie) {
  console.log(`\n📦 【步骤 1/2: 触发前端 FeCI 构建】`);
  console.log(`   任务 ID: ${jobId}`);
  console.log(`   目标分支: ${branch}`);

  const res = await doRequest(`/api/build/start`, {
    method: 'POST',
    body: { id: Number(jobId), branch }
  }, cookie);

  if (res.json?.code === 4000) {
    printCredentialGuide('未登录或登录会话已过期');
    process.exit(1);
  }

  if (res.json?.code !== 0 && res.json?.code !== 200) {
    throw new Error(`触发构建失败: ${res.json?.msg || JSON.stringify(res.data)}`);
  }

  console.log(`   ✅ 构建指令已下发成功! (${res.json?.msg || '开始构建'})`);
  return res.json.data;
}

async function pollBuildUntilComplete(jobId, branch, cookie, timeoutMs = 600000, intervalMs = 5000, previousLatestId = null) {
  console.log(`\n⏳ 【步骤 2/2: 轮询构建与发布状态】(超时限制: ${Math.round(timeoutMs/1000)}s)`);
  const startTime = Date.now();

  let targetRecordId = null;

  while (Date.now() - startTime < timeoutMs) {
    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    process.stdout.write(`   [${elapsedSec}s] 检查构建状态... `);

    const records = await listBuildRecords(jobId, cookie, 1, 3);
    const latest = records[0];

    if (!latest) {
      console.log('未查到构建记录，稍后重试...');
      await new Promise(r => setTimeout(r, intervalMs));
      continue;
    }

    if (!targetRecordId) {
      if (previousLatestId) {
        const newer = records.find(r => (r.id && r.id > previousLatestId) || (r.recordId && r.recordId !== previousLatestId));
        if (newer) {
          targetRecordId = newer.id || newer.recordId;
        } else {
          console.log('等待新构建任务入队...');
          await new Promise(r => setTimeout(r, intervalMs));
          continue;
        }
      } else {
        targetRecordId = latest.id || latest.recordId;
      }
    }

    const currentRecord = records.find(r => (r.recordId || r.id) === targetRecordId) || latest;
    const status = currentRecord.status || currentRecord.workflowInfo?.status?.runningStatus || currentRecord.state || 'RUNNING';
    const statusStr = currentRecord.statusText || currentRecord.statusStr || status;

    console.log(`记录: #${currentRecord.id || targetRecordId} | 状态: ${statusStr}`);

    if (status === 'SUCCESS' || status === 'success' || status === 2 || statusStr === '构建成功') {
      console.log(`   🎉 前端构建与部署成功完成! 总耗时: ${elapsedSec} 秒`);

      // 获取产物详情
      const recId = currentRecord.recordId || currentRecord.id;
      let productData = null;
      try {
        const productRes = await doRequest(`/api/build/recordsProduct?recordId=${recId}`, { method: 'GET' }, cookie);
        productData = productRes.json?.data;
      } catch {}

      return {
        status: 'SUCCESS',
        record: currentRecord,
        product: productData,
        elapsedSec
      };
    }

    if (status === 'FAILED' || status === 'FAIL' || status === 'ERROR' || status === 3 || statusStr === '构建失败') {
      throw new Error(`前端构建失败! 终态: ${statusStr} (详情查看: ${FECI_HOST}/jobDetail?id=${jobId})`);
    }

    await new Promise(r => setTimeout(r, intervalMs));
  }

  throw new Error(`构建超时 (${Math.round(timeoutMs/1000)} 秒) 未完成`);
}

// ---------------- 服务云交付中心 (Cloud Console Delivery) 前端发布执行器 ----------------

async function fetchCloudWorkloads(serviceId, envType, cookie) {
  const wlRes = await doRequest(`https://cloud.intra.ke.com/apis/cloud-application/app/${serviceId}/virtual-services?serviceId=${serviceId}&envType=${envType}`, {
    method: 'GET'
  }, cookie);

  if (wlRes.statusCode === 200 && wlRes.json?.code === 200000 && Array.isArray(wlRes.json.data)) {
    return wlRes.json.data;
  }
  return [];
}

async function fetchIntegrationRecords(serviceId, envType, cookie) {
  const recRes = await doRequest('https://cloud.intra.ke.com/apis/cloud-application/list/virtual-service/integration/record', {
    method: 'POST',
    body: {
      service_id: serviceId,
      page_size: 10,
      envtype: envType,
      page_number: 1
    }
  }, cookie);

  if (recRes.statusCode === 200 && recRes.json?.code === 200000 && Array.isArray(recRes.json.data?.list)) {
    return recRes.json.data.list;
  }
  return [];
}

async function fetchRecordDetail(recordId, cookie) {
  const detailRes = await doRequest(`https://cloud.intra.ke.com/apis/cloud-application/list/virtual-service/integration/record/${recordId}`, {
    method: 'POST',
    body: {}
  }, cookie);

  if (detailRes.statusCode === 200 && detailRes.json?.code === 200000 && detailRes.json.data) {
    return detailRes.json.data;
  }
  return null;
}

async function fetchCdnModules(serviceId, envType, cookie) {
  const envKey = envType === 'test' ? 'testing' : 'staging';
  const cdnRes = await doRequest(`https://cloud.intra.ke.com/cloud-proxy-api/resource_instance/cdn_path/slave_search/list_by_service_id?current_page=1&page_size=10&path=&environment=${envKey}&service_id=${serviceId}`, {
    method: 'GET'
  }, cookie);

  if (cdnRes.statusCode === 200 && Array.isArray(cdnRes.json?.data?.list)) {
    return cdnRes.json.data.list.map(item => ({
      module: `${item.cdn_domain}/${item.path}`,
      path: item.path
    }));
  }
  return [];
}

async function deployFrontendToCloudConsole({
  serviceId,
  envType = 'test',
  targetCommitId = null,
  targetRecordId = null,
  cloudCookie = null
}) {
  console.log(`\n🚀 【步骤: 服务云交付中心自动化发布】`);
  console.log(`   目标微服务: ${serviceId}`);
  console.log(`   目标环境: ${envType}`);

  const cookie = cloudCookie || loadCloudCookie();


  // 1. 获取工作负载
  console.log(`   🔍 正在查询服务 [${serviceId}] 的 [${envType}] 工作负载...`);
  let workloads = await fetchCloudWorkloads(serviceId, envType, cookie);
  if (workloads.length === 0 && serviceId.endsWith('-fe')) {
    const stripped = serviceId.replace(/-fe$/, '');
    workloads = await fetchCloudWorkloads(stripped, envType, cookie);
  }

  const targetWl = workloads.find(w => w.envType === envType) || workloads[0];
  if (!targetWl) {
    throw new Error(`在服务云中未找到服务 [${serviceId}] 对应的 [${envType}] 工作负载`);
  }
  const workloadId = targetWl.id;
  const workloadName = targetWl.name || workloadId;
  console.log(`   ✅ 匹配到工作负载: ${workloadName} (${workloadId})`);

  // 2. 查询云平台 integration record
  console.log(`   🔍 正在检索服务云构建产物记录...`);
  const recordList = await fetchIntegrationRecords(serviceId, envType, cookie);
  if (!recordList || recordList.length === 0) {
    throw new Error(`未查询到服务 [${serviceId}] 在服务云的构建产物记录`);
  }

  let matchedRecord = null;
  if (targetRecordId) {
    matchedRecord = recordList.find(r => r.recordId === targetRecordId);
  }
  if (!matchedRecord && targetCommitId) {
    matchedRecord = recordList.find(r => r.commitId?.startsWith(targetCommitId) || targetCommitId.startsWith(r.commitId));
  }
  if (!matchedRecord) {
    matchedRecord = recordList[0];
  }

  console.log(`   ✅ 选取构建记录: #${matchedRecord.recordId} (Commit: ${matchedRecord.commitId?.slice(0, 8) || '-'})`);

  // 3. 查询单条记录产物详情
  const product = await fetchRecordDetail(matchedRecord.recordId, cookie);
  if (!product) {
    throw new Error(`获取记录 [${matchedRecord.recordId}] 产物详情失败`);
  }
  console.log(`   🏷️  容器镜像: ${product.imageAddress || '无'}`);
  console.log(`   📦 静态资源: ${product.tarAddress ? '已生成 TAR' : '无'}`);

  // 4. 查询静态资源 CDN 模块配置
  let cdnApplyParams = [];
  if (product.cdnApply) {
    console.log(`   🔍 正在匹配静态资源 CDN 映射...`);
    const cdnList = await fetchCdnModules(serviceId, envType, cookie);
    if (cdnList.length > 0) {
      cdnApplyParams = cdnList.slice(0, 1);
      console.log(`   🌐 绑定 CDN 模块: ${cdnApplyParams[0].module}`);
    }
  }

  // 5. 下发 Delivery Task 发布指令
  console.log(`   🚀 正在向服务云下发【创建发布任务】指令...`);
  const deliveryPayload = {
    serviceId,
    envType,
    recordId: matchedRecord.recordId,
    envName: workloadId,
    deploymentApply: product.deploymentApply !== false,
    cdnApply: product.cdnApply !== false && cdnApplyParams.length > 0,
    cdn_apply_params: cdnApplyParams,
    imageAddress: product.imageAddress,
    tarAddress: product.tarAddress
  };

  const deliverRes = await doRequest(`https://cloud.intra.ke.com/apis/cloud-application/app/${serviceId}/virtual-service/delivery`, {
    method: 'PUT',
    body: deliveryPayload
  }, cookie);

  if (deliverRes.statusCode !== 200 || deliverRes.json?.code !== 200000) {
    throw new Error(`服务云下发发布失败: ${deliverRes.json?.message || JSON.stringify(deliverRes.data)}`);
  }

  const deliveryTaskId = deliverRes.json.data?.workflow_id || '-';
  console.log(`   ✅ 发布任务已创建! 交付流水线 ID: ${deliveryTaskId}`);

  // 6. 实时轮询发布进度
  console.log(`   ⏳ 正在轮询服务云交付任务执行进度...`);
  const pollStart = Date.now();
  const timeoutMs = 300000;
  let finalStatus = null;

  while (Date.now() - pollStart < timeoutMs) {
    const elapsedSec = Math.round((Date.now() - pollStart) / 1000);
    const statusRes = await doRequest(`https://cloud.intra.ke.com/apis/cloud-application/app/${serviceId}/virtual-service/${workloadId}/delivery/status`, {
      method: 'GET'
    }, cookie);

    if (statusRes.statusCode === 200 && statusRes.json?.code === 200000 && statusRes.json.data?.status) {
      const statusObj = statusRes.json.data.status;
      const steps = statusObj.steps || [];
      const latest = steps[steps.length - 1];

      process.stdout.write(`\r   [${elapsedSec}s] 状态: ${statusObj.status} | 阶段: ${latest?.typeDisplay || '执行中'} (${latest?.phase || 'running'})    `);

      if (statusObj.finished || statusObj.status === 'succeeded') {
        console.log(`\n   🎉 服务云交付发布全部完成! 总耗时: ${elapsedSec} 秒`);
        steps.forEach(s => {
          console.log(`      ✔ [${s.typeDisplay}]: ${s.phase}`);
        });
        finalStatus = statusObj;
        break;
      }

      if (statusObj.status === 'failed') {
        console.log(`\n   ❌ 交付发布失败!`);
        throw new Error(`服务云交付失败: ${JSON.stringify(statusObj)}`);
      }
    }

    await new Promise(r => setTimeout(r, 4000));
  }

  if (!finalStatus) {
    throw new Error('服务云交付任务轮询超时 (300s)');
  }

  return {
    success: true,
    workloadId,
    workloadName,
    recordId: matchedRecord.recordId,
    imageAddress: product.imageAddress,
    deliveryTaskId
  };
}

// ---------------- 主入口函数 ----------------

async function main() {
  const args = process.argv.slice(2);
  const opts = parseCliArgs(args);

  // 0. 帮助说明
  if (opts.help) {
    console.log(`\n🚀 Leo Live Inspector - 贝壳前端 CI/CD 平台 (FeCI 新青蝉 + 浮屠老青蝉 Buddha) 双引擎通用构建部署工具`);
    console.log(`用法: node scripts/feci_deploy.js [appName|jobId|buddhaUrl] [options]`);
    console.log(`\n选项:`);
    console.log(`  [appName|jobId|url]      目标前端项目名、Job ID、buddha:<jobId> 或浮屠青蝉页面 URL (默认从本地 Git 仓库识别)`);
    console.log(`  --platform <mode>        引擎模式: auto(默认) | buddha(浮屠老青蝉 buddha.ke.com) | next(新青蝉 feci-next.ke.com)`);
    console.log(`  -b, --branch <branch>    构建的代码分支 (默认匹配仓库时读取本地分支，否则读取 Job 默认分支)`);
    console.log(`  -e, --env <env>          目标环境类型 (默认: test, 支持 preview/staging, 严格拦截 prod/online)`);
    console.log(`  --deploy-env <envName>   [Buddha] 指定 env发布 目标环境名 (如 default / test，默认参考近期发布自动推导)`);
    console.log(`  --build-id <id>          [Buddha] 指定已有 buildId (配合 --deploy-only 或 --logs 使用)`);
    console.log(`  --commit <sha>           [Buddha] 按指定 commitId 创建或认领构建`);
    console.log(`  --adopt                  [Buddha] 优先认领同分支同 commit 的已有/自动构建，避免重复打包`);
    console.log(`  --force-build            [Buddha] 强制新建构建，不认领 webhook 自动构建`);
    console.log(`  --webhook-wait <sec>     [Buddha] 开启自动构建时等待 webhook 出现的秒数 (默认: 15)`);
    console.log(`  -s, --search <keyword>   搜索平台构建任务 (加 --platform buddha 搜浮屠青蝉 Git 仓库与任务)`);
    console.log(`  -l, --list               列出当前任务的历史构建记录与最新测试环境发布状态`);
    console.log(`  --logs [buildId]         [Buddha] 查看指定或最新构建的构建日志与发布日志`);
    console.log(`  --dry-run                安全预检模式，打印任务配置、自动构建状态与发布目标，不触发写操作`);
    console.log(`  --deploy-only            跳过构建，直接发布最新(或 --build-id 指定)已完成构建包`);
    console.log(`  --ci-only / --build-only 仅执行构建并轮询完成，不触发后续环境部署`);
    console.log(`  --timeout <dur>          构建轮询超时时间 (默认: 10m，支持 300s / 15m)`);
    console.log(`  --json                   输出结构化 JSON`);
    console.log(`  --set-cookie "<str>"        保存新青蝉 (feci-next.ke.com) Cookie`);
    console.log(`  --set-buddha-cookie "<str>" 保存浮屠青蝉 (buddha.ke.com) Cookie`);
    console.log(`  --set-cloud-cookie "<str>"  保存服务云 (cloud.intra.ke.com) Cookie`);
    console.log(`  -h, --help               显示帮助信息`);
    console.log(`\n示例:`);
    console.log(`  # 1) 直接贴浮屠青蝉页面 URL 预检 / 查看构建历史 / 一键构建并 env 发布:`);
    console.log(`  node scripts/feci_deploy.js "https://buddha.ke.com/micro-fe/feci/job/8799/builds?service_id=3976" --dry-run`);
    console.log(`  node scripts/feci_deploy.js "https://buddha.ke.com/micro-fe/feci/job/8799/builds?service_id=3976" --list`);
    console.log(`  # 2) 将已自动构建完成的 buildId 直接 env 发布到测试环境:`);
    console.log(`  node scripts/feci_deploy.js iot-platform-fe --platform buddha --deploy-only --build-id 1801300 --deploy-env default`);
    console.log(`  # 3) 在任意前端项目目录自动识别仓库与分支（若 push qa 已触发自动构建则智能认领 + 自动补发）:`);
    console.log(`  node scripts/feci_deploy.js --platform buddha`);
    console.log(`  # 4) 新青蝉 + 服务云交付中心（兼容原有模式）:`);
    console.log(`  node scripts/feci_deploy.js smart-customer-service-fe -b master\n`);
    process.exit(0);
  }

  // 1. 设置 Cookie
  if (opts.hasSetCookie) {
    if (!opts.setCookie) {
      console.log(`❌ 请提供 Cookie 字符串: node scripts/feci_deploy.js --set-cookie "<cookie>"`);
      process.exit(1);
    }
    saveFeciCookie(opts.setCookie);
    console.log(`✅ FeCI (feci-next) 凭证已成功保存至 ~/.shrimp/skills/live-inspector/feci_cookie.json`);
    process.exit(0);
  }

  if (opts.hasSetBuddhaCookie) {
    if (!opts.setBuddhaCookie) {
      console.log(`❌ 请提供 Cookie 字符串: node scripts/feci_deploy.js --set-buddha-cookie "<cookie>"`);
      process.exit(1);
    }
    saveBuddhaCookie(opts.setBuddhaCookie);
    console.log(`✅ 浮屠青蝉 (buddha.ke.com) 凭证已成功保存至 ~/.shrimp/skills/live-inspector/buddha_cookie.json`);
    process.exit(0);
  }

  if (opts.hasSetCloudCookie) {
    if (!opts.setCloudCookie) {
      console.log(`❌ 请提供 Cookie 字符串: node scripts/feci_deploy.js --set-cloud-cookie "<cookie>"`);
      process.exit(1);
    }
    saveCloudCookie(opts.setCloudCookie);
    console.log(`✅ 服务云凭证已成功保存至 ~/.shrimp/skills/live-inspector/cloud_token.json`);
    process.exit(0);
  }

  // 2. 环境参数与生产红线拦截（只读的 --list / --logs / --search / --dry-run 允许查看信息，其余写操作硬拦截）
  const envType = opts.env || 'test';
  const isReadOnlyCommand = opts.list || opts.logs || opts.hasSearch || opts.dryRun;

  if (!isReadOnlyCommand && ['prod', 'production', 'online', 'prd'].includes(envType)) {
    console.log(`\n🛑 【安全红线拦截】: 前端微服务禁止全自动部署到生产环境 (prod/online)!`);
    console.log(`💡 请在官方交付平台通过标准生产审批流程发布:`);
    console.log(`   👉 https://cloud.intra.ke.com/console/project/cloud/application/delivery-list?envType=online\n`);
    process.exit(1);
  }

  // 3. 本地 Git 上下文探测 & 平台智能路由
  const localCtx = detectLocalContext();
  const parsedBuddha = parseBuddhaTarget(opts.rawTarget);
  const candidateApp = opts.rawTarget || localCtx.detectedApp;
  const cachedMeta = (!opts.hasSearch && candidateApp) ? getFeciJobMeta(candidateApp) : null;

  const isBuddhaExplicit =
    opts.platform === 'buddha' ||
    Boolean(parsedBuddha) ||
    Boolean(opts.deployEnv || opts.buildId || opts.commit || opts.logs || opts.adopt || opts.forceBuild) ||
    (opts.platform === 'auto' && !opts.hasSearch && cachedMeta?.platform === 'buddha');

  if (isBuddhaExplicit) {
    await runBuddhaWorkflow(opts, localCtx);
    return;
  }

  // ---------------- 新青蝉 (feci-next.ke.com) + 服务云原有流程 ----------------
  const isDeployOnly = opts.deployOnly;
  const isCiOnly = opts.ciOnly;
  const isList = opts.list;
  const isDryRun = opts.dryRun;

  let rawTarget = opts.rawTarget;
  if (!rawTarget) {
    rawTarget = localCtx.detectedApp;
    console.log(`📍 自动从本地环境识别前端项目: [${rawTarget}]`);
  }

  let branch = opts.branch;
  if (!branch) {
    branch = localCtx.detectedBranch || 'master';
    console.log(`🌿 自动从本地 Git 提取构建分支: [${branch}]`);
  }

  // 4. 若为纯部署模式 (--deploy-only)，直接下发服务云交付
  if (isDeployOnly) {
    if (isDryRun) {
      console.log(`\n📋 【Pre-flight 预检确认 (纯部署模式)】:`);
      console.log(`   - 前端项目: ${rawTarget}`);
      console.log(`   - 目标环境: ${envType}`);
      console.log(`   - 模式: 仅部署 (--deploy-only)，跳过 FeCI 构建`);
      console.log(`   ✅ 预检通过，参数均已就绪。\n`);
      process.exit(0);
    }

    const deployResult = await deployFrontendToCloudConsole({
      serviceId: rawTarget,
      envType,
      cloudCookie: loadCloudCookie()
    });

    console.log(`\n🎉 ================== 前端部署完成报告 ==================`);
    console.log(`微服务 ID: ${rawTarget}`);
    console.log(`部署环境: ${envType}`);
    console.log(`目标负载: ${deployResult?.workloadName} (${deployResult?.workloadId})`);
    console.log(`容器镜像: ${deployResult?.imageAddress}`);
    console.log(`交付任务 ID: ${deployResult?.deliveryTaskId}`);
    console.log(`服务云控制台: https://cloud.intra.ke.com/console/project/cloud/application/${rawTarget}/delivery-list?envType=${envType}`);
    console.log(`========================================================\n`);
    process.exit(0);
  }

  // 5. 读取 FeCI 凭证
  const cookie = loadFeciCookie();

  // 6. 搜索模式
  if (opts.hasSearch) {
    const keyword = opts.search || '';
    if (!keyword) {
      console.log(`❌ 请指定搜索关键词: node scripts/feci_deploy.js --search <keyword>`);
      process.exit(1);
    }
    console.log(`🔍 正在检索 FeCI 平台任务: [${keyword}]...`);
    const results = await searchJobs(keyword, cookie);
    if (!results || results.length === 0) {
      console.log(`未找到与 [${keyword}] 相关的任务。`);
    } else {
      console.log(`\n📋 命中 ${results.length} 个任务:`);
      console.log(`| # | Job ID | 任务名称 | Git 仓库 | 默认分支 | 类型 |`);
      console.log(`|---|---|---|---|---|---|`);
      results.forEach((item, idx) => {
        console.log(`| ${idx + 1} | ${item.id} | ${item.name} | ${item.gitUrl || '-'} | ${item.branch || item.defaultBranch || 'master'} | ${item.type || '-'} |`);
      });
      console.log(``);
    }
    process.exit(0);
  }

  // 7. 动态探查并解析 Job ID（auto 模式下若新青蝉未命中，自动无缝回退至浮屠老青蝉 Buddha）
  let jobId;
  try {
    jobId = await resolveFeciJobId(rawTarget, cookie);
  } catch (err) {
    if (opts.platform === 'auto' && /未检索到/.test(err.message)) {
      console.log(`↪️ 新青蝉 (feci-next) 未命中 [${rawTarget}]，自动切换至浮屠青蝉 (buddha.ke.com) 探测...`);
      await runBuddhaWorkflow(opts, localCtx);
      return;
    }
    throw err;
  }

  // 8. 获取任务详情
  const jobDetail = await getJobDetail(jobId, cookie);
  const jobName = jobDetail.name || `Job #${jobId}`;
  const gitUrl = jobDetail.gitUrl || jobDetail.repository || '-';
  const buildType = jobDetail.buildType || jobDetail.envType || '-';

  if (isList) {
    const list = await listBuildRecords(jobId, cookie, 1, 5);
    console.log(`\n📋 [${jobName}] 最近构建记录:`);
    console.log(`| # | 记录 ID | 分支 | 状态 | 触发人 | 时间 |`);
    console.log(`|---|---|---|---|---|---|`);
    list.forEach((item, idx) => {
      const branchName = item.gitInfo?.branch || item.branch || '-';
      const creatorName = item.createdByUser?.displayName || item.createdByUser?.account || item.creator || '-';
      const timeStr = item.createdAt ? item.createdAt.replace('T', ' ').slice(0, 19) : '-';
      console.log(`| ${idx + 1} | #${item.id || item.recordId} | ${branchName} | ${item.status || '-'} | ${creatorName} | ${timeStr} |`);
    });
    console.log(``);
    process.exit(0);
  }

  if (isDryRun) {
    console.log(`\n📋 【Pre-flight 预检确认】:`);
    console.log(`   - 前端项目: ${rawTarget}`);
    console.log(`   - 任务名称: ${jobName}`);
    console.log(`   - 任务 ID: ${jobId}`);
    console.log(`   - 构建分支: ${branch}`);
    console.log(`   - 代码仓库: ${gitUrl}`);
    console.log(`   - 构建环境: ${buildType}`);
    console.log(`   - 自动部署: ${isCiOnly ? '否 (--ci-only)' : `是 -> 服务云 [${envType}] 环境`}`);
    console.log(`   ✅ 预检通过，参数均已就绪。\n`);
    process.exit(0);
  }

  // 9. 触发 FeCI 构建与轮询
  console.log(`\n======================================================`);
  console.log(`🚀 开始执行 [${jobName}] 前端全自动构建与发布流水线`);
  console.log(`   项目: ${rawTarget} | 任务 ID: ${jobId} | 分支: ${branch}`);
  console.log(`======================================================`);

  let previousLatestId = null;
  try {
    const existing = await listBuildRecords(jobId, cookie, 1, 1);
    if (existing && existing.length > 0) {
      previousLatestId = existing[0].id || existing[0].recordId;
    }
  } catch {}

  await triggerBuild(jobId, branch, cookie);
  const result = await pollBuildUntilComplete(jobId, branch, cookie, opts.timeoutMs, 5000, previousLatestId);

  // 10. 若未禁用部署，自动联动服务云交付中心下发工作负载更新
  let deployResult = null;
  if (!isCiOnly) {
    try {
      deployResult = await deployFrontendToCloudConsole({
        serviceId: rawTarget,
        envType,
        targetCommitId: result.record?.gitInfo?.commitId || result.record?.commitId,
        cloudCookie: loadCloudCookie()
      });
    } catch (deployErr) {
      console.log(`\n⚠️ 服务云自动部署未完成: ${deployErr.message}`);
      console.log(`💡 您也可以稍后通过手动指令重新触发部署:`);
      console.log(`   node scripts/feci_deploy.js ${rawTarget} --deploy-only\n`);
    }
  }

  // 11. 交付报告
  console.log(`\n🎉 ================== 前端全流程交付报告 ==================`);
  console.log(`前端微服务: ${rawTarget}`);
  console.log(`FeCI 任务: ${jobName} (Job ID: ${jobId})`);
  console.log(`构建分支: ${branch}`);
  console.log(`构建耗时: ${result.elapsedSec} 秒`);
  console.log(`FeCI 记录: #${result.record?.id || '-'}`);
  console.log(`构建状态: ${result.status}`);
  if (deployResult) {
    console.log(`服务云工作负载: ${deployResult.workloadName} (${deployResult.workloadId})`);
    console.log(`容器镜像: ${deployResult.imageAddress}`);
    console.log(`交付任务 ID: ${deployResult.deliveryTaskId}`);
  }
  console.log(`FeCI 平台直达: ${FECI_HOST}/jobDetail?id=${jobId}`);
  console.log(`服务云交付中心: https://cloud.intra.ke.com/console/project/cloud/application/${rawTarget}/delivery-list?envType=${envType}`);
  console.log(`========================================================\n`);
}

main().catch(err => {
  console.error(`\n❌ 执行异常: ${err.message}`);
  if (err.logTail) {
    console.error(`\n📜 失败日志尾部:\n------------------------------------------------------------\n${err.logTail}\n`);
  }
  console.error('');
  process.exit(1);
});

