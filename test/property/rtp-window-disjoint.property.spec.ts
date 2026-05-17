// phase d 3/3 (D18) — property: the RTP read-overlay slice tiling is a
// load-bearing correctness invariant (a gap = dropped rows; an overlap =
// double-count). `sliceRtpWindow` claims the three RAW ranges (startEdge,
// endEdge, recency) + the interior bucket-range, taken as half-open instant
// intervals, are pairwise DISJOINT and together tile EXACTLY [from, to). This
// asserts that for arbitrary from<to and arbitrary cutoff (before / inside /
// after the window, bucket-aligned and not) — far more than the example
// reconciliation scenarios can enumerate.
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { sliceRtpWindow } from '../../src/lib/rtp-window.js'

const BASE = Date.UTC(2026, 0, 1) // 2026-01-01T00:00:00Z, an exact UTC hour
const DAY = 86_400_000

describe('property: rtp-window slice tiling', () => {
  test('slices are disjoint and tile [from,to) exactly for any window/cutoff', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10 * DAY }), // from offset
        fc.integer({ min: 1, max: 10 * DAY }), // window length (≥ 1 ms)
        fc.integer({ min: -2 * DAY, max: 12 * DAY }), // cutoff offset (any side)
        (fromOff, len, cutOff) => {
          const fromMs = BASE + fromOff
          const toMs = fromMs + len
          const cutMs = BASE + cutOff
          const s = sliceRtpWindow(new Date(fromMs), new Date(toMs), new Date(cutMs))

          const iv: Array<[number, number]> = []
          if (s.interior) iv.push([s.interior.start.getTime(), s.interior.end.getTime()])
          if (s.startEdge) iv.push([s.startEdge.from.getTime(), s.startEdge.to.getTime()])
          if (s.endEdge) iv.push([s.endEdge.from.getTime(), s.endEdge.to.getTime()])
          if (s.recency) iv.push([s.recency.from.getTime(), s.recency.to.getTime()])
          iv.sort((a, b) => a[0] - b[0])

          // ≥1 slice (sliceRtpWindow is total for from<to), then walk: each
          // slice non-empty, starts exactly where the previous ended (no gap,
          // no overlap), the first at `from`, the last ending at `to`.
          expect(iv.length).toBeGreaterThan(0)
          let cursor = fromMs
          for (const [lo, hi] of iv) {
            expect(hi).toBeGreaterThan(lo) // non-empty
            expect(lo).toBe(cursor) // contiguous: no gap AND no overlap
            cursor = hi
          }
          expect(cursor).toBe(toMs) // exact upper bound, nothing dropped/added
        },
      ),
      { seed: 0x7d_15_70, numRuns: 400, endOnFailure: true },
    )
  })
})
