import { expect, test } from "bun:test"
import {
  captionMetadataSchema,
  selectCaptionTracks,
  hasUsableCaptionText,
  tryCaptionSelections,
  captionMetadataFailure,
  unusableCaptionFailure,
} from "./caption-selection"
import { toPlainText } from "./subtitle-processors"
import {
  captionFailure,
  classifyCaptionFailure,
  isRetryableCaptionError,
  isTerminalCaptionError,
  parseCaptionError,
  requiresAccountSession,
} from "./caption-contract"

const native = {
  url: "https://www.youtube.com/api/timedtext?lang=en",
  ext: "vtt",
}
const translated = {
  url: "https://www.youtube.com/api/timedtext?lang=uk&tlang=en",
  ext: "vtt",
}

test("a generic English alias containing translations cannot hide the native original", () => {
  const metadata = captionMetadataSchema.parse({
    id: "example",
    automatic_captions: { en: [translated], "en-orig": [native] },
  })
  const plans = selectCaptionTracks(metadata)
  expect(plans).toHaveLength(2)
  expect(plans[0]?.translated).toBe(false)
  expect(plans[0]?.metadata.automatic_captions.en).toEqual([native])
  expect(plans[0]?.metadata.automatic_captions["en-orig"]).toBeUndefined()
})

test("native success prevents a translated request despite retaining fallback plans", async () => {
  const plans = selectCaptionTracks(
    captionMetadataSchema.parse({
      id: "example",
      automatic_captions: { en: [translated], "en-orig": [native] },
    }),
  )
  const attempted: boolean[] = []
  const result = await tryCaptionSelections(plans, async (plan) => {
    attempted.push(plan.translated)
    return { ok: true, value: "usable speech" }
  })
  expect(result.ok).toBe(true)
  expect(attempted).toEqual([false])
})

test("an empty manual track does not suppress a usable automatic original", async () => {
  const manual = { ...native, url: native.url + "&track=manual" }
  const plans = selectCaptionTracks(
    captionMetadataSchema.parse({
      id: "example",
      subtitles: { en: [manual] },
      automatic_captions: { "en-orig": [native] },
    }),
  )
  const result = await tryCaptionSelections(plans, async (_plan, index) =>
    index === 0
      ? {
          ok: false,
          error: captionFailure("insufficient_captions", "Empty manual cues"),
        }
      : { ok: true, value: "usable automatic speech" },
  )
  expect(result).toEqual({ ok: true, value: "usable automatic speech" })
})

test("a translated fallback is tried after all native tracks lack usable content", async () => {
  const plans = selectCaptionTracks(
    captionMetadataSchema.parse({
      id: "example",
      automatic_captions: { en: [translated], "en-orig": [native] },
    }),
  )
  const result = await tryCaptionSelections(plans, async (plan) =>
    plan.translated
      ? { ok: true, value: "usable translated speech" }
      : {
          ok: false,
          error: captionFailure("insufficient_captions", "Empty original cues"),
        },
  )
  expect(result).toEqual({ ok: true, value: "usable translated speech" })
})

test("a network failure is not erased by a later empty caption file", async () => {
  const plans = selectCaptionTracks(
    captionMetadataSchema.parse({
      id: "example",
      subtitles: {
        de: [{ ...native, url: native.url + "&track=de" }],
        en: [native],
      },
    }),
  )
  const result = await tryCaptionSelections(plans, async (_plan, index) => ({
    ok: false,
    error:
      index === 0
        ? captionFailure("network_error", "Interrupted")
        : captionFailure("insufficient_captions", "Empty"),
  }))
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe("network_error")
})

test("manual regional German captions keep their URL while normalizing the output language", () => {
  const german = {
    ...native,
    url: "https://www.youtube.com/api/timedtext?lang=de-DE",
  }
  const plans = selectCaptionTracks(
    captionMetadataSchema.parse({
      id: "example",
      subtitles: { "de-DE": [german] },
    }),
  )
  expect(plans[0]?.language).toBe("de")
  expect(plans[0]?.metadata.subtitles.de).toEqual([german])
})

test("translation is a single delayed fallback only when no native DE/EN track exists", () => {
  const plans = selectCaptionTracks(
    captionMetadataSchema.parse({
      id: "example",
      automatic_captions: {
        "es-orig": [
          { ...native, url: "https://www.youtube.com/api/timedtext?lang=es" },
        ],
        en: [translated],
      },
    }),
  )
  expect(plans).toHaveLength(1)
  expect(plans[0]?.translated).toBe(true)
  expect(plans[0]?.language).toBe("en")
})

test("missing language support is distinct from an empty metadata collection", () => {
  const metadata = captionMetadataSchema.parse({
    id: "example",
    automatic_captions: { "es-orig": [native] },
  })
  expect(selectCaptionTracks(metadata)).toHaveLength(0)
  expect(Object.keys(metadata.automatic_captions)).toHaveLength(1)
  expect(captionMetadataSchema.safeParse({ subtitles: [] }).success).toBe(false)
})

