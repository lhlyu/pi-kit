import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import type {
    ExtensionAPI,
    ExtensionCommandContext,
    ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import type { TuiMouseEvent, TuiMouseEventResult } from '@earendil-works/pi-tui'
import boardExtension from '../src/board-extension.ts'

interface WidgetComponent {
    render(width: number): string[]
    handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined
    invalidate(): void
    dispose?(): void
}

function harness(t: TestContext, mode: ExtensionContext['mode'] = 'tui') {
    const handlers = new Map<
        string,
        (event: unknown, ctx: ExtensionContext) => unknown
    >()
    const eventHandlers = new Map<string, (data: unknown) => void>()
    const commands = new Map<
        string,
        {
            description?: string
            getArgumentCompletions?: (
                prefix: string,
            ) => { value: string; label: string }[] | null
            handler: (
                args: string,
                ctx: ExtensionCommandContext,
            ) => Promise<void>
        }
    >()
    const shortcuts = new Map<
        string,
        {
            description?: string
            handler: (ctx: ExtensionContext) => Promise<void> | void
        }
    >()
    const notifications: { message: string; level: string }[] = []
    const widgetHistory: {
        placement: string | undefined
        mounted: boolean
    }[] = []
    let currentWidget: WidgetComponent | undefined
    let renderRequests = 0
    let now = 0
    let sessionId = 'session-1'
    let sessionFile: string | undefined
    let sessionName: string | undefined

    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
    const intervals = t.mock.method(globalThis, 'setInterval')
    t.mock.method(performance, 'now', () => now)

    const tui = {
        requestRender() {
            renderRequests++
        },
    }
    const theme = {
        fg: (_color: string, text: string) => text,
        bold: (text: string) => text,
        strikethrough: (text: string) => text,
    }

    const pi = {
        on(
            name: string,
            handler: (event: unknown, ctx: ExtensionContext) => unknown,
        ) {
            handlers.set(name, handler)
            return () => handlers.delete(name)
        },
        registerCommand(
            name: string,
            options: {
                description?: string
                getArgumentCompletions?: (
                    prefix: string,
                ) => { value: string; label: string }[] | null
                handler: (
                    args: string,
                    ctx: ExtensionCommandContext,
                ) => Promise<void>
            },
        ) {
            commands.set(name, options)
        },
        registerShortcut(
            shortcut: string,
            options: {
                description?: string
                handler: (ctx: ExtensionContext) => Promise<void> | void
            },
        ) {
            shortcuts.set(shortcut, options)
        },
        events: {
            on(channel: string, handler: (data: unknown) => void) {
                eventHandlers.set(channel, handler)
                return () => eventHandlers.delete(channel)
            },
            emit(channel: string, data: unknown) {
                eventHandlers.get(channel)?.(data)
            },
        },
    } as unknown as ExtensionAPI

    const ctx = {
        mode,
        sessionManager: {
            getSessionId: () => sessionId,
            getSessionFile: () => sessionFile,
            getSessionName: () => sessionName,
        },
        ui: {
            theme,
            notify(message: string, level = 'info') {
                notifications.push({ message, level })
            },
            setWidget(
                key: string,
                content:
                    | ((
                          tuiArg: typeof tui,
                          themeArg: typeof theme,
                      ) => WidgetComponent)
                    | undefined,
                options?: { placement?: string },
            ) {
                assert.equal(key, 'pi-kit:board')
                if (content === undefined) {
                    currentWidget?.dispose?.()
                    currentWidget = undefined
                    widgetHistory.push({
                        placement: options?.placement,
                        mounted: false,
                    })
                    return
                }
                currentWidget = content(tui, theme)
                widgetHistory.push({
                    placement: options?.placement,
                    mounted: true,
                })
            },
        },
    } as unknown as ExtensionCommandContext

    boardExtension(pi)
    t.after(() => handlers.get('session_shutdown')?.({}, ctx))

    return {
        handlers,
        eventHandlers,
        commands,
        shortcuts,
        notifications,
        widgetHistory,
        intervals,
        get renderRequests() {
            return renderRequests
        },
        get isMounted() {
            return currentWidget !== undefined
        },
        render(width = 96): string[] {
            return currentWidget ? currentWidget.render(width) : []
        },
        mouse(event: Partial<TuiMouseEvent>): TuiMouseEventResult | undefined {
            const fullEvent: TuiMouseEvent = {
                type: 'click',
                button: 'left',
                x: 2,
                y: 1,
                screenX: 2,
                screenY: 1,
                width: 96,
                height: currentWidget ? currentWidget.render(96).length : 0,
                shift: false,
                alt: false,
                ctrl: false,
                ...event,
            }
            return currentWidget?.handleMouse?.(fullEvent)
        },
        disposeWidget() {
            currentWidget?.dispose?.()
            currentWidget = undefined
        },
        async pressShortcut(shortcut: string) {
            await shortcuts.get(shortcut)?.handler(ctx)
        },
        emit(name: string, event: unknown = {}) {
            handlers.get(name)?.(event, ctx)
        },
        emitEvent(name: string, payload: unknown) {
            eventHandlers.get(name)?.(payload)
        },
        async runCommand(args: string) {
            await commands.get('board')?.handler(args, ctx)
        },
        setSessionId(id: string) {
            sessionId = id
        },
        setSessionFile(file: string | undefined) {
            sessionFile = file
        },
        setSessionName(name: string | undefined) {
            sessionName = name
        },
        tick(ms: number) {
            now += ms
            t.mock.timers.tick(ms)
        },
    }
}

test('工厂不启动计时器，仅注册事件与 /board 命令', (t) => {
    const h = harness(t)
    assert.equal(h.intervals.mock.callCount(), 0)
    assert.equal(h.isMounted, false)
    assert.ok(h.commands.has('board'))
    assert.ok(h.handlers.has('session_start'))
    assert.ok(h.handlers.has('before_agent_start'))
    assert.ok(h.handlers.has('tool_execution_start'))
    assert.ok(h.handlers.has('agent_settled'))
    assert.ok(h.handlers.has('session_shutdown'))
})

test('非 TUI 模式下不挂载 widget 也不启动计时器', (t) => {
    const h = harness(t, 'print')
    h.emit('session_start')
    h.emit('before_agent_start', {
        messageType: 'user',
        prompt: '运行测试',
    })
    h.emit('agent_start')
    h.emit('tool_execution_start', {
        toolCallId: 't1',
        toolName: 'bash',
        args: { command: 'npm test' },
    })

    assert.equal(h.widgetHistory.length, 0)
    assert.equal(h.intervals.mock.callCount(), 0)
})

test('任务执行期间在输入框上方挂载看板，完成后停止计时器并保留摘要', (t) => {
    const h = harness(t)
    h.emit('session_start')
    assert.equal(h.isMounted, false)

    h.emit('before_agent_start', {
        messageType: 'user',
        prompt: '补充任务看板扩展与测试',
    })
    h.emit('agent_start')
    h.emit('turn_start')

    assert.equal(h.isMounted, true)
    assert.equal(h.widgetHistory.at(-1)?.placement, 'aboveEditor')
    assert.equal(h.intervals.mock.callCount(), 1)

    h.emit('tool_execution_start', {
        toolCallId: 'c1',
        toolName: 'bash',
        args: { command: 'npm run typecheck' },
    })
    h.tick(1_000)

    const runningText = h.render(96).join('\n')
    assert.match(runningText, /\[执行中\]/)
    assert.match(runningText, /补充任务看板扩展与测试/)
    assert.match(runningText, /\[bash\] npm run typecheck/)
    assert.ok(h.renderRequests > 0)

    h.emit('tool_execution_end', {
        toolCallId: 'c1',
        toolName: 'bash',
        isError: false,
        durationMs: 1_000,
    })
    h.emit('agent_settled', { aborted: false })

    const reqAfterSettle = h.renderRequests
    h.tick(2_000)
    // 完成后不再有定时器刷新
    assert.equal(h.renderRequests, reqAfterSettle)
    assert.equal(h.isMounted, true)

    const doneText = h.render(96).join('\n')
    assert.match(doneText, /\[已完成\]/)
    assert.match(doneText, /1 次工具调用/)
})

test('后台子任务按会话过滤并在唤醒窗口后冻结总耗时', (t) => {
    const h = harness(t)
    h.setSessionId('session-a')
    h.setSessionFile('/tmp/session-a.jsonl')
    h.emit('session_start')
    h.emit('before_agent_start', {
        messageType: 'user',
        prompt: '并行调研代码',
    })
    h.emit('agent_start')

    // 其他会话的事件应被忽略
    h.emitEvent('subagent:async-started', {
        id: 'other-bg',
        sessionId: 'session-b',
        agent: 'other',
    })
    assert.doesNotMatch(h.render(96).join('\n'), /other/)

    h.emitEvent('subagent:async-started', {
        id: 'bg-1',
        sessionId: '/tmp/session-a.jsonl',
        agent: 'researcher',
        task: '检查扩展文档',
    })
    h.tick(2_000)
    assert.match(h.render(96).join('\n'), /\[后台\] researcher · 检查扩展文档/)

    h.emit('agent_settled', { aborted: false })
    assert.match(h.render(96).join('\n'), /\[执行中\]/)

    h.tick(1_000)
    h.emitEvent('subagent:async-complete', {
        id: 'bg-1',
        sessionId: '/tmp/session-a.jsonl',
        triggerTurn: true,
    })
    // 唤醒窗口内仍保持运行态
    assert.match(h.render(96).join('\n'), /等待任务继续/)

    // 超过 5 秒唤醒窗口后冻结为完成
    h.tick(5_000)
    const finalText = h.render(96).join('\n')
    assert.match(finalText, /\[已完成\]/)
    assert.match(finalText, /3s/)
})

test('/board 命令支持折叠、模式切换、显隐、清空与参数补全', async (t) => {
    const h = harness(t)
    const completions = h.commands.get('board')?.getArgumentCompletions?.('co')
    assert.deepEqual(
        completions?.map((item) => item.value),
        ['compact'],
    )

    h.emit('session_start')
    h.emit('before_agent_start', {
        messageType: 'user',
        prompt: '调试构建脚本',
    })
    h.emit('agent_start')
    h.emit('tool_execution_start', {
        toolCallId: 't1',
        toolName: 'edit',
        args: { path: 'src/index.ts' },
    })
    h.emit('tool_execution_end', {
        toolCallId: 't1',
        toolName: 'edit',
        isError: false,
        durationMs: 200,
    })

    // 折叠为单行框（顶边 + 1 行 + 底边 = 3 行）
    await h.runCommand('')
    assert.equal(h.render(96).length, 3)

    // 再次切换展开
    await h.runCommand('toggle')
    assert.ok(h.render(96).length > 3)

    // compact 模式隐藏最近轨迹分隔线
    await h.runCommand('compact')
    assert.doesNotMatch(h.render(96).join('\n'), /┄/)

    // single 模式固定 3 行
    await h.runCommand('single')
    assert.equal(h.render(96).length, 3)

    // full 模式恢复轨迹区
    await h.runCommand('full')
    assert.match(h.render(96).join('\n'), /┄/)

    // hide / show
    await h.runCommand('hide')
    assert.equal(h.isMounted, false)
    await h.runCommand('show')
    assert.equal(h.isMounted, true)

    // clear 清空看板
    await h.runCommand('clear')
    assert.equal(h.isMounted, false)

    // 无效参数给出用法提示
    await h.runCommand('unknown')
    assert.equal(h.notifications.length, 1)
    assert.match(h.notifications[0]!.message, /\/board/)
})

test('session_shutdown 清理 widget 并解绑后台事件', (t) => {
    const h = harness(t)
    h.emit('session_start')
    h.emit('before_agent_start', {
        messageType: 'user',
        prompt: '测试清理逻辑',
    })
    h.emit('agent_start')
    assert.equal(h.isMounted, true)

    h.emit('session_shutdown')
    assert.equal(h.isMounted, false)
    assert.equal(h.eventHandlers.size, 0)

    // 同一实例重新进入新会话后应恢复后台事件监听
    h.emit('session_start')
    assert.equal(h.eventHandlers.size, 2)
    h.emit('agent_start')
    h.emitEvent('subagent:async-started', {
        id: 'bg-after-restart',
        sessionId: 'session-1',
        agent: 'worker',
    })
    assert.match(h.render(96).join('\n'), /\[后台\] worker/)
})

test('后台完成先于 settled 时保持唤醒窗口，且新用户输入会取消旧窗口', (t) => {
    const h = harness(t)
    h.emit('session_start')
    h.emit('before_agent_start', {
        messageType: 'user',
        prompt: '第一轮任务',
    })
    h.emit('agent_start')
    h.emitEvent('subagent:async-started', {
        id: 'bg-1',
        sessionId: 'session-1',
        agent: 'helper',
    })
    h.tick(1_000)
    // 子任务先于父任务完成
    h.emitEvent('subagent:async-complete', {
        id: 'bg-1',
        sessionId: 'session-1',
        triggerTurn: true,
    })
    h.tick(2_000)
    h.emit('agent_settled', { aborted: false })
    assert.match(h.render(96).join('\n'), /等待任务继续/)

    // 窗口期内发起新任务，不应被旧窗口冻结
    h.emit('before_agent_start', {
        messageType: 'user',
        prompt: '第二轮新任务',
    })
    h.emit('agent_start')
    h.tick(6_000)
    const text = h.render(96).join('\n')
    assert.match(text, /第二轮新任务/)
    assert.match(text, /\[执行中\]/)
})

test('空闲状态压缩上下文结束后冻结耗时且停止刷新计时器', (t) => {
    const h = harness(t)
    h.emit('session_start')
    h.emit('session_before_compact')
    assert.equal(h.isMounted, true)
    assert.match(h.render(96).join('\n'), /\[压缩上下文\]/)
    h.tick(2_000)
    h.emit('session_compact')
    const reqs = h.renderRequests
    assert.match(h.render(96).join('\n'), /2s/)
    h.tick(5_000)
    assert.equal(h.renderRequests, reqs)
    assert.match(h.render(96).join('\n'), /2s/)
})

test('点击标题栏、Ctrl+Alt+B、单行展开及宿主 dispose 后重挂均可正常折叠展开', async (t) => {
    const h = harness(t)
    assert.ok(h.shortcuts.has('ctrl+alt+b'))

    h.emit('session_start')
    h.emit('before_agent_start', {
        messageType: 'user',
        prompt: '验证看板折叠交互',
    })
    h.emit('agent_start')
    h.emit('tool_execution_start', {
        toolCallId: 't1',
        toolName: 'bash',
        args: { command: 'npm test' },
    })

    const expandedHeight = h.render(96).length
    assert.ok(expandedHeight > 3)

    // 点击正文行不拦截，保留文本选区
    assert.equal(h.mouse({ type: 'press', y: 2 }), undefined)
    assert.equal(h.mouse({ type: 'click', y: 2 }), undefined)
    assert.equal(h.render(96).length, expandedHeight)

    // 左键点击标题栏（press + click）折叠
    assert.deepEqual(h.mouse({ type: 'press', y: 1 }), {
        handled: true,
        render: false,
    })
    assert.deepEqual(h.mouse({ type: 'click', y: 1 }), {
        handled: true,
        render: true,
    })
    assert.equal(h.render(96).length, 3)

    // 折叠态点击看板任意行展开
    assert.deepEqual(h.mouse({ type: 'press', y: 2 }), {
        handled: true,
        render: false,
    })
    assert.deepEqual(h.mouse({ type: 'click', y: 2 }), {
        handled: true,
        render: true,
    })
    assert.equal(h.render(96).length, expandedHeight)

    // 快捷键 Ctrl+Alt+B 折叠与展开
    await h.pressShortcut('ctrl+alt+b')
    assert.equal(h.render(96).length, 3)
    await h.pressShortcut('ctrl+alt+b')
    assert.equal(h.render(96).length, expandedHeight)

    // compact -> single 后再次切换应恢复到 compact 而非卡死在单行
    await h.runCommand('compact')
    await h.runCommand('single')
    assert.equal(h.render(96).length, 3)
    await h.runCommand('toggle')
    assert.equal(h.render(96).length, expandedHeight)

    // 宿主销毁 widget 后，再次折叠应自动重新挂载而不是静默失效
    h.disposeWidget()
    assert.equal(h.isMounted, false)
    await h.runCommand('toggle')
    assert.equal(h.isMounted, true)
    assert.equal(h.render(96).length, 3)
})
