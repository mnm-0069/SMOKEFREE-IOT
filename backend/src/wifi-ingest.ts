import { timingSafeEqual } from 'node:crypto';

/** Match an Authorization bearer token without leaking comparisons by timing. */
export function validDeviceAuthorization(header: string | undefined, expectedToken: string) {
  if (!expectedToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!match) return false;
  const supplied = Buffer.from(match[1]!, 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
