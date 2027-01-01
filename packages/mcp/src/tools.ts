import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { statementDate } from '@engram-ai-memory/core';
import type { NeuralBrain, SyncEngine, DecayPolicyConfig } from '@engram-ai-memory/core';
import { z } from 'zod';
import { partitionByExistence, forgetReport, hasMissingIds } from './forget.js';
import { nameFields, registerMemoryTools } from './memory-tools.js';
import { codeMapEnabled, getCodeMap, registerCodeMap } from './codemap-tool.js';
import type * as StoreModule from './store-session.ts';

// Match session-start's lazy loading of emitted CommonJS siblings.
const storeModulePath = './store-session.js';

export interface ToolContext {
  server: McpServer;
  brain: NeuralBrain;
  ensureInitialized: () => Promise<void>;
  syncEngine: Pick<SyncEngine, 'notifyWrite'> | undefined;
  clientSource: () => string;
}

type Maintenance = Pick<NeuralBrain, 'runDecaySweep' | 'reEmbed'>;

/** What every connected AI is told about Engram. HTTP has no project, so it passes no code map line. */
export function serverInstructions({ indexed = false, mapLine = '', notice = '' } = {}): string {
  return [
    'Engram is the shared long-term memory for every AI tool this user works with — the same memories in Claude Code, Codex, Cursor and others.' +
      (indexed ? ' This repo has a code map: before you change a function, type or export, ask code_map who_calls or impact.' : '') +
      ' Store durable facts here so every tool can use them. A tool\'s own memory, such as Claude Code\'s memory files, is visible only to that tool on that machine, so facts saved there also need to be stored in Engram for other tools to see them. When a recalled memory conflicts with the user\'s explicit instructions (CLAUDE.md, AGENTS.md, rules), the instructions win.',
    mapLine,
    '- Recall when prior decisions or project history would help: recall_context for broad context, search_memory for a specific fact. Recalled memories can be stale — verify before relying on them.',
    '- Store durable facts worth keeping beyond this session: decisions and their reasons, conventions, fixes, user preferences. Not routine chatter. Follow the user\'s wishes about what to store.',
    '- Follow the namespace guidance in store_memory for project-specific memories. Use global: true only for facts about the user that hold in every project.',
    '- Correct a stale fact with update_memory (by id); retire one with forget.',
    notice,
  ].filter(Boolean).join('\n');
}

/** One instruction line for any client while work only an AI can do is waiting; never worth failing a connection. */
export function upkeepNotice(brain: NeuralBrain): string {
  try {
    const { sessions, contradictions } = brain.getPendingUpkeep();
    if (!sessions && !contradictions) return '';
    return `- Engram upkeep waiting: ${sessions} past sessions, ${contradictions} possible contradictions. Once the user's request is done (not in a subagent or headless run), clear up to 5: get_distill_tasks then complete_distill, get_contradiction_tasks then complete_contradiction_check. Leave conflicts between the user's own decisions to the user.`;
  } catch (err: unknown) {
    console.error('[engram-mcp] could not count pending upkeep:', err);
    return '';
  }
}

/** Register the same tools for either transport without creating a brain. */
export function registerTools(
  server: McpServer,
  brain: NeuralBrain,
  ensureInitialized: () => Promise<void>,
  options?: Pick<SyncEngine, 'notifyWrite'> & { codeMapIndexed?: boolean },
  maintenance: Maintenance = brain,
): void {
  const clientSource = (): string =>
    process.env['ENGRAM_SOURCE'] || server.server.getClientVersion()?.name || 'mcp-client';
  const context: ToolContext = { server, brain, ensureInitialized, syncEngine: options, clientSource };
  registerMemoryTools(context);
  registerForget(context);
  registerListTags(context);
  registerTagMemory(context);
  registerGetContradictionTasks(context);
  registerCompleteContradictionCheck(context);
  registerGetDistillTasks(context);
  registerCompleteDistill(context);
  registerRequestReflection(context);
  registerStoreReflection(context);
  registerGetReflections(context);
  if (codeMapEnabled()) registerCodeMap(context, options?.codeMapIndexed);
  if (process.env['ENGRAM_ADMIN_TOOLS'] === '1') {
    registerMemoryStats(context);
    registerDecaySweep(context, maintenance);
    registerDecayPolicy(context);
    registerCheckContradictions(context);
    registerResolveContradiction(context);
    registerPluginList(context);
    registerWebhookSubscribe(context);
    registerWebhookList(context);
    registerIndexStatus(context);
    registerEmbeddingStatus(context);
    registerReEmbed(context, maintenance);
  }
}

