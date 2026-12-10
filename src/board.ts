import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
    stripTerminalSequences,
    truncateToWidth,
    visibleWidth,
} from '@earendil-works/pi-tui'
import { formatDuration } from './status.ts'

export type BoardMode = 'full' | 'compact' | 'single'

export type BoardStatus =
    | 'idle'
    | 'running'
    | 'thinking'
    | 'streaming'
    | 'waiting'
    | 'compacting'
    | 'done'
    | 'aborted'

export interface LiveTool {
    id: string
    toolName: string
    summary: string
    startedAt: number
}

export interface LiveBackground {
    id: string
    label: string
    startedAt: number
}

export interface RecentTool {
    toolName: string
    summary: string
    ok: boolean
    durationMs: number
}

export interface WaitingPrompt {
    kind: string
    title: string
    startedAt: number
}

export interface BoardPhase {
    label: string
    startedAt: number
}

export interface BoardSnapshot {
    visible: boolean
    status: BoardStatus
    goal: string
    sessionName: string | undefined
    elapsedMs: number
    turns: number
    toolCount: number
    touchedFilesCount: number
    phase: BoardPhase | undefined
    waitingPrompt: WaitingPrompt | undefined
    runningTools: readonly LiveTool[]
    backgroundRuns: readonly LiveBackground[]
    recent: readonly RecentTool[]
}

export interface BoardRenderOptions {
    mode: BoardMode
    collapsed: boolean
    now: number
    spinnerFrame: number
}

export type BoardTheme = Pick<
    ExtensionContext['ui']['theme'],
    'fg' | 'bold' | 'strikethrough'
>

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const MAX_LIVE_ITEMS = 4
const MAX_RECENT_ITEMS = 3
const MAX_TEXT_PREVIEW = 512
const PATH_LIMIT = 44
const GOAL_LIMIT = 120
const FILE_WRITE_TOOLS = new Set([
    'edit',
    'write',
    'edit_file',
    'write_file',
    'multiedit',
])

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)
        : undefined
}

export function sanitizeInline(text: string, maxLength = 80): string {
    const cleaned = stripTerminalSequences(text.slice(0, MAX_TEXT_PREVIEW))
        .replace(/[\p{Bidi_Control}\p{Cs}]/gu, '')
        .replace(/[\s\p{Cc}]+/gu, ' ')
        .trim()
    if (!cleaned) return ''
    const suffix = text.length > MAX_TEXT_PREVIEW ? '…' : ''
    return stripTerminalSequences(
        truncateToWidth(`${cleaned}${suffix}`, maxLength, '…'),
    )
}

export function compactPath(path: string, limit = PATH_LIMIT): string {
    const cleaned = sanitizeInline(path, MAX_TEXT_PREVIEW)
    if (!cleaned) return ''
    if (visibleWidth(cleaned) <= limit) return cleaned
    const parts = cleaned.split('/').filter(Boolean)
    if (parts.length <= 1) {
        return stripTerminalSequences(truncateToWidth(cleaned, limit, '…'))
    }
    let tail = parts[parts.length - 1] ?? ''
    for (let i = parts.length - 2; i >= 0; i--) {
        const candidate = `${parts[i]}/${tail}`
        if (visibleWidth(`…/${candidate}`) > limit) break
        tail = candidate
    }
    const result = `…/${tail}`
    return visibleWidth(result) <= limit
        ? result
        : stripTerminalSequences(truncateToWidth(result, limit, '…'))
}

export function summarizePrompt(prompt: string): string {
    const firstNonEmpty = prompt
        .split(/\r?\n/)
        .map((line) => sanitizeInline(line, GOAL_LIMIT))
        .find((line) => line.length > 0)
    return firstNonEmpty ?? ''
}

