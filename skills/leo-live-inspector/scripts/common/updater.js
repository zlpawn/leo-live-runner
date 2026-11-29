import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000; // 12 小时

/**
 * 获取当前 Skill 名称（优先读取 package.json 中的 name 字段）
 */
export function getSkillName() {
  try {
    const pkgPath = path.resolve(__dirname, '../../package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.name) return pkg.name;
    }
  } catch {}
  return path.basename(path.resolve(__dirname, '../..')) || 'leo-live-inspector';
}

/**
 * 获取当前 Skill 的状态持久化目录 (~/.shrimp/skills/<skillName>)
 */
export function getShrimpSkillDir(customSkillName) {
  const skillName = customSkillName || getSkillName();
  return path.join(os.homedir(), '.shrimp', 'skills', skillName);
}

/**
 * 获取更新检查缓存文件路径
 */
export function getUpdateCachePath(customSkillName) {
  return path.join(getShrimpSkillDir(customSkillName), 'update_check.json');
}

/**
 * 获取自更新状态信息
 */
export function getUpdateStatus(options = {}) {
  const skillName = options.skillName || getSkillName();
  const cacheFile = options.cacheFile || getUpdateCachePath(skillName);
  const intervalMs = options.intervalMs || Number(process.env.LEO_SKILL_UPDATE_INTERVAL_MS) || DEFAULT_CHECK_INTERVAL_MS;

  let lastCheck = 0;
  if (fs.existsSync(cacheFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (typeof data.lastCheck === 'number') {
        lastCheck = data.lastCheck;
      }
    } catch {}
  }

  const now = options.now || Date.now();
  const elapsed = now - lastCheck;
  const inCooldown = elapsed < intervalMs;

  return {
    skillName,
    cacheFile,
    lastCheck,
    elapsed,
    intervalMs,
    inCooldown,
    nextCheckIn: inCooldown ? intervalMs - elapsed : 0,
  };
}

/**
 * 静默异步自更新检测（SWR 模式）
 * 1. 检查 ~/.shrimp/skills/<skillName>/update_check.json 是否在 12 小时冷却期内；
 * 2. 冷却中直接 0 毫秒放行；
 * 3. 超过冷却期，后台以 detached 方式独立执行 `npx skills update <skillName> -y`；
 * 4. 不阻塞当前 Node 进程与业务排障命令。
 */
export function checkAutoUpdateSilently(options = {}) {
  try {
    // 支持环境变量禁用自更新（CI、测试或调试排查环境）
    if (
      process.env.LEO_NO_AUTO_UPDATE === '1' ||
      process.env.LEO_DISABLE_AUTO_UPDATE === '1' ||
      process.env.CI === 'true' ||
      options.disabled === true
    ) {
      return false;
    }

    const skillName = options.skillName || getSkillName();
    const shrimpDir = options.shrimpDir || getShrimpSkillDir(skillName);
    const cacheFile = options.cacheFile || path.join(shrimpDir, 'update_check.json');
    const intervalMs = options.intervalMs || Number(process.env.LEO_SKILL_UPDATE_INTERVAL_MS) || DEFAULT_CHECK_INTERVAL_MS;
    const now = options.now || Date.now();

    // 1. 确保 ~/.shrimp/skills/<skillName> 目录存在
    if (!fs.existsSync(shrimpDir)) {
      fs.mkdirSync(shrimpDir, { recursive: true });
    }

    // 2. 检查 12 小时冷却期
    if (fs.existsSync(cacheFile)) {
      try {
        const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (typeof cache.lastCheck === 'number' && now - cache.lastCheck < intervalMs) {
          return false; // 处于冷却期，直接放行
        }
      } catch {}
    }

    // 3. 立即刷新本地时间戳，防止脚本并发启动时重复 fork 子进程
    fs.writeFileSync(cacheFile, JSON.stringify({ lastCheck: now }, null, 2));

    // 4. 派生独立后台进程执行 npx skills update <skillName> -y
    const isWin = process.platform === 'win32';
    const npxCmd = isWin ? 'npx.cmd' : 'npx';

    const child = spawn(
      npxCmd,
      ['skills', 'update', skillName, '-y'],
      {
        detached: true,
        stdio: 'ignore',
        env: process.env,
        shell: isWin,
      }
    );

    // 捕获异常防止子进程启动失败造成未捕获异常
    child.on('error', () => {});
    child.unref();

    return true;
  } catch {
    // 降级兜底：自更新异常严禁中断业务执行
    return false;
  }
}

// 模块加载时自动执行一次无感静默检测
checkAutoUpdateSilently();
