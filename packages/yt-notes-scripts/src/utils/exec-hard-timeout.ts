import { execFileSync } from "child_process"

/**
 * execFileSync whose timeout always ends the child.
 * Bun sends the kill signal on timeout and then waits for the child to exit;
 * SIGTERM lets a child that ignores it block indefinitely, SIGKILL cannot be ignored.
 */
export function execFileSyncHardTimeout(
  file: string,
  args: string[],
  timeoutMs: number,
): Buffer {
  return execFileSync(file, args, {
    stdio: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  })
}
