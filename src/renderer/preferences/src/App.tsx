import { ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import useMeasure from 'react-use-measure'
import { useShallow } from 'zustand/react/shallow'
import type { SpotilocalCurrent } from '@shared/types/state'
import { DEFAULT_TEXT_FORMAT, formatTrackText, TEXT_FORMAT_TOKENS } from '@shared/utils'
import { useRemoteApplicationStore } from './useReadApplicationState'

const SAMPLE_PREVIEW_TRACK: SpotilocalCurrent = {
  type: 'track',
  uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
  name: 'Never Gonna Give You Up',
  durationMs: 213_000,
  isLocal: false,
  isExplicit: false,
  canvas: null,
  images: null,
  album: {
    uri: 'spotify:album:6eUW0wxWtzkFdaEFsTJto6',
    name: 'Whenever You Need Somebody',
    images: null
  },
  artists: [{ uri: 'spotify:artist:0gxyHStUsqpMadRV0Di1Qt', name: 'Rick Astley' }],
  uid: null,
  source: 'context',
  playbackId: null
}

const Icon = ({ children }: { children: ReactNode }) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
)

const CopyIcon = () => (
  <Icon>
    <rect x="9" y="9" width="13" height="13" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </Icon>
)

const CheckIcon = () => (
  <Icon>
    <polyline points="20 6 9 17 4 12" />
  </Icon>
)

const TrashIcon = () => (
  <Icon>
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
  </Icon>
)

const FolderIcon = () => (
  <Icon>
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  </Icon>
)

const TerminalIcon = () => (
  <Icon>
    <polyline points="4 17 10 11 4 5" />
    <line x1="12" y1="19" x2="20" y2="19" />
  </Icon>
)

const DownloadIcon = () => (
  <Icon>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </Icon>
)

const LogOutIcon = () => (
  <Icon>
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
    <polyline points="16 17 21 12 16 7" />
    <line x1="21" y1="12" x2="9" y2="12" />
  </Icon>
)

const LogInIcon = () => (
  <Icon>
    <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
    <polyline points="10 17 15 12 10 7" />
    <line x1="15" y1="12" x2="3" y2="12" />
  </Icon>
)

const PowerIcon = () => (
  <Icon>
    <path d="M18.36 6.64a9 9 0 1 1-12.73 0" />
    <line x1="12" y1="2" x2="12" y2="12" />
  </Icon>
)

const PortIcon = () => (
  <Icon>
    <line x1="4" y1="9" x2="20" y2="9" />
    <line x1="4" y1="15" x2="20" y2="15" />
    <line x1="10" y1="3" x2="8" y2="21" />
    <line x1="16" y1="3" x2="14" y2="21" />
  </Icon>
)

const FileTextIcon = () => (
  <Icon>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
    <line x1="16" y1="13" x2="8" y2="13" />
    <line x1="16" y1="17" x2="8" y2="17" />
  </Icon>
)

const GlobeIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="10" />
    <line x1="2" y1="12" x2="22" y2="12" />
    <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
  </Icon>
)

const RefreshIcon = () => (
  <Icon>
    <polyline points="23 4 23 10 17 10" />
    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
  </Icon>
)

const AlertIcon = () => (
  <Icon>
    <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
    <line x1="12" y1="9" x2="12" y2="13" />
    <line x1="12" y1="17" x2="12.01" y2="17" />
  </Icon>
)

const ChevronRightIcon = ({ open }: { open: boolean }) => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className={'disclosure-chevron' + (open ? ' open' : '')}
  >
    <polyline points="9 18 15 12 9 6" />
  </svg>
)

const CopyButton = ({
  children,
  copyText,
  disabled
}: {
  children: ReactNode
  copyText: string
  disabled?: boolean
}) => {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (copied) {
      const timer = setTimeout(() => {
        setCopied(false)
      }, 2000)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [copied])
  return (
    <button
      type="button"
      disabled={disabled}
      className={'item action' + (copied ? ' copied' : '')}
      onClick={() => {
        if (disabled) {
          return
        }
        void navigator.clipboard
          .writeText(copyText)
          .then(() => setCopied(true))
          .catch(() => {})
      }}
    >
      <div className="icon">{copied ? <CheckIcon /> : <CopyIcon />}</div>
      <div className="text">{copied ? 'Copied URL' : children}</div>
    </button>
  )
}

