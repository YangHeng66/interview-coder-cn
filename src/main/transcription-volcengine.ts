export type VolcengineUtterance = {
  text: string
  definite: boolean
  /** Place in the audio sent on this connection */
  startMs?: number
  endMs?: number
}

export function parseVolcengineUtterances(value: unknown): VolcengineUtterance[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const { text, definite, start_time, end_time } = item as Record<string, unknown>
    if (typeof text !== 'string') return []
    return [
      {
        text,
        definite: definite === true,
        ...(typeof start_time === 'number' && { startMs: start_time }),
        ...(typeof end_time === 'number' && { endMs: end_time })
      }
    ]
  })
}

/**
 * Volcengine resends every utterance of the session in each result. Counting
 * the finished ones makes each utterance finish exactly once, and keeps the
 * partial down to what is still being spoken instead of the whole session.
 */
export class VolcengineUtteranceTracker {
  private finishedCount = 0

  update(
    utterances: VolcengineUtterance[],
    isFinal: boolean
  ): {
    finished: string[]
    partial: string
    finishedEndMs?: number
    partialStartMs?: number
    partialEndMs?: number
  } {
    const finished: string[] = []
    while (
      this.finishedCount < utterances.length &&
      (isFinal || utterances[this.finishedCount].definite)
    ) {
      finished.push(utterances[this.finishedCount].text)
      this.finishedCount++
    }
    const open = utterances.slice(this.finishedCount)
    return {
      finished,
      partial: open.map((utterance) => utterance.text).join(''),
      finishedEndMs: utterances[this.finishedCount - 1]?.endMs,
      partialStartMs: open[0]?.startMs,
      partialEndMs: open.at(-1)?.endMs
    }
  }
}
