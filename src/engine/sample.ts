// exact outcomes; test/engine/sample-world.test.ts pins every verdict, reason and horizon.
//
// Issue keys are placeholders. The Forge sample creator makes 4 real issues and rebinds them with
// bindSampleIssueKeys(); SAMPLE_ISSUES says which placeholder is which.

import type { Deployment } from './types';

export interface SampleIssue {
  /** Placeholder key used in sampleLedger(). */
  key: string;
  summary: string;
}

export const SAMPLE_ISSUES: readonly SampleIssue[] = [
  { key: 'SAMPLE-1', summary: 'Checkout: charge sales tax by region' },
  { key: 'SAMPLE-2', summary: 'Checkout: retire orders.legacy_ref and save orders as order.v2' },
  { key: 'SAMPLE-3', summary: 'Checkout: CSS tweak on the order summary' },
  { key: 'SAMPLE-7', summary: 'Billing: invoice v2 totals' },
];

const ORDER_V1 = 'order.v1';
const ORDER_V2 = 'order.v2';
const INVOICE_V1 = 'invoice.v1';
const INVOICE_V2 = 'invoice.v2';

export const SAMPLE_DROP_MIGRATION_PATH = 'db/migrations/0042_drop_legacy_ref.sql';

/** A fresh copy of the sample ledger each call (callers may mutate it). */
export function sampleLedger(): Deployment[] {
  const base = { environment: 'production', source: 'sandbox' as const, recordedBy: 'sample' };
  return [
    {
      ...base,
      id: 'checkout#1428',
      service: 'checkout',
      seq: 1428,
      deployedAt: '2026-12-14T09:00:00Z',
      issueKeys: ['SAMPLE-1'],
      migrations: [],
      formats: { reads: [ORDER_V1], writes: [ORDER_V1] },
      flags: [],
      config: [],
      dependsOn: [],
    },
    {
      ...base,
      id: 'checkout#1429',
      service: 'checkout',
      seq: 1429,
      deployedAt: '2026-12-15T09:00:00Z',
      issueKeys: ['SAMPLE-1'],
      migrations: [
        {
          path: 'db/migrations/0040_index_tax_region.sql',
          sql: '-- Speeds up tax lookups by region\nCREATE INDEX CONCURRENTLY idx_orders_tax_region ON orders (tax_region);\n',
        },
      ],
      formats: { reads: [ORDER_V1], writes: [ORDER_V1] },
      flags: [],
      config: [{ key: 'TAX_REGION', change: 'added' }],
      dependsOn: [],
    },
    {
      ...base,
      id: 'checkout#1430',
      service: 'checkout',
      seq: 1430,
      deployedAt: '2026-12-16T09:00:00Z',
      issueKeys: ['SAMPLE-1'],
      migrations: null, // CI could not read the commit range
      formats: { reads: [ORDER_V1], writes: [ORDER_V1] },
      flags: [],
      config: [],
      dependsOn: [],
    },
    {
      ...base,
      id: 'checkout#1431',
      service: 'checkout',
      seq: 1431,
      deployedAt: '2026-12-17T09:00:00Z',
      issueKeys: ['SAMPLE-2'],
      migrations: [
        {
          path: 'db/migrations/0041_add_legacy_ref_v2.sql',
          sql: '-- New home for the legacy reference\nALTER TABLE orders ADD COLUMN legacy_ref_v2 text NULL;\n',
        },
      ],
      formats: { reads: [ORDER_V1], writes: [ORDER_V1] },
      flags: [],
      config: [{ key: 'LEGACY_REF_MODE', change: 'removed' }],
      dependsOn: [],
    },
    {
      ...base,
      id: 'checkout#1432',
      service: 'checkout',
      seq: 1432,
      deployedAt: '2026-12-18T09:00:00Z',
      issueKeys: ['SAMPLE-2'],
      migrations: [
        {
          path: SAMPLE_DROP_MIGRATION_PATH,
          sql: '-- legacy_ref is replaced by legacy_ref_v2\nALTER TABLE orders DROP COLUMN legacy_ref;\n',
        },
      ],
      // Reader and writer shipped together, with no prepare phase.
      formats: { reads: [ORDER_V1, ORDER_V2], writes: [ORDER_V2] },
      flags: [{ key: 'new-checkout', state: 'on', guards: ['SAMPLE-2'] }],
      config: [],
      dependsOn: [],
    },
    {
      ...base,
      id: 'checkout#1433',
      service: 'checkout',
      seq: 1433,
      deployedAt: '2026-12-19T09:00:00Z',
      issueKeys: ['SAMPLE-3'],
      migrations: [], // CSS only
      formats: { reads: [ORDER_V1, ORDER_V2], writes: [ORDER_V2] },
      flags: [],
      config: [],
      dependsOn: [],
    },
    {
      ...base,
      id: 'billing#86',
      service: 'billing',
      seq: 86,
      deployedAt: '2026-12-15T15:00:00Z',
      issueKeys: ['SAMPLE-7'],
      migrations: [],
      // Prepare phase done right: the reader for invoice.v2 shipped before anything wrote it.
      formats: { reads: [INVOICE_V1, INVOICE_V2], writes: [INVOICE_V1] },
      flags: [],
      config: [],
      dependsOn: [],
    },
    {
      ...base,
      id: 'billing#87',
      service: 'billing',
      seq: 87,
      deployedAt: '2026-12-17T15:00:00Z',
      issueKeys: ['SAMPLE-7'],
      migrations: [
        {
          path: 'db/migrations/0017_invoice_total_v2.sql',
          sql: 'ALTER TABLE invoices ADD COLUMN total_v2 numeric NULL;\n',
        },
      ],
      formats: { reads: [INVOICE_V1, INVOICE_V2], writes: [INVOICE_V2] },
      flags: [],
      config: [],
      irreversibleOps: [
        {
          id: 'backfill-invoices',
          kind: 'data-backfill',
          description: 'Backfilled invoice.v2 totals for all open invoices',
          issueKey: 'SAMPLE-7',
        },
      ],
      dependsOn: [],
    },
    {
      ...base,
      id: 'billing#88',
      service: 'billing',
      seq: 88,
      deployedAt: '2026-12-18T14:00:00Z',
      issueKeys: ['SAMPLE-7'],
      migrations: [],
      formats: { reads: [INVOICE_V1, INVOICE_V2], writes: [INVOICE_V2] },
      flags: [],
      config: [],
      dependsOn: [{ deploymentId: 'checkout#1432', reason: 'reads legacy_ref_v2' }],
    },
  ];
}

/**
 * Returns a copy of `ledger` with placeholder issue keys replaced (issueKeys, flag guards, op issueKeys).
 * `binding` maps placeholder -> real key, e.g. {"SAMPLE-2": "UH-12"}. Unmapped keys are kept.
 */
export function bindSampleIssueKeys(ledger: Deployment[], binding: Record<string, string>): Deployment[] {
  const m = (k: string): string => (Object.prototype.hasOwnProperty.call(binding, k) ? binding[k]! : k);
  return ledger.map((d) => {
    const out: Deployment = {
      ...d,
      issueKeys: d.issueKeys.map(m),
      flags: d.flags.map((f) => ({ ...f, guards: f.guards.map(m) })),
    };
    if (d.irreversibleOps) {
      out.irreversibleOps = d.irreversibleOps.map((op) => (op.issueKey ? { ...op, issueKey: m(op.issueKey) } : { ...op }));
    }
    return out;
  });
}
