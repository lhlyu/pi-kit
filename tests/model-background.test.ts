import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import {
    createAgentSession,
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
} from '@earendil-works/pi-coding-agent'
import type {
    ExtensionAPI,
    ExtensionContext,
    ProviderConfig,
} from '@earendil-works/pi-coding-agent'
import discoveryExtension from '../src/discovery-extension.ts'

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

const response = (ids: string[]) =>
    Response.json({ data: ids.map((id) => ({ id })) })

async function harness(
    t: TestContext,
    options: { fresh?: boolean; offline?: boolean } = {},
) {
    const agentDir = await mkdtemp(join(tmpdir(), 'pi-kit-background-'))
    const previousDir = process.env.PI_CODING_AGENT_DIR
    const previousOffline = process.env.PI_OFFLINE
    process.env.PI_CODING_AGENT_DIR = agentDir
    process.env.PI_OFFLINE = '0'
    const handlers = new Map<
        string,
        (event: unknown, ctx: ExtensionContext) => unknown
    >()
    const registrations = new Map<string, ProviderConfig>()
    const pi = {
        on(
            name: string,
            handler: (event: unknown, ctx: ExtensionContext) => unknown,
        ) {
            handlers.set(name, handler)
        },
        registerProvider(name: string, config: ProviderConfig) {
            registrations.set(name, config)
        },
    } as unknown as ExtensionAPI
    t.after(async () => {
        handlers.get('session_shutdown')?.({}, {} as ExtensionContext)
        if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR
        else process.env.PI_CODING_AGENT_DIR = previousDir
        if (previousOffline === undefined) delete process.env.PI_OFFLINE
        else process.env.PI_OFFLINE = previousOffline
        await rm(agentDir, { recursive: true, force: true })
    })
    await writeFile(
        join(agentDir, 'models.json'),
        JSON.stringify({
            providers: {
                relay: {
                    baseUrl: 'https://relay.example/v1',
                    api: 'openai-completions',
                    apiKey: 'configured-key',
                    discoverModels: true,
                    cacheTtlMinutes: options.fresh ? 5 : 0,
                    modelOverrides: { retained: { contextWindow: 32_000 } },
                },
            },
        }),
    )
    let requests = 0
    let request: typeof fetch = async () => response(['old', 'retained'])
    t.mock.method(globalThis, 'fetch', (...args: Parameters<typeof fetch>) => {
        requests++
        return request(...args)
    })
    // 首次没有缓存时，工厂仍等待发现结果，保证首次就能选择模型。
    await discoveryExtension(pi)
    assert.equal(requests, 1)
    handlers.get('session_shutdown')?.({}, {} as ExtensionContext)
    if (options.offline) process.env.PI_OFFLINE = '1'
    await discoveryExtension(pi)
    // 第二次加载只读缓存，不在工厂阶段发起网络请求。
    assert.equal(requests, 1)
    const runtime = await ModelRuntime.create({
        modelsPath: join(agentDir, 'models.json'),
        credentials: new InMemoryCredentialStore(),
        refreshOnCreate: false,
    })
    runtime.registerProvider('relay', registrations.get('relay')!)
    await runtime.refresh({ providers: ['relay'], allowNetwork: false })
    let pending: ReturnType<ModelRuntime['refresh']> | undefined
    const warnings: string[] = []
    const selected = runtime.getModel('relay', 'old')
    const ctx = {
        mode: 'tui',
        hasUI: true,
        model: selected,
        modelRegistry: {
            getProviderAuth: (name: string) => runtime.getAuth(name),
            refresh(options: Parameters<ModelRuntime['refresh']>[0]) {
                pending = runtime.refresh(options)
                return pending
            },
        },
        ui: { notify: (message: string) => warnings.push(message) },
    } as unknown as ExtensionContext
    const cacheDir = join(agentDir, 'pi-kit/cache/providers')
    const cachePath = join(cacheDir, (await readdir(cacheDir))[0]!)
    return {
        agentDir,
        runtime,
        ctx,
        selected,
        warnings,
        ids: () => runtime.getModels('relay').map((model) => model.id),
        cache: () => readFile(cachePath, 'utf8'),
        requests: () => requests,
        pending: () => pending,
        setRequest(value: typeof fetch) {
            request = value
        },
        start: () => handlers.get('session_start')!({}, ctx),
        stop: () => handlers.get('session_shutdown')!({}, ctx),
    }
}

test('过期缓存立即可用，会话启动不等待网络；后台成功替换目录并保留当前选择和覆盖配置', async (t) => {
    const h = await harness(t)
    const started = deferred<void>()
    const next = deferred<Response>()
    let key: string | null = null
    h.setRequest(async (_url, init) => {
        key = new Headers(init?.headers).get('authorization')
        started.resolve()
        return next.promise
    })
    assert.deepEqual(h.ids(), ['old', 'retained'])
    assert.equal(h.start(), undefined)
    await started.promise
    assert.deepEqual(h.ids(), ['old', 'retained'])
    assert.equal(key, 'Bearer configured-key')
    next.resolve(response(['new', 'retained']))
    assert.equal((await h.pending())?.errors.size, 0)
    assert.deepEqual(h.ids(), ['new', 'retained'])
    assert.equal(h.ctx.model, h.selected)
    assert.equal(h.ctx.model?.id, 'old')
    assert.equal(h.runtime.getModel('relay', 'retained')?.contextWindow, 32_000)
    assert.deepEqual(JSON.parse(await h.cache()).ids, ['new', 'retained'])
    assert.deepEqual(h.warnings, [])
    h.start()
    assert.equal(h.requests(), 2)
})