test("429 diagnostics take priority over a generic subtitle failure or absence message", () => {
  const failure = classifyCaptionFailure(
    "Unable to download video subtitles: HTTP Error 429: Too Many Requests",
  )
  expect(failure.code).toBe("rate_limited")
  expect(isTerminalCaptionError(JSON.stringify(failure))).toBe(false)
})

test("structured errors preserve codes, redact signed URLs, and do not trust legacy text as absence", () => {
  const failure = captionFailure(
    "network_error",
    "Connection interrupted",
    "https://example.com/signed?secret=token failed",
  )
  expect(failure.diagnostic).not.toContain("secret")
  expect(parseCaptionError(JSON.stringify(failure))?.code).toBe("network_error")
  expect(isTerminalCaptionError("unable to download video subtitles")).toBe(
    false,
  )
  expect(parseCaptionError("{broken")).toBeNull()
  expect(
    isTerminalCaptionError(
      JSON.stringify(captionFailure("no_captions", "No tracks")),
    ),
  ).toBe(true)
})

test("blank cues and repeated ASR artifacts are not accepted as usable speech", () => {
  expect(hasUsableCaptionText("")).toBe(false)
  expect(hasUsableCaptionText("W W")).toBe(false)
  expect(hasUsableCaptionText("Allah Allah Allah")).toBe(false)
  expect(
    hasUsableCaptionText("A real tutorial explains the deployment procedure."),
  ).toBe(true)
  expect(
    hasUsableCaptionText("Ein Tutorial erklärt die korrekte Einrichtung."),
  ).toBe(true)
})

test.each([
  "WARNING: [youtube] Private video. If the owner has granted you access, please sign in.",
  "WARNING: [youtube] Private video.",
  "WARNING: [youtube] Join this channel to get access to members-only content.",
  "WARNING: [youtube] Sign in to confirm your age.",
])(
  "successful metadata with an access warning stays retryable: %s",
  (diagnostic) => {
    const metadata = captionMetadataSchema.parse({
      id: "example",
      title: "Video title",
    })
    const failure = captionMetadataFailure(metadata, diagnostic)
    expect(failure?.code).toBe("authentication_required")
    expect(isTerminalCaptionError(JSON.stringify(failure))).toBe(false)
  },
)

test.each(["private", "needs_auth", "premium_only", "subscriber_only"])(
  "restricted availability cannot establish caption absence without warnings: %s",
  (availability) => {
    const metadata = captionMetadataSchema.parse({
      id: "example",
      title: "Video title",
      availability,
    })
    expect(captionMetadataFailure(metadata, "")?.code).toBe(
      "authentication_required",
    )
  },
)

test("removed and region-blocked videos keep an unavailability reason", () => {
  const metadata = captionMetadataSchema.parse({
    id: "example",
    title: "Video title",
  })
  for (const diagnostic of [
    "WARNING: Video has been removed",
    "WARNING: Video is not available in your country",
  ]) {
    expect(captionMetadataFailure(metadata, diagnostic)?.code).toBe(
      "unavailable",
    )
  }
})

test("empty tracks with any unresolved warning do not establish absence", () => {
  const metadata = captionMetadataSchema.parse({
    id: "example",
    title: "Video title",
  })
  for (const diagnostic of [
    "WARNING: No title found in player responses",
    "WARNING: No video formats found!",
    "WARNING: Missing subtitles languages because a PO token was not provided.",
  ]) {
    expect(captionMetadataFailure(metadata, diagnostic)?.code).toBe(
      "extractor_error",
    )
  }
})

test("placeholder or untitled metadata does not establish caption absence", () => {
  for (const title of [undefined, "", "youtube video #example"]) {
    expect(
      captionMetadataFailure(
        captionMetadataSchema.parse({ id: "example", title }),
        "",
      )?.code,
    ).toBe("extractor_error")
  }
})

test("complete warning-free metadata can establish absence or unsupported language", () => {
  const metadata = captionMetadataSchema.parse({
    id: "example",
    title: "Video title",
  })
  expect(captionMetadataFailure(metadata, "")?.code).toBe("no_captions")
  expect(
    captionMetadataFailure({ ...metadata, subtitles: { fr: [native] } }, "")
      ?.code,
  ).toBe("unsupported_language")
})

test("available native captions remain usable despite missing media formats", () => {
  const metadata = captionMetadataSchema.parse({
    id: "example",
    title: "Video title",
    automatic_captions: { "en-orig": [native] },
  })
  expect(
    captionMetadataFailure(metadata, "WARNING: No video formats found!"),
  ).toBeNull()
  expect(
    captionMetadataFailure(metadata, "WARNING: Sign in to confirm your age.")
      ?.code,
  ).toBe("authentication_required")
})