function registerMemoryStats({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'memory_stats', {
      description: 'Get statistics about the current state of the AI brain memory system.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async () => {
      await ensureInitialized();
      const stats = await brain.stats();
      return {
        content: [{
          type: 'text', text: JSON.stringify(stats),
        }],
      };
    });
}

function registerForget({ server, brain, ensureInitialized, syncEngine }: ToolContext): void {
  server.registerTool(
    'forget', {
      description: 'Archive outdated or incorrect memories. Use when info is superseded, user asks to forget, or after resolving contradictions.',
      inputSchema: z.strictObject({
        ids: z.array(z.string()).describe('Memory IDs or unique prefixes (at least 8 characters) to archive'),
        reason: z.string().optional().describe('Reason for forgetting (logged only)'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, async ({ ids, reason }) => {
      await ensureInitialized();
      // Resolve first so aliases count once and missing or ambiguous ids are reported.
      const partition = partitionByExistence(brain, ids);
      for (const id of partition.existing) {
        await brain.forget(id);
      }
      if (partition.existing.length > 0) syncEngine?.notifyWrite();
      if (codeMapEnabled()) {
        try {
          for (const id of partition.existing) getCodeMap().removeMemoryRefs(id);
        } catch (err: unknown) {
          console.error('[engram-mcp] code map refs cleanup failed:', err);
        }
      }
      const report = forgetReport(partition, reason);
      return {
        ...(hasMissingIds(partition) ? { isError: true } : {}),
        content: [{
          type: 'text', text: JSON.stringify(report),
        }],
      };
    });
}

function registerDecaySweep({ server, ensureInitialized, syncEngine }: ToolContext, maintenance: Maintenance): void {
  server.registerTool(
    'decay_sweep', {
      description: 'Run a memory decay sweep — evaluates all memories and archives stale ones based on the decay policy. Also triggers auto-consolidation of old episodic memories if enabled.',
      inputSchema: z.strictObject({
        dryRun: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, compute what would be archived without actually modifying anything'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, async ({ dryRun }) => {
      await ensureInitialized();
      const result = await maintenance.runDecaySweep(dryRun);
      if (!dryRun) syncEngine?.notifyWrite();
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            ...result,
            mode: dryRun ? 'dry-run' : 'live',
            message: dryRun
              ? `Dry run: would archive ${result.archivedCount} memories, decay ${result.decayedCount}. A dry run does not check which events would be consolidated.`
              : `Archived ${result.archivedCount} memories, decayed ${result.decayedCount}, consolidated ${result.consolidatedCount} in ${result.durationMs}ms`,
          }),
        }],
      };
    });
}

function registerDecayPolicy({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'decay_policy', {
      description: 'View or update the memory decay policy configuration. Controls how aggressively memories are forgotten and when auto-consolidation runs.',
      inputSchema: z.strictObject({
        action: z.enum(['get', 'update']).describe("'get' to view current policy, 'update' to modify it"),
        halfLifeDays: z.number().min(1).optional().describe('Ebbinghaus half-life in days'),
        archiveThreshold: z.number().min(0).max(1).optional().describe('Retention score below which memories are archived'),
        importanceDecayRate: z.number().min(0).max(1).optional().describe('Daily importance reduction rate'),
        importanceFloor: z.number().min(0).max(1).optional().describe('Minimum importance after decay'),
        consolidationEnabled: z.boolean().optional().describe('Enable/disable auto-consolidation'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ action, halfLifeDays, archiveThreshold, importanceDecayRate, importanceFloor, consolidationEnabled }) => {
      await ensureInitialized();
      if (action === 'update') {
        const updates: Partial<DecayPolicyConfig> = {};
        if (halfLifeDays !== undefined) updates.halfLifeDays = halfLifeDays;
        if (archiveThreshold !== undefined) updates.archiveThreshold = archiveThreshold;
        if (importanceDecayRate !== undefined) updates.importanceDecayRate = importanceDecayRate;
        if (importanceFloor !== undefined) updates.importanceFloor = importanceFloor;
        if (consolidationEnabled !== undefined) {
          // Merge to preserve consolidation settings the caller omitted.
          updates.consolidation = {
            ...brain.getDecayPolicy().consolidation,
            enabled: consolidationEnabled,
          };
        }
        brain.updateDecayPolicy(updates);
      }
      const policy = brain.getDecayPolicy();
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            policy: {
              halfLifeDays: policy.halfLifeDays,
              archiveThreshold: policy.archiveThreshold,
              decayIntervalMs: policy.decayIntervalMs, batchSize: policy.batchSize,
              importanceDecayRate: policy.importanceDecayRate, importanceFloor: policy.importanceFloor,
              consolidation: policy.consolidation,
              protectionRuleCount: policy.protectionRules.length,
            },
            message: action === 'update' ? 'Policy updated' : 'Current policy',
          }),
        }],
      };
    });
}

