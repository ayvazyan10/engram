import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SearchBar from '../SearchBar.js';
import { parseHash, useRouteStore } from '../../../shell/routeStore.js';
import { useMemoryStore } from '../../../store/memoryStore.js';
import { api } from '../../../lib/api.js';

vi.mock('../../../lib/api.js', () => ({ api: { search: vi.fn(), explainRecall: vi.fn() }, ApiError: class ApiError extends Error {} }));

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

  it('holds the question while an answer is shown: Enter asks it as it was changed, again when it was not', () => {
    useRouteStore.getState().navigate('#/recall?q=deploy');
    vi.mocked(api.explainRecall).mockReturnValue(new Promise(() => {}));
    render(<SearchBar />);
    expect(field()).toHaveValue('deploy');
    fireEvent.change(field(), { target: { value: ' encryption ' } });
    expect(useRouteStore.getState().route.params.q).toBe('deploy');
    expect(screen.getByRole('button', { name: 'Ask' })).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(window.location.hash).toBe('#/recall?q=encryption');
    expect(field()).toHaveValue('encryption');
    expect(api.search).not.toHaveBeenCalled();
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(api.explainRecall).toHaveBeenCalledWith('encryption', 2000, undefined);
  });

  it('leaves the answer for the whole map with Escape or its button, and gives a search back to Back', async () => {
    useRouteStore.getState().navigate('#/?m=a');
    useMemoryStore.setState({ searchQuery: 'deploy' });
    render(<SearchBar />);
    act(() => useRouteStore.getState().navigate('#/recall?q=why'));
    expect(field()).toHaveValue('why');
    act(() => useRouteStore.getState().navigate('#/'));
    expect(field()).toHaveValue('deploy');
    act(() => useRouteStore.getState().navigate('#/recall?q=why'));
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    expect(window.location.hash).toBe('#/');
    expect(field()).toHaveValue('');
    act(() => useRouteStore.getState().navigate('#/recall'));
    await waitFor(() => expect(field()).toHaveFocus());
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(useRouteStore.getState().route.name).toBe('map');
  });
});
