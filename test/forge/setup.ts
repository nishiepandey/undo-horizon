// Shared helpers for Forge-layer tests. Each test file declares the module mocks itself (vi.mock is hoisted):
//   vi.mock('@forge/api', async () => (await import('./fakes')).apiModule());
//   vi.mock('@forge/kvs', async () => (await import('./fakes')).kvsModule());
//   vi.mock('@forge/resolver', async () => (await import('./fakes')).resolverModule());
//   vi.mock('../../src/engine', async () => (await import('./fakeEngine')).engineModule());
import type { Deployment } from '../../src/engine/types';

export const PROJECT_ID = '10000';
export const ctx = (extra: Record<string, unknown> = {}, accountId = 'u-alice') => ({
  accountId,
  extension: { type: 'jira:projectPage', project: { id: PROJECT_ID, key: 'OPS' }, ...extra },
});
export const issueCtx = (issueKey: string) => ctx({ type: 'jira:issuePanel', issue: { key: issueKey, id: '1' } });

/** A minimal valid deployment as the Record form or CI would send it (no source / recordedBy). */
export function deploy(service: string, seq: number, extra: Partial<Deployment> = {}): Record<string, unknown> {
  return {
    id: `${service}#${seq}`,
    service,
    seq,
    environment: 'production',
    deployedAt: new Date(Date.UTC(2026, 11, 20, 0, seq % 60)).toISOString(),
    issueKeys: [],
    migrations: [],
    flags: [],
    dependsOn: [],
    ...extra,
  };
}

export function logsOf(spies: { mock: { calls: unknown[][] } }[]): string {
  return spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))).join('\n');
}
