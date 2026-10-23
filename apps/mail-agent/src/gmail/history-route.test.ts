import { expect, test } from "bun:test"

import { routeHistoryCandidates } from "./history-route"

test("routes AI match from messageAdded to aiIds only", () => {
  const result = routeHistoryCandidates({
    messageAddedIds: ["a", "b"],
    labelChangeIds: [],
    aiMatchedIds: ["a"],
    aiUnresolvedIds: [],
    skipMatchedIds: [],
    skipUnresolvedIds: [],
  })

  expect(result.aiIds).toEqual(["a"])
  expect(result.arrivalIds).toEqual(["b"])
})

test("routes messageAdded without AI/skip to arrivalIds", () => {
  const result = routeHistoryCandidates({
    messageAddedIds: ["x", "y"],
    labelChangeIds: [],
    aiMatchedIds: [],
    aiUnresolvedIds: [],
    skipMatchedIds: [],
    skipUnresolvedIds: [],
  })

  expect(result.aiIds).toEqual([])
  expect(result.arrivalIds).toEqual(["x", "y"])
})

test("excludes skip matches and unresolved from arrivalIds", () => {
  const result = routeHistoryCandidates({
    messageAddedIds: ["keep", "skip-match", "skip-unresolved"],
    labelChangeIds: [],
    aiMatchedIds: [],
    aiUnresolvedIds: [],
    skipMatchedIds: ["skip-match"],
    skipUnresolvedIds: ["skip-unresolved"],
  })

  expect(result.aiIds).toEqual([])
  expect(result.arrivalIds).toEqual(["keep"])
})

test("excludes AI unresolved from arrivalIds", () => {
  const result = routeHistoryCandidates({
    messageAddedIds: ["ai-ok", "ai-gap", "other"],
    labelChangeIds: [],
    aiMatchedIds: ["ai-ok"],
    aiUnresolvedIds: ["ai-gap"],
    skipMatchedIds: [],
    skipUnresolvedIds: [],
  })

  expect(result.aiIds).toEqual(["ai-ok"])
  expect(result.arrivalIds).toEqual(["other"])
})

test("labelChange AI match goes to aiIds and never arrivalIds", () => {
  const result = routeHistoryCandidates({
    messageAddedIds: [],
    labelChangeIds: ["label-ai"],
    aiMatchedIds: ["label-ai"],
    aiUnresolvedIds: [],
    skipMatchedIds: [],
    skipUnresolvedIds: [],
  })

  expect(result.aiIds).toEqual(["label-ai"])
  expect(result.arrivalIds).toEqual([])
})

test("labelChange without AI match produces neither arrival nor ai", () => {
  const result = routeHistoryCandidates({
    messageAddedIds: ["arrival"],
    labelChangeIds: ["label-only"],
    aiMatchedIds: [],
    aiUnresolvedIds: [],
    skipMatchedIds: [],
    skipUnresolvedIds: [],
  })

  expect(result.aiIds).toEqual([])
  expect(result.arrivalIds).toEqual(["arrival"])
})
