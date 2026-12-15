import type { HelmxLocale } from '@helmx/protocol/browser'
import { createLocaleTranslatorCache, createMessageTranslator, type MessageTranslator } from './messages.js'
import { commonMessages } from './resources/common.js'
import { composerMessages } from './resources/composer.js'
import { conversationMessages } from './resources/conversation.js'
import { modalsMessages } from './resources/modals.js'
import { modelsMessages } from './resources/models.js'
import { nodesMessages } from './resources/nodes.js'
import { pluginsMessages } from './resources/plugins.js'
import { profilesMessages } from './resources/profiles.js'
import { shellMessages } from './resources/shell.js'
import { skillsMessages } from './resources/skills.js'
import { uiMessages } from './resources/ui.js'

export const webMessages = {
  ...commonMessages,
  ...conversationMessages,
  ...composerMessages,
  ...shellMessages,
  ...uiMessages,
  ...modelsMessages,
  ...nodesMessages,
  ...pluginsMessages,
  ...profilesMessages,
  ...skillsMessages,
  ...modalsMessages,
}

export type WebMessageKey = keyof typeof webMessages
export type WebMessageTranslator = MessageTranslator<typeof webMessages>

const translators = createLocaleTranslatorCache((locale) => createMessageTranslator(locale, webMessages))

export function createWebTranslator(locale: HelmxLocale): WebMessageTranslator {
  return translators.get(locale)
}

export async function preloadWebLocale(_locale: HelmxLocale): Promise<void> {}
export function subscribeWebLocaleCatalog(_listener: () => void): () => void { return () => {} }
export function getWebLocaleCatalogRevision(): number { return 0 }

export type { MessageEntry, MessageTable, MessageParams } from './messages.js'
