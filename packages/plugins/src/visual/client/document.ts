import type { CleanCard } from './sanitize.ts'

// Each new document gets a private port. No global listener in the host, no content or executable input on the wire.
const measure = `addEventListener('message', function connect(event) {
  if (event.source !== parent || event.data !== 'measure' || event.ports.length !== 1) return;
  removeEventListener('message', connect);
  const port = event.ports[0];
  let last = 0, start = 0, count = 0;
  const observer = new ResizeObserver(() => {
    const height = Math.min(100000, Math.max(1, Math.ceil(document.body.getBoundingClientRect().height), document.body.scrollHeight));
    if (last === height) return;
    const now = performance.now();
    if (now - start > 1000) { start = now; count = 0; }
    if (++count > 12) { observer.disconnect(); return; }
    last = height;
    port.postMessage(height);
  });
  observer.observe(document.body);
});`
const digest = 'jMT/8VK05jfONhJ6hb4yBn7jumBohhe/MB/5jrR5MbA='

export function cardHeight(data: unknown): number | undefined {
  if (typeof data !== 'number' || !Number.isSafeInteger(data) || data < 1 || data > 100000) return undefined
  return Math.min(760, Math.max(32, data))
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

/** In expanded previews and downloads there is no need to execute even the sizing script. */
export function cardDocument(card: CleanCard, theme: string, mode: 'inline' | 'expanded' | 'export'): string {
  const base = `${theme}*{box-sizing:border-box}body{display:flow-root;margin:0;overflow-wrap:anywhere;color:var(--text);font:1rem/1.5 var(--font-sans,system-ui)}
    pre,code,kbd{font-family:var(--font-mono,monospace)}svg{max-width:100%}svg[viewBox]:not([height]){height:auto}
    :where(h1,h2,h3,h4,h5,h6,p,figure,blockquote,dl,dd,pre){margin:0} :where(h1,h2,h3,h4,h5,h6){line-height:1.25}
    :where(table){border-collapse:collapse;font-variant-numeric:tabular-nums}`
  if (mode === 'export' && card.language === 'svg') {
    return card.markup.replace('>', `><style>${theme}:root{color:var(--text);font-family:var(--font-sans);background:var(--bg)}</style>`)
  }
  const inline = mode === 'inline'
  const csp = `default-src 'none'; script-src ${inline ? `'sha256-${digest}'` : "'none'"}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'; img-src 'none'; frame-src 'none'; font-src 'none'; worker-src 'none'`
  const fit = card.language !== 'svg' ? '' : `body>svg{display:block;width:100%!important;height:${inline ? 'auto' : '100vh'}!important}`
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${base}${fit}${mode === 'export' ? 'body{background:var(--bg)}' : ''}</style>${inline ? `<script>${measure}</script>` : ''}</head><body>${card.markup}</body></html>`
}

export function downloadCard(card: CleanCard, theme: 'light' | 'dark'): void {
  const svg = card.language === 'svg'
  const content = cardDocument(card, themeCss(theme), 'export')
  const url = URL.createObjectURL(new Blob([content], { type: `${svg ? 'image/svg+xml' : 'text/html'};charset=utf-8` }))
  try {
    const a = document.createElement('a')
    a.download = svg ? 'visual.svg' : 'visual.html'
    a.href = url
    a.click()
  } finally { setTimeout(() => URL.revokeObjectURL(url), 10_000) }
}