const ToggleRow = ({
  label,
  right,
  title,
  checked,
  disabled,
  onToggle,
  buttonRef
}: {
  label: string
  right?: string
  title?: string
  checked: boolean | undefined
  disabled?: boolean
  onToggle: () => void
  buttonRef?: React.Ref<HTMLButtonElement>
}) => (
  <button
    ref={buttonRef}
    type="button"
    role="switch"
    aria-checked={Boolean(checked)}
    disabled={disabled}
    title={title}
    className="item"
    onClick={onToggle}
  >
    <div className="icon">
      {typeof checked !== 'undefined' ? (
        <span className={'switch' + (checked ? ' on' : '')} aria-hidden="true">
          <span className="switch-thumb" />
        </span>
      ) : null}
    </div>
    <div className="text">{label}</div>
    {right ? <div className="right">{right}</div> : null}
  </button>
)

const DeleteHistoryButton = () => (
  <button
    type="button"
    className="item action danger"
    title="Permanently deletes all saved playback history and clears session recent tracks"
    onClick={() => {
      window.electron.ipcRenderer.send('clear-history')
    }}
  >
    <div className="icon">
      <TrashIcon />
    </div>
    <div className="text">Delete all history</div>
  </button>
)

const MAX_TEXT_FORMAT_LENGTH = 500

const TextFormatEditor = ({
  value,
  current
}: {
  value: string
  current: SpotilocalCurrent | null | undefined
}) => {
  const [draft, setDraft] = useState(value)
  const inputRef = useRef<HTMLInputElement>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const skipBlurCommitRef = useRef(false)
  const lastCommittedRef = useRef(value)

  useEffect(() => {
    lastCommittedRef.current = value
    // Avoid overwriting active user typing when an earlier debounced IPC echo arrives.
    if (document.activeElement !== inputRef.current) {
      setDraft(value)
    }
  }, [value])

  useEffect(() => {
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current)
      }
    }
  }, [])

  const commit = (next: string, force = false) => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    const normalized = next.length > 0 ? next : DEFAULT_TEXT_FORMAT
    if (force || normalized !== lastCommittedRef.current) {
      lastCommittedRef.current = normalized
      window.electron.ipcRenderer.send('set-user-settings', {
        textFormat: normalized
      })
    }
  }

  const scheduleCommit = (next: string) => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    // Defer empty-input default fallback until blur/Enter so clearing the box doesn't refill mid-edit.
    if (!next) {
      return
    }
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null
      commit(next)
    }, 250)
  }

  const insertToken = (token: string) => {
    const input = inputRef.current
    const start = input?.selectionStart ?? draft.length
    const end = input?.selectionEnd ?? draft.length
    const next = draft.slice(0, start) + token + draft.slice(end)
    if (next.length > MAX_TEXT_FORMAT_LENGTH) {
      return
    }
    setDraft(next)
    commit(next)
    requestAnimationFrame(() => {
      if (inputRef.current) {
        const caret = start + token.length
        inputRef.current.focus()
        inputRef.current.setSelectionRange(caret, caret)
      }
    })
  }

  const previewSource =
    current && current.type !== 'ad' && current.name ? current : SAMPLE_PREVIEW_TRACK
  const preview = formatTrackText(draft, previewSource, '\n')
  const isCustom = draft !== DEFAULT_TEXT_FORMAT

  return (
    <div className="format-editor">
      <div className="format-header">
        <label htmlFor="spotilocal-text-format">Spotilocal.txt format</label>
        {isCustom ? (
          <button
            type="button"
            className="format-reset"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setDraft(DEFAULT_TEXT_FORMAT)
              commit(DEFAULT_TEXT_FORMAT, true)
              requestAnimationFrame(() => {
                inputRef.current?.focus()
              })
            }}
          >
            Reset
          </button>
        ) : null}
      </div>
      <input
        id="spotilocal-text-format"
        ref={inputRef}
        type="text"
        className="format-input"
        value={draft}
        placeholder={DEFAULT_TEXT_FORMAT}
        maxLength={MAX_TEXT_FORMAT_LENGTH}
        aria-describedby="spotilocal-text-format-preview"
        onChange={(e) => {
          const next = e.target.value
          setDraft(next)
          scheduleCommit(next)
        }}
        onBlur={() => {
          if (skipBlurCommitRef.current) {
            skipBlurCommitRef.current = false
            return
          }
          if (!draft) {
            setDraft(DEFAULT_TEXT_FORMAT)
          }
          commit(draft)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            e.stopPropagation()
            if (!draft) {
              setDraft(DEFAULT_TEXT_FORMAT)
            }
            commit(draft)
            skipBlurCommitRef.current = true
            ;(e.target as HTMLInputElement).blur()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            if (debounceRef.current) {
              clearTimeout(debounceRef.current)
              debounceRef.current = null
            }
            skipBlurCommitRef.current = true
            setDraft(value)
            ;(e.target as HTMLInputElement).blur()
          }
        }}
      />
      <div className="format-chips" role="group" aria-label="Insert format tokens">
        {TEXT_FORMAT_TOKENS.map(({ label, token, ariaLabel }) => (
          <button
            key={token}
            type="button"
            className="format-chip"
            title={`Insert ${token}`}
            aria-label={ariaLabel}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => insertToken(token)}
          >
            +{label}
          </button>
        ))}
      </div>
      <div
        id="spotilocal-text-format-preview"
        className="format-preview"
        aria-label="Format preview"
        title={preview}
      >
        {preview}
      </div>
    </div>
  )
}