export function summarizeToolArgs(toolName: string, args: unknown): string {
    const record = asRecord(args)
    if (!record) return ''

    const lower = toolName.toLowerCase()
    if (lower === 'bash' || lower.endsWith('_bash')) {
        return typeof record.command === 'string'
            ? sanitizeInline(record.command, 80)
            : ''
    }

    if (
        lower === 'read' ||
        lower === 'edit' ||
        lower === 'write' ||
        lower === 'read_file' ||
        lower === 'edit_file' ||
        lower === 'write_file'
    ) {
        const rawPath =
            typeof record.path === 'string'
                ? record.path
                : typeof record.Path === 'string'
                  ? record.Path
                  : undefined
        return rawPath ? compactPath(rawPath) : ''
    }

    if (lower === 'grep' || lower === 'rg') {
        const pattern =
            typeof record.pattern === 'string'
                ? sanitizeInline(record.pattern, 40)
                : ''
        const path =
            typeof record.path === 'string' ? compactPath(record.path, 28) : ''
        if (pattern && path) return `${pattern} (${path})`
        return pattern || path
    }

    if (lower === 'find' || lower === 'ls') {
        const pattern =
            typeof record.pattern === 'string'
                ? sanitizeInline(record.pattern, 36)
                : ''
        const path =
            typeof record.path === 'string' ? compactPath(record.path, 36) : ''
        return pattern && path ? `${pattern} · ${path}` : pattern || path
    }

    for (const key of [
        'toolSummary',
        'command',
        'path',
        'Path',
        'query',
        'url',
        'task',
        'pattern',
    ]) {
        const value = record[key]
        if (typeof value === 'string' && value.trim()) {
            return key === 'path' || key === 'Path'
                ? compactPath(value)
                : sanitizeInline(value, 72)
        }
    }
    return ''
}

function extractTouchedPath(
    toolName: string,
    args: unknown,
): string | undefined {
    const lower = toolName.toLowerCase()
    const base = lower.includes('_')
        ? (lower.split('_').at(-1) ?? lower)
        : lower
    if (!FILE_WRITE_TOOLS.has(lower) && !FILE_WRITE_TOOLS.has(base)) {
        return undefined
    }
    const record = asRecord(args)
    if (!record) return undefined
    const raw =
        typeof record.path === 'string'
            ? record.path
            : typeof record.Path === 'string'
              ? record.Path
              : undefined
    if (!raw) return undefined
    const cleaned = sanitizeInline(raw, MAX_TEXT_PREVIEW)
    return cleaned || undefined
}

export function formatShortDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return '0s'
    if (ms < 10_000) {
        const seconds = ms / 1_000
        return seconds < 0.1 ? '<0.1s' : `${seconds.toFixed(1)}s`
    }
    return formatDuration(ms)
}

export class SessionBoard {
    private hasActivity = false
    private goal = ''
    private sessionName: string | undefined
    private startedAt: number | undefined
    private endedAt: number | undefined
    private agentActive = false
    private holdingWake = false
    private compacting = false
    private aborted = false
    private turns = 0
    private toolCount = 0
    private phase: BoardPhase | undefined
    private waitingPrompt: WaitingPrompt | undefined
    private readonly runningTools = new Map<
        string,
        LiveTool & { touchedPath?: string }
    >()
    private readonly backgroundRuns = new Map<string, LiveBackground>()
    private readonly touchedFiles = new Set<string>()
    private recent: RecentTool[] = []

    get isAgentActive(): boolean {
        return this.agentActive
    }

    get isActive(): boolean {
        return (
            this.agentActive ||
            this.holdingWake ||
            this.compacting ||
            this.waitingPrompt !== undefined ||
            this.backgroundRuns.size > 0
        )
    }

    get isVisible(): boolean {
        return this.hasActivity
    }

    reset(sessionName?: string): void {
        this.hasActivity = false
        this.goal = ''
        this.sessionName = sessionName
            ? sanitizeInline(sessionName, 60) || undefined
            : undefined
        this.startedAt = undefined
        this.endedAt = undefined
        this.agentActive = false
        this.holdingWake = false
        this.compacting = false
        this.aborted = false
        this.turns = 0
        this.toolCount = 0
        this.phase = undefined
        this.waitingPrompt = undefined
        this.runningTools.clear()
        this.backgroundRuns.clear()
        this.touchedFiles.clear()
        this.recent = []
    }

    clear(): void {
        const name = this.sessionName
        this.reset(name)
    }

    setSessionName(name: string | undefined): void {
        this.sessionName = name
            ? sanitizeInline(name, 60) || undefined
            : undefined
    }

    setPrompt(prompt: string, now: number): void {
        const summary = summarizePrompt(prompt)
        if (!summary) return
        if (!this.agentActive && this.backgroundRuns.size === 0) {
            this.beginNewRound(now)
        }
        this.goal = summary
        this.hasActivity = true
    }

    startAgent(now: number): void {
        if (!this.hasActivity || this.endedAt !== undefined) {
            this.beginNewRound(now)
        }
        this.hasActivity = true
        this.agentActive = true
        this.holdingWake = false
        this.aborted = false
        this.endedAt = undefined
        this.startedAt ??= now
        this.phase = { label: '准备处理请求', startedAt: now }
    }

