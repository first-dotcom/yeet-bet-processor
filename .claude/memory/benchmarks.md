# Performance Baselines

Each entry: date, commit, hardware, methodology, results.

---

## Targets

- p50 < 20ms (process endpoint)
- p99 < 100ms (process endpoint)
- ≥ 3000 req/s single instance
- p99 < 200ms (RTP endpoints)
- 1M rounds × 1K users seeding < 5min

## Methodology

- Tool: autocannon
- Phases: 30s warmup, then 60s measure
- Connections: 100
- Local Docker Postgres (no network latency)
- Hardware: <fill at first benchmark>

## Runs

(populated as benchmarks are run)

### Template

**Run N — <date>**
- Commit: <SHA>
- Hardware: <CPU, RAM, OS>
- p50 process: ...
- p99 process: ...
- throughput: ... req/s
- p50 RTP users: ...
- p99 RTP users: ...
- p50 RTP casino: ...
- p99 RTP casino: ...
- Notes: ...