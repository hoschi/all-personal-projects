#!/usr/bin/env bun
import { realpath, readFile } from "node:fs/promises"
import { Command } from "commander"
import { prisma } from "./db"
import { enrichVideo } from "./enrich-pipeline"
import { findStubPath } from "./stub-path-finder"
import { commitAllInVault } from "./git-commit-helper"
import {
  acquireBacklogOwnership,
  assertNoLegacyEnrichment,
} from "./backlog-ownership"
import {
  createFailureMonitor,
  createSerialQueue,
  parsePositiveInteger,
  runVideoQueue,
} from "./backlog-queue"
import { now } from "./utils/time"

interface BacklogOptions {
  classification: string
  limit: number
  concurrency: number
  idsFile?: string
}

export async function runBacklog(opts: BacklogOptions) {
  parsePositiveInteger(String(opts.limit), 200)
  parsePositiveInteger(String(opts.concurrency), 8)
  if (opts.classification !== "arbeit")
    throw new Error("Only classification arbeit is supported")
  assertNoLegacyEnrichment()
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error("DATABASE_URL is required")
  const controller = new AbortController()
  let stopReason: string | null = null
  let ownershipLost = false
  const stop = (reason: string) => {
    stopReason ??= reason
    controller.abort()
  }
  const release = await acquireBacklogOwnership(connectionString, (error) => {
    ownershipLost = true
    stop(`ownership_lost: ${error.message}`)
  })
  const assertOwnership = () => {
    if (ownershipLost)
      throw new Error("Vault mutation refused after ownership loss")
  }
  const interrupt = () => stop("interrupted")
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  const startedAt = performance.now()
  const serialize = createSerialQueue()
  let runId: string | null = null
  let started = 0
  let ok = 0
  let skipped = 0
  let errored = 0
  let selected = 0
  const emit = (event: string, data: Record<string, unknown> = {}) =>
    console.log(
      JSON.stringify({
        event,
        runId,
        timestampMs: Date.now(),
        elapsedMs: performance.now() - startedAt,
        ...data,
      }),
    )
  const monitor = createFailureMonitor(stop)
  try {
    // A second legacy-process check closes the time spent acquiring ownership.
    assertNoLegacyEnrichment()
    const requested = opts.idsFile
      ? (await readFile(opts.idsFile, "utf-8")).split(/\r?\n/).filter(Boolean)
      : undefined
    if (
      requested &&
      (requested.length > opts.limit ||
        requested.some((id) => !/^[\w-]{11}$/.test(id)) ||
        new Set(requested).size !== requested.length)
    ) {
      throw new Error(
        "IDs file must contain unique YouTube IDs, one per line, within --limit",
      )
    }
    const videos = await prisma.video.findMany({
      where: {
        channel: { classification: "arbeit" },
        transcript: { auditStatus: "pending" },
        ...(requested ? { youtubeId: { in: requested } } : {}),
      },
      select: {
        youtubeId: true,
        durationSec: true,
        transcript: { select: { plain: true } },
      },
      orderBy: { youtubeId: "asc" },
      take: opts.limit,
    })
    if (requested && requested.length !== videos.length)
      throw new Error("Some requested IDs are not pending arbeit videos")
    const destinations = new Map<string, string>()
    for (const video of videos) {
      const stub = await findStubPath(prisma, video.youtubeId)
      if (!stub) continue
      const path = await realpath(stub.absPath)
      if (destinations.has(path))
        throw new Error(
          `Shared stub destination: ${destinations.get(path)}, ${video.youtubeId}: ${path}`,
        )
      destinations.set(path, video.youtubeId)
    }
    const run = await prisma.enrichRun.create({
      data: { trigger: "manual-backlog-parallel", classification: "arbeit" },
    })
    runId = run.id
    selected = videos.length
    emit("batch_start", {
      concurrency: opts.concurrency,
      selected: videos.map((v) => ({
        id: v.youtubeId,
        durationSec: v.durationSec,
        transcriptChars: v.transcript?.plain?.length ?? 0,
      })),
      destinations: Object.fromEntries(destinations),
    })
    // No workers exist while pre-run cleanup touches the shared Git indexes.
    for (const vault of await prisma.vault.findMany()) {
      assertOwnership()
      const result = await commitAllInVault(
        vault.rootPath,
        `yt-enrich: pre-run cleanup (run ${run.id})`,
        "youtube/**",
        assertOwnership,
      )
      if (!result.committed && result.reason !== "no changes")
        throw new Error(`Vault cleanup failed: ${vault.name}: ${result.reason}`)
    }
    await runVideoQueue(
      videos.map((v) => v.youtubeId),
      opts.concurrency,
      async (id) => {
        started++
        const videoStarted = performance.now()
        emit("video_start", { id })
        try {
          const result = await enrichVideo({
            prisma,
            youtubeId: id,
            classification: "arbeit",
            runId: run.id,
            stubPath: (youtubeId) => findStubPath(prisma, youtubeId),
            strictVaultCommits: true,
            failOnUnexpectedError: true,
            assertVaultOwnership: assertOwnership,
            vaultWrite: (phase, operation) =>
              serialize(async () => {
                if (ownershipLost)
                  throw new Error("Vault write refused after ownership loss")
                emit("vault_start", { id, phase })
                try {
                  return await operation()
                } finally {
                  emit("vault_end", { id, phase })
                }
              }),
          })
          const row = await prisma.transcript.findUniqueOrThrow({
            where: { youtubeId: id },
            select: { auditError: true, auditStatus: true },
          })
          if (result.status === "ok") ok++
          else if (result.status.startsWith("skip_") || result.skipped)
            skipped++
          else errored++
          monitor(row.auditStatus, row.auditError)
          emit("video_end", {
            id,
            status: result.status,
            error: row.auditError,
            durationMs: performance.now() - videoStarted,
          })
        } catch (error) {
          errored++
          emit("video_end", {
            id,
            status: "fatal",
            error: error instanceof Error ? error.message : String(error),
            durationMs: performance.now() - videoStarted,
          })
          throw error
        }
      },
      controller.signal,
    )
  } catch (error) {
    stop(`fatal: ${error instanceof Error ? error.message : String(error)}`)
    throw error
  } finally {
    try {
      if (runId) {
        await prisma.enrichRun.update({
          where: { id: runId },
          data: {
            finishedAt: now(),
            countTotal: started,
            countOk: ok,
            countSkipped: skipped,
            countErrored: errored,
          },
        })
        emit("batch_end", {
          concurrency: opts.concurrency,
          selected,
          started,
          unstarted: selected - started,
          ok,
          skipped,
          errored,
          stopReason,
        })
      }
    } finally {
      process.off("SIGINT", interrupt)
      process.off("SIGTERM", interrupt)
      await release()
      await prisma.$disconnect()
    }
  }
  if (stopReason)
    throw new Error(`Backlog stopped after draining: ${stopReason}`)
}

const program = new Command()
  .name("enrich-backlog")
  .description("Opt-in concurrent enrichment; Nightly remains sequential")
  .option("--classification <value>", "Only arbeit", "arbeit")
  .option(
    "--limit <n>",
    "Maximum selected videos (1–200)",
    (v) => parsePositiveInteger(v, 200),
    20,
  )
  .option(
    "--concurrency <n>",
    "Concurrent videos (1–8)",
    (v) => parsePositiveInteger(v, 8),
    2,
  )
  .option("--ids-file <path>", "Fixed cohort: one pending YouTube ID per line")
  .action(runBacklog)

if (import.meta.main) {
  program.parseAsync().catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
}
