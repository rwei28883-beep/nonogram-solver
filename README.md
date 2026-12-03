[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/rwei28883-beep/nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/rwei28883-beep/nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

# Nonogram solver

A nonogram (paint-by-numbers) solver written for make.fun's
"Build the best nonogram solver, 2 December 2026" bounty
(https://make.fun/bounty/nonogram-solver-01-run-20261202).

`main.ts` reads every instance under `$MAKEFUN_INPUT_DIR/<id>/puzzle.txt`
(falling back to `/input`) and writes `<id>/solution.txt` under
`$MAKEFUN_OUTPUT_DIR` (falling back to `/output`). It is a single
self-contained TypeScript file with no dependencies, run directly by
Node 22 (`node main.ts`).

## Method

- **Exact line solving** by automaton DP: for each row/column, a forward and
  a backward pass over the clue automaton decide, for every cell, whether
  some consistent completion fills it and whether some consistent completion
  empties it. No placement is ever enumerated. Propagation runs a dirty-line
  queue to a fixed point.
- **Root probing**: both values of a cell are tried and propagated; a
  contradiction fixes the opposite value, and cells both branches agree on
  are fixed too.
- **Restart-portfolio DFS**: several attempts with different deterministic
  orderings (branch-line scan direction, completion-branching threshold,
  completion/value order) share one node wallet. Branching picks the line
  with the fewest exact completions (DP count); lines with few completions
  are branched on whole completions at once, otherwise the search branches
  on the most balanced cell of that line.
- **Timeout guard**: a hopelessness gate trims the DFS wallet when probing
  barely dented a grid (≥75% of cells still unknown), and a shared
  whole-run wallet caps all DFS at 3,500 nodes — the first submission
  timed out in dev grading because four hard 60–70 puzzles each burned
  its full wallet. A trimmed puzzle still returns its best grid, so
  every instance stays answered in format.

Every budget is a work counter (search nodes, probes); the program never
reads the clock or any other varying source, so two executions of the same
set write byte-identical outputs.

## Layout

- `main.ts` — the solver (the entrypoint the grader runs)
- `TEST.md` — local practice-set results
- `LICENSE` — MIT
