// Whole-app journeys against the dev-harness backend (engine-backed, simulated Jira): the film's proof take
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { emptyDraft, toDeployment, validateDraft } from '../src/surfaces/draft';
import { curlFor } from '../src/surfaces/CiSetup';
import { engine, mountApp, sample } from './fixtures';

const card = () => screen.findByTestId('verdict-card');
const verdictOf = (c: HTMLElement) => c.querySelector('.uh-card__verdict .uh-verdict')!.textContent;

/** Counts clicks so the film's ≤3-click budget is enforced by the test. */
function counter(user: ReturnType<typeof userEvent.setup>) {
  let n = 0;
  return {
    click: async (el: Element) => {
      n++;
      await user.click(el);
    },
    get n() {
      return n;
    },
  };
}

describe('film proof take, from the verdict card', () => {
  it('opens on the sample with checkout #1432 UNSAFE and the closed-horizon badge (0 clicks)', async () => {
    await mountApp();
    const c = await card();
    expect(within(c).getByRole('heading', { name: 'If you undo checkout #1432' })).toBeTruthy();
    expect(verdictOf(c)).toBe('✕UNSAFE');
    expect(screen.getByTestId('horizon-checkout').textContent).toMatch(/Safe back to #1432 · closed by #1432 \(/);
    expect(screen.getByTestId('sample-banner')).toBeTruthy();
  });

  it('replaces the DROP in 0042 with a nullable ADD COLUMN in 2 clicks: the schema reason goes, the digest changes', async () => {
    const user = userEvent.setup();
    const k = counter(user);
    await mountApp();
    const before = await card();
    const digest0 = before.querySelector('.uh-card__digest code')!.textContent;
    expect(within(before).getAllByText(/drops column orders\.legacy_ref/).length).toBeGreaterThan(0);
    await k.click(within(before).getByRole('button', { name: /Edit this SQL in db\/migrations\/0042_drop_legacy_ref\.sql/ }));
    const sql = screen.getByRole('textbox', { name: 'File 1 SQL' }) as HTMLTextAreaElement;
    expect(document.activeElement).toBe(sql);
    await user.clear(sql);
    await user.type(sql, 'ALTER TABLE orders ADD COLUMN refund_hint text NULL;');
    // The live preview shows the schema reason going away before saving.
    await waitFor(() => expect(document.querySelector('.uh-preview__gone')?.textContent).toMatch(/drops column orders\.legacy_ref/));
    await k.click(screen.getByRole('button', { name: 'Save checkout #1432' }));
    await waitFor(async () => expect((await card()).querySelector('.uh-card__digest code')!.textContent).not.toBe(digest0));
    const after = await card();
    expect(within(after).queryByText(/drops column orders\.legacy_ref/)).toBeNull();
    expect(within(after).getAllByText(/billing ?#88 relies on checkout ?#1432/).length).toBeGreaterThan(0);
    expect(k.n).toBeLessThanOrEqual(3);
  });

  it('records #1434 with migrations “Not known” in 3 clicks: UNKNOWN, never SAFE', async () => {
    const user = userEvent.setup();
    const k = counter(user);
    await mountApp();
    await k.click(within(await card()).getByRole('button', { name: 'Record next checkout deploy' }));
    expect((screen.getByRole('textbox', { name: 'Deploy number' }) as HTMLInputElement).value).toBe('1434');
    const mig = screen.getByRole('group', { name: 'Database migrations' });
    await k.click(within(mig).getByRole('radio', { name: 'Not known (evidence unavailable)' }));
    await waitFor(() => expect(document.querySelector('.uh-preview__line .uh-verdict')?.textContent).toBe('?UNKNOWN'));
    await k.click(screen.getByRole('button', { name: 'Record checkout #1434' }));
    const c = await screen.findByRole('heading', { name: 'If you undo checkout #1434' });
    const theCard = c.closest('[data-testid="verdict-card"]') as HTMLElement;
    expect(verdictOf(theCard)).toBe('?UNKNOWN');
    expect(within(theCard).getAllByText(/checkout ?#1434/).length).toBeGreaterThan(0);
    expect(k.n).toBe(3);
    expect(await screen.findByText('Recorded checkout #1434.')).toBeTruthy();
  });
});

describe('record deployment validation', () => {
  it('shows engine validation inline and blocks save, with an error summary', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp();
    await user.click(await screen.findByRole('tab', { name: 'Record deployment' }));
    const svc = screen.getByRole('combobox', { name: 'Service' });
    await user.clear(svc);
    await user.type(svc, 'Checkout!');
    await user.tab();
    expect(document.getElementById(svc.getAttribute('aria-describedby')!)!.textContent).toMatch(/lowercase/i);
    expect(svc.getAttribute('aria-invalid')).toBe('true');
    await user.clear(svc);
    await user.type(svc, 'checkout');
    const seq = screen.getByRole('textbox', { name: 'Deploy number' });
    await user.clear(seq);
    await user.type(seq, '1433');
    await user.tab();
    expect(screen.getByText(/checkout#1433 is already recorded\. The next free number for checkout is 1434\./)).toBeTruthy();
    const issues = screen.getByRole('textbox', { name: 'Jira issues shipped' });
    await user.type(issues, 'nope');
    const calls = backend.calls.length;
    await user.click(screen.getByRole('button', { name: 'Record checkout #1433' }));
    expect(screen.getByRole('alert').textContent).toMatch(/Fix 2 fields before saving/);
    expect(backend.calls.slice(calls).some((c) => c.name === 'upsertDeployment')).toBe(false);
  });

  it('three states for migrations, formats and config map to [], entries and null', async () => {
    const e = await engine();
    const ledger = await sample();
    const d = emptyDraft(ledger, new Date('2026-12-21T09:00:00Z'), 'checkout');
    expect(toDeployment(d, 'ledger').migrations).toEqual([]);
    expect(toDeployment({ ...d, migrationsMode: 'missing' }, 'ledger').migrations).toBeNull();
    expect(toDeployment({ ...d, formatsMode: 'missing' }, 'ledger').formats).toBeNull();
    expect(toDeployment({ ...d, formatsMode: 'none' }, 'ledger').formats).toEqual({ reads: [], writes: [] });
    expect(toDeployment({ ...d, configMode: 'missing' }, 'ledger').config).toBeNull();
    expect(toDeployment({ ...d, configMode: 'none' }, 'ledger').config).toEqual([]);
    expect(validateDraft(e, d, ledger, 'ledger')).toEqual([]);
    expect(validateDraft(e, { ...d, migrationsMode: 'sql', migrations: [] }, ledger, 'ledger')[0]!.message).toMatch(/Add at least one file/);
    const body = curlFor('https://x.invalid/hook?project=PAY', toDeployment({ ...d, migrationsMode: 'missing' }, 'ledger'));
    expect(body).toContain('"migrations": null');
    expect(body).toContain('$UNDO_HORIZON_TOKEN');
    expect(body).not.toContain('"source"');
  });

  it('a conflicting save shows the stale banner and keeps the form', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp();
    await user.click(within(await card()).getByRole('button', { name: 'Record next checkout deploy' }));
    backend.faults.staleNext = true;
    await user.click(screen.getByRole('button', { name: 'Record checkout #1434' }));
    expect((await screen.findByTestId('stale-banner')).textContent).toMatch(/The deploy list changed/);
    expect(screen.getByRole('button', { name: 'Record checkout #1434' })).toBeTruthy();
  });
});

describe('source switch, sample tab, CI tab', () => {
  it('switches between the project deploys and the sample', async () => {
    const user = userEvent.setup();
    await mountApp();
    await card();
    await user.click(screen.getByRole('radio', { name: 'PAY deploys (0)' }));
    expect(await screen.findByTestId('empty-state')).toBeTruthy();
    expect(screen.queryByTestId('sample-banner')).toBeNull();
    await user.click(screen.getByRole('radio', { name: 'Sample (9)' }));
    expect(await card()).toBeTruthy();
  });

  it('creates the sample only after an explicit confirm that lists what is created', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp({ kind: 'project' }, 'fresh');
    await user.click(await screen.findByRole('button', { name: 'Try the sample' }));
    expect(screen.getByText(/Checkout: retire orders\.legacy_ref/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create sample…' }));
    expect(backend.calls.some((c) => c.name === 'createSample')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Create sample' }));
    const c = await card();
    expect(verdictOf(c)).toBe('✕UNSAFE');
    expect(within(c).getAllByRole('button', { name: /^PAY-20\d$/ }).length).toBeGreaterThan(0);
  });

  it('CI tab: admin rotates a token shown once; non-admins are told who can', async () => {
    const user = userEvent.setup();
    await mountApp();
    await user.click(await screen.findByRole('tab', { name: 'CI setup' }));
    expect(screen.getByTestId('ci-url').textContent).toContain('project=PAY');
    await user.click(screen.getByRole('button', { name: 'Create token…' }));
    await user.click(screen.getByRole('button', { name: 'Create token' }));
    expect((await screen.findByTestId('ci-token')).textContent).toMatch(/shown only once/);
    expect(screen.getByTestId('ci-curl').textContent).toContain('Authorization: Bearer $UNDO_HORIZON_TOKEN');
  });
});

describe('issue panel', () => {
  it('lists deploys that shipped the issue, shows the card, previews and posts exactly one comment', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp({ kind: 'issue', issueKey: 'PAY-202' });
    const list = await screen.findByRole('list', { name: 'Deploys that shipped PAY-202' });
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual([expect.stringMatching(/^checkout #1432✕UNSAFE/), expect.stringMatching(/^checkout #1431✕UNSAFE/)]);
    expect(verdictOf(await card())).toBe('✕UNSAFE');
    await user.click(screen.getByRole('radio', { name: /Partial: roll back only to #1432/ }));
    await user.click(screen.getByRole('button', { name: 'Preview comment' }));
    expect((await screen.findByTestId('decision-preview')).textContent).toMatch(/^Rollback decision: Partial: roll back only to #1432/);
    const post = screen.getByRole('button', { name: 'Post to PAY-202' });
    await user.dblClick(post);
    expect(await screen.findByTestId('decision-posted')).toBeTruthy();
    expect(backend.comments('PAY-202')).toHaveLength(1);
  });

  it('refuses to post when the issue changed after the preview', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp({ kind: 'issue', issueKey: 'PAY-202' });
    await card();
    await user.click(screen.getByRole('button', { name: 'Preview comment' }));
    await screen.findByTestId('decision-preview');
    backend.touchIssue('PAY-202');
    await user.click(screen.getByRole('button', { name: 'Post to PAY-202' }));
    expect((await screen.findByTestId('decision-error')).textContent).toMatch(/PAY-202 changed after your preview/);
    expect(backend.comments('PAY-202')).toHaveLength(0);
  });
});

describe('own saves never look like someone else’s', () => {
  async function editAndSave(user: ReturnType<typeof userEvent.setup>) {
    await user.click(within(await card()).getByRole('button', { name: /Edit this SQL in db\/migrations\/0042_drop_legacy_ref\.sql/ }));
    const sql = screen.getByRole('textbox', { name: 'File 1 SQL' });
    await user.clear(sql);
    await user.type(sql, 'ALTER TABLE orders ADD COLUMN refund_hint text NULL;');
    await user.click(screen.getByRole('button', { name: 'Save checkout #1432' }));
  }

  it('a lagging read after my own save is ignored and refetched once; no stale banner', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp();
    await card();
    backend.faults.lagReads = 1;
    const reads = () => backend.calls.filter((c) => c.name === 'listDeployments').length;
    const before = reads();
    await editAndSave(user);
    await waitFor(async () => expect(within(await card()).queryByText(/drops column orders\.legacy_ref/)).toBeNull(), { timeout: 3000 });
    expect(reads() - before).toBe(2); // the lagging read, then one retry
    expect(screen.queryByTestId('stale-banner')).toBeNull();
  });

  it('an assessment computed from an older revision than mine (the reported 2 → 1) is retried, not flagged', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp();
    await card();
    backend.faults.writeReturnsHead = true;
    backend.faults.lagAssess = 1;
    const assesses = () => backend.calls.filter((c) => c.name === 'assess').length;
    const before = assesses();
    await editAndSave(user);
    await waitFor(async () => expect(within(await card()).queryByText(/drops column orders\.legacy_ref/)).toBeNull(), { timeout: 3000 });
    expect(assesses() - before).toBe(2);
    expect(screen.queryByTestId('stale-banner')).toBeNull();
  });

  it('adopts the head returned by the write (new shape) without refetching; no stale banner', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp();
    await card();
    backend.faults.writeReturnsHead = true;
    const before = backend.calls.filter((c) => c.name === 'listDeployments').length;
    await editAndSave(user);
    await waitFor(async () => expect(within(await card()).queryByText(/drops column orders\.legacy_ref/)).toBeNull());
    expect(backend.calls.filter((c) => c.name === 'listDeployments').length).toBe(before);
    expect(screen.queryByTestId('stale-banner')).toBeNull();
  });

  it('someone else’s save (a higher revision I did not write) still shows the banner', async () => {
    const user = userEvent.setup();
    const { backend } = await mountApp();
    await card();
    backend.otherUserEdit('sample');
    await user.click(screen.getByTestId('chip-checkout#1433'));
    expect((await screen.findByTestId('stale-banner')).textContent).toMatch(/revision \d+ → \d+/);
  });
});
