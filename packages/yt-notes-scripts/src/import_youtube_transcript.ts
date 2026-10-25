import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  appendFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { Command } from "commander"
import { prisma } from "./db"
import { toLLMFormat, toPlainText } from "./subtitle-processors"
import { ChannelClass } from "./generated/prisma/enums"
import { now } from "./utils/time"
import {
  captionFailure,
  classifyCaptionFailure,
  isTerminalCaptionError,
  type CaptionError,
} from "./caption-contract"
import {
  captionMetadataSchema,
  selectCaptionTracks,
  hasUsableCaptionText,
  tryCaptionSelections,
  captionDownloadMetadata,
  captionSessionArgs,
} from "./caption-selection"

const YT_DLP_BASE = [
  "--ignore-config",
  "--skip-download",
  "--ignore-no-formats-error",
  "--js-runtimes",
  "node",
  "--socket-timeout",
  "20",
  "--retries",
  "1",
  "--extractor-retries",
  "1",
]

export interface CaptionResult {
  ok: boolean
  reason?: string
  code?: CaptionError["code"]
  terminal?: boolean
}

async function runYtDlp(args: string[], workdir: string, cookies: boolean) {
  return new Promise<{ stdout: string; stderr: string; code: number }>(
    (resolve, reject) => {
      const child = spawn(
        "yt-dlp",
        [
          ...YT_DLP_BASE,
          // Preserve the anonymous visitor session across metadata and cached-caption processes.
          ...captionSessionArgs(
            join(workdir, "visitor-session.cookies"),
            cookies,
          ),
          ...args,
        ],
        { cwd: workdir },
      )
      let stdout = "",
        stderr = ""
      const timeout = setTimeout(() => {
        stderr += "\nCaption request timed out"
        child.kill("SIGTERM")
      }, 180_000)
      child.stdout.on("data", (data) => {
        stdout += data.toString()
      })
      child.stderr.on("data", (data) => {
        stderr += data.toString()
      })
      child.on("error", (error) => {
        clearTimeout(timeout)
        reject(error)
      })
      child.on("close", (code) => {
        clearTimeout(timeout)
        resolve({ stdout, stderr, code: code ?? 1 })
      })
    },
  )
}

async function persistFailure(
  videoId: string,
  error: CaptionError,
): Promise<CaptionResult> {
  const reason = JSON.stringify(error)
  const terminal = isTerminalCaptionError(reason)
  await prisma.transcript.upsert({
    where: { youtubeId: videoId },
    update: { error: reason },
    create: {
      youtubeId: videoId,
      error: reason,
      auditStatus: terminal
        ? "transcript_missing"
        : "transcript_error_upstream",
    },
  })
  // Compare the old status atomically: never reset an enriched or failed model run.
  await prisma.transcript.updateMany({
    where: {
      youtubeId: videoId,
      auditStatus: {
        in: ["pending", "transcript_missing", "transcript_error_upstream"],
      },
      auditedMd: null,
    },
    data: {
      auditStatus: terminal
        ? "transcript_missing"
        : "transcript_error_upstream",
      auditError: error.message,
    },
  })
  return { ok: false, reason, code: error.code, terminal }
}

