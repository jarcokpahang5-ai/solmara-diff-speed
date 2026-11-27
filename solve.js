// solmara-diff-speed: a faster drop-in for makefun-diff 1.0.0.
//
// It returns exactly the reference's patch for every input, by the same rule
// the reference states in its header (makefun-diff 1.0.0, derived from jsdiff
// 9.0.0's Myers line diff): a text is cut after every "\n" only (a "\r" is part
// of its line) and a last line with no "\n" is a line too; two lines are equal
// only when they are the same code units, newline or its absence included.
// The edit script keeps the common prefix of lines, then the common suffix of
// the lines left; between them Myers's greedy search from the first lines
// keeps, on each diagonal, the path reaching furthest into the old text and,
// when a deletion and an insertion reach the same point, the deletion's (jsdiff
// takes the insertion's); it never moves past either text's end, prunes no
// edge diagonal, and follows every run of lines equal in both as far as it
// goes; the first path to reach both ends is the script. The patch is a line
// "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then each hunk
// "@ os ol ns nl" (os one more than the old lines before the hunk, ol the old
// lines it covers, ns and nl the same in the new text) and one line per line
// it covers: "=" kept, "-" deleted, "+" inserted; each run of changes lists
// deletions before insertions and shows up to 3 kept lines before and after
// it; two runs at most 6 kept lines apart share a hunk. A line ending its text
// with no newline is written with one and followed by a line "%". Identical
// texts are the first line alone.
//
// Speed, without changing any of that: a line is identified in the search by
// one 32-bit hash of its exact code units (its "\n" included, its length mixed
// in), and a hash match is always verified code unit by code unit, so the
// result is exact whatever the hash does; the search keeps its V-vectors as
// one Int32Array row per level, storing the trace so a single backtracking
// pass rebuilds the script (no path object is allocated per diagonal, as the
// reference does, and no closure is called in the hot loop); the patch is
// built from slices of the two texts, taken only for the lines a hunk shows.
// Nothing is kept from one run() call to the next: every call hashes, searches
// and formats afresh.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** The op kinds of a run, as numbers (the patch writes them as =, -, +). */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * One text's line starts: starts[i] is where line i begins, starts[n] is the
 * text's length; line i is text[starts[i] .. starts[i+1]).
 */
function lineStarts(text) {
  const starts = [0];
  let at = text.indexOf('\n');
  while (at !== -1) {
    starts.push(at + 1);
    at = text.indexOf('\n', at + 1);
  }
  if (starts[starts.length - 1] !== text.length) starts.push(text.length);
  return new Int32Array(starts);
}

/** One 32-bit hash per line, over its exact code units with its length mixed in. */
function lineHashes(text, starts) {
  const n = starts.length - 1;
  const hashes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let h = 0x811c9dc5;
    const s = starts[i];
    const e = starts[i + 1];
    for (let j = s; j < e; j++) {
      h ^= text.charCodeAt(j);
      h = Math.imul(h, 0x01000193);
    }
    hashes[i] = Math.imul(h ^ (e - s), 0x9e3779b1);
  }
  return hashes;
}

/** Whether old line oi and new line ni are the same code units, exactly. */
function linesEqual(oldText, newText, aS, bS, oi, ni) {
  const os = aS[oi];
  const oe = aS[oi + 1];
  const ns = bS[ni];
  if (oe - os !== bS[ni + 1] - ns) return false;
  for (let j = 0; j < oe - os; j++) {
    if (oldText.charCodeAt(os + j) !== newText.charCodeAt(ns + j)) return false;
  }
  return true;
}

/**
 * The runs of the edit script of the middle section old[a0..a1) into
 * new[b0..b1), as [kind, count] pairs in order: the reference's Myers search,
 * with its tie-break, run on line hashes (a hash match is verified exactly, so
 * the search sees true line equality), its V trace kept as one row per level
 * for a single backtracking pass. Row d holds the diagonals -d..d at index
 * k+d; a stored value is the old lines consumed plus one, 0 meaning no path
 * on that diagonal at that level.
 */
