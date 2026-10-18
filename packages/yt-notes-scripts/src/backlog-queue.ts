export function parsePositiveInteger(value: string, maximum: number): number {
  const parsed = Number(value)
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > maximum
  ) {
    throw new Error(`Expected an integer between 1 and ${maximum}: ${value}`)
  }
  return parsed
}

/** A rejection releases the queue without hiding the caller's error. */
export function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve()
  return async function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation)
    tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

/** Unlike Promise.all, rejection waits for both already-started siblings. */
export async function drainPair<T, U>(
  first: Promise<T>,
  second: Promise<U>,
): Promise<[T, U]> {
  const [a, b] = await Promise.allSettled([first, second])
  if (a.status === "rejected" && b.status === "rejected")
    throw new AggregateError(
      [a.reason, b.reason],
      `Parallel model passes failed: ${String(a.reason)}; ${String(b.reason)}`,
    )
  if (a.status === "rejected") throw a.reason
  if (b.status === "rejected") throw b.reason
  return [a.value, b.value]
}

/** Stop dispatch on abort/failure; always join every already-started task. */
export async function runVideoQueue(
  ids: readonly string[],
  concurrency: number,
  operation: (id: string) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  parsePositiveInteger(String(concurrency), 8)
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate video IDs")
  let next = 0
  const failures: unknown[] = []
  async function worker() {
    while (!signal.aborted && failures.length === 0 && next < ids.length) {
      const id = ids[next++]!
      try {
        await operation(id)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, ids.length) }, worker),
  )
  if (failures.length)
    throw new AggregateError(failures, "Backlog workers failed after draining")
}

export function isRateLimit(error: string): boolean {
  return /usage limit|rate[ _-]?limit|\b429\b|try again at|quota exceeded/i.test(
    error,
  )
}

export function createFailureMonitor(stop: (reason: string) => void) {
  let previous = ""
  let consecutive = 0
  return (status: string, error: string | null) => {
    if (!status.startsWith("error")) {
      previous = ""
      consecutive = 0
      return
    }
    const message = error ?? "Missing error detail"
    if (isRateLimit(message)) {
      stop(`rate_limit: ${message}`)
      return
    }
    const signature = `${status}:${message
      .split("\n")[0]!
      .replace(/\(tag=.*?\)/g, "")
      .replace(/session=[^ ]+/g, "session=*")
      .trim()}`
    consecutive = signature === previous ? consecutive + 1 : 1
    previous = signature
    if (consecutive >= 3) stop(`three_identical_errors: ${signature}`)
  }
}
