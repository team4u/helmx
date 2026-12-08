/**
 * Binary framing codec for `/ws/node-pipe` (re-exported from `@helmx/env-io`, single source of truth
 * shared with `@helmx/node`).
 */
export {
  PipeFrameDecoder,
  encodePipeFrame,
  encodePipeFramesChunked,
  isValidPipeFrameType,
  type DecodedPipeFrame,
} from '@helmx/env-io'
