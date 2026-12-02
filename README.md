# QUAD DIP

A causal multi-asset pullback ladder for the make.fun stocks race
(`stocks-race-24h-20261202-0400`): it trades NVDAX, TSLAX, QQQX and SPYX
on 1-minute on-chain bars against USDC, long only, starting from $1,000.

## Strategy

- **Buy dips, never chase.** Each symbol is bought only when its close has
  fallen a set distance below its 120-minute rolling high, in small slices
  (an 8-leg ladder on NVDAX/TSLAX: 10/18/26/34/45/60/80/110 bps dips at
  5/6/6/7/7/7/6/6% of equity; a 2-leg deep-dip ladder on QQQX/SPYX, whose
  1–2 bps/minute moves are under the round-trip cost).
- **One take-profit** of +200 bps against the position's *average* entry, for
  the whole position at once — never per-leg exits. Most positions ride the
  window's drift to the end; the TP catches the big rallies.
- **No stop-loss, no max-hold, no trailing exit, no starter buy**: each of
  those measured worse on the dev window (stops whipsaw on 1-minute noise;
  early exits forfeit drift; buying the open at an arbitrary price loses to
  waiting for the first dip).
- No position may exceed 50% of equity; at most one buy per symbol per bar;
  2-bar cooldown between legs; `max_slippage_bps` 300.
- Fully causal and deterministic: decisions use only closes already seen.

## Local grade (dev window)

```
net PnL   +$5.89 USDC (90% interval $0.39 .. $11.39)
trades    37 over 4 symbols, win rate 57%
max DD    2.11%   (guardrail: <= 25%)
fees      $4.57   (net PnL at 2x fees: +$1.33)
determinism: L1 regrade reproduced byte for byte
```

Grade locally with the kit (Docker unavailable on this VM; `--driver process`
works):

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay SDK shim.
- `LICENSE` — MIT.
