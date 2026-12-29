import type { Infer } from '@helmx/protocol'
import * as A from './assets.js'
import * as C from './contracts.js'

/** Registration, the workspace and integration tests share the same input/output pairs. */
export const noteActions = {
  vaults: [C.VAULTS_INPUT_SCHEMA, C.VAULTS_OUTPUT_SCHEMA],
  add_vault: [C.ADD_VAULT_INPUT_SCHEMA, C.VAULT_INFO_SCHEMA],
  update_vault: [C.UPDATE_VAULT_INPUT_SCHEMA, C.VAULT_INFO_SCHEMA],
  remove_vault: [C.REMOVE_VAULT_INPUT_SCHEMA, C.REMOVE_VAULT_OUTPUT_SCHEMA],
  index: [C.INDEX_INPUT_SCHEMA, C.INDEX_OUTPUT_SCHEMA],
  watch: [C.WATCH_INPUT_SCHEMA, C.WATCH_OUTPUT_SCHEMA],
  search: [C.SEARCH_INPUT_SCHEMA, C.SEARCH_OUTPUT_SCHEMA],
  read: [C.READ_INPUT_SCHEMA, C.READ_OUTPUT_SCHEMA],
  read_text: [C.READ_TEXT_INPUT_SCHEMA, C.READ_OUTPUT_SCHEMA],
  grep: [C.GREP_INPUT_SCHEMA, C.GREP_OUTPUT_SCHEMA],
  edit: [C.EDIT_INPUT_SCHEMA, C.EDIT_OUTPUT_SCHEMA],
  create: [C.CREATE_INPUT_SCHEMA, C.READ_OUTPUT_SCHEMA],
  import: [C.IMPORT_NOTE_INPUT_SCHEMA, C.IMPORT_NOTE_OUTPUT_SCHEMA],
  save: [C.SAVE_INPUT_SCHEMA, C.SAVE_OUTPUT_SCHEMA],
  rename: [C.RENAME_INPUT_SCHEMA, C.RENAME_OUTPUT_SCHEMA],
  delete: [C.DELETE_INPUT_SCHEMA, C.DELETE_OUTPUT_SCHEMA],
  create_folder: [C.CREATE_FOLDER_INPUT_SCHEMA, C.CREATE_FOLDER_OUTPUT_SCHEMA],
  rename_folder: [C.RENAME_FOLDER_INPUT_SCHEMA, C.RENAME_FOLDER_OUTPUT_SCHEMA],
  delete_folder: [C.DELETE_FOLDER_INPUT_SCHEMA, C.DELETE_FOLDER_OUTPUT_SCHEMA],
  capture_conversation: [C.CAPTURE_CONVERSATION_INPUT_SCHEMA, C.CAPTURE_CONVERSATION_OUTPUT_SCHEMA],
  history: [C.HISTORY_INPUT_SCHEMA, C.HISTORY_OUTPUT_SCHEMA],
  revision: [C.REVISION_INPUT_SCHEMA, C.REVISION_OUTPUT_SCHEMA],
  init_git: [C.INIT_GIT_INPUT_SCHEMA, C.INIT_GIT_OUTPUT_SCHEMA],
  list_assets: [A.LIST_ASSETS_INPUT_SCHEMA, A.LIST_ASSETS_OUTPUT_SCHEMA],
  import_asset: [A.IMPORT_ASSET_INPUT_SCHEMA, A.IMPORT_ASSET_OUTPUT_SCHEMA],
  download_asset: [A.DOWNLOAD_ASSET_INPUT_SCHEMA, A.DOWNLOAD_ASSET_OUTPUT_SCHEMA],
  delete_asset: [A.DELETE_ASSET_INPUT_SCHEMA, A.DELETE_ASSET_OUTPUT_SCHEMA],
  complete_notes: [C.COMPLETE_NOTES_INPUT_SCHEMA, C.COMPLETE_NOTES_OUTPUT_SCHEMA],
} as const

type Actions = typeof noteActions
export type NoteAction = keyof Actions
export type ActionInput<K extends NoteAction> = Infer<Actions[K][0]>
// The wire schema uses arbitrary objects for children. Handlers must return recursive nodes.
export type ActionOutput<K extends NoteAction> = K extends 'index' ? C.NotesIndexResult : Infer<Actions[K][1]>
