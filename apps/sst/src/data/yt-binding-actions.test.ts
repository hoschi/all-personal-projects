import { mock } from "bun:test"

// WICHTIG: mock.module() retroaktiv vor den Imports der zu testenden Datei,
// damit die DB-/Server-Imports beim Laden nicht crashen.
mock.module("@repo/yt-notes-scripts/db", () => ({ prisma: {} }))
mock.module("./prisma", () => ({ prisma: {} }))
mock.module("@tanstack/react-start", () => ({
  createServerOnlyFn: (fn: unknown) => fn,
  createServerFn: () => ({
    inputValidator: () => ({ handler: () => ({}) }),
  }),
}))

import { test, expect } from "bun:test"
import {
  appendToNotizenSection,
  buildVideoDetailsArgs,
  formatMissingTranscriptMessage,
} from "./yt-binding-actions"

test("formatMissingTranscriptMessage maps known caption absence", () => {
  expect(
    formatMissingTranscriptMessage(
      "no subtitles available for languages requested",
    ),
  ).toContain("bisherigen Prüfung")
})

test("formatMissingTranscriptMessage falls back for unknown / empty error", () => {
  expect(formatMissingTranscriptMessage("weird upstream")).toBe(
    "Untertitel konnten nicht geladen werden: weird upstream",
  )
  expect(formatMissingTranscriptMessage(null)).toBe(
    "Untertitel konnten nicht geladen werden (kein Transcript-Text).",
  )
})

test("rate limits are shown as temporary failures without exposing raw diagnostics", () => {
  const message = formatMissingTranscriptMessage(
    JSON.stringify({
      kind: "youtube_caption_error",
      code: "rate_limited",
      message: "HTTP 429",
      diagnostic: "secret signed URL",
    }),
  )
  expect(message).toContain("vorübergehend")
  expect(message).not.toContain("secret")
  expect(message).not.toContain("keine YouTube-Untertitel")
})

test("empty speech and confirmed caption absence have different messages", () => {
  expect(
    formatMissingTranscriptMessage(
      JSON.stringify({
        kind: "youtube_caption_error",
        code: "insufficient_captions",
        message: "Empty",
      }),
    ),
  ).toContain("zu wenig")
  expect(
    formatMissingTranscriptMessage(
      JSON.stringify({
        kind: "youtube_caption_error",
        code: "no_captions",
        message: "None",
      }),
    ),
  ).toContain("derzeit keine Untertitel")
})

test("appendToNotizenSection hängt an existierende Sektion an (Pass-5-Layout mit ---)", () => {
  const md = `---
title: Test
---

# Test

## Notizen

Erste Notiz.

---

## Andere Sektion

Inhalt.
`
  const result = appendToNotizenSection(md, "Zweite Notiz.")
  expect(result).toContain("Erste Notiz.")
  expect(result).toContain("Zweite Notiz.")
  expect(result).toContain("## Andere Sektion")
  const idxFirst = result.indexOf("Erste Notiz.")
  const idxSecond = result.indexOf("Zweite Notiz.")
  const idxTrenner = result.indexOf("\n---\n", idxFirst)
  const idxAndere = result.indexOf("## Andere Sektion")
  expect(idxFirst).toBeLessThan(idxSecond)
  expect(idxSecond).toBeLessThan(idxTrenner)
  expect(idxTrenner).toBeLessThan(idxAndere)
})

test("appendToNotizenSection hängt vor `---`-Trenner ein (echtes Pass-5-Layout)", () => {
  const md = `# Test

## Worum es geht

Pass-5-Synthese-Block.

---

## Notizen

[URL](https://youtu.be/abc)
…bestehender User-Text…

---

## Besprochene Konzepte

Inhalt.
`
  const result = appendToNotizenSection(md, "diktierter Text")
  const idxUserText = result.indexOf("…bestehender User-Text…")
  const idxDiktiert = result.indexOf("diktierter Text")
  // Letzter `---`-Trenner (nach dem Diktat), nicht der zwischen
  // ## Worum es geht und ## Notizen.
  const idxTrenner = result.indexOf("\n---\n", idxDiktiert)
  const idxBesprochene = result.indexOf("## Besprochene Konzepte")
  expect(idxUserText).toBeLessThan(idxDiktiert)
  expect(idxDiktiert).toBeLessThan(idxTrenner)
  expect(idxTrenner).toBeLessThan(idxBesprochene)
  // Trenner darf nicht doppelt vorkommen (kein zusätzlicher `---` durch Insert)
  const trennerCount = (result.match(/\n---\n/g) ?? []).length
  expect(trennerCount).toBe(2) // einer vor `## Notizen`, einer dahinter
})

test("appendToNotizenSection erstellt Notizen-Sektion wenn fehlt", () => {
  const md = `---
title: Test
---

# Test

Body.
`
  const result = appendToNotizenSection(md, "Neue Notiz.")
  expect(result).toContain("## Notizen")
  expect(result).toContain("Neue Notiz.")
})

test("appendToNotizenSection hängt an leere Notizen-Sektion an (Pass-5-Layout mit ---)", () => {
  const md = `# Test

## Notizen

---

## Andere

Inhalt.
`
  const result = appendToNotizenSection(md, "Erste Notiz.")
  const notizenIdx = result.indexOf("## Notizen")
  const notizIdx = result.indexOf("Erste Notiz.")
  const trennerIdx = result.indexOf("\n---\n", notizIdx)
  const andereIdx = result.indexOf("## Andere")
  expect(notizenIdx).toBeLessThan(notizIdx)
  expect(notizIdx).toBeLessThan(trennerIdx)
  expect(trennerIdx).toBeLessThan(andereIdx)
})

test("appendToNotizenSection hängt an Legacy-Sektion ohne `---`-Trenner an", () => {
  // Verteidigt den Fallback-Pfad für alt-formatierte oder
  // handbearbeitete Stubs ohne Pass-5-Trenner.
  const md = `# Test

## Notizen

Erste Notiz.

## Andere

Inhalt.
`
  const result = appendToNotizenSection(md, "Zweite Notiz.")
  const idxFirst = result.indexOf("Erste Notiz.")
  const idxSecond = result.indexOf("Zweite Notiz.")
  const idxAndere = result.indexOf("## Andere")
  expect(idxFirst).toBeLessThan(idxSecond)
  expect(idxSecond).toBeLessThan(idxAndere)
})

test("buildVideoDetailsArgs trennt die Video-ID mit `--` ab", () => {
  // YouTube-IDs dürfen mit `-` beginnen (z.B. -Gj0-EIyx6g). Ohne den
  // `--`-Trenner liest commander so eine ID als unbekannte Option und
  // get_video_details bricht mit "unknown option" ab.
  const args = buildVideoDetailsArgs("-Gj0-EIyx6g")
  expect(args.at(-1)).toBe("-Gj0-EIyx6g")
  expect(args.at(-2)).toBe("--")
  expect(args.at(-3)).toBe("fetch")
})

test("buildVideoDetailsArgs behält den Trenner auch für IDs ohne `-`", () => {
  const args = buildVideoDetailsArgs("dQw4w9WgXcQ")
  expect(args).toEqual([
    "run",
    "packages/yt-notes-scripts/src/get_video_details.ts",
    "fetch",
    "--",
    "dQw4w9WgXcQ",
  ])
})
