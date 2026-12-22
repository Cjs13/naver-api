export const PAGE_SIZE = 50;

export function normalizeQuery(input) {
  if (typeof input !== 'string') throw new Error('INVALID_QUERY');
  if (/[\p{Cc}\p{Cf}]/u.test(input)) throw new Error('INVALID_QUERY');
  const value = input.normalize('NFC').trim();
  if (!value || [...value].length > 100 || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Error('INVALID_QUERY');
  return value;
}

export function parsePageNumber(value) {
  if (value === undefined || value === null || value === '') return 1;
  const text = String(value);
  if (!/^[1-9][0-9]{0,5}$/.test(text)) throw new Error('INVALID_PAGE');
  const page = Number(text);
  if (!Number.isSafeInteger(page) || page > 1000000) throw new Error('INVALID_PAGE');
  return page;
}
