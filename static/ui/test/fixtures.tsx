import { render } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { vi } from 'vitest';
import type { Assessment, Deployment } from '@engine/types';
import { createApi, type Api, type AppContext, type AssessData, type ApiResult } from '../src/api';
import { App } from '../src/App';
import { loadEngine, type EngineApi } from '../src/engine';
import { HostContext } from '../src/hooks';
import type { Host, Surface } from '../src/host';
import { createMockBackend, type MockBackend, type WorldKind } from '../src/dev/mockBackend';

export const ctx: AppContext = {
  projectKey: 'PAY',
  projectId: '10001',
  accountId: 'acc-me',
  isProjectAdmin: true,
  ledgerCount: 0,
  sandboxCount: 0,
  engineVersion: '2.0.0',
  sample: null,
};

export const okp = <T,>(data: T) => Promise.resolve({ ok: true, data } as ApiResult<T>);
export const errp = (code: string, message = code, extra: Record<string, unknown> = {}) => Promise.resolve({ ok: false, error: { code, message, ...extra } } as ApiResult<never>);

export async function engine(): Promise<EngineApi> {
  const l = await loadEngine();
  if (!l.engine) throw new Error('no engine');
  return l.engine;
}

/** The sample ledger as the engine defines it (SAMPLE-n keys). */
export async function sample(): Promise<Deployment[]> {
  return (await engine()).sampleLedger();
}

export async function assessed(id: string, over: Partial<AssessData> = {}): Promise<AssessData> {
  const e = await engine();
  const ledger = e.sampleLedger();
  const d = ledger.find((x) => x.id === id)!;
  const a: Assessment = e.assess(ledger, { service: d.service, undoDeploymentId: id });
  return { assessment: a, issues: {}, hiddenCount: 0, revision: 1, ...over };
}

export function fakeApi(over: Partial<Api> = {}): Api {
  const base: Api = {
    getContext: vi.fn(() => okp(ctx)),
    listDeployments: vi.fn(() => okp({ revision: 1, deployments: [] as Deployment[] })),
    loadSandbox: vi.fn(() => okp({ revision: 1, deployments: [] as Deployment[] })),
    resetSandbox: vi.fn(() => okp({})),
    resetSample: vi.fn(() => okp({})),
    upsertDeployment: vi.fn(() => okp({ revision: 2 })),
    deleteDeployment: vi.fn(() => okp({ revision: 2 })),
    assess: vi.fn(() => errp('NOT_FOUND')),
    previewDecision: vi.fn(() => errp('NOT_FOUND')),
    postDecision: vi.fn(() => errp('NOT_FOUND')),
    rotateCiToken: vi.fn(() => okp({ token: 'uh_test_token' })),
    createSample: vi.fn(() => okp({ versionId: 'v', versionName: 'Undo Horizon sample', issueKeys: [] })),
    removeSample: vi.fn(() => okp({})),
  };
  return { ...base, ...over };
}

export function makeHost(api: Api, surface: Surface = { kind: 'project' }): Host {
  return { api, surface, openPath: vi.fn() };
}

export function renderWithHost(ui: ReactElement, host: Host) {
  return render(ui, { wrapper: ({ children }: { children: ReactNode }) => <HostContext.Provider value={host}>{children}</HostContext.Provider> });
}

/** The whole app against the dev-harness backend (engine-backed, simulated Jira). */
export async function mountApp(surface: Surface = { kind: 'project' }, world: WorldKind = 'sample'): Promise<{ backend: MockBackend; host: Host }> {
  const backend = createMockBackend(await engine(), world, { latencyMs: 0 });
  const host: Host = { api: createApi((n, p) => backend.invoke(n, p)), surface, openPath: vi.fn() };
  render(<App host={host} />);
  return { backend, host };
}
