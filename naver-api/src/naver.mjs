import {createRequire} from 'node:module';
import {gunzipSync, brotliDecompressSync, zstdDecompressSync} from 'node:zlib';
import {Agent, ProxyAgent, fetch as directFetch} from 'undici';
import {parseBootstrap} from './bootstrap.mjs';
import {normalizeQuery} from './contracts.mjs';

const cycleModule = (() => {
  try { return createRequire(import.meta.url)('cycletls'); } catch { return null; }
})();
const initCycleTLS = cycleModule ? (cycleModule.default ?? cycleModule) : null;

export const siteKey = '0915db583412fcc20d1e1803c7e929fcf74c596b6a73a1b418d57e5b27f00ff8df9d152c9de06eed21b6b497';
export const searchEndpoint = 'https://search.shopping.naver.com/ns/v1/search/paged-composite-cards';
export const tokenEndpoint = 'https://ncpt.naver.com/static/etk';
export const searchLanding = 'https://search.shopping.naver.com/ns/search';
const JA3 = '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49161-49171-49162-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513,29-23-24,0';

export class SourceError extends Error {
  constructor(code, retryable = false, restricted = false) {
    super(code);
    this.code = code;
    this.retryable = retryable;
    this.restricted = restricted;
  }
}

export function checksum(key, code, timestamp) {
  let h = 2166136261;
  const s = `${key}|${code}|${timestamp}|xK9mZ3pQ`;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h.toString(16).padStart(8, '0');
}

export function validateHeaders(headers) {
  if (!headers || !headers.cookie || !headers['user-agent'] || !headers['x-nstore-pagesession-id']) {
    throw new SourceError('AUTH_NOT_CONFIGURED', false, true);
  }
  const allowed = /^(accept|accept-encoding|accept-language|content-type|cookie|priority|user-agent|sec-ch-ua(?:-[a-z-]+|-wow64)?|sec-fetch-(dest|mode|site|user)|x-nstore-page-code|x-nstore-pagesession-id)$/;
  const result = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key === 'referer' || key === 'x-wtm-ncaptcha-token') continue;
    if (!allowed.test(key) || typeof value !== 'string' || /[\r\n\0]/.test(value) || value.length > 32768) {
      throw new SourceError('INVALID_AUTH_HEADERS', false, true);
    }
    result[key] = value;
  }
  return result;
}

export function requestUrl(input) {
  if (!/^\d+$/.test(input.cursor) || !Number.isSafeInteger(input.page) || input.page < 1) {
    throw new SourceError('INVALID_PAGE_STATE');
  }
  const url = new URL(searchEndpoint);
  const c = input.page === 1 ? {} : input.context;
  url.search = new URLSearchParams({
    query: normalizeQuery(input.query), cursor: input.cursor, listPage: String(input.page),
    pageSize: '50', searchMethod: 'all.basic', isFreshCategory: 'false',
    isOriginalQuerySearch: String(c.isOriginalQuerySearch ?? false),
    isCatalogDiversifyOff: 'true', hiddenNonProductCard: 'false',
    hasMore: String(c.hasMore ?? true), hasMoreAd: String(c.hasMoreAd ?? true),
    usedVectorSearch: String(c.usedVectorSearch ?? false),
  }).toString();
  if (c.sort) {
    if (c.sort.length > 100 || /[\r\n\0]/.test(c.sort)) throw new SourceError('INVALID_CONTEXT');
    url.searchParams.set('sort', c.sort);
  }
  for (const [key, ids] of [
    ['previousSMESlotNvMids', c.sme], ['duplicatedNvMids', c.duplicates],
    ['categoryIdsForPromotions', c.promotionCategoryIds],
  ]) {
    if (ids && (!Array.isArray(ids) || ids.length > 100 || ids.some((id) => !/^\d+$/.test(id)))) {
      throw new SourceError('INVALID_CONTEXT');
    }
    for (const id of ids ?? []) url.searchParams.append(key, id);
  }
  return url.href;
}

export function parsePage(raw, previous = {}) {
  const value = raw;
  const d = value?.data;
  if (!d || !Array.isArray(d.data) || typeof d.hasMore !== 'boolean') throw new SourceError('INVALID_SOURCE_SCHEMA');
  if (d.data.some((x) => !x || typeof x !== 'object' || !x.card || typeof x.card !== 'object')) {
    throw new SourceError('INVALID_SOURCE_SCHEMA');
  }
  if (d.total !== undefined && (!Number.isSafeInteger(d.total) || d.total < 0)) throw new SourceError('INVALID_SOURCE_SCHEMA');
  const products = d.data.flatMap((x) => (x?.card?.product ? [x.card.product] : []));
  const ids = (filter) => products.filter(filter).map((p) => {
    if (p.nvMid == null) throw new SourceError('INVALID_SOURCE_SCHEMA');
    return String(p.nvMid);
  });
  const sme = previous.sme?.length ? previous.sme : ids((p) => p.isSMESlotProduct === true);
  const duplicates = previous.duplicates?.length
    ? previous.duplicates
    : ids((p) => ['NORMAL_SME', 'SME', 'SUPER_POINT'].includes(p.cardType));
  const context = {
    ...previous, sme, duplicates, hasMore: d.hasMore,
    hasMoreAd: products.some((p) => p.cardType === 'AD'),
    usedVectorSearch: previous.usedVectorSearch ?? false,
  };
  if (d.isVectorSearch === true) context.usedVectorSearch = true;
  return {raw: value, context};
}

