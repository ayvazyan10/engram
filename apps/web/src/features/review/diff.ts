/** One run of text in a pair card: `changed` runs get the highlighter. */
export interface DiffRun {
  text: string;
  changed: boolean;
}

/**
 * Words compared per side, from the first difference to the last one. The LCS
 * table is words × words, so this keeps the worst case at 360k cells; text past
 * the cap is shown unmarked, and the result says so with `cut`.
 */
export const DIFF_WORD_CAP = 600;

/**
 * A word-level diff of two memories: each side's text as runs, where a
 * changed run is a stretch of words the other side does not share (by longest
 * common subsequence). Whitespace between two changed words joins their run,
 * so the highlighter lays one stroke over a phrase rather than one per word.
 */
export function wordDiff(a: string, b: string): { a: DiffRun[]; b: DiffRun[]; changed: number; cut: boolean } {
  const A = tokens(a);
  const B = tokens(b);
  const allA = A.filter(isWord);
  const allB = B.filter(isWord);
  // What both begin and end with is the same, however long it is.
  const shorter = Math.min(allA.length, allB.length);
  let start = 0;
  while (start < shorter && allA[start] === allB[start]) start++;
  let end = 0;
  while (end < shorter - start && allA[allA.length - 1 - end] === allB[allB.length - 1 - end]) end++;
  const wa = allA.slice(start, allA.length - end).slice(0, DIFF_WORD_CAP);
  const wb = allB.slice(start, allB.length - end).slice(0, DIFF_WORD_CAP);
  const n = wa.length;
  const m = wb.length;
  const cut = start + n + end < allA.length || start + m + end < allB.length;

  // Suffix LCS lengths, one flat array.
  const dp = new Uint16Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[at(i, j)] = wa[i] === wb[j] ? dp[at(i + 1, j + 1)]! + 1 : Math.max(dp[at(i + 1, j)]!, dp[at(i, j + 1)]!);
    }
  }

  const keepA = new Array<boolean>(allA.length).fill(true).fill(false, start, start + n);
  const keepB = new Array<boolean>(allB.length).fill(true).fill(false, start, start + m);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (wa[i] === wb[j]) {
      keepA[start + i++] = true;
      keepB[start + j++] = true;
    } else if (dp[at(i + 1, j)]! >= dp[at(i, j + 1)]!) i++;
    else j++;
  }

  const changed = keepA.filter((k) => !k).length + keepB.filter((k) => !k).length;
  return { a: runs(A, keepA), b: runs(B, keepB), changed, cut };
}

function isWord(token: string): boolean {
  return !/^\s+$/.test(token);
}

/** Words and the whitespace between them. */
function tokens(text: string): string[] {
  return text.split(/(\s+)/).filter((t) => t !== '');
}

function runs(all: string[], keep: boolean[]): DiffRun[] {
  const out: DiffRun[] = [];
  const push = (text: string, changed: boolean) => {
    const last = out[out.length - 1];
    if (last && last.changed === changed) last.text += text;
    else out.push({ text, changed });
  };
  let w = 0;
  all.forEach((token, k) => {
    if (isWord(token)) {
      push(token, !keep[w++]);
      return;
    }
    // Space inside a changed phrase stays highlighted; at its edges it does not.
    const prevChanged = w > 0 && !keep[w - 1];
    const nextChanged = w < keep.length && !keep[w] && k < all.length - 1;
    push(token, prevChanged && nextChanged);
  });
  return out;
}
