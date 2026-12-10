import assert from 'node:assert/strict'
import test from 'node:test'
import { visibleWidth } from '@earendil-works/pi-tui'
import {
    compactPath,
    formatShortDuration,
    renderBoard,
    sanitizeInline,
    SessionBoard,
    summarizePrompt,
    summarizeToolArgs,
    type BoardTheme,
} from '../src/board.ts'

const plainTheme: BoardTheme = {
    fg: (_color, text) => text,
    bold: (text) => text,
    strikethrough: (text) => text,
}

test('文本与路径工具函数能清理控制序列并保留关键信息', () => {
    assert.equal(sanitizeInline('\x1b[31mhello\x1b[0m\n  world'), 'hello world')
    assert.equal(
        summarizePrompt('\n  重构模型发现缓存策略  \n第二行细节'),
        '重构模型发现缓存策略',
    )
    assert.equal(
        compactPath(
            '/Users/yu/projects/github_projects/pi-kit/src/board.ts',
            26,
        ),
        '…/pi-kit/src/board.ts',
    )
    assert.equal(
        summarizeToolArgs('bash', {
            command: 'npm test -- tests/board.test.ts',
        }),
        'npm test -- tests/board.test.ts',
    )
    assert.equal(
        summarizeToolArgs('edit', { path: 'src/board.ts' }),
        'src/board.ts',
    )
    assert.equal(
        summarizeToolArgs('grep', { pattern: 'setWidget', path: 'src' }),
        'setWidget (src)',
    )
    assert.equal(formatShortDuration(50), '<0.1s')
    assert.equal(formatShortDuration(450), '0.5s')
    assert.equal(formatShortDuration(12_000), '12s')
})

test('SessionBoard 完整追踪目标、阶段、并行工具、改动文件与最近轨迹', () => {
    const board = new SessionBoard()
    assert.equal(board.isVisible, false)
    assert.equal(board.snapshot(0).status, 'idle')

    board.setPrompt('修复状态栏窄屏截断问题', 1_000)
    board.startAgent(1_000)
    board.startTurn(1_100)
    assert.equal(board.snapshot(2_000).status, 'running')
    assert.equal(board.snapshot(2_000).goal, '修复状态栏窄屏截断问题')

    board.recordModelDelta('thinking', 2_000)
    assert.equal(board.snapshot(2_500).status, 'thinking')

    board.recordModelDelta('text', 3_000)
    assert.equal(board.snapshot(3_200).status, 'streaming')

    board.startTool('t1', 'read', { path: 'src/status.ts' }, 4_000)
    board.startTool('t2', 'edit', { path: 'src/status.ts' }, 4_100)
    board.startTool('t3', 'edit', { path: 'src/status.ts' }, 4_200)
    board.startTool('t4', 'write', { path: 'tests/extra.test.ts' }, 4_300)
    board.startTool('t5', 'bash', { command: 'npm test' }, 4_400)

    const live = board.snapshot(5_000)
    assert.equal(live.status, 'running')
    assert.equal(live.runningTools.length, 5)
    assert.equal(live.toolCount, 5)

    // 失败的写文件不应计入已改文件数
    board.endTool('t4', true, 5_100, 800)
    board.endTool('t1', false, 5_200, 1_200)
    board.endTool('t2', false, 5_300, 1_200)
    board.endTool('t3', false, 5_400, 1_200)
    board.endTool('t5', false, 6_000, 1_600)

    const settled = board.settleAgent(false, 6_000)
    assert.equal(settled, true)

    const done = board.snapshot(10_000)
    assert.equal(done.status, 'done')
    assert.equal(done.elapsedMs, 5_000)
    assert.equal(done.touchedFilesCount, 1)
    assert.equal(done.recent.length, 3)
    assert.equal(done.recent[0]?.toolName, 'bash')
    assert.equal(done.recent[0]?.ok, true)
})

