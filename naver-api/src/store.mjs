import {mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, chmodSync, copyFileSync, unlinkSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {digest, secret} from './security.mjs';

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

function defaults() {
  return {
    version: 2,
    adminTokenHash: null,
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

export function verifyAdminToken(value) {
  if (!state.adminTokenHash || typeof value !== 'string') return false;
  return digest(value) === state.adminTokenHash;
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
