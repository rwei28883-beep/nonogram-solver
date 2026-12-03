// Nonogram solver for make.fun's "Build the best nonogram solver" bounty.
//
// Method:
//  - Exact line solving by automaton DP: for each row/column, a forward and a
//    backward pass over the clue automaton (states are positions inside the
//    block template) decide, for every cell, whether some consistent
//    completion fills it and whether some consistent completion empties it.
//    No placement is ever enumerated.
//  - Propagation: dirty-line queue to a fixed point.
//  - Root probing: at the root, both values of a cell are tried and
//    propagated; a contradiction fixes the opposite value, and cells both
//    branches agree on are fixed too.
//  - DFS: branch on a cell of the line with the fewest completions (exact DP
//    count, capped), choosing the most balanced split and trying the larger
//    side first.
// After probing, a restart portfolio of DFS attempts with different
// deterministic orderings shares one node wallet.
// Timeout guard (2026-12-03): the first submission timed out in dev
// grading — four hard 60-70 puzzles each burned its full wallet for
// ~20 s locally. Two caps now bound total work: a hopelessness gate
// trims the wallet when probing barely dented a grid (>= 75% unknown),
// and a shared whole-run node wallet (GLOBAL_NODES) caps DFS across all
// 10 instances. A trimmed puzzle still returns its best grid, so every
// instance stays answered in format.
// Every budget is a work counter (search nodes, probes); the program never
// reads the clock, so two executions write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;
const COUNT_CAP = 1e12;

// Shared DFS node wallet for the whole 10-instance run. Per-puzzle budgets
// alone cannot bound total wall time: four hard 60-70 puzzles each burning
// its full wallet cost ~20 s locally and timed out the dev run (60 s wall
// on a 1-CPU sandbox). This wallet caps total DFS work no matter how hard
// the drawn set is. It is a work counter, never the clock, so two runs
// stay byte-identical.
const GLOBAL_NODES = { remaining: 3500 };

interface LineInfo {
  len: number;
  cells: Int32Array; // grid index per position
  cross: Int32Array; // crossing line index per position
  states: number; // automaton state count S
  fOk: Uint8Array; // state may emit a filled cell (-> s+1)
  eNext: Int16Array; // state on an empty cell: next state, or -1
  acceptLast: number; // extra accepting state at the end (S-2), or -1
}

function buildLine(clue: number[], cells: Int32Array, cross: Int32Array): LineInfo {
  const k = clue.length;
  const offsets = new Int32Array(k + 1);
  for (let j = 0; j < k; j++) offsets[j + 1] = offsets[j]! + clue[j]! + 1;
  const S = offsets[k]! + 1;
  const isGap = new Uint8Array(S);
  const isEnd = new Uint8Array(S);
  for (let j = 0; j <= k; j++) isGap[offsets[j]!] = 1;
  for (let j = 0; j < k; j++) isEnd[offsets[j]! + clue[j]!] = 1;
  const fOk = new Uint8Array(S);
  const eNext = new Int16Array(S).fill(-1);
  for (let s = 0; s < S; s++) {
    if (s < S - 1 && !isEnd[s]) fOk[s] = 1;
    if (isGap[s]) eNext[s] = s;
    else if (isEnd[s]) eNext[s] = s + 1;
  }
  return {
    len: cells.length,
    cells,
    cross,
    states: S,
    fOk,
    eNext,
    acceptLast: k >= 1 ? S - 2 : -1,
  };
}

class Puzzle {
  W: number;
  H: number;
  lines: LineInfo[] = [];
  nLines: number;
  // Scratch buffers, sized for the largest line of this puzzle.
  F = new Uint8Array(0);
  B = new Uint8Array(0);
  FC = new Float64Array(0);
  BC = new Float64Array(0);
  queue = new Int32Array(0);
  inq = new Uint8Array(0);
  changes = new Int32Array(0); // (position, value) pairs from one line solve
  touchedMark = new Uint8Array(0);
  touchedList = new Int32Array(0);
  nodes = 0;
  nodeBudget = 0;
  probes = 0;
  probeBudget = 0;
  solution: Int8Array | null = null;
  best: Int8Array | null = null;
  bestUnknown = Infinity;

