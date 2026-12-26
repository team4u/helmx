import type { CardMeasurement } from '@helmx/plugin-client'
import type { HtmlDemo } from '../html-preview.js'
import type { CleanCard } from '../sanitize.js'

// Each new document gets a private port. No global listener in the host, no content or executable input on the wire.
const measure = `addEventListener('message', function connect(event) {
  if (event.source !== parent || (event.data !== 'measure' && event.data !== 'inspect') || event.ports.length !== 1) return;
  removeEventListener('message', connect);
  const port = event.ports[0];
  const inspect = event.data === 'inspect';
  let last = 0, timer = 0, due = 0;
  function layout(height) {
    const width = document.documentElement.clientWidth;
    const boxes = [];
    let smallText = 0, collisions = 0;
    for (const label of document.querySelectorAll('svg text')) {
      const box = label.getBoundingClientRect(), matrix = label.getScreenCTM();
      if (!matrix || !box.width || !box.height) continue;
      if (Math.hypot(matrix.c, matrix.d) * parseFloat(getComputedStyle(label).fontSize) < 10) smallText++;
      if (boxes.length >= 160) continue;
      if (boxes.some(b => b.left + 2 < box.right && box.left + 2 < b.right && b.top + 2 < box.bottom && box.top + 2 < b.bottom)) collisions++;
      boxes.push(box);
    }
    return {width, height, overflow: Math.max(0, document.body.scrollWidth - width), smallText, collisions};
  }
  function send() {
    timer = 0;
    const height = Math.min(100000, Math.max(1, Math.ceil(document.body.getBoundingClientRect().height), document.body.scrollHeight));
    if (!inspect && height === last) return;
    last = height;
    due = performance.now() + 84;
    port.postMessage(inspect ? layout(height) : height);
  }
  const observer = new ResizeObserver(() => {
    if (!timer) timer = setTimeout(send, Math.max(0, due - performance.now()));
  });
  observer.observe(document.body);
});`
const digest = 'fmiqZyGyOaDKXfmA65ifNeXVYk4mxfADpOwx8tIPPHQ='

const maxHeight = 760

export function cardHeight(data: unknown): number | undefined {
  if (typeof data !== 'number' || !Number.isSafeInteger(data) || data < 1 || data > 100000) return undefined
  return Math.min(maxHeight, Math.max(32, data))
}

// No text, DOM or arbitrary object data crosses the sandbox boundary.
export function cardMeasurement(data: unknown): CardMeasurement | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const { width, height, overflow, smallText, collisions } = data as CardMeasurement
  if (![width, height, overflow, smallText, collisions].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100000)) return undefined
  if (!height || !width || smallText > 1200 || collisions > 160) return undefined
  return { width, height, overflow, smallText, collisions }
}

const tokens = {
  bg: 'bg', surface: 'bg-elevated', 'surface-2': 'bg-subtle', 'surface-3': 'bg-muted', text: 'fg', muted: 'fg-muted',
  border: 'border', accent: 'accent', success: 'ok', warning: 'warn', danger: 'err',
  'font-sans': 'font-sans', 'font-mono': 'font-mono',
}

/** Copy only known, concrete theme values. Do not pass host stylesheets or arbitrary custom properties through. */
export function themeCss(theme: 'light' | 'dark'): string {
  const styles = getComputedStyle(document.documentElement)
  const value = (name: string) => styles.getPropertyValue(`--${name}`).trim()
  const fontSize = value('reading-font-size')
  const vars = Object.entries(tokens).map(([key, token]) => {
    const v = value(token)
    if (key.startsWith('font-') ? /^[\w "',-]+$/.test(v) : /^#[a-f0-9]{3,8}$/i.test(v)) return `--${key}:${v};`
    return ''
  })
  return `:root{color-scheme:${theme};font-size:${/^\d{1,2}(?:\.\d+)?px$/.test(fontSize) ? fontSize : '15px'};${vars.join('')}}`
}

const motion = `@media(prefers-reduced-motion:no-preference){@keyframes fade-in{from{opacity:0}}@keyframes rise-in{from{opacity:0;transform:translateY(4px)}}}`

/** In expanded previews and downloads there is no need to execute even the sizing script. */
export function cardDocument(card: CleanCard, theme: string, mode: 'inline' | 'expanded' | 'export'): string {
  const base = `${theme}*{box-sizing:border-box}body{display:flow-root;margin:0;overflow-wrap:anywhere;color:var(--text);font:1rem/1.5 var(--font-sans,system-ui)}
    pre,code,kbd{font-family:var(--font-mono,monospace)}svg{max-width:100%}svg[viewBox]:not([height]){height:auto}
    :where(h1,h2,h3,h4,h5,h6,p,figure,blockquote,dl,dd,pre){margin:0} :where(h1,h2,h3,h4,h5,h6){line-height:1.25}
    :where(table){border-collapse:collapse;font-variant-numeric:tabular-nums}summary{cursor:pointer}
    ${motion}`
  if (mode === 'export' && card.language === 'svg') {
    // An extra element would change structural selectors used to color a series or legend.
    const defaults = `${theme}${motion}:where(:root){background:var(--bg)}:where(:root:not([color])){color:var(--text)}:where(:root:not([font-family])){font-family:var(--font-sans,system-ui)}`
    return card.markup.includes('<style')
      ? card.markup.replace(/<style[^>]*>/, start => start + defaults)
      : card.markup.replace(/<\/svg>$/, `<style>${defaults}</style></svg>`)
  }
  const inline = mode === 'inline'
  const csp = `default-src 'none'; script-src ${inline ? `'sha256-${digest}'` : "'none'"}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'; img-src 'none'; frame-src 'none'; font-src 'none'; worker-src 'none'`
  // Keep standalone diagrams fully visible, even when a wide column would stretch a tall viewBox.
  const fit = !card.size ? '' : `body>svg{display:block;margin:auto;width:100%!important;height:${inline ? 'auto' : '100vh'}!important;${inline ? `max-width:${maxHeight * card.size.width / card.size.height}px!important;max-height:${maxHeight}px!important` : ''}}`
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${base}${fit}${mode === 'export' ? 'body{background:var(--bg)}' : ''}</style>${inline ? `<script>${measure}</script>` : ''}</head><body>${card.markup}</body></html>`
}

export function downloadCard(card: CleanCard | HtmlDemo, theme: 'light' | 'dark'): void {
  const svg = card.language === 'svg'
  const content = card.language === 'html-preview' ? card.code : cardDocument(card, themeCss(theme), 'export')
  // Even if a browser ignores the download attribute, don't serve a scriptable document from a host-origin blob URL.
  const type = card.language === 'html-preview' ? 'application/octet-stream' : `${svg ? 'image/svg+xml' : 'text/html'};charset=utf-8`
  const url = URL.createObjectURL(new Blob([content], { type }))
  try {
    const a = document.createElement('a')
    a.download = svg ? 'visual.svg' : card.language === 'html-preview' ? 'demo.html' : 'visual.html'
    a.href = url
    a.click()
  } finally { setTimeout(() => URL.revokeObjectURL(url), 10_000) }
}
