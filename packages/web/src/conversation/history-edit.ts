import { conversationsApi } from '../lib/api.js'
import { editableInputTarget, type EditRequestTarget } from './timeline-input.js'

export async function loadFullEditTarget(conversationId: number, preview: EditRequestTarget): Promise<EditRequestTarget> {
  if (preview.entryId === undefined) throw new Error('An input preview requires a history entry ID')
  const entry = await conversationsApi.getEntry(conversationId, preview.entryId)
  const target = editableInputTarget(entry)
  if (!target || target.truncated) throw new Error(`Unable to read the complete input from entry #${preview.entryId}`)
  return { ...target, expectedStateSeq: preview.expectedStateSeq }
}
