// D46-3 (+ hourly-bucket amendment) — pure RTP-window slice helper (lib = pure,
// no DB, importable anywhere incl. the repository per CLAUDE.md layer rules).
//
// The D46 scheduled worker rolls every settled `actions` row (created_at <=
// cutoff) into per-(user,currency,UTC-BUCKET) rows in rtp_*_bucket. The slow
// full-window RTP read paths answer a query EXACTLY by combining cheap rollup
// rows with raw `actions` overlays. This function computes the disjoint tiling
// of a half-open instant window `[from, to)` (all UTC) given the worker's
// `cutoff` instant:
//
//   • recency  = [max(from,cutoff), to)         — NOT yet rolled up → RAW.
//   • the rollup-eligible remainder [from, min(to,cutoff)) is keyed by WHOLE
//     UTC buckets in the rollup, so it splits into:
//       - interior  = the whole UTC buckets fully inside it, as a half-open
//                     `timestamptz` BUCKET range [start, end) for
//                     rtp_*_bucket.bucket                          → ROLLUP.
//       - startEdge = the partial first UTC bucket               → RAW.
//       - endEdge   = the partial last UTC bucket                → RAW.
//
// BUCKET GRANULARITY = `RTP_BUCKET_SECONDS` (default UTC HOUR). The bucket is a
// fixed-width epoch-aligned slot; it is NOT hard-coded to "hour" anywhere in
// the logic — sub-hourly is the documented D46-amendment fallback F, so every
// boundary is derived from the constant. See the worker-alignment contract on
// `RTP_BUCKET_SECONDS` below.
//
// INVARIANT (load-bearing — a divergence is a silent RTP correctness bug):
// the three RAW instant-ranges (startEdge, endEdge, recency) plus the interior
// BUCKET-range (its bucket-aligned `start`/`end` instants taken as a half-open
// instant range [start, end)) are pairwise DISJOINT in created_at and together
// tile EXACTLY [from, to) with no gap and no overlap. Edge cases:
//   • cutoff >= to            → no recency.
//   • cutoff <= from          → everything is recency; no interior/edges.
//   • rollup-eligible part is sub-bucket / crosses no whole UTC bucket → edges
//     only, no interior (a sub-bucket-with-no-boundary collapses to ONE
//     startEdge).
//   • bounds exactly on a UTC bucket boundary spanning whole buckets ≤ cutoff
//     → interior only, no edges.
//
// All arithmetic is epoch-relative `getTime()` math — never local-time
// accessors, never UTC field reconstruction, never in-place Date mutation
// (inputs are not mutated).

// Worker-alignment contract — SINGLE SOURCE of the rollup bucket width.
// A4's read overlay imports this; the D46 worker (rtp-refresh.service.ts
// `hourBucket`) and schema.ts (`rtp_user_bucket`/`rtp_casino_bucket`) pin the
// matching SQL definition. It MUST equal the worker's `date_trunc` unit — the
// UTC hour. Reasoning the two are byte-identical: the Unix epoch
// (1970-01-01T00:00:00Z) is itself on a UTC hour boundary, and UTC has no DST
// so every hour is exactly 3600 s aligned to that epoch. Therefore flooring an
// instant to a multiple of 3600 s measured from the epoch yields exactly the
// same instant as PG `date_trunc('hour', ts AT TIME ZONE 'UTC') AT TIME ZONE
// 'UTC'`. (Sub-hourly fallback F: any divisor of 3600 stays epoch-aligned and
// equivalently expressible as a `date_trunc`/`time-bucket` unit — the contract
// generalizes; it is the worker's job to mirror the chosen value.)
export const RTP_BUCKET_SECONDS = 3600

const BUCKET_MS = RTP_BUCKET_SECONDS * 1000

export interface InstantRange {
  from: Date
  to: Date
}

export interface InteriorBucketRange {
  // Both are exact UTC bucket-start Date instants (epoch-aligned multiples of
  // RTP_BUCKET_SECONDS). Used as a half-open predicate against the SQL
  // `timestamptz` bucket column: `bucket >= start AND bucket < end` selects
  // exactly the whole UTC buckets [start .. end - 1 bucket].
  start: Date
  end: Date
}

