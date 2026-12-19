import { describe, expect, it, vi } from 'vitest';
import { NETWORK_BLOCKS, isNetworkBlock, networkGrid, setBlock } from './my-network';

vi.mock('@/lib/api', () => ({ api: {}, unwrap: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
const { isResellerWidget, nextLayout } = await import('@/components/dashboard-config');

/** What the reseller dashboard's Customise dialog owns (page.tsx). */
const owns = (id: string) => isResellerWidget(id) && !isNetworkBlock(id);

describe('My network blocks', () => {
  it('all three on by default (nothing saved hidden)', () => {
    const hidden = new Set<string>();
    expect(NETWORK_BLOCKS.map((b) => b.label)).toEqual(['Customers online', 'Logins', 'Live log']);
    expect(NETWORK_BLOCKS.every((b) => !hidden.has(b.id))).toBe(true);
  });

  it('a toggle rewrites the whole saved list and keeps everything else', () => {
    const off = setBlock(['r-wallet', 'stat-total'], 'r-net-log', false);
    expect([...off].sort()).toEqual(['r-net-log', 'r-wallet', 'stat-total']);
    expect([...setBlock(off, 'r-net-log', true)].sort()).toEqual(['r-wallet', 'stat-total']);
    expect(setBlock(off, 'r-net-log', false)).toHaveLength(3);
  });

  it("survives a save of the dashboard's Customise dialog (stays hidden after reload)", () => {
    const saved = { hidden: new Set(['r-net-log', 'r-wallet']), order: ['r-network'] };
    // The dialog's draft knows only dashboard widgets; it switched the wallet back on.
    const draft = { hidden: new Set<string>(), order: ['r-network', 'r-wallet'] };
    expect(nextLayout(saved, draft, owns).hidden).toEqual(['r-net-log']);
    // Before this change the dialog owned every r- id and dropped the block choice.
    expect(nextLayout(saved, draft, isResellerWidget).hidden).toEqual([]);
  });

  it('remaining blocks fill the row; all off leaves one cell for the empty state', () => {
    expect(networkGrid(true, 2)).toBe('lg:grid-cols-[220px_minmax(0,1fr)_minmax(0,360px)]');
    expect(networkGrid(true, 1)).toBe('lg:grid-cols-[220px_minmax(0,1fr)]');
    expect(networkGrid(false, 2)).toBe('lg:grid-cols-2');
    expect(networkGrid(false, 1)).toBe('');
  });

  it('ids fit the preferences store (widget ids: a-z, 0-9, -, at most 40)', () => {
    for (const b of NETWORK_BLOCKS) expect(b.id).toMatch(/^[a-z0-9-]{1,40}$/);
  });
});