test('真实会话绑定扩展时不等待后台请求，更新目录后继续保留已选模型', async (t) => {
    const h = await harness(t)
    const started = deferred<void>()
    const next = deferred<Response>()
    h.setRequest(async () => {
        started.resolve()
        return next.promise
    })
    const loader = new DefaultResourceLoader({
        cwd: h.agentDir,
        agentDir: h.agentDir,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [discoveryExtension],
    })
    await loader.reload()
    assert.deepEqual(loader.getExtensions().errors, [])
    let background: ReturnType<ModelRuntime['refresh']> | undefined
    const refresh = h.runtime.refresh.bind(h.runtime)
    t.mock.method(
        h.runtime,
        'refresh',
        (options: Parameters<typeof refresh>[0]) => {
            const pending = refresh(options)
            if (options?.allowNetwork && options.providers?.includes('relay'))
                background = pending
            return pending
        },
    )
    const { session } = await createAgentSession({
        cwd: h.agentDir,
        agentDir: h.agentDir,
        modelRuntime: h.runtime,
        model: h.selected!,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(h.agentDir),
        settingsManager: SettingsManager.inMemory(),
        noTools: 'all',
    })
    t.after(async () => {
        await session.extensionRunner.emit({
            type: 'session_shutdown',
            reason: 'quit',
        })
        session.dispose()
    })
    await session.bindExtensions({ mode: 'print' })
    await started.promise
    assert.equal(session.model?.id, 'old')
    assert.deepEqual(h.ids(), ['old', 'retained'])
    next.resolve(response(['retained']))
    assert.ok(background)
    assert.equal((await background).errors.size, 0)
    assert.deepEqual(h.ids(), ['retained'])
    assert.equal(session.model?.id, 'old')
})

test('后台刷新失败保留缓存和目录，警告不泄露底层响应', async (t) => {
    const h = await harness(t)
    const before = await h.cache()
    h.setRequest(async () => {
        throw new Error('Authorization: secret-response')
    })
    h.start()
    assert.equal((await h.pending())?.errors.size, 1)
    assert.deepEqual(h.ids(), ['old', 'retained'])
    assert.equal(await h.cache(), before)
    assert.equal(h.warnings.length, 1)
    assert.match(h.warnings[0]!, /后台模型发现失败.*缓存/)
    assert.ok(!h.warnings[0]!.includes('secret'))
})

test('关闭或重载取消后台刷新，忽略取消的迟到响应不写缓存或发布目录', async (t) => {
    const h = await harness(t)
    const before = await h.cache()
    const started = deferred<void>()
    const late = deferred<Response>()
    let signal: AbortSignal | undefined
    h.setRequest(async (_url, init) => {
        signal = init?.signal ?? undefined
        started.resolve()
        return late.promise
    })
    h.start()
    await started.promise
    h.stop()
    h.stop()
    assert.equal(signal?.aborted, true)
    assert.equal((await h.pending())?.aborted, true)
    late.resolve(response(['late']))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(h.ids(), ['old', 'retained'])
    assert.equal(await h.cache(), before)
    assert.deepEqual(h.warnings, [])
})

test('后台总超时会取消等待，保留目录并报告一次失败', async (t) => {
    const h = await harness(t)
    const before = await h.cache()
    const started = deferred<void>()
    const late = deferred<Response>()
    const deadline = new AbortController()
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
        ms === 10_000 ? deadline.signal : timeout(ms),
    )
    let signal: AbortSignal | undefined
    h.setRequest(async (_url, init) => {
        signal = init?.signal ?? undefined
        started.resolve()
        return late.promise
    })
    h.start()
    await started.promise
    deadline.abort(new DOMException('Timeout', 'TimeoutError'))
    assert.equal((await h.pending())?.aborted, true)
    assert.equal(signal?.aborted, true)
    assert.deepEqual(h.warnings, [
        'pi-kit：后台模型发现超时，未完成的刷新继续使用缓存',
    ])
    late.resolve(response(['late']))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(h.ids(), ['old', 'retained'])
    assert.equal(await h.cache(), before)
})

test('原生手动刷新可取代后台请求，旧响应不会覆盖较新的结果', async (t) => {
    const h = await harness(t)
    const started = deferred<void>()
    const late = deferred<Response>()
    h.setRequest(async () => {
        started.resolve()
        return late.promise
    })
    h.start()
    await started.promise
    h.setRequest(async () => response(['latest']))
    const manual = await h.runtime.refresh({
        providers: ['relay'],
        allowNetwork: true,
        force: true,
    })
    assert.equal(manual.errors.size, 0)
    await h.pending()
    late.resolve(response(['obsolete']))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(h.ids(), ['latest'])
    assert.deepEqual(JSON.parse(await h.cache()).ids, ['latest'])
    assert.deepEqual(h.warnings, [])
})

for (const options of [{ fresh: true }, { offline: true }]) {
    test(`${options.fresh ? '新鲜' : '离线'}缓存不会触发后台网络刷新`, async (t) => {
        const h = await harness(t, options)
        h.start()
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(h.pending(), undefined)
        assert.equal(h.requests(), 1)
        assert.deepEqual(h.ids(), ['old', 'retained'])
    })
}