    startTurn(now: number): void {
        if (!this.agentActive) return
        this.turns++
        this.phase = { label: '等待模型响应', startedAt: now }
    }

    recordModelDelta(
        kind: 'thinking' | 'text' | 'toolcall',
        now: number,
    ): boolean {
        if (!this.agentActive) return false
        const label =
            kind === 'thinking'
                ? '模型思考中'
                : kind === 'toolcall'
                  ? '准备调用工具'
                  : '生成回复中'
        if (this.phase?.label === label) return false
        this.phase = { label, startedAt: now }
        return true
    }

    endMessage(): void {
        if (this.runningTools.size === 0 && !this.compacting) {
            this.phase = undefined
        }
    }

    startTool(
        toolCallId: string,
        toolName: string,
        args: unknown,
        now: number,
    ): void {
        if (!this.agentActive) return
        this.hasActivity = true
        this.toolCount++
        const touchedPath = extractTouchedPath(toolName, args)
        const entry: LiveTool & { touchedPath?: string } = {
            id: toolCallId,
            toolName: sanitizeInline(toolName, 24) || 'tool',
            summary: summarizeToolArgs(toolName, args),
            startedAt: now,
            ...(touchedPath ? { touchedPath } : {}),
        }
        this.runningTools.set(toolCallId, entry)
    }

    endTool(
        toolCallId: string,
        isError: boolean,
        now: number,
        durationMs?: number,
    ): boolean {
        const running = this.runningTools.get(toolCallId)
        if (!running) return false
        this.runningTools.delete(toolCallId)
        if (!isError && running.touchedPath) {
            this.touchedFiles.add(running.touchedPath)
        }
        const elapsed =
            typeof durationMs === 'number' &&
            Number.isFinite(durationMs) &&
            durationMs >= 0
                ? durationMs
                : Math.max(0, now - running.startedAt)
        this.recent.unshift({
            toolName: running.toolName,
            summary: running.summary,
            ok: !isError,
            durationMs: elapsed,
        })
        if (this.recent.length > MAX_RECENT_ITEMS) {
            this.recent.length = MAX_RECENT_ITEMS
        }
        return true
    }

    startBackground(id: string, label: string, now: number): void {
        this.hasActivity = true
        this.holdingWake = false
        this.startedAt ??= now
        this.endedAt = undefined
        this.backgroundRuns.set(id, {
            id,
            label: sanitizeInline(label, 64) || id,
            startedAt: now,
        })
        if (!this.agentActive && !this.phase) {
            this.phase = { label: '等待后台任务', startedAt: now }
        }
    }

    endBackground(id: string): boolean {
        const removed = this.backgroundRuns.delete(id)
        if (removed && !this.agentActive && this.backgroundRuns.size === 0) {
            this.phase = undefined
        }
        return removed
    }

    get backgroundCount(): number {
        return this.backgroundRuns.size
    }

    startPromptWait(
        kind: string,
        title: string | undefined,
        now: number,
    ): void {
        this.hasActivity = true
        this.startedAt ??= now
        this.waitingPrompt = {
            kind: sanitizeInline(kind, 16) || 'prompt',
            title: title ? sanitizeInline(title, 80) : '等待你的输入或确认',
            startedAt: now,
        }
    }

    endPromptWait(now?: number): void {
        this.waitingPrompt = undefined
        if (
            !this.isActive &&
            this.startedAt !== undefined &&
            this.endedAt === undefined &&
            now !== undefined
        ) {
            this.endedAt = Math.max(this.startedAt, now)
        }
    }

    startCompacting(now: number): void {
        this.hasActivity = true
        this.startedAt ??= now
        this.compacting = true
        this.phase = { label: '正在压缩历史上下文', startedAt: now }
    }

    endCompacting(now?: number): void {
        this.compacting = false
        if (this.phase?.label === '正在压缩历史上下文') {
            this.phase = undefined
        }
        if (
            !this.isActive &&
            this.startedAt !== undefined &&
            this.endedAt === undefined &&
            now !== undefined
        ) {
            this.endedAt = Math.max(this.startedAt, now)
        }
    }

    settleAgent(
        aborted: boolean,
        now: number,
        hasWakePending = false,
    ): boolean {
        this.agentActive = false
        this.aborted = aborted
        this.runningTools.clear()
        if (this.backgroundRuns.size > 0) {
            this.phase = { label: '等待后台任务', startedAt: now }
            return false
        }
        if (hasWakePending) {
            this.holdForWake(now)
            return false
        }
        this.finishRound(now)
        return true
    }

