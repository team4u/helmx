/**
 * Floating quiet reading-context bar for ConversationTimeline:
 * - Current question indicator + click-to-jump when the question scrolled out of view;
 * - Active long-reply H1~H3 section outline popover (`>= 2` headings in active turn);
 * - One-click return to the pre-jump reading position.
 */
import { useEffect, useState, type ReactNode } from 'react'
import {
  Badge,
  HelmxIcon,
  Popover,
  PopoverContent,
  PopoverTrigger,
  useListKeyboardNav,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import type { ActiveReadingContext, ReadingReturnPoint } from './reading-context-model.js'

export interface TimelineReadingBarProps {
  context: ActiveReadingContext | undefined
  questionOutOfView: boolean
  isScrolledAway: boolean
  returnPoint: ReadingReturnPoint | null
  onJumpToQuestion: (entryId: string) => void
  onJumpToHeading: (entryId: string, headingIndex: number) => void
  onRestoreReturn: () => void
  onDismissReturn: () => void
}

export function TimelineReadingBar({
  context,
  questionOutOfView,
  isScrolledAway,
  returnPoint,
  onJumpToQuestion,
  onJumpToHeading,
  onRestoreReturn,
  onDismissReturn,
}: TimelineReadingBarProps): ReactNode {
  const { t } = useWebLocale()
  const [sectionMenuOpen, setSectionMenuOpen] = useState(false)

  const question = questionOutOfView ? context?.question : undefined
  const turnHeadings = context?.turnHeadings ?? []
  const showTurnOutline =
    isScrolledAway &&
    context?.turnAnchorId !== undefined &&
    turnHeadings.length >= 2
  const hasReturn = returnPoint !== null

  const {
    activeIndex,
    setActiveIndex,
    onKeyDown: handleListKeyDown,
    getItemRef,
  } = useListKeyboardNav({
    count: turnHeadings.length,
    enabled: sectionMenuOpen,
    onSelect: (index: number) => {
      const heading = turnHeadings[index]
      if (heading === undefined || context?.turnAnchorId === undefined) return
      setSectionMenuOpen(false)
      onJumpToHeading(context.turnAnchorId, heading.headingIndex)
    },
  })

  useEffect(() => {
    if (!sectionMenuOpen) return
    const currentIdx =
      context?.activeHeadingIndex !== undefined
        ? turnHeadings.findIndex((h) => h.headingIndex === context.activeHeadingIndex)
        : 0
    setActiveIndex(currentIdx >= 0 ? currentIdx : 0)
  }, [sectionMenuOpen, context?.activeHeadingIndex, turnHeadings, setActiveIndex])

  useEffect(() => {
    if (!showTurnOutline && sectionMenuOpen) {
      setSectionMenuOpen(false)
    }
  }, [showTurnOutline, sectionMenuOpen])

  if (question === undefined && !showTurnOutline && !hasReturn) {
    return null
  }

  const activeSectionLabel =
    context?.activeHeadingText ??
    t('conv.timeline.replyOutline', { count: turnHeadings.length })

  return (
    <div
      className="timeline-reading-bar"
      role="region"
      aria-label={t('conv.timeline.readingBarAria')}
    >
      {question !== undefined || showTurnOutline ? (
        <div className="timeline-reading-pill">
          {question !== undefined ? (
            <button
              type="button"
              className="timeline-reading-question-btn"
              title={t('conv.timeline.currentQuestionAria', {
                index: question.turnIndex,
                summary: question.summary,
              })}
              aria-label={t('conv.timeline.currentQuestionAria', {
                index: question.turnIndex,
                summary: question.summary,
              })}
              onClick={() => onJumpToQuestion(question.entryId)}
            >
              <span className="timeline-reading-turn-badge mono tabular-nums">
                #{question.turnIndex}
              </span>
              <span className="timeline-reading-question-text">{question.summary}</span>
            </button>
          ) : null}
          {question !== undefined && showTurnOutline ? (
            <span className="timeline-reading-sep" aria-hidden="true">/</span>
          ) : null}
          {showTurnOutline && context?.turnAnchorId !== undefined ? (
            <Popover open={sectionMenuOpen} onOpenChange={setSectionMenuOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className={`timeline-reading-section-btn${sectionMenuOpen ? ' is-open' : ''}`}
                  aria-label={t('conv.timeline.replyOutlineAria')}
                  title={activeSectionLabel}
                >
                  <HelmxIcon name="list-tree" size={11} />
                  <span className="timeline-reading-section-label">{activeSectionLabel}</span>
                  <Badge tone="neutral" className="tabular-nums">
                    {turnHeadings.length}
                  </Badge>
                  <HelmxIcon name="chevron-down" size={11} />
                </button>
              </PopoverTrigger>
              <PopoverContent
                portalled
                align="start"
                sideOffset={6}
                tabIndex={-1}
                className="timeline-reading-outline-popover"
                aria-label={t('conv.timeline.replyOutlineAria')}
                onOpenAutoFocus={(e) => {
                  e.preventDefault()
                  if (e.currentTarget instanceof HTMLElement) {
                    e.currentTarget.focus({ preventScroll: true })
                  }
                }}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setSectionMenuOpen(false)
                    return
                  }
                  handleListKeyDown(e)
                }}
              >
                <div
                  className="timeline-reading-outline-list"
                  role="listbox"
                  aria-label={t('conv.timeline.replyOutlineAria')}
                >
                  {turnHeadings.map((heading, idx) => {
                    const isSelected = idx === activeIndex
                    const isCurrent = context.activeHeadingIndex === heading.headingIndex
                    return (
                      <button
                        key={heading.headingIndex}
                        ref={getItemRef(idx)}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-section-idx={idx}
                        className={`conversation-outline-item conversation-outline-heading conversation-outline-heading-h${heading.level}${isSelected ? ' is-selected' : ''}${isCurrent ? ' is-current' : ''}`}
                        title={heading.text}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onFocus={() => setActiveIndex(idx)}
                        onClick={() => {
                          setSectionMenuOpen(false)
                          onJumpToHeading(context.turnAnchorId!, heading.headingIndex)
                        }}
                      >
                        <span className="conversation-outline-heading-marker mono">
                          H{heading.level}
                        </span>
                        <span className="conversation-outline-item-label">{heading.text}</span>
                      </button>
                    )
                  })}
                </div>
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
      ) : null}

      {hasReturn ? (
        <div className="timeline-reading-return-group">
          <button
            type="button"
            className="timeline-reading-return-btn"
            title={t('conv.timeline.returnToPreviousTitle')}
            onClick={onRestoreReturn}
          >
            <HelmxIcon name="corner-up-left" size={11} />
            <span>{t('conv.timeline.returnToPrevious')}</span>
          </button>
          <button
            type="button"
            className="timeline-reading-return-dismiss"
            aria-label={t('conv.timeline.dismissReturn')}
            title={t('conv.timeline.dismissReturn')}
            onClick={onDismissReturn}
          >
            <HelmxIcon name="x" size={11} />
          </button>
        </div>
      ) : null}
    </div>
  )
}
