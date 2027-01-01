import { schema } from '@engram-ai-memory/core';
import { eq, isNull, or, type SQL } from 'drizzle-orm';
import { brain } from '../index.js';

/**
 * The configured project, for lists that name no project themselves.
 *
 * On a filter-mode server every AI also receives the global memories. A list
 * leaves them out by default (documented); `includeGlobal` adds them, which is
 * what the dashboard asks for. Isolated mode never shows them. A filter-mode
 * server without a project reads only the global memories, as core does.
 */
export function configuredScope(includeGlobal: boolean): SQL | undefined {
  const namespace = brain.getNamespace();
  if (!namespace) return brain.getNamespaceMode() === 'filter' ? isNull(schema.memories.namespace) : undefined;
  const own = eq(schema.memories.namespace, namespace);
  return includeGlobal && brain.getNamespaceMode() === 'filter' ? or(own, isNull(schema.memories.namespace)) : own;
}
