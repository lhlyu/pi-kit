import type {
    ExtensionAPI,
    ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import type {
    Component,
    TuiMouseEvent,
    TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import {
    renderBoard,
    sanitizeInline,
    SessionBoard,
    type BoardMode,
} from './board.ts'

const WIDGET_KEY = 'pi-kit:board'
const TOGGLE_SHORTCUT = 'ctrl+alt+b'
const SPINNER_INTERVAL_MS = 200
const RENDER_INTERVAL_MS = 80
const WAKE_GRACE_MS = 5_000
const BACKGROUND_STARTED_EVENT = 'subagent:async-started'
const BACKGROUND_COMPLETE_EVENT = 'subagent:async-complete'

const COMMAND_OPTIONS = [
    { value: 'toggle', label: 'toggle', description: '展开或折叠任务看板' },
    {
        value: 'full',
        label: 'full',
        description: '标准模式（目标 + 正在执行 + 最近轨迹）',
    },
    {
        value: 'compact',
        label: 'compact',
        description: '紧凑模式（目标 + 正在执行）',
    },
    { value: 'single', label: 'single', description: '单行模式' },
    { value: 'show', label: 'show', description: '显示任务看板' },
    { value: 'hide', label: 'hide', description: '隐藏任务看板' },
    { value: 'clear', label: 'clear', description: '清空当前看板内容' },
]

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)
        : undefined
}

function readSessionName(ctx: ExtensionContext): string | undefined {
    try {
        const manager = ctx.sessionManager as {
            getSessionName?: () => string | undefined
        }
        const name = manager.getSessionName?.()
        return typeof name === 'string' && name.trim() ? name : undefined
    } catch {
        return undefined
    }
}

function readSessionIdentities(ctx: ExtensionContext): Set<string> {
    const identities = new Set<string>()
    try {
        const manager = ctx.sessionManager as {
            getSessionFile?: () => string | undefined
            getSessionId?: () => string
        }
        const file = manager.getSessionFile?.()
        const id = manager.getSessionId?.()
        if (typeof file === 'string') identities.add(file)
        if (typeof id === 'string') identities.add(id)
    } catch {
        // 会话标识不可用时不过滤后台事件。
    }
    return identities
}

function extractBackgroundLabel(data: Record<string, unknown>): string {
    const name =
        typeof data.agent === 'string'
            ? data.agent
            : typeof data.name === 'string'
              ? data.name
              : typeof data.role === 'string'
                ? data.role
                : ''
    const detail =
        typeof data.task === 'string'
            ? data.task
            : typeof data.description === 'string'
              ? data.description
              : typeof data.prompt === 'string'
                ? data.prompt
                : ''
    const cleanName = name ? sanitizeInline(name, 24) : ''
    const cleanDetail = detail ? sanitizeInline(detail, 48) : ''
    if (cleanName && cleanDetail) return `${cleanName} · ${cleanDetail}`
    if (cleanName || cleanDetail) return cleanName || cleanDetail
    return typeof data.id === 'string'
        ? sanitizeInline(data.id, 32)
        : '后台任务'
}

