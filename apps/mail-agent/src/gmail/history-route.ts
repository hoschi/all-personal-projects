export type HistoryRouteInput = {
  messageAddedIds: string[]
  labelChangeIds: string[]
  aiMatchedIds: string[]
  aiUnresolvedIds: string[]
  skipMatchedIds: string[]
  skipUnresolvedIds: string[]
}

export type HistoryRouteResult = {
  aiIds: string[]
  arrivalIds: string[]
}

export function routeHistoryCandidates(
  input: HistoryRouteInput,
): HistoryRouteResult {
  const eventOrder = [...input.messageAddedIds, ...input.labelChangeIds]
  const eventIdSet = new Set(eventOrder)
  const aiMatchedSet = new Set(input.aiMatchedIds)

  const aiIds: string[] = []
  const seenAi = new Set<string>()

  for (const messageId of eventOrder) {
    if (!aiMatchedSet.has(messageId) || seenAi.has(messageId)) {
      continue
    }

    if (!eventIdSet.has(messageId)) {
      continue
    }

    seenAi.add(messageId)
    aiIds.push(messageId)
  }

  const excludedFromArrival = new Set<string>([
    ...input.aiMatchedIds,
    ...input.aiUnresolvedIds,
    ...input.skipMatchedIds,
    ...input.skipUnresolvedIds,
  ])

  const arrivalIds: string[] = []
  const seenArrival = new Set<string>()

  for (const messageId of input.messageAddedIds) {
    if (excludedFromArrival.has(messageId) || seenArrival.has(messageId)) {
      continue
    }

    seenArrival.add(messageId)
    arrivalIds.push(messageId)
  }

  return { aiIds, arrivalIds }
}
