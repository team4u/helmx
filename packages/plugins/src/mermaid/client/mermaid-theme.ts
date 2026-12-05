import type { MermaidConfig } from 'mermaid'

/**
 * The Mermaid measuring engine computes text bounding boxes in a Canvas 2D
 * context. A concrete font stack is required (CSS variables like
 * var(--font-sans) cannot be used): otherwise Canvas fails to parse it and
 * silently degrades to 10px sans-serif, undersizing nodes and truncating
 * labels at render time.
 */
export const MERMAID_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'

export function getMermaidConfig(theme: 'light' | 'dark'): MermaidConfig {
  const isDark = theme === 'dark'
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    fontFamily: MERMAID_FONT_FAMILY,
    fontSize: 14,
    flowchart: {
      htmlLabels: true,
      wrappingWidth: 260,
      useMaxWidth: true,
      curve: 'basis',
    },
    sequence: {
      actorFontSize: 14,
      noteFontSize: 13,
      messageFontSize: 13,
    },
    // Mermaid runs khroma color math on themeVariables (lighten/darken/invert), so concrete
    // Quiet Surface hex values are required here rather than CSS custom property references.
    theme: isDark ? 'dark' : 'neutral',
    themeVariables: isDark
      ? {
          darkMode: true,
          background: 'transparent',
          fontFamily: MERMAID_FONT_FAMILY,
          fontSize: '14px',
          mainBkg: '#232327',
          nodeBorder: '#404048',
          primaryColor: '#232327',
          primaryBorderColor: '#404048',
          primaryTextColor: '#ededf1',
          secondaryColor: '#2d2d33',
          tertiaryColor: '#1f1f23',
          clusterBkg: '#1f1f23',
          clusterBorder: '#333339',
          lineColor: '#8b8b94',
          textColor: '#d9d9e0',
          edgeLabelBackground: '#1a1a1e',
          actorBkg: '#232327',
          actorBorder: '#404048',
          actorTextColor: '#ededf1',
          signalColor: '#b9b9c1',
          signalTextColor: '#ededf1',
          labelBoxBkgColor: '#232327',
          labelBoxBorderColor: '#404048',
          labelTextColor: '#ededf1',
          loopTextColor: '#ededf1',
          noteBorderColor: '#4c4f7a',
          noteBkgColor: '#2b2c47',
          noteTextColor: '#ededf1',
        }
      : {
          darkMode: false,
          background: 'transparent',
          fontFamily: MERMAID_FONT_FAMILY,
          fontSize: '14px',
          mainBkg: '#ffffff',
          nodeBorder: '#d0d0d6',
          primaryColor: '#f8f8fa',
          primaryBorderColor: '#d0d0d6',
          primaryTextColor: '#1c1c21',
          secondaryColor: '#f1f1f4',
          tertiaryColor: '#f9f9fb',
          clusterBkg: '#f9f9fb',
          clusterBorder: '#e3e3e8',
          lineColor: '#6e6e77',
          textColor: '#2c2d35',
          edgeLabelBackground: '#f4f4f6',
          actorBkg: '#ffffff',
          actorBorder: '#d0d0d6',
          actorTextColor: '#1c1c21',
          signalColor: '#4b4b53',
          signalTextColor: '#1c1c21',
          labelBoxBkgColor: '#f9f9fb',
          labelBoxBorderColor: '#d0d0d6',
          labelTextColor: '#2c2d35',
          loopTextColor: '#2c2d35',
          noteBorderColor: '#c7c3f7',
          noteBkgColor: '#eeedfd',
          noteTextColor: '#1c1c21',
        },
  }
}

