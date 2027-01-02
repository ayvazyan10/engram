/**
 * Plain-text rendering of memory/reflection bodies (H4, H1).
 *
 * Everything this dashboard displays as a "concept" or a "body" arrives as
 * Markdown written by an LLM — the reflection writer emits headings and bold
 * runs, and so does anything stored through `store_reflection`. Every surface
 * printed that source verbatim, so cards opened with a literal
 * `# Memory Analysis: … **Most Significant Contradiction:**`.
 *
 * Deliberately NOT a Markdown renderer: the bundle is already over budget and
 * nothing here needs rich text. This strips the syntax that leaks through and
 * leaves the words, which is all these one-to-three-line surfaces can show
 * anyway.
 *
 * Only `*`-flavoured emphasis is unwrapped. `_`-flavoured emphasis is left
 * alone on purpose: `some_snake_case_name` would otherwise be mangled into
 * `somesnakecasename`, and the writers in play here all use asterisks.
 */

/** Fenced code blocks: drop the fence + info string, keep the code. */
const FENCE = /```[a-zA-Z0-9+#.-]*\r?\n?/g;
/** ATX heading marker at the start of any line: `#` … `######` + space. */
const HEADING = /^[ \t]{0,3}#{1,6}[ \t]+/gm;
/** `**bold**` → `bold`. */
const BOLD = /\*\*([^*]+)\*\*/g;
/** `*em*` → `em`. Single line only, so a stray asterisk can't swallow a
 *  paragraph. */
