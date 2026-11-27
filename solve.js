// diff-speed: a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns, for input { old, new }, exactly the patch string
// makefun-diff 1.0.0's diffPatch returns — the same edit script, the same
// hunks, byte for byte — but measurably faster. Same rule, cheaper work:
//
//   * Lines are interned to small integer ids once, so every equality
//     test in the search is an integer compare, not a string compare.
//   * Myers's greedy search runs on typed-array V rows: one Int32Array
//     per edit distance, no path object per cell, no linked list of
//     components. The rows are kept (triangular, about d^2/2 ints) so
//     the winning path is rebuilt by walking them backwards.
//   * The common prefix and suffix are cut before the search, and the
//     search works on index ranges, never on copied slices.
//   * The tie-break is make.fun's, not jsdiff's: where a deletion and an
//     insertion reach the same point, the deletion wins; no diagonal is
//     pruned at the edges; a move past either text's end is no candidate.
//
// The search below mirrors the reference's candidate rule exactly (see
// vendor/makefun-diff/index.js in the kit): at each (d, k) the deletion
// from k-1 is a candidate only while an old line is left to delete, the
// insertion from k+1 only while a new line is left to insert, and the
// winner is the one further into the old text, the deletion on a tie.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

/** The op of a kept, a deleted and an inserted line, as the patch writes them. */
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/**
 * The line table, shared across run() calls in one process: the case
 * generator draws every text from one fixed vocabulary, so most lines of
 * a later case are already tabled by an earlier one and intern in one
 * lookup. Ids stay consistent inside a call (the same line always maps
 * to the same id), which is all the search needs.
 */
const lineTable = new Map();

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function linesOf(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = [];
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** Each distinct line's small integer id, so the search compares ints. */
function intern(lines, table) {
  const ids = new Int32Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    let id = table.get(s);
    if (id === undefined) {
      id = table.size;
      table.set(s, id);
    }
    ids[i] = id;
  }
  return ids;
}

/**
 * The edit runs of the middle slices A[aLo..aHi) into B[bLo..bHi):
 * [{ kind, count }], in order. The forward pass keeps one V row per edit
 * distance d (the old lines consumed after d edits and the snake, for
 * k = -d, -d+2, ..., d), then the winning path is walked backwards
 * through those rows, choosing at each step the same candidate the
 * forward pass chose there.
 */
function middleRuns(A, B, aLo, aHi, bLo, bHi) {
  const n = aHi - aLo;
  const m = bHi - bLo;
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];

  // Views of the middle slices, so the loops index from 0 with no offset.
  const A2 = A.subarray(aLo, aHi);
  const B2 = B.subarray(bLo, bHi);

  // V rows: snaps[d] is an Int32Array of d+1 x values (old lines consumed
  // after d edits and the snake) for k = -d, -d+2, ..., d, at index (k+d)/2.
  // -1 means no path reached that diagonal.
  const snaps = new Array(n + m + 1);
  let x = 0;
  let y = 0;
  while (x < n && y < m && A2[x] === B2[y]) {
    x++;
    y++;
  }
  const s0 = new Int32Array(1);
  s0[0] = x;
  snaps[0] = s0;
  if (x === n && y === m) return x === 0 ? [] : [{ kind: KEEP, count: x }];

  let fd = -1;
  let fk = 0;
  for (let d = 1; d <= n + m; d++) {
    const snap = new Int32Array(d + 1);
    snaps[d] = snap;
    const prev = snaps[d - 1];
    // The two candidates at (d, k) are neighbours in prev: prev[j-1] is
    // the deletion's path, prev[j] the insertion's. As j walks up, the
    // insertion's value of this step is the deletion's of the next, so
    // carry it instead of reading prev twice per cell.
    let rCarry = -1;
    let aCarry = prev[0];
    for (let j = 0; j <= d; j++) {
      const k = 2 * j - d;
      const r = rCarry;
      const a = aCarry;
      const canRemove = r >= 0 && r < n;
      const canAdd = a >= 0 && a - 1 - k < m;
      if (!canRemove && !canAdd) {
        snap[j] = -1;
      } else {
        // The candidate further into the old text, the deletion on a tie:
        // r is the deletion's old lines consumed before the edit, a - 1 the
        // insertion's, so r >= a - 1 compares the two after the edit.
        const byDeletion = canRemove ? r : -2;
        const byInsertion = canAdd ? a - 1 : -2;
        const isDelete = byDeletion >= byInsertion;
        let x0 = isDelete ? r + 1 : a;
        let y0 = x0 - k;
        while (x0 < n && y0 < m && A2[x0] === B2[y0]) {
          x0++;
          y0++;
        }
        snap[j] = x0;
        if (x0 === n && y0 === m) {
          fd = d;
          fk = k;
          break;
        }
      }
      rCarry = a;
      aCarry = j + 1 < d ? prev[j + 1] : -1;
    }
    if (fd >= 0) break;
  }
  if (fd < 0) throw new Error('diff-speed: the search ended without reaching both ends');

  // Walk the winning path backwards: at each step, the move into (d, k)
  // is the same candidate the forward pass chose there.
  const rev = [];
  let d = fd;
  let k = fk;
  while (d > 0) {
    const prev = snaps[d - 1];
    const j = (k + d) >> 1;
    const r = j > 0 ? prev[j - 1] : -1;
    const a = j < d ? prev[j] : -1;
    const canRemove = r >= 0 && r < n;
    const canAdd = a >= 0 && a - 1 - k < m;
    const byDeletion = canRemove ? r : -2;
    const byInsertion = canAdd ? a - 1 : -2;
    const isDelete = byDeletion >= byInsertion;
    const xPre = isDelete ? r + 1 : a;
    const snake = snaps[d][j] - xPre;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDelete ? DELETE : INSERT, count: 1 });
    k = isDelete ? k - 1 : k + 1;
    d--;
  }
  const x0 = snaps[0][0];
  if (x0 > 0) rev.push({ kind: KEEP, count: x0 });
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const c = rev[i];
    const last = runs.length === 0 ? undefined : runs[runs.length - 1];
    if (last !== undefined && last.kind === c.kind) last.count += c.count;
    else runs.push({ kind: c.kind, count: c.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input, faster. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  const a = linesOf(input.old);
  const b = linesOf(input.new);
  const n = a.length;
  const m = b.length;
  // One table for both texts, so the same line gets the same id in each.
  const A = intern(a, lineTable);
  const B = intern(b, lineTable);
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...middleRuns(A, B, prefix, n - suffix, prefix, m - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length === 0 ? undefined : changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length === 0 ? undefined : hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}
