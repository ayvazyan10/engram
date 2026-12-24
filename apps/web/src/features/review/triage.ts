import { api, type ReviewItem, type ReviewPair, type ReviewQueue } from '../../lib/api.js';
import { compareTexts } from '../../lib/dates.js';
import { asMemoryRecord } from '../../hooks/useWebSocket.js';
import { useMemoryStore } from '../../store/memoryStore.js';
import type { Action } from './parts.js';

/** Fading memories are kept by this tag, which the decay policy protects. */
export const PIN_TAG = 'pinned';

/** "Leave it be" for each queue: a contradiction is resolved as keep-both,
 *  the others are dismissed on this device. */
async function leave(queue: ReviewQueue, item: ReviewItem): Promise<void> {
  if (item.kind === 'pair') {
    if (queue === 'contradictions') {
      const result = await api.resolveContradiction(item.a.id, item.b.id, 'keep_both');
      if (!result.resolved) throw new Error('Contradiction not resolved');
    }
    else await api.dismissReview('duplicates', [item.a.id, item.b.id]);
    return;
  }
  if (queue === 'fading' || queue === 'secrets') await api.dismissReview(queue, [item.memory.id]);
}

/** The list's copies of tagged memories gain the tag, as the server's did. */
function tagLoaded(ids: string[], tag: string): void {
  const { records, updateRecordTags } = useMemoryStore.getState();
  const chosen = new Set(ids);
  for (const record of records) {
    if (!chosen.has(record.id)) continue;
    const tags = JSON.parse(record.tags || '[]') as string[];
    if (!tags.includes(tag)) updateRecordTags(record.id, [...tags, tag]);
  }
}

const LEFT: Record<ReviewQueue, string> = {
  contradictions: 'Marked as not a contradiction.',
  duplicates: 'Kept both.',
  fading: 'Left to fade.',
  secrets: 'Marked as not a secret.',
};

interface Settlement {
  message: string;
  /** Sent after removal, with the same Undo window as the memory sheet. */
  archiveIds?: string[];
  /** For each of them, the memory kept instead. */
  keepIds?: string[];
}

/** Does one action on one item and says what happened, for the toast. */
export async function settle(queue: ReviewQueue, item: ReviewItem, action: Action): Promise<Settlement> {
  if (item.kind === 'pair') {
    if (action === 'keepA' || action === 'keepB') {
      return {
        archiveIds: [action === 'keepA' ? item.b.id : item.a.id],
        keepIds: [action === 'keepA' ? item.a.id : item.b.id],
        message: `Kept the ${action === 'keepA' ? 'first' : 'second'} memory. The other is archived.`,
      };
    }
    await leave(queue, item);
    return { message: LEFT[queue] };
  }
  const id = item.memory.id;
  switch (action) {
    case 'pin': {
      const { tags } = await api.addTag(id, PIN_TAG);
      useMemoryStore.getState().updateRecordTags(id, tags);
      return { message: 'Pinned. It will not fade.' };
    }
    case 'redact': {
      const { redacted } = await api.redactMemory(id);
      const { records, searchResults, weakerResults, updateRecord } = useMemoryStore.getState();
      const cached = records.find((r) => r.id === id)
        ?? searchResults.find((r) => r.id === id)
        ?? weakerResults.find((r) => r.id === id);
      if (cached) updateRecord({ ...cached, content: '[REDACTED]', concept: null, summary: null });

      const message = `Redacted ${redacted} ${redacted === 1 ? 'value' : 'values'}.`;
      try {
        const fresh = asMemoryRecord((await api.getGraph(id)).node);
        if (fresh?.id !== id) throw new Error('Invalid memory response');
        updateRecord(fresh);
        return { message: `${message} The memory stays.` };
      } catch {
        return { message: `${message} Could not reload the redacted memory.` };
      }
    }
    case 'archive':
      return { archiveIds: [id], message: 'Archived.' };
    default:
      await leave(queue, item);
      return { message: LEFT[queue] };
  }
}

export type BulkAction = 'dismiss' | 'pin' | 'archive' | 'tag';

/** Of each pair, the one with the older and the one with the newer text. No two
 *  are equal, so every chain of pairs has one newest memory. */