  constructor(W: number, H: number, rowClues: number[][], colClues: number[][]) {
    this.W = W;
    this.H = H;
    for (let r = 0; r < H; r++) {
      const cells = new Int32Array(W);
      const cross = new Int32Array(W);
      for (let c = 0; c < W; c++) {
        cells[c] = r * W + c;
        cross[c] = H + c;
      }
      this.lines.push(buildLine(rowClues[r]!, cells, cross));
    }
    for (let c = 0; c < W; c++) {
      const cells = new Int32Array(H);
      const cross = new Int32Array(H);
      for (let r = 0; r < H; r++) {
        cells[r] = r * W + c;
        cross[r] = r;
      }
      this.lines.push(buildLine(colClues[c]!, cells, cross));
    }
    this.nLines = this.lines.length;
    let maxN = 0;
    let maxS = 0;
    for (const L of this.lines) {
      if (L.len > maxN) maxN = L.len;
      if (L.states > maxS) maxS = L.states;
    }
    const bufSize = (maxN + 1) * maxS;
    this.F = new Uint8Array(bufSize);
    this.B = new Uint8Array(bufSize);
    this.FC = new Float64Array(bufSize);
    this.BC = new Float64Array(bufSize);
    this.queue = new Int32Array(this.nLines);
    this.inq = new Uint8Array(this.nLines);
    this.changes = new Int32Array(maxN * 2);
    this.touchedMark = new Uint8Array(this.nLines);
    this.touchedList = new Int32Array(this.nLines);
    const area = W * H;
    this.nodeBudget = area <= 900 ? 1500 : area <= 2500 ? 3500 : 2200;
    // Probing a 60-70 puzzle fixes ~2 cells in 200 probes: it is nearly
    // useless there (the fixed cells come from propagation, not probes),
    // so large puzzles get a small probe allowance. Medium puzzles keep
    // the full allowance: probing is what makes e.g. a 49x40 puzzle
    // solvable at all.
    this.probeBudget = area <= 900 ? 160 : area <= 2500 ? 280 : 40;
  }

  // Exact line deduction. Returns -1 on contradiction, else the number of
  // changed cells; changes are stored as (position, value) pairs in
  // this.changes.
  lineDeduce(line: LineInfo, grid: Int8Array): number {
    const n = line.len;
    const S = line.states;
    const F = this.F;
    const B = this.B;
    const cells = line.cells;
    const fOk = line.fOk;
    const eNext = line.eNext;
    F.fill(0, 0, (n + 1) * S);
    F[0] = 1;
    for (let i = 0; i < n; i++) {
      const v = grid[cells[i]!]!;
      const base = i * S;
      const nb = base + S;
      if (v !== EMPTY) {
        for (let s = 0; s < S; s++) {
          if (F[base + s] && fOk[s]) F[nb + s + 1] = 1;
        }
      }
      if (v !== FILLED) {
        for (let s = 0; s < S; s++) {
          if (F[base + s]) {
            const e = eNext[s]!;
            if (e >= 0) F[nb + e] = 1;
          }
        }
      }
    }
    const lastBase = n * S;
    for (let s = 0; s < S; s++) B[lastBase + s] = s === S - 1 || s === line.acceptLast ? 1 : 0;
    for (let i = n - 1; i >= 0; i--) {
      const v = grid[cells[i]!]!;
      const base = i * S;
      const nb = base + S;
      const canF = v !== EMPTY;
      const canE = v !== FILLED;
      for (let s = 0; s < S; s++) {
        let ok = 0;
        if (canF && fOk[s] && B[nb + s + 1]) ok = 1;
        else if (canE) {
          const e = eNext[s]!;
          if (e >= 0 && B[nb + e]) ok = 1;
        }
        B[base + s] = ok;
      }
    }
    let ch = 0;
    for (let i = 0; i < n; i++) {
      const idx = cells[i]!;
      if (grid[idx] !== UNKNOWN) continue;
      const base = i * S;
      const nb = base + S;
      let f = 0;
      let e2 = 0;
      for (let s = 0; s < S; s++) {
        if (!F[base + s]) continue;
        if (!f && fOk[s] && B[nb + s + 1]) f = 1;
        if (!e2) {
          const e = eNext[s]!;
          if (e >= 0 && B[nb + e]) e2 = 1;
        }
        if (f && e2) break;
      }
      if (!f && !e2) return -1;
      if (f && !e2) {
        this.changes[ch * 2] = i;
        this.changes[ch * 2 + 1] = FILLED;
        ch++;
      } else if (e2 && !f) {
        this.changes[ch * 2] = i;
        this.changes[ch * 2 + 1] = EMPTY;
        ch++;
      }
    }
    return ch;
  }

