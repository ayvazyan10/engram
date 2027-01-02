import type { MapNode, MapPayload, MapRegion } from '../../lib/api.js';
import { inSpan, type Span } from '../days/daysStore.js';
import { TYPE_NAME } from '../memory/MemoryRow.js';

/**
 * The map's lenses. Meaning is the ground itself, every memory in its place.
 * New, Used and Fading bring forward the memories they name. Faults brings
 * forward the contradictions and joins their two sides with a line. Time
 * leaves out everything older than the scrubber.
 */
export type Lens = 'meaning' | 'new' | 'used' | 'fading' | 'faults' | 'time';

export const LENSES: readonly { lens: Lens; label: string; hint: string }[] = [
  { lens: 'meaning', label: 'All', hint: 'Every memory, placed by what it is about' },
  { lens: 'new', label: 'New', hint: 'Memories stored in the last 7 days' },
  { lens: 'used', label: 'Used', hint: 'Memories an AI asked for in the last 7 days' },
  { lens: 'fading', label: 'Fading', hint: 'Memories close to being archived' },
  { lens: 'faults', label: 'Faults', hint: 'Lines join memories that contradict each other' },
  { lens: 'time', label: 'Time', hint: 'Leave out memories older than a number of days' },
];

export const DAY_MS = 86_400_000;

export function ageDays(createdMs: number, now: number): number {
  return Math.max(0, (now - createdMs) / DAY_MS);
}

/** What counts as new, and as used lately. */
const WEEK_DAYS = 7;

export function isNew(createdMs: number, now: number): boolean {
  return ageDays(createdMs, now) <= WEEK_DAYS;
}

/** A memory a few days of decay away from the archive; a protected one never is. */
export function isFading(node: Pick<MapNode, 'retention' | 'protected'>, threshold: number): boolean {
  return !node.protected && node.retention < threshold * 2;
}

/** The faintest a memory is drawn: still findable, clearly on its way out. */
const FAINT = 0.3;

/**
 * Retention as strength. A protected memory is never archived, so it is drawn
 * at full strength whatever its score. Any other memory fades on a log scale
 * from full (retention 1) to FAINT at the archive threshold, where the next
 * decay sweep takes it.
 */
export function retentionAlpha(node: Pick<MapNode, 'retention' | 'protected'>, threshold: number): number {
  if (node.protected) return 1;
  if (!(node.retention > threshold) || threshold <= 0 || threshold >= 1) return FAINT;
  const t = Math.min(1, Math.log(node.retention / threshold) / Math.log(1 / threshold));
  return FAINT + (1 - FAINT) * t;
}

export interface LensState {
  lens: Lens;
  /** Time lens: memories older than this many days fade out. */
  cutDays: number;
  now: number;
  /** The search results, when a search is on; everything else steps back. */
  hits: ReadonlySet<string> | null;
  regionId: string | null;
  /** The archive threshold, for the Fading lens; the server's default until its policy is known. */
  threshold?: number;
  /** The days picked on the strip: what was stored on others steps back. */
  span?: Span | null;
  /** Archived a moment ago and waiting out the undo: not drawn at all. */
  hidden?: ReadonlySet<string>;
}

/** Whether the lens alone brings a memory forward (Time: leaves it in). */
export function inLens(node: MapNode, createdMs: number, s: LensState): boolean {
  switch (s.lens) {
    case 'new':
      return isNew(createdMs, s.now);
    case 'used':
      return node.lastAccessedAt !== null && isNew(Date.parse(node.lastAccessedAt), s.now);
    case 'fading':
      return isFading(node, s.threshold ?? 0.05);
    case 'faults':
      return node.contradictCount > 0;
    case 'time':
      return ageDays(createdMs, s.now) <= s.cutDays;
    default:
      return true;
  }
}

/** Whether a memory is part of all that is asked for: the lens, the open region, the search. */
export function isAsked(node: MapNode, createdMs: number, s: LensState): boolean {
  return !s.hidden?.has(node.id) && inLens(node, createdMs, s) && inSpan(createdMs, s.span ?? null) && (!s.regionId || node.regionId === s.regionId) && (!s.hits || s.hits.has(node.id));
}

/** What a memory looks like when the Time lens has cut it: a trace, not a mark. */
export const CUT_ALPHA = 0.06;

/** How much the lens, the open region and the search leave of a mark's
 *  strength, multiplied into its retention strength. */
