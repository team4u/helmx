import { badgeTones } from './data-contract.js'
import { z } from 'zod/v4'
import { SPEC_LIMITS as limits } from './spec-contract.js'

const children = z.array(z.unknown())
const label = z.string().trim().min(1).max(limits.maxStringChars)
const tone = z.enum(badgeTones).optional()
const icon = z.enum([
  'folder', 'star', 'code', 'message-circle', 'message-square', 'layout', 'git-branch', 'history',
  'arrow-down', 'check-circle', 'check', 'clock', 'activity', 'sun', 'globe', 'map', 'book-open',
  'file', 'sparkles', 'workflow',
], { error: issue => `Unknown OpenUI icon ${JSON.stringify(issue.input)}` })
const config = z.strictObject({
  gap: z.enum(['none', 'xs', 'sm', 'md', 'lg', 'xl']).optional(),
  align: z.enum(['start', 'center', 'end', 'stretch', 'baseline']).optional(),
  justify: z.enum(['start', 'center', 'end', 'between']).optional(),
  grow: z.boolean().optional(),
  wrap: z.boolean().optional(),
}).optional()
const choice = z.strictObject({
  label, value: z.string(), description: z.string().optional(), badge: label.optional(), tone,
})

export const contentSchemas = {
  Card: z.strictObject({ children, title: label.optional() })
    .describe('Group related content vertically in a card with an optional title.'),
  Column: z.strictObject({ children, config })
    .describe('Stack related items vertically with optional spacing and alignment.'),
  Row: z.strictObject({ children, config })
    .describe('Arrange items horizontally and use wrap for rows that may run out of space.'),
  Grid: z.strictObject({ children, columns: z.int().min(1).max(4) })
    .describe('Arrange peers in up to four equal columns that reflow in narrow cards.'),
  Box: z.strictObject({ children })
    .describe('Group a few elements in a lightly outlined inset panel.'),
  Text: z.strictObject({
    text: z.union([z.string(), z.number(), z.boolean()]), variant: z.enum(['title', 'heading', 'body', 'muted', 'display', 'caption', 'mono']).optional(),
  }).describe('Show plain text with an optional typographic role.'),
  Icon: z.strictObject({ name: icon, tone })
    .describe('Place a named line icon beside related text or between flow steps.'),
  Badge: z.strictObject({ text: label, tone })
    .describe('Highlight a short status or count in a compact label.'),
  Divider: z.strictObject({}).describe('Separate sections with a horizontal hairline.'),
  ListItem: z.strictObject({
    title: label, description: z.string().optional(), iconName: icon.optional(), badgeText: z.string().optional(), tone,
  }).describe('Show one list row with optional supporting text, leading icon and trailing status badge.'),
  Tile: z.strictObject({ title: label, description: z.string(), iconName: icon.optional() })
    .describe('Show a heading and description below an optional accent icon in a grid panel.'),
  ChoiceGroup: z.strictObject({
    options: z.array(choice).min(1).max(limits.maxListItems).refine(options => new Set(options.map(item => item.value)).size === options.length,
      'Choice values must be unique'),
    value: z.union([z.string(), z.array(z.string()).max(limits.maxListItems)]),
    multiple: z.boolean().optional(),
  }).refine(({ value, multiple }) => multiple === undefined || multiple === Array.isArray(value), {
    path: ['value'], message: 'Use a string for a single choice and a string array for multiple choices',
  }).describe('Bind a $variable to radio cards (string) or a checklist (string array, multiple true) with optional descriptions and badges.'),
  Accordion: z.strictObject({ children, title: label, defaultOpen: z.boolean().optional() })
    .describe('Reveal related content under a collapsible heading, initially closed unless defaultOpen is true.'),
  Tabs: z.strictObject({ tabs: z.array(z.strictObject({ label, children })).min(1).max(limits.maxListItems) })
    .describe('Switch between labeled groups of children, showing the first tab initially.'),
}
