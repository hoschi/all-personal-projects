# Parallel backlog enrichment

The Nightly continues to use `src/enrich-video.ts` sequentially. Parallelism is an explicit, separate entry point:

```sh
cd packages/yt-notes-scripts
bun run src/enrich-backlog.ts --classification arbeit --limit 20 --concurrency 2
```

Concurrency accepts integers from 1 through 8. The batch limit accepts 1 through 200. Load `DATABASE_URL` through the package's existing local environment. No model or prompt settings change.

Before starting, disable and unload the Nightly using the existing deployment procedure, and finish any running sequential enrichment. The parallel CLI checks those preconditions. Do not start legacy enrichment, relocate, recovery or reindex alongside a parallel run. A database advisory lock prevents a second parallel CLI from starting; legacy commands do not participate in that lock.

The CLI selects one ordered snapshot of pending videos and assigns each ID to one worker. It preflights output-path collisions and performs vault cleanup once before dispatch. Model calls overlap across videos. Stub migration and final stub updates plus commits share one serial queue. Failed commits become visible errors in this path; the existing sequential path retains its behavior.

For a repeatable cohort, pass `--ids-file /path/to/cohort.txt`: one pending YouTube ID per line, no duplicates, within the batch limit. Missing/non-pending IDs reject the cohort before model dispatch. Keep cohort files, run events, resource samples and usage information in private local storage; never commit them.

Progress is emitted as JSON lines: `batch_start`, `video_start`, `vault_start`, `vault_end`, `video_end`, and `batch_end`. Timestamps are epoch milliseconds and elapsed values use a monotonic clock. Output contains private video IDs and content metadata: redirect it to private local storage.

SIGINT/SIGTERM stop new dispatch and drain in-flight work before releasing ownership. A detected rate-limit error or three equal consecutive failures also stops dispatch; untouched IDs remain pending. Check the supervising Codex session's current quota before every batch, and pause at 95% until reset plus two minutes. In-flight calls are allowed to finish.

After each drained batch, inspect its DB errors and run the existing sequential recovery:

```sh
bun run src/enrich-video.ts --retry-post-critical-errors --classification arbeit --limit 10 -y
```

Run the existing relocate/reindex steps after each five completed batches and at completion. Recover interrupted `critical_ok` rows explicitly through the existing supported recovery procedure before restarting; do not assume the pending selector includes them. Leave Nightly re-enablement to its operator.

Choose concurrency from repeated measured cohorts, actual batch wall time, completed eligible videos, error/commit evidence, CPU/RSS, memory pressure, OHS latency and quota. Larger concurrency is not automatically faster. Expected skips do not count as enriched videos. Keep all measurements local.
