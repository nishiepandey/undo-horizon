import Resolver from '@forge/resolver';
import { ctxOf, Ctx } from './context';
import { previewDecisionR, postDecisionR } from './decision';
import { Envelope, ok, toEnvelope } from './envelope';
import * as h from './handlers';

type Handler = (payload: unknown, ctx: Ctx) => Promise<unknown>;

export const HANDLERS: Record<string, Handler> = {
  getContext: h.getContextR,
  listDeployments: h.listDeploymentsR,
  upsertDeployment: h.upsertDeploymentR,
  deleteDeployment: h.deleteDeploymentR,
  assess: h.assessR,
  undoHorizon: h.undoHorizonR,
  issueDeployments: h.issueDeploymentsR,
  previewDecision: previewDecisionR,
  postDecision: postDecisionR,
  createSample: h.createSampleR,
  removeSample: h.removeSampleR,
  resetSample: h.resetSampleR,
  rotateCiToken: h.rotateCiTokenR,
  loadSandbox: h.loadSandboxR,
  resetSandbox: h.resetSandboxR,
};

export async function invoke(name: string, payload: unknown, context: unknown): Promise<Envelope<unknown>> {
  const fn = Object.prototype.hasOwnProperty.call(HANDLERS, name) ? HANDLERS[name] : undefined;
  if (!fn) return { ok: false, error: { code: 'NOT_FOUND', message: `Unknown function ${name}` } };
  try {
    return ok(await fn(payload, ctxOf(context)));
  } catch (e) {
    return toEnvelope(name, e);
  }
}

export function buildResolver() {
  const resolver = new Resolver();
  for (const name of Object.keys(HANDLERS)) {
    resolver.define(name, (req) => invoke(name, req.payload, req.context));
  }
  return resolver.getDefinitions();
}
