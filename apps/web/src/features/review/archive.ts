import { api } from '../../lib/api.js';
import { showToast } from '../../shell/Toasts.js';
import { useMemoryStore } from '../../store/memoryStore.js';
import { deferAction } from '../memory/deferredAction.js';

/** The server's cap on ids per bulk call. */
const BULK_MAX = 1000;

/** Review removes its rows first; the shared deferred action owns the one
 *  six-second Undo toast, keyboard Undo, and pagehide flush. */
export function archiveMemories(
  ids: string[], message: string, restore: (archived: ReadonlySet<string>) => void,
  /** For each id the memory kept instead: without that one, the server leaves the id alone. */
  keepIds?: string[],
): void {
  const { setHidden, removeRecord } = useMemoryStore.getState();
  const keptFor = keepIds && new Map(ids.map((id, i) => [id, keepIds[i]!]));
  ids = [...new Set(ids)];
  const archived = new Set<string>();
  ids.forEach((id) => setHidden(id, true));
  const undo = () => {
    for (const id of ids) {
      if (!archived.has(id)) setHidden(id, false);
    }
    restore(archived);
  };
  deferAction({
    message,
    commit: async (keepalive) => {
      const refused: string[] = [];
      for (let i = 0; i < ids.length; i += BULK_MAX) {
        const chunk = ids.slice(i, i + BULK_MAX);
        const result = await api.bulkArchive(chunk, keepalive, keptFor && chunk.map((id) => keptFor.get(id)!));
        // Archived ids stay hidden, so a list with its own rows never shows them again.
        for (const id of chunk) {
          // Of a refused one, the memory that was to be kept is the archived one.
          const gone = result.refused?.includes(id) ? keptFor!.get(id)! : id;
          if (gone !== id) refused.push(id);
          setHidden(gone, true);
          archived.add(gone);
          removeRecord(gone);
        }
      }
      if (refused.length) {
        undo();
        showToast(refused.length === 1
          ? 'Not archived: the memory to keep is no longer there, so this one stays.'
          : `${refused.length} were not archived: the memories to keep are no longer there, so these stay.`);
      }
    },
    undo,
    onError: (err) => {
      undo();
      showToast(`Could not archive: ${err instanceof Error ? err.message : 'Engram did not answer'}`);
    },
  });
}
