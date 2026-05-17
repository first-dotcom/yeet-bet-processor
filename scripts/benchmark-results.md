# Benchmark Results

> **Curated reference.** `npm run benchmark` regenerates this file with the
> raw machine-specific run only. This committed copy adds the diagnostic
> analysis + honest disposition. Last real runs: 2026-05-16 (PRE-D46 / f2),
> 2026-05-17 (D46 daily re-benchmark + EXPLAIN investigation; then the D46
> **hourly-bucket refinement** + re-benchmark), dev workstation.
>
> **Honest history (no bundling):** (1) f2 found the RTP full-window miss.
> (2) D46 daily rollup delivered the algorithmic O(window)→O(days) fix —
> but EXPLAIN showed an *adversarial window spanning "now"* still forced the
> most-recent **whole day** through the raw path; on this dev box that missed
> D19 at ≥50 conns (a documented per-pattern miss — NOT "self-pollution",
> that earlier claim was retracted). (3) The **hourly-bucket refinement**
> (Option A) shrinks that worst-case raw tail ~24× (day→hour); it now PASSES
> D19 at full 100-conn load for BOTH the realistic AND the adversarial
> window. All numbers below are reconciliation-proven (overlay == raw
> byte-for-byte at 2M).

Methodology: autocannon 8.0.0. Canonical `npm run benchmark` = 30 s warmup
(discarded) + 60 s measure, 100 conns, 5 scenarios. Investigation curve =
10 s warmup + 30 s measure, **RTP-only (NO `/process` writes → zero overlay
pollution)**, 25/50/75/100 conns, post-`ANALYZE`. Node 22+, PG 16 (Docker
Compose), `seed:bench` = 1M rounds × 1K users → 2,000,000 action rows,
30-day `created_at` spread.

## D19 targets
- `/process` p99 < 100 ms, throughput ≥ 3000 req/s
- `/reports/rtp/*` p99 < 200 ms

## PRE-D46 (f2 baseline — the miss that fired the D44 §13 / D46 escalation gate)

| Scenario | p50 | p99 | req/s | non-2xx | Verdict |
|---|---|---|---|---|---|
| process_write_path | 51 ms | **69 ms** | 1925 | 0 | latency PASS / throughput env-bound |
| process_bet_win | 54 ms | **77 ms** | 1814 | 0 | latency PASS / throughput env-bound |
| process_idempotency_replay | 34 ms | 51 ms | 2806 | 0 | INFO (D8 cached path) |
| reports_rtp_users (unfiltered 1st page) | 1018 ms | **1496 ms** | 94 | 0 | **MISS** |
| reports_rtp_casino (31-day window) | 5017 ms | **9463 ms** | 16 | 670 | **MISS** |

