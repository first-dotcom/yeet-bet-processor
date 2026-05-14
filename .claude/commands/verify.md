Run all quality gates for the current phase.

1. Run `npm run typecheck` — must pass with no errors
2. Run `npm run lint` — must pass clean (if auto-fixable issues found, run `npm run lint:fix` first, then re-run lint)
3. Run `npm test` — must all pass
4. After all three pass, write a one-line summary per check to `test-results.txt` at repo root

Output format:
- ✓ typecheck: clean
- ✓ lint: clean
- ✓ tests: N passed, 0 failed
- Final status: GREEN, or specify which gate failed

If any gate fails, stop and report the error. Do not continue with the next gate.