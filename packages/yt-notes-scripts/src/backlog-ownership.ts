import { spawnSync } from "node:child_process"
import { Client } from "pg"

const BACKLOG_LOCK_NAMESPACE = 799121
const BACKLOG_LOCK_ID = 1

export function legacyEnrichmentProcesses(listing: string): string[] {
  return listing
    .split("\n")
    .filter((line) =>
      /^\s*\d+\s+(?:\S*\/)?bun\s+.*\bsrc\/enrich-video\.ts\b/.test(line),
    )
}

export function assertNoLegacyEnrichment() {
  const result = spawnSync("ps", ["-ww", "-axo", "pid=,args="], {
    encoding: "utf-8",
  })
  if (result.status !== 0)
    throw new Error(`Cannot inspect enrichment processes: ${result.stderr}`)
  const active = legacyEnrichmentProcesses(result.stdout)
  if (active.length)
    throw new Error(`Legacy enrichment is running: ${active.join("; ")}`)
  const disabled = spawnSync(
    "launchctl",
    ["print-disabled", `gui/${process.getuid!()}`],
    { encoding: "utf-8" },
  )
  if (
    disabled.status !== 0 ||
    !/"de\.kims\.yt-pipeline-nightly"\s*=>\s*disabled/.test(disabled.stdout)
  ) {
    throw new Error(
      "Nightly must be disabled before parallel backlog processing",
    )
  }
  const loaded = spawnSync(
    "launchctl",
    ["print", `gui/${process.getuid!()}/de.kims.yt-pipeline-nightly`],
    { encoding: "utf-8" },
  )
  if (loaded.status === 0)
    throw new Error(
      "Nightly must be booted out before parallel backlog processing",
    )
}

/** A dedicated connection owns the lock until every worker has drained. */
export async function acquireBacklogOwnership(
  connectionString: string,
  onLost: (error: Error) => void,
) {
  const client = new Client({
    connectionString,
    application_name: "yt-backlog-owner",
  })
  let closing = false
  client.on("error", (error) => {
    if (!closing) onLost(error)
  })
  client.on("end", () => {
    if (!closing) onLost(new Error("Backlog ownership connection ended"))
  })
  try {
    await client.connect()
    const result = await client.query<{ acquired: boolean }>(
      "select pg_try_advisory_lock($1, $2) as acquired",
      [BACKLOG_LOCK_NAMESPACE, BACKLOG_LOCK_ID],
    )
    if (!result.rows[0]?.acquired)
      throw new Error("Another optimized backlog run owns the queue")
  } catch (error) {
    closing = true
    await client.end()
    throw error
  }
  return async () => {
    closing = true
    await client.end()
  }
}