function middleRuns(oldText, newText, aS, bS, aH, bH, a0, a1, b0, b1) {
  const N = a1 - a0;
  const M = b1 - b0;

  // The trace, one row per level (a fresh array of rows per run() call).
  const V = [];

  // d = 0: the snake from the first lines.
  let oi = a0;
  let ni = b0;
  while (oi < a1 && ni < b1 && aH[oi] === bH[ni] && linesEqual(oldText, newText, aS, bS, oi, ni)) {
    oi++;
    ni++;
  }
  let x = oi - a0;
  const row0 = new Int32Array(1);
  row0[0] = x + 1;
  V[0] = row0;

  let foundD = -1;
  let foundK = 0;
  if (x === N && x === M) {
    foundD = 0;
  } else {
    outer: for (let d = 1; d <= N + M; d++) {
      const prev = V[d - 1];
      const cur = new Int32Array(2 * d + 1);
      V[d] = cur;
      // Edge k = -d: only the insertion from diagonal -d+1 can reach it.
      {
        const va = prev[0];
        if (va !== 0 && va + d - 2 < M) {
          oi = a0 + va - 1;
          ni = b0 + va - 1 + d;
          let lim = a1 - oi;
          const l2 = b1 - ni;
          if (l2 < lim) lim = l2;
          for (let s = 0; s < lim; s++) {
            if (aH[oi] !== bH[ni] || !linesEqual(oldText, newText, aS, bS, oi, ni)) break;
            oi++;
            ni++;
          }
          x = oi - a0;
          cur[0] = x + 1;
          if (x === N && x + d === M) {
            foundD = d;
            foundK = -d;
            break outer;
          }
        }
      }
      // Interior diagonals: both predecessors are in range. The deletion
      // candidate of the next diagonal is this one's insertion candidate, so
      // it is carried over instead of read again.
      let vr = prev[0];
      let ja = 2;
      let wj = 2;
      for (let k = -d + 2; k <= d - 2; k += 2) {
        const va = prev[ja];
        const cd = vr !== 0 && vr <= N ? vr : -1;
        const ci = va !== 0 && va - 2 - k < M ? va - 1 : -1;
        const cand = cd >= ci ? cd : ci;
        if (cand < 0) {
          vr = va;
          ja += 2;
          wj += 2;
          continue;
        }
        oi = a0 + cand;
        ni = b0 + cand - k;
        let lim = a1 - oi;
        const l2 = b1 - ni;
        if (l2 < lim) lim = l2;
        for (let s = 0; s < lim; s++) {
          if (aH[oi] !== bH[ni] || !linesEqual(oldText, newText, aS, bS, oi, ni)) break;
          oi++;
          ni++;
        }
        x = oi - a0;
        cur[wj] = x + 1;
        if (x === N && x - k === M) {
          foundD = d;
          foundK = k;
          break outer;
        }
        vr = va;
        ja += 2;
        wj += 2;
      }
      // Edge k = d: only the deletion from diagonal d-1 can reach it.
      {
        const vr2 = prev[2 * d - 2];
        if (vr2 !== 0 && vr2 <= N) {
          oi = a0 + vr2;
          ni = b0 + vr2 - d;
          let lim = a1 - oi;
          const l2 = b1 - ni;
          if (l2 < lim) lim = l2;
          for (let s = 0; s < lim; s++) {
            if (aH[oi] !== bH[ni] || !linesEqual(oldText, newText, aS, bS, oi, ni)) break;
            oi++;
            ni++;
          }
          x = oi - a0;
          cur[2 * d] = x + 1;
          if (x === N && x - d === M) {
            foundD = d;
            foundK = d;
            break outer;
          }
        }
      }
    }
  }
  if (foundD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack the first path to reach both ends: at each level, the choice
  // the forward pass made is recomputed from the same trace row, so the
  // script is the forward pass's own.
  const rev = [];
  x = N;
  let y = M;
  for (let dd = foundD; dd >= 1; dd--) {
    const prev = V[dd - 1];
    const kk = x - y;
    const j = kk + dd;
    const vr = j >= 2 ? prev[j - 2] : 0;
    const va = j <= 2 * dd - 2 ? prev[j] : 0;
    const cd = vr !== 0 && vr <= N ? vr : -1;
    const ci = va !== 0 && va - 2 - kk < M ? va - 1 : -1;
    if (cd < 0 && ci < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
    const kind = cd >= ci ? DELETE : INSERT;
    const x0 = cd >= ci ? cd : ci;
    const s = x - x0;
    if (s > 0) rev.push([KEEP, s]);
    rev.push([kind, 1]);
    if (kind === DELETE) {
      x = x0 - 1;
      y = x0 - kk;
    } else {
      x = x0;
      y = x0 - kk - 1;
    }
  }
  const initSnake = V[0][0] - 1;
  if (initSnake > 0) rev.push([KEEP, initSnake]);
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** One patch line's pieces: its op, the line, and "%" on a line of its own when the line had no newline. */
function pushLine(out, op, line, hasNL) {
  out.push(op);
  out.push(line);
  if (!hasNL) out.push('\n%\n');
}

/** make.fun's own patch of input.old into input.new, by the rule above. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  const aS = lineStarts(oldText);
  const bS = lineStarts(newText);
  const aH = lineHashes(oldText, aS);
  const bH = lineHashes(newText, bS);
  const n = aS.length - 1;
  const m = bS.length - 1;
  const oldEndsNL = n > 0 && oldText.charCodeAt(oldText.length - 1) === 10;
  const newEndsNL = m > 0 && newText.charCodeAt(newText.length - 1) === 10;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const preMax = n < m ? n : m;
  while (prefix < preMax && aH[prefix] === bH[prefix] && linesEqual(oldText, newText, aS, bS, prefix, prefix)) prefix++;
  let suffix = 0;
  const sufMax = n - prefix < m - prefix ? n - prefix : m - prefix;
  while (suffix < sufMax && aH[n - 1 - suffix] === bH[m - 1 - suffix] && linesEqual(oldText, newText, aS, bS, n - 1 - suffix, m - 1 - suffix)) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...middleRuns(oldText, newText, aS, bS, aH, bH, prefix, n - suffix, prefix, m - suffix));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DELETE) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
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
      for (; at < c.o; at++) pushLine(out, '=', oldText.slice(aS[at], aS[at + 1]), at < n - 1 || oldEndsNL);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', oldText.slice(aS[c.o + i], aS[c.o + i + 1]), c.o + i < n - 1 || oldEndsNL);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', newText.slice(bS[c.p + i], bS[c.p + i + 1]), c.p + i < m - 1 || newEndsNL);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', oldText.slice(aS[at], aS[at + 1]), at < n - 1 || oldEndsNL);
  }
  return out.join('');
}