// Diagnostics as yt-dlp wrote them into transcript.error (production rows, 2026-11).
const accountBoundDiagnostics = [
  "WARNING: [youtube] Join this channel to get access to members-only content like this video, and other exclusive perks.\nWARNING: No video formats found!\nWARNING: Requested format is not available\n",
  "WARNING: [youtube] Private video. If the owner of this video has granted you access, please sign in. Use --cookies-from-browser or --cookies for the authentication.\nWARNING: No video formats found!\n",
  "WARNING: [youtube] Sign in to confirm your age. This video may be inappropriate for some users. Use --cookies-from-browser or --cookies for the authentication.\nWARNING: No video formats found!\n",
]

test.each(accountBoundDiagnostics)(
  "account-bound access waits for the cookie pass instead of the cookieless run: %s",
  (diagnostic) => {
    const failure = JSON.stringify(classifyCaptionFailure(diagnostic))
    expect(isTerminalCaptionError(failure)).toBe(false)
    expect(requiresAccountSession(failure)).toBe(true)
    expect(isRetryableCaptionError(failure, { withCookies: false })).toBe(false)
    expect(isRetryableCaptionError(failure, { withCookies: true })).toBe(true)
  },
)

test.each([
  "WARNING: [youtube] Please sign in. This helps protect our community. Use --cookies-from-browser or --cookies for the authentication.",
  "ERROR: [youtube] Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.",
])("bot protection stays retryable without cookies: %s", (diagnostic) => {
  const failure = JSON.stringify(classifyCaptionFailure(diagnostic))
  expect(parseCaptionError(failure)?.code).toBe("authentication_required")
  expect(requiresAccountSession(failure)).toBe(false)
  expect(isRetryableCaptionError(failure, { withCookies: false })).toBe(true)
})

test.each(["private", "needs_auth", "premium_only", "subscriber_only"])(
  "restricted availability without a warning is account-bound: %s",
  (availability) => {
    const metadata = captionMetadataSchema.parse({
      id: "example",
      title: "Video title",
      availability,
    })
    const failure = JSON.stringify(captionMetadataFailure(metadata, ""))
    expect(requiresAccountSession(failure)).toBe(true)
    expect(isRetryableCaptionError(failure, { withCookies: false })).toBe(false)
  },
)

test("terminal and transient failures keep their retry decision in both sessions", () => {
  const terminal = JSON.stringify(captionFailure("no_captions", "No tracks"))
  const transient = JSON.stringify(captionFailure("network_error", "Timeout"))
  for (const withCookies of [false, true]) {
    expect(isRetryableCaptionError(terminal, { withCookies })).toBe(false)
    expect(isRetryableCaptionError(transient, { withCookies })).toBe(true)
  }
})

// Automatic English track of UTubvRLX2j4 (music-only product demo), shortened.
const MUSIC_ONLY_VTT = `WEBVTT
Kind: captions
Language: en

00:00:13.755 --> 00:00:21.605 align:start position:0%
 
[music]

00:00:21.605 --> 00:00:21.615 align:start position:0%
 
 

00:00:50.200 --> 00:00:56.975 align:start position:0%
 
&gt;&gt; Mmm.

00:00:56.985 --> 00:01:10.730 align:start position:0%
 
&gt;&gt; [music]
`

test("a track with only sound markers is classified as no speech", () => {
  expect(hasUsableCaptionText(toPlainText(MUSIC_ONLY_VTT))).toBe(false)
  const failure = unusableCaptionFailure(MUSIC_ONLY_VTT)
  expect(failure.code).toBe("no_speech")
  expect(isTerminalCaptionError(JSON.stringify(failure))).toBe(true)
})

test("a short track without sound markers stays insufficient captions", () => {
  expect(unusableCaptionFailure("W W").code).toBe("insufficient_captions")
  expect(unusableCaptionFailure("").code).toBe("insufficient_captions")
})

test("a no-speech original skips the translated fallback of the same audio", async () => {
  const plans = selectCaptionTracks(
    captionMetadataSchema.parse({
      id: "example",
      automatic_captions: { en: [translated], "en-orig": [native] },
    }),
  )
  const attempted: boolean[] = []
  const result = await tryCaptionSelections(plans, async (plan) => {
    attempted.push(plan.translated)
    return plan.translated
      ? {
          ok: false,
          error: captionFailure("rate_limited", "Translated request rejected"),
        }
      : {
          ok: false,
          error: unusableCaptionFailure(MUSIC_ONLY_VTT),
        }
  })
  expect(attempted).toEqual([false])
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe("no_speech")
})

test("a retryable native failure still outranks a no-speech track", async () => {
  const plans = selectCaptionTracks(
    captionMetadataSchema.parse({
      id: "example",
      subtitles: {
        de: [{ ...native, url: native.url + "&track=de" }],
        en: [native],
      },
    }),
  )
  const result = await tryCaptionSelections(plans, async (_plan, index) => ({
    ok: false,
    error:
      index === 0
        ? captionFailure("network_error", "Interrupted")
        : unusableCaptionFailure("[music]"),
  }))
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe("network_error")
})
