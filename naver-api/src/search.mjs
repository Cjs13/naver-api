import {randomUUID, createHash} from 'node:crypto';
import {normalizeQuery, PAGE_SIZE, parsePageNumber} from './contracts.mjs';
import {mapProduct} from './product.mjs';
import {SourceError, createNaverAdapter, transportInfo} from './naver.mjs';
import {PublicError} from './security.mjs';
import {getState, save, getSharedHeaders, getEffectiveSettings} from './store.mjs';

function findFreshSearch(query) {
  const state = getState();
  const ttl = Number(getEffectiveSettings().cacheMinutes || 0) * 60_000;
  const candidates = Object.values(state.searches)
    .filter((s) => s.query === query)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  if (!candidates.length) return null;
  const latest = candidates[0];
  if (ttl > 0 && Date.now() - new Date(latest.updatedAt).getTime() > ttl) return null;
  return latest;
}

function newSearch(query, source) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(), query, source, createdAt: now, updatedAt: now,
    pages: {}, cursor: '1', nextCursor: null, hasMore: true, total: null,
    context: {}, seen: [],
  };
}

function demoProducts(query, page) {
  const seed = createHash('sha256').update(`${query}|${page}`).digest();
  const count = 10;
  const result = [];
  for (let i = 0; i < count; i++) {
    const n = (page - 1) * count + i + 1;
    const id = String(1000000000 + (seed.readUInt32BE((i % 4) * 4) + n * 7919) % 800000000);
    result.push({
      id,
      productName: `${query} 示例商品 ${n}`,
      productTitle: `${query} 示例商品 ${n}`,
      price: String(9900 + ((seed[i % seed.length] + n * 37) % 900000)),
      lowPrice: 9900,
      mallName: '演示商城',
      imageUrl: '',
      source: 'demo',
    });
  }
  return result;
}

function pageView(search, page, products, cached) {
  const maxPage = Math.max(0, ...Object.keys(search.pages).map(Number));
  return {
    searchId: search.id,
    query: search.query,
    translatedQuery: null,
    status: 'completed',
    page,
    pageSize: PAGE_SIZE,
    products,
    total: search.total,
    hasMore: search.hasMore && page < maxPage + 1,
    cached,
    source: search.source,
    dataUpdatedAt: search.updatedAt,
    collectionInfo: {
      searchId: search.id,
      status: 'completed',
      page,
      pageSize: PAGE_SIZE,
      pagesCollected: maxPage,
      uniqueProducts: search.seen.length,
      hasMore: search.hasMore && page < maxPage + 1,
      apiTraversalComplete: !search.hasMore,
    },
    transport: transportInfo(),
  };
}

function translateSourceError(error) {
  if (error instanceof PublicError) throw error;
  if (error instanceof SourceError) {
    if (error.code === 'AUTH_NOT_CONFIGURED' || error.code === 'INVALID_AUTH_HEADERS') {
      throw new PublicError(409, error.code);
    }
    if (error.restricted) throw new PublicError(409, error.code);
    throw new PublicError(502, error.code);
  }
  const code = error instanceof Error ? error.message : 'INTERNAL_ERROR';
  if (code === 'INVALID_QUERY') throw new PublicError(400, 'INVALID_QUERY');
  if (code === 'INVALID_PAGE') throw new PublicError(400, 'INVALID_PAGE');
  throw new PublicError(500, 'INTERNAL_ERROR');
}

export async function runSearch(rawQuery, rawPage, {refresh = false} = {}) {
  let query;
  let page;
  try {
    query = normalizeQuery(rawQuery);
    page = parsePageNumber(rawPage);
  } catch (error) { translateSourceError(error); }

  const state = getState();
  let search = refresh ? null : findFreshSearch(query);
  if (search && search.pages[page]) return pageView(search, page, search.pages[page], true);
  if (!search) {
    search = newSearch(query, getEffectiveSettings().demo ? 'demo' : 'live');
    state.searches[search.id] = search;
    save();
  }
  if (search.source === 'demo') {
    search.pages[page] = demoProducts(query, page);
    search.updatedAt = new Date().toISOString();
    search.total = null;
    search.hasMore = true;
    save();
    return pageView(search, page, search.pages[page], false);
  }

  // 全局共享请求头优先（一次导入、所有实例统一）；没有共享时才回退到实例自己的配置。
  const headers = getSharedHeaders() || state.settings.sessionHeaders || {};
  const effective = getEffectiveSettings();
  if (!headers.cookie || !headers['user-agent'] || !headers['x-nstore-pagesession-id']) {
    delete state.searches[search.id];
    save();
    throw new PublicError(409, 'SESSION_NOT_CONFIGURED');
  }

  const maxPages = Math.min(100, Math.max(1, Number(effective.maxPages) || 20));
  if (page > maxPages) throw new PublicError(400, 'PAGE_LIMIT_EXCEEDED');

  let adapter = null;
  try {
    adapter = await createNaverAdapter(headers, effective.proxy || '');
    const highest = Math.max(0, ...Object.keys(search.pages).map(Number));
    for (let current = highest + 1; current <= page; current++) {
      if (!search.hasMore) break;
      const cursor = current === 1 ? '1' : search.nextCursor;
      if (!cursor) throw new PublicError(409, 'PREVIOUS_PAGE_REQUIRED');
      const result = await adapter.request({
        query, cursor, page: current, context: search.context,
        signal: AbortSignal.timeout(60000), beforeRequest: async () => {},
      });
      const rawProducts = result.raw?.data?.data ?? [];
      const mapped = [];
      for (const item of rawProducts) {
        if (!item?.card?.product) continue;
        try {
          const product = mapProduct(item.card.product);
          if (search.seen.includes(product.id)) continue;
          search.seen.push(product.id);
          mapped.push(product);
        } catch { /* skip malformed product */ }
      }
      search.pages[current] = mapped;
      search.context = {...search.context, ...result.context};
      search.nextCursor = result.raw?.data?.cursor == null ? null : String(result.raw.data.cursor);
      const continues = Boolean(result.raw?.data?.hasMore) || rawProducts.some((p) => p?.card?.product?.cardType === 'AD');
      search.hasMore = continues && Boolean(search.nextCursor) && current < 1000;
      search.total = result.raw?.data?.total ?? search.total;
      search.updatedAt = new Date().toISOString();
      save();
    }
    if (!search.pages[page]) {
      search.pages[page] = [];
      search.updatedAt = new Date().toISOString();
      save();
    }
    return pageView(search, page, search.pages[page], false);
  } catch (error) {
    translateSourceError(error);
  } finally {
    try { await adapter?.close(); } catch {}
  }
}
