/**
 * ContradictionDetector — nominates possible conflicts for model verification.
 *
 * How it works:
 *   1. When a new memory is stored, find highly similar existing memories (same topic).
 *   2. Analyze content for negation/contradiction signals.
 *   3. Record possible conflicts with suggested resolution strategies.
 *
 * This is a heuristic system — it uses embedding similarity to find candidates,
 * then pattern-based analysis to nominate unverified candidates. The connected model
 * judges whether each candidate actually contradicts.
 */

import { and, inArray, isNull } from 'drizzle-orm';
import { getDb, schema } from '../db/index.js';
import type { Memory } from '../db/schema.js';
import { similarityLimits } from '../embedding/Embedder.js';
import type { VectorSearch } from '../retrieval/VectorSearch.js';
import {
  assertBoolean,
  assertNoUnknownKeys,
  assertNumberInRange,
  assertOneOf,
  assertPlainObject,
} from './configValidation.js';
import type { NumericRange } from './configValidation.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export type ResolutionStrategy =
  | 'keep_newest'    // Archive the old memory, keep the new one
  | 'keep_oldest'    // Keep the old memory, archive the new one
  | 'keep_important' // Keep whichever has higher importance
  | 'keep_both'      // Keep both but link them with 'contradicts' edge
  | 'manual';        // Flag for human review, take no action

/** Every strategy, as runtime values a caller's input can be checked against. */
export const RESOLUTION_STRATEGIES: readonly ResolutionStrategy[] = [
  'keep_newest',
  'keep_oldest',
  'keep_important',
  'keep_both',
  'manual',
];

export interface Contradiction {
  /** The new memory that triggered the contradiction */
  newMemoryId: string;
  /** The existing memory it contradicts */
  existingMemoryId: string;
  /** Cosine similarity between the two (high = same topic) */
  similarity: number;
  /** Contradiction confidence score (0.0–1.0) */
  confidence: number;
  /** Signals that contributed to the detection */
  signals: ContradictionSignal[];
  /** Suggested resolution strategy */
  suggestedStrategy: ResolutionStrategy;
}

export interface ContradictionSignal {
  /** Signal type */
  type: 'negation' | 'value_change' | 'temporal_override' | 'opposite_sentiment';
  /** Human-readable description */
  description: string;
  /** How much this signal contributed (0.0–1.0) */
  weight: number;
}

export interface ContradictionCheckResult {
  /** Whether any unverified candidates were found (legacy field name). */
  hasContradictions: boolean;
  /** Unverified candidates, ordered by confidence (legacy field name). */
  contradictions: Contradiction[];
  /** How many candidate memories were evaluated */
  candidatesChecked: number;
  /** Check duration in milliseconds */
  latencyMs: number;
}

export interface ContradictionConfig {
  /** Enable/disable contradiction checking on store (default: true) */
  enabled: boolean;
  /** Minimum similarity to consider two memories as same-topic candidates (default: follows the embedding model) */
  similarityThreshold: number;
  /** Minimum contradiction confidence to flag (default: 0.4) */
  confidenceThreshold: number;
  /** Maximum number of candidate memories to evaluate (default: 10) */
  maxCandidates: number;
  /** Default resolution strategy when auto-resolving (default: 'keep_both') */
  defaultStrategy: ResolutionStrategy;
  /** Legacy option (default: false); never resolves unverified candidates. */
  autoResolve: boolean;
}

export const DEFAULT_CONTRADICTION_CONFIG: ContradictionConfig = {
  enabled: true,
  similarityThreshold: 0.65,
  confidenceThreshold: 0.4,
  maxCandidates: 10,
  defaultStrategy: 'keep_both',
  autoResolve: false,
};

// ─── Validation ──────────────────────────────────────────────────────────────

/** Names this config in every validation message. */
const LABEL = 'contradiction config';

/**
 * Bounds every merged config has to satisfy.
 *
 * `maxCandidates` is the sharp one: it becomes the topK of the vector search
 * this detector runs on the store() hot path, so a fractional or non-positive
 * value silently changes how many candidates every write is checked against.
 */
const CONTRADICTION_RANGES = {
  similarityThreshold: { min: 0, max: 1 },
  confidenceThreshold: { min: 0, max: 1 },
  maxCandidates: { min: 1, max: 10_000, integer: true },
} as const satisfies Record<string, NumericRange>;

