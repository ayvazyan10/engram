import { format } from 'date-fns';
import type { MapModel } from './model.js';

/**
 * What a memory is called on the map. A label that several memories share (the
 * name of a kind of report) does not say which one is meant: then its first
 * words stand for it once they are known, and until then the day and the hour
 * it was stored tell it apart.
 */
export function titlesOf({ nodes, created }: Pick<MapModel, 'nodes' | 'created'>, firstWords: ReadonlyMap<string, string>): (i: number) => string {
  const times = new Map<string, number>();
  for (const { label } of nodes) times.set(label, (times.get(label) ?? 0) + 1);
  return (i) => {
    const { id, label } = nodes[i]!;
    if (times.get(label) === 1) return label;
    return firstWords.get(id) || `${label}, ${format(created[i]!, 'd MMM HH:mm')}`;
  };
}
