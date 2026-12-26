import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api', () => ({ api: {}, unwrap: vi.fn(), errorText: (e: unknown) => String(e) }));
vi.mock('@/lib/auth', () => ({ useCan: () => () => true }));

const { RouterServices } = await import('./router-services');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

const html = (o: Record<string, unknown> = {}) => {
  const client = new QueryClient();
  client.setQueryData(['nas', 'r1', 'services'], {
    hotspots: [
      {
        profile: 'hsp',
        servers: [
          { name: 'hs1', interface: 'ether3' },
          { name: 'hs2', interface: 'vlan20' },
        ],
        radius: false,
      },
      { profile: 'done', servers: [{ name: 'hs3', interface: 'ether4' }], radius: true },
    ],
    dhcpServers: [{ name: 'dhcp1', interface: 'ether5', radius: false }],
    canWrite: true,
    note: null,
    ...o,
  });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(RouterServices, { id: 'r1' })),
  );
};

describe('Hotspots and DHCP servers after "Add router"', () => {
  it('lists what was found; nothing is ticked by itself, a connected one is fixed', () => {
    const h = html();
    // Hotspots on one profile are one tick: the profile decides.
    expect(h).toContain('hs1 (ether3), hs2 (vlan20) · profile hsp');
    const boxes = h.match(/<input[^>]*>/g)!;
    expect(boxes).toHaveLength(3);
    expect(boxes.filter((b) => b.includes('checked'))).toHaveLength(1);
    expect(boxes[1]).toMatch(/disabled.*checked|checked.*disabled/);
    expect(h).toContain('Uses our Radius');
    expect(h).toMatch(/<button[^>]*disabled[^>]*>.*Connect ticked/);
  });

  it('a router the panel may only read offers commands; a router with neither shows nothing', () => {
    const h = html({ canWrite: false, note: 'This router uses the unencrypted api.' });
    expect(h).toContain('Get the commands');
    expect(h).toContain('unencrypted api');
    expect(html({ hotspots: [], dhcpServers: [] })).toBe('');
  });
});
