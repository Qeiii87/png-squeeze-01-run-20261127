# Squeeze — Lossless PNG Recompressor

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Qeiii87/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Qeiii87/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

An entry for make.fun's **"Squeeze screenshots into the smallest PNG, 27 November 2026"** bounty ($100 USDC, 50 places).

`main.ts` (Node 22, no dependencies, only built-ins) reads the 8 screenshots
under `/input/<id>/image.png` and writes a losslessly re-compressed PNG to
`/output/<id>/image.png` for each, inside one 60-second wall budget.

## How it works

1. **Decode** each PNG to RGBA and analyse it: colour count, grey, alpha.
2. **Colour forms** — RGBA, RGB (+ tRNS key), grey, grey+alpha, and palette
   (≤256 colours) in three orderings: by count, by luminance, and by greedy
   nearest-neighbour in RGB space.
3. **Filter search** — fixed filters 0 and 4, plus adaptive per-row choices:
   `minsum` (smallest sum of |signed byte|), `pairs` (fewest distinct
   adjacent byte pairs), and `brute` (per-row trial compression at level 4).
4. **Screen** every (form, filter) with one zlib level-6 run; keep the best.
5. **Finish** the top candidates with zlib level 9 (memLevel 8, default and
   filtered strategies) and with **block-split streams** — a fresh Huffman
   table every N rows, joined with `Z_SYNC_FLUSH` — keeping the smallest.
6. **Verify** every output by decoding it and comparing all pixels; if
   anything ever mismatches, fall back to the untouched input bytes.

Fully deterministic: no clock, no randomness, no environment input affects
the output bytes, so the two grading executions match byte for byte.

## Measured results (practice set)

| instance | theme | input | output | saved | vs scale |
|----------|-------|------:|-------:|------:|---------:|
| i001 | flat | 3,687,468 | 12,322 | 99.67% | 0.910× |
| i002 | rich | 3,687,468 | 51,247 | 98.61% | 0.931× |
| i003 | alpha | 3,687,468 | 105,232 | 97.15% | 0.975× |
| i004 | grey | 3,687,468 | 105,496 | 97.14% | 0.955× |
| i005 | flat | 3,687,468 | 16,378 | 99.56% | 0.877× |
| i006 | rich | 3,687,468 | 177,819 | 95.18% | 0.960× |
| i007 | alpha | 3,687,468 | 60,540 | 98.36% | 0.942× |
| i008 | grey | 3,687,468 | 24,506 | 99.34% | 0.914× |

Practice score: **711,411 / 1,000,000** (house baseline fixed-paeth 1.0.0:
420,399; scale alone: 666,670). Total run time on the practice set: ~19 s
of the 60 s wall. Losslessness verified by decoding every output and
comparing all pixels with the originals.

## Local run

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