    holdForWake(now: number): void {
        if (this.agentActive || this.backgroundRuns.size > 0) return
        this.holdingWake = true
        this.phase = { label: '等待任务继续', startedAt: now }
    }

    finishRound(at: number): void {
        this.agentActive = false
        this.holdingWake = false
        this.compacting = false
        this.waitingPrompt = undefined
        this.phase = undefined
        this.runningTools.clear()
        if (this.startedAt !== undefined && this.endedAt === undefined) {
            this.endedAt = Math.max(this.startedAt, at)
        }
    }

    snapshot(now: number): BoardSnapshot {
        const elapsedMs =
            this.startedAt === undefined
                ? 0
                : Math.max(0, (this.endedAt ?? now) - this.startedAt)
        const status = this.resolveStatus()
        const runningTools: LiveTool[] = [...this.runningTools.values()].map(
            ({ id, toolName, summary, startedAt }) => ({
                id,
                toolName,
                summary,
                startedAt,
            }),
        )
        const backgroundRuns: LiveBackground[] = [
            ...this.backgroundRuns.values(),
        ]
        return {
            visible: this.hasActivity,
            status,
            goal: this.goal || this.sessionName || '当前会话任务',
            sessionName: this.sessionName,
            elapsedMs,
            turns: this.turns,
            toolCount: this.toolCount,
            touchedFilesCount: this.touchedFiles.size,
            phase: this.phase ? { ...this.phase } : undefined,
            waitingPrompt: this.waitingPrompt
                ? { ...this.waitingPrompt }
                : undefined,
            runningTools,
            backgroundRuns,
            recent: this.recent.map((item) => ({ ...item })),
        }
    }

    private beginNewRound(now: number): void {
        this.startedAt = now
        this.endedAt = undefined
        this.holdingWake = false
        this.aborted = false
        this.turns = 0
        this.toolCount = 0
        this.phase = undefined
        this.runningTools.clear()
        this.touchedFiles.clear()
        this.recent = []
    }

    private resolveStatus(): BoardStatus {
        if (!this.hasActivity) return 'idle'
        if (this.waitingPrompt) return 'waiting'
        if (this.compacting) return 'compacting'
        if (
            this.agentActive ||
            this.holdingWake ||
            this.backgroundRuns.size > 0
        ) {
            if (
                this.runningTools.size === 0 &&
                this.backgroundRuns.size === 0
            ) {
                if (this.phase?.label === '模型思考中') return 'thinking'
                if (this.phase?.label === '生成回复中') return 'streaming'
            }
            return 'running'
        }
        return this.aborted ? 'aborted' : 'done'
    }
}

function padRight(text: string, width: number): string {
    const clipped = truncateToWidth(text, width, '…')
    const pad = Math.max(0, width - visibleWidth(clipped))
    return clipped + ' '.repeat(pad)
}

function composeRow(left: string, right: string, width: number): string {
    if (width <= 0) return ''
    if (!right) return padRight(left, width)
    const rightWidth = visibleWidth(right)
    if (rightWidth >= width - 2) {
        return padRight(left, width)
    }
    const maxLeft = width - rightWidth - 1
    const clippedLeft = truncateToWidth(left, maxLeft, '…')
    const gap = Math.max(1, width - visibleWidth(clippedLeft) - rightWidth)
    return `${clippedLeft}${' '.repeat(gap)}${right}`
}

function statusMeta(
    status: BoardStatus,
    theme: BoardTheme,
): { label: string; badge: string } {
    switch (status) {
        case 'waiting':
            return {
                label: '等待确认',
                badge: theme.fg('warning', theme.bold('[等待确认]')),
            }
        case 'compacting':
            return {
                label: '压缩上下文',
                badge: theme.fg('warning', theme.bold('[压缩上下文]')),
            }
        case 'thinking':
            return {
                label: '思考中',
                badge: theme.fg('accent', theme.bold('[思考中]')),
            }
        case 'streaming':
            return {
                label: '生成中',
                badge: theme.fg('accent', theme.bold('[生成中]')),
            }
        case 'running':
            return {
                label: '执行中',
                badge: theme.fg('accent', theme.bold('[执行中]')),
            }
        case 'aborted':
            return {
                label: '已中止',
                badge: theme.fg('error', theme.bold('[已中止]')),
            }
        case 'done':
            return {
                label: '已完成',
                badge: theme.fg('success', theme.bold('[已完成]')),
            }
        default:
            return {
                label: '空闲',
                badge: theme.fg('dim', '[空闲]'),
            }
    }
}

