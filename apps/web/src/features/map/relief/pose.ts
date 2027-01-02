import { retentionAlpha, isAsked, type LensState } from '../lenses.js';
import { nearestTo, type MapModel } from '../lib/model.js';

/** What a peg is lit as. `rest` is the tone of the ground it stands on. */
export type Tone = 'rest' | 'quiet' | 'lit' | 'asked' | 'fault';

export interface Peg {
  height: number;
  tone: Tone;
  /** Ms after which it starts to move. */
  delay?: number;
}

/** What every peg does in answer to what is asked for. */
export interface Pose {
  /** The pegs that stand out; all others rest, or lie down when `sink`. */
  up: Map<number, Peg>;
  sink: boolean;
  /** How high the ground stands, 1 at rest: a search flattens it. */
  land: number;
}

/** What is asked of the map, by memory index. */
export interface Asked {
  model: MapModel;
  lens: LensState;
  threshold: number;
  selected: number;
  /** Search results on the map in rank order, the weaker ones of them apart. */
  hits: readonly number[];
  weak: ReadonlySet<number>;
  /** The hits are what an AI would be told, numbered in that order; the weak ones matched and were left out. */
  answer: boolean;
}

/** More contradictions than this would be a fence: each stays red, at its own height. */
const FEW_FAULTS = 24;
/** How many memories near the open one are joined to it. */
export const NEAR = 4;
export const GONE = -0.04;
export const FLAT = 0.012;

/** A peg at rest: higher is more important, and one that fades loses height. */
export function restHeight(model: MapModel, i: number, threshold: number): number {
  const node = model.nodes[i]!;
  return (0.02 + 0.46 * node.importance ** 11) * (0.3 + 0.7 * ((retentionAlpha(node, threshold) - 0.3) / 0.7));
}

export function isFiltered({ lens }: Pick<Asked, 'lens'>): boolean {
  return lens.hits !== null || lens.regionId !== null || lens.lens !== 'meaning' || Boolean(lens.span);
}

/** The relief's answer: what is asked for rises, everything else steps back. */
export function reliefPose({ model, lens, threshold, selected, hits, weak, answer }: Asked): Pose {
  const up = new Map<number, Peg>();
  const sink = isFiltered({ lens });
  const rest = (i: number) => restHeight(model, i, threshold);
  const faulty: number[] = [];

  model.nodes.forEach((node, i) => {
    if (lens.hidden?.has(node.id)) up.set(i, { height: GONE, tone: 'rest' });
    else if (sink && !isAsked(node, model.created[i]!, lens)) return;
    else if (lens.hits) return;
    else if (node.contradictCount > 0) faulty.push(i);
    else if (sink) {
      // Under Time everything left in stays as it is; the other questions light their answer.
      up.set(i, lens.lens === 'time' && !lens.regionId && !lens.span ? { height: rest(i), tone: 'rest' } : { height: 0.16 + 0.62 * node.importance ** 1.5, tone: 'lit' });
    }
  });
  const few = faulty.length <= FEW_FAULTS || lens.lens === 'faults';
  for (const i of faulty) up.set(i, { height: few ? 0.8 : rest(i) + 0.1, tone: 'fault' });
  let rank = 0;
  for (const i of hits) {
    if (up.get(i)?.height === GONE) continue;
    // A search is not held to the open region: the list and the numbers on the map are not either.
    if (!isAsked(model.nodes[i]!, model.created[i]!, { ...lens, regionId: null })) continue;
    const order = rank++;
    // Left out of an answer: still to be found, and no more.
    if (answer && weak.has(i)) up.set(i, { height: 0.34, tone: 'rest' });
    else up.set(i, weak.has(i) ? { height: 0.5, tone: 'lit', delay: Math.min(order * 45, 600) } : { height: Math.max(0.7, 1.55 - order * 0.045), tone: 'asked', delay: Math.min(order * 45, 600) });
  }
  if (selected >= 0) {
    up.set(selected, { height: sink ? rest(selected) * 1.35 + (lens.hits ? 1.3 : 0.9) : rest(selected) + 1.25, tone: 'asked' });
    if (!sink) for (const j of nearestTo(model, selected, NEAR)) if (!up.has(j)) up.set(j, { height: rest(j) + 0.16, tone: 'asked' });
  }
  return { up, sink, land: answer ? 0.34 : lens.hits ? 0.6 : 1 };
}
