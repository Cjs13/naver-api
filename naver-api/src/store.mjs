import {mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, chmodSync, copyFileSync, unlinkSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {digest, secret, equalDigest} from './security.mjs';

// V5 多开：每个实例用自己的数据目录，避免多个进程同时写同一个 store.json / token。
// 可用 NAVER_INSTANCE 指定实例名，用 NAVER_DATA_ROOT 把整个 data 根目录挪到别处。
export function normalizeInstance(value) {
  const s = String(value ?? '').trim();
  if (!s) return 'default';
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(s)) throw new Error('Invalid instance name: use 1-40 letters, digits, _ or -');
  return s;
}

export const instanceName = normalizeInstance(process.env.NAVER_INSTANCE);
const dataRoot = process.env.NAVER_DATA_ROOT
  ? resolve(String(process.env.NAVER_DATA_ROOT))
  : fileURLToPath(new URL('../data/', import.meta.url));
export const dataDir = join(dataRoot, instanceName);
export const dataRelativeDir = `naver-api/data/${instanceName}`;
const storeFile = join(dataDir, 'store.json');
const tokenFile = join(dataDir, 'admin-token.txt');

// 全局共享请求头：放在所有实例共同的上级 dataRoot，跨实例统一；与实例名无关。
const sharedFile = join(dataRoot, '_shared-session-headers.json');
// V10 全局共享配置：settings / scheduler / batchSchedule 一次配置、所有实例同步生效。
// 与共享请求头分开存放，各自单一职责；损坏时回退各实例自己的本地配置。
const sharedConfigFile = join(dataRoot, '_shared-config.json');

function defaults() {
  return {
    version: 2,
    adminTokenHash: null,
    adminTokens: [],
    taskSubmissionLedger: {},
    keys: [],
    settings: {
      sessionHeaders: {},
      proxy: '',
      cacheMinutes: 60,
      rateLimit: 60,
      maxPages: 20,
      demo: false,
      scheduler: {
        enabled: false,
        startTime: '', // 完整日期时间 YYYY-MM-DDTHH:mm，由 scheduler 默认值填充
        stopTime: '',
        target: 0,
        intervalMs: 0,
      },
      batchSchedule: {
        enabled: false,
        time: '09:00', // 每天 HH:mm 执行一次批量查询
        rangeMode: 'today', // today|yesterday|month|last7|custom
        st: '', // custom 模式下的固定起始时间 YYYY-MM-DD HH:mm:ss
        et: '',
        exportPath: '', // 导出目录或 .xlsx 文件路径（运行在本机）
        accounts: [], // [{user,pwd}]，由 xlsx 导入
        runner: '', // 仅该实例执行，避免多实例重复导出
      },
    },
    searches: {},
    logs: [],
  };
}

mkdirSync(dataDir, {recursive: true});
// 从 V4 单实例升级：default 实例首次启动自动继承旧的 data/store.json 和 admin-token.txt。
if (instanceName === 'default') {
  const legacyStore = join(dataRoot, 'store.json');
  const legacyToken = join(dataRoot, 'admin-token.txt');
  if (!existsSync(storeFile) && existsSync(legacyStore)) copyFileSync(legacyStore, storeFile);
  if (!existsSync(tokenFile) && existsSync(legacyToken)) copyFileSync(legacyToken, tokenFile);
}
let state;
try {
  state = {...defaults(), ...JSON.parse(readFileSync(storeFile, 'utf8'))};
  state.settings = {...defaults().settings, ...state.settings};
} catch {
  state = defaults();
}

export function getState() { return state; }

export function save() {
  const tmp = storeFile + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, storeFile);
  try { chmodSync(storeFile, 0o600); } catch {}
}

let tokenGenerated = false;
export const wasTokenGenerated = () => tokenGenerated;

export function adminToken() {
  if (existsSync(tokenFile)) return readFileSync(tokenFile, 'utf8').trim();
  tokenGenerated = true;
  const token = secret();
  writeFileSync(tokenFile, token + '\n', {mode: 0o600});
  try { chmodSync(tokenFile, 0o600); } catch {}
  state.adminTokenHash = digest(token);
  save();
  return token;
}

export function adminIdentity(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  const hash = digest(value);
  if (equalDigest(hash, state.adminTokenHash ?? '')) return {id: 'primary-admin', name: '主管理员', canManageAdminTokens: true};
  const record = state.adminTokens.find((t) => !t.revokedAt && equalDigest(hash, t.hash));
  return record ? {id: record.id, name: record.name, canManageAdminTokens: false} : null;
}

export function createAdminToken(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new Error('INVALID_ADMIN_NAME');
  const id = randomUUID();
  const token = `na_${id}_${secret()}`;
  const record = {
    id, name: name.trim(), prefix: `na_${id.slice(0, 8)}`, hash: digest(token),
    createdAt: new Date().toISOString(), revokedAt: null,
  };
  state.adminTokens.push(record);
  save();
  return {...publicKeyView(record), token};
}