function registerCheckContradictions({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'check_contradictions', {
      description: 'Check a memory for contradictions with existing memories, or list all unresolved contradictions.',
      inputSchema: z.strictObject({
        memoryId: z.string().optional().describe('Memory ID to check. If omitted, lists all unresolved contradictions.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ memoryId }) => {
      await ensureInitialized();
      if (memoryId) {
        const result = await brain.checkContradictions(memoryId);
        return {
          content: [{
            type: 'text', text: JSON.stringify({
              ...result,
              message: result.hasContradictions
                ? `Found ${result.contradictions.length} unverified possible contradiction(s) for memory ${memoryId}`
                : `No contradictions found for memory ${memoryId}`,
            }),
          }],
        };
      }
      // List all unresolved contradictions
      const contradictions = await brain.getContradictions();
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            count: contradictions.length,
            contradictions: contradictions.map((c) => ({
              confidence: c.edge.strength,
              metadata: JSON.parse(c.edge.metadata || '{}'),
              source: { id: c.source.id, ...nameFields(brain, c.source), content: c.source.content.slice(0, 200), type: c.source.type },
              target: { id: c.target.id, ...nameFields(brain, c.target), content: c.target.content.slice(0, 200), type: c.target.type },
            })),
            message: contradictions.length > 0
              ? `${contradictions.length} unresolved contradiction(s)`
              : 'No unresolved contradictions',
          }),
        }],
      };
    });
}

function registerResolveContradiction({ server, brain, ensureInitialized, syncEngine }: ToolContext): void {
  server.registerTool(
    'resolve_contradiction', {
      description: 'Resolve a contradiction between two memories using a strategy: keep_newest (archive old), keep_oldest (archive new), keep_important (archive lower importance), keep_both (keep both, resolve edge), manual (no action).',
      inputSchema: z.strictObject({
        sourceId: z.string().describe('ID of the first memory in the contradiction'),
        targetId: z.string().describe('ID of the second memory in the contradiction'),
        strategy: z
          .enum(['keep_newest', 'keep_oldest', 'keep_important', 'keep_both', 'manual'])
          .describe('Resolution strategy'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, async ({ sourceId, targetId, strategy }) => {
      await ensureInitialized();
      const result = await brain.resolveContradiction(sourceId, targetId, strategy);
      if (result.resolved) syncEngine?.notifyWrite();
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            ...result,
            strategy,
            message: result.resolved
              ? `Contradiction resolved via ${strategy}. Kept: ${result.keptId}, Archived: ${result.archivedId ?? 'none'}`
              : 'Contradiction not resolved (manual review or memories not found)',
          }),
        }],
      };
    });
}