  // Completion counting DP for one line (counts capped at COUNT_CAP).
  // Leaves FC/BC filled for split queries; returns the total count.
  lineCount(line: LineInfo, grid: Int8Array): number {
    const n = line.len;
    const S = line.states;
    const FC = this.FC;
    const BC = this.BC;
    const cells = line.cells;
    const fOk = line.fOk;
    const eNext = line.eNext;
    FC.fill(0, 0, (n + 1) * S);
    FC[0] = 1;
    for (let i = 0; i < n; i++) {
      const v = grid[cells[i]!]!;
      const base = i * S;
      const nb = base + S;
      if (v !== EMPTY) {
        for (let s = 0; s < S; s++) {
          const c0 = FC[base + s]!;
          if (c0 > 0 && fOk[s]) {
            const t = nb + s + 1;
            FC[t] = Math.min(COUNT_CAP, FC[t]! + c0);
          }
        }
      }
      if (v !== FILLED) {
        for (let s = 0; s < S; s++) {
          const c0 = FC[base + s]!;
          if (c0 > 0) {
            const e = eNext[s]!;
            if (e >= 0) {
              const t = nb + e;
              FC[t] = Math.min(COUNT_CAP, FC[t]! + c0);
            }
          }
        }
      }
    }
    const lastBase = n * S;
    for (let s = 0; s < S; s++) BC[lastBase + s] = s === S - 1 || s === line.acceptLast ? 1 : 0;
    for (let i = n - 1; i >= 0; i--) {
      const v = grid[cells[i]!]!;
      const base = i * S;
      const nb = base + S;
      const canF = v !== EMPTY;
      const canE = v !== FILLED;
      for (let s = 0; s < S; s++) {
        let sum = 0;
        if (canF && fOk[s]) sum += BC[nb + s + 1]!;
        if (canE) {
          const e = eNext[s]!;
          if (e >= 0) sum += BC[nb + e]!;
        }
        BC[base + s] = Math.min(COUNT_CAP, sum);
      }
    }
    return BC[0]!;
  }

  // Split counts for one position of a line whose FC/BC tables are current.
  splitAt(line: LineInfo, pos: number): { f: number; e: number } {
    const S = line.states;
    const FC = this.FC;
    const BC = this.BC;
    const base = pos * S;
    const nb = base + S;
    let f = 0;
    let e = 0;
    for (let s = 0; s < S; s++) {
      const c0 = FC[base + s]!;
      if (c0 === 0) continue;
      if (line.fOk[s]) f += c0 * BC[nb + s + 1]!;
      const en = line.eNext[s]!;
      if (en >= 0) e += c0 * BC[nb + en]!;
    }
    return { f: Math.min(COUNT_CAP, f), e: Math.min(COUNT_CAP, e) };
  }

