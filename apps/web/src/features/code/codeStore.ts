import { create } from 'zustand';
import { api, ApiError, type CodeAreaAction, type CodeOverview, type CodeProject } from '../../lib/api.js';
import { useMemoryStore } from '../../store/memoryStore.js';
import { projectLabel } from '../../lib/projects.js';

/** What the screen says instead of the overview: no map for this project yet, or why it failed. */
export const NOT_INDEXED = 'not_indexed';

interface CodeState {
  /** Null until the first answer. */
  projects: CodeProject[] | null;
  projectsError: string | null;
  /** The project the overview below belongs to. */
  ns: string | null;
  overview: CodeOverview | null;
  /** NOT_INDEXED, or a message. */
  overviewError: string | null;
  loadProjects: (retry?: boolean) => Promise<void>;
  loadOverview: (ns: string, retry?: boolean) => Promise<void>;
  /** Merge, unmerge, rename, keep apart or reset; the answer replaces the overview. Throws on failure. */
  changeAreas: (ns: string, change: CodeAreaAction) => Promise<void>;
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Could not reach Engram';
}

export const useCodeStore = create<CodeState>((set, get) => ({
  projects: null,
  projectsError: null,
  ns: null,
  overview: null,
  overviewError: null,

  loadProjects: async (retry = false) => {
    // An empty answer is asked again: the first index may have run since.
    if (get().projects?.length && !retry) return;
    set({ projectsError: null });
    try {
      const { projects } = await api.codeProjects();
      set({ projects });
    } catch (err) {
      set({ projectsError: messageOf(err) });
    }
  },

  loadOverview: async (ns, retry = false) => {
    if (get().ns === ns && (get().overview || !retry)) return;
    set({ ns, overview: null, overviewError: null });
    try {
      const overview = await api.codeOverview(ns);
      if (get().ns === ns) set({ overview });
    } catch (err) {
      if (get().ns !== ns) return;
      const notIndexed = err instanceof ApiError && err.status === 404;
      set({ overviewError: notIndexed ? NOT_INDEXED : messageOf(err) });
    }
  },

  changeAreas: async (ns, change) => {
    const overview = await api.changeCodeAreas(ns, change);
    if (get().ns === ns) set({ overview });
  },
}));

/**
 * The code project the Atlas scope points at: the one with the scope's path,
 * else the one with its folder name, else the first.
 */
export function pickProject(projects: readonly CodeProject[] | null, scope: string | null | undefined): CodeProject | null {
  if (!projects?.length) return null;
  const name = typeof scope === 'string' ? projectLabel(scope, []) : null;
  return projects.find((p) => p.ns === scope) ?? projects.find((p) => p.name === name) ?? projects[0]!;
}

export function useCodeProject(): CodeProject | null {
  const projects = useCodeStore((s) => s.projects);
  const scope = useMemoryStore((s) => s.projectFilter);
  return pickProject(projects, scope);
}
