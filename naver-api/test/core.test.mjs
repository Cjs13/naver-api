import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeQuery, parsePageNumber} from '../src/contracts.mjs';
import {mapProduct} from '../src/product.mjs';
import {digest, equalDigest, PublicError} from '../src/security.mjs';

test('query normalization is bounded and rejects control characters', () => {
  assert.equal(normalizeQuery('  无线耳机  '), '无线耳机');
  assert.throws(() => normalizeQuery(''), /INVALID_QUERY/);
  assert.throws(() => normalizeQuery('a'.repeat(101)), /INVALID_QUERY/);
  assert.throws(() => normalizeQuery('a\u0000b'), /INVALID_QUERY/);
});

test('page number parsing only accepts positive integers', () => {
  assert.equal(parsePageNumber(undefined), 1);
  assert.equal(parsePageNumber('12'), 12);
  assert.throws(() => parsePageNumber('0'), /INVALID_PAGE/);
  assert.throws(() => parsePageNumber('1.5'), /INVALID_PAGE/);
});

test('product mapping produces a stable public shape', () => {
  const mapped = mapProduct({nvMid: 123, productName: '耳机', salePrice: 9900, images: [{imageUrl: 'x'}]});
  assert.equal(mapped.id, '123');
  assert.equal(mapped.price, '9900');
  assert.equal(mapped.imageUrl, 'x');
  assert.throws(() => mapProduct({}), /MISSING_PRODUCT_ID/);
});

test('digests are comparable in constant time and PublicError carries status', () => {
  const value = digest('secret');
  assert.match(value, /^[0-9a-f]{64}$/);
  assert(equalDigest(value, digest('secret')));
  assert(!equalDigest(value, digest('other')));
  const error = new PublicError(409, 'SESSION_NOT_CONFIGURED');
  assert.equal(error.status, 409);
  assert.equal(error.code, 'SESSION_NOT_CONFIGURED');
});
