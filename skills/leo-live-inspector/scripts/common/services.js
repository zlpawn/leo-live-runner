import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import './updater.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PRESET_RESOURCE_FILE = path.join(__dirname, '..', '..', 'resources', 'default_services.json');
export const USER_SERVICE_MAP_FILE = path.join(os.homedir(), '.shrimp', 'skills', 'live-inspector', 'service_map.json');
// 早期版本误写到兄弟 skill 目录，首次读取时迁移过来
const LEGACY_SERVICE_MAP_FILE = path.join(os.homedir(), '.shrimp', 'skills', 'live-runner', 'service_map.json');

// 全环境 Apollo ConfigService 地址映射表
export const APOLLO_SERVERS = {
  prod: 'http://prod.config.apollo.ke.com',
  production: 'http://prod.config.apollo.ke.com',
  preview: 'http://prev.config.apollo.ke.com',
  prev: 'http://prev.config.apollo.ke.com',
  pre: 'http://prev.config.apollo.ke.com',
  staging: 'http://prev.config.apollo.ke.com',
  test: 'http://test.config.apollo.ke.com',
  qa: 'http://test.config.apollo.ke.com',
  dev: 'http://dev.config.apollo.ke.com'
};

// 常见业务别名与口语缩写保底映射 (以防外部资源被意外删除或破坏)
export const HARDCODED_FALLBACK_ALIASES = {
  'saas': 'utopia-scs-saas',
  'scs': 'utopia-scs-saas',
  '品控saas': 'utopia-scs-saas',
  '智慧工地saas': 'utopia-scs-saas',
  'recorder': 'utopia-scs-recorder',
  '记录仪': 'utopia-scs-recorder',
  '头戴式记录仪': 'utopia-scs-recorder',
  '品控头戴式记录仪': 'utopia-scs-recorder',
  '临境记录仪': 'utopia-scs-recorder',
  'algo': 'utopia-scs-algo',
  '算法': 'utopia-scs-algo',
  'platform': 'zulin-iot-platform',
  'iot': 'zulin-iot-platform',
  'iot-platform': 'zulin-iot-platform',
  '房源': 'zulin-iot-platform',
  '门锁': 'zulin-iot-platform',
  'warehouse': 'beijia-iot-warehouse',
  'iot-warehouse': 'beijia-iot-warehouse',
  'ecology': 'iot-ecology-platform',
  'erp-core': 'iot-erp-core',
  'erp-finance': 'iot-erp-finance',
  'cloud-plat': 'huiju-iot-cloud-plat',
  'adaptor': 'zulin-iot-device-adaptor',
  'device-adaptor': 'zulin-iot-device-adaptor',
  'cangjie': 'cangjie',
  'memory': 'dial-insight-memory',
  'smart-customer-service': 'smart-customer-service',
  'smart-customer': 'smart-customer-service',
  'scs-service': 'smart-customer-service',
  'scs-test': 'smart-customer-service'
};

let cachedCatalog = null;

/** 读取用户自学习映射；新路径不存在时从旧的 live-runner 目录迁移一次 */
export function readUserServiceMap() {
  try {
    if (!fs.existsSync(USER_SERVICE_MAP_FILE) && fs.existsSync(LEGACY_SERVICE_MAP_FILE)) {
      fs.mkdirSync(path.dirname(USER_SERVICE_MAP_FILE), { recursive: true });
      fs.copyFileSync(LEGACY_SERVICE_MAP_FILE, USER_SERVICE_MAP_FILE);
    }
    return JSON.parse(fs.readFileSync(USER_SERVICE_MAP_FILE, 'utf8'));
  } catch {
    return {};
  }
}

/** 只把本次学到的字段写回用户映射，不把内置条目整份落盘 */
export function saveLearnedService(app, fields) {
  const map = readUserServiceMap();
  map[app] = { ...map[app], ...fields };
  try {
    fs.mkdirSync(path.dirname(USER_SERVICE_MAP_FILE), { recursive: true });
    fs.writeFileSync(USER_SERVICE_MAP_FILE, JSON.stringify(map, null, 2), 'utf8');
  } catch {}
  if (cachedCatalog) cachedCatalog[app] = { ...cachedCatalog[app], ...fields };
}

/**
 * 加载全量微服务注册表 (合并内置预设与用户动态映射)
 */
export function loadServiceCatalog(forceReload = false) {
  if (cachedCatalog && !forceReload) {
    return cachedCatalog;
  }

  const catalog = {};

  // 1. 读取内置预制配置 default_services.json
  if (fs.existsSync(PRESET_RESOURCE_FILE)) {
    try {
      const presetData = JSON.parse(fs.readFileSync(PRESET_RESOURCE_FILE, 'utf8'));
      Object.assign(catalog, presetData);
    } catch {}
  }

  // 2. 读取用户自学习映射 service_map.json，按字段覆盖内置条目，不整条替换
  for (const [app, entry] of Object.entries(readUserServiceMap())) {
    catalog[app] = { ...catalog[app], ...entry };
  }

  // 3. 保底补齐
  for (const [alias, real] of Object.entries(HARDCODED_FALLBACK_ALIASES)) {
    if (!catalog[alias]) {
      catalog[alias] = { realAppId: real };
    }
  }

  cachedCatalog = catalog;
  return catalog;
}