  // Propagate to a fixed point. Seeds are the lines to solve first; every
  // line solved is appended to `touched` (when given). False on contradiction.
  propagate(grid: Int8Array, seeds: number[], touched: number[] | null): boolean {
    const queue = this.queue;
    const inq = this.inq;
    let qlen = 0;
    for (const s of seeds) {
      if (!inq[s]) {
        inq[s] = 1;
        queue[qlen++] = s;
      }
      if (touched) touched.push(s);
    }
    while (qlen > 0) {
      const li = queue[--qlen]!;
      inq[li] = 0;
      if (touched) touched.push(li);
      const line = this.lines[li]!;
      const ch = this.lineDeduce(line, grid);
      if (ch < 0) {
        // Drain the queue flags so the solver stays usable.
        while (qlen > 0) inq[queue[--qlen]!] = 0;
        return false;
      }
      for (let t = 0; t < ch; t++) {
        const pos = this.changes[t * 2]!;
        const val = this.changes[t * 2 + 1]!;
        grid[line.cells[pos]!] = val;
        const cl = line.cross[pos]!;
        if (!inq[cl]) {
          inq[cl] = 1;
          queue[qlen++] = cl;
        }
      }
    }
    return true;
  }

  // Enumerate up to `cap` completions of a line whose FC/BC tables are
  // current (from lineCount). The walk follows only transitions the backward
  // table proves completable, in filled-first order. Returns one Int8Array of
  // cell values per completion.
  enumerateCompletions(line: LineInfo, grid: Int8Array, cap: number): Int8Array[] {
    const n = line.len;
    const BC = this.BC;
    const cells = line.cells;
    const out: Int8Array[] = [];
    const acc = new Int8Array(n);
    const walk = (i: number, s: number): void => {
      if (out.length >= cap) return;
      if (i === n) {
        if (s === line.states - 1 || s === line.acceptLast) out.push(acc.slice());
        return;
      }
      const v = grid[cells[i]!]!;
      const nb = (i + 1) * line.states;
      if (v !== EMPTY && line.fOk[s] && BC[nb + s + 1]! > 0) {
        acc[i] = FILLED;
        walk(i + 1, s + 1);
        if (out.length >= cap) return;
      }
      const e = line.eNext[s]!;
      if (v !== FILLED && e >= 0 && BC[nb + e]! > 0) {
        acc[i] = EMPTY;
        walk(i + 1, e);
      }
    };
    walk(0, 0);
    return out;
  }