export async function processTranscript(
  videoId: string,
  useCookies = false,
): Promise<CaptionResult> {
  const workdir = await mkdtemp(join(tmpdir(), `yt-tx-${videoId}-`))
  try {
    let metadataRun
    try {
      metadataRun = await runYtDlp(
        [
          "--simulate",
          "--write-auto-subs",
          "--dump-single-json",
          `https://www.youtube.com/watch?v=${videoId}`,
        ],
        workdir,
        useCookies,
      )
    } catch (error) {
      const missing =
        error instanceof Error && "code" in error && error.code === "ENOENT"
      return await persistFailure(
        videoId,
        captionFailure(
          missing ? "tool_missing" : "extractor_error",
          missing ? "yt-dlp is not installed." : "Could not start yt-dlp.",
          String(error),
        ),
      )
    }
    const diagnostic = metadataRun.stderr
    if (metadataRun.code !== 0)
      return await persistFailure(videoId, classifyCaptionFailure(diagnostic))
    let raw: unknown
    try {
      raw = JSON.parse(metadataRun.stdout)
    } catch {
      return await persistFailure(
        videoId,
        captionFailure(
          "invalid_metadata",
          "yt-dlp did not return valid metadata JSON.",
          diagnostic,
        ),
      )
    }
    const parsed = captionMetadataSchema.safeParse(raw)
    if (!parsed.success || parsed.data.id !== videoId)
      return await persistFailure(
        videoId,
        captionFailure(
          "invalid_metadata",
          "Caption metadata failed validation.",
          parsed.success ? "Video ID mismatch" : parsed.error.message,
        ),
      )
    const metadata = parsed.data
    const plans = selectCaptionTracks(metadata)
    if (plans.length === 0) {
      if (
        /PO [Tt]oken|missing subtitles languages|challenge|No supported JavaScript runtime|Unable to extract|WARNING:.*(?:failed|error)/i.test(
          diagnostic,
        )
      )
        return await persistFailure(
          videoId,
          captionFailure(
            "extractor_error",
            "Caption extraction was incomplete; absence is not verified.",
            diagnostic,
          ),
        )
      const anyTracks =
        Object.keys(metadata.subtitles).length +
          Object.keys(metadata.automatic_captions).length >
        0
      return await persistFailure(
        videoId,
        captionFailure(
          anyTracks ? "unsupported_language" : "no_captions",
          anyTracks
            ? "No supported DE/EN caption track was exposed."
            : "YouTube exposed no caption tracks for this video.",
        ),
      )
    }
    const download = await tryCaptionSelections<{
      content: string
      plain: string
      language: string
    }>(plans, async (plan, index) => {
      const destination = join(workdir, `attempt-${index}`)
      const infoFile = join(workdir, `metadata-${index}.json`)
      await writeFile(
        infoFile,
        JSON.stringify(captionDownloadMetadata(plan.metadata)),
      )
      const result = await runYtDlp(
        [
          "--load-info-json",
          infoFile,
          // Keep the concrete subtitle warning instead of an opaque DownloadError.
          "--ignore-errors",
          "--write-auto-subs",
          "--write-sub",
          "--sub-format",
          "vtt/srt",
          "--sub-langs",
          plan.language,
          ...(plan.translated ? ["--sleep-subtitles", "60"] : []),
          "-o",
          `${destination}.%(ext)s`,
        ],
        workdir,
        false,
      )
      const files = (await readdir(workdir)).filter(
        (name) =>
          name.startsWith(`attempt-${index}.`) && /\.(vtt|srt)$/.test(name),
      )
      for (const file of files) {
        const content = await readFile(join(workdir, file), "utf8")
        const plain = toPlainText(content)
        if (!hasUsableCaptionText(plain)) continue
        return { ok: true, value: { content, plain, language: plan.language } }
      }
      return {
        ok: false,
        error:
          files.length > 0
            ? captionFailure(
                "insufficient_captions",
                "Caption files contain fewer than three distinct recognizable words.",
              )
            : classifyCaptionFailure(result.stderr || result.stdout),
      }
    })
    if (!download.ok) return await persistFailure(videoId, download.error)
    await prisma.transcript.upsert({
      where: { youtubeId: videoId },
      update: {
        srt: download.value.content,
        plain: download.value.plain,
        llmFormatted: JSON.stringify(toLLMFormat(download.value.content)),
        lang: download.value.language,
        error: null,
      },
      create: {
        youtubeId: videoId,
        srt: download.value.content,
        plain: download.value.plain,
        llmFormatted: JSON.stringify(toLLMFormat(download.value.content)),
        lang: download.value.language,
      },
    })
    await prisma.transcript.updateMany({
      where: {
        youtubeId: videoId,
        auditStatus: {
          in: ["transcript_missing", "transcript_error_upstream"],
        },
        auditedMd: null,
      },
      data: { auditStatus: "pending", auditError: null },
    })
    return { ok: true }
  } finally {
    await rm(workdir, { recursive: true, force: true })
  }
}

