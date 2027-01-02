import { useMemo } from 'react';
import { buildLinks, wayBetween, type Links } from './lib/links.js';
import { titlesOf } from './lib/titles.js';
import { useMapStore } from './mapStore.js';

let last: { edges: unknown; nodes: unknown; links: Links } | null = null;

const NONE: [] = [];

/** The links of the map on screen, or null until they are loaded. Worked out once for the map and the column beside it. `atLeast`: where they cannot be loaded there are none. */
export function useLinks(atLeast = false): Links | null {
  const edges = useMapStore((s) => s.edges ?? (atLeast && s.faultError ? NONE : null));
  const model = useMapStore((s) => s.model);
  return useMemo(() => {
    if (!edges || !model) return null;
    if (last?.edges !== edges || last.nodes !== model.nodes) last = { edges, nodes: model.nodes, links: buildLinks(edges, model) };
    return last.links;
  }, [edges, model]);
}

/** The way chosen in the Links view: `steps` is null when nothing joins the two. Null while no way is chosen. */
export function useWay(links: Links | null): { from: number; to: number; steps: number[] | null } | null {
  const path = useMapStore((s) => s.path);
  const model = useMapStore((s) => s.model);
  return useMemo(() => {
    const from = path && model?.at.get(path.from);
    const to = path && model?.at.get(path.to);
    return links && from !== undefined && from !== null && to !== undefined && to !== null ? { from, to, steps: wayBetween(links, from, to) } : null;
  }, [links, path, model]);
}

/** What a memory is called on the map, by its index in the model. */
export function useTitles(): (i: number) => string {
  const model = useMapStore((s) => s.model);
  const titles = useMapStore((s) => s.titles);
  return useMemo(() => (model ? titlesOf(model, titles) : () => ''), [model, titles]);
}
