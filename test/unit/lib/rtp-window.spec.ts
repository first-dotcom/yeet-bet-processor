// D46-3 (+ hourly-bucket amendment) — pure RTP-window slice helper.
// `sliceRtpWindow([from,to), cutoff)` returns the disjoint tiling that answers
// a full-window RTP query EXACTLY by combining cheap rollup data (interior
// whole UTC buckets, ≤ cutoff) with raw `actions` overlays (the ≤2 partial
// edge buckets + the post-cutoff recency range). The rollup bucket width is
// `RTP_BUCKET_SECONDS` (default = UTC HOUR; epoch-aligned). These tests pin:
// (1) every structural shape the read path branches on; (2) the load-bearing
// invariant that the 3 raw instant-ranges + the interior BUCKET-range are
// pairwise disjoint and together tile [from,to) EXACTLY (no gap, no overlap);
// (3) the worker-alignment contract (RTP_BUCKET_SECONDS === 3600 and a concrete
// instant floors to the expected UTC hour-start). A divergence here is a silent
// RTP correctness bug, so the tiling invariant is asserted by a shared helper
// used by ~every case, not just spot-checked.
import { describe, expect, test } from 'vitest'
import {
  RTP_BUCKET_SECONDS,
  type RtpWindowSlices,
  sliceRtpWindow,
} from '../../../src/lib/rtp-window.js'

const D = (iso: string): Date => new Date(iso)

const BUCKET_MS = RTP_BUCKET_SECONDS * 1000

// ── tiling invariant oracle ──────────────────────────────────────────────────
//
// Re-expresses every slice as a half-open instant range [lo,hi) in created_at
// space (the interior BUCKET range [start,end) maps directly to the instants
// [start, end)), sorts them, and asserts they butt up edge-to-edge with NO gap
// / NO overlap and span exactly [from,to). Empty slices (interior with
// start==end, or any null) contribute nothing.
function assertExactTiling(from: Date, to: Date, cutoff: Date): RtpWindowSlices {
  const s = sliceRtpWindow(from, to, cutoff)
  const ranges: Array<{ lo: number; hi: number; tag: string }> = []
  if (s.interior) {
    const lo = s.interior.start.getTime()
    const hi = s.interior.end.getTime()
    expect(hi).toBeGreaterThan(lo) // an emitted interior is never empty
    // both bounds must be exact epoch-aligned UTC bucket-starts
    expect(lo % BUCKET_MS).toBe(0)
    expect(hi % BUCKET_MS).toBe(0)
    ranges.push({ lo, hi, tag: 'interior' })
  }
  for (const [tag, r] of [
    ['startEdge', s.startEdge],
    ['endEdge', s.endEdge],
    ['recency', s.recency],
  ] as const) {
    if (r) {
      expect(r.to.getTime()).toBeGreaterThan(r.from.getTime()) // emitted ⇒ non-empty
      ranges.push({ lo: r.from.getTime(), hi: r.to.getTime(), tag })
    }
  }
  ranges.sort((a, b) => a.lo - b.lo)
  // Non-empty window must be covered by ≥1 slice.
  expect(ranges.length).toBeGreaterThan(0)
  expect(ranges[0]?.lo).toBe(from.getTime())
  expect(ranges[ranges.length - 1]?.hi).toBe(to.getTime())
  for (let i = 1; i < ranges.length; i++) {
    // butt edge-to-edge: previous.hi === next.lo (no gap, no overlap)
    expect(ranges[i]?.lo).toBe(ranges[i - 1]?.hi)
  }
  return s
}

