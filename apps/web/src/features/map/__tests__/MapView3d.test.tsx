import { useEffect, useImperativeHandle, type Ref } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRouteStore } from '../../../shell/routeStore.js';
import { useMemoryStore, type MemoryRecord } from '../../../store/memoryStore.js';
import { useNeuralStore } from '../../../store/neuralStore.js';
import { api } from '../../../lib/api.js';
import { useDays } from '../../days/daysStore.js';
import { useRecall } from '../../recall/recallStore.js';
import { buildModel } from '../lib/model.js';
import { useMapStore } from '../mapStore.js';
import MapView from '../MapView.js';
import { NOW, payload } from './payload.js';

/** jsdom has no WebGL: a stand-in says that the 3D picture is drawn, and hands over the pointer. */
vi.stubGlobal('WebGL2RenderingContext', class {});
interface Picture {
  onReady: () => void;
  onPick: (i: number) => void;
  onHover: (i: number, at: [number, number] | null) => void;
  ref?: Ref<unknown>;
}
let picture: Picture;
vi.mock('../relief/ReliefMap.js', () => ({
  default: function Drawn(props: Picture) {
    picture = props;
    const { onReady } = props;
    useImperativeHandle(props.ref, () => ({ zoomBy: vi.fn(), fit: vi.fn(), reveal: vi.fn(), showRegion: vi.fn() }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(onReady, []);
    return null;
  },
}));
vi.mock('../../../lib/api.js', () => ({
  api: {
    getMap: vi.fn(),
    getGraphEdges: vi.fn(),
    getGraph: vi.fn().mockRejectedValue(new Error('not stubbed')),
    getDecayPolicy: vi.fn().mockResolvedValue({ halfLifeDays: 7, archiveThreshold: 0.05 }),
  },
  ApiError: class ApiError extends Error {},
}));

const area = { left: 0, top: 0, right: 1000, bottom: 800 };
const opened = () => useNeuralStore.getState().selectedNeuronId;
const record = (id: string): MemoryRecord => ({ id, type: 'semantic', content: `Memory ${id}`, summary: null, importance: 0.5, source: null, concept: null, tags: '[]', createdAt: '2026-10-18T00:00:00.000Z' });

beforeEach(() => {
  vi.mocked(api.getGraphEdges).mockResolvedValue({ total: 0, stored: 0, matching: 0, returned: 0, truncated: false, minStrength: 0, limit: 20000, edges: [] });
  const p = payload();
  useMapStore.setState({ status: 'ready', error: null, payload: p, model: buildModel(p), scopeKey: '*', lens: 'meaning', regionId: null, focusId: null, hoverId: null, edges: null, faults: null, path: null, road: null });
  useMemoryStore.setState({ records: [], searchQuery: '', searchScope: undefined, searchResults: [], weakerResults: [], projectFilter: undefined, hiddenIds: new Set() });
  useNeuralStore.setState({ selectedNeuronId: null });
  useDays.setState({ span: null });
  useRecall.setState({ marks: null });
});

async function drawn(view?: string) {
  useRouteStore.setState({ route: { name: 'map', sub: null, params: view ? { view } : {} } });
  render(<MapView area={area} />);
  await waitFor(() => expect(document.querySelector('[data-view="relief"]')).not.toBeNull());
}

const click = (id: string) => act(() => picture.onPick(useMapStore.getState().model!.at.get(id)!));
const enter = (id: string) => {
  act(() => useMapStore.getState().setFocus(id));
  fireEvent.keyDown(screen.getByRole('application'), { key: 'Enter' });
};

describe.each([['the galaxy', undefined], ['the links', 'links']])('a second memory picked on %s', (_, view) => {
  describe.each([['with a click', click], ['with the keyboard', enter]])('%s', (_how, pick) => {
    it('asks for the way between the two while nothing else is asked', async () => {
      await drawn(view);
      pick('a');
      expect(opened()).toBe('a');
      pick('b');
      expect(opened()).toBeNull();
      expect(useMapStore.getState().path).toEqual({ from: 'a', to: 'b' });
    });

    it('opens while a search is on', async () => {
      useMemoryStore.setState({ searchQuery: 'release', searchResults: [record('a')] });
      await drawn(view);
      pick('a');
      pick('b');
      expect(opened()).toBe('b');
    });

    it('opens while days are picked', async () => {
      useDays.setState({ span: { from: NOW - 30 * 86_400_000, to: NOW } });
      await drawn(view);
      pick('a');
      pick('b');
      expect(opened()).toBe('b');
    });

    it('opens when the answer on the map does not hold it', async () => {
      useRecall.setState({ marks: { ids: ['a'], cut: 1 } });
      await drawn(view);
      act(() => useNeuralStore.getState().selectNeuron('a'));
      pick('c');
      expect(opened()).toBe('c');
    });
  });

  it('closes the open memory when the answer holds both, for the column to say why the second is there', async () => {
    useRecall.setState({ marks: { ids: ['a', 'b'], cut: 2 } });
    await drawn(view);
    act(() => useNeuralStore.getState().selectNeuron('a'));
    click('b');
    expect(opened()).toBeNull();
    expect(useMapStore.getState().focusId).toBe('b');
  });
});

it('takes the summary beside the pointer away when a memory opens: the picture moves from under it', async () => {
  await drawn();
  act(() => picture.onHover(0, [200, 200]));
  expect(document.querySelector('.mp-tip')).not.toBeNull();
  click('a');
  expect(document.querySelector('.mp-tip')).toBeNull();
});
