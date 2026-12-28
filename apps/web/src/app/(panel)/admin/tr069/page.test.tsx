// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

let allowed: string[] = [];
vi.mock('@/lib/auth', () => ({ useCan: () => (p: string) => allowed.includes(p) }));

const { default: Tr069Page } = await import('./page');

afterEach(cleanup);

describe('TR-069 page', () => {
  it('shows the demo in a frame that may only run scripts', () => {
    allowed = ['nas.read'];
    render(<Tr069Page />);
    expect(screen.getByRole('heading', { name: 'TR-069' })).toBeTruthy();
    expect(screen.getByText('Demo data')).toBeTruthy();
    const frame = screen.getByTitle('TR-069 demo');
    expect(frame.getAttribute('src')).toBe('/tr069-demo/index.html');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('loading')).toBe('lazy');
    const live = screen.getByRole('link', { name: /Open live TR-069/ });
    expect(live.getAttribute('href')).toBe('https://tr069-api.thediv.in/');
    expect(live.getAttribute('target')).toBe('_blank');
  });

  it('shows a skeleton until the demo has loaded', () => {
    allowed = ['nas.read'];
    const { container } = render(<Tr069Page />);
    expect(container.querySelector('.animate-shimmer')).toBeTruthy();
    fireEvent.load(screen.getByTitle('TR-069 demo'));
    expect(container.querySelector('.animate-shimmer')).toBeNull();
  });

  it('shows nothing of it without nas.read', () => {
    allowed = ['subscribers.read'];
    render(<Tr069Page />);
    expect(screen.getByRole('alert').textContent).toContain('Your role does not allow this.');
    expect(screen.queryByTitle('TR-069 demo')).toBeNull();
    expect(screen.queryByRole('link', { name: /Open live TR-069/ })).toBeNull();
  });
});
