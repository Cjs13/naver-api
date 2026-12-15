import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const here = import.meta.dirname;
const srcUrl = (rel) => pathToFileURL(join(here, rel)).href + `?t=${Date.now()}-${Math.random()}`;

function freshRoot() {
  return mkdtempSync(join(tmpdir(), 'naver-shared-hdr-'));
}

// 每个用例用独立 dataRoot + 独立实例名，动态 import 拿到独立的 store 模块实例。
async function loadStore(root, instance) {
  process.env.NAVER_DATA_ROOT = root;
  process.env.NAVER_INSTANCE = instance;
  return import(srcUrl('../src/store.mjs'));
}

test('shared headers: default is null, set/get/clear works', async () => {
  const root = freshRoot();
  const s = await loadStore(root, 'default');
  assert.equal(s.getSharedHeaders(), null);
  assert.equal(s.hasSharedHeaders(), false);

  const saved = s.setSharedHeaders({
    cookie: 'NID_SES=abc',
    'User-Agent': 'Mozilla/5.0',
    'X-NStore-PageSession-Id': 'sid-1',
    'bad-number': 123, // 非字符串应被丢弃
  });
  assert.deepEqual(saved, {
    cookie: 'NID_SES=abc',
    'user-agent': 'Mozilla/5.0',
    'x-nstore-pagesession-id': 'sid-1',
  });
  assert.equal(s.hasSharedHeaders(), true);
  assert.equal(s.getSharedHeaders().cookie, 'NID_SES=abc');
  assert.equal(s.getSharedHeaders()['x-nstore-pagesession-id'], 'sid-1');

  s.clearSharedHeaders();
  assert.equal(s.getSharedHeaders(), null);
  assert.equal(s.hasSharedHeaders(), false);
});

test('shared headers file lives in dataRoot and is shared across instances', async () => {
  const root = freshRoot();
  const a = await loadStore(root, 'app1');
  const b = await loadStore(root, 'app2');

  a.setSharedHeaders({cookie: 'SHARED=1', 'user-agent': 'UA', 'x-nstore-pagesession-id': 'S'});
  // 共享文件在 dataRoot 根，不在任何实例子目录
  assert.ok(existsSync(join(root, '_shared-session-headers.json')));
  assert.equal(existsSync(join(root, 'app1', '_shared-session-headers.json')), false);

  // 另一实例（独立 store 模块实例）立即读到相同共享头
  assert.equal(b.getSharedHeaders().cookie, 'SHARED=1');
  b.setSharedHeaders({cookie: 'SHARED=2', 'user-agent': 'UA2', 'x-nstore-pagesession-id': 'S2'});
  assert.equal(a.getSharedHeaders().cookie, 'SHARED=2', '实例 A 应读到实例 B 刚写入的共享头');
});

test('shared headers: corrupt file returns null instead of throwing', async () => {
  const root = freshRoot();
  const s = await loadStore(root, 'inst');
  writeFileSync(s.sharedHeadersPath, '{not-json', 'utf8');
  assert.equal(s.getSharedHeaders(), null);
  assert.equal(s.hasSharedHeaders(), false);
  // 重新设置可覆盖损坏文件
  s.setSharedHeaders({cookie: 'ok', 'user-agent': 'ua', 'x-nstore-pagesession-id': 's'});
  assert.equal(s.getSharedHeaders().cookie, 'ok');
});

test('shared headers: clear on missing file is idempotent', async () => {
  const root = freshRoot();
  const s = await loadStore(root, 'inst');
  assert.doesNotThrow(() => s.clearSharedHeaders());
  assert.equal(s.getSharedHeaders(), null);
});

test('shared headers: invalid input rejected', async () => {
  const root = freshRoot();
  const s = await loadStore(root, 'inst');
  assert.throws(() => s.setSharedHeaders(null), /INVALID_HEADERS/);
  assert.throws(() => s.setSharedHeaders(['array']), /INVALID_HEADERS/);
});

test('frontend parseHeadersFromCurl supports JSON object, cURL and multiline', () => {
  const html = readFileSync(join(here, '../console/index.html'), 'utf8');
  // 抽取常量与两个函数，构造可执行的解析片段
  const headConsts = html.match(/const HEADER_ALLOW=.*?REQUIRED_HEADERS=\[.*?\];/s)?.[0];
  const tokenize = html.match(/function tokenizeCurlArgs\([\s\S]*?\n\}/)?.[0];
  const parse = html.match(/function parseHeadersFromCurl\([\s\S]*?\n\}/)?.[0];
  assert.ok(headConsts && tokenize && parse, '应能提取解析函数源码');
  const factory = new Function(headConsts + '\n' + tokenize + '\n' + parse + '\nreturn parseHeadersFromCurl;');
  const parseFn = factory();

  // JSON 对象
  const json = JSON.stringify({cookie: 'c=1', 'user-agent': 'UA', 'x-nstore-pagesession-id': 'sid', ignore: 'x'});
  const r1 = parseFn(json);
  assert.equal(r1.count, 3);
  assert.equal(r1.missing.length, 0);
  assert.equal(r1.headers.cookie, 'c=1');
  assert.equal(r1.headers.ignore, undefined);

  // cURL
  const curl = `curl 'https://x' -H 'cookie: c=2' -H 'user-agent: UA2' -H 'x-nstore-pagesession-id: sid2'`;
  const r2 = parseFn(curl);
  assert.equal(r2.count, 3);
  assert.equal(r2.headers.cookie, 'c=2');

  // 多行 Key: Value
  const multi = 'cookie: c=3\nuser-agent: UA3\nx-nstore-pagesession-id: sid3';
  const r3 = parseFn(multi);
  assert.equal(r3.count, 3);
  assert.equal(r3.headers['user-agent'], 'UA3');

  // 缺必需字段
  const r4 = parseFn(JSON.stringify({cookie: 'only'}));
  assert.ok(r4.missing.includes('user-agent'));
});
