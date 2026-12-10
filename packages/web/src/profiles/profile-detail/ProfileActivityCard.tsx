import React, { useMemo } from 'react'
import { Badge, Button, Card, HelperText, HelmxIcon, List, ListRow, Stack, StatusLight, formatTime } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import {
  useConversationBackgroundSlice,
  useConversations,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
} from '../../lib/store-context.js'
import { hasConversationStatusLight } from '../../shell/background-activity-model.js'
import { conversationStatusLabel } from '../../shell/conversation-status-model.js'
import { ConversationStatusLight } from '../../ui/ConversationStatusLight.js'
import {
  buildProfileActivityView,
  buildProfileOverviewTarget,
} from './profile-activity-model.js'

export interface ProfileActivityCardProps {
  profileId: string
}

/**
 * Profile Detail drawer Activity & Runs section:
 * - Honest live counts (needs attention, working, total root conversations) derived from overview-model;
 * - Prioritized recent root conversations with status light, human/automated indicator, and click-to-open;
 * - Single Hash navigation deep link to `#/overview` pre-filtered to this Profile.
 */
export function ProfileActivityCard({ profileId }: ProfileActivityCardProps): React.JSX.Element | null {
  const effectiveId = profileId.trim()
  const conversations = useConversations()
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const { snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const { openTarget } = useStoreActions()
  const { t } = useWebLocale()

  const activity = useMemo(
    () =>
      buildProfileActivityView({
        profileId: effectiveId,
        conversations,
        background: backgroundSnapshot.byConversation,
        profiles,
        plugins,
        t,
      }),
    [effectiveId, conversations, backgroundSnapshot.byConversation, profiles, plugins, t],
  )

  if (effectiveId === '') return null

  return (
    <Card
      variant="subtle"
      data-profile-activity={effectiveId}
      title={t('profiles.drawer.activity.title')}
      actions={
        <Button
          variant="secondary"
          size="xs"
          icon="external-link"
          onClick={() => openTarget(buildProfileOverviewTarget(effectiveId))}
        >
          {t('profiles.drawer.activity.viewAll')}
        </Button>
      }
    >
      <Stack direction="vertical" gap="sm">
        <Stack direction="horizontal" gap="xs" align="center" wrap>
          <Badge tone={activity.needsAttentionCount > 0 ? 'warn' : 'neutral'} className="tabular-nums">
            {t('profiles.drawer.activity.needsAttentionCount', { count: activity.needsAttentionCount })}
          </Badge>
          <Badge tone={activity.workingCount > 0 ? 'accent' : 'neutral'} className="tabular-nums">
            {t('profiles.drawer.activity.workingCount', { count: activity.workingCount })}
          </Badge>
          <Badge tone="neutral" className="tabular-nums">
            {t('profiles.drawer.activity.totalCount', { count: activity.totalCount })}
          </Badge>
        </Stack>

        {activity.recentCards.length === 0 ? (
          <HelperText>{t('profiles.drawer.activity.empty')}</HelperText>
        ) : (
          <List density="compact" label={t('profiles.drawer.activity.recentListAria')}>
            {activity.recentCards.map((card) => {
              const background = card.backgroundActive
                ? { active: true, summary: card.backgroundSummary }
                : undefined
              const hasLight = hasConversationStatusLight({
                conv: card.representative,
                background,
                showDone: true,
              })
              const timestamp = formatTime(card.root.updatedAt || card.root.createdAt)
              return (
                <ListRow
                  key={card.root.id}
                  data-profile-activity-conv-id={card.root.id}
                  tone={card.hasError ? 'danger' : card.hasWaiting ? 'warn' : 'default'}
                  leading={
                    <HelmxIcon
                      name={card.automated ? 'bot' : 'message-square'}
                      size={13}
                      className="text-muted"
                    />
                  }
                  title={<span className="truncate">{card.root.title || `#${card.root.id}`}</span>}
                  meta={
                    <>
                      <span className="mono text-subtle">#{card.root.id}</span>
                      <Badge tone="neutral">
                        {card.automated
                          ? t('profiles.drawer.activity.automated')
                          : t('profiles.drawer.activity.human')}
                      </Badge>
                      {timestamp ? <span className="mono text-subtle tabular-nums">{timestamp}</span> : null}
                    </>
                  }
                  description={card.summaryText || undefined}
                  status={
                    hasLight ? (
                      <ConversationStatusLight conv={card.representative} background={background} showDone />
                    ) : (
                      <StatusLight tone="idle" label={conversationStatusLabel(card.representative.status, t)} />
                    )
                  }
                  onSelect={() =>
                    openTarget({ kind: 'conversation', conversationId: card.targetConversationId })
                  }
                />
              )
            })}
          </List>
        )}
      </Stack>
    </Card>
  )
}
