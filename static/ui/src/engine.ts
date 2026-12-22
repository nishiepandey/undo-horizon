// live "how would the verdict change" preview in the Record deployment form, and lane horizons.
// The glob keeps the build green while the engine is being rewritten. Production never uses a stub:
// a missing engine function makes the dependent UI say "preview unavailable". Only the dev harness and
// tests fall back to the clearly named DEV_ENGINE_STUB (src/dev/engineStub.ts).

import type { AssessRequest, Assessment, Deployment, UndoHorizon, ValidationResult } from '@engine/types';

export interface EngineApi {
  validateDeployment(input: unknown): ValidationResult<Deployment>;
  validateLedger(input: unknown): ValidationResult<Deployment[]>;
  assess(ledger: Deployment[], req: AssessRequest): Assessment;
  undoHorizon(ledger: Deployment[], service: string): UndoHorizon;
  sampleLedger(): Deployment[];
}

export const ENGINE_FUNCTIONS: (keyof EngineApi)[] = ['validateDeployment', 'validateLedger', 'assess', 'undoHorizon', 'sampleLedger'];

export interface LoadedEngine {
  engine: EngineApi | null;
  /** 'engine' = every function real; 'mixed' = some from the dev stub; 'dev-stub' = all stub; 'none' = production without an engine. */
  kind: 'engine' | 'mixed' | 'dev-stub' | 'none';
  /** Functions the real engine does not export (yet). */
  missing: (keyof EngineApi)[];
  loadError?: string;
}

const realEngine = import.meta.glob<Record<string, unknown>>('../../../src/engine/index.ts');

let cached: Promise<LoadedEngine> | null = null;

export function loadEngine(): Promise<LoadedEngine> {
  if (!cached) cached = doLoad();
  return cached;
}

async function doLoad(): Promise<LoadedEngine> {
  let real: Record<string, unknown> = {};
  let loadError: string | undefined;
  const loader = Object.values(realEngine)[0];
  if (loader) {
    try {
      real = await loader();
    } catch (e) {
      loadError = String(e);
    }
  } else loadError = 'app/src/engine/index.ts not found';
  const missing = ENGINE_FUNCTIONS.filter((k) => typeof real[k] !== 'function');
  if (missing.length === 0) return { engine: real as unknown as EngineApi, kind: 'engine', missing, loadError };
  if (!import.meta.env.DEV) return { engine: null, kind: 'none', missing, loadError };
  const stub = (await import('./dev/engineStub')).DEV_ENGINE_STUB as unknown as Record<string, unknown>;
  const merged = Object.fromEntries(ENGINE_FUNCTIONS.map((k) => [k, typeof real[k] === 'function' ? real[k] : stub[k]]));
  return { engine: merged as unknown as EngineApi, kind: missing.length === ENGINE_FUNCTIONS.length ? 'dev-stub' : 'mixed', missing, loadError };
}
