import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SearchBar from '../SearchBar.js';
import { parseHash, useRouteStore } from '../../../shell/routeStore.js';
import { useMemoryStore } from '../../../store/memoryStore.js';

vi.mock('../../../lib/api.js', () => ({ api: { search: vi.fn() }, ApiError: class ApiError extends Error {} }));

const field = () => screen.getByLabelText('Search memories');

beforeEach(() => useMemoryStore.setState({ searchQuery: '', searchResults: [], weakerResults: [] }));

describe('SearchBar in the window', () => {
  it.each(['#/review/duplicates', '#/?view=river&m=a'])('shows the map, where the results are, once words are typed over %s', (hash) => {
    useRouteStore.getState().navigate(hash);
    render(<SearchBar />);
    fireEvent.focus(field());
    expect(window.location.hash).toBe(hash);
    fireEvent.change(field(), { target: { value: 's' } });
    const { name, params } = useRouteStore.getState().route;
    expect(name).toBe('map');
    expect(params.view).toBeUndefined();
  });

  it('takes the words to Recall with Ask', () => {
    useRouteStore.setState({ route: parseHash('#/') });
    render(<SearchBar />);
    expect(screen.getByRole('link', { name: 'Ask' })).toHaveAttribute('href', '#/recall');
    fireEvent.change(field(), { target: { value: ' is sync encrypted ' } });
    expect(screen.getByRole('link', { name: 'Ask' })).toHaveAttribute('href', '#/recall?q=is+sync+encrypted');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(field()).toHaveValue('');
    expect(field()).toHaveFocus();
  });
});