export function revokeAdminToken(id) {
  const record = state.adminTokens.find((t) => t.id === id && !t.revokedAt);
  if (!record) return false;
  record.revokedAt = new Date().toISOString();
  save();
  return true;
}

export function createKey(name) {
  const id = randomUUID();
  const token = `nk_${id}_${secret()}`;
  state.keys.push({
    id, name: String(name || '未命名').slice(0, 100),
    prefix: `nk_${id.slice(0, 8)}`, hash: digest(token),
    createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null,
  });
  save();
  return {id, name: name, prefix: `nk_${id.slice(0, 8)}`, key: token};
}

export function findKeyByToken(token) {
  return state.keys.find((k) => !k.revokedAt && k.hash === digest(token)) ?? null;
}

export function revokeKey(id) {
  const key = state.keys.find((k) => k.id === id);
  if (!key || key.revokedAt) return false;
  key.revokedAt = new Date().toISOString();
  save();
  return true;
}

export function addLog(entry) {
  state.logs.unshift({
    id: randomUUID(),
    at: new Date().toISOString(),
    ...entry,
  });
  if (state.logs.length > 200) state.logs.length = 200;
}

export function publicKeyView(key) {
  return {
    id: key.id, name: key.name, prefix: key.prefix,
    createdAt: key.createdAt, revokedAt: key.revokedAt, lastUsedAt: key.lastUsedAt,
  };
}

// ===== 全局共享请求头（跨实例统一）=====
// 单个文件放在 dataRoot，所有实例共用。读取即时生效（抓取时每次从磁盘读），
// 因此任意实例导入后，其它实例无需重启即可用上新请求头。
export function getSharedHeaders() {
  try {
    const obj = JSON.parse(readFileSync(sharedFile, 'utf8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

export function hasSharedHeaders() {
  return getSharedHeaders() !== null;
}

export function setSharedHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new Error('INVALID_HEADERS');
  }
  const clean = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string') clean[k.toLowerCase()] = v;
  }
  const tmp = sharedFile + '.tmp';
  writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
  renameSync(tmp, sharedFile);
  try { chmodSync(sharedFile, 0o600); } catch {}
  return clean;
}

export function clearSharedHeaders() {
  try { unlinkSync(sharedFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export const sharedHeadersPath = sharedFile;

// ===== V10 全局共享配置（一次配置，所有实例同步）=====
// 任意实例写入 dataRoot/_shared-config.json，其它实例在每次读取时即时生效（无需重启）。
// 仅共享 settings 的可同步字段、scheduler、batchSchedule；API Key / Token / 会话始终各实例独立。
export function getSharedConfig() {
  try {
    const obj = JSON.parse(readFileSync(sharedConfigFile, 'utf8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

export function hasSharedConfig() {
  return getSharedConfig() !== null;
}

// patch 里显式给出的字段整体替换；未给出的保留原值。sourceInstance 记录最后一次配置的实例。
export function setSharedConfig(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('INVALID_SHARED_CONFIG');
  const cur = getSharedConfig() || {};
  const next = {
    version: 1,
    sourceInstance: String(patch.sourceInstance || cur.sourceInstance || instanceName),
    updatedAt: new Date().toISOString(),
    settings: patch.settings !== undefined ? {...patch.settings} : (cur.settings ?? null),
    scheduler: patch.scheduler !== undefined ? {...patch.scheduler} : (cur.scheduler ?? null),
    batchSchedule: patch.batchSchedule !== undefined ? {...patch.batchSchedule} : (cur.batchSchedule ?? null),
    // V11.9：多个批量查询定时任务（数组），未传时保留原值，避免被其它字段写入时抹掉。
    ...(patch.batchSchedules !== undefined
      ? {batchSchedules: Array.isArray(patch.batchSchedules) ? [...patch.batchSchedules] : []}
      : (cur.batchSchedules !== undefined ? {batchSchedules: cur.batchSchedules} : {})),
  };
  const tmp = sharedConfigFile + '.tmp';
  writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  renameSync(tmp, sharedConfigFile);
  try { chmodSync(sharedConfigFile, 0o600); } catch {}
  return next;
}

export function clearSharedConfig() {
  try { unlinkSync(sharedConfigFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

// 抓取/限流等实际使用的配置：共享配置存在时以共享值为准，否则用本实例本地值。
// sessionHeaders 不走这里：它已由 _shared-session-headers.json 独立统一管理。
export function getEffectiveSettings() {
  const local = getState().settings || {};
  const shared = getSharedConfig();
  return shared && shared.settings && typeof shared.settings === 'object' ? {...local, ...shared.settings} : local;
}

export function getEffectiveBatchSchedule() {
  const shared = getSharedConfig();
  if (shared && shared.batchSchedule && typeof shared.batchSchedule === 'object') {
    return {...defaults().settings.batchSchedule, ...shared.batchSchedule};
  }
  return {...defaults().settings.batchSchedule, ...(getState().settings.batchSchedule || {})};
}

export const sharedConfigPath = sharedConfigFile;