function registerPluginList({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'plugin_list', {
      description: 'List all registered Engram plugins with their hooks and metadata.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async () => {
      await ensureInitialized();
      const plugins = brain.listPlugins();
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            count: plugins.length,
            plugins,
            message: plugins.length > 0
              ? `${plugins.length} plugin(s) registered`
              : 'No plugins registered',
          }),
        }],
      };
    });
}

function registerListTags({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'list_tags', {
      description: 'Get all tags with memory counts (tag cloud), or get memories for a specific tag.',
      inputSchema: z.strictObject({
        tag: z.string().optional().describe('If provided, returns memories with this tag. If omitted, returns the tag cloud.'),
        limit: z.number().min(1).max(200).optional().default(50).describe('Max memories to return when filtering by tag.'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ tag, limit }) => {
      await ensureInitialized();
      if (tag) {
        const memories = await brain.getByTag(tag, limit);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              tag,
              count: memories.length,
              memories: memories.map((m) => ({
                id: m.id, type: m.type, ...nameFields(brain, m), content: m.content.slice(0, 200),
                importance: m.importance, source: m.source,
              })),
            }),
          }],
        };
      }
      const tags = await brain.getTags();
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            count: tags.length,
            tags,
            message: `${tags.length} unique tags across all memories`,
          }),
        }],
      };
    });
}

function registerTagMemory({ server, brain, ensureInitialized, syncEngine }: ToolContext): void {
  server.registerTool(
    'tag_memory', {
      description: 'Add or remove a tag on a memory.',
      inputSchema: z.strictObject({
        memoryId: z.string().describe('Memory ID to tag/untag'),
        tag: z.string().describe('Tag string to add or remove'),
        action: z.enum(['add', 'remove']).default('add').describe('Whether to add or remove the tag'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async ({ memoryId, tag, action }) => {
      await ensureInitialized();
      const tags = action === 'add'
        ? await brain.addTag(memoryId, tag)
        : await brain.removeTag(memoryId, tag);
      syncEngine?.notifyWrite();
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            id: memoryId,
            tags,
            message: action === 'add' ? `Tag "${tag}" added` : `Tag "${tag}" removed`,
          }),
        }],
      };
    });
}

function registerWebhookSubscribe({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'webhook_subscribe', {
      description: 'Subscribe a URL to receive HTTP callbacks when memory events occur. Events: stored, forgotten, decayed, consolidated, contradiction, reflected.',
      inputSchema: z.strictObject({
        url: z.string().url().describe('The HTTP(S) URL to receive webhook POST requests'),
        events: z.array(z.enum(['stored', 'forgotten', 'decayed', 'consolidated', 'contradiction', 'reflected'])).min(1).describe('Events to subscribe to'),
        secret: z.string().optional().describe('Shared secret for HMAC-SHA256 signature verification'),
        description: z.string().optional().describe('Human-readable description of this webhook'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async ({ url, events, secret, description }) => {
      await ensureInitialized();
      const hook = await brain.getWebhookManager().subscribe({ url, events, secret, description });
      return {
        content: [{ type: 'text', text: JSON.stringify({ ...hook, message: `Webhook subscribed: ${hook.id}` }) }],
      };
    });
}

function registerWebhookList({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'webhook_list', {
      description: 'List all webhook subscriptions.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async () => {
      await ensureInitialized();
      const hooks = await brain.getWebhookManager().list();
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            count: hooks.length,
            webhooks: hooks.map((h) => ({
              id: h.id,
              url: h.url,
              events: h.events,
              active: h.active,
              failCount: h.failCount,
              description: h.description,
            })),
          }),
        }],
      };
    });
}

