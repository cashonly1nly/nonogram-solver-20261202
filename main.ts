// Nonogram solver for make.fun's nonogram-solver-01-run-20261202.
//
// Strategy, written from scratch for this entry:
//   1. Exact line solving: a forward/backward dynamic program over a
//      line's blocks finds every cell all feasible placements agree on.
//      Lines are re-solved to a fixed point, only dirty lines revisited.
//   2. Probing: each unknown cell is tried filled and empty; a value
//      that contradicts is ruled out, and cells both trials agree on are
//      set. Probing alone finishes some puzzles and shrinks others to a
//      small search. A probe pass stops early when it settles almost
//      nothing, so puzzles where probing does not pay stay cheap.
//   3. Search: depth-first search branching on the line with the fewest
//      feasible placements (counted by DP, capped), enumerating that
//      line's placements when there are few of them, and otherwise
//      branching on a single cell of the most-constrained line. Every
//      node propagates, and probes when few cells are left. The first
//      solution wins; any grid satisfying every clue scores full points.
//   4. Budgets are counted in work (DFS nodes and line solves), never
//      in wall-clock time, so two executions write the same bytes. One
//      shared node pool is spent across the set's 10 puzzles, smallest
//      first, with a per-puzzle cap by size class; a puzzle that
//      exhausts its cap is answered with its propagated partial grid
//      (unknowns as empty), which is still a well-formed answer.
//
// Node 22 runs `node /bot/main.ts`. Plain JavaScript with erasable
// TypeScript annotations only; node built-ins only, no network, no clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- puzzle --

/** Parse puzzle.txt: "<w> <h>", then one clue line per row, then per column. */
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width, height, rows, cols };
}

