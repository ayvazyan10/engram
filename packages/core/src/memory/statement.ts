/**
 * What a memory says is its name and its text. "May be restarted at any time"
 * means something else for web-1 than for web-2. Whatever compares two memories
 * or shows one to an AI goes by the functions below.
 */

import { cutText } from '../db/index.js';

/** The fields a statement is made of. */
export interface StatementFields {
  content: string;
  concept?: string | null;
  triggerPattern?: string | null;
  actionPattern?: string | null;
  /** These two tell a name from a label an older version left, see `ownConcept`. */
  source?: string | null;
  createdAt?: string | null;
}

const plain = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Whether a text opens with a name, as it does with every label Engram takes from the text itself. */
function opensWith(text: string, name: string): boolean {
  // Neither Markdown marks nor the "User:" of a transcript are part of a name.
  const start = (value: string) => plain(value.replace(/^\s*(?:User|Assistant):/i, '')).replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase();
  const wanted = start(name), given = start(text);
  if (!given.startsWith(wanted)) return false;
  // "web-1" is not the name in "web-10 is gone". Engram's own labels are cut at 60 characters, even inside a word.
  return name.length >= 59 || !/^[-_/]?[\p{L}\p{N}]/u.test(given.slice(wanted.length));
}

/** A label for a text without a name: the first five words of its first sentence, up to 60 characters. */
export function extractConcept(content: string): string | null {
  // Strip "User:" / "Assistant:" prefixes
  const text = content.replace(/^(User|Assistant):\s*/gi, '').trim();
  // If very short or just punctuation/emoji, skip
  if (text.length < 5 || !/[a-zA-Zа-яА-ЯёЁ]{3,}/.test(text)) return null;
  // Take first sentence or up to 60 chars
  const firstSentence = text.split(/[.!?\n]/)[0]?.trim() ?? text;
  const label = cutText(firstSentence, 60).trim();
  // Truncate to ~5 words
  const words = label.split(/\s+/).slice(0, 5).join(' ');
  return words.length >= 3 && /[\p{L}\p{N}]/u.test(words) ? words : null;
}

/** The concept a memory has after its text was corrected: a label follows the text, a name stays. */
export function conceptAfterEdit(concept: string | null, before: string, after: string): string | null {
  // Up to 0.21 an automatic label could end in half an emoji, which SQLite returns as U+FFFD.
  return (concept?.replace(/\s*\uFFFD+$/, '') ?? null) === extractConcept(before) ? extractConcept(after) : concept;
}

/** Release 0.12.2. Before it, a corrected text kept the label of the text it replaced. */
const LABELS_FOLLOW_SINCE = '2026-11-15T15:28:32.000Z';

/**
 * The concept, if it can be told as the name of the memory. Two kinds of rows from older versions have
 * one that says something wrong. It stays stored, and only these two are left out:
 * a summary Engram merged has the name of one of its events, and its text names them all;
 * five words the text does not begin with are, on a row from before 0.12.2, the label of a text since corrected.
 */
function ownConcept({ concept, content, source, createdAt }: StatementFields): string | undefined {
  // Up to 0.21 a label could end in half an emoji, which SQLite returns as U+FFFD.
  const name = concept?.replace(/\s*\uFFFD+$/, '').trim();
  if (!name || !/[\p{L}\p{N}]/u.test(name) || opensWith(content, name) || source === 'consolidation') return undefined;
  return createdAt && createdAt < LABELS_FOLLOW_SINCE && name.split(/\s+/).length === 5 ? undefined : name;
}

/**
 * What a reader of the text alone would miss: the name it was stored under, and
 * for a rule when it applies and what to do. Undefined when the text has it all.
 */
export function memoryName(memory: StatementFields): string | undefined {
  const { content, triggerPattern, actionPattern } = memory;
  const concept = ownConcept(memory);
  const rule = [triggerPattern, actionPattern].filter((part): part is string => !!part?.trim());
  const text = plain(content).toLowerCase();
  const told = rule.every((part) => text.includes(plain(part).toLowerCase()));
  return [
    ...(concept ? [concept] : []),
    ...(told ? [] : [rule.map((part) => part.trim()).join(' → ')]),
  ].join(': ') || undefined;
}

/** A memory as it is told to an AI: the name, then the text or its summary. */
export function memoryStatement(memory: StatementFields, text = memory.content): string {
  const name = memoryName(memory);
  return name ? `${name}: ${text}` : text;
}

/** Engram's one rule for "the same": equal name and text, apart from white space and a final full stop. */
export function sameStatement(a: StatementFields, b: StatementFields): boolean {
  const said = (memory: StatementFields) => plain(memoryStatement(memory)).replace(/ ?\.$/, '');
  return said(a) === said(b);
}
