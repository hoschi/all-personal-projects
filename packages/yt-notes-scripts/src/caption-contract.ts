import { z } from "zod"

export const CAPTION_ERROR_CODES = [
  "no_captions",
  "unsupported_language",
  "insufficient_captions",
  "no_speech",
  "rate_limited",
  "authentication_required",
  "unavailable",
  "network_error",
  "extractor_error",
  "invalid_metadata",
  "tool_missing",
] as const

const captionErrorSchema = z.object({
  kind: z.literal("youtube_caption_error"),
  code: z.enum(CAPTION_ERROR_CODES),
  message: z.string(),
  diagnostic: z.string().optional(),
})
export type CaptionError = z.infer<typeof captionErrorSchema>
export type CaptionErrorCode = CaptionError["code"]

export function parseCaptionError(
  value: string | null | undefined,
): CaptionError | null {
  if (!value) return null
  try {
    const data: unknown = JSON.parse(value)
    const parsed = captionErrorSchema.safeParse(data)
    return parsed.success ? parsed.data : null
  } catch {
    return null // Legacy error text is deliberately not interpreted as structured data.
  }
}

export function isTerminalCaptionError(error: string): boolean {
  const code = parseCaptionError(error)?.code
  return (
    code === "no_captions" ||
    code === "unsupported_language" ||
    code === "insufficient_captions" ||
    code === "no_speech" ||
    code === "unavailable"
  )
}

// Restrictions bound to a signed-in account: members-only, private, age-gated or restricted availability.
// Bot protection ("Please sign in. This helps protect our community") is not listed; it can clear without cookies.
const ACCOUNT_BOUND_ACCESS =
  /members.only|join this channel|private video|video is private|confirm your age|age.restricted|^availability: (?:private|needs_auth|premium_only|subscriber_only)$/im

/** Only a cookie session can resolve this failure; a cookieless retry repeats the same result. */
export function requiresAccountSession(error: string): boolean {
  const parsed = parseCaptionError(error)
  return (
    parsed?.code === "authentication_required" &&
    ACCOUNT_BOUND_ACCESS.test(parsed.diagnostic ?? "")
  )
}

/** Whether a persisted failure is worth another attempt in a session with or without cookies. */
export function isRetryableCaptionError(
  error: string,
  session: { withCookies: boolean },
): boolean {
  if (isTerminalCaptionError(error)) return false
  return session.withCookies || !requiresAccountSession(error)
}

export function captionFailure(
  code: CaptionErrorCode,
  message: string,
  diagnostic?: string,
): CaptionError {
  return {
    kind: "youtube_caption_error",
    code,
    message,
    ...(diagnostic
      ? {
          diagnostic: diagnostic
            .replace(/https?:\/\/\S+/g, "[URL]")
            .slice(-2500),
        }
      : {}),
  }
}

export function classifyCaptionFailure(output: string): CaptionError {
  if (/HTTP (?:Error )?429|Too Many Requests/i.test(output))
    return captionFailure(
      "rate_limited",
      "YouTube temporarily rejected the subtitle request (HTTP 429).",
      output,
    )
  if (
    /Sign in|login required|members.only|join this channel|age.restricted|confirm your age|private video|video is private/i.test(
      output,
    )
  )
    return captionFailure(
      "authentication_required",
      "YouTube requires an authenticated session for this video.",
      output,
    )
  if (
    /video unavailable|has been removed|not available in your country/i.test(
      output,
    )
  )
    return captionFailure(
      "unavailable",
      "The video is unavailable to this session.",
      output,
    )
  if (
    /timed? out|timeout|connection|SSL|certificate|network|HTTP Error 5\d\d/i.test(
      output,
    )
  )
    return captionFailure(
      "network_error",
      "A network error interrupted caption retrieval.",
      output,
    )
  return captionFailure(
    "extractor_error",
    "Caption extraction failed; this does not establish caption absence.",
    output,
  )
}
