window.__ModuleLoader__.load({
  id: 'dsh-mempalace',
  factory: (require) => {
    const React = require('react')
    const { createElement: h, useCallback, useEffect, useMemo, useRef, useState } = React
    const API = '/dsh-mempalace/api'

    async function request(path, body, signal) {
      const res = await fetch(`${API}${path}`, body === undefined ? { signal } : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.ok === false) {
        const error = new Error([data.error, data.hint].filter(Boolean).join('：') || `HTTP ${res.status}`)
        error.code = data.code
        throw error
      }
      return data
    }

    const TABS = [
      ['overview', '概览'],
      ['memories', '记忆'],
      ['search', '搜索'],
      ['knowledge', '知识图谱'],
      ['palace', '宫殿图'],
      ['diary', '日记'],
      ['settings', '设置'],
    ]

    const MZ_CSS = `
      .mempalace-panel{--mz-line:var(--dsw-alias-border-l2,rgba(127,127,127,.24));--mz-line-strong:var(--dsw-alias-border-l3,rgba(127,127,127,.4));--mz-brand:var(--dsw-alias-brand-primary,#2f6fed);--mz-brand-text:color-mix(in srgb,var(--mz-brand) 62%,var(--mz-fg));--mz-chart:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#2f6fed));--mz-ok:var(--dsw-alias-state-success-primary,#1a7f4b);--mz-warn:var(--dsw-alias-state-warn-primary,#a86a00);--mz-bad:var(--dsw-alias-state-error-primary,#c43b3b);--mz-ok-text:color-mix(in srgb,var(--mz-ok) 70%,var(--mz-fg));--mz-warn-text:color-mix(in srgb,var(--mz-warn) 70%,var(--mz-fg));--mz-bad-text:color-mix(in srgb,var(--mz-bad) 70%,var(--mz-fg));--mz-fg:var(--dsw-alias-label-primary,#1f2329);--mz-fg2:var(--dsw-alias-label-secondary,rgba(0,0,0,.64));--mz-fg3:var(--dsw-alias-label-tertiary,#81858c);--mz-bg:var(--dsw-alias-bg-base,#fff);--mz-bg1:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));--mz-bg2:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));height:100%;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;background:var(--mz-bg);color:var(--mz-fg);font:13.5px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}
      .mempalace-panel *{box-sizing:border-box}
      .mempalace-panel h1,.mempalace-panel h2,.mempalace-panel h3,.mempalace-panel p{margin:0}
      .mempalace-panel a{color:var(--mz-brand-text)}
      .mz-head{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:18px;padding:15px 22px 13px;border-bottom:1px solid var(--mz-line);background:linear-gradient(135deg,color-mix(in srgb,var(--mz-brand) 10%,transparent),color-mix(in srgb,var(--mz-brand) 5%,transparent) 58%,transparent)}
      .mz-head-main{min-width:0}
      /* 11px body text, same AA rule as .mz-hint. It took fg3 raw, which measures 3.34 under the
         vivy-studio skin (#8a8176 on #f4efe6) — the skin overrides the host token, so a fix
         validated only against the default palette does not reach here. */
      .mz-kicker{margin:0 0 2px;font-size:11px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:color-mix(in srgb,var(--mz-fg3) 10%,var(--mz-fg2))}
      .mz-head h1{font-size:19px;font-weight:660;letter-spacing:.01em}
      .mz-sub{margin-top:3px;font-size:12px;color:var(--mz-fg2);max-width:660px}
      .mz-head-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px 12px;padding-top:2px}
      .mz-dots{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px 12px;max-width:100%}
      .mz-dot{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--mz-fg2);white-space:nowrap}
      .mz-dot::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--mz-fg3);box-shadow:0 0 0 3px rgba(127,127,127,.12);flex:none}
      .mz-dot.ok::before{background:var(--mz-ok);box-shadow:0 0 0 3px rgba(26,127,75,.16)}
      .mz-dot.warn::before{background:var(--mz-warn);box-shadow:0 0 0 3px rgba(168,106,0,.16)}
      .mz-dot.bad::before{background:var(--mz-bad);box-shadow:0 0 0 3px rgba(196,59,59,.16)}
      .mz-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;border:1px solid var(--mz-line-strong);font-size:11px;line-height:1.6;color:var(--mz-fg2);background:rgba(127,127,127,.06);white-space:nowrap}
      .mz-chip.ok{color:var(--mz-ok-text);border-color:rgba(26,127,75,.35);background:rgba(26,127,75,.1)}
      .mz-chip.warn{color:var(--mz-warn-text);border-color:rgba(168,106,0,.35);background:rgba(168,106,0,.1)}
      .mz-chip.bad{color:var(--mz-bad-text);border-color:rgba(196,59,59,.35);background:rgba(196,59,59,.1)}
      .mz-chip.info{color:var(--mz-brand-text);border-color:color-mix(in srgb,var(--mz-brand) 35%,transparent);background:color-mix(in srgb,var(--mz-brand) 10%,transparent)}
      .mz-alerts{flex:none;display:flex;flex-direction:column;gap:6px;padding:8px 22px 0}
      .mz-alerts:empty{display:none;padding:0}
      .mz-alert{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:8px 11px;border-radius:9px;border:1px solid var(--mz-line-strong);background:var(--mz-bg2);font-size:12px;color:var(--mz-fg2)}
      .mz-alert.block{flex-direction:column;align-items:stretch;gap:6px}
      .mz-alert.danger{border-color:rgba(196,59,59,.35);background:rgba(196,59,59,.08);color:var(--mz-bad-text)}
      .mz-alert.warn{border-color:rgba(168,106,0,.35);background:rgba(168,106,0,.08);color:var(--mz-warn-text)}
      .mz-tabs{flex:none;display:flex;gap:2px;padding:0 14px;margin-top:8px;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none;border-bottom:1px solid var(--mz-line);background:var(--mz-bg1)}
      .mz-tabs::-webkit-scrollbar{display:none}
      .mz-tab{flex:none;appearance:none;background:none;border:0;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;margin:0;padding:9px 12px 7px;font:inherit;font-size:12.5px;font-weight:500;color:var(--mz-fg2);cursor:pointer;transition:background .15s,color .15s,border-color .15s}
      .mz-tab:hover{background:rgba(127,127,127,.08);color:var(--mz-fg)}
      .mz-tab.on{color:var(--mz-brand-text);border-bottom-color:var(--mz-brand);font-weight:650}
      .mz-tab:focus-visible{outline:2px solid var(--mz-brand);outline-offset:-2px}
      .mz-body{flex:1;min-height:0;overflow:auto;padding:14px 20px 26px;scrollbar-gutter:stable}
      .mz-stack{display:flex;flex-direction:column;gap:13px;width:100%;max-width:1060px;margin:0 auto;outline:0}
      .mz-card{margin:0;padding:13px 15px 15px;border:1px solid var(--mz-line);border-radius:12px;background:var(--mz-bg1);box-shadow:0 1px 2px rgba(16,24,40,.04);min-width:0}
      .mz-card-title{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:14px;font-weight:660;margin-bottom:6px}
      .mz-card-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
      .mz-card-body{display:flex;flex-direction:column;gap:8px;min-width:0}
      .mz-card-body>p{font-size:12px;color:var(--mz-fg2);word-break:break-word}
      .mz-card-body>.mz-btn,.mz-card-body>.mz-linkbtn{align-self:flex-start}
      .mz-card-body>h3{font-size:12.5px;font-weight:650;margin-top:4px}
      .mz-card-subtitle{margin:4px 0 0;font-size:12.5px;font-weight:650}
      .mz-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:9px 12px}
      .mz-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:9px 12px}
      .mz-metric{font-size:22px;font-weight:650;line-height:1.15;letter-spacing:-.01em;font-variant-numeric:tabular-nums;word-break:break-word}
      .mz-metric-label{display:block;margin-top:2px;font-size:11px;font-weight:400;letter-spacing:0;color:var(--mz-fg3)}
      .mz-field{display:flex;flex-direction:column;gap:4px;margin:0;font-size:11.5px;color:var(--mz-fg3);min-width:140px;flex:1 1 160px}
      .mz-field>span{font-size:11.5px;color:var(--mz-fg3)}
      .mz-field>input,.mz-field>select,.mz-field>textarea{width:100%}
      .mz-field>.mz-btn{align-self:flex-start}
      .mz-check{display:inline-flex;align-items:flex-start;gap:7px;margin:2px 0;font-size:12.5px;color:var(--mz-fg);cursor:pointer}
      .mz-check input{width:15px;height:15px;margin:2px 0 0;accent-color:var(--mz-brand);flex:none}
      .mempalace-panel input[type=text],.mempalace-panel input[type=number],.mempalace-panel input[type=password],.mempalace-panel input:not([type]),.mempalace-panel select,.mempalace-panel textarea{font:inherit;font-size:12.5px;color:var(--mz-fg);background:var(--mz-bg);border:1px solid var(--mz-line-strong);border-radius:8px;padding:5px 9px;height:31px;outline:none;transition:border-color .15s,box-shadow .15s}
      .mempalace-panel textarea{height:auto;min-height:76px;padding:8px 10px;resize:vertical;line-height:1.55}
      .mempalace-panel input[type=checkbox]{accent-color:var(--mz-brand)}
      .mempalace-panel input[type=range]{width:100%;margin:7px 0;accent-color:var(--mz-brand)}
      .mempalace-panel input[type=text]:focus,.mempalace-panel input[type=number]:focus,.mempalace-panel input[type=password]:focus,.mempalace-panel input:not([type]):focus,.mempalace-panel select:focus,.mempalace-panel textarea:focus{border-color:var(--mz-brand);box-shadow:0 0 0 3px color-mix(in srgb,var(--mz-brand-text) 16%,transparent)}
      .mempalace-panel input:disabled,.mempalace-panel select:disabled,.mempalace-panel textarea:disabled{opacity:.55;cursor:not-allowed}
      .mz-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:31px;margin:0;padding:0 12px;border-radius:8px;border:1px solid var(--mz-line-strong);background:var(--mz-bg);color:var(--mz-fg);font:inherit;font-size:12px;font-weight:550;white-space:nowrap;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
      .mz-btn:hover:not(:disabled){background:var(--mz-bg2);border-color:var(--mz-fg3)}
      .mz-btn:focus-visible{outline:2px solid var(--mz-brand);outline-offset:1px}
      .mz-btn:disabled{opacity:.45;cursor:not-allowed}
      .mz-btn-primary{background:var(--mz-brand-text);border-color:var(--mz-brand-text);color:var(--mz-bg)}
      .mz-btn-primary:hover:not(:disabled){background:var(--mz-brand-text);border-color:var(--mz-brand-text);filter:brightness(1.07)}
      .mz-btn-danger{color:var(--mz-bad-text);border-color:rgba(196,59,59,.42);background:rgba(196,59,59,.07)}
      .mz-btn-danger:hover:not(:disabled){background:rgba(196,59,59,.14);border-color:var(--mz-bad)}
      .mz-btn-quiet{border-style:dashed;color:var(--mz-fg2)}
      .mz-linkbtn{appearance:none;display:inline-flex;align-items:center;gap:4px;margin:0;padding:2px 5px;border:0;border-radius:6px;background:transparent;color:var(--mz-brand-text);font:inherit;font-size:12px;cursor:pointer}
      .mz-linkbtn:hover:not(:disabled){background:rgba(127,127,127,.1);text-decoration:underline}
      .mz-linkbtn:focus-visible{outline:2px solid var(--mz-brand);outline-offset:1px}
      .mz-linkbtn.danger{color:var(--mz-bad)}
      .mz-linkbtn:disabled{opacity:.45;cursor:not-allowed}
      .mz-row{display:flex;flex-wrap:wrap;align-items:center;gap:7px;min-width:0}
      .mz-row.between{justify-content:space-between;row-gap:6px}
      .mz-rec{padding:11px 12px;border:1px solid var(--mz-line);border-radius:10px;background:var(--mz-bg);display:flex;flex-direction:column;gap:5px;min-width:0}
      .mz-list{display:flex;flex-direction:column;gap:8px}
      .mz-rec strong{font-size:13px;font-weight:620;word-break:break-word}
      .mz-rec p{font-size:12.5px;color:var(--mz-fg2);white-space:pre-wrap;word-break:break-word}
      .mz-text{margin:0;font-size:12.5px;color:var(--mz-fg2);white-space:pre-wrap;word-break:break-word}
      .mz-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-size:11px;color:var(--mz-fg3);word-break:break-word}
      .mz-mono{font:11.5px/17px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--mz-fg3)}
      .mz-col{display:flex;flex-direction:column;gap:3px}
      .mz-timeline{display:flex;flex-direction:column;gap:2px;padding:3px 0;font-size:11.5px;color:var(--mz-fg3);word-break:break-word}
      .mz-pre{margin:0;padding:9px 11px;max-height:280px;overflow:auto;border:1px solid var(--mz-line);border-radius:9px;background:var(--mz-bg2);color:var(--mz-fg);font:11.5px/17px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
      /* 11.5px body text needs AA (4.5:1), not the 3:1 large-text floor. The host's
         label-tertiary measures 3.11-3.71 on the light backgrounds used here, so it is blended
         90% toward the secondary label (measured 4.65 worst case) rather than taken raw. The
         host token itself is untouched — only this panel's hint colour changes. */
      .mz-hint{font-size:11.5px;color:color-mix(in srgb,var(--mz-fg3) 10%,var(--mz-fg2));word-break:break-word}
      .mz-empty{padding:14px;text-align:center;font-size:12px;color:var(--mz-fg3);border:1px dashed var(--mz-line-strong);border-radius:10px}
      .mz-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
      .mz-table{width:100%;border-collapse:collapse;font-size:12px}
      .mz-table th{text-align:left;padding:6px 8px;border-bottom:1px solid var(--mz-line);color:var(--mz-fg3);font-weight:500;white-space:nowrap}
      .mz-table td{padding:6px 8px;border-bottom:1px solid var(--mz-line);vertical-align:top;word-break:break-word}
      .mz-table tr:last-child td{border-bottom:0}
      .mz-table th.mz-col-name,.mz-table td.mz-col-name{min-width:220px;max-width:520px}
      .mz-scroll-capped{max-height:340px;overflow-y:auto}
      .mz-scroll-capped .mz-table thead th{position:sticky;top:0;background:var(--mz-bg1);z-index:1}
      .mz-table th.mz-col-narrow,.mz-table td.mz-col-narrow{white-space:nowrap;width:1%}
      .mz-table tbody tr.on{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
      .mz-bar{display:flex;height:6px;flex:1 1 80px;min-width:60px;max-width:100%;border-radius:999px;background:rgba(127,127,127,.18);overflow:hidden}
      .mz-bar-fill{height:100%;border-radius:999px;background:var(--mz-chart);transition:width .3s ease}
      .mz-bar-label{flex:0 1 110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;color:var(--mz-fg3)}
      .mz-bar-count{min-width:28px;text-align:right;font-size:11.5px;color:var(--mz-fg3);font-variant-numeric:tabular-nums}
      .mz-svg{display:block;width:100%;height:auto}
      .mz-spark{display:block;width:100%;height:120px}
      .mz-svg g[role=button]{cursor:pointer}
      .mz-svg g[role=button]:focus-visible{outline:none}
      .mz-svg g[role=button]:focus-visible circle{stroke-width:3}
      .mz-file{max-width:100%;font-size:12px;color:var(--mz-fg2)}
      .mz-file::file-selector-button{margin-right:8px;height:28px;padding:0 11px;border:1px solid var(--mz-line-strong);border-radius:8px;background:var(--mz-bg);color:var(--mz-fg);font:inherit;font-size:12px;font-weight:550;cursor:pointer}
      .mz-file::file-selector-button:hover{background:var(--mz-bg2)}
      .mz-toast{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:60;display:flex;align-items:center;gap:8px;max-width:min(560px,92vw);padding:9px 14px;border-radius:10px;border:1px solid var(--mz-line-strong);background:var(--mz-bg);color:var(--mz-fg);font-size:12.5px;box-shadow:0 8px 28px rgba(16,24,40,.18);animation:mz-in .18s ease}
      .mz-toast::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--mz-ok);flex:none}
      .mz-toast.danger::before{background:var(--mz-bad);box-shadow:0 0 0 3px rgba(196,59,59,.16)}
      .mz-toast-text{flex:1 1 auto;min-width:0;word-break:break-word}
      @keyframes mz-in{from{opacity:0;transform:translate(-50%,-6px)}to{opacity:1;transform:translate(-50%,0)}}
      @media(max-width:760px){.mz-head{flex-direction:column;gap:8px;padding:13px 14px 11px}.mz-head-actions{justify-content:flex-start}.mz-dots{max-width:100%;justify-content:flex-start}.mz-alerts{padding:7px 14px 0}.mz-tabs{padding:0 8px;margin-top:7px}.mz-body{padding:11px 12px 20px}.mz-grid,.mz-metrics{grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}.mz-card-body>.mz-row>.mz-field{flex:1 1 100%}.mz-btn{height:30px;padding:0 10px}.mz-bar-label{flex:1 1 90px}
      /* Tables keep a readable minimum width and scroll inside .mz-scroll instead of being
         squeezed: at 390px a six-column ledger gives each column ~55px, which truncates
         the value knowledge:graph to nowledge:graph. */
      .mz-scroll>.mz-table{min-width:520px}
      .mz-table th,.mz-table td{padding:5px 6px}
      .mz-table .mz-mono{font-size:11px}
      .mz-table th.mz-col-name,.mz-table td.mz-col-name{min-width:150px;max-width:260px}}
      /* Touch devices: the 30-31px button is a desktop density choice and is comfortable with a
         mouse, but a finger needs ~44px. Widen only when the primary pointer is coarse, so the
         desktop layout keeps its compactness. */
      @media(pointer:coarse){.mz-btn{height:40px;padding:0 14px;font-size:13px}.mz-tab{min-height:40px}.mz-field input,.mz-field select{min-height:40px}}
      @media(prefers-reduced-motion:reduce){.mempalace-panel *{transition:none!important;animation:none!important}}
    `

    function button(label, onClick, options = {}) {
      const kind = options.kind || ''
      const base = kind === 'link' ? 'mz-linkbtn' : 'mz-btn'
      const className = [base, kind === 'primary' && 'mz-btn-primary', kind === 'danger' && 'mz-btn-danger', kind === 'quiet' && 'mz-btn-quiet', options.className].filter(Boolean).join(' ')
      return h('button', { type: 'button', onClick, disabled: options.disabled, className, style: options.style }, label)
    }

    function fmtTime(value) {
      if (!value) return '—'
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN', { hour12: false })
    }

    function fmtDay(value) {
      return value ? String(value).slice(0, 10) : '—'
    }

    function pct(value) {
      return `${Math.round(Number(value) * 1000) / 10}%`
    }

    /**
     * Model backends have three states, not two. `idle` means the model has not been
     * loaded yet — normal on a fresh process, since the embedder is lazy on purpose —
     * while `error` is a real fault. Painting both amber trained the eye to ignore the
     * one colour that signals something is broken.
     */
    function backendKind(state) {
      if (state === 'ready') return 'ok'
      if (state === 'error') return 'bad'
      if (state === 'loading') return 'info'
      return ''
    }

    function Badge({ children, kind }) {
      const tone = kind === 'warn' ? 'warn' : kind === 'error' ? 'bad' : kind === 'ok' ? 'ok' : ''
      return h('span', { className: tone ? `mz-chip ${tone}` : 'mz-chip' }, children)
    }

    function Card({ title, actions, children }) {
      return h('section', { className: 'mz-card' },
        title || actions ? h('div', { className: 'mz-card-title' },
          title ? h('span', null, title) : h('span'),
          actions ? h('div', { className: 'mz-card-actions' }, actions) : null) : null,
        h('div', { className: 'mz-card-body' }, children))
    }

    function Field({ label, children, style }) {
      return h('label', { className: 'mz-field', style }, h('span', null, label), children)
    }

    function Empty({ children }) {
      return h('div', { className: 'mz-empty' }, children)
    }

    function Failure({ error, onRetry }) {
      if (!error) return null
      return h('div', { className: 'mz-alert danger', role: 'alert' },
        h('span', null, error),
        onRetry ? button('重试', onRetry, { kind: 'quiet' }) : null)
    }

    function Toast({ toast, onClose }) {
      useEffect(() => {
        if (!toast) return undefined
        const timer = setTimeout(onClose, 4000)
        return () => clearTimeout(timer)
      }, [toast, onClose])
      if (!toast) return null
      return h('div', {
        className: toast.kind === 'error' ? 'mz-toast danger' : 'mz-toast',
        role: toast.kind === 'error' ? 'alert' : 'status',
      },
        h('span', { className: 'mz-toast-text' }, toast.text),
        h('button', { type: 'button', className: 'mz-linkbtn', onClick: onClose, 'aria-label': '关闭提示' }, '关闭'))
    }

    function Sparkline({ timeline }) {
      const days = useMemo(() => {
        const list = []
        const today = new Date()
        for (let i = 27; i >= 0; i -= 1) {
          const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i)
          const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
          list.push({ key, count: Number(timeline?.[key] || 0) })
        }
        return list
      }, [timeline])
      const max = Math.max(1, ...days.map(day => day.count))
      const width = 560
      const height = 110
      const pad = 10
      const plotHeight = height - pad * 2
      const slot = (width - pad * 2) / days.length
      const barWidth = Math.max(3, slot * 0.62)
      const total = days.reduce((sum, day) => sum + day.count, 0)
      const peak = days.reduce((best, day) => (day.count > best.count ? day : best), days[0])
      // Bars, not a polyline. Memory writes are a sparse, spiky count: a line drawn
      // between zero days was a flat baseline and the only visible marks were the dots
      // it connected, so 27 writes spread over 28 days read as "nothing happened".
      // A bar per day shows the spikes as spikes and an idle week as empty.
      return h('div', null,
        h('svg', { className: 'mz-spark', viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `最近 28 天共写入 ${total} 条记忆，最多一天 ${peak.count} 条` },
          h('line', { x1: pad, y1: height - pad, x2: width - pad, y2: height - pad, stroke: 'var(--mz-line)', strokeWidth: 1 }),
          days.map((day, index) => {
            const barHeight = day.count === 0 ? 0 : Math.max(2, (day.count / max) * plotHeight)
            return h('rect', {
              key: day.key,
              x: pad + index * slot + (slot - barWidth) / 2,
              y: height - pad - barHeight,
              width: barWidth,
              height: barHeight,
              rx: Math.min(2, barWidth / 2),
              fill: 'var(--mz-chart)',
              style: { opacity: day.count === 0 ? 0 : 0.85 },
            }, h('title', null, `${day.key}：${day.count} 条`))
          })),
        h('div', { className: 'mz-row between' },
          h('span', { className: 'mz-hint' }, days[0]?.key),
          h('span', { className: 'mz-hint' }, `28 天合计 ${total} 条 · 单日最多 ${peak.count} 条`),
          h('span', { className: 'mz-hint' }, days[days.length - 1]?.key)))
    }

    function Bars({ title, counts }) {
      const entries = Object.entries(counts || {}).sort((a, b) => b[1] - a[1]).slice(0, 8)
      const max = Math.max(1, ...entries.map(entry => entry[1]))
      return h(Card, { title },
        entries.length === 0 ? h('p', { className: 'mz-hint' }, '暂无数据') : entries.map(([name, count]) => h('div', { key: name, className: 'mz-row' },
          h('span', { className: 'mz-bar-label', title: name }, name),
          h('div', { className: 'mz-bar' }, h('div', { className: 'mz-bar-fill', style: { width: `${(count / max) * 100}%` } })),
          h('span', { className: 'mz-bar-count' }, count))))
    }

    function OverviewTab({ snapshot, refreshStatus, notify }) {
      const [recent, setRecent] = useState(null)
      const [error, setError] = useState('')
      const loadRecent = useCallback(async () => {
        try {
          setRecent(await request('/recent-memory'))
          setError('')
        } catch (failure) { setError(failure.message) }
      }, [])
      useEffect(() => { void loadRecent() }, [loadRecent])
      const stats = snapshot?.stats
      const ready = snapshot?.state === 'ready'
      return h(React.Fragment, null,
        !snapshot ? h('div', { className: 'mz-alert warn', role: 'status' }, '正在读取记忆宫殿状态…') : null,
        // `idle` is a normal transient state (plugin just started, or the store is reopening
        // after a space switch). Only `degraded`/`error` mean something is actually wrong —
        // treating idle as a red alert made a healthy first paint look like a failure.
        snapshot && !ready ? h('div', { className: snapshot.state === 'loading' || snapshot.state === 'idle' ? 'mz-alert warn block' : 'mz-alert danger block', role: 'alert' },
          h('strong', null, snapshot?.state === 'loading' ? '数据层正在加载…' : snapshot?.state === 'idle' ? '数据层准备中…' : '内存宫殿数据层不可用'),
          snapshot?.error ? h('div', null, snapshot.error) : null,
          snapshot?.hint ? h('div', null, `提示：${snapshot.hint}`) : null,
          h('div', { className: 'mz-row' }, button('重新检查', () => { void refreshStatus() }))) : null,
        h('div', { className: 'mz-metrics' },
          h(Card, { title: '记忆总量' }, h('div', { className: 'mz-metric' }, stats?.total ?? '—', h('span', { className: 'mz-metric-label' }, '条（含分块）'))),
          h(Card, { title: '存储占用' }, h('div', { className: 'mz-metric' }, stats ? `${stats.storageSizeKb}` : '—', h('span', { className: 'mz-metric-label' }, 'KB（数据库 + WAL）'))),
          h(Card, { title: '会话' }, h('div', { className: 'mz-metric' }, stats?.sessions ?? '—', h('span', { className: 'mz-metric-label' }, '个已记录会话'))),
          h(Card, { title: '项目' }, h('div', { className: 'mz-metric' }, stats ? Object.keys(stats.projects).length : '—', h('span', { className: 'mz-metric-label' }, '个记忆房间'))),
          h(Card, { title: '向量后端' },
            h('div', { className: 'mz-row' }, h(Badge, { kind: backendKind(snapshot?.models?.embedding) }, snapshot?.models?.embedding || 'idle')),
            h('div', { className: 'mz-hint' }, snapshot?.models?.embedding === 'idle' ? '模型按需加载，首次检索时启动' : snapshot?.models?.embedding === 'error' ? (snapshot?.models?.error || '向量模型不可用，检索退到关键字') : '向量模型已就绪'),
            // A width mismatch is invisible without this: writes still succeed, but every row lands
            // with embedded=0 and search silently stays on keywords. The code is the only signal.
            snapshot?.store?.embedding_error_code
              ? h('div', { className: 'mz-hint' }, `向量写入被拒绝：${snapshot.store.embedding_error_code === 'MEMPALACE_SPACE_MISMATCH' ? `维度与活动空间不符（期望 ${snapshot?.store?.space?.dim ?? '?'}）——检查 embeddingDim 是否与模型一致` : snapshot.store.embedding_error_code}；新记忆只会进关键字索引`)
              : null,
            h('div', { className: 'mz-hint' },
              snapshot?.fts?.enabled
                ? `关键字索引已启用${snapshot?.fts?.trigram ? '（含中文 trigram）' : '（中文 trigram 不可用：中文检索会退到子串匹配，重建索引可恢复）'}`
                : '关键字索引未启用'))),
        stats && stats.oldest ? h('div', { className: 'mz-hint' }, `时间范围：${fmtDay(stats.oldest)} → ${fmtDay(stats.newest)} · 平均 ${stats.avgContentLength} 字符/条`) : null,
        h(Card, { title: '最近 28 天活动' }, h(Sparkline, { timeline: stats?.timeline })),
        h('div', { className: 'mz-grid' },
          h(Bars, { title: '项目分布', counts: stats?.projects }),
          h(Bars, { title: '话题分布', counts: stats?.topics }),
          h(Bars, { title: '来源分布', counts: stats?.sources })),
        h(Card, { title: '近期记忆预览（只读）', actions: button('刷新预览', loadRecent) },
          h(Failure, { error }),
          recent?.text ? h('pre', { className: 'mz-pre' }, recent.text) : h('p', { className: 'mz-hint' }, '当前没有可预览的记忆。'),
          recent?.tokens ? h('p', { className: 'mz-hint' }, `估算 ${recent.tokens} tokens · 项目：${recent.project || '全部'}`) : null,
          h('p', { className: 'mz-hint' }, '预览只读，不会进入系统提示；记忆内容按“不可信参考数据”展示。')))
    }

    function MemoriesTab({ snapshot, project, setProject }) {
      const [filters, setFilters] = useState({ topic: '', source: '', q: '', sort: 'newest' })
      const [data, setData] = useState(null)
      const [offset, setOffset] = useState(0)
      const [expanded, setExpanded] = useState('')
      const [error, setError] = useState('')
      // Without this flag the tab renders nothing while the first request is in flight, so a
      // slow load and an empty archive look identical — the user cannot tell "wait" from "gone".
      const [loading, setLoading] = useState(true)
      const limit = 20
      const load = useCallback(async () => {
        const params = new URLSearchParams({ limit: String(limit), offset: String(offset), sort: filters.sort })
        if (project) params.set('project', project)
        if (filters.topic) params.set('topic', filters.topic)
        if (filters.source) params.set('source', filters.source)
        if (filters.q) params.set('q', filters.q)
        setLoading(true)
        try {
          setData(await request(`/memories?${params.toString()}`))
          setError('')
        } catch (failure) {
          setError(failure.message)
          setData(null)
        } finally {
          setLoading(false)
        }
      }, [project, filters.topic, filters.source, filters.q, filters.sort, offset])
      useEffect(() => {
        const timer = setTimeout(() => { void load() }, 250)
        return () => clearTimeout(timer)
      }, [load])
      const pages = data ? Math.max(1, Math.ceil(data.total / limit)) : 1
      const page = Math.floor(offset / limit) + 1
      return h(React.Fragment, null,
        h(Card, { title: '筛选' },
          h('div', { className: 'mz-row' },
            // These three are exact matches against a small enumerated set. As bare text
            // inputs a plausible typo (`QQ` for `qq`, a trailing space, `actmem_archive`)
            // silently returned zero rows with no explanation, which reads as "my memories
            // are gone". Datalists offer the values that actually exist while still
            // allowing a free-form filter.
            h(Field, { label: '项目' }, h(React.Fragment, null,
              h('input', { list: 'mz-projects', value: project, placeholder: '全部项目', onChange: event => { setProject(event.target.value.trim()); setOffset(0) } }),
              h('datalist', { id: 'mz-projects' }, Object.keys(snapshot?.stats?.projects ?? {}).map(name => h('option', { key: name, value: name }))))),
            h(Field, { label: '话题' }, h(React.Fragment, null,
              h('input', { list: 'mz-topics', value: filters.topic, placeholder: '全部话题', onChange: event => { setFilters({ ...filters, topic: event.target.value }); setOffset(0) } }),
              h('datalist', { id: 'mz-topics' }, Object.keys(snapshot?.stats?.topics ?? {}).map(name => h('option', { key: name, value: name }))))),
            h(Field, { label: '来源' }, h(React.Fragment, null,
              h('input', { list: 'mz-sources', value: filters.source, placeholder: '全部来源', onChange: event => { setFilters({ ...filters, source: event.target.value }); setOffset(0) } }),
              h('datalist', { id: 'mz-sources' }, Object.keys(snapshot?.stats?.sources ?? {}).map(name => h('option', { key: name, value: name }))))),
            h(Field, { label: '关键字' }, h('input', { value: filters.q, placeholder: '内容包含…', onChange: event => { setFilters({ ...filters, q: event.target.value }); setOffset(0) } })),
            h(Field, { label: '排序' }, h('select', { value: filters.sort, onChange: event => { setFilters({ ...filters, sort: event.target.value }); setOffset(0) } },
              h('option', { value: 'newest' }, '最新优先'),
              h('option', { value: 'oldest' }, '最早优先'),
              h('option', { value: 'importance' }, '重要度优先'))),
            h('div', { className: 'mz-field' }, h('span', null, '操作'), button('刷新', load)))),
        h(Card, { title: '只读归档' },
          h('p', { className: 'mz-hint' }, '记忆由 ActMem 写入；这里只展示和检索归档，不提供新增或删除。')),
        h(Failure, { error, onRetry: load }),
        data && data.items.length === 0 ? (() => {
          // Say which filters are actually narrowing the result. "没有记忆" alone leaves
          // the user guessing which of four fields to clear — and a typo in an exact-match
          // field looks identical to an empty archive.
          const active = [project && `项目「${project}」`, filters.topic && `话题「${filters.topic}」`,
            filters.source && `来源「${filters.source}」`, filters.q && `关键字「${filters.q}」`].filter(Boolean)
          return h(Empty, null, active.length === 0
            ? '归档里还没有记忆。'
            : `当前筛选（${active.join('、')}）没有匹配到记忆。清空筛选或检查拼写后重试。`)
        })() : null,
        // Only when there is nothing to show yet: a refresh with stale data keeps the list.
        loading && !data && !error ? h('p', { className: 'mz-hint' }, '正在读取记忆…') : null,
        data ? h('div', { className: 'mz-list' },
          data.items.map(item => h('article', { key: item.id, className: 'mz-rec' },
            h('div', { className: 'mz-row between' },
              h('div', { className: 'mz-meta' },
                h(Badge, null, item.project),
                h(Badge, null, item.topic),
                h(Badge, { kind: item.embedded ? 'ok' : 'warn' }, item.embedded ? '已向量化' : '关键字'),
                // Sensitive rows are shown (browsing your own archive is an explicit act) but
                // marked, so the screen makes clear what it is — and recall/search/tunnel never
                // hand these rows to a model or an injection.
                item.sensitive ? h(Badge, { kind: 'warn' }, '敏感内容') : null,
                h('span', null, item.source),
                h('span', null, fmtTime(item.timestamp))),
              h('div', { className: 'mz-row' },
                item.parent_id ? h(Badge, null, `分块 ${item.chunk_index}`) : null,
                h('span', { className: 'mz-mono' }, item.id))),
            h('p', { className: 'mz-text' }, expanded === item.id ? item.content : `${item.content.slice(0, 320)}${item.content.length > 320 ? '…' : ''}`),
            item.content.length > 320 ? h('div', { className: 'mz-row' }, button(expanded === item.id ? '收起' : '展开全文', () => setExpanded(expanded === item.id ? '' : item.id), { kind: 'link' })) : null))) : null,
        data ? h('div', { className: 'mz-row between' },
          h('span', { className: 'mz-hint' }, `共 ${data.total} 条 · 第 ${page} / ${pages} 页`),
          h('div', { className: 'mz-row' },
            button('上一页', () => setOffset(Math.max(0, offset - limit)), { disabled: offset === 0 }),
            button('下一页', () => setOffset(offset + limit), { disabled: offset + limit >= data.total }))) : null)
    }

    function SearchTab({ snapshot, project, notify }) {
      const [query, setQuery] = useState('')
      const [filters, setFilters] = useState({ project, topic: '', n_results: 8 })
      const [result, setResult] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const controller = useRef(null)
      useEffect(() => { setFilters(current => ({ ...current, project })) }, [project])
      useEffect(() => () => { controller.current?.abort() }, [])
      async function search() {
        if (!query.trim()) return
        controller.current?.abort()
        controller.current = new AbortController()
        setBusy(true)
        try {
          const data = await request('/search', {
            query: query.trim(),
            project: filters.project || undefined,
            topic: filters.topic || undefined,
            n_results: Number(filters.n_results) || 8,
          }, controller.current.signal)
          setResult(data)
          setError('')
        } catch (failure) {
          if (failure.name !== 'AbortError') setError(failure.message)
        } finally { setBusy(false) }
      }
      function copy(text) {
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(() => notify('ok', '已复制到剪贴板')).catch(() => notify('error', '复制失败'))
        } else notify('error', '当前环境不支持剪贴板')
      }
      return h(React.Fragment, null,
        h(Card, { title: '语义搜索' },
          h('div', { className: 'mz-row' },
            h(Field, { label: '查询', style: { flex: '3 1 260px' } }, h('input', { value: query, placeholder: '例如：我们上次怎么解决登录过期？', onChange: event => setQuery(event.target.value), onKeyDown: event => { if (event.key === 'Enter') void search() } })),
            h(Field, { label: '项目' }, h(React.Fragment, null,
              h('input', { list: 'mz-search-projects', value: filters.project, placeholder: '全部项目', onChange: event => setFilters({ ...filters, project: event.target.value }) }),
              h('datalist', { id: 'mz-search-projects' }, Object.keys(snapshot?.stats?.projects ?? {}).map(name => h('option', { key: name, value: name }))))),
            h(Field, { label: '话题' }, h(React.Fragment, null,
              h('input', { list: 'mz-search-topics', value: filters.topic, placeholder: '全部话题', onChange: event => setFilters({ ...filters, topic: event.target.value }) }),
              h('datalist', { id: 'mz-search-topics' }, Object.keys(snapshot?.stats?.topics ?? {}).map(name => h('option', { key: name, value: name }))))),
            h(Field, { label: '结果数' }, h('input', { type: 'number', min: 1, max: 20, value: filters.n_results, onChange: event => setFilters({ ...filters, n_results: event.target.value }) })),
            h('div', { className: 'mz-field' }, h('span', null, '操作'), h('div', { className: 'mz-row' },
              button(busy ? '搜索中…' : '搜索', search, { kind: 'primary', disabled: busy || !query.trim() }),
              busy ? button('取消', () => controller.current?.abort()) : null)))),
        h(Failure, { error }),
        result ? h(Card, { title: `结果（${result.results.length}）`, actions: result.mode === 'keyword' ? h(Badge, { kind: 'warn' }, '关键字回退') : h(Badge, { kind: 'ok' }, result.mode === 'mixed' ? '语义 + 关键字' : '语义') },
          result.results.length === 0 ? (() => {
            const active = [result.filters?.project && `项目「${result.filters.project}」`,
              result.filters?.topic && `话题「${result.filters.topic}」`].filter(Boolean)
            const mode = result.mode === 'keyword' ? '（关键字检索）' : ''
            return h(Empty, null, active.length === 0
              ? `没有匹配的记忆${mode}。`
              : `在当前筛选（${active.join('、')}）下没有匹配的记忆${mode}；清空筛选或检查拼写后重试。`)
          })() : result.results.map(item => h('article', { key: item.id, className: 'mz-rec' },
            h('div', { className: 'mz-row between' },
              h('div', { className: 'mz-meta' }, h(Badge, null, item.project), h(Badge, null, item.topic), h('span', null, fmtTime(item.timestamp))),
              h('div', { className: 'mz-row' },
                h('span', { className: 'mz-hint', style: { minWidth: '48px' } }, item.similarity > 0 ? pct(item.similarity) : '关键字'),
                h('div', { className: 'mz-bar', style: { maxWidth: '120px' } }, h('div', { className: 'mz-bar-fill', style: { width: `${Math.max(2, item.similarity * 100)}%` } })),
                button('复制', () => copy(item.text), { kind: 'link' }))),
            h('p', { className: 'mz-text' }, item.text)))) : null)
    }

    function LedgerCard() {
      const [scope, setScope] = useState('')
      const [limit, setLimit] = useState(50)
      const [commits, setCommits] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const load = useCallback(async () => {
        setBusy(true)
        try {
          const query = `limit=${limit}${scope.trim() ? `&assetScope=${encodeURIComponent(scope.trim())}` : ''}`
          const data = await request(`/knowledge/commits?${query}`)
          setCommits(data.commits || [])
          setError('')
        } catch (failure) {
          setError(failure.message)
          setCommits(null)
        } finally { setBusy(false) }
      }, [scope, limit])
      useEffect(() => { void load() }, [])
      const tone = state => state === 'live' ? 'ok' : state === 'rolled_back' ? 'error' : 'warn'
      return h(Card, { title: '知识版本账本（只读）', actions: button(busy ? '读取中…' : '刷新', load, { disabled: busy }) },
        h('div', { className: 'mz-row' },
          h(Field, { label: '资源范围（留空为全部）' }, h('input', { value: scope, placeholder: 'knowledge:conflict:…', onChange: event => setScope(event.target.value) })),
          h(Field, { label: '条数（1-200）' }, h('input', { type: 'number', min: 1, max: 200, value: limit, onChange: event => setLimit(Math.min(200, Math.max(1, Number(event.target.value) || 50))) }))),
        h(Failure, { error, onRetry: load }),
        commits === null
          ? (error ? null : h('p', { className: 'mz-hint' }, '加载中…'))
          : commits.length === 0
            ? h(Empty, null, '还没有知识版本提交。')
            : h('div', { className: 'mz-scroll' },
              h('table', { className: 'mz-table' },
                h('thead', null, h('tr', null,
                  h('th', null, '修订'), h('th', null, '状态'), h('th', null, '资源范围'),
                  h('th', null, '提交键'), h('th', null, '恢复自'), h('th', null, '时间'))),
                h('tbody', null, commits.map(entry => h('tr', { key: entry.commitKey },
                  h('td', null, `r${entry.revision}`),
                  h('td', null, h(Badge, { kind: tone(entry.state) }, entry.state)),
                  h('td', null, h('span', { className: 'mz-mono' }, entry.assetScope)),
                  h('td', null, h('span', { className: 'mz-mono' }, entry.commitKey)),
                  h('td', null, entry.restoresRevision === null ? '—' : `r${entry.restoresRevision}`),
                  h('td', null, fmtTime(entry.createdAt))))))),
        h('p', { className: 'mz-hint' }, '账本只读：提交与回滚由所有者组件写入，这里只按时间倒序展示。'))
    }

    function KnowledgeTab({ project, notify }) {
      const [stats, setStats] = useState(null)
      const [entities, setEntities] = useState([])
      const [entityQuery, setEntityQuery] = useState('')
      const [selected, setSelected] = useState(null)
      const [facts, setFacts] = useState([])
      const [timeline, setTimeline] = useState([])
      const [entityDraft, setEntityDraft] = useState({ name: '', entity_type: 'project', properties: '{}' })
      const [tripleDraft, setTripleDraft] = useState({ subject: '', predicate: '', object: '', valid_from: '', valid_to: '', confidence: 1, project })
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [invalidateId, setInvalidateId] = useState(null)
      const loadStats = useCallback(async () => {
        try {
          const data = await request('/knowledge/stats')
          setStats(data.stats)
          setError('')
        } catch (failure) { setError(failure.message) }
      }, [])
      const loadEntities = useCallback(async () => {
        try {
          const params = new URLSearchParams({ limit: '100' })
          if (entityQuery.trim()) params.set('q', entityQuery.trim())
          const data = await request(`/knowledge/entities?${params.toString()}`)
          setEntities(data.entities)
        } catch (failure) { setError(failure.message) }
      }, [entityQuery])
      const loadDetail = useCallback(async name => {
        if (!name) { setFacts([]); setTimeline([]); return }
        try {
          const [queried, history] = await Promise.all([
            request(`/knowledge/query?${new URLSearchParams({ entity: name, ...(project ? { project } : {}) })}`),
            request(`/knowledge/timeline?${new URLSearchParams({ entity: name })}`),
          ])
          setFacts(queried.facts || [])
          setTimeline(history.timeline || [])
        } catch (failure) { notify('error', failure.message) }
      }, [project, notify])
      useEffect(() => { void loadStats() }, [loadStats])
      useEffect(() => {
        const timer = setTimeout(() => { void loadEntities() }, 250)
        return () => clearTimeout(timer)
      }, [loadEntities])
      useEffect(() => { void loadDetail(selected) }, [selected, loadDetail])
      useEffect(() => { setTripleDraft(current => ({ ...current, project })) }, [project])
      async function addEntity() {
        if (!entityDraft.name.trim()) { notify('error', '实体名称不能为空'); return }
        let properties = {}
        try { properties = entityDraft.properties.trim() ? JSON.parse(entityDraft.properties) : {} }
        catch { notify('error', '属性必须是合法 JSON'); return }
        setBusy(true)
        try {
          const saved = await request('/knowledge/entity', { name: entityDraft.name.trim(), entity_type: entityDraft.entity_type || undefined, properties })
          notify('ok', `${saved.status === 'updated' ? '实体已更新' : '实体已创建'} · r${saved.revision}`)
          setEntityDraft({ name: '', entity_type: 'project', properties: '{}' })
          await loadStats()
          await loadEntities()
          await loadDetail(saved.name || selected)
        } catch (failure) { notify('error', failure.message) } finally { setBusy(false) }
      }
      async function addTriple() {
        if (!tripleDraft.subject.trim() || !tripleDraft.predicate.trim() || !tripleDraft.object.trim()) {
          notify('error', '主语、谓语和宾语均为必填')
          return
        }
        setBusy(true)
        try {
          const saved = await request('/knowledge/triple', {
            subject: tripleDraft.subject.trim(),
            predicate: tripleDraft.predicate.trim(),
            object: tripleDraft.object.trim(),
            valid_from: tripleDraft.valid_from || undefined,
            valid_to: tripleDraft.valid_to || undefined,
            confidence: Number(tripleDraft.confidence),
            project: tripleDraft.project || project || undefined,
          })
          notify('ok', `事实已写入知识图谱 · r${saved.revision}`)
          setTripleDraft({ subject: '', predicate: '', object: '', valid_from: '', valid_to: '', confidence: 1, project })
          await loadStats()
          if (selected) await loadDetail(selected)
        } catch (failure) { notify('error', failure.message) } finally { setBusy(false) }
      }
      async function invalidate(fact) {
        if (invalidateId !== fact.id) {
          setInvalidateId(fact.id)
          setTimeout(() => setInvalidateId(current => current === fact.id ? null : current), 5000)
          return
        }
        setBusy(true)
        try {
          const saved = await request('/knowledge/invalidate', {
            subject: fact.subject,
            predicate: fact.predicate,
            object: fact.object,
            ended: new Date().toISOString(),
          })
          notify('ok', `事实已标记为失效 · r${saved.revision}`)
          setInvalidateId(null)
          await loadStats()
          if (selected) await loadDetail(selected)
        } catch (failure) { notify('error', failure.message) } finally { setBusy(false) }
      }
      return h(React.Fragment, null,
        h('div', { className: 'mz-metrics' },
          h(Card, { title: '实体' }, h('div', { className: 'mz-metric' }, stats?.entityCount ?? '—', h('span', { className: 'mz-metric-label' }, '个实体'))),
          h(Card, { title: '事实' }, h('div', { className: 'mz-metric' }, stats?.tripleCount ?? '—', h('span', { className: 'mz-metric-label' }, `${stats?.activeTriples ?? 0} 条仍有效`))),
          h(Card, { title: '谓语' }, h('div', { className: 'mz-metric' }, stats ? Object.keys(stats.predicates).length : '—', h('span', { className: 'mz-metric-label' }, '种关系类型')))),
        h(Failure, { error, onRetry: () => { void loadStats(); void loadEntities() } }),
        h(Card, { title: '实体列表', actions: h('div', { className: 'mz-row' },
          h('input', { value: entityQuery, placeholder: '搜索实体', onChange: event => setEntityQuery(event.target.value) }),
          button('刷新', loadEntities)) },
          entities.length === 0 ? h(Empty, null, '还没有实体。先添加实体或直接写入一条事实。') : h('div', { className: 'mz-scroll mz-scroll-capped' },
            h('table', { className: 'mz-table' },
              // Entity names are free text and can run to hundreds of characters, so they
              // take the flexible column while type/count/action stay narrow. Without this
              // the name column squeezed `unknown` into `unkno / wn`.
              h('thead', null, h('tr', null,
                h('th', { className: 'mz-col-name' }, '名称'),
                h('th', { className: 'mz-col-narrow' }, '类型'),
                h('th', { className: 'mz-col-narrow' }, '事实数'),
                h('th', { className: 'mz-col-narrow' }, '操作'))),
              h('tbody', null, entities.map(entity => h('tr', { key: entity.id, className: selected === entity.name ? 'on' : undefined },
                h('td', { className: 'mz-col-name' }, entity.name),
                h('td', { className: 'mz-col-narrow' }, entity.type || '—'),
                h('td', { className: 'mz-col-narrow' }, entity.facts),
                h('td', { className: 'mz-col-narrow' }, button(selected === entity.name ? '已选中' : '查看', () => setSelected(entity.name), { kind: 'link' })))))))),
        h(Card, { title: '新增实体' },
          h('div', { className: 'mz-row' },
            h(Field, { label: '名称' }, h('input', { value: entityDraft.name, onChange: event => setEntityDraft({ ...entityDraft, name: event.target.value }) })),
            h(Field, { label: '类型' }, h('input', { value: entityDraft.entity_type, onChange: event => setEntityDraft({ ...entityDraft, entity_type: event.target.value }) })),
            h(Field, { label: '属性 JSON', style: { flex: '2 1 220px' } }, h('input', { value: entityDraft.properties, onChange: event => setEntityDraft({ ...entityDraft, properties: event.target.value }) }))),
          button('保存实体', addEntity, { kind: 'primary', disabled: busy })),
        h(Card, { title: '新增事实' },
          h('div', { className: 'mz-row' },
            h(Field, { label: '主语' }, h('input', { value: tripleDraft.subject, onChange: event => setTripleDraft({ ...tripleDraft, subject: event.target.value }) })),
            h(Field, { label: '谓语' }, h('input', { value: tripleDraft.predicate, placeholder: 'uses / depends_on', onChange: event => setTripleDraft({ ...tripleDraft, predicate: event.target.value }) })),
            h(Field, { label: '宾语' }, h('input', { value: tripleDraft.object, onChange: event => setTripleDraft({ ...tripleDraft, object: event.target.value }) })),
            h(Field, { label: '项目' }, h('input', { value: tripleDraft.project, onChange: event => setTripleDraft({ ...tripleDraft, project: event.target.value }) }))),
          h('div', { className: 'mz-row' },
            h(Field, { label: '生效时间' }, h('input', { value: tripleDraft.valid_from, placeholder: '2026-01-01（可选）', onChange: event => setTripleDraft({ ...tripleDraft, valid_from: event.target.value }) })),
            h(Field, { label: '失效时间' }, h('input', { value: tripleDraft.valid_to, placeholder: '可选', onChange: event => setTripleDraft({ ...tripleDraft, valid_to: event.target.value }) })),
            h(Field, { label: '置信度' }, h('input', { type: 'number', min: 0, max: 1, step: 0.1, value: tripleDraft.confidence, onChange: event => setTripleDraft({ ...tripleDraft, confidence: event.target.value }) }))),
          button('写入事实', addTriple, { kind: 'primary', disabled: busy })),
        selected ? h(Card, { title: `实体详情：${selected}`, actions: button('关闭', () => setSelected(null)) },
          facts.length === 0 ? h(Empty, null, '该实体没有匹配的事实。') : h('div', { className: 'mz-scroll' },
            h('table', { className: 'mz-table' },
              h('thead', null, h('tr', null, h('th', null, '事实'), h('th', null, '有效期'), h('th', null, '项目'), h('th', null, '操作'))),
              h('tbody', null, facts.map(fact => h('tr', { key: fact.id },
                h('td', null, `${fact.subject} ${fact.predicate} ${fact.object}`),
                h('td', null, `${fact.valid_from ? fmtDay(fact.valid_from) : '—'} → ${fact.valid_to ? fmtDay(fact.valid_to) : '现在'}`),
                h('td', null, fact.project),
                h('td', null, fact.valid_to ? h(Badge, { kind: 'warn' }, '已失效') : button(invalidateId === fact.id ? '再次点击确认' : '标记失效', () => invalidate(fact), { kind: 'link', className: 'danger', disabled: busy }))))))),
          h('h3', { className: 'mz-card-subtitle' }, '实体时间线'),
          timeline.length === 0 ? h('p', { className: 'mz-hint' }, '暂无时间线。') : timeline.map(fact => h('div', { key: fact.id, className: 'mz-timeline' }, h('span', null, `${fact.valid_from || fact.created_at} → ${fact.valid_to || '现在'}`), h('span', null, `${fact.subject} ${fact.predicate} ${fact.object}`)))) : null,
        h(LedgerCard))
    }

    function PalaceTab({ notify, onOpenProject }) {
      const [graph, setGraph] = useState(null)
      const [error, setError] = useState('')
      const [selectedEdge, setSelectedEdge] = useState(null)
      const [tunnel, setTunnel] = useState(null)
      const [hover, setHover] = useState(null)
      const [busy, setBusy] = useState(false)
      const load = useCallback(async () => {
        try {
          const data = await request('/graph/palace')
          setGraph(data.graph)
          setError('')
        } catch (failure) { setError(failure.message) }
      }, [])
      useEffect(() => { void load() }, [load])
      async function openTunnel(edge) {
        setSelectedEdge(edge)
        setBusy(true)
        try {
          const params = new URLSearchParams({ topic: edge.topic, projectA: edge.projectA, projectB: edge.projectB, n: '20' })
          const data = await request(`/graph/tunnel?${params.toString()}`)
          setTunnel(data.results)
        } catch (failure) { notify('error', failure.message); setTunnel(null) } finally { setBusy(false) }
      }
      const layout = useMemo(() => {
        const nodes = graph?.nodes || []
        const width = 680
        const height = 420
        const cx = width / 2
        const cy = height / 2
        const radius = nodes.length <= 1 ? 0 : Math.min(width, height) * 0.31
        const positions = nodes.map((node, index) => {
          const angle = nodes.length <= 1 ? 0 : (Math.PI * 2 * index) / nodes.length - Math.PI / 2
          return { ...node, x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius }
        })
        const byName = new Map(positions.map(node => [node.name, node]))
        const maxCount = Math.max(1, ...positions.map(node => node.memoryCount))
        const nodeRadius = count => Math.min(46, 20 + (Math.log2(count + 1) / Math.log2(maxCount + 1)) * 22)
        const edges = (graph?.edges || []).map(edge => {
          const a = byName.get(edge.projectA)
          const b = byName.get(edge.projectB)
          if (!a || !b) return null
          const mx = (a.x + b.x) / 2
          const my = (a.y + b.y) / 2
          const dx = b.x - a.x
          const dy = b.y - a.y
          const length = Math.hypot(dx, dy) || 1
          const bend = Math.min(70, length * 0.18)
          return {
            ...edge,
            x1: a.x, y1: a.y, x2: b.x, y2: b.y,
            cx: mx + (-dy / length) * bend,
            cy: my + (dx / length) * bend,
            width: 1 + Math.min(5, Math.log2(edge.strength + 1)),
          }
        }).filter(Boolean)
        return { width, height, positions, edges, byName, nodeRadius }
      }, [graph])
      const maxStrength = Math.max(1, ...layout.edges.map(edge => edge.strength))
      const hoveredNode = hover?.type === 'node' ? hover.name : null
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: load }),
        h(Card, { title: '宫殿图', actions: button('刷新', load) },
          !graph ? h('p', { className: 'mz-hint' }, '加载中…') : graph.nodes.length === 0 ? h(Empty, null, '还没有项目房间。保存几条记忆后，项目会自动出现。') : h('div', null,
            h('svg', { className: 'mz-svg', viewBox: `0 0 ${layout.width} ${layout.height}`, role: 'img', 'aria-label': `宫殿图：${graph.nodes.length} 个项目、${graph.edges.length} 条隧道` },
              layout.edges.map((edge, index) => h('path', {
                key: `${edge.topic}-${index}`,
                d: `M ${edge.x1} ${edge.y1} Q ${edge.cx} ${edge.cy} ${edge.x2} ${edge.y2}`,
                fill: 'none',
                stroke: selectedEdge === edge ? 'var(--mz-chart)' : 'var(--dsw-alias-border-l3)',
                strokeWidth: selectedEdge === edge ? edge.width + 2 : edge.width,
                strokeOpacity: hoveredNode && hoveredNode !== edge.projectA && hoveredNode !== edge.projectB ? 0.2 : 0.75,
                style: { cursor: 'pointer' },
                onClick: () => { void openTunnel(edge) },
              }, h('title', null, `${edge.projectA} ↔ ${edge.projectB} — ${edge.topic}（${edge.strength} 条）`))),
              layout.positions.map(node => h('g', {
                key: node.name,
                role: 'button',
                tabIndex: 0,
                'aria-label': `${node.name}，${node.memoryCount} 条记忆`,
                style: { cursor: 'pointer' },
                onClick: () => onOpenProject(node.name),
                onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpenProject(node.name) } },
                onMouseEnter: () => setHover({ type: 'node', name: node.name }),
                onMouseLeave: () => setHover(null),
              },
              h('circle', {
                cx: node.x, cy: node.y, r: layout.nodeRadius(node.memoryCount),
                fill: hoveredNode === node.name ? 'var(--dsw-alias-interactive-bg-hover-solid)' : 'var(--dsw-alias-bg-layer-2)',
                stroke: 'var(--mz-chart)',
                strokeWidth: hoveredNode === node.name ? 3 : 1.5,
              }),
              h('text', { x: node.x, y: node.y + 4, textAnchor: 'middle', fontSize: 12, fill: 'var(--dsw-alias-label-primary)' }, node.name.slice(0, 14)),
              h('text', { x: node.x, y: node.y + layout.nodeRadius(node.memoryCount) + 16, textAnchor: 'middle', fontSize: 11, fill: 'var(--dsw-alias-label-tertiary)' }, `${node.memoryCount} 条`))),
              hoveredNode ? (() => {
                const node = layout.byName.get(hoveredNode)
                if (!node?.topics?.length) return null
                return h('text', { x: node.x, y: node.y - layout.nodeRadius(node.memoryCount) - 10, textAnchor: 'middle', fontSize: 11, fill: 'var(--dsw-alias-label-secondary)' }, node.topics.slice(0, 3).join(' · '))
              })() : null),
            graph.nodes.length === 1 ? h('div', { className: 'mz-alert warn' }, '目前只有一个项目，且没有共享话题。再保存一个项目或让两个项目共享话题后会出现隧道。') : null,
            h('p', { className: 'mz-hint' }, `点击项目节点查看该项目记忆；点击彩色线查看隧道两侧的记忆。线宽表示共享话题的记忆总量（最大 ${maxStrength}）。`))),
        selectedEdge ? h(Card, { title: `隧道：${selectedEdge.projectA} ↔ ${selectedEdge.projectB} · ${selectedEdge.topic}`, actions: button('关闭', () => { setSelectedEdge(null); setTunnel(null) }) },
          busy ? h('p', { className: 'mz-hint' }, '加载隧道记忆…') : tunnel && tunnel.length > 0 ? tunnel.map(item => h('div', { key: item.id, className: 'mz-rec' },
            h('div', { className: 'mz-meta' }, h(Badge, null, item.project), h(Badge, null, item.topic), h('span', null, fmtTime(item.timestamp))),
            h('p', { className: 'mz-text' }, item.text))) : h(Empty, null, '这条隧道暂时没有记忆。')) : null,
        graph && graph.edges.length > 0 ? h(Card, { title: '隧道列表' }, h('div', { className: 'mz-scroll' },
          h('table', { className: 'mz-table' },
            h('thead', null, h('tr', null, h('th', null, '话题'), h('th', null, '项目 A'), h('th', null, '项目 B'), h('th', null, '强度'), h('th', null, '操作'))),
            h('tbody', null, graph.edges.map((edge, index) => h('tr', { key: `${edge.topic}-${index}` },
              h('td', null, edge.topic),
              h('td', null, edge.projectA),
              h('td', null, edge.projectB),
              h('td', null, edge.strength),
              h('td', null, button('查看', () => { void openTunnel(edge) }, { kind: 'link' })))))))) : null)
    }

    function DiaryTab() {
      const [agentName, setAgentName] = useState(() => {
        try { return window.localStorage.getItem('dsh-mempalace.diary-agent') || 'agent' } catch { return 'agent' }
      })
      const [lastN, setLastN] = useState(10)
      const [entries, setEntries] = useState(null)
      const [error, setError] = useState('')
      const load = useCallback(async () => {
        try { window.localStorage.setItem('dsh-mempalace.diary-agent', agentName) } catch { /* private mode */ }
        try {
          const params = new URLSearchParams({ agent_name: agentName, last_n: String(lastN) })
          const data = await request(`/diary?${params.toString()}`)
          setEntries(data.entries)
          setError('')
        } catch (failure) { setError(failure.message); setEntries(null) }
      }, [agentName, lastN])
      useEffect(() => { void load() }, [load])
      return h(React.Fragment, null,
        h(Card, { title: '日记' },
          h('div', { className: 'mz-row' },
            h(Field, { label: 'Agent 名称' }, h('input', { value: agentName, onChange: event => setAgentName(event.target.value) })),
            h(Field, { label: '读取条数' }, h('input', { type: 'number', min: 1, max: 100, value: lastN, onChange: event => setLastN(Number(event.target.value) || 10) })),
            h('div', { className: 'mz-field' }, h('span', null, '操作'), button('读取', load))),
          h('p', { className: 'mz-hint' }, '日记为只读归档：写入已退役，新的个人记忆由 ActMem 提交。')),
        h(Failure, { error, onRetry: load }),
        // `entries === null` means "not loaded yet". Rendering nothing left the tab blank on
        // first open, indistinguishable from an empty diary.
        entries === null
          ? h(Card, { title: '日记', actions: button('刷新', load) }, h('p', { className: 'mz-hint' }, '正在读取日记…'))
          : h(Card, { title: `最近 ${entries.length} 条（按时间正序）`, actions: button('刷新', load) },
            entries.length === 0 ? h(Empty, null, '还没有日记条目。') : entries.map(entry => h('article', { key: entry.id, className: 'mz-rec' },
              h('div', { className: 'mz-meta' }, h(Badge, null, entry.topic), h('span', null, fmtTime(entry.timestamp))),
              h('p', { className: 'mz-text' }, entry.text)))))
    }

    function SettingsTab({ snapshot, refreshStatus, notify }) {
      const [config, setConfig] = useState(null)
      // The whole `/config` response. Named `settingsFeed` rather than `diagnostics` because
      // that name once made a reader (me) take `X.paths` for a snapshot field, and "fix" code
      // that was already correct. This variable is not the status diagnostics field.
      const [settingsFeed, setSettingsFeed] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [importSummary, setImportSummary] = useState(null)
      const [probe, setProbe] = useState(null)
      const [backups, setBackups] = useState(null)
      const fileRef = useRef(null)
      const load = useCallback(async () => {
        try {
          const data = await request('/config')
          setConfig(data.config)
          setSettingsFeed(data)
          setError('')
        } catch (failure) { setError(failure.message) }
      }, [])
      const loadBackups = useCallback(async () => {
        try { setBackups(await request('/backups')) } catch (failure) { notify('error', failure.message) }
      }, [notify])
      useEffect(() => { void load(); void loadBackups() }, [load, loadBackups])
      async function save() {
        setBusy('save')
        try {
          const data = await request('/config', config)
          setConfig(data.config)
          notify('ok', '设置已保存')
          await refreshStatus()
        } catch (failure) { notify('error', failure.message) } finally { setBusy('') }
      }
      async function action(name, path, success) {
        setBusy(name)
        try {
          const data = await request(path, {})
          notify('ok', typeof success === 'function' ? success(data) : success)
          await load()
          await refreshStatus()
        } catch (failure) { notify('error', failure.message) } finally { setBusy('') }
      }
      async function probeEmbedding() {
        setBusy('probe')
        try {
          const data = await request('/embedding/probe', {})
          setProbe(data.probe)
          notify(data.probe.ok ? 'ok' : 'error',
            data.probe.ok ? `向量探测成功：${data.probe.measuredDim} 维，${data.probe.latencyMs}ms` : `向量探测失败：${data.probe.error}`)
          await load()
          await refreshStatus()
        } catch (failure) {
          setProbe({ ok: false, error: failure.message })
          notify('error', failure.message)
        } finally { setBusy('') }
      }
      async function importFile(file) {
        if (!file) return
        if (file.size > 10 * 1024 * 1024) { notify('error', '导入文件不能超过 10 MB'); return }
        setBusy('import')
        try {
          const text = await file.text()
          const payload = JSON.parse(text)
          const data = await request('/import', { payload })
          setImportSummary(data.summary)
          notify('ok', `导入完成：${data.summary.memories.stored} 条新记忆`)
          await load()
          await refreshStatus()
        } catch (failure) { notify('error', `导入失败：${failure.message}`) } finally {
          setBusy('')
          if (fileRef.current) fileRef.current.value = ''
        }
      }
      async function download() {
        setBusy('export')
        try {
          const res = await fetch(`${API}/export`)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const blob = await res.blob()
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = `mempalace-${new Date().toISOString().slice(0, 10)}.json`
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
          setTimeout(() => URL.revokeObjectURL(url), 1000)
          notify('ok', '导出文件已开始下载')
        } catch (failure) { notify('error', `导出失败：${failure.message}`) } finally { setBusy('') }
      }
      if (!config) {
        return h(React.Fragment, null,
          h(Failure, { error, onRetry: load }),
          h('p', { className: 'mz-hint' }, '加载设置…'))
      }
      const toggle = key => h('input', { type: 'checkbox', checked: Boolean(config[key]), onChange: event => setConfig({ ...config, [key]: event.target.checked }) })
      return h(React.Fragment, null,
        h(Failure, { error, onRetry: load }),
        h(Card, { title: '行为设置' },
          h('div', { className: 'mz-row' },
            h('label', { className: 'mz-check' }, toggle('topicInferenceEnabled'), '本地话题推断'),
            h(Field, { label: '推断等待上限（毫秒，0=不等待）' }, h('input', { type: 'number', min: 0, max: 5000, step: 50, value: config.topicInferenceTimeoutMs, onChange: event => setConfig({ ...config, topicInferenceTimeoutMs: Number(event.target.value) }) }))),
          h('p', { className: 'mz-hint' }, '开启后写入时会用本地话题模型给记忆归类；推断是附加信息，超过等待上限就记为 general，绝不让保存变慢。'),
          h('div', { className: 'mz-row' },
            h(Field, { label: '预览 token 上限' }, h('input', { type: 'number', min: 64, max: 8000, value: config.wakeUpMaxTokens, onChange: event => setConfig({ ...config, wakeUpMaxTokens: Number(event.target.value) }) })),
            h(Field, { label: '默认项目（留空用会话）' }, h('input', { value: config.defaultProject || '', onChange: event => setConfig({ ...config, defaultProject: event.target.value.trim() || null }) })),
            h(Field, { label: '去重阈值' }, h('input', { type: 'number', min: 0, max: 1, step: 0.05, value: config.dedupeThreshold, onChange: event => setConfig({ ...config, dedupeThreshold: Number(event.target.value) }) }))),
          h('h3', null, '自动召回'),
          // The two toggles get their own row. Sharing a row with number fields pushed
          // the field labels above the toggles and left a wall of unlabelled controls.
          h('div', { className: 'mz-row' },
            h('label', { className: 'mz-check' }, toggle('recallInjectionEnabled'), '自动想起相关旧事'),
            h('label', { className: 'mz-check' }, toggle('recallExcludeSensitive'), '自动召回跳过敏感记忆')),
          h('div', { className: 'mz-row' },
            h(Field, { label: '召回条数上限' }, h('input', { type: 'number', min: 1, max: 8, value: config.recallTopK, onChange: event => setConfig({ ...config, recallTopK: Number(event.target.value) }) })),
            h(Field, { label: '召回阈值（0–1）' }, h('input', { type: 'number', min: 0, max: 1, step: 0.05, value: config.recallMinScore, onChange: event => setConfig({ ...config, recallMinScore: Number(event.target.value) }) })),
            h(Field, { label: '召回文本上限（字符）' }, h('input', { type: 'number', min: 200, max: 4000, value: config.recallMaxChars, onChange: event => setConfig({ ...config, recallMaxChars: Number(event.target.value) }) })),
            h(Field, { label: '召回超时（毫秒）' }, h('input', { type: 'number', min: 100, max: 5000, step: 100, value: config.recallTimeoutMs, onChange: event => setConfig({ ...config, recallTimeoutMs: Number(event.target.value) }) })),
            h(Field, { label: '命中最少重合（0–1）' }, h('input', { type: 'number', min: 0, max: 1, step: 0.05, value: config.recallMinCoverage, onChange: event => setConfig({ ...config, recallMinCoverage: Number(event.target.value) }) }))),
          h('p', { className: 'mz-hint' }, '召回只是把可能相关的旧事放进上下文，并标注“不是当前事实”；阈值过高会几乎不召回，过低会塞无关内容。'),
          h('p', { className: 'mz-hint' }, '「命中最少重合」要求这条旧事至少包含问题里的这么多比例，用来挡掉只共享一两个字的巧合命中；默认 0.35。'),
          h('h3', null, '分块'),
          h('div', { className: 'mz-row' },
            h(Field, { label: '每块字符数' }, h('input', { type: 'number', min: 100, max: 10000, value: config.chunkSize, onChange: event => setConfig({ ...config, chunkSize: Number(event.target.value) }) })),
            h(Field, { label: '块间重叠' }, h('input', { type: 'number', min: 0, max: 9999, value: config.chunkOverlap, onChange: event => setConfig({ ...config, chunkOverlap: Number(event.target.value) }) })),
            h(Field, { label: '最小区块长度' }, h('input', { type: 'number', min: 0, max: 10000, value: config.minChunkSize, onChange: event => setConfig({ ...config, minChunkSize: Number(event.target.value) }) }))),
          h('p', { className: 'mz-hint' }, '超长记忆按此切块，检索以块为单位；同一记忆的多块在召回里会合并成一条。重叠必须小于每块字符数。只影响此后新写入的记忆，已有分块不重算。')),
        h(Card, { title: '模型与网络' },
          h('div', { className: 'mz-row' },
            h(Field, { label: '向量来源' }, h('select', {
              value: config.embeddingSource,
              onChange: event => setConfig({ ...config, embeddingSource: event.target.value }),
            },
              h('option', { value: 'local' }, '本地模型'),
              h('option', { value: 'cloud' }, '云端 / 世界网关')))),
          h('div', { className: 'mz-row' },
            h(Field, { label: '向量模型' }, h('input', { value: config.embeddingModel, onChange: event => setConfig({ ...config, embeddingModel: event.target.value }) })),
            h(Field, { label: '话题模型（留空关闭）' }, h('input', { value: config.topicModel, onChange: event => setConfig({ ...config, topicModel: event.target.value }) })),
            h(Field, { label: '模型缓存目录' }, h('input', { value: config.modelCacheDir, placeholder: '$DSH_HOME/mempalace/models', onChange: event => setConfig({ ...config, modelCacheDir: event.target.value }) })),
            h(Field, { label: 'HF 端点（镜像）' }, h('input', { value: config.hfEndpoint, placeholder: 'https://hf-mirror.com', onChange: event => setConfig({ ...config, hfEndpoint: event.target.value }) })),
            h(Field, { label: '模型加载超时（秒）' }, h('input', { type: 'number', min: 10, max: 900, value: Math.round((config.modelLoadTimeoutMs || 60000) / 1000), onChange: event => setConfig({ ...config, modelLoadTimeoutMs: Number(event.target.value) * 1000 }) }))),
          config.embeddingSource === 'cloud'
            ? h('div', { className: 'mz-row' },
              h(Field, { label: '云端向量维度' }, h('input', { type: 'number', min: 64, max: 4096, value: config.cloudEmbeddingDim, onChange: event => setConfig({ ...config, cloudEmbeddingDim: Number(event.target.value) }) })),
              h(Field, { label: '请求超时（秒）' }, h('input', { type: 'number', min: 1, max: 120, value: Math.round((config.cloudEmbeddingTimeoutMs || 15000) / 1000), onChange: event => setConfig({ ...config, cloudEmbeddingTimeoutMs: Number(event.target.value) * 1000 }) })),
              h(Field, { label: '每批条数' }, h('input', { type: 'number', min: 1, max: 64, value: config.cloudEmbeddingBatch, onChange: event => setConfig({ ...config, cloudEmbeddingBatch: Number(event.target.value) }) })),
              button(busy === 'probe' ? '探测中…' : '探测向量接口', probeEmbedding, { disabled: Boolean(busy) }))
            : null,
          probe
            ? h('div', { className: probe.ok ? 'mz-alert' : 'mz-alert danger block' },
              h('span', null, probe.ok
                ? `探测成功：${probe.kind || probe.source} / ${probe.model} 返回 ${probe.measuredDim} 维，用时 ${probe.latencyMs}ms`
                : `探测失败：${probe.error}${probe.hint ? `（${probe.hint}）` : ''}`))
            : null,
          h('div', { className: 'mz-row' },
            h(Field, { label: '搜索默认条数' }, h('input', { type: 'number', min: 1, max: 20, value: config.searchDefaultResults, onChange: event => setConfig({ ...config, searchDefaultResults: Number(event.target.value) }) })),
            h(Field, { label: '搜索条数上限' }, h('input', { type: 'number', min: 1, max: 50, value: config.searchMaxResults, onChange: event => setConfig({ ...config, searchMaxResults: Number(event.target.value) }) })),
            h('label', { className: 'mz-check' }, toggle('keywordsFallback'), '语义不可用时使用关键字检索'),
            h('span', { className: 'mz-hint' }, '关闭后，向量模型不可用会直接报错，而不是静默退到关键字。'),
            button('保存设置', save, { kind: 'primary', disabled: Boolean(busy) }),
            button(busy === 'warmup' ? '加载模型中…' : '预热模型', () => action('warmup', '/models/warmup', data => {
              // Warmup also kicks off a background reindex for rows this space has no vector
              // for. That can take minutes on a large palace and has no progress UI, so say it
              // rather than letting the toast imply the work finished.
              const backlog = data.result.embedding === 'ready' ? '；缺向量的旧记忆正在后台补齐（可在「维护」里重建查看进度）' : ''
              return `模型状态：向量 ${data.result.embedding}，话题 ${data.result.topic}${backlog}`
            }), { disabled: Boolean(busy) })),
          h('p', { className: 'mz-hint' }, '预热会加载模型，并在成功后自动为当前空间缺向量的记忆补齐向量；数量多时需要一段时间，期间可以正常使用面板。')),
        h(Card, { title: '向量空间' },
          h('div', { className: 'mz-meta' },
            h(Badge, { kind: snapshot?.space?.space_id ? 'ok' : 'warn' }, `活动空间 ${snapshot?.space?.space_id || '未就绪'}`),
            h(Badge, { kind: (snapshot?.spaces?.length || 0) > 0 ? '' : 'warn' }, `${snapshot?.spaces?.length || 0} 个空间`),
            snapshot?.embedding?.source
              ? h(Badge, { kind: 'ok' }, `来源 ${snapshot.embedding.source === 'cloud' ? '云端' : '本地'}`)
              : null,
            // The count lives at the top level / under `store`, not inside `diagnostics` (which
            // only carries install-time facts). Reading the wrong path made this warning dead
            // code: a palace with unindexed rows looked fully indexed.
            (snapshot?.missing_in_active_space || snapshot?.store?.missing_in_active_space || 0) > 0
              ? h(Badge, { kind: 'warn' }, `${snapshot.missing_in_active_space ?? snapshot.store.missing_in_active_space} 条缺当前空间向量`)
              : null),
          (snapshot?.spaces?.length || 0) === 0
            ? h('p', { className: 'mz-hint' }, '数据层尚未就绪，暂无空间信息。')
            // Six columns need the same horizontal-scroll wrapper as every other table:
            // without it this one wraps inside the card instead of scrolling, which on a
            // narrow viewport collapses it into unreadable slivers.
            : h('div', { className: 'mz-scroll' }, h('table', { className: 'mz-table' },
              h('thead', null, h('tr', null,
                h('th', null, '空间'), h('th', null, '模型'), h('th', null, '维度'),
                h('th', null, '向量'), h('th', null, '记忆'), h('th', null, '状态'))),
              h('tbody', null, (snapshot?.spaces ?? []).map(space => h('tr', { key: space.space_id, className: space.active ? 'on' : '' },
                h('td', null, space.space_id),
                h('td', null, space.model),
                h('td', null, String(space.dim)),
                h('td', null, String(space.vectors)),
                h('td', null, String(space.memories)),
                h('td', null, space.active
                  ? h(Badge, { kind: 'ok' }, '使用中')
                  : space.provenance === 'legacy-adopted' ? '旧库迁移' : '保留')))))),
          h('p', { className: 'mz-hint' }, '切换向量来源或维度只新建/激活一个空间，旧空间的向量和正文都保留；切回来无需重建。')),
        h(Card, { title: '诊断' },
          h('div', { className: 'mz-meta' },
            h(Badge, { kind: snapshot?.state === 'ready' ? 'ok' : 'warn' }, `数据层 ${snapshot?.state || 'unknown'}`),
            h(Badge, { kind: backendKind(snapshot?.models?.embedding) }, `向量 ${snapshot?.models?.embedding || 'idle'}`),
            h(Badge, { kind: backendKind(snapshot?.models?.topic) }, `话题模型 ${snapshot?.models?.topic || 'idle'}`),
            h(Badge, { kind: snapshot?.embedding?.source === 'cloud' ? 'ok' : '' }, `来源 ${snapshot?.embedding?.source === 'cloud' ? '云端' : '本地'}`),
            snapshot?.recall?.enabled
              ? h(Badge, { kind: 'ok' }, `召回 注入 ${snapshot.recall.injected || 0} 次 / 兜底 ${snapshot.recall.timeouts || 0} 次`)
              : h(Badge, { kind: 'warn' }, '召回已关闭')),
          // `models` carries `error` (a message string) — never `errorCode` / `hint`. Reading the
          // latter two made this block dead code, so a broken embedder showed no alert at all.
          // The typed code lives under `store.embedding_error_code`; show whichever exists.
          (snapshot?.models?.error || snapshot?.store?.embedding_error_code)
            ? h('div', { className: 'mz-alert danger block' },
              h('span', null, `向量不可用${snapshot?.store?.embedding_error_code ? `（${snapshot.store.embedding_error_code}）` : ''}：${snapshot?.models?.error || '未知错误'}`))
            : null,
          snapshot?.error ? h('div', { className: 'mz-alert danger' }, snapshot.error) : null,
          snapshot?.hint ? h('div', { className: 'mz-alert warn' }, snapshot.hint) : null,
          settingsFeed?.retirement?.warnings?.length
            ? h('div', { className: 'mz-alert warn block' }, `旧状态迁移警告：${settingsFeed.retirement.warnings.join('；')}`)
            : null,
          settingsFeed?.paths ? h('div', { className: 'mz-hint mz-col' },
            h('span', null, `状态目录：${settingsFeed.paths.stateDir}`),
            h('span', null, `数据库：${settingsFeed.paths.dbPath}`)) : null,
          settingsFeed?.diagnostics ? h('pre', { className: 'mz-pre' }, JSON.stringify(settingsFeed.diagnostics, null, 2)) : h('p', { className: 'mz-hint' }, '未找到 setup 诊断文件；运行 npm run setup:mempalace 后重启服务。'),
          h('p', { className: 'mz-hint' }, '模型首次使用时会下载到缓存目录；中国网络可使用 https://hf-mirror.com。本插件不再记录对话；新个人记忆由 ActMem 写入，历史归档仍可检索。')),
        h(Card, { title: '导入 / 导出' },
          h('div', { className: 'mz-row' },
            h('input', { ref: fileRef, type: 'file', className: 'mz-file', accept: 'application/json,.json', 'aria-label': '选择导入文件', onChange: event => { void importFile(event.target.files?.[0]) } }),
            button(busy === 'export' ? '导出中…' : '导出全部数据', download, { disabled: Boolean(busy) })),
          h('p', { className: 'mz-hint' }, '导出为 JSON 附件（先做 WAL checkpoint）。导入上限 10 MB，重复记忆与事实会跳过。'),
          importSummary ? h('pre', { className: 'mz-pre' }, JSON.stringify(importSummary, null, 2)) : null),
        h(Card, { title: '维护' },
          h('div', { className: 'mz-row' },
            button(busy === 'reindex' ? '重建中…' : '重建缺失向量', () => action('reindex', '/reindex', data => `重建完成：更新 ${data.updated}，失败 ${data.failed}`), { disabled: Boolean(busy) }),
            button(busy === 'vacuum' ? '整理中…' : '整理数据库（VACUUM）', () => action('vacuum', '/maintenance/vacuum', '数据库已整理'), { disabled: Boolean(busy) })),
          // Import snapshots automatically; this is the manual one, and the list says
          // what is actually on disk so "I have a backup" is a fact rather than a hope.
          h('div', { className: 'mz-row' },
            button(busy === 'backup' ? '备份中…' : '立即备份', () => action('backup', '/backups', data => `已备份 ${data.backup.rows} 条到 ${data.backup.path}`), { disabled: Boolean(busy) }),
            button('刷新备份列表', loadBackups, { disabled: Boolean(busy) })),
          backups ? (backups.error
            // "No backups" and "cannot read the backups" must never look the same: the second
            // one means the files may still be there, and acting on the first could be fatal.
            ? h('div', { className: 'mz-alert danger' },
              h('div', null, backups.error),
              backups.hint ? h('div', { className: 'mz-hint' }, backups.hint) : null)
            : backups.backups.length === 0
            ? h('p', { className: 'mz-hint' }, `还没有备份。备份目录：${backups.dir}`)
            : h('div', { className: 'mz-col' },
              h('p', { className: 'mz-hint' }, `备份目录：${backups.dir}（按时间倒序，最新在前）`),
              backups.backups.slice(0, 8).map(entry => h('div', { key: entry.name, className: 'mz-row between' },
                h('span', { className: 'mz-mono' }, entry.name),
                h('span', { className: 'mz-hint' }, `${entry.sizeKb} KB · ${fmtTime(entry.createdAt)}`))),
              backups.backups.length > 8 ? h('p', { className: 'mz-hint' }, `另有 ${backups.backups.length - 8} 份较早的备份未列出`) : null))
            : null),
        // The pre-migration snapshot is not a regular backup: it is the one file that predates the
        // in-place schema/space rewrite. `status()` has carried its path all along, but nobody
        // showed it, so the one restore point that matters was invisible.
        snapshot?.store?.migration_backup
          ? h('p', { className: 'mz-hint' }, `迁移前快照：${snapshot.store.migration_backup}（升级时自动生成；恢复时用它覆盖 mempalace/memories.db）`)
          : null,
          h('p', { className: 'mz-hint' }, '导入前会自动备份一次；备份是数据库快照，需要恢复时停服后用它覆盖 mempalace/memories.db。'))
    }

    function MempalacePanel() {
      const [tab, setTab] = useState('overview')
      const [snapshot, setSnapshot] = useState(null)
      const [toast, setToast] = useState(null)
      const [memoryProject, setMemoryProject] = useState('')
      const [statusError, setStatusError] = useState('')
      const bodyRef = useRef(null)
      const notify = useCallback((kind, text) => setToast({ kind, text, at: Date.now() }), [])
      const closeToast = useCallback(() => setToast(null), [])
      const refreshStatus = useCallback(async () => {
        try {
          const data = await request('/status')
          setSnapshot(data.snapshot)
          setStatusError('')
        } catch (failure) { setStatusError(failure.message) }
      }, [])
      useEffect(() => { void refreshStatus() }, [refreshStatus])
      useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0 }, [tab])
      const openProject = useCallback(project => {
        setMemoryProject(project)
        setTab('memories')
      }, [])
      let content = null
      if (tab === 'overview') content = h(OverviewTab, { snapshot, refreshStatus, notify })
      else if (tab === 'memories') content = h(MemoriesTab, { snapshot, project: memoryProject, setProject: setMemoryProject })
      else if (tab === 'search') content = h(SearchTab, { snapshot, project: memoryProject, notify })
      else if (tab === 'knowledge') content = h(KnowledgeTab, { project: memoryProject, notify })
      else if (tab === 'palace') content = h(PalaceTab, { notify, onOpenProject: openProject })
      else if (tab === 'diary') content = h(DiaryTab)
      else content = h(SettingsTab, { snapshot, refreshStatus, notify })
      const tabItems = TABS.map(([id, label]) => ({ id, label }))
      const onTabKeyDown = (event, index) => {
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          const next = event.key === 'Home' ? 0 : tabItems.length - 1
          setTab(tabItems[next].id)
          if (typeof document !== 'undefined') document.getElementById(`mz-tab-${tabItems[next].id}`)?.focus()
          return
        }
        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
        if (!step) return
        event.preventDefault()
        const next = (index + step + tabItems.length) % tabItems.length
        setTab(tabItems[next].id)
        if (typeof document !== 'undefined') document.getElementById(`mz-tab-${tabItems[next].id}`)?.focus()
      }
      const dots = [
        h('span', { key: 'backend', className: `mz-dot ${snapshot?.state === 'ready' ? 'ok' : snapshot ? 'warn' : ''}` },
          snapshot ? `数据层 ${snapshot.state}` : '正在读取状态'),
        // Same number as the overview card, which labels it 「条（含分块）」. Saying just
        // "N 条" here invites reading it as "N memories" — a long memory occupies several rows.
        h('span', { key: 'total', className: 'mz-dot' }, `记忆 ${snapshot?.stats?.total ?? 0} 条（含分块）`),
        h('span', { key: 'embed', className: `mz-dot ${backendKind(snapshot?.models?.embedding)}` },
          `向量 ${snapshot?.models?.embedding === 'idle' ? 'idle（按需加载）' : snapshot?.models?.embedding || 'idle'}`),
        statusError ? h('span', { key: 'status', className: 'mz-dot bad' }, '状态读取失败') : null,
      ].filter(Boolean)
      return h('main', { className: 'mempalace-panel' },
        h('style', null, MZ_CSS),
        h('header', { className: 'mz-head' },
          h('div', { className: 'mz-head-main' },
            h('p', { className: 'mz-kicker' }, 'DSH · 记忆宫殿'),
            h('h1', null, '记忆宫殿'),
            h('p', { className: 'mz-sub' }, '本地持久记忆 · 语义检索 · 宫殿图 · 时序知识图谱 · 日记')),
          h('div', { className: 'mz-head-actions' },
            h('div', { className: 'mz-dots' }, ...dots),
            button('刷新状态', refreshStatus))),
        h('div', { className: 'mz-alerts' },
          statusError ? h('div', { className: 'mz-alert danger', role: 'alert' },
            h('span', null, statusError),
            button('重试', refreshStatus, { kind: 'quiet' })) : null,
          // A degraded data layer is recoverable: fix the file or the dependencies, then
          // reopen without restarting DSH. `service.retry()` existed for this and had no
          // caller, so the only way out of a degraded palace used to be a full restart.
          // Same distinction as the overview banner: idle/loading are transient, not failures.
          snapshot && snapshot.state !== 'ready' && snapshot.state !== 'idle' && snapshot.state !== 'loading' && !statusError
            ? h('div', { className: 'mz-alert danger', role: 'alert' },
            h('div', { className: 'mz-col' },
              h('strong', null, `数据层不可用（${snapshot.state}）`),
              snapshot.error ? h('span', null, snapshot.error) : null,
              snapshot.hint ? h('span', { className: 'mz-hint' }, snapshot.hint) : null),
            button('重新打开数据层', async () => {
              setStatusError('')
              try {
                await request('/retry', {})
                notify('ok', '数据层已重新打开')
              } catch (failure) {
                notify('error', `重新打开失败：${failure.message}`)
              }
              await refreshStatus()
            }, { kind: 'quiet' })) : null),
        h('div', { className: 'mz-tabs', role: 'tablist', 'aria-label': '记忆宫殿导航' },
          tabItems.map((item, index) => h('button', {
            key: item.id,
            id: `mz-tab-${item.id}`,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === item.id,
            'aria-controls': `mz-panel-${item.id}`,
            tabIndex: tab === item.id ? 0 : -1,
            className: tab === item.id ? 'mz-tab on' : 'mz-tab',
            onClick: () => setTab(item.id),
            onKeyDown: event => onTabKeyDown(event, index),
          }, item.label))),
        h('div', { className: 'mz-body', ref: bodyRef },
          h('div', {
            id: `mz-panel-${tab}`,
            role: 'tabpanel',
            'aria-labelledby': `mz-tab-${tab}`,
            tabIndex: 0,
            className: 'mz-stack',
          }, content)),
        h(Toast, { toast, onClose: closeToast }))
    }

    function Icon({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
        h('path', { d: 'M4 20V9l8-5 8 5v11' }),
        h('path', { d: 'M9 20v-6h6v6' }),
        h('path', { d: 'M8 9h8' }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'mempalace', inject: () => ({}) }, MempalacePanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'mempalace', order: 13, label: () => '记忆宫殿' }, Icon))
      },
    }
  },
})