export function decodeText(raw, headers) {
  if (raw.length > 16 * 1024 * 1024) throw new SourceError('RESPONSE_TOO_LARGE');
  const encoding = String(Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-encoding')?.[1] ?? '');
  const fn = {gzip: gunzipSync, br: brotliDecompressSync, zstd: zstdDecompressSync}[encoding];
  if (!encoding || encoding === 'identity') return raw.toString();
  if (!fn) throw new SourceError('INVALID_SOURCE_ENCODING');
  try { return fn(raw, {maxOutputLength: 16 * 1024 * 1024}).toString(); }
  catch { throw new SourceError('INVALID_SOURCE_ENCODING'); }
}

export function decodeJSON(raw, headers) {
  try { return JSON.parse(raw.toString()); } catch {}
  try { return JSON.parse(decodeText(raw, headers)); }
  catch { throw new SourceError('INVALID_SOURCE_JSON'); }
}

function statusError(status) {
  if ([401, 403, 418, 429].includes(status)) return new SourceError('SOURCE_HTTP_' + status, false, true);
  return new SourceError('SOURCE_HTTP_' + status, status >= 500 || status === 408);
}

function makeUndiciClient(agent) {
  return async function client(url, options) {
    const response = await directFetch(url, {
      dispatcher: agent,
      method: 'GET',
      headers: options.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    const headers = Object.fromEntries(response.headers.entries());
    return {
      status: response.status,
      headers,
      async arrayBuffer() { return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength); },
      async exit() {},
    };
  };
}

export function transportInfo() {
  return initCycleTLS ? 'cycletls' : 'undici-fallback';
}

export async function createNaverAdapter(headers, proxy = '', dependencies = {}) {
  const safe = validateHeaders(headers);
  if (proxy) {
    const p = new URL(proxy);
    if (!['http:', 'https:'].includes(p.protocol) || p.pathname !== '/' || p.search || p.hash) {
      throw new SourceError('INVALID_PROXY');
    }
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new SourceError('UNSAFE_TLS_CONFIGURATION');
  const agent = proxy
    ? new ProxyAgent({uri: proxy, requestTls: {rejectUnauthorized: true}, proxyTls: {rejectUnauthorized: true}})
    : new Agent({connect: {rejectUnauthorized: true}});
  let client;
  try {
    const factory = dependencies.nativeFactory ?? initCycleTLS;
    client = factory ? await factory() : makeUndiciClient(agent);
  } catch {
    client = makeUndiciClient(agent);
  }
  const fetchToken = dependencies.tokenFetch ?? directFetch;

  // 申请动态验证码 token，供 API 接口请求使用（与 paged-composite-cards 共用同一套）。
  async function obtainToken(signal) {
    const ts = Math.floor(Date.now() / 1000);
    const code = 'err-999';
    const tokenResponse = await fetchToken(tokenEndpoint, {
      dispatcher: agent, method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({_0x1a: code, _0x2b: siteKey, _0x4c: checksum(siteKey, code, ts), _0x5t: ts}),
      redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (tokenResponse.status !== 200) {
      await tokenResponse.body?.cancel();
      throw statusError(tokenResponse.status);
    }
    const reader = tokenResponse.body?.getReader();
    if (!reader) throw new SourceError('INVALID_TOKEN');
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 65536) throw new SourceError('INVALID_TOKEN');
        chunks.push(chunk.value);
      }
    } finally { try { await reader.cancel?.(); } catch {} }
    let token;
    try { token = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new SourceError('INVALID_TOKEN'); }
    if (typeof token._0xr1 !== 'string' || !token._0xr1 || token._0xr1.length > 8192 || /[\r\n\0]/.test(token._0xr1)) {
      throw new SourceError('INVALID_TOKEN');
    }
    return token._0xr1;
  }

  // 快速调试所用的完整请求链：Landing 预热 → 动态 token → 带指纹/headerOrder 的 API 请求。
  // url 由调用方给定（例如任务平台下发的 msearch 链接），返回原始响应文本。
  async function fullChainRequest(url, {query, signal, beforeRequest = async () => {}} = {}) {
    const ref = new URL(searchLanding);
    if (query) ref.searchParams.set('query', query);
    const warmHeaders = {
      ...safe, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none',
    };
    signal.throwIfAborted();
    await beforeRequest();
    const warm = await client(ref.href, {
      headers: warmHeaders, userAgent: safe['user-agent'], proxy, forceHTTP1: true,
      insecureSkipVerify: false, disableRedirect: true, timeout: 20,
      responseType: 'arraybuffer', ja3: JA3,
    }, 'get');
    await warm.arrayBuffer(); // 消费预热响应体，避免连接占用
    if (warm.status !== 200 && warm.status !== 405) throw statusError(warm.status);

    signal.throwIfAborted();
    await beforeRequest();
    const token = await obtainToken(signal);
    signal.throwIfAborted();
    await beforeRequest();
    const all = {...safe, referer: ref.href, 'x-wtm-ncaptcha-token': token};
    const r = await client(url, {
      headers: all, headerOrder: Object.keys(all), userAgent: safe['user-agent'], proxy,
      forceHTTP1: true, insecureSkipVerify: false, disableRedirect: true, timeout: 20,
      responseType: 'arraybuffer', ja3: JA3,
    }, 'get');
    signal.throwIfAborted();
    if (r.status !== 200) throw statusError(r.status);
    return {status: r.status, headers: r.headers, raw: Buffer.from(await r.arrayBuffer())};
  }

  return {
    async request(input) {
      const url = requestUrl(input);
      const ref = new URL('https://search.shopping.naver.com/ns/search');
      ref.searchParams.set('query', input.query);
      try {
        if (input.page === 1) {
          if (input.cursor !== '1') throw new SourceError('INVALID_PAGE_STATE');
          input.signal.throwIfAborted();
          await input.beforeRequest();
          const documentHeaders = {
            ...safe, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none',
          };
          const response = await client(ref.href, {
            headers: documentHeaders, userAgent: safe['user-agent'], proxy, forceHTTP1: true,
            insecureSkipVerify: false, disableRedirect: true, timeout: 20,
            responseType: 'arraybuffer', ja3: JA3,
          }, 'get');
          input.signal.throwIfAborted();
          if (response.status !== 200) {
            throw response.status === 405
              ? new SourceError('SOURCE_CHALLENGE', false, true)
              : statusError(response.status);
          }
          const html = decodeText(Buffer.from(await response.arrayBuffer()), response.headers);
          if (html.includes('WtmCaptcha.renderCaptcha')) throw new SourceError('SOURCE_CHALLENGE', false, true);
          let bootstrap;
          try { bootstrap = parseBootstrap(html); } catch { throw new SourceError('INVALID_SOURCE_BOOTSTRAP'); }
          const result = parsePage(bootstrap.raw, bootstrap.context);
          return {...result, raw: {...result.raw, bootstrapContext: bootstrap.context}};
        }
        input.signal.throwIfAborted();
        await input.beforeRequest();
        const ts = Math.floor(Date.now() / 1000);
        const code = 'err-999';
        const tokenResponse = await fetchToken(tokenEndpoint, {
          dispatcher: agent, method: 'POST', headers: {'content-type': 'application/json'},
          body: JSON.stringify({_0x1a: code, _0x2b: siteKey, _0x4c: checksum(siteKey, code, ts), _0x5t: ts}),
          redirect: 'manual', signal: AbortSignal.any([input.signal, AbortSignal.timeout(15000)]),
        });
        if (tokenResponse.status !== 200) {
          await tokenResponse.body?.cancel();
          throw statusError(tokenResponse.status);
        }
        const reader = tokenResponse.body?.getReader();
        if (!reader) throw new SourceError('INVALID_TOKEN');
        const chunks = [];
        let size = 0;
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.length;
            if (size > 65536) throw new SourceError('INVALID_TOKEN');
            chunks.push(chunk.value);
          }
        } finally { await reader.cancel().catch(() => {}); }
        let token;
        try { token = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new SourceError('INVALID_TOKEN'); }
        if (typeof token._0xr1 !== 'string' || !token._0xr1 || token._0xr1.length > 8192 || /[\r\n\0]/.test(token._0xr1)) {
          throw new SourceError('INVALID_TOKEN');
        }
        input.signal.throwIfAborted();
        await input.beforeRequest();
        const all = {...safe, referer: ref.href, 'x-wtm-ncaptcha-token': token._0xr1};
        const r = await client(url, {
          headers: all, headerOrder: Object.keys(all), userAgent: safe['user-agent'], proxy,
          forceHTTP1: true, insecureSkipVerify: false, disableRedirect: true, timeout: 20,
          responseType: 'arraybuffer', ja3: JA3,
        }, 'get');
        input.signal.throwIfAborted();
        if (r.status !== 200) throw statusError(r.status);
        return parsePage(decodeJSON(Buffer.from(await r.arrayBuffer()), r.headers), input.context);
      } catch (e) {
        if (e instanceof SourceError) throw e;
        if (input.signal.aborted) throw new SourceError('STOPPED');
        throw new SourceError('SOURCE_NETWORK', true);
      }
    },
    // 用快速调试同一套请求能力抓取任意 Naver URL（任务 link 的 msearch 接口）。
    async fetchUrl(url, options = {}) {
      try {
        const signal = options.signal ?? AbortSignal.timeout(30000);
        return await fullChainRequest(url, {
          query: options.query ?? '',
          signal,
          beforeRequest: options.beforeRequest ?? (async () => {}),
        });
      } catch (e) {
        if (e instanceof SourceError) throw e;
        if (options.signal?.aborted) throw new SourceError('STOPPED');
        throw new SourceError('SOURCE_NETWORK', true);
      }
    },
    async close() {
      try { await client.exit?.(); } finally { await agent.close(); }
    },
  };
}
