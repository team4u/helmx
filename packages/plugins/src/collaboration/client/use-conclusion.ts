import { usePluginContext, usePluginQuery } from '@helmx/plugin-client'
import type { TopicList } from '../topics.ts'
import { useText } from './model.ts'
import { topicKey, type DiscussionTopic } from './topic-model.ts'

/** A preview must never become an editable draft, even while another device is revising it. */
export function useConclusion(topic: DiscussionTopic, enabled = true) {
  const t = useText()
  const { conversationId } = usePluginContext()
  const { conclusion, sourceConversationId, targetConversationId } = topic
  const peerConversationId = conversationId === sourceConversationId ? targetConversationId : sourceConversationId
  const query = usePluginQuery<TopicList>('topics', { conversationId, peerConversationId }, {
    enabled: enabled && !!conclusion?.truncated, revision: conclusion?.createdAt,
  })
  if (!conclusion?.truncated) return { data: conclusion, retry: query.retry }
  const current = query.ready && query.data?.topics.find(row => topicKey(row) === topicKey(topic))?.conclusion
  if (current && !current.truncated && current.createdAt === conclusion.createdAt) return { data: current, retry: query.retry }
  return { data: undefined, retry: query.retry, error: query.error ?? (query.ready ? t('Conclusion changed or unavailable.', '结论已变更或不可用。') : undefined) }
}
