import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const here = import.meta.dirname;
const srcUrl = (rel) => pathToFileURL(join(here, rel)).href + `?t=${Date.now()}-${Math.random()}`;

async function loadStore(root, instance) {
  process.env.NAVER_DATA_ROOT = root;
  process.env.NAVER_INSTANCE = instance;
  return import(srcUrl('../src/store.mjs'));
}

test('V10 shared config: default null, set/get/clear works', async () => {
  const root = mkdtempSync(join(tmpdir(), 'naver-v10-cfg-'));
  const s = await loadStore(root, 'default');
  assert.equal(s.getSharedConfig(), null);
  assert.equal(s.hasSharedConfig(), false);

  const cfg = s.setSharedConfig({
    settings: {proxy: '', cacheMinutes: 42, rateLimit: 88, maxPages: 9, demo: false},
    scheduler: {enabled: true, startTime: '2026-12-20T09:00', stopTime: '2026-12-20T18:00', target: 3, intervalMs: 500},
    batchSchedule: {enabled: true, time: '08:30', rangeMode: 'today', accounts: [{user: 'u', pwd: 'p'}]},
    sourceInstance: 'app1',
  });
  assert.equal(cfg.sourceInstance, 'app1');
  assert.equal(cfg.settings.cacheMinutes, 42);
  assert.equal(cfg.scheduler.target, 3);
  assert.equal(cfg.batchSchedule.time, '08:30');
  assert.equal(s.hasSharedConfig(), true);
  assert.ok(existsSync(join(root, '_shared-config.json')));
  assert.equal(existsSync(join(root, 'default', '_shared-config.json')), false);

  s.clearSharedConfig();
  assert.equal(s.getSharedConfig(), null);
  assert.doesNotThrow(() => s.clearSharedConfig());
});

test('V10 shared config: visible across instances immediately', async () => {
  const root = mkdtempSync(join(tmpdir(), 'naver-v10-cfg-'));
  const a = await loadStore(root, 'app1');
  const b = await loadStore(root, 'app2');

  a.setSharedConfig({settings: {cacheMinutes: 11}, sourceInstance: 'app1'});
  assert.equal(b.getSharedConfig().settings.cacheMinutes, 11);
  b.setSharedConfig({settings: {cacheMinutes: 22}, sourceInstance: 'app2'});
  assert.equal(a.getSharedConfig().settings.cacheMinutes, 22);
});

test('V10 getEffectiveSettings: shared overrides local, local used when no shared', async () => {
  const root = mkdtempSync(join(tmpdir(), 'naver-v10-cfg-'));
  const s = await loadStore(root, 'inst');
  s.getState().settings.cacheMinutes = 60;
  s.getState().settings.rateLimit = 60;
  assert.equal(s.getEffectiveSettings().cacheMinutes, 60);

  s.setSharedConfig({settings: {cacheMinutes: 5}});
  assert.equal(s.getEffectiveSettings().cacheMinutes, 5);
  assert.equal(s.getEffectiveSettings().rateLimit, 60, '未在共享里给出的字段应保留本地值');
});

test('V10 shared config: corrupt file returns null', async () => {
  const root = mkdtempSync(join(tmpdir(), 'naver-v10-cfg-'));
  const s = await loadStore(root, 'inst');
  writeFileSync(s.sharedConfigPath, '{bad json', 'utf8');
  assert.equal(s.getSharedConfig(), null);
  s.setSharedConfig({settings: {demo: true}});
  assert.equal(s.getSharedConfig().settings.demo, true);
});
