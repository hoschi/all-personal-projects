import { expect, test } from "bun:test"
import {
  drainPair,
  createFailureMonitor,
  createSerialQueue,
  parsePositiveInteger,
  runVideoQueue,
} from "./backlog-queue"

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

test("drain waits for a started sibling even when the other pass rejects", async () => {
  const release = deferred()
  let siblingEnded = false
  let pairEnded = false
  const pair = drainPair(
    Promise.reject(new Error("429 rate limit")),
    release.promise.then(() => {
      siblingEnded = true
      return "done"
    }),
  )
  const outcome = pair.then(
    () => null,
    (error: unknown) => {
      pairEnded = true
      return error
    },
  )
  await Promise.resolve()
  expect(pairEnded).toBe(false)
  release.resolve()
  expect(await outcome).toBeInstanceOf(Error)
  expect(siblingEnded).toBe(true)
})

test("drain preserves both failures, including a programmer error beside a rate limit", async () => {
  const result = await drainPair(
    Promise.reject(new Error("429 rate limit")),
    Promise.reject(new TypeError("broken sibling")),
  ).then(
    () => null,
    (error: unknown) => error,
  )
  expect(result).toBeInstanceOf(AggregateError)
  if (!(result instanceof AggregateError)) throw new Error("Expected aggregate")
  expect(result.errors).toHaveLength(2)
  expect(result.errors[1]).toBeInstanceOf(TypeError)
  expect(result.message).toContain("429")
  expect(result.message).toContain("broken sibling")
})

test("workers overlap, process each ID once and respect the bound", async () => {
  const firstWave = deferred()
  const release = deferred()
  const started: string[] = []
  const completed: string[] = []
  let active = 0
  let peak = 0
  const running = runVideoQueue(
    ["a", "b", "c", "d", "e"],
    2,
    async (id) => {
      started.push(id)
      active++
      peak = Math.max(peak, active)
      if (started.length === 2) firstWave.resolve()
      await release.promise
      active--
      completed.push(id)
    },
    new AbortController().signal,
  )
  await firstWave.promise
  expect(started).toEqual(["a", "b"])
  release.resolve()
  await running
  expect(peak).toBe(2)
  expect(new Set(completed).size).toBe(5)
  expect(completed.toSorted()).toEqual(["a", "b", "c", "d", "e"])
})

test("abort stops dispatch and joins already-started work", async () => {
  const controller = new AbortController()
  const started: string[] = []
  const release = deferred()
  const running = runVideoQueue(
    ["a", "b", "c"],
    2,
    async (id) => {
      started.push(id)
      await release.promise
    },
    controller.signal,
  )
  controller.abort()
  expect(started).toEqual(["a", "b"])
  release.resolve()
  await running
  expect(started).toEqual(["a", "b"])
})

test("a failed worker stops new work but drains another worker before rejecting", async () => {
  const release = deferred()
  const started: string[] = []
  let drained = false
  const running = runVideoQueue(
    ["a", "b", "c"],
    2,
    async (id) => {
      started.push(id)
      if (id === "a") throw new Error("broken")
      await release.promise
      drained = true
    },
    new AbortController().signal,
  )
  const outcome = running.then(
    () => null,
    (error: unknown) => error,
  )
  await Promise.resolve()
  expect(drained).toBe(false)
  release.resolve()
  expect(await outcome).toBeInstanceOf(AggregateError)
  expect(drained).toBe(true)
  expect(started).toEqual(["a", "b"])
})

test("duplicate IDs fail before a model operation starts", async () => {
  let calls = 0
  await expect(
    runVideoQueue(
      ["a", "a"],
      2,
      async () => {
        calls++
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow("Duplicate")
  expect(calls).toBe(0)
})

test("vault operations serialize and a failed operation releases the queue", async () => {
  const serialize = createSerialQueue()
  const release = deferred()
  const entered = deferred()
  const order: string[] = []
  const first = serialize(async () => {
    order.push("first_start")
    entered.resolve()
    await release.promise
    order.push("first_end")
    throw new Error("commit failed")
  })
  const outcome = first.then(
    () => null,
    (error: unknown) => error,
  )
  const second = serialize(async () => {
    order.push("second")
  })
  await entered.promise
  expect(order).toEqual(["first_start"])
  release.resolve()
  expect(await outcome).toBeInstanceOf(Error)
  await second
  expect(order).toEqual(["first_start", "first_end", "second"])
})

test("rate limits stop immediately and three identical failures stop in completion order", () => {
  const stops: string[] = []
  const monitor = createFailureMonitor((reason) => stops.push(reason))
  monitor("error_pass1", "429 rate limit")
  expect(stops).toHaveLength(1)
  monitor(
    "error_pass5_summary_long",
    "Error: timed out (tag=pass5/yt=AAAAAAAAAAA attempt=1)",
  )
  monitor(
    "error_pass5_summary_long",
    "Error: timed out (tag=pass5/yt=BBBBBBBBBBB attempt=1)",
  )
  expect(stops).toHaveLength(1)
  monitor(
    "error_pass5_summary_long",
    "Error: timed out (tag=pass5/yt=CCCCCCCCCCC attempt=1)",
  )
  expect(stops[1]).toContain("three_identical_errors")
  monitor("ok", null)
  monitor("error_pass5_summary_long", "Error: timed out")
  expect(stops).toHaveLength(2)
})

test("concurrency validation accepts 1 through 8 and rejects fractional, zero and unbounded inputs", () => {
  for (const value of ["1", "2", "4", "8"])
    expect(parsePositiveInteger(value, 8)).toBe(Number(value))
  for (const value of ["0", "-1", "1.2", "9", "Infinity", "1junk"])
    expect(() => parsePositiveInteger(value, 8)).toThrow()
})