const CONTRADICTION_KEYS: readonly string[] = [
  ...Object.keys(CONTRADICTION_RANGES),
  'enabled',
  'defaultStrategy',
  'autoResolve',
];

/**
 * Merge a partial config over a base and validate the result.
 *
 * Fields are copied one by one rather than spread, so an unknown key or an
 * explicit `undefined` cannot reach the detector. Throws on anything it could
 * not work with, leaving the caller with the config it already had — the bare
 * spread this replaces took whatever it was handed, and in-process callers
 * (MCP tools, library consumers) never pass through the REST schema that now
 * guards the HTTP surface.
 */
export function mergeContradictionConfig(
  partial: Partial<ContradictionConfig>,
  base: ContradictionConfig = DEFAULT_CONTRADICTION_CONFIG,
): ContradictionConfig {
  assertNoUnknownKeys(LABEL, assertPlainObject(LABEL, partial), CONTRADICTION_KEYS);

  const merged: ContradictionConfig = {
    enabled: partial.enabled ?? base.enabled,
    similarityThreshold: partial.similarityThreshold ?? base.similarityThreshold,
    confidenceThreshold: partial.confidenceThreshold ?? base.confidenceThreshold,
    maxCandidates: partial.maxCandidates ?? base.maxCandidates,
    defaultStrategy: partial.defaultStrategy ?? base.defaultStrategy,
    autoResolve: partial.autoResolve ?? base.autoResolve,
  };

  assertBoolean(LABEL, 'enabled', merged.enabled);
  assertBoolean(LABEL, 'autoResolve', merged.autoResolve);
  assertOneOf(LABEL, 'defaultStrategy', merged.defaultStrategy, RESOLUTION_STRATEGIES);
  for (const [field, range] of Object.entries(CONTRADICTION_RANGES)) {
    assertNumberInRange(
      LABEL,
      field,
      merged[field as keyof typeof CONTRADICTION_RANGES],
      range as NumericRange,
    );
  }

  return merged;
}

// ─── Negation & Contradiction Patterns ───────────────────────────────────────

/** Words/phrases that negate or reverse meaning. */
const NEGATION_WORDS = new Set([
  'not', 'no', 'never', 'none', 'neither', 'nor', 'nothing',
  'nowhere', 'nobody', 'cannot', "can't", "don't", "doesn't",
  "didn't", "won't", "wouldn't", "shouldn't", "couldn't", "isn't",
  "aren't", "wasn't", "weren't", "hasn't", "haven't", "hadn't",
  'не', 'нет', 'ни', 'никогда', 'никто', 'ничего', 'нигде', 'нельзя',
]);

/** Patterns that indicate value/state changes. */
const CHANGE_PATTERNS = [
  /(?:changed|updated|switched|migrated|moved|renamed)\s+(?:from|to)\b/i,
  /(?:no longer|not anymore|stopped|quit|dropped|removed|replaced)\b/i,
  /(?:instead of|rather than|as opposed to)\b/i,
  /(?:previously|formerly|used to|was|were)\s+.*?(?:now|currently|today)\b/i,
  /(?:now|currently|today)\s+.*?(?:previously|formerly|used to|was|were)\b/i,
  // \b knows only ASCII letters, so Cyrillic words need explicit boundaries.
  /(?<!\p{L})(?:больше не|уже не|вместо|перестал\p{L}*|замен[её]н\p{L}*|перенес[её]н\p{L}*|переименован\p{L}*)(?!\p{L})/iu,
  /(?<!\p{L})(?:раньше|прежде|ранее)(?!\p{L}).*?(?<!\p{L})(?:теперь|сейчас)(?!\p{L})/iu,
  /(?<!\p{L})(?:теперь|сейчас)(?!\p{L}).*?(?<!\p{L})(?:раньше|прежде|ранее)(?!\p{L})/iu,
];