const EM = /\*([^*\n]+)\*/g;
/** `` `code` `` → `code`. */
const CODE = /`([^`\n]+)`/g;
const WHITESPACE = /\s+/g;

/**
 * Markdown source → one line of readable prose, whitespace collapsed.
 *
 * Total, not best-effort: safe on '' and on text that contains no Markdown at
 * all (in which case it is just a whitespace collapse).
 */
export function toPlainText(value: string): string {
  if (!value) return '';
  return value
    .replace(FENCE, ' ')
    .replace(HEADING, '')
    .replace(BOLD, '$1')
    .replace(EM, '$1')
    .replace(CODE, '$1')
    .replace(WHITESPACE, ' ')
    .trim();
}

/**
 * What a memory is called where one line stands for it: its concept, or the
 * start of its text. A mirrored note file opens with `---`, which is no name:
 * its own description is, as on the map.
 */
export function nameOf({ concept, content }: { concept: string | null; content: string }): string {
  if (concept && /[\p{L}\p{N}]/u.test(concept)) return toPlainText(concept);
  const field = (key: string) => new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(content)?.[1]?.trim().replace(/^(["'])(.*)\1$/, '$2');
  const own = /^---\r?\n/.test(content) ? (field('description') ?? field('name')) : undefined;
  return toPlainText(own || content);
}

/**
 * A memory's text with the name it was stored under, unless the text begins
 * with it: "Port 4901" alone does not say of which server. An AI is told the
 * same way, by `memoryStatement` in core, and what it leaves out as no name of
 * this memory (`ownConcept`) is left out here.
 */
export function namedText(
  { concept, content, source, createdAt }: { concept: string | null; content: string; source?: string | null; createdAt?: string }, strip = toPlainText,
): string {
  const text = strip(content);
  const start = (value: string) => value.replace(/^\s*(?:User|Assistant):/i, '').replace(WHITESPACE, ' ').trim().replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase();
  const given = (concept ?? '').replace(/\s*\uFFFD+$/, '').trim();
  const name = start(given);
  const rest = start(content);
  // "web-1" is not the name in "web-10 is gone". Engram's own labels are cut at 60 characters, even inside a word.
  const told = rest.startsWith(name) && (given.length >= 59 || !/^[-_/]?[\p{L}\p{N}]/u.test(rest.slice(name.length)));
  const foreign = source === 'consolidation'
    || (!!createdAt && createdAt < '2026-11-15T15:28:32.000Z' && given.split(WHITESPACE).length === 5);
  return !/[\p{L}\p{N}]/u.test(given) || told || foreign ? text : `${strip(given)}: ${text}`;
}

/**
 * Markdown source → readable text that keeps its paragraphs and lists: the
 * same syntax stripped as `toPlainText`, but line breaks stay (runs of blank
 * lines become one) for a reader that shows the whole memory.
 */
export function toReadableText(value: string): string {
  if (!value) return '';
  return value
    .replace(FENCE, '')
    .replace(HEADING, '')
    .replace(BOLD, '$1')
    .replace(EM, '$1')
    .replace(CODE, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Truncate to at most `max` characters, ALWAYS marking that it happened (F7).
 *
 * The ellipsis is the whole point: NeuronLabels used a bare `slice(0, 34)` and
 * drew "Codex must use Engram as" and "CORRECTION: AI Cartoon Studio no l" as
 * if those were the labels. A cut with no mark is not a truncation, it is a
 * different string presented as the real one. The `…` counts against `max`, so
 * the result never exceeds the caller's budget.
 */
export function truncateLabel(value: string, max: number): string {
  if (max <= 0) return '';
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Characters of `content` kept on a row that has no concept of its own.
 *  Unchanged from what the sidebar row always showed. */
export const CONTENT_SLICE_LENGTH = 40;

/** Upper bound on the second line. The row also clips with a CSS ellipsis —
 *  this only keeps the rendered string itself bounded. */
export const EXCERPT_MAX_LENGTH = 140;

/** Separators an LLM puts between a concept and the sentence that follows it,
 *  stripped along with the concept so the excerpt starts on a word. */
const LEADING_SEPARATORS = /^[\s:;,.\-—–|>»]+/;

export interface MemoryRowText {
  /** Line one: the concept, or a slice of the content when there is none. */
  primary: string;
  /** Line two: a distinct excerpt of the content, or the source. '' when the
   *  record has neither — the caller drops the line entirely. */
  secondary: string;
}

/**
 * The two lines a memory row shows (H1).
 *
 * The sidebar rendered `concept ?? content.slice(0, 40)` and a date, which
 * made 30% of 200 rows byte-identical to another row: `# Trend Analysis`
 * appeared 18 times, `# Knowledge Gap Analysis` 18, `# Pattern Analysis` 12,
 * and several of those shared a date too. The concept is the *category* of
 * these records, not their content, so it cannot be the only thing on the
 * row.
 *
 * With a concept: the concept leads, and the body follows on line two with
 * that same concept stripped off its front (the body almost always repeats it
 * as its heading) so the second line carries new information rather than
 * echoing the first.
 *
 * Without a concept: line one keeps the content slice it always showed, and
 * line two carries `source`, which is the only other thing that distinguishes
 * such a row.
 */
export function memoryRowText(record: {
  concept: string | null;
  content: string;
  source: string | null;
}): MemoryRowText {
  const body = toPlainText(record.content);
  const concept = toPlainText(record.concept ?? '');

  if (!concept) {
    return {
      primary: body.slice(0, CONTENT_SLICE_LENGTH),
      secondary: record.source ?? '',
    };
  }

  const excerpt = stripLeadingConcept(body, concept).slice(0, EXCERPT_MAX_LENGTH);
  return {
    primary: concept,
    secondary: excerpt || record.source || '',
  };
}

/** Drop a leading repeat of `concept` (and the punctuation gluing it to the
 *  sentence) from `body`. Case-insensitive: the heading is often title-cased
 *  where the concept is not. */
function stripLeadingConcept(body: string, concept: string): string {
  if (!concept) return body;
  if (body.slice(0, concept.length).toLowerCase() !== concept.toLowerCase()) return body;
  return body.slice(concept.length).replace(LEADING_SEPARATORS, '');
}
