import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api.js';
import { formatRelative, formatTimeOfDay } from '../lib/dates.js';
import { useNeuralStore } from '../store/neuralStore.js';
import { useRouteStore } from './routeStore.js';
import { useAuthStore } from '../store/authStore.js';

/** The line is a glance, not a monitor: asked again once a minute. */
const POLL_MS = 60_000;

interface Reads {
  server?: boolean;
  search?: string;
  sync?: string;
  upkeep?: string;
}

function syncWords(sync: Awaited<ReturnType<typeof api.getSyncStatus>>): string {
  if (!sync.enabled) return 'off';
  if (sync.state === 'error') return 'failing';
  if (!sync.lastSyncAt) return 'not yet';
  const today = new Date(sync.lastSyncAt).toDateString() === new Date().toDateString();
  return today ? formatTimeOfDay(sync.lastSyncAt) : formatRelative(sync.lastSyncAt);
}

function upkeepWords(ms: number): string {
  if (ms <= 0) return 'off';
  const minutes = Math.round(ms / 60_000);
  return minutes === 60 ? 'every hour' : minutes % 60 === 0 ? `every ${minutes / 60} hours` : `every ${minutes} min`;
}

/** Reads what the server says about itself. What it does not answer is left out, never guessed. */
function useReads(connected: boolean): Reads {
  const [reads, setReads] = useState<Reads>({});
  const locked = useAuthStore((s) => s.locked);
  useEffect(() => {
    // Behind the unlock gate every read is a 401.
    if (locked) return;
    let live = true;
    const load = () => {
      const put = (patch: Reads) => live && setReads((r) => ({ ...r, ...patch }));
      api.health().then(() => put({ server: true }), () => put({ server: false }));
      api.getEmbeddingStatus().then(
        (e) => put({ search: e.needsReEmbed ? 'needs re-embedding' : 'ready' }),
        () => put({ search: undefined })
      );
      api.getSyncStatus().then((s) => put({ sync: syncWords(s) }), () => put({ sync: undefined }));
      api.getDecayPolicy().then(
        (d) => put({ upkeep: d.decayIntervalMs === undefined ? undefined : upkeepWords(d.decayIntervalMs) }),
        () => put({ upkeep: undefined })
      );
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
    // The live connection going or coming is the first sign that the server did.
  }, [locked, connected]);
  return reads;
}

function Fact({ label, bad, children }: { label: string; bad?: boolean; children: ReactNode }) {
  return (
    <span data-bad={bad || undefined}>
      {label} <b>{children}</b>
    </span>
  );
}

/** The line under the window: how the server, search, sync and upkeep are, and the keys that work here. */
export default function StateLine() {
  const asking = useRouteStore((s) => s.route.name === 'recall');
  const live = useNeuralStore((s) => s.isConnected);
  const { server, search, sync, upkeep } = useReads(live);
  return (
    <footer className="fr-state">
      {server !== undefined && (
        <Fact label="Server" bad={!server}>
          {server ? 'running' : 'not answering'}
        </Fact>
      )}
      <span
        role="status"
        data-bad={!live || undefined}
        title={live ? 'New memories appear without a reload' : 'The dashboard shows what it last loaded'}
      >
        Live updates <b>{live ? 'on' : 'off'}</b>
      </span>
      {search && <Fact label="Search by meaning" bad={search !== 'ready'}>{search}</Fact>}
      {sync && <Fact label="Sync" bad={sync === 'failing'}>{sync}</Fact>}
      {upkeep && <Fact label="Upkeep">{upkeep}</Fact>}
      <span className="fr-keys" aria-hidden="true">
        {asking ? (
          <>
            <span>
              <kbd>J</kbd> <kbd>K</kbd> through the answer
            </span>
            <span>
              <kbd>Esc</kbd> show everything
            </span>
          </>
        ) : (
          <span>
            <kbd>/</kbd> search
          </span>
        )}
        <span>
          <kbd>V</kbd> other view
        </span>
      </span>
    </footer>
  );
}