/** Opposite sentiment pairs. */
const SENTIMENT_OPPOSITES: Array<[RegExp, RegExp]> = [
  [/\b(?:likes?|loves?|prefers?|enjoys?|favou?rs?)\b/i, /\b(?:hates?|dislikes?|avoids?|despises?)\b/i],
  [/\b(?:enabled?|active|on|true|yes)\b/i, /\b(?:disabled?|inactive|off|false|no)\b/i],
  [/\b(?:good|great|excellent|positive)\b/i, /\b(?:bad|terrible|awful|negative)\b/i],
  [/\b(?:correct|right|accurate|true)\b/i, /\b(?:incorrect|wrong|inaccurate|false)\b/i],
  [/\b(?:allow|permit|accept)\b/i, /\b(?:deny|reject|refuse|block|forbid)\b/i],
  [/\b(?:increase|raise|grow|more)\b/i, /\b(?:decrease|lower|shrink|less|fewer)\b/i],
  // Cues are tested against single lowercase words.
  [/^(?:нравится|люб(?:ит|лю|ят)|предпочита\p{L}+)$/u, /^(?:ненавид\p{L}+|избега\p{L}+)$/u],
  [/^включ(?!ая$)\p{L}+$/u, /^(?:выключ|отключ)\p{L}+$/u],
  [/^разреш\p{L}+$/u, /^запре(?:т|щ)\p{L}*$/u],
];

// ─── Detector ────────────────────────────────────────────────────────────────

export class ContradictionDetector {
  private config: ContradictionConfig;
  /** The similarity threshold somebody set. Without one it follows the embedding model. */
  private similarityThreshold: number | undefined;

  constructor(config: Partial<ContradictionConfig> = {}) {
    // Validated here too, not only in updateConfig: a config rejected at
    // construction is a caller error reported at the call, rather than a
    // detector that looks fine until the first store().
    this.config = mergeContradictionConfig(config);
    this.similarityThreshold = config.similarityThreshold;
  }

  /** Get the current config. */
  getConfig(): ContradictionConfig {
    return { ...this.config, similarityThreshold: this.similarityThreshold ?? similarityLimits().contradiction };
  }

  /** Update config at runtime. */
  updateConfig(partial: Partial<ContradictionConfig>): void {
    // Merged and validated before assignment, so a rejected update leaves the
    // previous config exactly as it was.
    this.config = mergeContradictionConfig(partial, this.config);
    this.similarityThreshold = partial.similarityThreshold ?? this.similarityThreshold;
  }

  /**
   * Check a new memory's content against existing memories for contradictions.
   *
   * @param newContent    The text of the new memory
   * @param newEmbedding  Pre-computed embedding vector for the new memory
   * @param newMemoryId   ID of the newly stored memory
   * @param vectorSearch  Vector search index for finding candidates
   * @param namespace     Current namespace scope (optional)
   * @param newSource     Source of the new memory (optional)
   * @param newTags       Tags of the new memory as a JSON array (optional)
   */
  async check(
    newContent: string,
    newEmbedding: Float32Array,
    newMemoryId: string,
    vectorSearch: VectorSearch,
    namespace?: string | null,
    newSource?: string | null,
    newTags?: string | null,
  ): Promise<ContradictionCheckResult> {
    const start = Date.now();

    if (!this.config.enabled) {
      return { hasContradictions: false, contradictions: [], candidatesChecked: 0, latencyMs: 0 };
    }

    // Step 1: Find same-topic candidates via vector similarity
    const candidates = vectorSearch.search(
      newEmbedding,
      this.config.maxCandidates + 1, // +1 to account for self
      this.getConfig().similarityThreshold,
      undefined, // all types
      namespace,
    );

    // Exclude self
    const others = candidates.filter((c) => c.id !== newMemoryId);

    if (others.length === 0) {
      return { hasContradictions: false, contradictions: [], candidatesChecked: 0, latencyMs: Date.now() - start };
    }

    // Step 2: Load candidate memory contents from DB
    const db = getDb();
    const contradictions: Contradiction[] = [];

    // Load every candidate in one query. This runs on the store() hot path, so
    // one round-trip per candidate directly slowed down every write.
    const candidateIds = others.map((c) => c.id);
    const existingRows = candidateIds.length
      ? await db
          .select()
          .from(schema.memories)
          .where(and(inArray(schema.memories.id, candidateIds), isNull(schema.memories.archivedAt)))
      : [];
    const existingById = new Map(existingRows.map((r) => [r.id, r]));

    for (const candidate of others) {
      const existing = existingById.get(candidate.id);
      if (!existing) continue;
      // Summaries Engram merges from events are logs of different moments, not claims to compare.
      if (newSource === 'consolidation' && existing.source === 'consolidation') continue;
      // Raw sessions are progress logs, often of one conversation. Their facts are compared once distilled;
      // resolving a pair of raw sessions could archive one before that.
      if (newTags?.includes('"pending-distill"') && existing.tags.includes('"pending-distill"')) continue;

      // Step 3: Analyze content for contradiction signals
      const signals = this.analyzeContradiction(newContent, existing.content);
      const confidence = this.computeConfidence(signals, candidate.similarity);

      if (confidence >= this.config.confidenceThreshold) {
        contradictions.push({
          newMemoryId,
          existingMemoryId: existing.id,
          similarity: Math.round(candidate.similarity * 1000) / 1000,
          confidence: Math.round(confidence * 1000) / 1000,
          signals,
          suggestedStrategy: this.suggestStrategy(existing, confidence),
        });
      }
    }

    // Sort by confidence descending
    contradictions.sort((a, b) => b.confidence - a.confidence);

    return {
      hasContradictions: contradictions.length > 0,
      contradictions,
      candidatesChecked: others.length,
      latencyMs: Date.now() - start,
    };
  }