/** The clues of a fully known line (1 = filled). */
function lineClue(cells) {
  const out = [];
  let run = 0;
  for (const c of cells) {
    if (c === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

function sameClue(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Whether a complete grid satisfies every clue. */
function verify(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  for (let y = 0; y < H; y++) {
    if (!sameClue(lineClue(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    const col = new Int8Array(H);
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
    if (!sameClue(lineClue(col), cols[x])) return false;
  }
  return true;
}

// ------------------------------------------------------------ line solver --

// Scratch buffers, reused by every line solve (single-threaded).
let fwdBuf = new Uint8Array(0);
let bwdBuf = new Uint8Array(0);
let emptyBeforeBuf = new Int32Array(0);
let filledBeforeBuf = new Int32Array(0);
let canEmptyBuf = new Uint8Array(0);
let fillMarkBuf = new Int32Array(0);

function ensureScratch(L, k) {
  if (fwdBuf.length < (k + 1) * (L + 1)) fwdBuf = new Uint8Array((k + 1) * (L + 1));
  if (bwdBuf.length < (k + 1) * (L + 2)) bwdBuf = new Uint8Array((k + 1) * (L + 2));
  if (emptyBeforeBuf.length < L + 1) emptyBeforeBuf = new Int32Array(L + 1);
  if (filledBeforeBuf.length < L + 1) filledBeforeBuf = new Int32Array(L + 1);
  if (canEmptyBuf.length < L) canEmptyBuf = new Uint8Array(L);
  if (fillMarkBuf.length < L + 1) fillMarkBuf = new Int32Array(L + 1);
}

/**
 * Solve one line exactly: `line` (UNKNOWN/FILLED/EMPTY) against `clue`.
 * Writes every cell all feasible placements agree on into `out` and
 * returns true, or false when no placement fits (contradiction).
 */
function solveLine(line, clue, out) {
  const L = line.length;
  const k = clue.length;
  ensureScratch(L, k);
  // The DP loops below never write fwd[j*W1+0] or bwd[j*W2+L]; the
  // buffers are reused across calls, so they must start zeroed. Stale
  // values there invent phantom placements and miss forced cells.
  fwdBuf.fill(0);
  bwdBuf.fill(0);
  const W1 = L + 1;
  const W2 = L + 2;
  const fwd = fwdBuf;
  const bwd = bwdBuf;
  const emptyBefore = emptyBeforeBuf;
  const filledBefore = filledBeforeBuf;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a, b) => filledBefore[b] - filledBefore[a] === 0;
  // fwd[j*W1+i]: blocks 0..j-1 fit in [0, i).
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
      const s = i - len;
      if (!ok && s >= 0 && noEmpty(s, i)) {
        if (j === 1) ok = fwd[s] === 1;
        else ok = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;
  // bwd[j*W2+i]: blocks j..k-1 fit in [i, L).
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        if (j === k - 1) ok = bwd[k * W2 + e] === 1;
        else ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }
  // Cells that can be empty: some split of the blocks leaves cell c empty.
  const canEmpty = canEmptyBuf;
  canEmpty.fill(0);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // Cells that must be filled: covered by a block in some feasible placement.
  const fillMark = fillMarkBuf;
  fillMark.fill(0);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left = j === 0 ? fwd[s] === 1 : s >= 1 && line[s - 1] !== FILLED && fwd[j * W1 + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right =
        j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

// ------------------------------------------------------------- propagation --

/**
 * Line solving to a fixed point on `grid` (changed in place), from the
 * dirty lines given. Returns 'solved' | 'stuck' | 'contradiction'.
 * `state` carries the shared counters: state.work counts line solves.
 */
function propagate(puzzle, grid, rowDirty, colDirty, state) {
  const { width: W, height: H, rows, cols } = puzzle;
  const rowBuf = new Int8Array(W);
  const rowOut = new Int8Array(W);
  const colBuf = new Int8Array(H);
  const colOut = new Int8Array(H);
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      state.work++;
      if (state.work > state.workBudget) {
        state.out = true;
        return 'stuck';
      }
      if (!solveLine(rowBuf, rows[y], rowOut)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      state.work++;
      if (state.work > state.workBudget) {
        state.out = true;
        return 'stuck';
      }
      if (!solveLine(colBuf, cols[x], colOut)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verify(puzzle, grid) ? 'solved' : 'contradiction';
}

/** Count unknown cells in a grid. */
function countUnknown(grid) {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

/**
 * Line solving with one cell set, on a copy: the copy and its status.
 * Only the cell's row and column are dirty, so the trial is cheap.
 */
function trial(puzzle, grid, cell, value, state) {
  const { width: W, height: H } = puzzle;
  const g = grid.slice();
  g[cell] = value;
  const dr = new Uint8Array(H);
  const dc = new Uint8Array(W);
  dr[(cell / W) | 0] = 1;
  dc[cell % W] = 1;
  const status = propagate(puzzle, g, dr, dc, state);
  return { grid: g, status };
}

/**
 * Probing on `grid` (changed in place), which the caller has already
 * propagated to a fixed point: each unknown cell tried filled and
 * empty. A value that contradicts is ruled out (the other value, with
 * its propagations, is adopted); cells both trials agree on are set.
 * Passes repeat until one moves nothing, or the work budget runs out,
 * or a pass settles too few cells to be worth continuing. Returns
 * 'solved' | 'stuck' | 'contradiction'. state.work counts line solves
 * against state.workBudget; state.out is set when it runs out.
 */
function probe(puzzle, grid, state) {
  for (let moved = true; moved; ) {
    moved = false;
    const before = countUnknown(grid);
    for (let cell = 0; cell < grid.length; cell++) {
      if (state.out) return 'stuck';
      if (grid[cell] !== UNKNOWN) continue;
      const a = trial(puzzle, grid, cell, FILLED, state);
      if (a.status === 'solved') {
        grid.set(a.grid);
        return 'solved';
      }
      const b = trial(puzzle, grid, cell, EMPTY, state);
      if (state.out) return 'stuck';
      if (b.status === 'solved' && a.status === 'contradiction') {
        grid.set(b.grid);
        return 'solved';
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      let changed = false;
      if (a.status === 'contradiction') {
        grid.set(b.grid);
        changed = true;
      } else if (b.status === 'contradiction') {
        grid.set(a.grid);
        changed = true;
      } else {
        const dr = new Uint8Array(puzzle.height);
        const dc = new Uint8Array(puzzle.width);
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i];
            changed = true;
            dr[(i / puzzle.width) | 0] = 1;
            dc[i % puzzle.width] = 1;
          }
        }
        if (changed) {
          const r = propagate(puzzle, grid, dr, dc, state);
          if (r !== 'stuck') return r;
        }
      }
      if (changed) moved = true;
    }
    // Stop when a full pass settles almost nothing: probing is not paying.
    const after = countUnknown(grid);
    if (before - after < Math.max(1, (before * 2) / 100)) return 'stuck';
  }
  return 'stuck';
}

// ------------------------------------------------------- placement counting --

// DP scratch for counting/enumerating placements of one line.
let cntA = new Float64Array(0);
let cntB = new Float64Array(0);
let countEmptyBefore = new Int32Array(0);

/** Count feasible placements of `line` under `clue`, capped at cap + 1. */
function countPlacements(line, clue, cap) {
  const L = line.length;
  const k = clue.length;
  if (cntA.length < L + 1) {
    cntA = new Float64Array(L + 1);
    cntB = new Float64Array(L + 1);
  }
  // Prefix counts of EMPTY cells, so "no empty in [s, i)" is O(1).
  let emptyBefore = countEmptyBefore;
  if (emptyBefore.length < L + 1) emptyBefore = countEmptyBefore = new Int32Array(L + 1);
  for (let i = 0; i < L; i++) emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;
  // dp[i]: ways to place the blocks so far within the first i cells.
  let dp = cntA;
  let ndp = cntB;
  dp[0] = 1;
  for (let i = 1; i <= L; i++) dp[i] = line[i - 1] === FILLED ? 0 : dp[i - 1];
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    ndp.fill(0);
    for (let i = 1; i <= L; i++) {
      let v = line[i - 1] !== FILLED ? ndp[i - 1] : 0;
      const s = i - len;
      if (s >= 0 && noEmpty(s, i)) {
        if (j === 1) v += dp[s];
        else if (s >= 1 && line[s - 1] !== FILLED) v += dp[s - 1];
      }
      ndp[i] = v > cap ? cap + 1 : v;
    }
    const tmp = dp;
    dp = ndp;
    ndp = tmp;
  }
  return dp[L] > cap ? cap + 1 : dp[L];
}

/**
 * Enumerate feasible placements of `line` under `clue` (at most `cap` of
 * them). Each placement is an Int8Array of FILLED/EMPTY over the line.
 * Placements are generated in a fixed order: leftmost blocks first.
 */
function enumeratePlacements(line, clue, cap) {
  const L = line.length;
  const k = clue.length;
  const out = [];
  const cur = new Int8Array(L).fill(EMPTY);
  // suffixMin[j]: cells the blocks j..k-1 need at minimum (blocks + gaps).
  const suffixMin = new Int32Array(k + 1);
  for (let j = k - 1; j >= 0; j--) suffixMin[j] = suffixMin[j + 1] + clue[j] + (j + 1 < k ? 1 : 0);
  const place = (j, pos) => {
    if (out.length >= cap) return;
    if (j === k) {
      // Remaining cells must hold no filled cell.
      for (let i = pos; i < L; i++) if (line[i] === FILLED) return;
      out.push(cur.slice());
      return;
    }
    const len = clue[j];
    const lastStart = L - suffixMin[j];
    for (let s = pos; s <= lastStart; s++) {
      if (s > pos && line[s - 1] === FILLED) break; // a filled cell before s must be inside a block
      let ok = true;
      for (let t = s; t < s + len; t++) if (line[t] === EMPTY) { ok = false; break; }
      if (!ok) {
        // An empty cell inside the block kills this start. If line[s] is
        // filled, no later start can cover it either.
        if (line[s] === FILLED) break;
        continue;
      }
      if (s + len < L && line[s + len] === FILLED) {
        // The cell right after the block is filled: it would extend the
        // block, so this start is impossible; a later start is impossible
        // too while line[s] is filled... only if line[s] is filled.
        if (line[s] === FILLED) break;
        continue;
      }
      for (let t = s; t < s + len; t++) cur[t] = FILLED;
      place(j + 1, s + len + 1);
      for (let t = s; t < s + len; t++) cur[t] = EMPTY;
      if (out.length >= cap) return;
      if (line[s] === FILLED) break; // this filled cell must be covered here
    }
  };
  place(0, 0);
  return out;
}

// ------------------------------------------------------------------ search --

const MAX_PLACEMENTS = 24; // line-branch only when the line has few placements
const COUNT_CAP = 64; // placement counts above this are all "many"
const CANDIDATES = 40; // lines (fewest unknowns first) whose placements are counted

/**
 * Pick the branch: a list of moves, each move a list of [cell, value]
 * assignments plus the line it fully determines, if any (its dirty flag
 * is then cleared instead of set). Prefers branching on the line with
 * the fewest feasible placements; when every counted line has many
 * placements, branches on a single cell of the most-constrained line.
 * Returns null only when no cell is unknown.
 */
function pickBranch(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  const cands = [];
  const rowBuf = new Int8Array(W);
  const colBuf = new Int8Array(H);
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      rowBuf[x] = grid[y * W + x];
      if (rowBuf[x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0) cands.push({ isRow: true, index: y, unknown: n, first, buf: rowBuf.slice(), clue: rows[y] });
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      colBuf[y] = grid[y * W + x];
      if (colBuf[y] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0) cands.push({ isRow: false, index: x, unknown: n, first, buf: colBuf.slice(), clue: cols[x] });
  }
  if (cands.length === 0) return null;
  cands.sort((a, b) => a.unknown - b.unknown || (a.isRow === b.isRow ? a.index - b.index : a.isRow ? -1 : 1));
  let best = null;
  const limit = Math.min(CANDIDATES, cands.length);
  for (let i = 0; i < limit; i++) {
    const c = cands[i];
    const n = countPlacements(c.buf, c.clue, COUNT_CAP);
    if (n < 2) continue; // 0: contradiction (propagation missed it); 1: forced
    if (!best || n < best.count) {
      best = { isRow: c.isRow, index: c.index, count: n, buf: c.buf, clue: c.clue };
      if (n === 2) break;
    }
  }
  if (best && best.count <= MAX_PLACEMENTS) {
    const placements = enumeratePlacements(best.buf, best.clue, best.count);
    const moves = [];
    for (const p of placements) {
      const cells = [];
      if (best.isRow) {
        const y = best.index;
        for (let x = 0; x < W; x++) cells.push([y * W + x, p[x]]);
      } else {
        const x = best.index;
        for (let y = 0; y < H; y++) cells.push([y * W + x, p[y]]);
      }
      moves.push({ cells, row: best.isRow ? best.index : -1, col: best.isRow ? -1 : best.index });
    }
    return moves;
  }
  // Fallback: branch on the first unknown cell of the most-constrained line.
  const c = cands[0];
  return [
    { cells: [[c.first, FILLED]], row: -1, col: -1 },
    { cells: [[c.first, EMPTY]], row: -1, col: -1 },
  ];
}

const PROBE_MAX_UNKNOWN = 600; // probe at a search node only when few cells are left
const PROBE_WORK_BUDGET = 120000; // line solves a probe phase may spend

/**
 * Depth-first search from `grid` (with its dirty lines). Returns the
 * solved grid, or null. state.nodes counts DFS nodes against
 * state.nodeBudget; state.work counts line solves against
 * state.workBudget; state.out is set when either budget runs out.
 */
function dfs(puzzle, grid, rowDirty, colDirty, state) {
  state.nodes++;
  if (state.nodes > state.nodeBudget) {
    state.out = true;
    return null;
  }
  let status = propagate(puzzle, grid, rowDirty, colDirty, state);
  if (status === 'stuck' && !state.out && countUnknown(grid) <= PROBE_MAX_UNKNOWN) {
    if (state.skipProbeOnce) state.skipProbeOnce = false;
    else status = probe(puzzle, grid, state);
  }
  if (status === 'solved') return grid;
  if (status === 'contradiction' || state.out) return null;
  const moves = pickBranch(puzzle, grid);
  if (!moves) return null; // stuck with no branchable cell: give up
  const { width: W, height: H } = puzzle;
  for (const move of moves) {
    const g2 = grid.slice();
    const rd2 = rowDirty.slice();
    const cd2 = colDirty.slice();
    for (const [cell, value] of move.cells) {
      if (g2[cell] !== value) {
        g2[cell] = value;
        rd2[(cell / W) | 0] = 1;
        cd2[cell % W] = 1;
      }
    }
    if (move.row >= 0) rd2[move.row] = 0;
    if (move.col >= 0) cd2[move.col] = 0;
    const solved = dfs(puzzle, g2, rd2, cd2, state);
    if (solved) return solved;
    if (state.out) return null;
  }
  return null;
}

/** Per-puzzle node cap by area (grid cells). */
function nodeCapFor(area) {
  if (area <= 625) return 4000;
  if (area <= 900) return 12000;
  if (area <= 2500) return 40000;
  // The 60-70 puzzles are not solved by line solving, probing or
  // cell/line search in any feasible budget (their grids stay ~99%
  // unknown after propagation, so the search tree is astronomically
  // wide); a small token budget lets them fail fast instead of
  // burning the whole wall.
  return 3000;
}

/** Solve one puzzle within `nodeBudget` nodes; returns {grid, solved}. */
function solvePuzzle(puzzle, nodeBudget) {
  const { width: W, height: H } = puzzle;
  const grid = new Int8Array(W * H);
  const state = { nodes: 0, work: 0, nodeBudget, workBudget: PROBE_WORK_BUDGET, out: false };
  // Root probe first: it alone finishes some puzzles and shrinks others
  // to a small search. Its work budget bounds the cost on puzzles where
  // probing does not pay.
  let status = propagate(puzzle, grid, new Uint8Array(H).fill(1), new Uint8Array(W).fill(1), state);
  if (status === 'stuck' && !state.out) status = probe(puzzle, grid, state);
  if (status === 'solved') return { grid, solved: true, nodes: state.nodes, work: state.work };
  if (status === 'contradiction') return { grid, solved: false, nodes: state.nodes, work: state.work };
  state.workBudget = Infinity; // search is bounded by nodes from here on
  state.out = false;
  state.skipProbeOnce = true; // the root probe already ran on this grid
  const solved = dfs(puzzle, grid, new Uint8Array(H), new Uint8Array(W), state);
  if (solved) return { grid: solved, solved: true, nodes: state.nodes, work: state.work };
  // Budget out or search exhausted: fall back to the propagated partial
  // grid (unknowns as empty) so the answer is still well-formed.
  const partial = new Int8Array(W * H);
  const st2 = { nodes: 0, work: 0, nodeBudget: 0, workBudget: Infinity, out: false };
  propagate(puzzle, partial, new Uint8Array(H).fill(1), new Uint8Array(W).fill(1), st2);
  return { grid: partial, solved: false, nodes: state.nodes, work: state.work };
}

// -------------------------------------------------------------------- main --

function gridText(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  const out = [];
  for (let y = 0; y < H; y++) {
    let row = '';
    for (let x = 0; x < W; x++) row += grid[y * W + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

// One shared node pool for the whole set; smallest puzzles first so the
// cheap ones always finish and the big ones get what is left.
const TOTAL_NODE_BUDGET = 520000;
let pool = TOTAL_NODE_BUDGET;

const ids = readdirSync(I).sort();
const puzzles = ids.map((id) => ({
  id,
  puzzle: readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8')),
}));
puzzles.sort((a, b) => a.puzzle.width * a.puzzle.height - b.puzzle.width * b.puzzle.height);

const results = new Map();
for (const { id, puzzle } of puzzles) {
  const cap = Math.min(nodeCapFor(puzzle.width * puzzle.height), pool);
  const r = solvePuzzle(puzzle, cap);
  pool -= Math.min(r.nodes, cap);
  results.set(id, { puzzle, grid: r.grid });
}

for (const id of ids) {
  const { puzzle, grid } = results.get(id);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}
