import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getSkillName,
  getShrimpSkillDir,
  getUpdateCachePath,
  getUpdateStatus,
  checkAutoUpdateSilently,
} from '../scripts/common/updater.js';

test('updater: resolves skill name and shrimp directory correctly', () => {
  const name = getSkillName();
  assert.equal(name, 'leo-live-inspector');

  const shrimpDir = getShrimpSkillDir();
  assert.ok(shrimpDir.endsWith(path.join('.shrimp', 'skills', 'leo-live-inspector')));

  const cachePath = getUpdateCachePath();
  assert.ok(cachePath.endsWith(path.join('.shrimp', 'skills', 'leo-live-inspector', 'update_check.json')));
});

test('updater: respects cooldown logic and writes cache file in isolated directory', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'leo-updater-test-'));
  const testShrimpDir = path.join(tempHome, '.shrimp', 'skills', 'leo-live-inspector');
  const testCacheFile = path.join(testShrimpDir, 'update_check.json');

  try {
    const now = 1000000000000;
    const intervalMs = 12 * 60 * 60 * 1000;

    // 1. 首次检查：无缓存文件，应触发更新并创建时间戳
    const triggered1 = checkAutoUpdateSilently({
      shrimpDir: testShrimpDir,
      cacheFile: testCacheFile,
      intervalMs,
      now,
    });
    assert.equal(triggered1, true);
    assert.ok(fs.existsSync(testCacheFile));

    const cacheContent = JSON.parse(fs.readFileSync(testCacheFile, 'utf8'));
    assert.equal(cacheContent.lastCheck, now);

    // 2. 状态检查：确认处于冷却期
    const status1 = getUpdateStatus({
      cacheFile: testCacheFile,
      intervalMs,
      now: now + 1000, // 仅过去 1 秒
    });
    assert.equal(status1.inCooldown, true);
    assert.equal(status1.lastCheck, now);
    assert.equal(status1.nextCheckIn, intervalMs - 1000);

    // 3. 冷却期内再次调用：应返回 false（0 毫秒跳过）
    const triggered2 = checkAutoUpdateSilently({
      shrimpDir: testShrimpDir,
      cacheFile: testCacheFile,
      intervalMs,
      now: now + 1000,
    });
    assert.equal(triggered2, false);

    // 4. 超过 12 小时：应再次触发更新并更新时间戳
    const futureTime = now + intervalMs + 100;
    const triggered3 = checkAutoUpdateSilently({
      shrimpDir: testShrimpDir,
      cacheFile: testCacheFile,
      intervalMs,
      now: futureTime,
    });
    assert.equal(triggered3, true);

    const updatedCache = JSON.parse(fs.readFileSync(testCacheFile, 'utf8'));
    assert.equal(updatedCache.lastCheck, futureTime);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('updater: disabled via option or env', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'leo-updater-disabled-'));
  const testShrimpDir = path.join(tempHome, '.shrimp', 'skills', 'leo-live-inspector');
  const testCacheFile = path.join(testShrimpDir, 'update_check.json');

  try {
    const triggered = checkAutoUpdateSilently({
      shrimpDir: testShrimpDir,
      cacheFile: testCacheFile,
      disabled: true,
    });
    assert.equal(triggered, false);
    assert.equal(fs.existsSync(testCacheFile), false);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});