test('SessionBoard 正确处理等待确认、压缩上下文、后台任务与中止状态', () => {
    const board = new SessionBoard()
    board.setPrompt('检查发布流程', 0)
    board.startAgent(0)

    board.startPromptWait('confirm', '是否推送到远端？', 1_000)
    assert.equal(board.snapshot(2_000).status, 'waiting')
    board.endPromptWait()

    board.startCompacting(2_500)
    assert.equal(board.snapshot(3_000).status, 'compacting')
    board.endCompacting()

    board.startBackground('bg-1', 'reviewer · 检查变更', 3_000)
    assert.equal(board.settleAgent(false, 4_000), false)
    assert.equal(board.snapshot(5_000).status, 'running')
    assert.equal(board.snapshot(5_000).backgroundRuns.length, 1)

    assert.equal(board.endBackground('bg-1'), true)
    board.holdForWake(6_000)
    assert.equal(board.isActive, true)
    assert.equal(board.snapshot(7_000).status, 'running')

    board.finishRound(6_000)
    assert.equal(board.isActive, false)
    assert.equal(board.snapshot(12_000).elapsedMs, 6_000)
    assert.equal(board.snapshot(12_000).status, 'done')

    // 中止状态
    board.startAgent(20_000)
    board.settleAgent(true, 22_000)
    assert.equal(board.snapshot(25_000).status, 'aborted')
})

test('renderBoard 在不同模式、折叠和宽度下严格遵守宽度约束', () => {
    const board = new SessionBoard()
    board.setPrompt('重构模型发现模块的缓存策略，并补齐单元测试和文档', 0)
    board.startAgent(0)
    board.startTurn(100)
    for (let i = 1; i <= 5; i++) {
        board.startTool(
            `tool-${i}`,
            'bash',
            { command: `npm test -- tests/case-${i}.test.ts` },
            1_000 * i,
        )
    }
    board.endTool('tool-1', false, 6_000, 420)
    board.startBackground('bg-1', 'docs-reviewer · 校验配置示例', 7_000)

    const snapshot = board.snapshot(25_000)

    for (const width of [108, 72, 48, 24]) {
        for (const mode of ['full', 'compact', 'single'] as const) {
            for (const collapsed of [false, true]) {
                const lines = renderBoard(snapshot, plainTheme, width, {
                    mode,
                    collapsed,
                    now: 25_000,
                    spinnerFrame: 2,
                })
                assert.ok(lines.length > 0)
                for (const line of lines) {
                    assert.ok(
                        visibleWidth(line) <= width,
                        `width=${width} mode=${mode} collapsed=${collapsed} got=${visibleWidth(line)}: ${line}`,
                    )
                }
                if (width >= 28) {
                    assert.equal(visibleWidth(lines[0]!), width)
                    assert.equal(visibleWidth(lines.at(-1)!), width)
                }
            }
        }
    }

    const fullLines = renderBoard(snapshot, plainTheme, 96, {
        mode: 'full',
        collapsed: false,
        now: 25_000,
        spinnerFrame: 0,
    })
    const fullText = fullLines.join('\n')
    assert.match(fullText, /还有 1 项运行中/)
    assert.match(fullText, /┄/)
    assert.match(fullText, /✓ bash/)

    const compactLines = renderBoard(snapshot, plainTheme, 96, {
        mode: 'compact',
        collapsed: false,
        now: 25_000,
        spinnerFrame: 0,
    })
    assert.doesNotMatch(compactLines.join('\n'), /┄/)

    const singleLines = renderBoard(snapshot, plainTheme, 96, {
        mode: 'single',
        collapsed: false,
        now: 25_000,
        spinnerFrame: 0,
    })
    assert.equal(singleLines.length, 3)
})

test('等待确认状态使用 warning 边框高亮', () => {
    const board = new SessionBoard()
    board.setPrompt('发布新版本', 0)
    board.startAgent(0)
    board.startPromptWait('confirm', '确认写入配置？', 1_000)

    const colors: string[] = []
    const trackingTheme: BoardTheme = {
        fg: (color, text) => {
            colors.push(color)
            return text
        },
        bold: (text) => text,
        strikethrough: (text) => text,
    }

    const lines = renderBoard(board.snapshot(2_000), trackingTheme, 80, {
        mode: 'full',
        collapsed: false,
        now: 2_000,
        spinnerFrame: 0,
    })
    assert.ok(colors.includes('warning'))
    assert.match(lines.join('\n'), /\[等待确认\]/)
    assert.match(lines.join('\n'), /确认写入配置？/)
    assert.deepEqual(
        renderBoard(board.snapshot(2_000), trackingTheme, Number.NaN, {
            mode: 'full',
            collapsed: false,
            now: 2_000,
            spinnerFrame: 0,
        }),
        [],
    )
})