const program = new Command()
  .name("import_youtube_transcript")
  .description(
    "Download original DE/EN captions first; delay necessary translations and preserve actionable failures.",
  )
  .option("--video-id <id>", "Process one video")
  .option("--ids-file <path>", "Fixed video IDs, one per line")
  .option("--limit <n>", "Maximum selected videos", (value) => {
    const n = Number(value)
    if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid limit")
    return n
  })
  .option("--retry-failed", "Retry persisted caption errors", false)
  .option(
    "--recheck-missing",
    "Recheck all marked missing/upstream/error rows, including legacy markers",
    false,
  )
  .option(
    "--with-chrome-cookies",
    "Explicit authenticated retry; may require Keychain access",
    false,
  )
  .option("--classification <value>", "Optional channel-classification filter")
  .option("--report <path>", "Append per-video JSONL receipts")
  .action(
    async (opts: {
      videoId?: string
      idsFile?: string
      limit?: number
      retryFailed: boolean
      recheckMissing: boolean
      withChromeCookies: boolean
      classification?: string
      report?: string
    }) => {
      try {
        const classification =
          opts.classification === undefined
            ? undefined
            : Object.values(ChannelClass).find((c) => c === opts.classification)
        if (opts.classification && !classification)
          throw new Error("Invalid classification")
        let ids: string[]
        if (opts.videoId) ids = [opts.videoId]
        else if (opts.idsFile)
          ids = (await readFile(opts.idsFile, "utf8"))
            .split(/\r?\n/)
            .map((id) => id.trim())
            .filter(Boolean)
        else {
          const rows = await prisma.video.findMany({
            where: {
              ...(classification ? { channel: { classification } } : {}),
              ...(opts.recheckMissing
                ? {
                    OR: [
                      { transcript: { error: { not: null } } },
                      {
                        transcript: {
                          auditStatus: {
                            in: [
                              "transcript_missing",
                              "transcript_error_upstream",
                            ],
                          },
                        },
                      },
                    ],
                  }
                : opts.retryFailed
                  ? { transcript: { error: { not: null } } }
                  : {
                      OR: [
                        { transcript: { is: null } },
                        { transcript: { error: { not: null } } },
                      ],
                    }),
            },
            orderBy: [
              { transcript: { updatedAt: "asc" } },
              { youtubeId: "asc" },
            ],
            select: {
              youtubeId: true,
              transcript: { select: { error: true } },
            },
          })
          ids = rows
            .filter(
              (row) =>
                opts.recheckMissing ||
                !row.transcript?.error ||
                !isTerminalCaptionError(row.transcript.error),
            )
            .map((row) => row.youtubeId)
        }
        if (
          ids.some((id) => !/^[\w-]{11}$/.test(id)) ||
          new Set(ids).size !== ids.length
        )
          throw new Error("Expected unique valid YouTube IDs")
        if (opts.limit) ids = ids.slice(0, opts.limit)
        console.log(`processing ${ids.length} videos`)
        let succeeded = 0,
          failed = 0
        for (const id of ids) {
          const result = await processTranscript(id, opts.withChromeCookies)
          console.log(JSON.stringify({ id, ...result }))
          if (opts.report)
            await appendFile(
              opts.report,
              JSON.stringify({ at: now().toISOString(), id, ...result }) + "\n",
            )
          if (result.ok) succeeded++
          else {
            failed++
            if (!result.terminal) {
              process.exitCode = 3
              if (result.code !== "authentication_required") break
            }
          }
        }
        console.log(JSON.stringify({ succeeded, failed, selected: ids.length }))
      } finally {
        await prisma.$disconnect()
      }
    },
  )

if (import.meta.main) {
  await program.parseAsync().catch((error: unknown) => {
    console.error(error)
    process.exitCode = 2
  })
}