function buildHeaderStats(
    snapshot: BoardSnapshot,
    availableWidth: number,
    theme: BoardTheme,
): string {
    const duration = formatDuration(snapshot.elapsedMs)
    const parts: string[] = []
    if (snapshot.turns > 0) parts.push(`第${snapshot.turns}轮`)
    if (snapshot.toolCount > 0) parts.push(`${snapshot.toolCount}工具`)
    if (snapshot.touchedFilesCount > 0) {
        parts.push(`改${snapshot.touchedFilesCount}文件`)
    }
    parts.push(duration)
    const full = parts.join(' · ')
    if (visibleWidth(full) <= Math.floor(availableWidth * 0.45)) {
        return theme.fg('dim', full)
    }

    const medium =
        snapshot.touchedFilesCount > 0
            ? `${snapshot.touchedFilesCount}文件 · ${duration}`
            : duration
    if (visibleWidth(medium) <= Math.floor(availableWidth * 0.4)) {
        return theme.fg('dim', medium)
    }
    return theme.fg('dim', duration)
}

interface LiveDisplayRow {
    icon: string
    tag: string
    text: string
    duration: string
    tone: 'live' | 'subagent' | 'warning' | 'done' | 'error'
}

function buildLiveRows(
    snapshot: BoardSnapshot,
    now: number,
    spinner: string,
): LiveDisplayRow[] {
    const rows: LiveDisplayRow[] = []

    if (snapshot.waitingPrompt) {
        rows.push({
            icon: '!',
            tag: '确认',
            text: snapshot.waitingPrompt.title,
            duration: formatDuration(now - snapshot.waitingPrompt.startedAt),
            tone: 'warning',
        })
    }

    if (snapshot.status === 'compacting' && snapshot.phase) {
        rows.push({
            icon: spinner,
            tag: '会话',
            text: snapshot.phase.label,
            duration: formatDuration(now - snapshot.phase.startedAt),
            tone: 'warning',
        })
    }

    for (const tool of snapshot.runningTools) {
        rows.push({
            icon: spinner,
            tag: tool.toolName,
            text: tool.summary || '运行中…',
            duration: formatDuration(now - tool.startedAt),
            tone: 'live',
        })
    }

    for (const bg of snapshot.backgroundRuns) {
        rows.push({
            icon: spinner,
            tag: '后台',
            text: bg.label,
            duration: formatDuration(now - bg.startedAt),
            tone: 'subagent',
        })
    }

    if (rows.length === 0) {
        if (snapshot.status === 'done') {
            const summaryParts: string[] = []
            if (snapshot.touchedFilesCount > 0) {
                summaryParts.push(`改 ${snapshot.touchedFilesCount} 文件`)
            }
            if (snapshot.toolCount > 0) {
                summaryParts.push(`${snapshot.toolCount} 次工具调用`)
            }
            rows.push({
                icon: '✓',
                tag: '完成',
                text:
                    summaryParts.length > 0
                        ? summaryParts.join(' · ')
                        : '本轮对话已完成',
                duration: formatDuration(snapshot.elapsedMs),
                tone: 'done',
            })
        } else if (snapshot.status === 'aborted') {
            rows.push({
                icon: '✕',
                tag: '中止',
                text: '本轮执行已手动中止',
                duration: formatDuration(snapshot.elapsedMs),
                tone: 'error',
            })
        } else if (snapshot.phase) {
            rows.push({
                icon: spinner,
                tag: '阶段',
                text: snapshot.phase.label,
                duration: formatDuration(now - snapshot.phase.startedAt),
                tone: 'live',
            })
        }
    }

    return rows
}

function renderLiveRow(
    row: LiveDisplayRow,
    innerWidth: number,
    theme: BoardTheme,
): string {
    const iconColor =
        row.tone === 'warning'
            ? 'warning'
            : row.tone === 'done'
              ? 'success'
              : row.tone === 'error'
                ? 'error'
                : row.tone === 'subagent'
                  ? 'warning'
                  : 'accent'
    const textColor =
        row.tone === 'warning'
            ? 'warning'
            : row.tone === 'done'
              ? 'muted'
              : row.tone === 'error'
                ? 'error'
                : 'text'
    const left =
        `${theme.fg(iconColor, row.icon)} ` +
        `${theme.fg('dim', `[${row.tag}]`)} ` +
        `${theme.fg(textColor, row.text)}`
    const right = theme.fg(
        row.tone === 'warning' || row.tone === 'subagent' ? 'warning' : 'dim',
        row.duration,
    )
    return composeRow(left, right, innerWidth)
}

