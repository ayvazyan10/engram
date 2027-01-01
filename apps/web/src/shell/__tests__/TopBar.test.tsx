import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import TopBar from '../TopBar.js';
import { compactCount } from '../icons.js';
import { parseHash, useRouteStore } from '../routeStore.js';
import { api } from '../../lib/api.js';
import { refreshServerStats, resetServerStats } from '../../lib/serverStats.js';

vi.mock('../../lib/api.js', () => ({ api: { stats: vi.fn(), search: vi.fn() }, ApiError: class ApiError extends Error {} }));

const props = { phone: false, menuOpen: false, onMenu: vi.fn(), waiting: 0, onStore: vi.fn() };
const at = (hash: string) => act(() => useRouteStore.setState({ route: parseHash(hash) }));

beforeEach(async () => {
  at('#/');
  resetServerStats();
  vi.mocked(api.stats).mockResolvedValue({
    total: 3, byType: {}, bySource: {},
    byNamespace: [{ namespace: null, count: 1 }, { namespace: '/code/api', count: 2 }],
  });
  await refreshServerStats();
});

describe('TopBar', () => {
  it('leads home, to Settings and to the store dialog from every screen', () => {
    const onStore = vi.fn();
    render(<TopBar {...props} onStore={onStore} />);
    expect(screen.getByRole('link', { name: 'Engram, the map' })).toHaveAttribute('href', '#/');
    fireEvent.click(screen.getByRole('button', { name: 'Store a memory' }));
    expect(onStore).toHaveBeenCalled();
    const settings = screen.getByRole('link', { name: 'Settings' });
    expect(settings).not.toHaveAttribute('aria-current');
    at('#/welcome');
    expect(settings).toHaveAttribute('aria-current', 'page');
  });

  it('offers the project where a screen can show one', () => {
    render(<TopBar {...props} />);
    for (const [hash, offered] of [['#/', true], ['#/review', true], ['#/timeline', true], ['#/insights', false], ['#/code', false], ['#/settings', false]] as const) {
      at(hash);
      expect(screen.queryByRole('button', { name: /^Project:/ }) !== null, hash).toBe(offered);
    }
  });

  it('opens the tree on a phone, and says there what waits', () => {
    const onMenu = vi.fn();
    const { rerender } = render(<TopBar {...props} phone onMenu={onMenu} waiting={1498} />);
    const tree = screen.getByRole('button', { name: /All projects/ });
    expect(tree).toHaveTextContent('1.5k');
    expect(tree).toHaveAccessibleName(/1,498 waiting in Review/);
    expect(tree).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(tree);
    expect(onMenu).toHaveBeenCalled();
    rerender(<TopBar {...props} phone menuOpen />);
    expect(screen.getByRole('button', { name: 'All projects' })).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('compactCount', () => {
  it('fits a count in a badge', () => {
    expect(compactCount(7)).toBe('7');
    expect(compactCount(999)).toBe('999');
    expect(compactCount(1000)).toBe('1k');
    expect(compactCount(1498)).toBe('1.5k');
    expect(compactCount(23456)).toBe('23k');
  });
});
