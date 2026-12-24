import type { FastifyPluginAsync } from 'fastify';
import { getDb, schema } from '@engram-ai-memory/core';
import { eq, isNull, desc, and, or, getTableColumns, lt, sql } from 'drizzle-orm';
import { brain, realtime, notifySyncWrite } from '../index.js';
import { strictObjectBody, strictQueryString } from '../lib/strictBody.js';
import { redactFieldWithCount, scanSecrets, secretRuleNames } from '../lib/review/secrets.js';
import { isMemoryNotFound } from '../lib/notFound.js';
import { configuredScope } from '../lib/scope.js';

/**
 * Clients that send every field write `null` for "not set", and Fastify's ajv
 * coerces it into a value: importance 0, tags [""], source "". Dropped before
 * validation, so the defaults apply. Only `namespace: null` has a meaning.
 */
function dropNulls(memory: unknown): void {
  if (typeof memory !== 'object' || memory === null) return;
  const fields = memory as Record<string, unknown>;
  for (const key of Object.keys(fields)) if (fields[key] === null && key !== 'namespace') delete fields[key];
}

export const memoryRoutes: FastifyPluginAsync = async (app) => {
  // POST /api/memory — store a memory
  app.post<{
    Body: {
      content: string;
      type?: 'episodic' | 'semantic' | 'procedural';
      source?: string;
      sessionId?: string;
      tags?: string[];
      metadata?: Record<string, unknown>;
      importance?: number;
      concept?: string;
      triggerPattern?: string;
      actionPattern?: string;
      namespace?: string | null;
      eventAt?: string;
    };
  }>('/memory', {
    preValidation: async (req) => dropNulls(req.body),
    schema: {
      tags: ['memory'],
      summary: 'Store a new memory',
      body: {
        type: 'object',
        required: ['content'],
        properties: {
          // Empty content used to be accepted: a 201, a row, and an embedding
          // of the empty string that then matched nothing meaningfully.
          content: { type: 'string', minLength: 1 },
          type: { type: 'string', enum: ['episodic', 'semantic', 'procedural'] },
          source: { type: 'string' },
          sessionId: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          metadata: { type: 'object' },
          importance: { type: 'number', minimum: 0, maximum: 1 },
          concept: { type: 'string' },
          triggerPattern: { type: 'string' },
          actionPattern: { type: 'string' },
          // A backup's explicit null means global even on a filtered server.
          namespace: { type: 'string', nullable: true },
          // The date the text is from, when that is not today: an import sends it.
          eventAt: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (req, reply) => {
      if (brain.getNamespaceMode() === 'isolated' && req.body.namespace !== undefined && req.body.namespace !== brain.getNamespace()) {
        return reply.code(400).send({ error: 'namespace override is not allowed in isolated mode' });
      }
      const { content, type, source, sessionId, tags, metadata, importance, concept, triggerPattern, actionPattern, namespace, eventAt } = req.body;
      const result = await brain.store({
        content, type, source, sessionId, tags, metadata, importance, concept, triggerPattern, actionPattern, namespace,
        eventAt: eventAt ? new Date(eventAt) : undefined,
      });
      notifySyncWrite();
      const { embedding: _embedding, ...memory } = result.memory;
      // Broadcast the record without its embedding: the dashboard appends this
      // straight into its store and needs the content to render it.
      realtime?.emit('memory:stored', memory);
      reply.code(201);
      return { ...result, memory, deduplicated: result.deduplicated ?? false };
    },
  });

  // POST /api/memory/batch — bulk store
  app.post<{
    Body: {
      memories: Array<{
        content: string;
        type?: string;
        source?: string;
        importance?: number;
        tags?: string[];
        concept?: string;
        namespace?: string | null;
        eventAt?: string;
      }>;
    };
  }>(
    '/memory/batch',
    {
      preValidation: async (req) => {
        const memories: unknown = (req.body as { memories?: unknown } | null)?.memories;
        if (Array.isArray(memories)) memories.forEach(dropNulls);
      },
      schema: {
        tags: ['memory'],
        summary: 'Bulk store memories (high throughput)',
        body: {
          type: 'object',
          required: ['memories'],
          properties: {
            memories: {
              type: 'array',
              // Bounded so a single request cannot pin the event loop and fan
              // out an unbounded number of background webhook deliveries.
              maxItems: 1000,
              items: {
                type: 'object',
                required: ['content'],
                properties: {
                  content: { type: 'string', minLength: 1 },
                  type: { type: 'string', enum: ['episodic', 'semantic', 'procedural'] },
                  source: { type: 'string' },
                  importance: { type: 'number', minimum: 0, maximum: 1 },
                  tags: { type: 'array', items: { type: 'string' } },
                  concept: { type: 'string' },
                  namespace: { type: 'string', nullable: true },
                  eventAt: { type: 'string', format: 'date-time' },
                },
              },
            },
          },
        },
      },
      handler: async (req, reply) => {
        if (brain.getNamespaceMode() === 'isolated' && req.body.memories.some((memory) =>
          memory.namespace !== undefined && memory.namespace !== brain.getNamespace()
        )) {
          return reply.code(400).send({ error: 'namespace override is not allowed in isolated mode' });
        }
        const start = Date.now();
        const results = await brain.storeBatch(req.body.memories.map((m) => ({
          content: m.content,
          type: (m.type as 'episodic' | 'semantic' | 'procedural') ?? 'episodic',
          source: m.source,
          importance: m.importance,
          tags: m.tags,
          concept: m.concept,
          namespace: m.namespace,
          eventAt: m.eventAt ? new Date(m.eventAt) : undefined,
        })));
        notifySyncWrite();
        reply.code(201);
        return {
          count: results.length,
          latencyMs: Date.now() - start,
          ids: results.map((r) => r.memory.id),
          contradictions: results.filter((r) => r.contradictions.hasContradictions).length,
        };
      },
    }
  );

  // GET /api/memory — list memories
  app.get<{
    Querystring: { type?: string; source?: string; namespace?: string; global?: 'true'; includeGlobal?: 'true'; before?: string; tag?: string; limit?: number; offset?: number };
  }>(
    '/memory',
    {
      schema: {
        tags: ['memory'],
        summary: 'List memories',
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type: { type: 'string', enum: ['episodic', 'semantic', 'procedural'] },
            source: { type: 'string' },
            namespace: { type: 'string' },
            global: { type: 'string', enum: ['true'] },
            includeGlobal: { type: 'string', enum: ['true'] },
            before: { type: 'string', format: 'date-time' },
            tag: { type: 'string' },
            // A `maximum` alone is only half a bound. SQLite reads LIMIT -1 as
            // "no limit", so ?limit=-1 returned the whole table — every row
            // carrying its FP16 embedding as a JSON byte array — and a
            // negative OFFSET is a syntax error, i.e. a 500.
            limit: { type: 'integer', default: 50, minimum: 1, maximum: 200 },
            offset: { type: 'integer', default: 0, minimum: 0 },
          },
        },
      },
      // Fastify's ajv runs with removeAdditional, so `additionalProperties: false`
      // above documents the contract without enforcing it — an unknown key is
      // stripped in silence and the caller is answered 200 for a request that was
      // plainly a typo. This is what enforces it; see lib/strictBody.ts.
      preValidation: strictQueryString(['type', 'source', 'namespace', 'global', 'includeGlobal', 'before', 'tag', 'limit', 'offset']),
      handler: async (req, reply) => {
        const db = getDb();
        const { type, source, namespace, global, includeGlobal, before, tag, limit = 50, offset = 0 } = req.query;
        if (global === 'true' && brain.getNamespaceMode() === 'isolated') {
          return reply.code(400).send({ error: 'global access is not allowed in isolated mode' });
        }

        const conditions = [isNull(schema.memories.archivedAt)];
        if (before !== undefined) conditions.push(lt(schema.memories.createdAt, new Date(before).toISOString()));
        if (tag !== undefined) conditions.push(sql`exists (select 1 from json_each(${schema.memories.tags}) where value = ${tag})`);
        if (type) conditions.push(eq(schema.memories.type, type as 'episodic' | 'semantic' | 'procedural'));
        if (source) conditions.push(eq(schema.memories.source, source));
        if (namespace !== undefined) conditions.push(eq(schema.memories.namespace, namespace));
        if (global === 'true') conditions.push(isNull(schema.memories.namespace));
        // Global-only reads in filter mode bypass the active namespace.
        const scope = global === 'true' ? undefined : configuredScope(includeGlobal === 'true');
        if (scope) conditions.push(scope);

        const { embedding: _embedding, ...columns } = getTableColumns(schema.memories);
        const memories = await db
          .select(columns)
          .from(schema.memories)
          .where(and(...conditions))
          .orderBy(desc(schema.memories.createdAt))
          .limit(limit)
          .offset(offset);

        return { count: memories.length, memories };
      },
    }
  );

  app.post<{ Params: { id: string }; Body: { rules?: string[] } }>('/memory/:id/redact', {
    schema: {
      tags: ['memory'], summary: 'Replace detected secret spans with [REDACTED]',
      body: {
        type: 'object', additionalProperties: false,
        properties: { rules: { type: 'array', uniqueItems: true, items: { type: 'string', enum: secretRuleNames } } },
      },
    },
    preValidation: strictObjectBody(['rules'], ['rules']),
    handler: async (req, reply) => {
      const memory = getDb().select().from(schema.memories).where(and(
        eq(schema.memories.id, req.params.id), isNull(schema.memories.archivedAt),
      )).get();
      if (!memory || !brain.canAccessNamespace(memory.namespace)) return reply.code(404).send({ error: 'Memory not found' });
      const findings = scanSecrets(memory).filter((f) => req.body.rules === undefined || req.body.rules.includes(f.rule));
      if (!findings.length) return reply.code(409).send({ error: 'Nothing to redact' });
      const updates: { content?: string; concept?: string; summary?: string } = {};
      let redacted = 0;
      for (const field of ['content', 'concept', 'summary'] as const) {
        const spans = findings.filter((f) => f.field === field);
        if (!spans.length) continue;
        const { text, count } = redactFieldWithCount(memory[field]!, spans);
        updates[field] = text;
        redacted += count;
      }
      try {
        await brain.updateMemory(memory.id, { ...updates, redaction: true });
        notifySyncWrite();
        return { id: memory.id, redacted };
      } catch (error) {
        if (isMemoryNotFound(error)) return reply.code(404).send({ error: 'Memory not found' });
        throw error;
      }
    },
  });

  // GET /api/memory/:id — get by ID
  app.get<{ Params: { id: string } }>('/memory/:id', {
    schema: { tags: ['memory'], summary: 'Get memory by ID' },
    handler: async (req, reply) => {
      const db = getDb();
      const { embedding: _embedding, ...columns } = getTableColumns(schema.memories);
      const [memory] = await db
        .select(columns)
        .from(schema.memories)
        .where(eq(schema.memories.id, req.params.id))
        .limit(1);

      if (!memory || !brain.canAccessNamespace(memory.namespace)) {
        reply.code(404);
        return { error: 'Memory not found' };
      }
      return memory;
    },
  });

  // DELETE /api/memory/:id — archive (soft delete)
  app.delete<{ Params: { id: string } }>('/memory/:id', {
    schema: { tags: ['memory'], summary: 'Archive (soft-delete) a memory' },
    handler: async (req, reply) => {
      const db = getDb();
      // An exact-id lookup, because brain.forget() also accepts id prefixes and
      // REST DELETE must not. Before brain.forget() checked existence at all,
      // deleting an id that was never stored answered 204 and still fired a 'forgotten'
      // webhook and an onForget plugin hook — subscribers saw archives of
      // memories that never existed. Already-archived rows are excluded too,
      // so a second DELETE is a 404 rather than a second phantom event.
      const [memory] = await db
        .select({ namespace: schema.memories.namespace })
        .from(schema.memories)
        .where(and(eq(schema.memories.id, req.params.id), isNull(schema.memories.archivedAt)))
        .limit(1);

      if (!memory || !brain.canAccessNamespace(memory.namespace)) {
        reply.code(404);
        return { error: 'Memory not found' };
      }

      await brain.forget(req.params.id);
      notifySyncWrite();
      reply.code(204);
      return undefined;
    },
  });

  // GET /api/sessions — list sessions
  app.get('/sessions', {
    schema: { tags: ['memory'], summary: 'List sessions' },
    handler: async () => {
      const db = getDb();
      const namespace = brain.getNamespace();
      // Sessions predate the namespace column, so every row written before the
      // upgrade carries NULL. Isolated mode must not show them; filter mode is
      // soft scoping and hiding a user's own history would look like data loss.
      const scope = !namespace
        ? undefined
        : brain.getNamespaceMode() === 'isolated'
          ? eq(schema.sessions.namespace, namespace)
          : or(eq(schema.sessions.namespace, namespace), isNull(schema.sessions.namespace));
      return db.select().from(schema.sessions)
        .where(scope)
        .orderBy(desc(schema.sessions.startedAt)).limit(100);
    },
  });

  // POST /api/sessions — create session
  app.post<{ Body: { source: string; context?: Record<string, unknown> } }>('/sessions', {
    schema: {
      tags: ['memory'],
      summary: 'Create a new session',
      body: {
        type: 'object',
        required: ['source'],
        properties: {
          source: { type: 'string' },
          context: { type: 'object' },
        },
      },
    },
    handler: async (req, reply) => {
      const id = await brain.createSession(req.body.source, req.body.context);
      notifySyncWrite();
      reply.code(201);
      return { id };
    },
  });
};