Single-query diagnostic: per-user **with `user_ids`** = **1.4 ms PASS**
(indexed seek — the runner's path); per-user unfiltered = 525 ms; casino
30-day = **1726 ms** (Seq Scan ~1.7M rows). The gap was *exclusively* the
seek-less full-window aggregate D44 §13 deferred to this gate.

## D46 daily rollup — algorithmic win, but the adversarial window still missed (the finding that motivated the hourly refinement)

The daily rollup delivered the O(window)→O(days) fix. `EXPLAIN (ANALYZE,
BUFFERS)` on the live 2M dataset isolated the cost precisely: the rollup
**interior** scan is 0.04–0.15 ms (free — the point of D46); ~all latency is
the **most-recent un-settled DAY** served raw from `actions` (≈37 K rows,
`COUNT(DISTINCT (user_id,game_id))` ≈ 38 ms) — served raw *by design* (a day
still receiving writes cannot be rollup-served; the recency/edge overlay
exists for exactly this and is reconciliation-proven exact). So with **daily**
buckets the worst-case raw tail is up to ~24 h. Clean RTP-only curve, daily
buckets (p99 ms; D19 < 200 ms):

| conns | casino REALISTIC | users REALISTIC | casino ADVERSARIAL | users ADVERSARIAL |
|---|---|---|---|---|
| 25  | 6 ✅  | 9 ✅  | 146 ✅ | 193 ✅ |
| 50  | 12 ✅ | 20 ✅ | 228 ❌ | 311 ❌ |
| 75  | 17 ✅ | 26 ✅ | 294 ❌ | 418 ❌ |
| 100 | 24 ✅ | 38 ✅ | **406 ❌** | **556 ❌** |

Realistic window (`to` ≤ cutoff, boundary-aligned) PASSED decisively; the
**adversarial window** (`to` past the ≈6 s watermark into the still-written
day — what canonical `npm run benchmark` uses) **MISSED D19 at ≥50 conns**
on this dev box. Surfaced honestly as a per-pattern miss (intrinsic, bounded
to one day, single-box-saturation — NOT laundered as "self-pollution"; that
claim was retracted). → motivated **Option A: hourly buckets** (shrink the
worst-case raw tail day→hour, ~24×).

## D46 HOURLY refinement — the adversarial miss is CLOSED

Bucket changed UTC-day → UTC-hour (`rtp_user_bucket`/`rtp_casino_bucket`,
`bucket timestamptz` = UTC hour-start; worker `date_trunc('hour', …)`; slice
helper `RTP_BUCKET_SECONDS=3600`; overlay `bucket >= $start AND bucket <
$end`). The un-rollup-able mutable tail shrinks from the current *day* to the
current *hour*.

**Single-query (live 2M, post-`ANALYZE`):**

| Query | PRE-D46 | D46 daily | D46 hourly | Δ vs PRE |
|---|---|---|---|---|
| Casino 30-day, realistic window | 1726 ms | 0.15 ms | **5.5 ms** | ~310× |
| Casino 30-day, **adversarial** (`to` > cutoff) | 1726 ms | ~38 ms | **1.8 ms** | ~960× |
| Per-user unfiltered, 1st page | 525 ms | ~5 ms | **2–3 ms** | ~200× |
| Per-user WITH `user_ids` (runner path) | 1.4 ms | 1.4 ms | **1.4 ms** | unchanged (D46 §3) |

(The adversarial single-query dropped ~38 ms → ~1.8 ms = ~21×, matching the
predicted ~24× raw-tail reduction: the raw slice went from ~37 K rows for the
live *day* to ~1.5 K for the live *hour*.)

**Concurrency curve — RTP-only, zero write pollution, post-`ANALYZE`, 2M rows, HOURLY** (p99 ms; `non-2xx = 0` throughout; D19 < 200 ms):

| conns | casino REALISTIC | users REALISTIC | casino ADVERSARIAL | users ADVERSARIAL |
|---|---|---|---|---|
| 25  | **5** ✅  | **9** ✅  | **8** ✅  | **16** ✅ |
| 50  | **11** ✅ | **21** ✅ | **17** ✅ | **31** ✅ |
| 75  | **18** ✅ | **24** ✅ | **18** ✅ | **61** ✅ |
| 100 | **22** ✅ | **43** ✅ | **29** ✅ | **48** ✅ |

rps: realistic ≈ 7000 casino / 4000 users; **adversarial ≈ 5400 casino /
2900 users** (was ~350 / ~250 daily — the box is no longer saturated because
per-request work dropped ~20×). Worker observed ticking every 60 s
throughout the curve (`rtp_refresh_state.last_refresh_at` advanced
18:06:47 → 18:14:47, cutoff ≈ 6 s behind), concurrent with load,
`non-2xx = 0` — the single-writer worker is genuinely off the read path.

**Correctness proven at scale, not asserted.** On the live 2M-row hourly
dataset, the overlay (`backfilled = true`) was compared byte-for-byte against
the original raw query (`backfilled = false`) for the full 31-day window in
BOTH the realistic and adversarial window: **casino overlay == raw (1 row);
per-user overlay == raw across all users (976 / 1000, every page).** Plus the
full reconciliation suite — 40 scenarios + 1 fast-check property test (incl. the new `s22b` bucket-seam test
proving the JS `floorToBucket` epoch math == the worker's `date_trunc('hour')`
at an exact hour boundary ±1 ms). `s24`/`s24b` pin the now-**cross-hour**
`game_id`-reuse `rounds` residual (same class, deterministic, **zero in
tests / runner / benchmark / all normal play** — `game_id` is unique per
round; §6-definable).

## Disposition (honest)

**`/process` — latency PASS, throughput environmental (unchanged by D46).**
p99 69 / 80 ms (PRE-D46 69 / 77 ms); `non-2xx = 0`; the async single-writer
worker adds zero hot-path cost. Throughput ≈1900 rps environmental on one
dev laptop (spec §7) — the one remaining documented environmental caveat.

**RTP — the escalation gate is CLOSED, both window patterns PASS D19 at
100c.** The algorithmic O(window)→O(days) fix is real and correct
(1726 ms → single-digit ms, overlay == raw proven at 2M). The hourly
refinement eliminated the daily design's only residual miss: the adversarial
window-spanning-now went **casino 406 ms → 29 ms / per-user 556 ms → 48 ms
@ 100c** (~14× / ~13×), now well under the 200 ms gate. **Hard gate
(adversarial 100c casino AND per-user p99 < 200 ms): PASS** (29 ms / 48 ms)
— no escalation to sub-hourly (Option F) needed; F remains a documented
fallback that is not required. Native monthly `actions` partitioning
(D46 §4) remains the production complement for billion-row history /
pathological single-hour bursts (deliberately not in this stock-PG compose).

## Fixes applied across this investigation

- **Post-backfill `ANALYZE`** of the worker-owned rollup tables
  (`src/server.ts`, gated to the boot-backfill path, failure-safe). A bulk
  backfill INSERT does not update planner stats; without it the interior
  scan plans on stale/empty stats (EXPLAIN-confirmed penalty + plan-
  regression risk as the rollup grows). Bug-sensitive test asserts
  `pg_class.reltuples > 0` post-boot (verified: 1720 / 721 after the hourly
  backfill — the `ANALYZE rtp_*_bucket` ran).
- **Hourly bucket refinement (Option A)** — the table/worker/slice/overlay
  day→hour generalization that closes the adversarial-window miss above.

## Methodology detail

- **Sign-on-the-fly (D45 §5 amendment).** Write scenarios compute a fresh
  body + HMAC per request via autocannon `setupRequest`.
- **D46 setup gates (mandatory before any RTP measurement).** `backfilled =
  true` (else reads correctly raw-fall-back; a "miss" then is a false
  negative) AND rollup tables `ANALYZE`d (now automatic post-backfill).
- **Window matters — measure BOTH.** A faithful RTP benchmark reports the
  realistic historical window (the operative case) AND the worst case
  (window spanning the watermark). The canonical `npm run benchmark` default
  (`to` ≈ now) is the worst case; both are now PASS at hourly.
- **Backfill timing.** Hourly boot-backfill of the 2M-row dataset ≈ 173 s
  (vs ≈ 14 s daily — ~24× more bucket groups to recompute, chunked
  `BACKFILL_CHUNK_DAYS=7`); one-shot, awaited in `onReady`, the read path
  raw-falls-back while `backfilled = false`, so it is bounded availability,
  not incorrectness.
- **Hardware**: dev workstation, not production-class; numbers machine-
  relative (spec §7).

## How to reproduce

```bash
docker compose down -v
docker compose up -d --build db                 # --build: D46 is uncommitted
docker compose run --rm migrate                 # applies the (in-place) 0003 hourly
npm run seed:bench                               # 2M actions, 30-day spread (~107 s)
docker compose up -d app                         # boot-backfill (≈173 s) + post-backfill ANALYZE
# verify rtp_refresh_state.backfilled = true, then run /reports/rtp/* under
# autocannon for BOTH a realistic window (to = a past UTC hour ≤ cutoff) and
# the worst-case window (to ≈ now). Canonical:
HMAC_SECRET=test npm run benchmark               # ≈ 8 min (uses the worst-case window)
```
