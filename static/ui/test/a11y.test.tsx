// Automated accessibility checks (axe-core) on every surface, in the states that matter.
// jsdom can't compute colour contrast; the fallback palette is checked in contrast.test.ts.
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { describe, expect, it } from 'vitest';
import { mountApp } from './fixtures';

async function violations() {
  const r = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

describe('axe', () => {
  it('project page: lanes + verdict card, table view, assumptions open', async () => {
    const user = userEvent.setup();
    await mountApp();
    const c = await screen.findByTestId('verdict-card');
    expect(await violations()).toEqual([]);
    await user.click(within(c).getByRole('button', { name: /Assumptions/ }));
    await user.click(screen.getByRole('button', { name: 'Table view' }));
    expect(await violations()).toEqual([]);
  });

  it('record deployment form with every row type open', async () => {
    const user = userEvent.setup();
    await mountApp();
    await user.click(await screen.findByRole('tab', { name: 'Record deployment' }));
    await user.click(within(screen.getByRole('group', { name: 'Database migrations' })).getByRole('radio', { name: 'Paste SQL files' }));
    await user.click(within(screen.getByRole('group', { name: 'Saved-record formats' })).getByRole('radio', { name: 'List formats' }));
    await user.click(within(screen.getByRole('group', { name: 'Config and environment variables' })).getByRole('radio', { name: 'List changes' }));
    for (const name of ['Add a flag', 'Add a dependency', 'Add a one-way operation']) await user.click(screen.getByRole('button', { name }));
    await user.click(screen.getByRole('button', { name: /^Record checkout/ }));
    expect(await violations()).toEqual([]);
  });

  it('CI setup and sample tabs, and the fresh-site empty state', async () => {
    const user = userEvent.setup();
    await mountApp();
    await user.click(await screen.findByRole('tab', { name: 'CI setup' }));
    expect(await violations()).toEqual([]);
    await user.click(screen.getByRole('tab', { name: 'Sample' }));
    await user.click(screen.getByRole('button', { name: 'Remove sample…' }));
    expect(await violations()).toEqual([]);
  });

  it('fresh site', async () => {
    await mountApp({ kind: 'project' }, 'fresh');
    await screen.findByTestId('empty-state');
    expect(await violations()).toEqual([]);
  });

  it('issue panel with card and decision preview', async () => {
    const user = userEvent.setup();
    await mountApp({ kind: 'issue', issueKey: 'PAY-202' });
    await screen.findByTestId('verdict-card');
    await user.click(screen.getByRole('button', { name: 'Preview comment' }));
    await screen.findByTestId('decision-preview');
    expect(await violations()).toEqual([]);
  });
});
