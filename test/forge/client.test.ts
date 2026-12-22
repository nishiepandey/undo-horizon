import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
import { resetWorld, world } from './fakes';
import { __setSleep, retryAfterMs } from '../../src/jira/client';
import { getIssue } from '../../src/jira/api';

const waits: number[] = [];
beforeEach(() => {
  resetWorld();
  waits.length = 0;
  __setSleep(async (ms) => {
    waits.push(ms);
  });
});

describe('Jira client', () => {
  it('retries 429 three times with 250/500/1000 ms backoff, then succeeds', async () => {
    const i = world.jira.addIssue({ summary: 'S' });
    world.jira.throttle = 3;
    expect((await getIssue('user', i.key))?.summary).toBe('S');
    expect(waits).toEqual([250, 500, 1000]);
  });

  it('gives up after 4 attempts and surfaces the 429', async () => {
    const i = world.jira.addIssue({ summary: 'S' });
    world.jira.throttle = 10;
    await expect(getIssue('user', i.key)).rejects.toMatchObject({ status: 429 });
    expect(world.jira.calls).toHaveLength(4);
  });

  it('honours Retry-After, capped at 4 s', () => {
    expect(retryAfterMs({ headers: { get: () => '2' } }, 1)).toBe(2000);
    expect(retryAfterMs({ headers: { get: () => '60' } }, 1)).toBe(4000);
    expect(retryAfterMs({ headers: { get: () => null } }, 3)).toBe(1000);
  });

  it('treats 403 and 404 as not visible and validates keys before building a path', async () => {
    const a = world.jira.addIssue({ summary: 'A' });
    const b = world.jira.addIssue({ summary: 'B' });
    world.jira.forbiddenToUser.add(a.key);
    world.jira.hiddenFromUser.add(b.key);
    expect(await getIssue('user', a.key)).toBeNull();
    expect(await getIssue('user', b.key)).toBeNull();
    await expect(getIssue('user', '../../x')).rejects.toMatchObject({ status: 400 });
  });
});