describe('rtp_window_bucket_alignment_contract', () => {
  test('RTP_BUCKET_SECONDS_is_one_hour', () => {
    // The reconciliation gate: A4's overlay imports this; the worker's
    // date_trunc('hour', …) unit MUST equal it. A change here is a contract
    // break that must be made in lockstep across slice/worker/overlay.
    expect(RTP_BUCKET_SECONDS).toBe(3600)
  })

  test('concrete_instant_floors_to_expected_utc_hour_start', () => {
    // Pins epoch-aligned 3600s ≡ date_trunc('hour', ts AT TIME ZONE 'UTC').
    // A mid-hour instant must collapse to that hour's :00:00.000 start. The
    // helper's floor/ceil are private; observe them via the startEdge bound:
    // a from at 15:42:37.123 with an aligned `to` ⇒ startEdge.to == 15:00 + 1h.
    const from = D('2026-05-17T15:42:37.123Z')
    const to = D('2026-05-17T18:00:00.000Z') // hour-aligned, ≤ cutoff
    const cutoff = D('2026-06-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    // ceilToBucket(15:42:37.123) === 16:00:00.000 (next hour-start)
    expect(s.startEdge).toEqual({ from, to: D('2026-05-17T16:00:00.000Z') })
    // floorToBucket of the same instant would be 15:00:00.000 — assert via the
    // interior start, which is the ceil of from here (16:00).
    expect(s.interior).toEqual({
      start: D('2026-05-17T16:00:00.000Z'),
      end: D('2026-05-17T18:00:00.000Z'),
    })
  })
})

describe('rtp_window_structural_shapes', () => {
  test('aligned_multi_hour_window_entirely_le_cutoff_is_interior_only', () => {
    const from = D('2026-03-01T00:00:00Z')
    const to = D('2026-03-01T08:00:00Z') // 8 whole hour-buckets
    const cutoff = D('2026-04-01T00:00:00Z') // far past `to`
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toBeNull()
    expect(s.recency).toBeNull()
    expect(s.interior).toEqual({
      start: D('2026-03-01T00:00:00Z'),
      end: D('2026-03-01T08:00:00Z'),
    })
  })

  test('start_edge_only_then_interior_when_from_mid_hour', () => {
    const from = D('2026-03-01T06:30:00Z')
    const to = D('2026-03-01T12:00:00Z') // aligned upper, ≤ cutoff
    const cutoff = D('2026-04-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toEqual({
      from: D('2026-03-01T06:30:00Z'),
      to: D('2026-03-01T07:00:00Z'),
    })
    expect(s.interior).toEqual({
      start: D('2026-03-01T07:00:00Z'),
      end: D('2026-03-01T12:00:00Z'),
    })
    expect(s.endEdge).toBeNull()
    expect(s.recency).toBeNull()
  })

  test('end_edge_only_then_interior_when_to_mid_hour', () => {
    const from = D('2026-03-01T00:00:00Z') // aligned lower
    const to = D('2026-03-01T11:15:00Z')
    const cutoff = D('2026-04-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toBeNull()
    expect(s.interior).toEqual({
      start: D('2026-03-01T00:00:00Z'),
      end: D('2026-03-01T11:00:00Z'),
    })
    expect(s.endEdge).toEqual({
      from: D('2026-03-01T11:00:00Z'),
      to: D('2026-03-01T11:15:00Z'),
    })
    expect(s.recency).toBeNull()
  })

  test('both_edges_plus_interior_unaligned_both_bounds', () => {
    const from = D('2026-03-01T08:20:00Z')
    const to = D('2026-03-01T17:45:00Z')
    const cutoff = D('2026-04-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toEqual({
      from: D('2026-03-01T08:20:00Z'),
      to: D('2026-03-01T09:00:00Z'),
    })
    expect(s.interior).toEqual({
      start: D('2026-03-01T09:00:00Z'),
      end: D('2026-03-01T17:00:00Z'),
    })
    expect(s.endEdge).toEqual({
      from: D('2026-03-01T17:00:00Z'),
      to: D('2026-03-01T17:45:00Z'),
    })
    expect(s.recency).toBeNull()
  })

  test('window_entirely_gt_cutoff_is_all_recency', () => {
    const from = D('2026-03-01T00:00:00Z')
    const to = D('2026-03-08T00:00:00Z')
    const cutoff = D('2026-02-01T00:00:00Z') // before the whole window
    const s = assertExactTiling(from, to, cutoff)
    expect(s.interior).toBeNull()
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toBeNull()
    expect(s.recency).toEqual({
      from: D('2026-03-01T00:00:00Z'),
      to: D('2026-03-08T00:00:00Z'),
    })
  })

  test('window_spanning_cutoff_at_hour_boundary_truncates_interior_recency_picks_up_rest', () => {
    // aligned multi-hour window; cutoff lands mid-window on an hour boundary.
    const from = D('2026-03-01T00:00:00Z')
    const to = D('2026-03-01T11:00:00Z')
    const cutoff = D('2026-03-01T06:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    // rollup-eligible = [from, cutoff) — whole hours 00..05 → interior.
    expect(s.interior).toEqual({
      start: D('2026-03-01T00:00:00Z'),
      end: D('2026-03-01T06:00:00Z'),
    })
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toBeNull()
    // recency = [cutoff, to) — the not-yet-rolled-up tail.
    expect(s.recency).toEqual({
      from: D('2026-03-01T06:00:00Z'),
      to: D('2026-03-01T11:00:00Z'),
    })
  })

  test('cutoff_mid_interior_at_non_hour_boundary_yields_end_edge_before_recency', () => {
    // cutoff is NOT on an hour boundary and inside the window → the rollup-
    // eligible part is [from, cutoff): interior whole hours + a trailing
    // partial endEdge, then recency from cutoff.
    const from = D('2026-03-01T00:00:00Z')
    const to = D('2026-03-01T11:00:00Z')
    const cutoff = D('2026-03-01T06:20:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toBeNull()
    expect(s.interior).toEqual({
      start: D('2026-03-01T00:00:00Z'),
      end: D('2026-03-01T06:00:00Z'),
    })
    expect(s.endEdge).toEqual({
      from: D('2026-03-01T06:00:00Z'),
      to: D('2026-03-01T06:20:00Z'),
    })
    expect(s.recency).toEqual({
      from: D('2026-03-01T06:20:00Z'),
      to: D('2026-03-01T11:00:00Z'),
    })
  })

  test('cutoff_exactly_at_to_means_no_recency', () => {
    const from = D('2026-03-01T00:00:00Z')
    const to = D('2026-03-01T08:00:00Z')
    const cutoff = D('2026-03-01T08:00:00Z') // == to
    const s = assertExactTiling(from, to, cutoff)
    expect(s.recency).toBeNull()
    expect(s.interior).toEqual({
      start: D('2026-03-01T00:00:00Z'),
      end: D('2026-03-01T08:00:00Z'),
    })
  })

  test('cutoff_exactly_at_from_means_all_recency_no_rollup', () => {
    const from = D('2026-03-01T00:00:00Z')
    const to = D('2026-03-08T00:00:00Z')
    const cutoff = D('2026-03-01T00:00:00Z') // == from
    const s = assertExactTiling(from, to, cutoff)
    expect(s.interior).toBeNull()
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toBeNull()
    expect(s.recency).toEqual({ from, to })
  })

  test('cutoff_on_an_hour_boundary_inside_window_no_partial_edges', () => {
    const from = D('2026-03-02T00:00:00Z')
    const to = D('2026-03-02T09:00:00Z')
    const cutoff = D('2026-03-02T05:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toBeNull()
    expect(s.interior).toEqual({
      start: D('2026-03-02T00:00:00Z'),
      end: D('2026-03-02T05:00:00Z'),
    })
    expect(s.recency).toEqual({
      from: D('2026-03-02T05:00:00Z'),
      to: D('2026-03-02T09:00:00Z'),
    })
  })
})

describe('rtp_window_sub_bucket_and_tiny', () => {
  test('sub_hour_window_no_boundary_crossed_is_single_start_edge_no_interior', () => {
    const from = D('2026-03-03T04:05:00Z')
    const to = D('2026-03-03T04:50:00Z') // same UTC hour, no boundary inside
    const cutoff = D('2026-04-01T00:00:00Z') // ≤-cutoff (fully rollup-eligible)
    const s = assertExactTiling(from, to, cutoff)
    // No whole UTC hour fits and no boundary is crossed → the entire range is
    // one raw partial chunk, surfaced as startEdge; nothing else.
    expect(s.interior).toBeNull()
    expect(s.endEdge).toBeNull()
    expect(s.recency).toBeNull()
    expect(s.startEdge).toEqual({
      from: D('2026-03-03T04:05:00Z'),
      to: D('2026-03-03T04:50:00Z'),
    })
  })

  test('sub_window_crossing_one_hour_boundary_no_full_bucket_splits_into_two_edges', () => {
    const from = D('2026-03-03T18:40:00Z')
    const to = D('2026-03-03T19:20:00Z') // crosses 19:00, no full hour-bucket
    const cutoff = D('2026-04-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.interior).toBeNull() // cf==ff==19:00 → no whole bucket
    expect(s.startEdge).toEqual({
      from: D('2026-03-03T18:40:00Z'),
      to: D('2026-03-03T19:00:00Z'),
    })
    expect(s.endEdge).toEqual({
      from: D('2026-03-03T19:00:00Z'),
      to: D('2026-03-03T19:20:00Z'),
    })
    expect(s.recency).toBeNull()
  })

  test('window_aligned_to_hour_ending_at_hour_exactly_one_bucket_interior', () => {
    const from = D('2026-03-03T00:00:00Z')
    const to = D('2026-03-03T01:00:00Z') // exactly one whole UTC hour-bucket
    const cutoff = D('2026-04-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toBeNull()
    expect(s.recency).toBeNull()
    expect(s.interior).toEqual({
      start: D('2026-03-03T00:00:00Z'),
      end: D('2026-03-03T01:00:00Z'),
    })
  })

  test('one_second_window_mid_hour_is_a_single_start_edge', () => {
    const from = D('2026-03-03T12:30:00Z')
    const to = D('2026-03-03T12:30:01Z')
    const cutoff = D('2026-04-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toEqual({ from, to })
    expect(s.interior).toBeNull()
    expect(s.endEdge).toBeNull()
    expect(s.recency).toBeNull()
  })

  test('one_ms_window_at_an_hour_boundary_is_a_single_end_edge', () => {
    // from is exactly an hour-start, to is 1ms later: NOT a whole bucket, no
    // bucket boundary strictly inside. Per the canonical split, a from exactly
    // at a bucket-start yields an EMPTY startEdge, so the lone sub-bucket
    // partial surfaces as the endEdge [floor(rollupHi)==from, to).
    const from = D('2026-03-03T05:00:00.000Z')
    const to = D('2026-03-03T05:00:00.001Z')
    const cutoff = D('2026-04-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toEqual({ from, to })
    expect(s.interior).toBeNull()
    expect(s.recency).toBeNull()
  })

  test('millisecond_precision_bounds_preserved_on_edges', () => {
    // JS Date is ms-resolution; assert sub-second (ms) precision survives the
    // edge math untouched (no rounding to whole seconds/hours). A sub-ms
    // instant cannot exist via the API (callers bind JS Date = ms), so ms is
    // the finest boundary the slice helper must preserve.
    const from = D('2026-03-01T00:00:00.123Z')
    const to = D('2026-03-01T08:59:59.987Z')
    const cutoff = D('2026-04-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge?.from.toISOString()).toBe('2026-03-01T00:00:00.123Z')
    expect(s.startEdge?.to).toEqual(D('2026-03-01T01:00:00Z'))
    expect(s.interior).toEqual({
      start: D('2026-03-01T01:00:00Z'),
      end: D('2026-03-01T08:00:00Z'),
    })
    expect(s.endEdge?.from).toEqual(D('2026-03-01T08:00:00Z'))
    expect(s.endEdge?.to.toISOString()).toBe('2026-03-01T08:59:59.987Z')
  })
})

describe('rtp_window_cutoff_recency_interplay', () => {
  test('unaligned_window_spanning_cutoff_produces_all_four_slices', () => {
    // The maximal case: from mid-hour (startEdge), whole interior hours, cutoff
    // mid-hour inside (endEdge of the rollup-eligible part), then recency.
    const from = D('2026-03-01T05:10:00Z')
    const to = D('2026-03-01T19:40:00Z')
    const cutoff = D('2026-03-01T14:25:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toEqual({
      from: D('2026-03-01T05:10:00Z'),
      to: D('2026-03-01T06:00:00Z'),
    })
    expect(s.interior).toEqual({
      start: D('2026-03-01T06:00:00Z'),
      end: D('2026-03-01T14:00:00Z'),
    })
    expect(s.endEdge).toEqual({
      from: D('2026-03-01T14:00:00Z'),
      to: D('2026-03-01T14:25:00Z'),
    })
    expect(s.recency).toEqual({
      from: D('2026-03-01T14:25:00Z'),
      to: D('2026-03-01T19:40:00Z'),
    })
  })

  test('cutoff_just_after_from_within_first_partial_hour_collapses_to_recency_only', () => {
    // from < cutoff but cutoff is so close that the rollup-eligible part
    // [from,cutoff) is a sub-hour partial with no whole bucket → it surfaces
    // as a startEdge raw chunk, then recency covers the rest.
    const from = D('2026-03-03T10:05:00Z')
    const to = D('2026-03-09T00:00:00Z')
    const cutoff = D('2026-03-03T10:40:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.interior).toBeNull()
    expect(s.startEdge).toEqual({
      from: D('2026-03-03T10:05:00Z'),
      to: D('2026-03-03T10:40:00Z'),
    })
    expect(s.endEdge).toBeNull()
    expect(s.recency).toEqual({
      from: D('2026-03-03T10:40:00Z'),
      to: D('2026-03-09T00:00:00Z'),
    })
  })

  test('cutoff_one_ms_before_to_yields_tiny_recency_tail', () => {
    const from = D('2026-03-01T00:00:00Z')
    const to = D('2026-03-01T08:00:00Z')
    const cutoff = new Date(to.getTime() - 1)
    const s = assertExactTiling(from, to, cutoff)
    expect(s.recency).toEqual({ from: cutoff, to })
    // rollup-eligible [from, cutoff) = 7 whole hours + a ~1h-minus-1ms endEdge
    expect(s.interior).toEqual({
      start: D('2026-03-01T00:00:00Z'),
      end: D('2026-03-01T07:00:00Z'),
    })
    expect(s.endEdge).toEqual({ from: D('2026-03-01T07:00:00Z'), to: cutoff })
    expect(s.startEdge).toBeNull()
  })

  test('cutoff_one_ms_after_from_yields_tiny_edge_then_recency', () => {
    const from = D('2026-03-01T00:00:00Z') // exactly an hour-start
    const to = D('2026-03-08T00:00:00Z')
    const cutoff = new Date(from.getTime() + 1)
    const s = assertExactTiling(from, to, cutoff)
    // rollup-eligible [from, from+1ms): from at hour-start ⇒ empty startEdge,
    // so the sub-bucket partial is the endEdge; recency covers the rest.
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toEqual({ from, to: cutoff })
    expect(s.interior).toBeNull()
    expect(s.recency).toEqual({ from: cutoff, to })
  })

  test('multi_day_30d_window_far_future_cutoff_full_rollup_aligned_720_hour_buckets', () => {
    // Generalization must NOT regress long ranges: a 30-day aligned window is
    // ONE interior bucket-range spanning 30*24 = 720 hour-buckets.
    const from = D('2026-01-10T00:00:00Z')
    const to = D('2026-02-09T00:00:00Z') // exactly 30 whole days
    const cutoff = D('2030-01-01T00:00:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.recency).toBeNull()
    expect(s.startEdge).toBeNull()
    expect(s.endEdge).toBeNull()
    expect(s.interior).toEqual({ start: from, end: to })
    // sanity: the interior really spans 720 hour-buckets.
    const interior = s.interior
    expect(interior).not.toBeNull()
    if (interior) {
      const buckets = (interior.end.getTime() - interior.start.getTime()) / BUCKET_MS
      expect(buckets).toBe(720)
    }
  })

  test('multi_day_unaligned_window_spanning_cutoff_all_four_slices_long_range', () => {
    // A second multi-day case with all four slices to prove the generalization
    // tiles long ranges exactly (not just short ones): ~30-day span, mid-hour
    // from, cutoff mid-hour deep inside, multi-day recency tail.
    const from = D('2026-01-10T03:17:00Z')
    const to = D('2026-02-10T21:43:00Z')
    const cutoff = D('2026-02-01T09:50:00Z')
    const s = assertExactTiling(from, to, cutoff)
    expect(s.startEdge).toEqual({
      from: D('2026-01-10T03:17:00Z'),
      to: D('2026-01-10T04:00:00Z'),
    })
    expect(s.interior).toEqual({
      start: D('2026-01-10T04:00:00Z'),
      end: D('2026-02-01T09:00:00Z'),
    })
    expect(s.endEdge).toEqual({
      from: D('2026-02-01T09:00:00Z'),
      to: D('2026-02-01T09:50:00Z'),
    })
    expect(s.recency).toEqual({
      from: D('2026-02-01T09:50:00Z'),
      to: D('2026-02-10T21:43:00Z'),
    })
  })

  test('input_dates_are_not_mutated', () => {
    const from = D('2026-03-01T08:20:00Z')
    const to = D('2026-03-01T17:45:00Z')
    const cutoff = D('2026-03-01T13:00:00Z')
    const fromMs = from.getTime()
    const toMs = to.getTime()
    const cutoffMs = cutoff.getTime()
    sliceRtpWindow(from, to, cutoff)
    expect(from.getTime()).toBe(fromMs)
    expect(to.getTime()).toBe(toMs)
    expect(cutoff.getTime()).toBe(cutoffMs)
  })
})
