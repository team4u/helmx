/**
 * builtin:triggers fullscreen manager surface (component exports only, Fast Refresh contract):
 * - `TriggersManagerScreen`: unified single-bar `<Screen toolbar>` (`Cron | Webhook`
 *   `<SegmentedControl size="sm">` with `<TabCount>` + `<SearchBox variant="toolbar" size="sm">`)
 *   composed from `useTriggersManagerModel`, delegating roster rendering to `list.tsx` and the
 *   right-side `<DetailDrawer>` (live run history from `useConversations()`, zero double-writing in
 *   docs, one-click drawer peek and main-stage jump) to `drawer.tsx`;
 * - Row actions (`cron_trigger` / `cron_delete` / `webhook_delete`) share one `usePluginAction` mutex.
 */
import './styles.css'
import type { ReactNode } from 'react'
import {
  Callout,
  ConfirmDialog,
  Screen,
  ScreenToolbar,
  SearchBox,
  SegmentedControl,
  TabCount,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TriggerCronList, TriggerWebhookList } from './list.tsx'
import { TriggerDetailDrawer } from './drawer.tsx'
import {
  useTriggersManagerModel,
  type TriggersManagerScreenProps,
} from './useTriggersManagerModel.ts'
import {
  TRIGGERS_CANCEL,
  TRIGGERS_CONFIRM_DELETE_CRON_TITLE,
  TRIGGERS_CONFIRM_DELETE_WEBHOOK_TITLE,
  TRIGGERS_CRON_SECTION,
  TRIGGERS_DELETE,
  TRIGGERS_SCREEN_TITLE,
  TRIGGERS_SEARCH_PLACEHOLDER,
  TRIGGERS_WEBHOOK_SECTION,
  triggersConfirmDeleteBody,
} from './copy.ts'

/** Trigger manager fullscreen view (single-bar segmented toolbar + Hairline Roster Lists + right-side DetailDrawer). */
export function TriggersManagerScreen(props: TriggersManagerScreenProps): ReactNode {
  const model = useTriggersManagerModel(props)
  const t = usePluginTranslator()
  const { actions, locale } = model

  return (
    <Screen
      title={t(TRIGGERS_SCREEN_TITLE)}
      toolbar={
        <ScreenToolbar
          label={t(TRIGGERS_SCREEN_TITLE)}
          actions={
            <SearchBox
              variant="toolbar"
              size="sm"
              value={model.query}
              onChange={model.setQuery}
              placeholder={t(TRIGGERS_SEARCH_PLACEHOLDER)}
              ariaLabel={t(TRIGGERS_SEARCH_PLACEHOLDER)}
            />
          }
        >
          <SegmentedControl
            size="sm"
            aria-label={t(TRIGGERS_SCREEN_TITLE)}
            value={model.activeTab}
            onValueChange={(next) => model.setActiveTab(next === 'webhook' ? 'webhook' : 'cron')}
            items={[
              {
                value: 'cron',
                label: t(TRIGGERS_CRON_SECTION),
                badge: <TabCount>{model.jobs.length}</TabCount>,
              },
              {
                value: 'webhook',
                label: t(TRIGGERS_WEBHOOK_SECTION),
                badge: <TabCount>{model.hooks.length}</TabCount>,
              },
            ]}
          />
        </ScreenToolbar>
      }
    >
      {actions.error !== undefined ? (
        <Callout tone="err">
          <span className="callout-text">{actions.error}</span>
        </Callout>
      ) : null}

      {model.activeTab === 'cron' ? (
        <TriggerCronList
          loading={model.cronsLoading}
          jobs={model.jobs}
          filteredJobs={model.filteredJobs}
          conversations={model.conversations}
          selectedId={model.selectedCron?.id}
          busy={actions.pending}
          pendingKey={actions.pendingKey}
          onTrigger={model.triggerNow}
          onRequestDelete={(job) => model.requestDelete({ kind: 'cron', id: job.id })}
          onOpen={model.openCron}
          onResetQuery={() => model.setQuery('')}
        />
      ) : (
        <TriggerWebhookList
          loading={model.webhooksLoading}
          hooks={model.hooks}
          filteredHooks={model.filteredHooks}
          conversations={model.conversations}
          selectedId={model.selectedWebhook?.id}
          busy={actions.pending}
          pendingKey={actions.pendingKey}
          onRequestDelete={(hook) => model.requestDelete({ kind: 'webhook', id: hook.id })}
          onOpen={model.openWebhook}
          onResetQuery={() => model.setQuery('')}
        />
      )}

      {model.drawerVisible && (
        <TriggerDetailDrawer
          cronJob={model.selectedCron}
          webhook={model.selectedWebhook}
          conversations={model.conversations}
          inline={props.inlineDrawer}
          busy={actions.pending}
          pendingKey={actions.pendingKey}
          error={actions.error}
          onTrigger={model.triggerNow}
          onClose={model.closeDrawer}
          onRequestDelete={model.requestDelete}
        />
      )}

      <ConfirmDialog
        open={model.pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) model.requestDelete(null)
        }}
        title={
          model.pendingDelete?.kind === 'webhook'
            ? t(TRIGGERS_CONFIRM_DELETE_WEBHOOK_TITLE)
            : t(TRIGGERS_CONFIRM_DELETE_CRON_TITLE)
        }
        description={
          model.pendingDelete !== null
            ? triggersConfirmDeleteBody(model.pendingDelete.kind, model.pendingDelete.id, locale)
            : ''
        }
        confirmText={t(TRIGGERS_DELETE)}
        cancelText={t(TRIGGERS_CANCEL)}
        danger
        inline={props.inlineDrawer}
        onConfirm={model.confirmDelete}
        onCancel={() => model.requestDelete(null)}
      />
    </Screen>
  )
}