/**
 * 统一微服务别名解析
 * @param {string} inputApp 输入的应用名、缩写或别名
 * @returns {string} 解析后的标准微服务 realAppId (未命中则原样返回 inputApp)
 */
export function resolveAppId(inputApp) {
  if (!inputApp || typeof inputApp !== 'string') return '';
  const trimmed = inputApp.trim();
  const lower = trimmed.toLowerCase();

  const catalog = loadServiceCatalog();

  if (catalog[trimmed]?.realAppId) return catalog[trimmed].realAppId;
  if (catalog[lower]?.realAppId) return catalog[lower].realAppId;
  if (HARDCODED_FALLBACK_ALIASES[lower]) return HARDCODED_FALLBACK_ALIASES[lower];

  return trimmed;
}

/**
 * 获取微服务元数据 (含端口、测试/生产数据库、ES 索引等)
 * @param {string} inputApp 
 * @returns {object|null}
 */
export function getServiceMeta(inputApp) {
  if (!inputApp) return null;
  const canonicalId = resolveAppId(inputApp);
  const catalog = loadServiceCatalog();

  return catalog[canonicalId] || catalog[inputApp] || null;
}

const CI_DEPLOY_CACHE_FILE = path.join(os.homedir(), '.shrimp', 'skills', 'live-inspector', 'service_catalog.json');

/**
 * 获取微服务的构建与部署元数据 (优先读取本地自学习缓存，其次读取预置元数据)
 */
export function getServiceCiDeployMeta(inputApp) {
  if (!inputApp) return null;
  const canonicalId = resolveAppId(inputApp);

  // 1. 本地动态发现自学习缓存
  if (fs.existsSync(CI_DEPLOY_CACHE_FILE)) {
    try {
      const cache = JSON.parse(fs.readFileSync(CI_DEPLOY_CACHE_FILE, 'utf8'));
      if (cache[canonicalId]) return cache[canonicalId];
      if (cache[inputApp]) return cache[inputApp];
    } catch {}
  }

  // 2. 静态注册表
  const meta = getServiceMeta(canonicalId);
  if (meta && (meta.ci || meta.deploy)) {
    return {
      serviceId: canonicalId,
      ci: meta.ci || null,
      deploy: meta.deploy || null
    };
  }

  return null;
}

/**
 * 持久化自学习发现的微服务构建/部署元数据
 */
export function saveServiceCiDeployMeta(serviceId, meta) {
  const dir = path.dirname(CI_DEPLOY_CACHE_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  let cache = {};
  if (fs.existsSync(CI_DEPLOY_CACHE_FILE)) {
    try { cache = JSON.parse(fs.readFileSync(CI_DEPLOY_CACHE_FILE, 'utf8')); } catch {}
  }

  cache[serviceId] = {
    serviceId,
    ...meta,
    updated_at: new Date().toISOString()
  };

  try {
    fs.writeFileSync(CI_DEPLOY_CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

const FECI_CATALOG_FILE = path.join(os.homedir(), '.shrimp', 'skills', 'live-inspector', 'feci_catalog.json');

/**
 * 获取前端微服务在 FeCI 平台的任务配置 (优先读取本地自学习缓存)
 */
export function getFeciJobMeta(appName) {
  if (!appName) return null;
  const lower = appName.toLowerCase().trim();

  if (fs.existsSync(FECI_CATALOG_FILE)) {
    try {
      const cache = JSON.parse(fs.readFileSync(FECI_CATALOG_FILE, 'utf8'));
      if (cache[appName]) return cache[appName];
      if (cache[lower]) return cache[lower];
      if (cache[`${lower}-fe`]) return cache[`${lower}-fe`];
      const stripped = lower.replace(/-fe$/, '');
      if (cache[stripped]) return cache[stripped];
    } catch {}
  }
  return null;
}

/**
 * 持久化自学习发现的前端 FeCI 任务元数据
 */
export function saveFeciJobMeta(appName, meta) {
  const dir = path.dirname(FECI_CATALOG_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  let cache = {};
  if (fs.existsSync(FECI_CATALOG_FILE)) {
    try { cache = JSON.parse(fs.readFileSync(FECI_CATALOG_FILE, 'utf8')); } catch {}
  }

  cache[appName] = {
    appName,
    ...meta,
    updated_at: new Date().toISOString()
  };

  try {
    fs.writeFileSync(FECI_CATALOG_FILE, JSON.stringify(cache, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

