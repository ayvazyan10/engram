import path from 'node:path';
import { z } from 'zod';
import { contentDates, getDb, memoryName } from '@engram-ai-memory/core';
import type { Memory } from '@engram-ai-memory/core';
import type { ToolContext } from './tools.ts';
import { codeMapEnabled, getCodeMap, repoPath } from './codemap-tool.js';

/** Core memory registrations, shared by both transports. */
export function registerMemoryTools(context: ToolContext): void {
  registerStoreMemory(context);
  registerUpdateMemory(context);
  registerSearchMemory(context);
  registerRecallContext(context);
  registerAddKnowledge(context);
}

/**
 * What a result says besides the text: the name it was stored under, unless the
 * text begins with it, and its project where memories of several are returned.
 */
export function nameFields(
  brain: ToolContext['brain'], memory: Pick<Memory, 'content' | 'concept' | 'triggerPattern' | 'actionPattern' | 'namespace' | 'source' | 'createdAt'>,
  crossNamespace?: boolean,
): { concept?: string | undefined; namespace?: string | null } {
  return {
    concept: memoryName(memory),
    ...(brain.readsAcrossProjects(crossNamespace) ? { namespace: memory.namespace } : {}),
  };
}

function registerStoreMemory({ server, brain, ensureInitialized, syncEngine, clientSource }: ToolContext): void {
  server.registerTool(
    'store_memory', {
      description: 'Store durable facts, decisions, conventions, fixes, or user preferences in persistent memory, following the user\'s wishes about what to store. Search reads only about the first 2000 characters of a memory, and a detail in a long text is hard to find: store one fact per memory.',
      inputSchema: z.strictObject({
        content: z.string().min(1).describe('The content to store as a memory'),
        type: z.enum(['episodic', 'semantic', 'procedural']).optional().default('semantic')
          .describe('Memory type: semantic (facts/knowledge, default), procedural (patterns/skills), episodic (events/conversations). Episodic memories fade and are archived when nobody recalls them.'),
        source: z.string().optional().describe('Source system storing this memory'),
        tags: z.array(z.string()).optional().describe('Tags for categorization'),
        importance: z.number().min(0).max(1).optional().describe('Importance score 0.0–1.0 (default varies by type)'),
        concept: z.string().optional().describe('For semantic memories: the concept name'),
        sessionId: z.string().optional().describe('Session ID to group related episodic memories'),
        namespace: z.string().optional().describe(brain.getNamespace()
          ? 'Leave unset to store in the current project.'
          : 'Set the project namespace for a project-specific memory. Omitting it stores the memory globally.'),
        global: z.boolean().optional().describe('true only for facts about the user that hold in every project.'),
        ...(codeMapEnabled() ? {
          code_refs: z.array(z.strictObject({ path: z.string().min(1), symbol: z.string().optional() })).max(20)
            .optional().describe('Files/symbols this memory is about (repo-relative)'),
        } : {}),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async ({ content, type, source, tags, importance, concept, sessionId, namespace, global, ...rest }) => {
      await ensureInitialized();
      const result = await brain.store({ content, type, source: source ?? clientSource(), tags,
        importance, concept, sessionId, namespace: global ? null : namespace || undefined });
      syncEngine?.notifyWrite();
      const codeRefs = (rest as { code_refs?: { path: string; symbol?: string }[] }).code_refs;
      const codeRefsError = linkCodeRefs(result.memory.id, result.memory.namespace ?? brain.getNamespace(), codeRefs);
      if (!codeRefs?.length) inferCodeRefs(result.memory, brain.getNamespace());
      const candidates = result.contradictions.contradictions;
      const existing = candidates.length ? await getDb().query.memories.findMany({
        columns: { embedding: false },
        where: (memories, { inArray }) => inArray(memories.id, candidates.map((c) => c.existingMemoryId)),
      }) : [];
      const byId = new Map(existing.map((memory) => [memory.id, { content: memory.content, concept: memoryName(memory), dates: contentDates(memory) }]));
      const response = {
        id: result.memory.id, type: result.memory.type,
        importance: result.memory.importance, deduplicated: result.deduplicated ?? false,
        ...(codeRefsError ? { codeRefsError } : {}),
        message: [
          ...(result.deduplicated ? ['Not stored again: this text already exists. Its tags and importance were merged into the existing memory.'] : []),
          ...(candidates.length ? [`Possible conflicts: ${candidates.length} existing memory/memories.`] : []),
        ].join(' ') || 'Memory stored successfully',
        ...(candidates.length ? {
          contradictionCandidates: {
            count: candidates.length, items: candidates.map((c) => ({
              existingMemoryId: c.existingMemoryId,
              concept: byId.get(c.existingMemoryId)?.concept,
              content: byId.get(c.existingMemoryId)?.content.slice(0, 500) ?? '',
              createdAt: null, ...byId.get(c.existingMemoryId)?.dates, confidence: c.confidence,
              signals: c.signals.map((s) => s.type), suggestedStrategy: c.suggestedStrategy,
            })),
          }
        } : {}),
      };
      return { content: [{ type: 'text', text: JSON.stringify(response) }] };
    });
}

/** Link a stored memory to code; returns an error message instead of failing the store. */
function linkCodeRefs(memoryId: string, namespace: string | null | undefined,
  refs: { path: string; symbol?: string }[] | undefined): string | undefined {
  if (!refs?.length) return undefined;
  if (!namespace) return 'code_refs need a project namespace; none is set.';
  try {
    const inside = refs.map((ref) => ({ ...ref, path: repoPath(namespace, ref.path) }));
    const outside = inside.find((ref) => ref.path === '..' || ref.path.startsWith('../') || path.isAbsolute(ref.path));
    if (outside) return `code_refs must name files of this project: ${outside.path}`;
    getCodeMap().addMemoryRefs(memoryId, namespace, inside);
    return undefined;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Link a memory to the code its text names; a failure only logs, never fails the store. */
function inferCodeRefs(memory: { id: string; content: string; namespace: string | null },
  projectNamespace: string | null | undefined): void {
  if (!codeMapEnabled() || !projectNamespace) return;
  try {
    getCodeMap().inferMemoryRefs(projectNamespace, [memory]);
  } catch (err: unknown) {
    console.error('[engram-mcp] code ref inference failed:', err);
  }
}

function registerUpdateMemory({ server, brain, ensureInitialized, syncEngine }: ToolContext): void {
  server.registerTool(
    'update_memory', {
      description: 'Correct a stale fact or edit an existing memory by its full ID or unique prefix of at least 8 characters.',
      inputSchema: z.strictObject({
        id: z.string().describe('Memory ID or unique prefix (at least 8 characters)'),
        content: z.string().min(1).optional().describe('Replacement memory content'),
        importance: z.number().min(0).max(1).optional().describe('Importance score 0.0–1.0'),
        tags: z.array(z.string()).optional().describe('Replacement tags'),
        concept: z.string().optional().describe('Replacement concept name'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, async ({ id, ...updates }) => {
      if (!Object.keys(updates).length) throw new Error('Provide at least one of content, importance, tags, or concept.');
      await ensureInitialized();
      const memory = await brain.updateMemory(id, updates);
      syncEngine?.notifyWrite();
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            id: memory.id, content: memory.content, importance: memory.importance,
            tags: JSON.parse(memory.tags), concept: memory.concept,
            message: 'Memory updated successfully',
          })
        }],
      };
    });
}

function registerSearchMemory({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'search_memory', {
      description: 'Search memories by semantic similarity for a specific fact, prior decision, or project detail. Results show the first 500 characters. concept is the name a text was stored under, given when the text does not begin with it; namespace is its project, given when several projects are searched (null: global). contentUpdatedAt, when present, is the date the text is from and counts instead of createdAt. Pass a memory ID as the query to read the full text, with crossNamespace for a memory of another project.',
      inputSchema: z.strictObject({
        query: z.string().describe('The search query, or a memory ID (or its first 8 characters) to read that memory in full'),
        topK: z.number().int().min(1).max(50).optional().describe('Number of results (default 10)'),
        limit: z.number().int().min(1).max(50).optional().describe('Alias of topK; topK wins when both are given'),
        threshold: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('Minimum cosine similarity (0.0–1.0). Left out, it fits the embedding model. Hybrid search can also return keyword matches below this threshold.'),
        types: z
          .array(z.enum(['episodic', 'semantic', 'procedural']))
          .optional()
          .describe('Filter by memory type'),
        since: z.string().datetime({ offset: true }).optional().describe('Inclusive lower bound on the date recall shows: the day of an event, or the date a fact is from'),
        until: z.string().datetime({ offset: true }).optional().describe('Inclusive upper bound on the date recall shows: the day of an event, or the date a fact is from'),
        tags: z.array(z.string()).optional().describe('Require all of these tags'),
        crossNamespace: z.boolean().optional().default(false).describe('Search every project in filter mode; rejected in isolated mode'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ query, topK, limit, threshold, types, since, until, tags, crossNamespace }) => {
      await ensureInitialized();
      // The session digest points at a shortened memory as "search_memory id 1a2b3c4d".
      const id = /^\s*(?:id\s+)?([0-9a-f][0-9a-f-]{7,35})\s*$/i.exec(query)?.[1];
      const known = id && brain.resolveMemoryId(id.toLowerCase(), crossNamespace);
      if (known) {
        const rows = await getDb().query.memories.findMany({
          columns: { embedding: false },
          where: (m, { inArray }) => inArray(m.id, [known]),
        });
        const results = rows.map((m) => ({
          id: m.id, type: m.type, ...nameFields(brain, m, crossNamespace), content: m.content, summary: m.summary,
          importance: m.importance, source: m.source, ...contentDates(m),
        }));
        return { content: [{ type: 'text', text: JSON.stringify({ count: results.length, results }) }] };
      }
      const memories = await brain.search(query, { topK: topK ?? limit ?? 10, threshold, types, since, until, tags, crossNamespace });
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            count: memories.length,
            results: memories.map((m) => ({
              id: m.id,
              type: m.type,
              ...nameFields(brain, m, crossNamespace),
              content: m.content.slice(0, 500),
              summary: m.summary,
              importance: m.importance,
              source: m.source,
              ...contentDates(m),
            })),
          }),
        }],
      };
    });
}

function registerRecallContext({ server, brain, ensureInitialized, clientSource }: ToolContext): void {
  server.registerTool(
    'recall_context', {
      description: 'Recall relevant memories about prior decisions, preferences, and project history as formatted context text.',
      inputSchema: z.strictObject({
        query: z.string().describe('The query or topic to recall context for'),
        maxTokens: z
          .number()
          .int()
          .min(100)
          .max(8000)
          .optional()
          .default(2000)
          .describe('Maximum context tokens to return'),
        types: z
          .array(z.enum(['episodic', 'semantic', 'procedural']))
          .optional()
          .describe('Filter by memory types to include'),
        sources: z
          .array(z.string())
          .optional()
          .describe('Filter by source systems (e.g. ["claude-code", "ollama"])'),
        since: z.string().datetime({ offset: true }).optional().describe('Inclusive lower bound on the date recall shows: the day of an event, or the date a fact is from'),
        until: z.string().datetime({ offset: true }).optional().describe('Inclusive upper bound on the date recall shows: the day of an event, or the date a fact is from'),
        tags: z.array(z.string()).optional().describe('Require all of these tags'),
        crossNamespace: z.boolean().optional().default(false).describe('Search every project in filter mode; rejected in isolated mode'),
        progressive: z.boolean().optional().default(false).describe('Use streaming recall to assemble the context text'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async ({ query, maxTokens, types, sources, since, until, tags, crossNamespace, progressive }) => {
      await ensureInitialized();
      const options = { maxTokens, types, sources, since, until, tags, source: clientSource(), crossNamespace };
      if (progressive) {
        let finalContext = '';
        for await (const chunk of brain.recallStream(query, options)) {
          if (chunk.phase === 'complete' && 'context' in chunk) {
            finalContext = chunk.context;
          }
        }
        return { content: [{ type: 'text', text: finalContext || 'No relevant memories found.' }] };
      }
      const result = await brain.recall(query, options);
      return { content: [{ type: 'text', text: result.context || 'No relevant memories found.' }] };
    });
}

function registerAddKnowledge({ server, brain, ensureInitialized, syncEngine, clientSource }: ToolContext): void {
  server.registerTool(
    'add_knowledge', {
      description: 'Store a named fact (e.g., "TypeScript: project uses TS 5.7 strict"). Use for reusable knowledge — the concept field acts as a label for retrieval. Search reads only about the first 2000 characters: store one fact at a time.',
      inputSchema: z.strictObject({
        concept: z.string().describe('The concept or entity name (e.g. "TypeScript", "User")'),
        content: z.string().describe('The fact or knowledge content'),
        tags: z.array(z.string()).optional().describe('Categorization tags'),
        importance: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .default(0.7)
          .describe('Importance 0.0–1.0'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async ({ concept, content, tags, importance }) => {
      await ensureInitialized();
      const { memory, deduplicated } = await brain.store({
        type: 'semantic',
        concept,
        content,
        tags,
        importance,
        source: clientSource(),
      });
      syncEngine?.notifyWrite();
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            id: memory.id, concept, message: deduplicated
              ? 'Not stored again: this text already exists. Its tags and importance were merged into the existing memory.'
              : 'Knowledge stored',
          }),
        }],
      };
    });
}
