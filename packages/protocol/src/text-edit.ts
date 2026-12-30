import { s } from './schema-builder.js'

const line = (description: string) => s.optional(s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description }))

/** File and scoped document edits use the same operations. Providers own addressing and batch limits. */
export const TEXT_EDIT_FIELDS = {
  oldText: s.optional(s.string({ minLength: 1, description: 'Exact text to match, including whitespace' })),
  newText: s.optional(s.string({ description: 'Literal replacement (empty string deletes)' })),
  replaceAll: s.optional(s.boolean({ description: 'Replace every occurrence in the file or range' })),
  allowEmbeddedMatch: s.optional(s.boolean({ description: 'Allow replaceAll inside identifiers' })),
  start: line('First line of the inclusive range. Requires revision.'),
  end: line('Last line of the inclusive range. Requires revision.'),
  before: line('Insert above this line. Requires revision.'),
  after: line('Insert below this line. Requires revision.'),
  text: s.optional(s.string({ minLength: 1, description: 'Lines to insert, without line numbers' })),
}
export const TEXT_EDIT_OPERATION = s.object(TEXT_EDIT_FIELDS)
