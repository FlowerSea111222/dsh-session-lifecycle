// Client half: a native menu on the Session row that either writes a handoff
// document, hands off and sweeps the Session away, or deletes it permanently,
// plus a settings section for the paths and defaults those actions use. Every
// surface is built from the app's own primitives so it follows the current
// appearance settings (theme, density, font size).
window.__ModuleLoader__.load({
  id: '@local/dsh-session-lifecycle',
  factory(require) {
    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    const { Button, IconTrashOutlineRegular, Modal } = primitives
    const h = React.createElement

    const API = '/dsh-session-lifecycle/api'
    const STYLE_ID = 'dssd-styles'
    const ICON_KEY = 'session.delete'

    /** Rows per page in the two settings lists. */
    const PAGE_SIZE = 8

    const MESSAGES = {
      en: {
        menuHandoff: 'Hand off and sweep away…',
        menuDelete: 'Delete session…',
        title: 'Finish this session?',
        desc: (vars) => '"' + vars.title + '" can hand its context to a new session. The stored transcript stays on disk unless you delete it.',
        modeSweep: 'Hand off, then sweep away',
        modeSweepDesc: 'Write the handoff document, then move the session out of the list. Restorable from settings.',
        modeKeep: 'Only write the handoff document',
        modeKeepDesc: 'Keep the session in the list and write the document next to it.',
        modeDelete: 'Delete permanently',
        modeDeleteDesc: 'Remove the session and its transcript from disk. This cannot be undone.',
        confirm: 'Continue',
        working: 'Working…',
        cancel: 'Cancel',
        close: 'Close',
        doneHandoff: 'Handoff document written',
        doneSwept: 'The session was swept out of the list. Restore it from Settings › Session lifecycle.',
        doneDelete: 'The session was removed from disk.',
        docPath: 'Document',
        stats: (vars) => vars.turns + ' turns · ' + vars.files + ' files · ' + vars.commands + ' commands',
        failed: (vars) => 'Failed: ' + vars.error,
        busy: 'This session still has running work. Stop it first, then try again.',
        locked: 'Another program is holding this session files. Try again, or restart DSH.',
        invalid: 'This session id is not valid, so nothing changed.',
        layout: 'This session files are not laid out the way the plugin expects, so nothing changed.',
        request: 'DSH could not read the request. Refresh the page and try again.',
        offline: 'DSH could not be reached. Check that it is still running, then try again.',
        current: 'This session is open in this window. Switch to another session first.',
        unknown: 'DSH could not tell whether this session is open in the main view. If it is, switch to another session first.',
        notArchived: 'That swept session is no longer in the archive index.',
        conflict: 'A session already exists at the restore path.',
        notMaterialized: 'This session has no stored transcript yet, so there is nothing to hand off.',
        settingsNav: 'Session lifecycle',
        settingsTitle: 'Session lifecycle',
        settingsDesc: 'Where handoff documents and swept sessions go, and how much context a handoff keeps.',
        handoffDir: 'Handoff folder',
        handoffDirHint: 'Leave empty for the default folder shown below.',
        archiveDir: 'Swept session folder',
        archiveDirHint: 'Leave empty for the default folder shown below.',
        sweepAfterHandoff: 'Sweep the session away right after a handoff',
        includeCommands: 'Include the commands the session ran',
        maxUserAsks: 'How many user messages to quote',
        autoWarn: 'Offer a handoff when the context gets large',
        autoWarnThreshold: 'Offer a handoff at this many tokens',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved',
        saveFailed: (vars) => 'Could not save: ' + vars.error,
        resolvedHandoff: 'Default handoff folder',
        resolvedArchive: 'Default swept folder',
        stateDir: 'Settings folder',
        recentHandoffs: 'Recent handoff documents',
        archivedSessions: 'Swept sessions',
        restore: 'Restore',
        purge: 'Delete for good',
        purgeDone: 'The cold copy is gone. The handoff document stays.',
        usage: 'About {tokens} tokens in this session (warn at {threshold}).',
        usageOver: 'Past the handoff threshold: hand off, then keep going in a fresh session.',
        restoring: 'Restoring…',
        restoreDone: 'Restored. Restart DSH or refresh the session list to see it again.',
        empty: 'Nothing here yet.',
        loadFailed: (vars) => 'Could not load settings: ' + vars.error,
        sweptBadge: 'swept',
        search: 'Search',
        searchPlaceholder: 'id, title or path…',
        prevPage: 'Previous',
        nextPage: 'Next',
        pageInfo: (vars) => vars.page + ' / ' + vars.pages,
        listCount: (vars) => vars.count + ' in total',
        noMatch: 'Nothing matches that search.',
      },
      zh: {
        menuHandoff: '交接并收走…',
        menuDelete: '删除会话…',
        title: '结束这个会话？',
        desc: (vars) => '可以把「' + vars.title + '」的上下文写成交接文档交给新会话；除非你选择删除，对话记录仍留在磁盘上。',
        modeSweep: '交接后收走',
        modeSweepDesc: '生成交接文档，然后把会话移出列表。可在设置里恢复。',
        modeKeep: '只生成交接文档',
        modeKeepDesc: '会话留在列表里，只在旁边写一份交接文档。',
        modeDelete: '永久删除',
        modeDeleteDesc: '把会话和对话记录从磁盘移除，不可撤销。',
        confirm: '继续',
        working: '处理中…',
        cancel: '取消',
        close: '关闭',
        doneHandoff: '交接文档已生成',
        doneSwept: '会话已收走，可在「设置 › 会话生命周期」里恢复。',
        doneDelete: '会话已从磁盘移除。',
        docPath: '文档',
        stats: (vars) => vars.turns + ' 轮 · ' + vars.files + ' 个文件 · ' + vars.commands + ' 条命令',
        failed: (vars) => '失败：' + vars.error,
        busy: '这个会话还有正在运行的工作，先停止再试。',
        locked: '有其他程序占用着这个会话的文件，请稍后重试或重启 DSH。',
        invalid: '会话标识无效，未做任何修改。',
        layout: '会话目录结构不符合预期，已中止操作。',
        request: 'DSH 未能读取这次请求，请刷新页面后重试。',
        offline: '无法连接 DSH，请确认它仍在运行后重试。',
        current: '这个会话正在当前窗口打开，请先切换到别的会话。',
        unknown: '暂时无法确认这个会话是否正在当前窗口打开；如果它正开着，请先切换。',
        notArchived: '这个收走的会话已不在归档索引里。',
        conflict: '恢复位置已经存在一个会话了。',
        notMaterialized: '这个会话还没有落盘的对话记录，没有可交接的内容。',
        settingsNav: '会话生命周期',
        settingsTitle: '会话生命周期',
        settingsDesc: '交接文档与收走会话存放的位置，以及交接保留多少上下文。',
        handoffDir: '交接文档目录',
        handoffDirHint: '留空则使用下方显示的默认目录。',
        archiveDir: '收走会话目录',
        archiveDirHint: '留空则使用下方显示的默认目录。',
        sweepAfterHandoff: '生成交接后立即收走会话',
        includeCommands: '保留会话执行过的命令',
        maxUserAsks: '引用多少条用户消息',
        autoWarn: '上下文变大时提示交接',
        autoWarnThreshold: '达到多少 token 时提示',
        save: '保存',
        saving: '正在保存…',
        saved: '已保存',
        saveFailed: (vars) => '保存失败：' + vars.error,
        resolvedHandoff: '默认交接目录',
        resolvedArchive: '默认收走目录',
        stateDir: '配置目录',
        recentHandoffs: '最近的交接文档',
        archivedSessions: '已收走的会话',
        restore: '恢复',
        purge: '彻底删除',
        purgeDone: '冷存储已删除，交接文档仍保留。',
        usage: '这个会话约 {tokens} tokens（阈值 {threshold}）。',
        usageOver: '已超过交接阈值：先交接，再开新会话继续。',
        restoring: '正在恢复…',
        restoreDone: '已恢复。重启 DSH 或刷新会话列表即可看到。',
        empty: '暂时还没有。',
        loadFailed: (vars) => '读取设置失败：' + vars.error,
        sweptBadge: '已收走',
        search: '搜索',
        searchPlaceholder: '会话 id、标题或路径…',
        prevPage: '上一页',
        nextPage: '下一页',
        pageInfo: (vars) => vars.page + ' / ' + vars.pages,
        listCount: (vars) => '共 ' + vars.count + ' 条',
        noMatch: '没有匹配的条目。',
      },
    }

    /**
     * Host error codes mapped to the message that explains them. Busy and locked
     * are different failures: the first needs the running work stopped, the
     * second only needs a moment.
     */
    const ERROR_MESSAGE_KEYS = {
      'session/busy': 'busy',
      'session/locked': 'locked',
      'session/invalid-id': 'invalid',
      'session/unexpected-layout': 'layout',
      'session/not-archived': 'notArchived',
      'session/conflict': 'conflict',
      'session/not-materialized': 'notMaterialized',
      'request/invalid-json': 'request',
      'request/method': 'request',
      'network/offline': 'offline',
    }

    /** Pick the dictionary from the document language. */
    function dictionary() {
      const tag = (typeof document === 'undefined' ? '' : document.documentElement.lang)
        || (typeof navigator === 'undefined' ? '' : navigator.language)
        || 'en'
      return String(tag).toLowerCase().startsWith('zh') ? MESSAGES.zh : MESSAGES.en
    }

    /** Read one message, formatting its variables. */
    function t(key, vars) {
      const entry = dictionary()[key]
      if (typeof entry === 'function') return entry(vars ?? {})
      if (vars && typeof entry === 'string') {
        return entry.replace(/\{(\w+)\}/g, (whole, name) => String(vars[name] ?? whole))
      }
      return entry ?? key
    }

    /** Turn a Host payload into the error the dialog renders. */
    function toError(payload, status) {
      const error = new Error((payload && payload.error) || 'HTTP ' + status)
      error.code = payload && payload.code
      return error
    }

    /** POST one lifecycle action. */
    async function post(action, body) {
      let response
      try {
        response = await fetch(new URL(API + action, document.baseURI), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        })
      } catch (cause) {
        const error = new Error(cause instanceof Error ? cause.message : String(cause))
        error.code = 'network/offline'
        throw error
      }
      let payload = null
      try {
        payload = await response.json()
      } catch {
        throw new Error('HTTP ' + response.status)
      }
      if (payload && payload.ok === true) return payload.data
      throw toError(payload, response.status)
    }

    /** GET one lifecycle resource. */
    async function get(action) {
      const response = await fetch(new URL(API + action, document.baseURI), { method: 'GET' })
      const payload = await response.json().catch(() => null)
      if (payload && payload.ok === true) return payload.data
      throw toError(payload, response.status)
    }

    /** Render a token count the way a person reads it: 12K, 1.2M. */
    function formatTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0'
      if (value < 1000) return String(Math.round(value))
      if (value < 1000000) return Math.round(value / 1000) + 'K'
      return (value / 1000000).toFixed(1) + 'M'
    }

    /** The message for one failure, preferring the code over the raw text. */
    function describe(reason) {
      const code = reason instanceof Error ? reason.code : undefined
      const key = code === undefined ? undefined : ERROR_MESSAGE_KEYS[code]
      if (key !== undefined) return t(key)
      return t('failed', { error: reason instanceof Error ? reason.message : String(reason) })
    }

    /** The dialog request shared between the menu action and the overlay seat. */
    let pending = null
    const listeners = new Set()

    function setPending(request) {
      pending = request
      for (const listener of [...listeners]) listener()
    }

    function usePending() {
      const [, rerender] = React.useReducer((value) => value + 1, 0)
      React.useEffect(() => {
        listeners.add(rerender)
        return () => { listeners.delete(rerender) }
      }, [])
      return pending
    }

    /** One stylesheet: the shared danger label, the status lines, the settings form. */
    function ensureStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = [
        '.dssd-danger:not(:disabled){color:var(--dsw-alias-state-error-primary,#ef7272)}',
        '.dssd-status,.dssd-error{font-size:inherit;margin-top:8px;line-height:1.6}',
        '.dssd-error{color:var(--dsw-alias-state-error-primary,#ef7272)}',
        '.dssd-modes{display:flex;flex-direction:column;gap:8px;margin-top:4px}',
        '.dssd-mode{display:flex;gap:10px;align-items:flex-start;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,#0000001a);border-radius:10px;cursor:pointer;line-height:1.5}',
        '.dssd-mode input{margin-top:3px}',
        '.dssd-mode-title{font-weight:600}',
        '.dssd-mode-desc{opacity:.75;font-size:.92em}',
        '.dssd-path{font-family:var(--dsw-alias-font-family-mono,monospace);font-size:.9em;word-break:break-all;opacity:.9}',
        '.dssd-section{display:flex;flex-direction:column;gap:14px;max-width:720px;padding:4px 0 24px}',
        '.dssd-group{display:flex;flex-direction:column;gap:8px;padding:14px;border:1px solid var(--dsw-alias-border-l2,#0000001a);border-radius:12px}',
        '.dssd-group-title{font-weight:600}',
        '.dssd-field{display:flex;flex-direction:column;gap:4px}',
        '.dssd-field-label{font-weight:500}',
        '.dssd-hint{opacity:.7;font-size:.9em;line-height:1.5}',
        '.dssd-input{padding:6px 8px;border:1px solid var(--dsw-alias-border-l2,#0000001a);border-radius:8px;background:transparent;color:inherit;font:inherit;width:100%}',
        '.dssd-check{display:flex;gap:8px;align-items:center;cursor:pointer}',
        '.dssd-list{display:flex;flex-direction:column;gap:8px}',
        '.dssd-item{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#0000001a);border-radius:10px}',
        '.dssd-item-main{display:flex;flex-direction:column;gap:2px;min-width:0}',
        '.dssd-badge{font-size:.8em;padding:1px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#0000001a);opacity:.8}',
        '.dssd-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      ].join('')
      document.head.appendChild(style)
    }

    /** The client context, kept for the Session list mutation after a sweep. */
    let hostCtx = null

    /**
     * Retention info for one Session, or undefined when the Client cannot answer.
     * The Client keeps a mainView reference only while a Session is the open
     * conversation, which is exactly the case a delete must not touch.
     */
    function retainInfoOf(sessionId) {
      try {
        const sessions = hostCtx === null ? undefined : hostCtx.get('sessions')
        if (sessions === undefined || sessions === null || typeof sessions.retainInfo !== 'function') return undefined
        return sessions.retainInfo(sessionId)
      } catch {
        return undefined
      }
    }

    /**
     * Whether the main conversation view holds this Session open.
     * @returns 'open' | 'closed' | 'unknown'.
     */
    function viewStateOf(sessionId) {
      const info = retainInfoOf(sessionId)
      if (info === undefined || info === null || typeof info.getSnapshot !== 'function') return 'unknown'
      const snapshot = info.getSnapshot()
      if (!snapshot) return 'unknown'
      return ((snapshot.retainedBy && snapshot.retainedBy.mainView) || 0) > 0 ? 'open' : 'closed'
    }

    /**
     * Drop one row from the Session list without waiting for a Host round trip.
     *
     * The directory is already gone, but the Host keeps the Session live in its
     * registry until a restart, so a plain refresh() merges the row back and the
     * delete looks like it did nothing. The explicit "removed" mutation is what
     * the list actually honours; refresh() is only the fallback.
     */
    function forgetRow(sessionId) {
      try {
        const sessions = hostCtx === null ? undefined : hostCtx.get('sessions')
        if (sessions === undefined || sessions === null) return
        if (typeof sessions.handleSessionRemoved === 'function') {
          sessions.handleSessionRemoved(sessionId)
        } else if (typeof sessions.refresh === 'function') {
          sessions.refresh()
        }
      } catch {
        // Non-fatal: the next list refresh reconciles the row.
      }
    }

    /** The open dialog for the current request; nothing while none is pending. */
    function LifecycleDialog() {
      const request = usePending()
      if (request === null) return null
      return h(LifecycleForm, { key: request.sessionId + ':' + request.mode, request })
    }

    /** One request's dialog: busy, error and result state die with it. */
    function LifecycleForm({ request }) {
      const [mode, setMode] = React.useState(request.mode)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(
        request.view === 'open' ? t('current') : request.view === 'unknown' ? t('unknown') : null,
      )
      const [result, setResult] = React.useState(null)
      const [usage, setUsage] = React.useState(null)

      // The size warning is read once per dialog: the Host measures the stored
      // transcript, and the threshold plus the autoWarn switch decide whether it
      // is shown at all.
      React.useEffect(() => {
        let alive = true
        get('/usage?sessionId=' + encodeURIComponent(request.sessionId))
          .then((data) => { if (alive) setUsage(data) })
          .catch(() => {})
        return () => { alive = false }
      }, [request.sessionId])

      const close = () => {
        if (busy) return
        setPending(null)
      }

      const confirm = () => {
        // The window may have navigated to this Session while the dialog was open.
        if (mode === 'delete' && viewStateOf(request.sessionId) === 'open') {
          setError(t('current'))
          return
        }
        setBusy(true)
        setError(null)
        const call = mode === 'delete'
          ? post('/delete', { sessionId: request.sessionId }).then((data) => ({ kind: 'delete', data }))
          : post('/handoff', { sessionId: request.sessionId, sweep: mode === 'sweep' })
            .then((data) => ({ kind: 'handoff', data }))
        call.then((outcome) => {
          setBusy(false)
          setResult(outcome)
          const swept = outcome.kind === 'delete'
            || (outcome.data && outcome.data.swept && outcome.data.swept.swept === true)
          if (swept) forgetRow(request.sessionId)
        }).catch((reason) => {
          setBusy(false)
          setError(describe(reason))
        })
      }

      const modes = [
        { id: 'sweep', label: t('modeSweep'), desc: t('modeSweepDesc') },
        { id: 'keep', label: t('modeKeep'), desc: t('modeKeepDesc') },
        { id: 'delete', label: t('modeDelete'), desc: t('modeDeleteDesc') },
      ]

      const footer = result !== null
        ? h(Button, { variant: 'outline', onClick: close }, t('close'))
        : h(
          React.Fragment,
          null,
          h(Button, { variant: 'outline', disabled: busy, onClick: close }, t('cancel')),
          h(Button, {
            variant: mode === 'delete' ? 'outline' : 'primary',
            className: mode === 'delete' ? 'dssd-danger' : undefined,
            disabled: busy || (mode === 'delete' && request.view === 'open'),
            onClick: confirm,
          }, busy ? t('working') : t('confirm')),
        )

      const body = result !== null
        ? h(
          'div',
          { className: 'dssd-status', role: 'status' },
          h('div', null, result.kind === 'delete' ? t('doneDelete') : t('doneHandoff')),
          result.kind === 'handoff' && result.data.docPath !== undefined
            ? h('div', { className: 'dssd-path' }, result.data.docPath)
            : null,
          result.kind === 'handoff' && result.data.stats !== undefined
            ? h('div', { className: 'dssd-hint' }, t('stats', result.data.stats))
            : null,
          result.kind === 'handoff' && result.data.swept && result.data.swept.swept === true
            ? h('div', { className: 'dssd-hint' }, t('doneSwept'))
            : null,
        )
        : h(
          React.Fragment,
          null,
          usage !== null && usage.over === true
            ? h('div', { className: usage.warn === true ? 'dssd-error' : 'dssd-hint', role: 'status' },
              t('usage', { tokens: formatTokens(usage.tokens), threshold: formatTokens(usage.threshold) }),
              usage.warn === true ? h('div', null, t('usageOver')) : null)
            : null,
          h('div', { className: 'dssd-modes' }, modes.map((option) => h(
            'label',
            { key: option.id, className: 'dssd-mode' },
            h('input', {
              type: 'radio',
              name: 'dssd-mode',
              checked: mode === option.id,
              disabled: busy,
              onChange: () => { setMode(option.id) },
            }),
            h(
              'span',
              null,
              h('div', { className: 'dssd-mode-title' }, option.label),
              h('div', { className: 'dssd-mode-desc' }, option.desc),
            ),
          ))),
          error !== null ? h('div', { className: 'dssd-error', role: 'alert' }, error) : null,
          busy ? h('div', { className: 'dssd-status', role: 'status' }, t('working')) : null,
        )

      return h(
        Modal,
        {
          open: true,
          onClose: close,
          closeLabel: t('close'),
          title: t('title'),
          description: t('desc', { title: request.displayTitle || request.sessionId }),
          footer,
        },
        body,
      )
    }

    /** One labelled text field. */
    function TextField({ label, hint, value, placeholder, onChange, disabled }) {
      return h(
        'label',
        { className: 'dssd-field' },
        h('span', { className: 'dssd-field-label' }, label),
        h('input', {
          className: 'dssd-input',
          type: 'text',
          value,
          placeholder,
          disabled,
          onChange: (event) => onChange(event.target.value),
        }),
        hint ? h('span', { className: 'dssd-hint' }, hint) : null,
      )
    }

    /** One labelled checkbox row. */
    function CheckField({ label, checked, onChange, disabled }) {
      return h(
        'label',
        { className: 'dssd-check' },
        h('input', {
          type: 'checkbox',
          checked,
          disabled,
          onChange: (event) => onChange(event.target.checked),
        }),
        h('span', null, label),
      )
    }

    /** One labelled number field. */
    function NumberField({ label, hint, value, onChange, disabled, min, max, step }) {
      return h(
        'label',
        { className: 'dssd-field' },
        h('span', { className: 'dssd-field-label' }, label),
        h('input', {
          className: 'dssd-input',
          type: 'number',
          value,
          min,
          max,
          step,
          disabled,
          onChange: (event) => onChange(Number(event.target.value)),
        }),
        hint ? h('span', { className: 'dssd-hint' }, hint) : null,
      )
    }

    /** The settings section: paths, defaults, and the two indexes. */
    function SettingsSection() {
      const [loaded, setLoaded] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [handoffs, setHandoffs] = React.useState([])
      const [archive, setArchive] = React.useState([])
      const [status, setStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [purgeAsk, setPurgeAsk] = React.useState(null)
      const [handoffQuery, setHandoffQuery] = React.useState('')
      const [handoffPage, setHandoffPage] = React.useState(0)
      const [archiveQuery, setArchiveQuery] = React.useState('')
      const [archivePage, setArchivePage] = React.useState(0)

      const reload = React.useCallback(() => {
        Promise.all([get('/settings'), get('/handoffs'), get('/archive')])
          .then(([payload, handoffData, archiveData]) => {
            setLoaded(payload)
            setDraft(payload.settings)
            setHandoffs(handoffData.entries ?? [])
            setArchive(archiveData.entries ?? [])
          })
          .catch((reason) => { setStatus({ kind: 'error', text: t('loadFailed', { error: reason.message }) }) })
      }, [])

      React.useEffect(() => { reload() }, [reload])

      if (loaded === null || draft === null) {
        return h('div', { className: 'dssd-section' }, h('div', { className: 'dssd-hint' }, t('working')))
      }

      const patch = (key, value) => { setDraft({ ...draft, [key]: value }) }

      const save = () => {
        setBusy(true)
        setStatus(null)
        post('/settings', draft)
          .then((payload) => {
            setBusy(false)
            setLoaded({ ...loaded, settings: payload.settings })
            setDraft(payload.settings)
            setStatus({ kind: 'ok', text: t('saved') })
          })
          .catch((reason) => {
            setBusy(false)
            setStatus({ kind: 'error', text: t('saveFailed', { error: reason.message }) })
          })
      }

      const purge = (sessionId) => {
        setBusy(true)
        setStatus(null)
        post('/purge', { sessionId })
          .then(() => {
            setBusy(false)
            setPurgeAsk(null)
            setStatus({ kind: 'ok', text: t('purgeDone') })
            reload()
          })
          .catch((reason) => {
            setBusy(false)
            setStatus({ kind: 'error', text: describe(reason) })
          })
      }

      const restore = (sessionId) => {
        setBusy(true)
        setStatus(null)
        post('/restore', { sessionId })
          .then(() => {
            setBusy(false)
            setStatus({ kind: 'ok', text: t('restoreDone') })
            reload()
          })
          .catch((reason) => {
            setBusy(false)
            setStatus({ kind: 'error', text: describe(reason) })
          })
      }

      const fmtSize = (bytes) => {
        if (typeof bytes !== 'number' || bytes <= 0) return ''
        if (bytes < 1024) return bytes + ' B'
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
      }

      /** Newest first, optionally narrowed by a case-insensitive substring. */
      const filterEntries = (entries, query, keys) => {
        const ordered = entries.slice().reverse()
        const needle = String(query ?? '').trim().toLowerCase()
        if (needle.length === 0) return ordered
        return ordered.filter((entry) => keys.some((key) => String(entry?.[key] ?? '').toLowerCase().includes(needle)))
      }

      /** One list with its own search box and pager. */
      const renderList = (config) => {
        const filtered = filterEntries(config.entries, config.query, config.keys)
        const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
        const at = Math.min(config.page, pages - 1)
        const visible = filtered.slice(at * PAGE_SIZE, at * PAGE_SIZE + PAGE_SIZE)
        return h(
          'div',
          { className: 'dssd-group' },
          h('div', { className: 'dssd-group-title' }, config.title),
          config.entries.length === 0
            ? h('div', { className: 'dssd-hint' }, config.empty)
            : h(
              React.Fragment,
              null,
              h(TextField, {
                label: t('search'),
                placeholder: t('searchPlaceholder'),
                value: config.query,
                onChange: (value) => { config.setQuery(value); config.setPage(0) },
              }),
              visible.length === 0
                ? h('div', { className: 'dssd-hint' }, t('noMatch'))
                : h('div', { className: 'dssd-list' }, visible.map(config.render)),
              pages > 1
                ? h('div', { className: 'dssd-actions' },
                  h(Button, { variant: 'outline', disabled: at <= 0, onClick: () => config.setPage(at - 1) }, t('prevPage')),
                  h('span', { className: 'dssd-hint' }, t('pageInfo', { page: at + 1, pages })),
                  h(Button, { variant: 'outline', disabled: at >= pages - 1, onClick: () => config.setPage(at + 1) }, t('nextPage')))
                : h('div', { className: 'dssd-hint' }, t('listCount', { count: filtered.length })),
            ),
        )
      }

      return h(
        'div',
        { className: 'dssd-section' },
        h('div', null,
          h('div', { className: 'dssd-group-title' }, t('settingsTitle')),
          h('div', { className: 'dssd-hint' }, t('settingsDesc'))),

        h('div', { className: 'dssd-group' },
          h('div', { className: 'dssd-group-title' }, t('settingsNav')),
          h(TextField, {
            label: t('handoffDir'),
            hint: t('handoffDirHint') + ' ' + loaded.resolved.handoffDir,
            value: draft.handoffDir,
            disabled: busy,
            onChange: (value) => patch('handoffDir', value),
          }),
          h(TextField, {
            label: t('archiveDir'),
            hint: t('archiveDirHint') + ' ' + loaded.resolved.archiveDir,
            value: draft.archiveDir,
            disabled: busy,
            onChange: (value) => patch('archiveDir', value),
          }),
          h(CheckField, {
            label: t('sweepAfterHandoff'),
            checked: draft.sweepAfterHandoff,
            disabled: busy,
            onChange: (value) => patch('sweepAfterHandoff', value),
          }),
          h(CheckField, {
            label: t('includeCommands'),
            checked: draft.includeCommands,
            disabled: busy,
            onChange: (value) => patch('includeCommands', value),
          }),
          h(NumberField, {
            label: t('maxUserAsks'),
            value: draft.maxUserAsks,
            min: 1,
            max: 30,
            step: 1,
            disabled: busy,
            onChange: (value) => patch('maxUserAsks', value),
          }),
          h(CheckField, {
            label: t('autoWarn'),
            checked: draft.autoWarn,
            disabled: busy,
            onChange: (value) => patch('autoWarn', value),
          }),
          h(NumberField, {
            label: t('autoWarnThreshold'),
            value: draft.autoWarnThreshold,
            min: 5000,
            max: 900000,
            step: 1000,
            disabled: busy,
            onChange: (value) => patch('autoWarnThreshold', value),
          }),
          h('div', { className: 'dssd-hint' }, t('stateDir') + ': ' + loaded.resolved.stateDir),
          h('div', { className: 'dssd-actions' },
            h(Button, { variant: 'primary', disabled: busy, onClick: save }, busy ? t('saving') : t('save')),
            status !== null
              ? h('span', { className: status.kind === 'error' ? 'dssd-error' : 'dssd-hint', role: 'status' }, status.text)
              : null),
        ),

        renderList({
          title: t('recentHandoffs'),
          entries: handoffs,
          query: handoffQuery,
          setQuery: setHandoffQuery,
          page: handoffPage,
          setPage: setHandoffPage,
          keys: ['sessionId', 'title', 'docPath', 'createdAt'],
          empty: t('empty'),
          render: (entry) => h(
            'div',
            { key: entry.sessionId + entry.createdAt, className: 'dssd-item' },
            h('div', { className: 'dssd-item-main' },
              h('div', null, entry.title || entry.sessionId),
              h('div', { className: 'dssd-path' }, entry.docPath),
              h('div', { className: 'dssd-hint' }, entry.createdAt)),
            entry.swept ? h('span', { className: 'dssd-badge' }, t('sweptBadge')) : null,
          ),
        }),

        renderList({
          title: t('archivedSessions'),
          entries: archive,
          query: archiveQuery,
          setQuery: setArchiveQuery,
          page: archivePage,
          setPage: setArchivePage,
          keys: ['sessionId', 'archivePath', 'originalDir', 'sweptAt'],
          empty: t('empty'),
          render: (entry) => h(
            'div',
            { key: entry.sessionId + entry.sweptAt, className: 'dssd-item' },
            h('div', { className: 'dssd-item-main' },
              h('div', null, entry.sessionId),
              h('div', { className: 'dssd-path' }, entry.archivePath),
              h('div', { className: 'dssd-hint' }, entry.sweptAt + ' · ' + fmtSize(entry.bytes))),
            h('div', { className: 'dssd-actions' },
              h(Button, { variant: 'outline', disabled: busy, onClick: () => restore(entry.sessionId) },
                busy ? t('restoring') : t('restore')),
              purgeAsk === entry.sessionId
                ? h(React.Fragment, null,
                  h(Button, { variant: 'outline', disabled: busy, onClick: () => setPurgeAsk(null) }, t('cancel')),
                  h(Button, {
                    variant: 'outline',
                    className: 'dssd-danger',
                    disabled: busy,
                    onClick: () => purge(entry.sessionId),
                  }, t('purge')))
                : h(Button, {
                  variant: 'outline',
                  className: 'dssd-danger',
                  disabled: busy,
                  onClick: () => setPurgeAsk(entry.sessionId),
                }, t('purge'))),
          ),
        }),
      )
    }

    /** Register the Session row menu, the dialog, and the settings section. */
    function apply(ctx) {
      hostCtx = ctx
      ensureStyles()

      /** Cordis exposes effect() for disposers; a bare call keeps other hosts working. */
      const track = (register, label) => (typeof ctx.effect === 'function'
        ? ctx.effect(register, label)
        : register())

      const menus = ctx.contextMenus ?? (typeof ctx.get === 'function' ? ctx.get('contextMenus') : undefined)
      const hasIcon = typeof IconTrashOutlineRegular === 'function'
      if (hasIcon) {
        // The menu renders icon.key through the contextMenu.icon slot, so the key
        // has to be registered here; the component is the app's own outline trash
        // icon, the same family as the built-in items.
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: ICON_KEY,
        }, IconTrashOutlineRegular))
      }
      if (menus !== undefined && menus !== null && typeof menus.register === 'function') {
        track(() => menus.register({
          id: 'session.lifecycle',
          target: 'session',
          order: 550,
          observe: () => [],
          resolve: (target) => [
            {
              id: 'handoff',
              label: t('menuHandoff'),
              order: -10,
              run: () => {
                setPending({
                  sessionId: target.sessionId,
                  displayTitle: target.displayTitle,
                  mode: 'sweep',
                  view: viewStateOf(target.sessionId),
                })
              },
            },
            {
              id: 'delete',
              label: t('menuDelete'),
              ...hasIcon ? { icon: { key: ICON_KEY } } : {},
              danger: true,
              separatorBefore: true,
              run: () => {
                setPending({
                  sessionId: target.sessionId,
                  displayTitle: target.displayTitle,
                  mode: 'delete',
                  view: viewStateOf(target.sessionId),
                })
              },
            },
          ],
        }), 'session-lifecycle: session menu')
      } else {
        console.warn('dsh-session-lifecycle: the Session menu service is unavailable, the menu items were not added')
      }

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-lifecycle.dialog',
      }, LifecycleDialog))

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'session-lifecycle',
        order: 30,
        label: () => t('settingsNav'),
      }, SettingsSection))
    }

    return {
      inject: ['slots', 'contextMenus'],
      apply,
    }
  },
})