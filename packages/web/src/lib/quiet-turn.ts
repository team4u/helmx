/** Only the host stamp on the entry, queued input or summary controls visibility. */
export function isQuiet(value?: object): boolean {
  return !!value && 'quiet' in value && value.quiet === true
}