export function lensAlpha(node: MapNode, createdMs: number, s: LensState): number {
  if (s.hidden?.has(node.id)) return 0;
  const within = inLens(node, createdMs, s);
  if (s.lens === 'time' && !within) return CUT_ALPHA;
  let a = within ? 1 : 0.3;
  if (!inSpan(createdMs, s.span ?? null)) a *= 0.15;
  if (s.hits && !s.hits.has(node.id)) a *= 0.22;
  if (s.regionId && node.regionId !== s.regionId) a *= 0.25;
  return a;
}

/** Whether a memory can be hovered, clicked or stepped to under the lens. */
export function pickable(createdMs: number, s: Pick<LensState, 'lens' | 'cutDays' | 'now'>): boolean {
  return s.lens !== 'time' || ageDays(createdMs, s.now) <= s.cutDays;
}

/**
 * The fault lines to draw, as pairs of model indices: those of the open
 * memory if there is one on the map, else those touching the open region,
 * else all of them. Pairs with an end off the map (another project, archived)
 * are left out.
 */
export function faultLines(
  edges: readonly (readonly [string, string])[],
  at: ReadonlyMap<string, number>,
  nodes: readonly Pick<MapNode, 'regionId'>[],
  selectedId: string | null,
  regionId: string | null
): [number, number][] {
  const out: [number, number][] = [];
  const selected = selectedId !== null && at.has(selectedId) ? at.get(selectedId)! : -1;
  for (const [a, b] of edges) {
    const i = at.get(a);
    const j = at.get(b);
    if (i === undefined || j === undefined) continue;
    if (selected !== -1 && i !== selected && j !== selected) continue;
    if (selected === -1 && regionId && nodes[i]!.regionId !== regionId && nodes[j]!.regionId !== regionId) continue;
    out.push([i, j]);
  }
  return out;
}

/** Memories stored per day, index 0 being today, over `days` days. */
export function dayCounts(created: ArrayLike<number>, now: number, days: number): number[] {
  const counts = new Array<number>(days).fill(0);
  for (let i = 0; i < created.length; i++) {
    const d = Math.floor(ageDays(created[i]!, now));
    if (d < days) counts[d]!++;
  }
  return counts;
}

/** How many days back the oldest memory goes, at least one week. */
export function spanDays(created: ArrayLike<number>, now: number): number {
  let oldest = now;
  for (let i = 0; i < created.length; i++) if (created[i]! > 0) oldest = Math.min(oldest, created[i]!);
  return Math.max(7, Math.ceil(ageDays(oldest, now)));
}

/**
 * The names given on this device, by the region that holds them now. A name is
 * kept under the region's id, which is its most central memory; a new layout
 * may choose another one, so a name given to any member counts.
 */
export function namesFor(nodes: readonly Pick<MapNode, 'id' | 'regionId'>[], names: Readonly<Record<string, string>>): Record<string, string> {
  const own = { ...names };
  for (const { id, regionId } of nodes) {
    if (names[id] !== undefined && own[regionId] === undefined) own[regionId] = names[id];
  }
  return own;
}

/** A region's name on this device: the reader's rename, or the server's
 *  automatic name with its first letter raised. */
export function regionName(region: Pick<MapRegion, 'id' | 'name'>, names: Readonly<Record<string, string>>): string {
  const own = names[region.id];
  if (own) return own;
  return region.name.charAt(0).toUpperCase() + region.name.slice(1);
}

/** What the live region says about the memory the keyboard is on. */
export function describeNode(node: MapNode, region: string | null): string {
  const kind = node.isReflection ? `${TYPE_NAME[node.type]} reflection` : TYPE_NAME[node.type];
  const text = node.label.length > 80 ? `${node.label.slice(0, 79)}…` : node.label;
  const extra = [
    node.protected ? 'protected' : null,
    node.contradictCount > 0 ? `${node.contradictCount} ${node.contradictCount === 1 ? 'contradiction' : 'contradictions'}` : null,
  ].filter(Boolean);
  const more = extra.join(', ');
  return `${kind}${region ? `, ${region}` : ''}: ${text}${more ? `. ${more.charAt(0).toUpperCase()}${more.slice(1)}.` : ''}`;
}

/** The legend's honesty line: how far to trust a distance on this map. */
export function honesty(payload: Pick<MapPayload, 'method' | 'explainedVariance'>): string {
  if (payload.method === 'fallback') {
    return 'Too few memories have embeddings to place them by meaning, so positions here are only a fallback.';
  }
  const kept = Math.round((payload.explainedVariance[0] + payload.explainedVariance[1]) * 100);
  return `Closer means more alike in meaning. Approximate: two axes keep ${kept}% of the differences.`;
}
