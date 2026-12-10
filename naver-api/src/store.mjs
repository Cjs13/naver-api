import {mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, chmodSync, copyFileSync} from 'node:fs';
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
