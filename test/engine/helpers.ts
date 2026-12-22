import type { Deployment } from '../../src/engine/types';

/** A minimal fully-declared deploy: no migrations, no formats, no flags, config [] (declared none). */
export function dep(service: string, seq: number, over: Partial<Deployment> = {}): Deployment {
  const hour = String(seq % 24).padStart(2, '0');
  const day = String(1 + Math.floor(seq / 24) % 28).padStart(2, '0');
  const month = String(1 + Math.floor(seq / (24 * 28)) % 12).padStart(2, '0');
  return {
    id: `${service}#${seq}`,
    service,
    seq,
    environment: 'production',
    deployedAt: `2026-${month}-${day}T${hour}:00:00Z`,
    issueKeys: [`${service.toUpperCase().replace(/[^A-Z0-9]/g, '')}-${seq}`],
    migrations: [],
    flags: [],
    config: [],
    dependsOn: [],
    source: 'manual',
    ...over,
  };
}

export const sql = (path: string, text: string) => ({ path, sql: text });

export function byId(ledger: Deployment[], id: string): Deployment {
  const d = ledger.find((x) => x.id === id);
  if (!d) throw new Error(`no ${id}`);
  return d;
}
