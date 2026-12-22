import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
import { resetWorld, world } from './fakes';
import { digestsEqual, hashToken, rotateToken, TOKEN_PREFIX, verifyToken } from '../../src/storage/token';

beforeEach(() => resetWorld());

describe('CI token', () => {
  it('is shown once, stored only as a sha256 hash in a secret', async () => {
    const token = await rotateToken('10000', 'u-alice', '2026-12-21T00:00:00Z');
    expect(token.startsWith(TOKEN_PREFIX)).toBe(true);
    expect(token.length).toBeGreaterThan(40);
    const stored = JSON.stringify([...world.kvs.secrets.values(), ...world.kvs.plain.values()]);
    expect(stored).not.toContain(token);
    expect(stored).toContain(hashToken(token));
  });

  it('verifies the right token, rejects wrong, missing, oversized, rotated-away and other-project tokens', async () => {
    const token = await rotateToken('10000', 'u-alice', 'x');
    expect(await verifyToken('10000', token)).toBe(true);
    expect(await verifyToken('10000', token + 'x')).toBe(false);
    expect(await verifyToken('10000', undefined)).toBe(false);
    expect(await verifyToken('10000', 'a'.repeat(300))).toBe(false);
    expect(await verifyToken('10001', token)).toBe(false);
    await rotateToken('10000', 'u-alice', 'y');
    expect(await verifyToken('10000', token)).toBe(false);
  });

  it('compares digests safely across lengths', () => {
    expect(digestsEqual('ab', 'ab')).toBe(true);
    expect(digestsEqual('ab', 'abcd')).toBe(false);
    expect(digestsEqual('', '')).toBe(false);
  });
});
