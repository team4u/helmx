import type { MermaidConfig } from 'mermaid'

// Canvas 2D text measuring requires concrete font stack & hex values (no CSS var()).
export const MERMAID_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'

const PALETTES = {
  dark: {
    main: '#232327', primary: '#232327', secondary: '#2d2d33', tertiary: '#1f1f23',
    border: '#404048', clusterBorder: '#333339', line: '#8b8b94', text: '#d9d9e0',
    primaryText: '#ededf1', edgeBg: '#1a1a1e', signal: '#b9b9c1', labelBg: '#232327',
    labelText: '#ededf1', noteBorder: '#4c4f7a', noteBg: '#2b2c47',
  },
  light: {
    main: '#ffffff', primary: '#f8f8fa', secondary: '#f1f1f4', tertiary: '#f9f9fb',
    border: '#d0d0d6', clusterBorder: '#e3e3e8', line: '#6e6e77', text: '#2c2d35',
    primaryText: '#1c1c21', edgeBg: '#f4f4f6', signal: '#4b4b53', labelBg: '#f9f9fb',
    labelText: '#2c2d35', noteBorder: '#c7c3f7', noteBg: '#eeedfd',
  },
} as const

export function getMermaidConfig(theme: 'light' | 'dark'): MermaidConfig {
  const isDark = theme === 'dark'
  const p = PALETTES[theme]
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    // Keep ELK available for diagrams that opt in without paying its startup cost by default.
    layout: 'dagre',
    fontFamily: MERMAID_FONT_FAMILY,
    fontSize: 14,
    flowchart: { htmlLabels: true, wrappingWidth: 260, useMaxWidth: true, curve: 'basis' },
    sequence: { actorFontSize: 14, noteFontSize: 13, messageFontSize: 13 },
    theme: isDark ? 'dark' : 'neutral',
    themeVariables: {
      darkMode: isDark, background: 'transparent', fontFamily: MERMAID_FONT_FAMILY, fontSize: '14px',
      mainBkg: p.main, nodeBorder: p.border, primaryColor: p.primary, primaryBorderColor: p.border,
      primaryTextColor: p.primaryText, secondaryColor: p.secondary, tertiaryColor: p.tertiary,
      clusterBkg: p.tertiary, clusterBorder: p.clusterBorder, lineColor: p.line, textColor: p.text,
      edgeLabelBackground: p.edgeBg, actorBkg: p.main, actorBorder: p.border, actorTextColor: p.primaryText,
      signalColor: p.signal, signalTextColor: p.primaryText, labelBoxBkgColor: p.labelBg,
      labelBoxBorderColor: p.border, labelTextColor: p.labelText, loopTextColor: p.labelText,
      noteBorderColor: p.noteBorder, noteBkgColor: p.noteBg, noteTextColor: p.primaryText,
    },
  }
}
