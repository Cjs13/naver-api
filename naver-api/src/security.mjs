import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';

export const digest = (value) => createHash('sha256').update(value).digest('hex');

export function equalDigest(a, b) {
  return /^[0-9a-f]{64}$/.test(a) && /^[0-9a-f]{64}$/.test(b) &&
    timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export const secret = () => randomBytes(32).toString('base64url');

export class PublicError extends Error {
  constructor(status, code, detail) {
    super(detail || code);
    this.status = status;
    this.code = code;
    this.detail = detail; // 平台/上游返回的原始提示，用于透传给前端
  }
}
