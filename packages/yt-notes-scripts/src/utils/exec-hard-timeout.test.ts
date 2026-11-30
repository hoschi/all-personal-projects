import { expect, test } from "bun:test"
import { execFileSyncHardTimeout } from "./exec-hard-timeout"

test("a child that ignores SIGTERM is still ended at the timeout", () => {
  const started = Date.now()
  expect(() =>
    execFileSyncHardTimeout(
      "bash",
      ["-c", "trap '' TERM; sleep 20 & wait"],
      1_000,
    ),
  ).toThrow(/ETIMEDOUT/)
  expect(Date.now() - started).toBeLessThan(4_000)
}, 30_000)

test("a fast command returns its output", () => {
  expect(
    execFileSyncHardTimeout("bash", ["-c", "echo ok"], 5_000).toString(),
  ).toBe("ok\n")
})