export const App = ({ initialAdvancedOpen = false }: { initialAdvancedOpen?: boolean } = {}) => {
  const [headerRef, headerBounds] = useMeasure()
  const [bodyRef, bodyBounds] = useMeasure()
  const [footerRef, footerBounds] = useMeasure()
  const rootRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const coverArtToggleRef = useRef<HTMLButtonElement>(null)
  const skipPortBlurCommitRef = useRef(false)
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedOpen)
  const [devResizeEnabled, setDevResizeEnabled] = useState(false)
  const [scrollShadow, setScrollShadow] = useState({ top: false, bottom: false })
  const lastSizeRef = useRef({ w: 0, h: 0 })
  const devHeightOverrideRef = useRef<number | null>(null)
  const dragStateRef = useRef<{ startY: number; startHeight: number } | null>(null)
  const lastCoverArtRef = useRef({ small: false, medium: true, large: false })

  const {
    isUpdateAvailable,
    isUpdateDownloaded,
    hasStableRelease,
    isLoggedIn,
    canRunOnStartup,
    hasHistoryFiles,
    current,
    emptyFilesWhenPaused,
    saveTextFiles,
    textFormat,
    saveSmallImage,
    saveMediumImage,
    saveLargeImage,
    enableWebWidget,
    webWidgetPort,
    webWidgetPortError,
    allowExtraMetadata,
    allowPlaybackControl,
    allowSearch,
    enableHistory,
    runOnStartup,
    receiveBetaUpdates,
    isDevMode,
    settingsWindowMode,
    dev_showSpotifyPlayer,
    dev_windowedMode
  } = useRemoteApplicationStore(
    useShallow((state) => ({
      isUpdateAvailable: state?.isUpdateAvailable,
      isUpdateDownloaded: state?.isUpdateDownloaded,
      hasStableRelease: state?.hasStableRelease,
      isLoggedIn: state?.isLoggedIn,
      canRunOnStartup: state?.canRunOnStartup,
      hasHistoryFiles: state?.hasHistoryFiles,
      current: state?.current,
      emptyFilesWhenPaused: state?.userSettings.emptyFilesWhenPaused,
      saveTextFiles: state?.userSettings.saveTextFiles,
      textFormat: state?.userSettings.textFormat,
      saveSmallImage: state?.userSettings.saveSmallImage,
      saveMediumImage: state?.userSettings.saveMediumImage,
      saveLargeImage: state?.userSettings.saveLargeImage,
      enableWebWidget: state?.userSettings.enableWebWidget,
      webWidgetPort: state?.userSettings.webWidgetPort,
      webWidgetPortError: state?.webWidgetPortError,
      allowExtraMetadata: state?.userSettings.allowExtraMetadata,
      allowPlaybackControl: state?.userSettings.allowPlaybackControl,
      allowSearch: state?.userSettings.allowSearch,
      enableHistory: state?.userSettings.enableHistory,
      runOnStartup: state?.userSettings.runOnStartup,
      receiveBetaUpdates: state?.userSettings.receiveBetaUpdates,
      isDevMode: state?.isDevMode,
      settingsWindowMode: state?.settingsWindowMode,
      dev_showSpotifyPlayer: state?.userSettings.dev_showSpotifyPlayer,
      dev_windowedMode: state?.userSettings.dev_windowedMode
    }))
  )

  const resolvedWindowMode = settingsWindowMode ?? 'popover'
  const isWindowed = resolvedWindowMode === 'windowed'
  const isWindowedRef = useRef(isWindowed)
  isWindowedRef.current = isWindowed

  const hasCoverArt = Boolean(saveSmallImage || saveMediumImage || saveLargeImage)
  const isBetaBuild = __VERSION__.includes('-')
  const canToggleBeta = !isBetaBuild || Boolean(hasStableRelease)
  const isBetaChannelChecked = isBetaBuild
    ? !hasStableRelease || receiveBetaUpdates !== false
    : receiveBetaUpdates === true

  useEffect(() => {
    if (saveSmallImage || saveMediumImage || saveLargeImage) {
      lastCoverArtRef.current = {
        small: Boolean(saveSmallImage),
        medium: Boolean(saveMediumImage),
        large: Boolean(saveLargeImage)
      }
    }
  }, [saveSmallImage, saveMediumImage, saveLargeImage])

  useEffect(() => {
    if (enableWebWidget === false) {
      setAdvancedOpen(false)
    }
  }, [enableWebWidget])

  const [portDraft, setPortDraft] = useState('')
  const portInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (document.activeElement !== portInputRef.current) {
      setPortDraft(webWidgetPort && webWidgetPort > 0 ? String(webWidgetPort) : '')
    }
  }, [webWidgetPort])

  const commitPortDraft = () => {
    const trimmed = portDraft.trim()
    if (!trimmed) {
      setPortDraft(webWidgetPort && webWidgetPort > 0 ? String(webWidgetPort) : '')
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      setPortDraft(webWidgetPort && webWidgetPort > 0 ? String(webWidgetPort) : '')
      return
    }
    setPortDraft(String(parsed))
    if (parsed !== webWidgetPort) {
      window.electron.ipcRenderer.send('set-user-settings', {
        webWidgetPort: parsed
      })
    }
  }

  const showDevGrip = Boolean(isDevMode && devResizeEnabled && !isWindowed)

  useEffect(() => {
    devHeightOverrideRef.current = null
    lastSizeRef.current = { w: 0, h: 0 }
  }, [isWindowed])

  const computeNaturalHeight = () => {
    // Popover: 2px outer padding (top+bottom) + 2x2px flex gaps = 8px.
    // Windowed: 10px outer padding (top+bottom) + 1x6px flex gap = 26px.
    const devGripExtra = showDevGrip ? 12 : 0
    const chromeExtra = isWindowed ? 26 : 8
    const headerHeight = isWindowed ? 0 : headerBounds.height
    return Math.ceil(
      headerHeight + bodyBounds.height + footerBounds.height + chromeExtra + devGripExtra
    )
  }

  const updateScrollShadow = () => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    const top = el.scrollTop > 1
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 1
    setScrollShadow((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
  }

  useLayoutEffect(() => {
    if (devHeightOverrideRef.current !== null) {
      return
    }
    const w = isWindowed ? 320 : 268
    const h = computeNaturalHeight()
    if (
      (isWindowed || headerBounds.height > 0) &&
      bodyBounds.height > 0 &&
      footerBounds.height > 0 &&
      (lastSizeRef.current.w !== w || lastSizeRef.current.h !== h)
    ) {
      lastSizeRef.current = { w, h }
      window.electron.ipcRenderer.send('resize-settings', w, h)
    }
  }, [headerBounds.height, bodyBounds.height, footerBounds.height, showDevGrip, isWindowed])

  useEffect(() => {
    updateScrollShadow()
    const onResize = () => updateScrollShadow()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [headerBounds.height, bodyBounds.height, footerBounds.height, showDevGrip])

  useEffect(() => {
    let lastPointerDownAt = 0
    let suppressInitialFocusUntil = 0

    const setKeyboardNav = (enabled: boolean) => {
      const root = rootRef.current
      if (!root) {
        return
      }
      if (enabled) {
        root.dataset.keyboardNav = 'true'
      } else {
        delete root.dataset.keyboardNav
      }
    }

    const clearActiveFocus = () => {
      setKeyboardNav(false)
      const active = document.activeElement as HTMLElement | null
      if (active && active !== document.body) {
        active.blur()
      }
    }

    const armInitialFocusSuppression = () => {
      suppressInitialFocusUntil = Date.now() + 250
      clearActiveFocus()
    }

    const onPointerDown = () => {
      lastPointerDownAt = Date.now()
      suppressInitialFocusUntil = 0
      setKeyboardNav(false)
    }

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null
      if (!target || target.tagName !== 'BUTTON') {
        return
      }
      // Only suppress Chromium/Electron's unsolicited initial focus on the first button during
      // the brief post-open/post-show window, so screen readers and Enter/Space focus restore work.
      if (Date.now() > suppressInitialFocusUntil) {
        return
      }
      const isKeyboardNav = rootRef.current?.dataset.keyboardNav === 'true'
      const isPointerFocus = Date.now() - lastPointerDownAt < 250
      if (!isKeyboardNav && !isPointerFocus) {
        target.blur()
        queueMicrotask(() => {
          if (
            Date.now() <= suppressInitialFocusUntil &&
            rootRef.current?.dataset.keyboardNav !== 'true' &&
            Date.now() - lastPointerDownAt >= 250 &&
            document.activeElement === target
          ) {
            target.blur()
          }
        })
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      suppressInitialFocusUntil = 0
      if (e.metaKey || e.ctrlKey || e.altKey) {
        return
      }
      if (
        e.key === 'Tab' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === 'Enter' ||
        e.key === ' '
      ) {
        setKeyboardNav(true)
      }
      const root = rootRef.current
      if (!root) {
        return
      }
      const active = document.activeElement as HTMLElement | null
      const inputEl = active instanceof HTMLInputElement ? active : null
      const inInput = Boolean(inputEl)

      if (e.key === 'Escape') {
        e.preventDefault()
        if (active && active !== document.body && root.contains(active)) {
          clearActiveFocus()
        } else if (!isWindowedRef.current) {
          window.electron.ipcRenderer.send('hide-settings')
        }
        return
      }

      if (inInput) {
        // Let ArrowDown/ArrowUp continue stepping through the menu from single-line text inputs,
        // while keeping native caret/stepper keys intact for text (Left/Right/Home/End) and number inputs.
        if (inputEl!.type !== 'text' || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) {
          return
        }
      }

      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && active) {
        const chipGroup = active.closest('.sub-chips, .format-chips')
        if (chipGroup) {
          const chips = Array.from(chipGroup.querySelectorAll<HTMLElement>('button:not(:disabled)'))
          const idx = chips.indexOf(active)
          if (idx !== -1 && chips.length > 1) {
            e.preventDefault()
            const nextIdx =
              e.key === 'ArrowRight'
                ? (idx + 1) % chips.length
                : (idx - 1 + chips.length) % chips.length
            chips[nextIdx].focus()
            chips[nextIdx].scrollIntoView({ block: 'nearest' })
          }
          return
        }
      }

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')
        )
        if (focusables.length === 0) {
          return
        }
        e.preventDefault()
        const idx = active && root.contains(active) ? focusables.indexOf(active) : -1
        let target: HTMLElement
        if (e.key === 'Home') {
          target = focusables[0]
        } else if (e.key === 'End') {
          target = focusables[focusables.length - 1]
        } else if (e.key === 'ArrowDown') {
          target = focusables[idx === -1 ? 0 : (idx + 1) % focusables.length]
        } else {
          target =
            focusables[
              idx === -1 ? focusables.length - 1 : (idx - 1 + focusables.length) % focusables.length
            ]
        }
        target.focus()
        target.scrollIntoView({ block: 'nearest' })
      }
    }

    const onWindowFocus = () => {
      if (Date.now() - lastPointerDownAt < 250) {
        return
      }
      armInitialFocusSuppression()
      requestAnimationFrame(() => {
        if (
          Date.now() <= suppressInitialFocusUntil &&
          rootRef.current?.dataset.keyboardNav !== 'true' &&
          Date.now() - lastPointerDownAt >= 250
        ) {
          const active = document.activeElement as HTMLElement | null
          if (active && active.tagName === 'BUTTON') {
            active.blur()
          }
        }
      })
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        armInitialFocusSuppression()
      }
    }

    armInitialFocusSuppression()
    window.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('blur', clearActiveFocus)
    window.addEventListener('focus', onWindowFocus)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('blur', clearActiveFocus)
      window.removeEventListener('focus', onWindowFocus)
    }
  }, [])

  return (
    <main
      className="settings"
      data-window-mode={resolvedWindowMode}
      ref={rootRef}
      aria-label="Spotilocal Preferences"
    >
      {!isWindowed ? (
        <div className="section-title" ref={headerRef}>
          Spotilocal v{__VERSION__}
        </div>
      ) : null}
      <div
        className={
          'settings-scroll-wrap' +
          (scrollShadow.top ? ' shadow-top' : '') +
          (scrollShadow.bottom ? ' shadow-bottom' : '')
        }
      >
        <div className="settings-scroll" ref={scrollRef} onScroll={updateScrollShadow}>
          <div className="settings-scroll-content" ref={bodyRef}>
            <section className="section-area" aria-labelledby="section-file-output">
              <div className="label">
                <div className="icon">
                  <FileTextIcon />
                </div>
                <div className="text" id="section-file-output">
                  File Output
                </div>
              </div>
              <ToggleRow
                buttonRef={coverArtToggleRef}
                label="Cover art"
                checked={
                  typeof saveSmallImage === 'undefined' &&
                  typeof saveMediumImage === 'undefined' &&
                  typeof saveLargeImage === 'undefined'
                    ? undefined
                    : hasCoverArt
                }
                onToggle={() => {
                  if (hasCoverArt) {
                    window.electron.ipcRenderer.send('set-user-settings', {
                      saveSmallImage: false,
                      saveMediumImage: false,
                      saveLargeImage: false
                    })
                  } else {
                    const prev = lastCoverArtRef.current
                    const anyPrev = prev.small || prev.medium || prev.large
                    window.electron.ipcRenderer.send('set-user-settings', {
                      saveSmallImage: anyPrev ? prev.small : false,
                      saveMediumImage: anyPrev ? prev.medium : true,
                      saveLargeImage: anyPrev ? prev.large : false
                    })
                  }
                }}
              />
              {hasCoverArt ? (
                <div className="sub-chips" role="group" aria-label="Cover art sizes">
                  <button
                    type="button"
                    aria-pressed={Boolean(saveSmallImage)}
                    className={'format-chip size-chip' + (saveSmallImage ? ' active' : '')}
                    onClick={() => {
                      const disablingLast =
                        Boolean(saveSmallImage) && !saveMediumImage && !saveLargeImage
                      window.electron.ipcRenderer.send('set-user-settings', {
                        saveSmallImage: !saveSmallImage
                      })
                      if (disablingLast) {
                        requestAnimationFrame(() => coverArtToggleRef.current?.focus())
                      }
                    }}
                  >
                    <span>Small</span>
                    <span className="size-px">64px</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={Boolean(saveMediumImage)}
                    className={'format-chip size-chip' + (saveMediumImage ? ' active' : '')}
                    onClick={() => {
                      const disablingLast =
                        Boolean(saveMediumImage) && !saveSmallImage && !saveLargeImage
                      window.electron.ipcRenderer.send('set-user-settings', {
                        saveMediumImage: !saveMediumImage
                      })
                      if (disablingLast) {
                        requestAnimationFrame(() => coverArtToggleRef.current?.focus())
                      }
                    }}
                  >
                    <span>Medium</span>
                    <span className="size-px">300px</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={Boolean(saveLargeImage)}
                    className={'format-chip size-chip' + (saveLargeImage ? ' active' : '')}
                    onClick={() => {
                      const disablingLast =
                        Boolean(saveLargeImage) && !saveSmallImage && !saveMediumImage
                      window.electron.ipcRenderer.send('set-user-settings', {
                        saveLargeImage: !saveLargeImage
                      })
                      if (disablingLast) {
                        requestAnimationFrame(() => coverArtToggleRef.current?.focus())
                      }
                    }}
                  >
                    <span>Large</span>
                    <span className="size-px">640px</span>
                  </button>
                </div>
              ) : null}
              <ToggleRow
                label="Text files"
                checked={saveTextFiles}
                onToggle={() =>
                  window.electron.ipcRenderer.send('set-user-settings', {
                    saveTextFiles: !saveTextFiles
                  })
                }
              />
              {saveTextFiles ? (
                <TextFormatEditor value={textFormat ?? DEFAULT_TEXT_FORMAT} current={current} />
              ) : null}
              <ToggleRow
                label="Empty files when paused"
                title="Blanks cover art and text files while playback is paused"
                checked={emptyFilesWhenPaused}
                onToggle={() =>
                  window.electron.ipcRenderer.send('set-user-settings', {
                    emptyFilesWhenPaused: !emptyFilesWhenPaused
                  })
                }
              />
              <div className="section-divider" role="separator" />
              <ToggleRow
                label="Track history"
                checked={enableHistory}
                onToggle={() =>
                  window.electron.ipcRenderer.send('set-user-settings', {
                    enableHistory: !enableHistory
                  })
                }
              />
              {enableHistory || hasHistoryFiles ? <DeleteHistoryButton /> : null}
              <div className="section-divider" role="separator" />
              <button
                type="button"
                className="item action"
                onClick={() => window.electron.ipcRenderer.send('open-output-directory')}
              >
                <div className="icon">
                  <FolderIcon />
                </div>
                <div className="text">Open output folder</div>
              </button>
            </section>
            <section className="section-area" aria-labelledby="section-local-server">
              <div className="label">
                <div className="icon">
                  <GlobeIcon />
                </div>
                <div className="text" id="section-local-server">
                  Local Server &amp; Widget
                </div>
              </div>
              <ToggleRow
                label="Enabled"
                checked={enableWebWidget}
                onToggle={() =>
                  window.electron.ipcRenderer.send('set-user-settings', {
                    enableWebWidget: !enableWebWidget
                  })
                }
              />
              {enableWebWidget ? (
                <>
                  <div className={'item field' + (webWidgetPortError ? ' error' : '')}>
                    <div className="icon">{webWidgetPortError ? <AlertIcon /> : <PortIcon />}</div>
                    <label htmlFor="spotilocal-port" className="text">
                      {webWidgetPortError ? (
                        <span id="spotilocal-port-error" role="alert">
                          Port unavailable
                        </span>
                      ) : (
                        'Port'
                      )}
                    </label>
                    <div className="right">
                      <input
                        id="spotilocal-port"
                        ref={portInputRef}
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        maxLength={5}
                        className="port-input"
                        aria-label="Port"
                        aria-invalid={webWidgetPortError || undefined}
                        aria-describedby={webWidgetPortError ? 'spotilocal-port-error' : undefined}
                        value={portDraft}
                        onChange={(e) => {
                          const next = e.target.value
                          if (next === '' || /^\d{0,5}$/.test(next)) {
                            setPortDraft(next)
                          }
                        }}
                        onBlur={() => {
                          if (skipPortBlurCommitRef.current) {
                            skipPortBlurCommitRef.current = false
                            return
                          }
                          commitPortDraft()
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            e.stopPropagation()
                            commitPortDraft()
                            skipPortBlurCommitRef.current = true
                            ;(e.target as HTMLInputElement).blur()
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            e.stopPropagation()
                            skipPortBlurCommitRef.current = true
                            setPortDraft(
                              webWidgetPort && webWidgetPort > 0 ? String(webWidgetPort) : ''
                            )
                            ;(e.target as HTMLInputElement).blur()
                          }
                        }}
                      />
                    </div>
                  </div>
                  <CopyButton
                    disabled={Boolean(webWidgetPortError) || !webWidgetPort || webWidgetPort <= 0}
                    copyText={`http://127.0.0.1:${webWidgetPort}/web-widget/`}
                  >
                    Copy widget URL
                  </CopyButton>
                  <div className="section-divider" role="separator" />
                  <button
                    type="button"
                    className="item action disclosure"
                    aria-expanded={advancedOpen}
                    aria-controls="local-server-advanced"
                    onClick={() => setAdvancedOpen((open) => !open)}
                  >
                    <div className="icon">
                      <ChevronRightIcon open={advancedOpen} />
                    </div>
                    <div className="text">Advanced</div>
                  </button>
                  {advancedOpen ? (
                    <div id="local-server-advanced" className="advanced-group">
                      <div className="section-note">Extra requests using your Spotify session</div>
                      <ToggleRow
                        label="Allow fetching extra metadata"
                        title="Pre-resolves upcoming queue tracks and enables ?meta= on /api/state, WebSocket, and GET /api/lookup"
                        checked={allowExtraMetadata}
                        onToggle={() =>
                          window.electron.ipcRenderer.send('set-user-settings', {
                            allowExtraMetadata: !allowExtraMetadata
                          })
                        }
                      />
                      <ToggleRow
                        label="Allow playback control"
                        title="Enables local HTTP playback, device, and queue commands (POST /api/command) and ?devices=true"
                        checked={allowPlaybackControl}
                        onToggle={() =>
                          window.electron.ipcRenderer.send('set-user-settings', {
                            allowPlaybackControl: !allowPlaybackControl
                          })
                        }
                      />
                      <ToggleRow
                        label="Allow catalog search"
                        title="Enables local HTTP track search (GET /api/search) and base track lookup (GET /api/lookup)"
                        checked={allowSearch}
                        onToggle={() =>
                          window.electron.ipcRenderer.send('set-user-settings', {
                            allowSearch: !allowSearch
                          })
                        }
                      />
                      <div className="section-divider" role="separator" />
                      <button
                        type="button"
                        className="item action"
                        disabled={
                          Boolean(webWidgetPortError) || !webWidgetPort || webWidgetPort <= 0
                        }
                        title="Opens the local API playground and state inspector in your browser"
                        onClick={() => window.electron.ipcRenderer.send('open-api-playground')}
                      >
                        <div className="icon">
                          <TerminalIcon />
                        </div>
                        <div className="text">API playground</div>
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </section>
            <section className="section-area" aria-labelledby="section-updates">
              <div className="label">
                <div className="icon">
                  <RefreshIcon />
                </div>
                <div className="text" id="section-updates">
                  Updates
                </div>
                {!isUpdateDownloaded && isUpdateAvailable === false ? (
                  <div className="right">Up to date</div>
                ) : null}
              </div>
              {isUpdateDownloaded ? (
                <button
                  type="button"
                  className="item action accent"
                  onClick={() => window.electron.ipcRenderer.send('get-update')}
                >
                  <div className="icon">
                    <DownloadIcon />
                  </div>
                  <div className="text">Restart to update</div>
                </button>
              ) : isUpdateAvailable ? (
                <button
                  type="button"
                  className="item action accent"
                  onClick={() => window.electron.ipcRenderer.send('get-update')}
                >
                  <div className="icon">
                    <DownloadIcon />
                  </div>
                  <div className="text">Update available</div>
                </button>
              ) : null}
              <ToggleRow
                label="Beta channel"
                checked={isBetaChannelChecked}
                disabled={!canToggleBeta}
                right={isBetaBuild ? 'Beta build' : undefined}
                title={
                  !canToggleBeta
                    ? 'Beta builds stay on the beta channel until a stable release is available'
                    : isBetaBuild && isBetaChannelChecked
                      ? 'Turn off to switch back to the latest stable release'
                      : undefined
                }
                onToggle={() =>
                  window.electron.ipcRenderer.send('set-user-settings', {
                    receiveBetaUpdates: isBetaChannelChecked ? (isBetaBuild ? false : null) : true
                  })
                }
              />
            </section>
            {isDevMode ? (
              <section className="section-area" aria-labelledby="section-dev-tools">
                <div className="label">
                  <div className="icon">
                    <TerminalIcon />
                  </div>
                  <div className="text" id="section-dev-tools">
                    Dev Tools
                  </div>
                </div>
                <ToggleRow
                  label="Show Spotify Player"
                  checked={dev_showSpotifyPlayer ?? false}
                  onToggle={() =>
                    window.electron.ipcRenderer.send('set-user-settings', {
                      dev_showSpotifyPlayer: !dev_showSpotifyPlayer
                    })
                  }
                />
                <ToggleRow
                  label="Windowed mode (Linux)"
                  checked={dev_windowedMode ?? false}
                  onToggle={() =>
                    window.electron.ipcRenderer.send('set-user-settings', {
                      dev_windowedMode: !dev_windowedMode
                    })
                  }
                />
                {!isWindowed ? (
                  <ToggleRow
                    label="Resize handle"
                    checked={devResizeEnabled}
                    onToggle={() => {
                      const next = !devResizeEnabled
                      setDevResizeEnabled(next)
                      if (!next) {
                        devHeightOverrideRef.current = null
                        lastSizeRef.current = { w: 0, h: 0 }
                      }
                    }}
                  />
                ) : null}
              </section>
            ) : null}
          </div>
        </div>
      </div>
      <div className="section-area footer" ref={footerRef}>
        {canRunOnStartup ? (
          <ToggleRow
            label="Run on startup"
            checked={runOnStartup}
            onToggle={() =>
              window.electron.ipcRenderer.send('set-user-settings', {
                runOnStartup: !runOnStartup
              })
            }
          />
        ) : null}
        {isLoggedIn ? (
          <button
            type="button"
            className="item action"
            onClick={() => window.electron.ipcRenderer.send('logout')}
          >
            <div className="icon">
              <LogOutIcon />
            </div>
            <div className="text">Logout</div>
          </button>
        ) : (
          <button
            type="button"
            className="item action"
            onClick={() => window.electron.ipcRenderer.send('login')}
          >
            <div className="icon">
              <LogInIcon />
            </div>
            <div className="text">Login</div>
          </button>
        )}
        <button
          type="button"
          className="item action danger"
          onClick={() => window.electron.ipcRenderer.send('quit')}
        >
          <div className="icon">
            <PowerIcon />
          </div>
          <div className="text">Exit</div>
        </button>
      </div>
      {showDevGrip ? (
        <div
          className="dev-resize-handle"
          title="Drag to resize height (double-click to auto-fit)"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId)
            dragStateRef.current = {
              startY: e.screenY,
              startHeight: window.innerHeight
            }
          }}
          onPointerMove={(e) => {
            if (!dragStateRef.current) {
              return
            }
            const nextH = Math.max(
              200,
              Math.round(
                dragStateRef.current.startHeight + (e.screenY - dragStateRef.current.startY)
              )
            )
            devHeightOverrideRef.current = nextH
            lastSizeRef.current = { w: 268, h: nextH }
            window.electron.ipcRenderer.send('resize-settings', 268, nextH)
          }}
          onPointerUp={() => {
            dragStateRef.current = null
          }}
          onPointerCancel={() => {
            dragStateRef.current = null
          }}
          onDoubleClick={() => {
            devHeightOverrideRef.current = null
            const h = computeNaturalHeight()
            lastSizeRef.current = { w: 268, h }
            window.electron.ipcRenderer.send('resize-settings', 268, h)
          }}
        >
          <span className="dev-resize-pill" />
        </div>
      ) : null}
    </main>
  )
}
