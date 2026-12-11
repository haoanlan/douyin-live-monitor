/**
 * 底部间距调试浮层（仅 `?gap=1` 时启用）
 *
 * 为什么要有：手机端「卡片底边到浏览器工具栏之间」的空白，肉眼和截图都只能估个大概，
 * 而占位的可能是页面 padding、某个子元素的 margin（含外边距合并），或者滚动容器本身的高度差。
 * 这里把整条祖先链路的 padding/margin/底边一次性标出来，截一张图就能定位到具体是哪一层。
 *
 * 用法：https://xx.4zero4.cn/#/douyin/detail/571?gap=1
 * 关掉：地址栏去掉 gap=1 或刷新页面。
 */

interface GapRow {
  el: Element
  label: string
  paddingBottom: number
  marginBottom: number
  bottom: number
}

/** hash 路由下 search 在 `#` 后面，location.search 取不到，这里两处都查 */
function hasGapFlag(): boolean {
  const inHash = /[?&]gap=1\b/.test(location.hash || '')
  const inSearch = /[?&]gap=1\b/.test(location.search || '')
  return inHash || inSearch
}

function label(el: Element): string {
  const tag = el.tagName.toLowerCase()
  const cls = (el.getAttribute('class') || '')
    .split(/\s+/)
    .filter(Boolean)
    // 只留前 3 个类名，够定位且不刷屏
    .slice(0, 3)
    .join('.')
  return cls ? `${tag}.${cls}` : tag
}

function px(n: number): number {
  return Math.round(n * 10) / 10
}

function collect(page: Element): GapRow[] {
  const rows: GapRow[] = []
  let el: Element | null = page
  while (el && el !== document.documentElement) {
    const cs = getComputedStyle(el)
    rows.push({
      el,
      label: label(el),
      paddingBottom: parseFloat(cs.paddingBottom) || 0,
      marginBottom: parseFloat(cs.marginBottom) || 0,
      bottom: el.getBoundingClientRect().bottom
    })
    el = el.parentElement
  }
  return rows
}

/** 页面里最后一个"有高度"的直接子元素——底部留白通常算在它身上 */
function lastVisibleChild(page: Element): Element | null {
  const kids = Array.from(page.children).filter((c) => {
    const r = c.getBoundingClientRect()
    return r.height > 1 && getComputedStyle(c).display !== 'none'
  })
  return kids.length ? kids[kids.length - 1] : null
}

let timer: number | null = null
let boxHost: HTMLDivElement | null = null

function drawBox(rect: DOMRect, color: string, text: string) {
  if (!boxHost) return
  const d = document.createElement('div')
  const top = Math.round(rect.top)
  const height = Math.max(1, Math.round(rect.height))
  d.style.cssText = [
    'position:fixed',
    `left:${Math.round(rect.left)}px`,
    `top:${top}px`,
    `width:${Math.round(rect.width)}px`,
    `height:${height}px`,
    `border:1px solid ${color}`,
    'border-radius:3px',
    'pointer-events:none',
    'z-index:99999'
  ].join(';')
  const t = document.createElement('div')
  t.textContent = text
  t.style.cssText = [
    'position:absolute',
    'left:0',
    'top:-16px',
    `background:${color}`,
    'color:#fff',
    'font:10px/16px monospace',
    'padding:0 4px',
    'border-radius:2px',
    'white-space:nowrap'
  ].join(';')
  d.appendChild(t)
  boxHost.appendChild(d)
}

function render() {
  const page = document.querySelector('.douyin-page')
  if (!page) return // 不在抖音页面上，静默跳过

  boxHost?.remove()
  boxHost = document.createElement('div')
  boxHost.id = 'dy-gap-debug'
  boxHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:99998'
  document.body.appendChild(boxHost)

  const rows = collect(page)
  const last = lastVisibleChild(page)

  // 画框：页面红、祖先蓝、最后一块子元素绿
  drawBox(
    page.getBoundingClientRect(),
    '#e5484d',
    `page pb=${px(rows[0].paddingBottom)} mb=${px(rows[0].marginBottom)}`
  )
  rows.slice(1, 3).forEach((r, i) => {
    drawBox(
      r.el.getBoundingClientRect(),
      ['#3b82f6', '#0ea5e9'][i],
      `${r.label.slice(0, 18)} pb=${px(r.paddingBottom)}`
    )
  })
  if (last) {
    const r = last.getBoundingClientRect()
    drawBox(r, '#16a34a', `last pb=${px(rows.length ? 0 : 0)} bottom=${px(r.bottom)}`)
  }

  const scroll = document.getElementById('app-main') || document.scrollingElement!
  const scrollRect = scroll.getBoundingClientRect()
  const bottomMost = Math.max(
    ...Array.from(page.querySelectorAll('*')).map((e) => e.getBoundingClientRect().bottom)
  )
  const gapToScrollBottom = px(scrollRect.bottom - bottomMost)

  const panel = document.createElement('div')
  panel.style.cssText = [
    'position:fixed',
    'left:6px',
    'right:6px',
    'bottom:6px',
    'max-height:46vh',
    'overflow:auto',
    'background:rgba(16,18,24,.92)',
    'color:#e6e6e6',
    'font:11px/15px monospace',
    'padding:8px 10px',
    'border-radius:8px',
    'z-index:100000',
    'pointer-events:auto',
    'white-space:pre-wrap'
  ].join(';')

  const lines: string[] = []
  lines.push(`视口 ${window.innerWidth}×${window.innerHeight} dpr=${window.devicePixelRatio}`)
  const cssHref =
    document.querySelector('link[rel="stylesheet"]')?.getAttribute('href') || '(inline)'
  lines.push(
    `CSS: ${cssHref.split('/').pop()}  js: ${(document.querySelector('script[type="module"]') as HTMLScriptElement)?.src.split('/').pop() || '?'}`
  )
  lines.push(`最后一块内容底边 → 滚动容器底边: ${gapToScrollBottom}px`)
  lines.push(
    `滚动容器 #app-main: clientH=${(scroll as HTMLElement).clientHeight} scrollH=${(scroll as HTMLElement).scrollHeight}`
  )
  lines.push('— 祖先链（由内向外）—')
  rows.forEach((r) => {
    lines.push(
      `${r.label.slice(0, 56)}  pb=${px(r.paddingBottom)}  mb=${px(r.marginBottom)}  bottom=${px(r.bottom)}`
    )
  })
  if (last) {
    const cs = getComputedStyle(last)
    lines.push('— 最后一块子元素 —')
    lines.push(
      `${label(last).slice(0, 56)}  pb=${px(parseFloat(cs.paddingBottom) || 0)}  mb=${px(parseFloat(cs.marginBottom) || 0)}  bottom=${px(last.getBoundingClientRect().bottom)}`
    )
  }
  panel.textContent = lines.join('\n')

  const close = document.createElement('div')
  close.textContent = '✕'
  close.style.cssText = 'position:absolute;right:8px;top:4px;font-size:14px;cursor:pointer'
  close.onclick = () => stopGapDebug()
  panel.appendChild(close)

  boxHost.appendChild(panel)
}

export function startGapDebug(intervalMs = 1200) {
  if (!hasGapFlag()) return
  if (timer !== null) return
  // 等首屏渲染完再画
  setTimeout(render, 400)
  timer = window.setInterval(render, intervalMs)
  console.info('[gap-debug] 已启用底部间距调试浮层')
}

export function stopGapDebug() {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  boxHost?.remove()
  boxHost = null
}