function renderRecentRow(
    item: RecentTool,
    innerWidth: number,
    theme: BoardTheme,
): string {
    const icon = item.ok ? theme.fg('success', '✓') : theme.fg('error', '✕')
    const detail = item.summary ? ` ${item.summary}` : ''
    const left =
        `${icon} ${theme.fg('dim', item.toolName)}` +
        theme.fg(item.ok ? 'muted' : 'error', detail)
    const right = theme.fg('dim', formatShortDuration(item.durationMs))
    return composeRow(left, right, innerWidth)
}

function frameLines(
    contentLines: string[],
    width: number,
    borderColor: 'borderMuted' | 'warning',
    theme: BoardTheme,
): string[] {
    const horizontal = '─'.repeat(Math.max(0, width - 2))
    const top = theme.fg(borderColor, `╭${horizontal}╮`)
    const bottom = theme.fg(borderColor, `╰${horizontal}╯`)
    const side = theme.fg(borderColor, '│')
    const innerWidth = Math.max(1, width - 4)
    const body = contentLines.map(
        (line) => `${side} ${padRight(line, innerWidth)} ${side}`,
    )
    return [top, ...body, bottom]
}

export function renderBoard(
    snapshot: BoardSnapshot,
    theme: BoardTheme,
    width: number,
    options: BoardRenderOptions,
): string[] {
    if (!snapshot.visible || !Number.isFinite(width) || width <= 0) return []

    const spinner =
        SPINNER_FRAMES[options.spinnerFrame % SPINNER_FRAMES.length]!
    const { badge } = statusMeta(snapshot.status, theme)
    const liveRows = buildLiveRows(snapshot, options.now, spinner)

    // 极窄终端直接渲染单行无框摘要，避免边框占去全部空间。
    if (width < 28) {
        const primary = liveRows[0]
        const text = primary
            ? `${badge} ${primary.tag} ${primary.duration}`
            : `${badge} ${formatDuration(snapshot.elapsedMs)}`
        return [truncateToWidth(text, width, '…')]
    }

    const innerWidth = width - 4
    const borderColor =
        snapshot.status === 'waiting' ? 'warning' : 'borderMuted'
    const collapsed = options.collapsed || options.mode === 'single'

    if (collapsed) {
        const caret = `${theme.fg('dim', '▸')} `
        const primary = liveRows[0]
        const extra = liveRows.length > 1 ? ` +${liveRows.length - 1}` : ''
        const liveSummary =
            primary && innerWidth >= 44
                ? ` ${theme.fg('dim', '│')} ${theme.fg(
                      primary.tone === 'warning' ? 'warning' : 'accent',
                      `${primary.icon} ${primary.tag}: ${primary.text}${extra}`,
                  )}`
                : ''
        const goalBudget =
            liveSummary.length > 0
                ? Math.max(12, Math.floor(innerWidth * 0.42))
                : innerWidth
        const goalText = theme.bold(
            truncateToWidth(snapshot.goal, goalBudget, '…'),
        )
        const left = `${caret}${badge} ${goalText}${liveSummary}`
        const right = theme.fg('dim', formatDuration(snapshot.elapsedMs))
        return frameLines(
            [composeRow(left, right, innerWidth)],
            width,
            borderColor,
            theme,
        )
    }

    const lines: string[] = []
    const rightStats = buildHeaderStats(snapshot, innerWidth, theme)
    const headLeft = `${theme.fg('dim', '▾')} ${badge} ${theme.bold(snapshot.goal)}`
    lines.push(composeRow(headLeft, rightStats, innerWidth))

    const shownLive = liveRows.slice(0, MAX_LIVE_ITEMS)
    for (const row of shownLive) {
        lines.push(renderLiveRow(row, innerWidth, theme))
    }
    if (liveRows.length > MAX_LIVE_ITEMS) {
        const more = liveRows.length - MAX_LIVE_ITEMS
        lines.push(theme.fg('dim', `  … 还有 ${more} 项运行中`))
    }

    if (options.mode === 'full' && snapshot.recent.length > 0) {
        const maxRecent = width < 80 ? 2 : MAX_RECENT_ITEMS
        lines.push(theme.fg('dim', '┄'.repeat(innerWidth)))
        for (const item of snapshot.recent.slice(0, maxRecent)) {
            lines.push(renderRecentRow(item, innerWidth, theme))
        }
    }

    return frameLines(lines, width, borderColor, theme)
}