  countUnknown(grid: Int8Array): number {
    let u = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) u++;
    return u;
  }

  // One probing round at the root. Returns true if it fixed at least one
  // cell (and re-propagated the real grid).
  probeRound(grid: Int8Array): boolean {
    // Order candidate lines by their exact completion count, fewest first.
    const order: { li: number; count: number }[] = [];
    for (let li = 0; li < this.nLines; li++) {
      const line = this.lines[li]!;
      let has = false;
      for (let p = 0; p < line.len; p++) {
        if (grid[line.cells[p]!] === UNKNOWN) {
          has = true;
          break;
        }
      }
      if (has) order.push({ li, count: this.lineCount(line, grid) });
    }
    order.sort((a, b) => a.count - b.count || a.li - b.li);
    const seen = new Uint8Array(grid.length);
    for (const { li } of order) {
      const line = this.lines[li]!;
      for (let p = 0; p < line.len; p++) {
        const idx = line.cells[p]!;
        if (grid[idx] !== UNKNOWN || seen[idx]) continue;
        seen[idx] = 1;
        if (this.probes >= this.probeBudget) return false;
        this.probes++;
        const rowLine = (idx / this.W) | 0;
        const colLine = this.H + (idx % this.W);
        const g1 = grid.slice();
        g1[idx] = FILLED;
        const ok1 = this.propagate(g1, [rowLine, colLine], null);
        if (!ok1) {
          grid[idx] = EMPTY;
          this.propagate(grid, [rowLine, colLine], null);
          return true;
        }
        const g2 = grid.slice();
        g2[idx] = EMPTY;
        const ok2 = this.propagate(g2, [rowLine, colLine], null);
        if (!ok2) {
          grid[idx] = FILLED;
          this.propagate(grid, [rowLine, colLine], null);
          return true;
        }
        // Consensus: cells both branches determine identically.
        const seeds: number[] = [];
        let any = false;
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && g1[i] !== UNKNOWN && g1[i] === g2[i]) {
            grid[i] = g1[i]!;
            seeds.push((i / this.W) | 0, this.H + (i % this.W));
            any = true;
          }
        }
        if (any) {
          this.propagate(grid, seeds, null);
          return true;
        }
      }
    }
    return false;
  }

  // Charge one DFS node against both the per-puzzle budget and the shared
  // whole-run wallet. Returns false when either is exhausted.
  takeNode(): boolean {
    if (this.nodes >= this.nodeBudget || GLOBAL_NODES.remaining <= 0) return false;
    this.nodes++;
    GLOBAL_NODES.remaining--;
    return true;
  }

  dfs(grid: Int8Array, counts: Float64Array, valid: Uint8Array, attempt: number): boolean {
    const unknown = this.countUnknown(grid);
    if (unknown === 0) {
      this.solution = grid.slice();
      return true;
    }
    if (unknown < this.bestUnknown) {
      this.bestUnknown = unknown;
      this.best = grid.slice();
    }
    if (this.nodes >= this.nodeBudget || GLOBAL_NODES.remaining <= 0) return false;
    // Pick the line with the fewest completions (> 1).
    let bestLine = -1;
    let bestCount = Infinity;
    for (let k = 0; k < this.nLines; k++) {
      const li = attempt % 2 === 1 ? this.nLines - 1 - k : k;
      const line = this.lines[li]!;
      let has = false;
      for (let p = 0; p < line.len; p++) {
        if (grid[line.cells[p]!] === UNKNOWN) {
          has = true;
          break;
        }
      }
      if (!has) continue;
      if (!valid[li]) {
        counts[li] = this.lineCount(line, grid);
        valid[li] = 1;
      }
      const c = counts[li]!;
      if (c > 1 && c < bestCount) {
        bestCount = c;
        bestLine = li;
      }
    }
    if (bestLine < 0) return false; // cannot happen on a propagated grid
    const line = this.lines[bestLine]!;
    this.lineCount(line, grid); // refresh FC/BC for split queries
    // If the chosen line has few completions, branch on whole completions:
    // each branch fixes the entire line at once and propagates far harder
    // than a single guessed cell. Try first the completions that agree most
    // with the line's per-cell split counts.
    const compThreshold = [48, 0, 200, 16][attempt % 4]!;
    if (bestCount <= compThreshold) {
      const comps = this.enumerateCompletions(line, grid, Math.min(compThreshold, 64));
      const scored = comps.map((comp, ci) => {
        let score = 0;
        for (let p = 0; p < line.len; p++) {
          if (grid[line.cells[p]!] !== UNKNOWN) continue;
          const { f, e } = this.splitAt(line, p);
          const tot = f + e;
          if (tot > 0) score += Math.log((comp[p] === FILLED ? f : e) / tot);
        }
        return { comp, ci, score };
      });
      if (attempt % 4 === 2) scored.sort((a, b) => a.score - b.score || a.ci - b.ci);
      else scored.sort((a, b) => b.score - a.score || a.ci - b.ci);
      for (const { comp } of scored) {
        if (!this.takeNode()) return false;
        const child = grid.slice();
        const seeds: number[] = [bestLine];
        for (let p = 0; p < line.len; p++) {
          const idx = line.cells[p]!;
          if (child[idx] === UNKNOWN) {
            child[idx] = comp[p]!;
            seeds.push(line.cross[p]!);
          }
        }
        const touched: number[] = [];
        const ok = this.propagate(child, seeds, touched);
        if (!ok) continue;
        const childCounts = counts.slice();
        const childValid = valid.slice();
        for (const t of touched) childValid[t] = 0;
        if (this.dfs(child, childCounts, childValid, attempt)) return true;
      }
      return false;
    }
    let bestPos = -1;
    let bestMin = -1;
    let bestF = 0;
    let bestE = 0;
    for (let p = 0; p < line.len; p++) {
      if (grid[line.cells[p]!] !== UNKNOWN) continue;
      const { f, e } = this.splitAt(line, p);
      const m = Math.min(f, e);
      if (m > bestMin) {
        bestMin = m;
        bestPos = p;
        bestF = f;
        bestE = e;
      }
    }
    if (bestPos < 0) return false;
    const idx = line.cells[bestPos]!;
    let firstVal = bestF >= bestE ? FILLED : EMPTY;
    if (attempt % 2 === 1) firstVal = firstVal === FILLED ? EMPTY : FILLED;
    const secondVal = firstVal === FILLED ? EMPTY : FILLED;
    for (const val of [firstVal, secondVal]) {
      if (!this.takeNode()) return false;
      const child = grid.slice();
      child[idx] = val;
      const touched: number[] = [];
      const ok = this.propagate(child, [bestLine, line.cross[bestPos]!], touched);
      if (!ok) continue;
      const childCounts = counts.slice();
      const childValid = valid.slice();
      for (const t of touched) childValid[t] = 0;
      if (this.dfs(child, childCounts, childValid, attempt)) return true;
    }
    return false;
  }

  solve(): Int8Array {
    const grid = new Int8Array(this.W * this.H);
    const all: number[] = [];
    for (let li = 0; li < this.nLines; li++) all.push(li);
    if (!this.propagate(grid, all, null)) return grid; // no solution exists
    while (this.countUnknown(grid) > 0 && this.probes < this.probeBudget) {
      if (!this.probeRound(grid)) break;
    }
    if (this.countUnknown(grid) === 0) {
      this.solution = grid.slice();
    } else {
      // Hopelessness gate (the timeout fix): if probing barely dented the
      // grid (>= 75% of cells still unknown), DFS thrashes — on the
      // practice set it burns thousands of nodes and only fixes a few
      // hundred cells, never coming close to a solution. Trim the wallet
      // to a salvage allowance and keep the best grid seen; the instance
      // is still answered in format. Puzzles probing actually dented keep
      // their full wallet, since DFS can finish those.
      const area = this.W * this.H;
      if (this.countUnknown(grid) * 4 >= area * 3) {
        this.nodeBudget = Math.min(this.nodeBudget, area <= 2500 ? 600 : 150);
      }
      // Restart portfolio: several DFS attempts with different deterministic
      // orderings share one node wallet (heavy-tailed runtimes mean a fresh
      // ordering often succeeds where the previous one thrashed).
      let attempt = 0;
      while (this.nodes < this.nodeBudget && GLOBAL_NODES.remaining > 0 && attempt <= 40) {
        const counts = new Float64Array(this.nLines);
        const valid = new Uint8Array(this.nLines);
        if (this.dfs(grid, counts, valid, attempt)) break;
        attempt++;
      }
    }
    if (this.solution) return this.solution;
    if (this.best) return this.best;
    return grid;
  }
}

