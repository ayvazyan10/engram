import { eq, isNull, or, type SQL } from 'drizzle-orm';
import { schema } from '../db/index.js';

/** The rows a namespace mode may see. Without a project only the shared ones, never every project. */
export function namespaceScope(
  mode: 'none' | 'filter' | 'isolated', namespace: string | undefined, includeGlobal = false,
): SQL | undefined {
  if (mode === 'none') return undefined;
  if (!namespace) return isNull(schema.memories.namespace);
  const project = eq(schema.memories.namespace, namespace);
  return includeGlobal && mode === 'filter' ? or(project, isNull(schema.memories.namespace)) : project;
}