  /**
   * Analyze two pieces of content for contradiction signals.
   */
  analyzeContradiction(newContent: string, existingContent: string): ContradictionSignal[] {
    if (newContent.trim() === existingContent.trim()) return [];
    const signals: ContradictionSignal[] = [];
    const wordsA = this.tokenize(newContent);
    const wordsB = this.tokenize(existingContent);
    const overlap = this.overlapRatio(wordsA, wordsB);
    const sharedSubject = overlap > 0.3;

    // Signal 1: Negation — one text negates what the other states
    const negationScore = this.detectNegation(wordsA, wordsB, overlap);
    if (negationScore > 0) {
      signals.push({
        type: 'negation',
        description: 'Content contains negation of existing statement',
        weight: negationScore,
      });
    }

    // Signal 2: Value change — explicit "changed from X to Y" patterns
    const changeScore = this.detectValueChange(newContent, existingContent, sharedSubject);
    if (changeScore > 0) {
      signals.push({
        type: 'value_change',
        description: 'Content indicates a value or state change',
        weight: changeScore,
      });
    }

    // Signal 3: Temporal override — newer info supersedes older
    const temporalScore = sharedSubject ? this.detectTemporalOverride(newContent, existingContent) : 0;
    if (temporalScore > 0) {
      signals.push({
        type: 'temporal_override',
        description: 'Newer content appears to update/override older information',
        weight: temporalScore,
      });
    }

    // Signal 4: Opposite sentiment — "likes X" vs "hates X"
    const sentimentScore = this.detectOppositeSentiment(newContent, existingContent);
    if (sentimentScore > 0) {
      signals.push({
        type: 'opposite_sentiment',
        description: 'Content expresses opposite sentiment about the same subject',
        weight: sentimentScore,
      });
    }

    return signals;
  }

  // ─── Signal Detection Methods ──────────────────────────────────────────────

  /**
   * Detect negation between two texts.
   * Compares word overlap, looking for cases where one text negates
   * a statement in the other.
   */
  private detectNegation(wordsA: string[], wordsB: string[], overlapRatio: number): number {
    const negA = wordsA.filter((w) => NEGATION_WORDS.has(w)).length;
    const negB = wordsB.filter((w) => NEGATION_WORDS.has(w)).length;

    // If one has negation and the other doesn't (or different counts), with high overlap
    if (overlapRatio > 0.3 && negA !== negB) {
      return Math.min(1.0, overlapRatio * 0.8 + 0.2);
    }

    return 0;
  }

  /** Detect changed numbers or a change phrase about a shared subject. */
  private detectValueChange(a: string, b: string, sharedSubject: boolean): number {
    // A changed number in the same statement is a value change even without
    // an explicit "changed to" phrase (for example, "port 4901" / "port 4902").
    const numbers = /\b\d+(?:\.\d+)*\b/g;
    const valuesA = a.match(numbers) ?? [];
    const valuesB = b.match(numbers) ?? [];
    const changedNumber = valuesA.length > 0 && valuesB.length > 0
      && valuesA.join('|') !== valuesB.join('|')
      && this.tokenize(a.replace(numbers, 'number')).join(' ')
        === this.tokenize(b.replace(numbers, 'number')).join(' ');
    const changes = sharedSubject ? CHANGE_PATTERNS.filter((p) => p.test(a) || p.test(b)).length : 0;
    return Math.min(1, (changedNumber ? 0.6 : 0) + changes * 0.3);
  }