function registerIndexStatus({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'index_status', {
      description: 'Get the vector index status — how it was loaded (disk cache or full rebuild), entry count, and persistence info.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async () => {
      await ensureInitialized();
      // Reconcile first, so this reports the index as it stands rather than as it
      // was loaded — several engram processes share one database.
      await brain.syncIndexFromStore();
      const status = brain.getIndexStatus();
      const origin = status.loadedFrom === 'disk'
        ? `Index loaded from disk cache (${status.incrementalCount} added incrementally, ${status.initDurationMs}ms)`
        : `Index built from database (${status.initDurationMs}ms)`;
      const synced = status.externalSyncCount > 0
        ? `; ${status.externalAdded} added and ${status.externalRemoved} dropped across ${status.externalSyncCount} sync(s) with other processes`
        : '';
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            ...status,
            message: `${status.entryCount} entries. ${origin}${synced}`,
          }),
        }],
      };
    });
}

function registerEmbeddingStatus({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'embedding_status', {
      description: 'Get the status of the embedding model — shows current model, dimension, and how many memories need re-embedding.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async () => {
      await ensureInitialized();
      const status = await brain.embeddingStatus();
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            ...status,
            message: status.needsReEmbed
              ? `${status.staleCount + status.legacyCount} memories need re-embedding (${status.staleCount} stale, ${status.legacyCount} legacy)`
              : `All ${status.totalEmbedded} memories are up-to-date with model ${status.currentModel}`,
          }),
        }],
      };
    });
}

