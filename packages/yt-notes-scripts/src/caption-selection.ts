import { z } from "zod"
import {
  captionFailure,
  classifyCaptionFailure,
  isTerminalCaptionError,
  type CaptionError,
} from "./caption-contract"

const trackSchema = z.object({ url: z.url(), ext: z.string() }).passthrough()
const tracksSchema = z.record(z.string(), z.array(trackSchema))
export const captionMetadataSchema = z
  .object({
    id: z.string(),
    subtitles: tracksSchema.default({}),
    automatic_captions: tracksSchema.default({}),
  })
  .passthrough()
export type CaptionMetadata = z.infer<typeof captionMetadataSchema>
export interface CaptionSelection {
  language: "de" | "en"
  translated: boolean
  metadata: CaptionMetadata
}

export function captionSessionArgs(
  cookieFile: string,
  browserCookies = false,
): string[] {
  return [
    "--cookies",
    cookieFile,
    ...(browserCookies ? ["--cookies-from-browser=chrome"] : []),
  ]
}

/** A failed cached download must not re-extract the page and replace our selected tracks. */
export function captionDownloadMetadata(
  metadata: CaptionMetadata,
): CaptionMetadata {
  const selected = { ...metadata }
  delete selected.webpage_url
  return selected
}

export function normalizeCaptionLanguage(value: string): string {
  return value
    .replace(/-orig$/, "")
    .split(/[-_]/)[0]!
    .toLowerCase()
}

/** Preserve native alternatives; translated plans are reached only after all native attempts fail. */
export function selectCaptionTracks(
  metadata: CaptionMetadata,
): CaptionSelection[] {
  const plans: CaptionSelection[] = []
  const seen = new Set<string>()
  for (const translated of [false, true]) {
    for (const language of translated
      ? (["en", "de"] as const)
      : (["de", "en"] as const)) {
      let translatedSelected = false
      for (const field of ["subtitles", "automatic_captions"] as const) {
        for (const [code, entries] of Object.entries(metadata[field])) {
          if (
            normalizeCaptionLanguage(code) !== language ||
            (translated && translatedSelected)
          )
            continue
          const tracks = entries
            .filter((entry) => {
              const target = new URL(entry.url).searchParams.get("tlang")
              return (
                (translated ? target !== null : target === null) &&
                ["vtt", "srt"].includes(entry.ext)
              )
            })
            .toSorted(
              (a, b) => Number(b.ext === "vtt") - Number(a.ext === "vtt"),
            )
          for (const track of tracks) {
            const key = new URL(track.url)
            key.searchParams.delete("fmt")
            if (seen.has(key.toString()) || (translated && translatedSelected))
              continue
            seen.add(key.toString())
            plans.push({
              language,
              translated,
              metadata: {
                ...metadata,
                subtitles: field === "subtitles" ? { [language]: [track] } : {},
                automatic_captions:
                  field === "automatic_captions" ? { [language]: [track] } : {},
              },
            })
            if (translated) translatedSelected = true
          }
        }
      }
    }
  }
  return plans
}

export type CaptionAttempt<T> =
  | { ok: true; value: T }
  | { ok: false; error: CaptionError }

/** Metadata can exit successfully even when YouTube only returned an access warning. */
export function captionMetadataFailure(
  metadata: CaptionMetadata,
  diagnostic: string,
): CaptionError | null {
  if (diagnostic.trim()) {
    const failure = classifyCaptionFailure(diagnostic)
    if (failure.code !== "extractor_error") return failure
  }
  if (
    ["private", "needs_auth", "premium_only", "subscriber_only"].includes(
      typeof metadata.availability === "string" ? metadata.availability : "",
    )
  )
    return captionFailure(
      "authentication_required",
      "YouTube requires an authenticated session for this video.",
      // Record the availability so the retry decision does not depend on a warning text.
      [diagnostic.trim(), `availability: ${metadata.availability}`]
        .filter(Boolean)
        .join("\n"),
    )
  if (selectCaptionTracks(metadata).length > 0) return null
  if (
    /WARNING:|ERROR:|PO [Tt]oken|missing subtitles languages|challenge|Unable to extract/i.test(
      diagnostic,
    ) ||
    typeof metadata.title !== "string" ||
    !metadata.title.trim() ||
    /^youtube video #/i.test(metadata.title)
  )
    return captionFailure(
      "extractor_error",
      "Caption extraction was incomplete; absence is not verified.",
      diagnostic,
    )
  const anyTracks =
    Object.keys(metadata.subtitles).length +
      Object.keys(metadata.automatic_captions).length >
    0
  return captionFailure(
    anyTracks ? "unsupported_language" : "no_captions",
    anyTracks
      ? "No supported DE/EN caption track was exposed."
      : "YouTube exposed no caption tracks for this video.",
  )
}

/** A failed request cannot be erased by a later empty file; usable partial success still wins. */
export async function tryCaptionSelections<T>(
  plans: CaptionSelection[],
  attempt: (
    plan: CaptionSelection,
    index: number,
  ) => Promise<CaptionAttempt<T>>,
): Promise<CaptionAttempt<T>> {
  let retryable: CaptionError | undefined
  let noSpeech: CaptionError | undefined
  let last: CaptionError | undefined
  for (const [index, plan] of plans.entries()) {
    // A translation is derived from the same audio; it cannot add speech the original lacks.
    if (plan.translated && noSpeech) continue
    const result = await attempt(plan, index)
    if (result.ok) return result
    last = result.error
    if (result.error.code === "no_speech") noSpeech ??= result.error
    if (!isTerminalCaptionError(JSON.stringify(result.error)))
      retryable ??= result.error
    if (result.error.code === "rate_limited") return result
  }
  return {
    ok: false,
    error:
      retryable ??
      noSpeech ??
      last ??
      captionFailure("extractor_error", "No caption track was attempted."),
  }
}

/** Do not accept music markers, empty cues or repeated single-word ASR artifacts as speech. */
export function hasUsableCaptionText(plain: string): boolean {
  const words = plain.toLowerCase().match(/\p{L}[\p{L}\p{N}'’-]+/gu) ?? []
  return new Set(words).size >= 3
}

const SOUND_MARKER = /\[[^\]]*\]/

/**
 * Classifies a caption file whose plain text is not usable. Reads the raw file,
 * because plain-text conversion drops sound markers such as "[music]"; their
 * presence means the audio carries no speech.
 */
export function unusableCaptionFailure(rawCaptions: string): CaptionError {
  return SOUND_MARKER.test(rawCaptions)
    ? captionFailure(
        "no_speech",
        "The caption track contains only sound markers such as [music]; the video has no speech.",
      )
    : captionFailure(
        "insufficient_captions",
        "Caption files contain fewer than three distinct recognizable words.",
      )
}