export interface RtpWindowSlices {
  // ROLLUP source (rtp_*_bucket). null when no whole UTC bucket fits.
  interior: InteriorBucketRange | null
  // RAW source (actions). startEdge also carries the WHOLE rollup-eligible
  // range when it is a single sub-bucket partial (no bucket boundary crossed).
  startEdge: InstantRange | null
  endEdge: InstantRange | null
  // RAW source (actions): the post-cutoff, not-yet-rolled-up tail.
  recency: InstantRange | null
}

// Largest bucket-start instant <= d (truncate to the epoch-aligned bucket).
function floorToBucket(d: Date): Date {
  return new Date(Math.floor(d.getTime() / BUCKET_MS) * BUCKET_MS)
}

// Smallest bucket-start instant >= d. Exactly d when d is itself bucket-aligned.
function ceilToBucket(d: Date): Date {
  const floor = floorToBucket(d)
  if (floor.getTime() === d.getTime()) return floor
  return new Date(floor.getTime() + BUCKET_MS)
}

/**
 * Tile the half-open instant window [from, to) (UTC) against the worker
 * `cutoff` into the disjoint rollup-interior + raw-overlay slices that answer
 * an RTP query exactly. Pure; inputs are not mutated. Caller guarantees a
 * valid window (`from < to`) — the RTP service's `validateTimeRange` enforces
 * this before any DB round-trip, so no defensive empty-window branch here.
 */
export function sliceRtpWindow(from: Date, to: Date, cutoff: Date): RtpWindowSlices {
  const fromMs = from.getTime()
  const toMs = to.getTime()
  const cutoffMs = cutoff.getTime()

  // recency = [max(from,cutoff), to) — only when some of the window is past
  // the cutoff (cutoff < to). Rows with created_at > cutoff are NOT yet rolled
  // up; cutoff itself is the high-water mark of GUARANTEED-rolled-up rows, so
  // the rollup-eligible upper bound is EXCLUSIVE at cutoff and recency is
  // INCLUSIVE there — they butt edge-to-edge with no gap/overlap.
  const recency: InstantRange | null =
    cutoffMs < toMs ? { from: new Date(Math.max(fromMs, cutoffMs)), to: new Date(toMs) } : null

  // Rollup-eligible remainder = [from, min(to,cutoff)) — only when part of the
  // window is at/below the cutoff (from < cutoff). When from >= cutoff the
  // whole window is recency and there is nothing to roll up.
  let interior: InteriorBucketRange | null = null
  let startEdge: InstantRange | null = null
  let endEdge: InstantRange | null = null

  if (fromMs < cutoffMs) {
    const rollupHi = new Date(Math.min(toMs, cutoffMs))
    const cf = ceilToBucket(from) // first bucket-start >= from
    const ff = floorToBucket(rollupHi) // last bucket-start <= rollupHi

    if (cf.getTime() >= rollupHi.getTime()) {
      // No bucket-start lies strictly inside [from, rollupHi): the whole
      // rollup-eligible range is a single sub-bucket partial. (Includes the
      // exactly-one-boundary-at-the-end case cf == rollupHi, where the
      // canonical split would degenerate to an empty interior/endEdge anyway —
      // routing it here keeps the result a single clean raw chunk.)
      startEdge = { from: new Date(fromMs), to: rollupHi }
    } else {
      // Canonical UTC-bucket split of [from, rollupHi):
      //   startEdge = [from, cf)   (empty iff from is exactly a bucket-start)
      //   interior  = [cf,  ff)    (empty iff cf == ff — only one bucket-start,
      //                             no whole bucket between them)
      //   endEdge   = [ff, rollupHi) (empty iff rollupHi is a bucket-start)
      if (fromMs < cf.getTime()) {
        startEdge = { from: new Date(fromMs), to: cf }
      }
      if (cf.getTime() < ff.getTime()) {
        interior = { start: cf, end: ff }
      }
      if (ff.getTime() < rollupHi.getTime()) {
        endEdge = { from: ff, to: rollupHi }
      }
    }
  }

  return { interior, startEdge, endEdge, recency }
}