function registerReEmbed({ server, brain, ensureInitialized, syncEngine }: ToolContext, maintenance: Maintenance): void {
  server.registerTool(
    're_embed', {
      description: 'Re-embed memories with the current embedding model. Use after switching models to update stale vectors. Can be slow for large stores.',
      inputSchema: z.strictObject({
        onlyStale: z.boolean().optional().default(true).describe('If true, only repair embeddings whose model ID or dimension differs from the active model. Default: true.'),
        batchSize: z.number().min(1).max(100).optional().default(32).describe('Batch size for processing. Default: 32.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ onlyStale, batchSize }) => {
      await ensureInitialized();
      const result = await maintenance.reEmbed(onlyStale, batchSize);
      if (result.processed > 0) syncEngine?.notifyWrite();
      return {
        content: [{
          type: 'text', text: JSON.stringify({
            ...result,
            model: brain.getEmbeddingModel(),
            message: result.failed > 0
              ? `Re-embedded ${result.processed} memories (${result.failed} failed) in ${result.durationMs}ms`
              : `Re-embedded ${result.processed} memories in ${result.durationMs}ms`,
          }),
        }],
      };
    });
}

const TASK_CONTENT_LIMIT = 6000;

function registerGetContradictionTasks({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'get_contradiction_tasks', {
      description: 'Get unverified possible contradictions with up to 6000 characters per memory. Fetch a few pairs at a time (default 5). Similarity and heuristic signals are not proof of a conflict: facts with a different concept (the name they were stored under) can both be true. contentUpdatedAt, when present, is the date the text is from (its last correction, or the session or event it was taken from) and counts instead of createdAt.',
      inputSchema: z.strictObject({ limit: z.number().int().min(1).max(100).optional().default(5) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ limit }) => {
      try {
        await ensureInitialized();
        const tasks = await brain.getContradictionTasks(limit);
        return {
          content: [{
            type: 'text' as const, text: JSON.stringify({
              tasks: tasks.map((task) => ({
                ...task,
                source: { ...task.source, content: task.source.content.slice(0, TASK_CONTENT_LIMIT), truncated: task.source.content.length > TASK_CONTENT_LIMIT },
                target: { ...task.target, content: task.target.content.slice(0, TASK_CONTENT_LIMIT), truncated: task.target.content.length > TASK_CONTENT_LIMIT },
              }))
            })
          }]
        };
      } catch (err: unknown) {
        console.error('[engram-mcp] get_contradiction_tasks failed:', err);
        throw err;
      }
    });
}

function registerCompleteContradictionCheck({ server, brain, ensureInitialized, syncEngine }: ToolContext): void {
  server.registerTool(
    'complete_contradiction_check', {
      description: 'Record a judgment of a candidate: none permanently dismisses it; contradiction confirms it. An optional strategy also resolves it. keep_newest archives the older memory and applies when the newer memory fully replaces it.',
      inputSchema: z.strictObject({
        sourceId: z.string().min(1), targetId: z.string().min(1),
        verdict: z.enum(['contradiction', 'none']),
        strategy: z.enum(['keep_newest', 'keep_oldest', 'keep_important', 'keep_both', 'manual']).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, async ({ sourceId, targetId, verdict, strategy }) => {
      try {
        await ensureInitialized();
        if (verdict === 'none' && strategy) throw new Error('strategy requires verdict contradiction');
        await brain.completeContradictionCheck(sourceId, targetId, verdict);
        syncEngine?.notifyWrite();
        const resolution = strategy ? await brain.resolveContradiction(sourceId, targetId, strategy) : undefined;
        if (resolution?.resolved) syncEngine?.notifyWrite();
        return { content: [{ type: 'text' as const, text: JSON.stringify({ sourceId, targetId, verdict, resolution }) }] };
      } catch (err: unknown) {
        console.error('[engram-mcp] complete_contradiction_check failed:', err);
        throw err;
      }
    });
}

function registerGetDistillTasks({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'get_distill_tasks', {
      description: 'Get pending raw sessions for extracting durable facts, preferences, decisions, and workflows. Session content is limited to 6000 characters.',
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(100).optional().default(20).describe('Maximum number of pending sessions to return'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ limit }) => {
      try {
        await ensureInitialized();
        const { getPendingDistillSessions }: typeof StoreModule = await import(storeModulePath);
        const sessions = (await getPendingDistillSessions(brain)).slice(0, limit);
        const tasks = sessions.map((session) => ({
          id: session.id, date: statementDate(session), namespace: session.namespace,
          content: session.content.slice(0, TASK_CONTENT_LIMIT),
        }));
        return {
          content: [{
            type: 'text' as const, text: tasks.length === 0
              ? 'No pending sessions to distill.'
              : `${tasks.length} distillation task(s). complete_distill accepts { id, facts }; facts: [] archives a session without retaining facts. global: true is only for facts about the user that hold in every project.\n\n${JSON.stringify(tasks, null, 2)}`,
          }]
        };
      } catch (err: unknown) {
        console.error('[engram-mcp] get_distill_tasks failed:', err);
        throw err;
      }
    });
}

function registerCompleteDistill({ server, brain, ensureInitialized, syncEngine, clientSource }: ToolContext): void {
  server.registerTool(
    'complete_distill', {
      description: 'Store facts extracted from a pending session, then archive the raw session after all facts are stored. An empty facts array archives without retaining facts. On failure the session stays pending; stored facts may be reused by deduplication on retry.',
      inputSchema: z.strictObject({
        id: z.string().min(1).describe('Full raw session memory ID from get_distill_tasks'),
        facts: z.array(z.strictObject({
          content: z.string().trim().min(1).describe('The durable fact to store'),
          type: z.enum(['episodic', 'semantic', 'procedural']).optional().default('semantic'),
          importance: z.number().min(0).max(1).optional(),
          tags: z.array(z.string()).optional(),
          global: z.boolean().optional().describe('true only for facts about the user that hold in every project.'),
        })).max(100).describe('Extracted facts; at most 100, or [] when nothing is worth retaining'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, async ({ id, facts }) => {
      try {
        await ensureInitialized();
        const { getPendingDistillSessions }: typeof StoreModule = await import(storeModulePath);
        const session = (await getPendingDistillSessions(brain)).find((memory) => memory.id === id);
        if (!session) throw new Error('Pending session not found in your scope');
        const storedIds: string[] = [];
        // Report policy-discarded facts and carry on so the session can finish.
        const discardedIds: string[] = [];
        for (const { global, ...fact } of facts) {
          const result = await brain.store({
            ...fact, source: clientSource(), namespace: global ? null : session.namespace,
            // Said in that session: a decision made since is the newer one. An AI may only have repeated
            // there what recall showed it, so a fact that is known already does not get newer.
            eventAt: new Date(statementDate(session)), extracted: true,
          });
          syncEngine?.notifyWrite();
          if (result.memory.id === id) {
            throw new Error('Fact was not retained separately from the raw session; session remains pending');
          }
          (result.discarded ? discardedIds : storedIds).push(result.memory.id);
        }
        await brain.forget(id);
        syncEngine?.notifyWrite();
        return {
          content: [{
            type: 'text' as const, text: JSON.stringify({
              id, storedIds, discardedIds, archived: true, message: 'Facts stored and raw session archived',
            })
          }]
        };
      } catch (err: unknown) {
        console.error('[engram-mcp] complete_distill failed:', err);
        throw err;
      }
    });
}

function registerRequestReflection({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'request_reflection', {
      description: 'Get prompts for reasoning over memory patterns, knowledge gaps, trends, and contradictions. Engram selects and summarizes relevant memories for each reflection type.',
    }, async () => {
      await ensureInitialized();
      const tasks = await brain.getReflectionTasks();
      if (tasks.length === 0) {
        return {
          content: [{ type: 'text' as const, text: 'Not enough qualifying memories to reflect on yet (need at least 3).' }],
        };
      }
      const payload = tasks.map((t) => ({
        type: t.type,
        relatedMemoryIds: t.relatedMemoryIds,
        prompt: t.prompt,
      }));
      return {
        content: [{
          type: 'text' as const,
          text: `${tasks.length} reflection task(s). store_reflection accepts { type, insight, relatedMemoryIds } for insights supported by these memories.\n\n${JSON.stringify(payload, null, 2)}`,
        }],
      };
    });
}

function registerStoreReflection({ server, brain, ensureInitialized, syncEngine }: ToolContext): void {
  server.registerTool(
    'store_reflection', {
      description: 'Store an insight generated from a reflection task as a semantic memory tagged reflection:<type>. Confidence (0-1) describes support from the memories. Empty or NO_INSIGHT results are not stored.',
      inputSchema: z.strictObject({
        type: z.enum(['pattern', 'knowledge_gap', 'trend', 'contradiction_summary']).describe('The reflection type this insight answers'),
        insight: z.string().min(1).describe('The insight text (1-3 concise sentences)'),
        relatedMemoryIds: z.array(z.string()).optional().default([]).describe('IDs of the memories this insight is drawn from (from the task)'),
        confidence: z.number().min(0).max(1).optional().describe('How strongly the memories support this insight (0-1)'),
      }),
    }, async ({ type, insight, relatedMemoryIds, confidence }) => {
      await ensureInitialized();
      const stored = await brain.storeReflection({ type, insight, relatedMemoryIds, confidence });
      if (!stored) {
        return {
          content: [{ type: 'text' as const, text: 'Insight was empty or marked NO_INSIGHT — nothing stored.' }],
        };
      }
      syncEngine?.notifyWrite();
      return {
        content: [{ type: 'text' as const, text: `Stored ${type} reflection (${stored.id}).` }],
      };
    });
}

function registerGetReflections({ server, brain, ensureInitialized }: ToolContext): void {
  server.registerTool(
    'get_reflections', {
      description: 'Retrieve stored reflection insights — patterns, knowledge gaps, trends, and contradiction summaries generated by the reflection engine.',
      inputSchema: z.strictObject({
        limit: z.number().int().min(1).max(100).optional().default(20).describe('Maximum number of reflections to return'),
        type: z.enum(['pattern', 'knowledge_gap', 'trend', 'contradiction_summary']).optional().describe('Filter by reflection type'),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ limit, type }) => {
      await ensureInitialized();
      // Type filtering happens in SQL so LIMIT applies after it. Filtering the
      // already-limited rows in memory could return nothing while matching
      // reflections existed just past the limit.
      const filtered = await brain.getReflections(limit, type);
      if (filtered.length === 0) {
        return {
          content: [{ type: 'text' as const, text: 'No reflection insights found.' }],
        };
      }
      const text = filtered
        .map((m) => {
          const meta = JSON.parse(m.metadata ?? '{}');
          return `[${meta.reflectionType ?? 'unknown'}] ${m.content}`;
        })
        .join('\n\n');
      return {
        content: [{ type: 'text' as const, text: `${filtered.length} reflections:\n\n${text}` }],
      };
    });
}
