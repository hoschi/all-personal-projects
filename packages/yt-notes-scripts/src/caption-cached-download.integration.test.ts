import { expect, test } from "bun:test"
import { mkdtemp, writeFile, rm, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  captionDownloadMetadata,
  captionMetadataSchema,
  captionSessionArgs,
} from "./caption-selection"

const localIntegration = Bun.which("yt-dlp") ? test : test.skip

localIntegration(
  "a cached-caption 429 cannot trigger page re-extraction or a media download",
  async () => {
    const requests: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        requests.push(path)
        return new Response(
          path === "/captions" ? "Too Many Requests" : "Unexpected fallback",
          { status: path === "/captions" ? 429 : 500 },
        )
      },
    })
    const root = await mkdtemp(join(tmpdir(), "caption-cache-regression-"))
    const base = `http://127.0.0.1:${server.port}`
    try {
      const metadata = captionMetadataSchema.parse({
        id: "regression1",
        title: "Cached caption regression",
        extractor: "youtube",
        extractor_key: "Youtube",
        webpage_url: `${base}/fallback`,
        formats: [{ format_id: "mock", url: `${base}/media`, ext: "mp4" }],
        subtitles: { en: [{ url: `${base}/captions`, ext: "vtt" }] },
        automatic_captions: {},
      })
      const info = join(root, "metadata.json")
      await writeFile(info, JSON.stringify(captionDownloadMetadata(metadata)))
      const child = Bun.spawn(
        [
          "yt-dlp",
          "--ignore-config",
          "--ignore-no-formats-error",
          "--load-info-json",
          info,
          "--skip-download",
          "--ignore-errors",
          "--write-sub",
          "--sub-langs",
          "en",
          "--sub-format",
          "vtt",
          "--retries",
          "0",
          "--socket-timeout",
          "2",
          "-o",
          join(root, "caption.%(ext)s"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const timeout = setTimeout(() => child.kill(), 10_000)
      const [, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ])
      clearTimeout(timeout)
      expect(
        (await readdir(root)).filter((name) => name.endsWith(".vtt")),
      ).toEqual([])
      expect(stderr).toContain("429")
      expect(stderr).not.toContain("trying with URL")
      expect(requests).toEqual(["/captions"])
    } finally {
      server.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  },
  15_000,
)

localIntegration(
  "cached captions retain the anonymous visitor cookie",
  async () => {
    const requests: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(new URL(request.url).pathname)
        return request.headers.get("cookie")?.includes("visitor=unit-test")
          ? new Response(
              "WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nShared anonymous visitor session works.\n",
            )
          : new Response("Too Many Requests", { status: 429 })
      },
    })
    const root = await mkdtemp(join(tmpdir(), "caption-session-regression-"))
    try {
      const cookies = join(root, "visitor.cookies")
      await writeFile(
        cookies,
        "# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tvisitor\tunit-test\n",
      )
      const metadata = captionMetadataSchema.parse({
        id: "regression2",
        title: "Visitor session regression",
        extractor: "youtube",
        extractor_key: "Youtube",
        webpage_url: `http://127.0.0.1:${server.port}/fallback`,
        formats: [
          {
            format_id: "mock",
            url: `http://127.0.0.1:${server.port}/media`,
            ext: "mp4",
          },
        ],
        subtitles: {
          en: [{ url: `http://127.0.0.1:${server.port}/captions`, ext: "vtt" }],
        },
        automatic_captions: {},
      })
      const info = join(root, "metadata.json")
      await writeFile(info, JSON.stringify(captionDownloadMetadata(metadata)))
      const sessionArgs = captionSessionArgs(cookies)
      expect(sessionArgs).not.toContain("--cookies-from-browser=chrome")
      const child = Bun.spawn(
        [
          "yt-dlp",
          "--ignore-config",
          ...sessionArgs,
          "--ignore-no-formats-error",
          "--load-info-json",
          info,
          "--skip-download",
          "--write-sub",
          "--sub-langs",
          "en",
          "--sub-format",
          "vtt",
          "--retries",
          "0",
          "-o",
          join(root, "caption.%(ext)s"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const timeout = setTimeout(() => child.kill(), 10_000)
      const [code, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ])
      clearTimeout(timeout)
      expect(code).toBe(0)
      expect(stderr).not.toContain("429")
      expect(requests).toEqual(["/captions"])
      expect(await Bun.file(join(root, "caption.en.vtt")).text()).toContain(
        "Shared anonymous visitor",
      )
    } finally {
      server.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  },
  15_000,
)
