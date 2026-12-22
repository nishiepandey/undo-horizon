import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PostDecisionData } from '../src/api';
import { Lanes } from '../src/components/Lanes';
import { RecordDecision } from '../src/components/RecordDecision';
import { VerdictCard } from '../src/components/VerdictCard';
import { computeHorizons } from '../src/surfaces/draft';
import { IssuePanel } from '../src/surfaces/IssuePanel';
import { ProjectPage } from '../src/surfaces/ProjectPage';
import { assessed, ctx, engine, errp, fakeApi, makeHost, okp, renderWithHost, sample } from './fixtures';

describe('verdict card', () => {
  it('shows verdict, reasons with evidence, owner chip, paths safest first, limits and digest', async () => {
    const data = await assessed('checkout#1432', { issues: { 'SAMPLE-2': { sample: true } } });
    renderWithHost(<VerdictCard data={data} revision={4} />, makeHost(fakeApi()));
    const card = screen.getByTestId('verdict-card');
    expect(within(card).getByRole('heading', { name: 'If you undo checkout #1432' })).toBeTruthy();
    expect(card.querySelector('.uh-card__verdict .uh-verdict')!.textContent).toBe('✕UNSAFE');
    expect(within(card).getByText(/0042_drop_legacy_ref\.sql:2/)).toBeTruthy();
    expect(within(card).getByText(/^ALTER TABLE orders DROP COLUMN legacy_ref;?$/)).toBeTruthy();
    expect(within(card).getAllByText(/billing ?#88 relies on checkout ?#1432/).length).toBeGreaterThan(0);
    expect(within(card).getAllByText('sample').length).toBeGreaterThan(0);
    const paths = card.querySelectorAll('.uh-paths > li');
    expect(paths[paths.length - 1]!.textContent).toMatch(/Fix forward/);
    expect(within(card).getByText(/Missing evidence gives UNKNOWN, never SAFE/)).toBeTruthy();
    expect(within(card).getByText(/deploy list revision 4/)).toBeTruthy();
    // ARIA live: verdict announced politely.
    const live = card.querySelector('[role="status"][aria-live="polite"]')!;
    expect(live.textContent).toMatch(/^Undo checkout #1432: UNSAFE\. \d reasons\.$/);
  });

  it('notes hidden issues without naming them, and says the verdict is unaffected', async () => {
    const data = await assessed('checkout#1432', { issues: { 'SAMPLE-7': { hidden: true } }, hiddenCount: 1 });
    renderWithHost(<VerdictCard data={data} />, makeHost(fakeApi()));
    expect(screen.getByTestId('hidden-note').textContent).toBe('ⓘ 1 linked issue is hidden by your Jira permissions. The verdict is unaffected.');
    expect(screen.getAllByText(/An owner issue you don’t have access to/).length).toBeGreaterThan(0);
    expect(screen.queryByText('SAMPLE-7')).toBeNull();
  });

  it('a SAFE card with no reasons says so plainly', async () => {
    renderWithHost(<VerdictCard data={await assessed('checkout#1433')} />, makeHost(fakeApi()));
    expect(screen.getByText('Nothing recorded since #1432 blocks this rollback.')).toBeTruthy();
  });
});

describe('deploy lanes keyboard', () => {
  it('is a roving-tabindex listbox: one tab stop, arrows move, Enter selects', async () => {
    const ledger = await sample();
    const horizons = computeHorizons(await engine(), ledger);
    const onSelect = vi.fn();
    renderWithHost(<Lanes deployments={ledger} horizons={horizons} selectedId="checkout#1432" onSelect={onSelect} />, makeHost(fakeApi()));
    const box = screen.getByRole('listbox', { name: /^checkout deploys/ });
    const opts = within(box).getAllByRole('option');
    expect(opts.map((o) => o.getAttribute('tabindex'))).toEqual(['-1', '-1', '-1', '-1', '0', '-1']);
    expect(opts[4]!.getAttribute('aria-selected')).toBe('true');
    expect(opts[4]!.getAttribute('aria-label')).toMatch(/^checkout #1432, deployed .* UTC\. Undo: UNSAFE\. Furthest safe rollback target/);
    act(() => opts[4]!.focus());
    fireEvent.keyDown(opts[4]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(opts[5]);
    expect(opts[5]!.getAttribute('tabindex')).toBe('0');
    fireEvent.keyDown(opts[5]!, { key: 'Home' });
    expect(document.activeElement).toBe(opts[0]);
    fireEvent.keyDown(opts[0]!, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'checkout#1428' }));
    fireEvent.keyDown(opts[0]!, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(opts[0]);
  });
});

describe('record decision', () => {
  async function setup(post: ReturnType<typeof vi.fn>) {
    const data = await assessed('checkout#1432');
    const api = fakeApi({
      previewDecision: vi.fn(() => okp({ issueKey: 'PAY-101', issueUpdated: '2026-12-21T10:00:00+00:00', digest: data.assessment.digest, verdict: data.assessment.verdict, text: 'Rollback decision: Fix forward' })),
      postDecision: post as never,
    });
    const onStale = vi.fn();
    renderWithHost(<RecordDecision issueKey="PAY-101" source="sample" data={data} onStaleAssessment={onStale} />, makeHost(api, { kind: 'issue', issueKey: 'PAY-101' }));
    return { api, onStale, data };
  }

  it('preview → post; a double click posts once with one request key', async () => {
    const user = userEvent.setup();
    let resolve!: (v: unknown) => void;
    const post = vi.fn(() => new Promise((r) => (resolve = r)));
    const { api } = await setup(post);
    await user.click(screen.getByRole('radio', { name: /Fix forward/ }));
    await user.click(screen.getByRole('button', { name: 'Preview comment' }));
    expect(screen.getByTestId('decision-preview').textContent).toBe('Rollback decision: Fix forward');
    const btn = screen.getByRole('button', { name: 'Post to PAY-101' });
    await user.dblClick(btn);
    fireEvent.click(btn);
    expect(post).toHaveBeenCalledTimes(1);
    const arg = (post.mock.calls[0] as unknown[])[0] as { requestKey: string; issueUpdated: string; choice: { path: string } };
    expect(arg.requestKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(arg.issueUpdated).toBe('2026-12-21T10:00:00+00:00');
    expect(arg.choice.path).toBe('fix-forward');
    expect(api.previewDecision).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ ok: true, data: { issueKey: 'PAY-101', commentId: '1', digest: 'd', duplicate: false } satisfies PostDecisionData }));
    expect((await screen.findByTestId('decision-posted')).textContent).toMatch(/Posted to PAY-101 as a comment from you/);
  });

  it('a retried post reuses the request key and the server’s duplicate answer is shown', async () => {
    const user = userEvent.setup();
    const post = vi
      .fn()
      .mockImplementationOnce(() => errp('NETWORK', 'offline'))
      .mockImplementationOnce(() => okp({ issueKey: 'PAY-101', commentId: '7', digest: 'd', duplicate: true }));
    await setup(post);
    await user.click(screen.getByRole('button', { name: 'Preview comment' }));
    await user.click(screen.getByRole('button', { name: 'Post to PAY-101' }));
    expect((await screen.findByTestId('decision-error')).textContent).toMatch(/Trying again is safe: it can’t post twice/);
    await user.click(screen.getByRole('button', { name: 'Post to PAY-101' }));
    expect(post.mock.calls[0]![0].requestKey).toBe(post.mock.calls[1]![0].requestKey);
    expect((await screen.findByTestId('decision-posted')).textContent).toMatch(/Already posted to PAY-101\. No second comment was added\./);
  });

  it('a stale issue refuses the post and offers to refresh the preview', async () => {
    const user = userEvent.setup();
    await setup(vi.fn(() => errp('STALE_ISSUE')));
    await user.click(screen.getByRole('button', { name: 'Preview comment' }));
    await user.click(screen.getByRole('button', { name: 'Post to PAY-101' }));
    const e = await screen.findByTestId('decision-error');
    expect(e.textContent).toMatch(/PAY-101 changed after your preview\..*nothing was posted/);
    expect(within(e).getByRole('button', { name: 'Refresh preview' })).toBeTruthy();
  });

  it('a stale assessment refuses the post and reloads the verdict', async () => {
    const user = userEvent.setup();
    const { onStale } = await setup(vi.fn(() => errp('STALE_ASSESSMENT')));
    await user.click(screen.getByRole('button', { name: 'Preview comment' }));
    await user.click(screen.getByRole('button', { name: 'Post to PAY-101' }));
    expect((await screen.findByTestId('decision-error')).textContent).toMatch(/The verdict changed after your preview/);
    expect(onStale).toHaveBeenCalled();
  });
});

describe('page states', () => {
  it('keeps the h1 for screen readers only (Jira shows the title)', async () => {
    renderWithHost(<ProjectPage />, makeHost(fakeApi()));
    const h1 = await screen.findByRole('heading', { level: 1, name: 'Undo Horizon' });
    expect(h1.className).toBe('hs-sr-only');
  });

  it('fresh project: empty state with sample, record and CI actions, and what the sample creates', async () => {
    renderWithHost(<ProjectPage />, makeHost(fakeApi()));
    const empty = await screen.findByTestId('empty-state');
    expect(within(empty).getByRole('heading', { name: 'No deployments recorded for PAY yet' })).toBeTruthy();
    for (const name of ['Try the sample', 'Record a deployment', 'Connect CI']) expect(within(empty).getByRole('button', { name })).toBeTruthy();
    expect(within(empty).getByText(/labelled/)).toBeTruthy();
  });

  it('shows the stale-revision banner when the server computed from a newer deploy list', async () => {
    const ledger = await sample();
    const data = await assessed('checkout#1432', { revision: 6 });
    const api = fakeApi({
      getContext: vi.fn(() => okp({ ...ctx, ledgerCount: ledger.length })),
      listDeployments: vi.fn(() => okp({ revision: 5, deployments: ledger })),
      assess: vi.fn(() => okp(data)),
    });
    renderWithHost(<ProjectPage />, makeHost(api));
    const banner = await screen.findByTestId('stale-banner');
    expect(banner.textContent).toMatch(/The deploy list changed \(revision 5 → 6\)/);
    await userEvent.setup().click(within(banner).getByRole('button', { name: 'Reload deploys' }));
    await waitFor(() => expect((api.listDeployments as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1));
  });

  it('issue panel with no deploys for the issue: says so and offers any deploy', async () => {
    const ledger = await sample();
    const api = fakeApi({ getContext: vi.fn(() => okp({ ...ctx, ledgerCount: ledger.length })), listDeployments: vi.fn(() => okp({ revision: 1, deployments: ledger })) });
    renderWithHost(<IssuePanel issueKey="PAY-999" />, makeHost(api, { kind: 'issue', issueKey: 'PAY-999' }));
    expect((await screen.findByTestId('issue-empty')).textContent).toMatch(/No recorded deploy shipped PAY-999\./);
    expect(screen.getByRole('combobox', { name: 'Check another deploy' })).toBeTruthy();
  });

  it('issue panel on a project with no deploys at all', async () => {
    renderWithHost(<IssuePanel issueKey="PAY-1" />, makeHost(fakeApi(), { kind: 'issue', issueKey: 'PAY-1' }));
    expect(await screen.findByText(/No deploys are recorded in this project yet/)).toBeTruthy();
  });
});