function byAge({ a, b }: ReviewPair): { older: string; newer: string } {
  return compareTexts(a, b) < 0 ? { older: a.id, newer: b.id } : { older: b.id, newer: a.id };
}

function memoryIds(items: ReviewItem[]): string[] {
  return items.flatMap((item) => (item.kind === 'pair' ? [item.a.id, item.b.id] : [item.memory.id]));
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

/**
 * One action over a selection. Returns the keys that left the queue (tagging
 * leaves everything in place) and the toast. Contradictions use the bulk resolution endpoint; other
 * leave-be actions go item by item. Failed items stay in the queue.
 */
export async function settleMany(
  queue: ReviewQueue,
  items: ReviewItem[],
  action: BulkAction,
  keyOf: (item: ReviewItem) => string,
  tag = ''
): Promise<Settlement & { removed: string[] }> {
  const unit = items[0]?.kind === 'pair' ? ['pair', 'pairs'] : ['memory', 'memories'];
  if (action === 'tag' || action === 'pin') {
    const ids = [...new Set(memoryIds(items))];
    const appliedTag = action === 'pin' ? PIN_TAG : tag;
    const tagged = new Set<string>();
    let failure = '';
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000);
      try {
        await api.bulkTag(chunk, appliedTag);
      } catch (err) {
        if (!tagged.size) throw err;
        failure = ` ${ids.length - tagged.size} could not be changed: ${err instanceof Error ? err.message : 'Could not reach Engram'}`;
        break;
      }
      tagLoaded(chunk, appliedTag);
      for (const id of chunk) tagged.add(id);
    }
    const count = plural(tagged.size, 'memory', 'memories');
    if (action === 'tag') return { removed: [], message: `Tagged ${count} “${tag}”.${failure}` };
    const removed = items.filter((item) => memoryIds([item]).every((id) => tagged.has(id))).map(keyOf);
    return { removed, message: `Pinned ${count}.${failure}` };
  }
  if (action === 'archive') {
    const all = items.filter((i): i is ReviewPair => i.kind === 'pair');
    // In a chain A–B, B–C the newer B of the first pair is itself archived for
    // C: archiving A in favour of B would then keep neither, so A stays.
    const leaving = new Set(all.map((pair) => byAge(pair).older));
    const pairs = all.filter((pair) => !leaving.has(byAge(pair).newer));
    return {
      removed: (all.length ? pairs : items).map(keyOf),
      archiveIds: all.length ? pairs.map((pair) => byAge(pair).older) : memoryIds(items),
      ...(all.length ? { keepIds: pairs.map((pair) => byAge(pair).newer) } : {}),
      message: pairs.length
        ? `Kept the newer of ${plural(pairs.length, 'pair', 'pairs')}; the older ones are archived.`
        : `Archived ${plural(items.length, 'memory', 'memories')}.`,
    };
  }
  const removed: string[] = [];
  let failure = '';
  if (queue === 'contradictions') {
    const pairs = items.filter((item): item is ReviewPair => item.kind === 'pair');
    for (let i = 0; i < pairs.length; i += 500) {
      const chunk = pairs.slice(i, i + 500);
      try {
        const { results } = await api.bulkResolveContradictions(chunk.map((item) => ({
          sourceId: item.a.id, targetId: item.b.id, strategy: 'keep_both',
        })));
        results.forEach((result, index) => {
          if (result.ok) removed.push(keyOf(chunk[index]!));
          else failure = result.error ?? 'Contradiction not resolved';
        });
      } catch (err) {
        failure = err instanceof Error ? err.message : 'Could not reach Engram';
      }
    }
  } else {
    for (const item of items) {
      try {
        await leave(queue, item);
        removed.push(keyOf(item));
      } catch (err) {
        failure = err instanceof Error ? err.message : 'Could not reach Engram';
      }
    }
  }
  const done = `${LEFT[queue].replace(/\.$/, '')}: ${plural(removed.length, unit[0]!, unit[1]!)}.`;
  const missed = items.length - removed.length;
  return { removed, message: missed ? `${done} ${missed} could not be changed: ${failure}` : done };
}
