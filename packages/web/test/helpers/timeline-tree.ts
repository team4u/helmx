import { createElement as e, type ComponentProps } from 'react'
import { HostStoreProviders } from './host-store.js'
import { makeTestStore } from './store.js'
import { TimelineFixture } from './timeline-fixture.js'

type Props = ComponentProps<typeof TimelineFixture>

/** Build outside React so rerendering children never replaces the store. */
export function timelineTree(
  conversation: Props['conversation'], detailEntries: Props['detailEntries'],
  storeOptions: Parameters<typeof makeTestStore>[0] = {},
  props: Partial<Omit<Props, 'conversation' | 'detailEntries'>> = {},
) {
  const store = makeTestStore({ conversations: [conversation], ...storeOptions })
  return e(HostStoreProviders, { value: store }, e(TimelineFixture, { conversation, detailEntries, onRequestEdit: () => {}, ...props }))
}
