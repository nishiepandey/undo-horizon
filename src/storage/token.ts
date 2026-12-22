// CI bearer tokens: random, shown once, stored only as sha256 hex (inside a KVS secret), compared in constant time.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { getCiToken, putCiToken } from './store';

export const TOKEN_PREFIX = 'uhz_';

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function newToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/** Constant-time comparison of two hex digests (length mismatch compares against itself to keep timing flat). */
export function digestsEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length || a.length === 0) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** Creates or replaces the project's token. Returns the plaintext exactly once. */
export async function rotateToken(projectId: string, accountId: string, nowIso: string): Promise<string> {
  const token = newToken();
  await putCiToken(projectId, { hash: hashToken(token), createdAt: nowIso, createdBy: accountId });
  return token;
}

export async function verifyToken(projectId: string, presented: string | undefined): Promise<boolean> {
  const rec = await getCiToken(projectId);
  const presentedHash = hashToken(presented ?? '');
  if (!rec || !presented || presented.length > 256) {
    digestsEqual(presentedHash, presentedHash);
    return false;
  }
  return digestsEqual(presentedHash, rec.hash);
}