  /**
   * Detect temporal override signals.
   * Looks for "now X" vs "was Y" or explicit date comparisons.
   */
  private detectTemporalOverride(newContent: string, existingContent: string): number {
    const temporalNew = /\b(now|currently|today|as of|starting|going forward)\b/i.test(newContent)
      || /(?<!\p{L})(?:теперь|сейчас|сегодня|отныне)(?!\p{L})/iu.test(newContent);
    const temporalOld = /\b(was|were|used to|previously|formerly|before)\b/i.test(existingContent)
      || /(?<!\p{L})(?:был[аои]?|раньше|прежде|ранее)(?!\p{L})/iu.test(existingContent);

    if (temporalNew && temporalOld) return 0.6;
    if (temporalNew) return 0.3;
    return 0;
  }

  /**
   * Detect opposite sentiment about the same subject.
   */
  private detectOppositeSentiment(a: string, b: string): number {
    const clauses = (text: string) => text.split(/[.!?;,\n]+/).map((clause) => this.tokenize(clause));
    const clausesA = clauses(a);
    const clausesB = clauses(b);
    // Take up to four words on each side of a cue, within the same clause.
    const contexts = (parts: string[][], cue: RegExp) => parts.flatMap((words) =>
      words.flatMap((word, i) => cue.test(word)
        ? [[...words.slice(Math.max(0, i - 4), i), ...words.slice(i + 1, i + 5)]]
        : []));
    const opposed = (cueA: RegExp, cueB: RegExp) => {
      const nearbyA = contexts(clausesA, cueA);
      if (nearbyA.length === 0) return false;
      const nearbyB = contexts(clausesB, cueB);
      return nearbyA.some((left) => nearbyB.some((right) => this.overlapRatio(left, right) > 0.5));
    };
    const matches = SENTIMENT_OPPOSITES.filter(([pos, neg]) => opposed(pos, neg) || opposed(neg, pos));
    return Math.min(1, matches.length * 0.5);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private overlapRatio(wordsA: string[], wordsB: string[]): number {
    // Cyrillic words change their endings with case and gender: compare the first five letters.
    const content = (words: string[]) => new Set(words.filter((w) => !NEGATION_WORDS.has(w) && w.length > 3)
      .map((w) => w.replace(/^(\p{Script=Cyrillic}{5})\p{L}+$/u, '$1')));
    const contentA = content(wordsA);
    const contentB = content(wordsB);
    const overlap = [...contentA].filter((w) => contentB.has(w)).length;
    return overlap / Math.max(contentA.size, contentB.size, 1);
  }

  /**
   * Compute overall contradiction confidence from signals and similarity.
   */
  private computeConfidence(signals: ContradictionSignal[], similarity: number): number {
    if (signals.length === 0) return 0;

    // Weighted average of signal weights
    const signalScore = signals.reduce((sum, s) => sum + s.weight, 0) / signals.length;

    // Higher similarity means they're about the same topic — amplifies contradiction.
    // Similarity above threshold is already guaranteed, so normalize to 0–1 range
    // above threshold.
    //
    // The zero-headroom case is guarded rather than divided through: a
    // similarityThreshold of exactly 1 is inside the documented [0, 1] range and
    // the REST schema accepts it, but it makes this a 0/0 — NaN confidence, so
    // `confidence >= confidenceThreshold` is false for everything and detection
    // is silently off. At that threshold every surviving candidate is by
    // definition maximally relevant, so 1 is the right answer.
    const headroom = 1 - this.getConfig().similarityThreshold;
    const topicRelevance = headroom > 0
      ? Math.min(1.0, (similarity - this.getConfig().similarityThreshold) / headroom)
      : 1;

    // Final confidence = signal strength × topic relevance, with signal count bonus
    const countBonus = Math.min(0.2, signals.length * 0.05);
    return Math.min(1.0, signalScore * (0.6 + 0.4 * topicRelevance) + countBonus);
  }

  /**
   * Suggest a resolution strategy based on the existing memory and confidence.
   */
  private suggestStrategy(existing: Memory, confidence: number): ResolutionStrategy {
    // High confidence + semantic memory = likely a fact update → keep newest
    if (confidence > 0.7 && existing.type === 'semantic') {
      return 'keep_newest';
    }

    // High importance existing memory → keep both and let human decide
    if ((existing.importance ?? 0.5) >= 0.8) {
      return 'keep_both';
    }

    if (confidence >= 0.6 && this.config.defaultStrategy === 'manual') {
      return 'manual';
    }

    return confidence > 0.7 ? this.config.defaultStrategy : 'keep_both';
  }

  /**
   * Tokenize text into lowercase words.
   */
  private tokenize(text: string): string[] {
    return text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}']/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 0);
  }
}