export default function boardExtension(pi: ExtensionAPI): void {
    const board = new SessionBoard()
    let mode: BoardMode = 'full'
    let lastExpandedMode: Exclude<BoardMode, 'single'> = 'full'
    let collapsed = false
    let hidden = false
    let spinnerFrame = 0
    let isShutdown = false
    let mounted = false
    let lastRender = -Infinity
    let timer: ReturnType<typeof setInterval> | undefined
    let pendingRender: ReturnType<typeof setTimeout> | undefined
    let wakeTimer: ReturnType<typeof setTimeout> | undefined
    let pendingFinishAt: number | undefined
    let lastCtx: ExtensionContext | undefined
    let activeTui: { requestRender: () => void } | undefined
    let currentWidget: Component | undefined
    let sessionIdentities = new Set<string>()
    let offStarted: (() => void) | undefined
    let offComplete: (() => void) | undefined

    const cancelPendingRender = () => {
        clearTimeout(pendingRender)
        pendingRender = undefined
    }

    const stopTimer = () => {
        cancelPendingRender()
        clearInterval(timer)
        timer = undefined
    }

    const clearWakeTimer = () => {
        clearTimeout(wakeTimer)
        wakeTimer = undefined
        pendingFinishAt = undefined
    }

    const safely = <Args extends unknown[]>(
        handler: (...args: Args) => void,
    ) => {
        return (...args: Args) => {
            try {
                handler(...args)
            } catch {
                stopTimer()
            }
        }
    }

    const safelyEvent = <Args extends unknown[]>(
        handler: (...args: Args) => void,
    ) => {
        return (...args: Args) => {
            try {
                handler(...args)
            } catch {
                // 事件总线上的异常不能影响看板或宿主。
            }
        }
    }

    const belongsToSession = (data: Record<string, unknown>): boolean =>
        sessionIdentities.size === 0 ||
        typeof data.sessionId !== 'string' ||
        sessionIdentities.has(data.sessionId)

    const shouldShow = (ctx: ExtensionContext | undefined): boolean =>
        Boolean(
            ctx &&
            ctx.mode === 'tui' &&
            !isShutdown &&
            !hidden &&
            board.isVisible,
        )

    const unmount = (ctx: ExtensionContext | undefined) => {
        stopTimer()
        activeTui = undefined
        currentWidget = undefined
        if (mounted && ctx && ctx.mode === 'tui') {
            ctx.ui.setWidget(WIDGET_KEY, undefined)
        }
        mounted = false
    }

    const ensureTimer = () => {
        if (!board.isActive || !mounted || hidden || isShutdown) {
            if (timer !== undefined) {
                clearInterval(timer)
                timer = undefined
            }
            return
        }
        if (timer !== undefined) return
        const current = setInterval(
            safely(() => {
                if (timer !== current) return
                if (!board.isActive || !mounted || hidden || isShutdown) {
                    clearInterval(current)
                    if (timer === current) timer = undefined
                    return
                }
                spinnerFrame++
                activeTui?.requestRender()
                lastRender = performance.now()
            }),
            SPINNER_INTERVAL_MS,
        )
        timer = current
        current.unref()
    }

    const toggleCollapsed = (ctx?: ExtensionContext) => {
        if (hidden) {
            hidden = false
            collapsed = false
        } else if (mode === 'single') {
            mode = lastExpandedMode
            collapsed = false
        } else {
            collapsed = !collapsed
        }
        syncWidget(ctx ?? lastCtx, true)
    }

    const syncWidget = (ctx: ExtensionContext | undefined, force = false) => {
        if (!ctx || ctx.mode !== 'tui' || isShutdown) return
        if (!shouldShow(ctx)) {
            unmount(ctx)
            return
        }

        if (!mounted || !activeTui) {
            let nextWidget: Component | undefined
            ctx.ui.setWidget(
                WIDGET_KEY,
                (tui, theme) => {
                    activeTui = tui
                    const widget: Component & { dispose?: () => void } = {
                        render(width: number): string[] {
                            return renderBoard(
                                board.snapshot(performance.now()),
                                theme,
                                width,
                                {
                                    mode,
                                    collapsed,
                                    now: performance.now(),
                                    spinnerFrame,
                                },
                            )
                        },
                        handleMouse(
                            event: TuiMouseEvent,
                        ): TuiMouseEventResult | undefined {
                            if (
                                event.button !== 'left' ||
                                event.shift ||
                                event.alt ||
                                event.ctrl ||
                                (event.type !== 'press' &&
                                    event.type !== 'click')
                            ) {
                                return undefined
                            }
                            const isCollapsed = collapsed || mode === 'single'
                            const inToggleArea =
                                isCollapsed ||
                                event.height <= 1 ||
                                (event.y >= 0 && event.y <= 1)
                            if (!inToggleArea) return undefined
                            if (event.type === 'press') {
                                return { handled: true, render: false }
                            }
                            toggleCollapsed()
                            return { handled: true, render: true }
                        },
                        invalidate() {},
                        dispose() {
                            if (currentWidget !== widget) return
                            currentWidget = undefined
                            mounted = false
                            if (activeTui === tui) activeTui = undefined
                            stopTimer()
                        },
                    }
                    nextWidget = widget
                    currentWidget = widget
                    return widget
                },
                { placement: 'aboveEditor' },
            )
            mounted = nextWidget !== undefined && activeTui !== undefined
            if (mounted) {
                lastRender = performance.now()
                ensureTimer()
            }
            return
        }

        const now = performance.now()
        const remaining = RENDER_INTERVAL_MS - (now - lastRender)
        if (!force && remaining > 0) {
            if (pendingRender !== undefined) return
            const current = setTimeout(
                safely(() => {
                    if (pendingRender !== current) return
                    pendingRender = undefined
                    if (shouldShow(lastCtx)) {
                        activeTui?.requestRender()
                        lastRender = performance.now()
                    }
                }),
                Math.ceil(remaining),
            )
            pendingRender = current
            current.unref()
            return
        }

        cancelPendingRender()
        activeTui?.requestRender()
        lastRender = now
        ensureTimer()
    }

    const backgroundStarted = (payload: unknown) => {
        const data = asRecord(payload)
        if (!data || typeof data.id !== 'string' || !belongsToSession(data)) {
            return
        }
        clearWakeTimer()
        board.startBackground(
            data.id,
            extractBackgroundLabel(data),
            performance.now(),
        )
        syncWidget(lastCtx, true)
    }

    const backgroundComplete = (payload: unknown) => {
        const data = asRecord(payload)
        if (!data || typeof data.id !== 'string' || !belongsToSession(data)) {
            return
        }
        if (!board.endBackground(data.id)) return

        const ctx = lastCtx
        if (!ctx || ctx.mode !== 'tui' || isShutdown) return
        if (board.backgroundCount > 0) {
            syncWidget(ctx, true)
            return
        }

        if (data.triggerTurn !== false) {
            clearWakeTimer()
            const finishedAt = performance.now()
            pendingFinishAt = finishedAt
            if (!board.isAgentActive) {
                board.holdForWake(finishedAt)
            }
            const current = setTimeout(
                safely(() => {
                    if (wakeTimer !== current) return
                    wakeTimer = undefined
                    const at = pendingFinishAt ?? performance.now()
                    pendingFinishAt = undefined
                    if (
                        isShutdown ||
                        board.isAgentActive ||
                        board.backgroundCount > 0
                    ) {
                        return
                    }
                    board.finishRound(at)
                    syncWidget(lastCtx, true)
                }),
                WAKE_GRACE_MS,
            )
            wakeTimer = current
            current.unref()
            syncWidget(ctx, true)
            return
        }

        if (!board.isAgentActive) {
            board.finishRound(performance.now())
        }
        syncWidget(ctx, true)
    }

    const bindBackgroundEvents = () => {
        offStarted ??= pi.events?.on?.(
            BACKGROUND_STARTED_EVENT,
            safelyEvent(backgroundStarted),
        )
        offComplete ??= pi.events?.on?.(
            BACKGROUND_COMPLETE_EVENT,
            safelyEvent(backgroundComplete),
        )
    }

    const unbindBackgroundEvents = () => {
        offStarted?.()
        offComplete?.()
        offStarted = undefined
        offComplete = undefined
    }

    pi.on(
        'session_start',
        safely((_event, ctx) => {
            lastCtx = ctx
            isShutdown = false
            stopTimer()
            clearWakeTimer()
            bindBackgroundEvents()
            sessionIdentities = readSessionIdentities(ctx)
            board.reset(readSessionName(ctx))
            unmount(ctx)
        }),
    )

    pi.on(
        'session_info_changed',
        safely((_event, ctx) => {
            lastCtx = ctx
            board.setSessionName(readSessionName(ctx))
            if (mounted) syncWidget(ctx, true)
        }),
    )

    pi.on(
        'before_agent_start',
        safely((event, ctx) => {
            lastCtx = ctx
            if (
                event?.messageType === 'user' &&
                typeof event.prompt === 'string'
            ) {
                clearWakeTimer()
                board.setPrompt(event.prompt, performance.now())
                syncWidget(ctx, true)
            }
        }),
    )

    pi.on(
        'agent_start',
        safely((_event, ctx) => {
            lastCtx = ctx
            clearWakeTimer()
            board.startAgent(performance.now())
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'turn_start',
        safely((_event, ctx) => {
            lastCtx = ctx
            board.startTurn(performance.now())
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'message_update',
        safely((payload, ctx) => {
            lastCtx = ctx
            const event = payload?.assistantMessageEvent
            if (!event || typeof event !== 'object') return
            const now = performance.now()
            let changed = false
            switch (event.type) {
                case 'thinking_delta':
                    changed = board.recordModelDelta('thinking', now)
                    break
                case 'text_delta':
                    changed = board.recordModelDelta('text', now)
                    break
                case 'toolcall_delta':
                    changed = board.recordModelDelta('toolcall', now)
                    break
                default:
                    return
            }
            if (changed) {
                syncWidget(ctx)
            }
        }),
    )

    pi.on(
        'message_end',
        safely((event, ctx) => {
            lastCtx = ctx
            if (event?.message?.role !== 'assistant') return
            board.endMessage()
            syncWidget(ctx)
        }),
    )

    pi.on(
        'tool_execution_start',
        safely((event, ctx) => {
            lastCtx = ctx
            if (
                typeof event?.toolCallId !== 'string' ||
                typeof event.toolName !== 'string'
            ) {
                return
            }
            board.startTool(
                event.toolCallId,
                event.toolName,
                event.args,
                performance.now(),
            )
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'tool_execution_end',
        safely((event, ctx) => {
            lastCtx = ctx
            if (typeof event?.toolCallId !== 'string') return
            if (
                board.endTool(
                    event.toolCallId,
                    Boolean(event.isError),
                    performance.now(),
                    event.durationMs,
                )
            ) {
                syncWidget(ctx, true)
            }
        }),
    )

    pi.on(
        'ui_prompt_start',
        safely((event, ctx) => {
            lastCtx = ctx
            board.startPromptWait(
                typeof event?.kind === 'string' ? event.kind : 'prompt',
                typeof event?.title === 'string' ? event.title : undefined,
                performance.now(),
            )
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'ui_prompt_end',
        safely((_event, ctx) => {
            lastCtx = ctx
            board.endPromptWait(performance.now())
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'session_before_compact',
        safely((_event, ctx) => {
            lastCtx = ctx
            board.startCompacting(performance.now())
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'session_compact',
        safely((_event, ctx) => {
            lastCtx = ctx
            board.endCompacting(performance.now())
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'session_compact_failed',
        safely((_event, ctx) => {
            lastCtx = ctx
            board.endCompacting(performance.now())
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'agent_settled',
        safely((event, ctx) => {
            lastCtx = ctx
            const now = performance.now()
            const hasWakePending = wakeTimer !== undefined
            board.settleAgent(Boolean(event?.aborted), now, hasWakePending)
            if (hasWakePending) {
                pendingFinishAt = now
            }
            syncWidget(ctx, true)
        }),
    )

    pi.on(
        'session_shutdown',
        safely((_event, ctx) => {
            lastCtx = ctx
            isShutdown = true
            stopTimer()
            clearWakeTimer()
            unbindBackgroundEvents()
            sessionIdentities = new Set()
            board.reset()
            unmount(ctx)
        }),
    )

    pi.registerCommand('board', {
        description:
            '控制输入框上方的会话任务看板（toggle | full | compact | single | show | hide | clear）',
        getArgumentCompletions(prefix: string) {
            const needle = prefix.trim().toLowerCase()
            const matches = COMMAND_OPTIONS.filter((opt) =>
                opt.value.startsWith(needle),
            )
            return matches.length > 0 ? matches : null
        },
        async handler(args: string, ctx) {
            lastCtx = ctx
            const action = args.trim().toLowerCase()
            switch (action) {
                case '':
                case 'toggle':
                    toggleCollapsed(ctx)
                    return
                case 'full':
                case 'compact':
                    lastExpandedMode = action
                    mode = action
                    hidden = false
                    collapsed = false
                    syncWidget(ctx, true)
                    return
                case 'single':
                    mode = action
                    hidden = false
                    collapsed = false
                    syncWidget(ctx, true)
                    return
                case 'show':
                    hidden = false
                    syncWidget(ctx, true)
                    return
                case 'hide':
                    hidden = true
                    unmount(ctx)
                    return
                case 'clear':
                    clearWakeTimer()
                    board.clear()
                    unmount(ctx)
                    return
                default:
                    if (ctx.mode === 'tui') {
                        ctx.ui.notify(
                            '用法：/board [toggle|full|compact|single|show|hide|clear]',
                            'info',
                        )
                    }
            }
        },
    })

    pi.registerShortcut(TOGGLE_SHORTCUT, {
        description: '展开或折叠会话任务看板',
        handler: safely((ctx) => {
            lastCtx = ctx
            toggleCollapsed(ctx)
        }),
    })

    bindBackgroundEvents()
}
