/**
 * What a memory says is its name and its text. "May be restarted at any time"
 * means something else for web-1 than for web-2. Whatever compares two memories
 * or shows one to an AI goes by the functions below.
 */

/** The fields a statement is made of. */
export interface StatementFields {
  content: string;
  concept?: string | null;
  triggerPattern?: string | null;
  actionPattern?: string | null;
}

const plain = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Whether a text opens with a name, as it does with every label Engram takes from the text itself. */
function opensWith(text: string, name: string): boolean {
  // Neither Markdown marks nor the "User:" of a transcript are part of a name.
  const start = (value: string) => plain(value.replace(/^\s*(?:User|Assistant):/i, '')).replace(/^[^\p{L}\p{N}]+/u, '').toLowerCase();
  const wanted = start(name), given = start(text);
  if (!given.startsWith(wanted)) return false;
  // "web-1" is not the name in "web-10 is gone". Engram's own labels are cut at 60 characters, even inside a word.
  return wanted.length >= 59 || !/^[-_/]?[\p{L}\p{N}]/u.test(given.slice(wanted.length));
}

/**
 * What a reader of the text alone would miss: the name it was stored under, and
 * for a rule when it applies and what to do. Undefined when the text has it all.
 */
export function memoryName(memory: StatementFields): string | undefined {
  const { content, triggerPattern, actionPattern } = memory;
  // Up to 0.21 a label could end in half an emoji, which SQLite returns as U+FFFD.
  const concept = memory.concept?.replace(/\s*�+$/, '').trim();
  const rule = [triggerPattern, actionPattern].filter((part): part is string => !!part?.trim());
  const text = plain(content).toLowerCase();
  const told = rule.every((part) => text.includes(plain(part).toLowerCase()));
  return [
    ...(concept && !opensWith(content, concept) ? [concept] : []),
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
