# Nonogram Solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/cashonly1nly/nonogram-solver-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/cashonly1nly/nonogram-solver-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram (paint-by-numbers) solver for the [make.fun bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202) ($150 total; entries close 2026-12-04 12:00 UTC, no entry fee). One program answers a whole set of 10 puzzles in a single run of at most 60 seconds.

## How it works

`main.ts` (Node 22, no dependencies) solves each puzzle in three stages:

1. **Exact line solving** — a forward/backward dynamic program over each row's and column's blocks finds every cell all feasible placements agree on, re-solved to a fixed point with dirty-line tracking and reused scratch buffers.
2. **Probing** — each unknown cell is tried filled and empty; a value that contradicts is ruled out, and cells both trials agree on are set. Probing alone finishes some puzzles and shrinks others to a small search; a pass that settles almost nothing stops early.
3. **Search** — depth-first search branching on the line with the fewest feasible placements (counted by DP), enumerating that line's placements when there are few, otherwise branching on a single cell of the most-constrained line, with propagation and probing after each guess. Any grid satisfying every clue scores full points.

Budgets are counted in work (DFS nodes / line solves), never wall-clock time, so two executions write the same bytes. One shared node pool is spent across the set's 10 puzzles, smallest first.

## Results

| Set | Score | Runtime |
| --- | --- | --- |
| Practice set (in the kit) | 600,000 / 1,000,000 (6 of 10 solved, all 10 answered) | ~18 s |
| Freshly drawn set (kit generator, random seed) | 600,000 / 1,000,000 (6 of 10 solved, all 10 answered) | ~21 s |

The six smaller puzzles (up to 50 a side) solve reliably; the four 60–70 puzzles stay ~99% unknown after propagation — their lines each admit thousands of placements, so no feasible search budget finishes them, and they receive only a small token budget. The house baseline (line-guess 1.0.0) scores 200,000 on the practice set, so this entry clears the reward gate threefold. Outputs are byte-identical across repeated runs (verified by diff).

## Run it locally

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

This writes `out/<id>/solution.txt` for each puzzle: one line per row, `#` for filled and `.` for empty.
