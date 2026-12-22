// Parse only JSON Flight records from the upstream HTML; never execute upstream scripts.
export function parseBootstrap(html) {
  if (Buffer.byteLength(html) > 16 * 1024 * 1024) throw new Error('RESPONSE_TOO_LARGE');
  const chunks = [];
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const match = /^\s*self\.__next_f\.push\(([\s\S]*)\);?\s*$/.exec(script[1]);
    if (!match) continue;
    let value;
    try { value = JSON.parse(match[1]); } catch { continue; }
    if (Array.isArray(value) && value[0] === 1 && typeof value[1] === 'string') chunks.push(value[1]);
  }
  const matches = [];
  let nodes = 0;
  function visit(value, depth = 0) {
    if (!value || typeof value !== 'object') return;
    if (depth > 100 || ++nodes > 100000) throw new Error('INVALID_BOOTSTRAP');
    const record = value;
    if (Object.hasOwn(record, 'initPagedCompositeCards') && record.initPagedCompositeCards &&
        typeof record.initPagedCompositeCards === 'object') matches.push(record);
    for (const item of Object.values(record)) visit(item, depth + 1);
  }
  for (const line of chunks.join('').split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const text = line.slice(colon + 1);
    if (!/^[\[{]/.test(text)) continue;
    let value;
    try { value = JSON.parse(text); } catch { continue; }
    visit(value);
  }
  if (matches.length !== 1 || matches[0].isSuccessInit !== true) throw new Error('INVALID_BOOTSTRAP');
  const m = matches[0];
  if (!m.initProductFilterParams || typeof m.initProductFilterParams !== 'object' ||
      Array.isArray(m.initProductFilterParams) || Object.keys(m.initProductFilterParams).length) {
    throw new Error('UNSUPPORTED_BOOTSTRAP_FILTER');
  }
  if (!Array.isArray(m.promotionCategoryIds) || m.promotionCategoryIds.length > 100 ||
      m.promotionCategoryIds.some((id) => typeof id !== 'string' || !/^\d+$/.test(id))) {
    throw new Error('INVALID_BOOTSTRAP');
  }
  if (typeof m.usedVectorSearch !== 'boolean' || typeof m.isOriginalQuerySearch !== 'boolean') {
    throw new Error('INVALID_BOOTSTRAP');
  }
  if (m.initSort !== undefined && m.initSort !== '$undefined' && typeof m.initSort !== 'string') {
    throw new Error('INVALID_BOOTSTRAP');
  }
  return {
    raw: {data: m.initPagedCompositeCards},
    context: {
      promotionCategoryIds: m.promotionCategoryIds,
      usedVectorSearch: m.usedVectorSearch,
      isOriginalQuerySearch: m.isOriginalQuerySearch,
      ...(m.initSort && m.initSort !== '$undefined' ? {sort: m.initSort} : {}),
    },
  };
}
