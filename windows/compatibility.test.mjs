import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

test('standalone service has no Docker or PostgreSQL runtime dependency', () => {
  const parsed = JSON.parse(read('naver-api/package.json'));
  assert.equal(parsed.engines.node, '>=20.0.0');
  assert(!Object.keys(parsed.dependencies).some((name) => ['pg', 'react', 'react-dom', '@aws-sdk/client-s3', 'nodemailer'].includes(name)));
  assert(!Object.keys(parsed.devDependencies ?? {}).some((name) => ['typescript', 'vite'].includes(name)));
  assert.equal(parsed.scripts.start, 'node src/server.mjs');
});

test('root launcher manages a local Node process only', () => {
  const manage = read('windows/manage.mjs');
  assert(!manage.includes('docker'));
  assert(!manage.includes('composeArgs'));
  assert(manage.includes('spawn(process.execPath'));
  const rootPkg = JSON.parse(read('package.json'));
  assert.equal(rootPkg.scripts.start, 'node windows/manage.mjs start');
});

test('legacy admin UI and Docker deployment files are not active', () => {
  // 部署包刻意不包含 .legacy 归档目录，只要求旧文件不在生效路径上。
  assert(!existsSync(new URL('naver-api/src/admin-ui.ts', root)));
  assert(!existsSync(new URL('naver-api/Dockerfile', root)));
  assert(!existsSync(new URL('windows/compose.windows.yaml', root)));
});

test('single-page console and core adapter are present', () => {
  const html = read('naver-api/console/index.html');
  assert(html.includes('快速调试'));
  assert(html.includes('API Key 管理'));
  assert(html.includes('接口设置'));
  assert(read('naver-api/src/naver.mjs').includes('createNaverAdapter'));
  assert(read('naver-api/src/search.mjs').includes('runSearch'));
});
