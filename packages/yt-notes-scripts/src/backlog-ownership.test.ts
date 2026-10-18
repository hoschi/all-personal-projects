import { expect, test } from "bun:test"
import { legacyEnrichmentProcesses } from "./backlog-ownership"

test("legacy guard recognizes relative/absolute Bun paths without matching shell command text", () => {
  const listing = [
    " 123 /opt/bun run src/enrich-video.ts --pending",
    " 124 bun run /repo/packages/yt-notes-scripts/src/enrich-video.ts --id abc",
    " 125 zsh -c bun run src/enrich-video.ts --pending",
    " 126 bun run src/enrich-backlog.ts",
    " 127 /Users/example/.asdf/installs/bun/1.3.6/bin/bun run src/enrich-video.ts --pending",
  ].join("\n")
  expect(legacyEnrichmentProcesses(listing)).toHaveLength(3)
})
