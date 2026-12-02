# Local test results

Graded with the kit's official scorer on the kit practice set
(`grade-local --driver process`, same scoring code as the server;
house baseline line-guess 1.0.0 scores 200,000 on this set).

## Practice set score: 500,000 / 1,000,000

Per instance (a grid earns its 100,000 only if it satisfies every row and
column clue):

| instance | size (W×H) | result |
|---|---|---|
| i001 | 22×17 | solved |
| i002 | 23×20 | solved |
| i003 | 30×24 | solved |
| i004 | 26×21 | solved |
| i005 | 44×43 | answered, not solved |
| i006 | 49×40 | solved |
| i007 | 61×66 | answered, not solved |
| i008 | 60×67 | answered, not solved |
| i009 | 65×69 | answered, not solved |
| i010 | 65×68 | answered, not solved |

All 10 instances answered in format (`passed` condition met).

## Determinism

Two full executions over the practice set produced byte-identical
solution files for all 10 instances (`diff -r` clean). All budgets are
work counters (search nodes, probes); the program never reads the clock.

## Timing

Full 10-instance practice run: ~33 s wall on a shared 1.5-vCPU VM
(node v24), against the 60 s sandbox budget for the whole set. The small
and medium instances finish in well under a second each; the remaining
time is the capped search on the large instances.
