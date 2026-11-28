[![Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/ahmadcrypto/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/ahmadcrypto/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze — smallest lossless PNG for a 1280×720 screenshot

One program, `main.ts` (Node 22/26, no dependencies), that reads each
`$MAKEFUN_INPUT_DIR/<id>/image.png` and writes a lossless PNG to
`$MAKEFUN_OUTPUT_DIR/<id>/image.png`.

## How it squeezes

1. **Colour-type reduction** — palette (≤256 colours, transparent entries
   first), grey / grey+alpha when every pixel is grey, RGB when every pixel
   is opaque, RGBA otherwise; a single transparent value is keyed by tRNS
   instead of an alpha channel when one applies.
2. **Per-row filter choice** — every row's best of None / Sub / Up /
   Average / Paeth by the minimum-sum and fewest-distinct-pairs heuristics,
   computed in one fused pass over the row.
3. **Screen + re-compress** — each candidate is screened by zlib level 6;
   the best two are re-compressed at level 9 under several zlib settings
   (memLevel 8/9, default/filtered strategy) and the smallest file wins.

Everything is deterministic: no clock, no randomness, no I/O outside the
input and output directories.

## Practice-set result (kit scorer)

| instance | theme | bytes | points |
|----------|-------|------:|-------:|
| i001 | flat  | 12,496 | 718.4 |
| i002 | rich  | 51,852 | 705.5 |
| i003 | alpha | 106,527 | 675.1 |
| i004 | grey  | 109,665 | 671.8 |
| i005 | flat  | 16,552 | 742.3 |
| i006 | rich  | 178,606 | 690.7 |
| i007 | alpha | 60,890 | 701.9 |
| i008 | grey  | 24,897 | 714.2 |

Total score **702,481** (house baseline fixed-paeth 1.0.0: 420,399). All 8
instances answered exactly, `passed: 1`.

## Run locally

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
MAKEFUN_OUTPUT_DIR=out MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
  MAKEFUN_SCORES_DIR=scores node <kit>/program/scorer/score.ts
```

## License

MIT — see LICENSE.