function parseClue(text: string): number[] {
  const toks = text
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map(Number);
  if (toks.length === 0) return [];
  if (toks.every((t) => t === 0)) return [];
  return toks.filter((t) => t > 0);
}

function solveInstance(text: string): string {
  const rawLines = text.split('\n');
  const [W, H] = rawLines[0]!
    .trim()
    .split(/\s+/)
    .map(Number) as [number, number];
  const rowClues: number[][] = [];
  for (let r = 0; r < H; r++) rowClues.push(parseClue(rawLines[1 + r] ?? '0'));
  const colClues: number[][] = [];
  for (let c = 0; c < W; c++) colClues.push(parseClue(rawLines[1 + H + c] ?? '0'));
  const puzzle = new Puzzle(W, H, rowClues, colClues);
  const grid = puzzle.solve();
  const rows: string[] = [];
  for (let r = 0; r < H; r++) {
    let row = '';
    for (let c = 0; c < W; c++) row += grid[r * W + c] === FILLED ? '#' : '.';
    rows.push(row);
  }
  return rows.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const text = readFileSync(join(I, id, 'puzzle.txt'), 'utf8');
  let out: string;
  try {
    out = solveInstance(text);
  } catch {
    // Never leave an instance unanswered: emit an all-empty grid of the
    // puzzle's size, which is at least in the stated format.
    const [W, H] = text
      .split('\n')[0]!
      .trim()
      .split(/\s+/)
      .map(Number) as [number, number];
    out = ('.'.repeat(W) + '\n').repeat(H);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), out);
}
