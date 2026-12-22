
import { ENGINE_VERSION, type Deployment, type UndoHorizon, type Verdict } from './types';
import { AssessRequestError, _internal } from './assess';
import { canonicalJson } from './canonical';
import { sha256Hex } from './sha256';

const { core, ledgerIssues, digestDeployments } = _internal;

export function undoHorizon(ledger: Deployment[], service: string): UndoHorizon {
  const issues = ledgerIssues(ledger);
  if (issues.length > 0) throw new AssessRequestError(issues);
  const same = ledger.filter((d) => d.service === service).sort((a, b) => b.seq - a.seq);
  if (same.length === 0) {
    throw new AssessRequestError([{ path: 'service', message: `No deployments of service "${service}" in this ledger.` }]);
  }

  const perDeploy: { deploymentId: string; verdict: Verdict }[] = [];
  let safeBackTo: string | null = null;
  let closedBy: UndoHorizon['closedBy'] = null;
  let open = true;
  for (const d of same) {
    const c = core(ledger, { service, undoDeploymentId: d.id });
    perDeploy.push({ deploymentId: d.id, verdict: c.verdict });
    if (!open) continue;
    if (c.verdict === 'SAFE' && c.target) {
      safeBackTo = c.target.id;
    } else {
      open = false;
      const top = c.reasons[0];
      closedBy = { deploymentId: d.id, verdict: c.verdict, topReason: top?.title ?? 'No reason recorded' };
      if (top?.issueKey !== undefined) closedBy.issueKey = top.issueKey;
      if (!c.target) closedBy.startOfLedger = true; // the oldest deploy: nothing earlier to return to
    }
  }

  const ids = new Set(same.map((d) => d.id));
  const dependents = ledger.filter((o) => o.service !== service && o.dependsOn.some((dep) => ids.has(dep.deploymentId)));
  const digest = sha256Hex(
    canonicalJson({
      engineVersion: ENGINE_VERSION,
      service,
      deployments: digestDeployments([...same, ...dependents]),
      perDeploy,
      safeBackTo,
      closedBy,
    }),
  );

  return { service, currentDeploymentId: same[0]!.id, safeBackTo, closedBy, perDeploy, digest };
}
