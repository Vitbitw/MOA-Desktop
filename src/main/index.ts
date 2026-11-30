import crypto from 'node:crypto'
import { app, BrowserWindow, ipcMain, Menu, clipboard } from 'electron'
import path from 'path'
import { getDatabase } from './db/database'
import { readAppSettings, updateRawAppSettings } from './config/appSettings'
import { handleIpc, handleIpcRaw } from './ipc/handle'
import { IPC, IPC_EVENT } from '../shared/ipc-channels'
import type { AppSettings, SubOutputUpdate, AggregationChunk, UsageSummary, UsageRange, UsageGroupBy, UsageToday, UsageRow, ToastData, GenerateExpertsRequest, ProviderUpdatePatch, ProviderAccountPatch, ProviderAccountInput, Provider } from '../shared/types'
import { DEFAULT_HOST, DEFAULT_PORT } from '../shared/defaults'
import { applyGatewayServer, stopGatewayServer } from './gateway/server'
import { initUiBridge } from './uiBridge'
import { getAllProviders, addProvider, removeProvider, fetchAndCacheModels, seedBuiltInProviders, updateProvider, updateProviderKey, addProviderAccount, updateProviderAccount, removeProviderAccount, setActiveProviderAccount, backfillProviderBilling } from './providers/providerManager'
import { getMoaConfig, setMoaConfig, loadMoaConfigFromDb } from './moa/moaConfig'
import { executeMoA, executeMoAWithEvents } from './moa/moaEngine'
import type { MoaResponse } from './moa/moaEngine'
import { generateExpertTeam } from './moa/expertTeamGenerator'
import { createThrottledEmitter, STREAM_PUSH_INTERVAL_MS } from './moa/streamThrottle'
import type { ThrottledEmitter } from './moa/streamThrottle'
import { generateTitle } from './title/titleGenerator'
import { buildUsageEntries, sumUsage } from './moa/usage'
import { createUsageWindow, destroyUsageWindow, setOpenUsageHandler, syncUsageWindow } from './usage/usageWindow'
import { invalidateProxyCache } from './local/fetchProxy'
import { loginToCommandCode, logoutCommandCode, getMonitorStatus, refreshCommandCodeUsage, usageApiKeyKey } from './monitoring/commandCode'
import { loginToMimo, refreshMimoUsage } from './monitoring/mimo'
import { loginToDeepSeek, logoutDeepSeek, getDeepSeekStatus, refreshDeepSeekUsage } from './monitoring/deepseek'
import { logoutOpenCode, getOpenCodeStatus, refreshOpenCodeUsage } from './monitoring/opencode'
import { getCumulativeUsage, clearCumulativeUsage } from './monitoring/usageAccumulator'
import { saveUsageSnapshot, getUsageSnapshot, clearUsageSnapshot } from './monitoring/snapshotStore'
import { startUsageCollector, stopUsageCollector, getCollectorStatus, markUsageCollected } from './monitoring/collector'
import { saveUsageCredential } from './store/key-store'
import type { RemoteUsageSource } from '../shared/types'

// ── 系统边界防御：stdout/stderr 管道断裂（EPIPE）──
// 应用从终端/脚本启动时，父进程先退出或控制台关闭后管道即不可写。
// 此后任意 console.log（如退出时的 stopGatewayServer）都会抛未捕获异常，
// Electron 会弹出「A JavaScript error occurred in the main process」错误框。
// EPIPE 是该场景的正常现象，吞掉；其他流错误照常抛出。
for (const stream of [process.stdout, process.stderr] as const) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err
  })
}

let mainWindow: BrowserWindow | null = null

/**
 * 安全向主窗口发送 IPC 事件：窗口未创建 / 已销毁或发送失败时静默丢弃。
 * UI 通知属非关键路径——主窗口在 MoA 执行中途被关闭时，
 * 'Object has been destroyed' 不得冒泡打断落库、记账与收尾流程。
 */
function safeSendMain(channel: string, ...args: unknown[]): void {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(channel, ...args)
    }
  } catch {
    // 窗口销毁竞态：通知丢失即为预期结果
  }
}

// ── 用量监控状态 ──
// MoA 任务是否正在执行（用于今日用量悬浮窗的 running 状态）
let moaRunning = false

/** request_logs 表行结构（含 models 列） */
interface RequestLogRow {
  request_id: string
  timestamp: number
  client_ip: string
  source: string
  moa_mode: string
  sub_count: number
  prompt_tokens: number
  completion_tokens: number
  cost: number
  duration_ms: number
  success: number
  error_detail: string | null
  models: string | null
}

/** 解析 request_logs.models 明细列：null / 空 / 损坏 / 非数组 → null（调用方按「无明细」处理，仅计入 totals） */
function parseRequestLogModels(raw: string | null): Array<{ modelId: string; providerId?: string; accountId?: string; prompt: number; completion: number; cost: number }> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null
  } catch {
    return null
  }
}

/**
 * 广播用量更新事件，通知渲染进程重新拉取用量数据。
 * 桌面用量悬浮窗同步收到无参信号（渲染端自行拉取数据）。
 */
function broadcastUsageUpdate() {
  safeSendMain(IPC_EVENT.USAGE_UPDATED)
  syncUsageWindow()
}

/** 向主窗口推送一条悬浮通知（渲染进程全局 ToastCenter 展示） */
function sendToastToRenderer(data: ToastData): void {
  safeSendMain(IPC_EVENT.RENDERER_TOAST, data)
}

/** 记录一次标题生成的用量日志（source='title'）；tokenUsage 缺失则跳过 */
function recordTitleUsage(modelId: string, providerId: string, tokenUsage?: { prompt: number; completion: number }): void {
  if (!tokenUsage) return
  try {
    const entries = buildUsageEntries([{
      modelId,
      providerId,
      role: 'title',
      prompt: tokenUsage.prompt,
      completion: tokenUsage.completion
    }])
    getDatabase().exec(
      `INSERT INTO request_logs (request_id, timestamp, client_ip, source, moa_mode, sub_count, prompt_tokens, completion_tokens, cost, duration_ms, success, error_detail, models)
       VALUES (?, ?, '127.0.0.1', 'title', 'direct', 1, ?, ?, ?, 0, 1, NULL, ?)`,
      [
        crypto.randomUUID(),
        Date.now(),
        tokenUsage.prompt,
        tokenUsage.completion,
        0,
        JSON.stringify(entries)
      ]
    )
    broadcastUsageUpdate()
  } catch (err) {
    console.error('[Main] failed to record title usage:', err)
  }
}

/**
 * 读取设置；若已启用桌面用量悬浮窗则创建（app.whenReady / activate 时调用）。
 * 悬浮窗创建失败不阻塞启动，故保留兜底捕获。
 */
function maybeCreateUsageOverlay() {
  try {
    const settings = readAppSettings()
    if (settings.display?.usageOverlay) {
      createUsageWindow(settings)
    }
  } catch (err) {
    console.error('[Main] failed to create usage overlay:', err)
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  if (process.env.NODE_ENV === 'development' || !app.isPackaged) {
    mainWindow.loadURL('http://localhost:5173')
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // 主窗口关闭时销毁悬浮窗并失效主窗口引用，保证 window-all-closed 能正常退出应用
  mainWindow.on('closed', () => {
    destroyUsageWindow()
    mainWindow = null
  })
}

function createApplicationMenu() {
  const isMac = process.platform === 'darwin'
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{
      label: 'MoA Desktop',
      submenu: [
        { role: 'about' as const, label: '关于 MoA Desktop' },
        { type: 'separator' as const },
        { role: 'quit' as const, label: '退出' }
      ]
    }] : []),
    {
      label: '文件',
      submenu: [
        {
          label: '新建对话',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            safeSendMain(IPC_EVENT.MENU_NEW_CONVERSATION)
          }
        },
        { type: 'separator' as const },
        {
          label: '设置',
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            safeSendMain(IPC_EVENT.MENU_OPEN_SETTINGS)
          }
        },
        { type: 'separator' as const },
        ...(isMac ? [] : [{ role: 'quit' as const, label: '退出' }])
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' as const, label: '撤销' },
        { role: 'redo' as const, label: '重做' },
        { type: 'separator' as const },
        { role: 'cut' as const, label: '剪切' },
        { role: 'copy' as const, label: '复制' },
        { role: 'paste' as const, label: '粘贴' },
        { role: 'selectAll' as const, label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload' as const, label: '重新加载' },
        { role: 'forceReload' as const, label: '强制重新加载' },
        { role: 'toggleDevTools' as const, label: '开发者工具' },
        { type: 'separator' as const },
        { role: 'resetZoom' as const, label: '重置缩放' },
        { role: 'zoomIn' as const, label: '放大' },
        { role: 'zoomOut' as const, label: '缩小' },
        { type: 'separator' as const },
        { role: 'togglefullscreen' as const, label: '全屏' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize' as const, label: '最小化' },
        { role: 'close' as const, label: '关闭' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: 'MoA 网关地址',
          click: () => {
            // 从 DB 读真实网关设置（用户可能改过 host/port/关闭网关）
            const { gateway } = readAppSettings()
            const url = gateway.enabled
              ? `http://${gateway.host}:${gateway.port}`
              : `http://${DEFAULT_HOST}:${DEFAULT_PORT} (网关未启用)`
            clipboard.writeText(gateway.enabled ? `http://${gateway.host}:${gateway.port}` : '')
            safeSendMain(IPC_EVENT.MENU_COPY_GATEWAY_URL, url)
          }
        }
      ]
    }
  ]
  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

function registerIpcHandlers() {
  // ── Config / Providers ──
  handleIpc(IPC.CONFIG_GET_PROVIDERS, () => getAllProviders())

  handleIpc(IPC.CONFIG_ADD_PROVIDER, (_e, data: { name: string; baseUrl: string; apiKey: string; billing?: 'usage' | 'plan'; plan?: { amount: number; currency: 'USD' | 'CNY'; anchorTs?: number } }) =>
    addProvider(data.name, data.baseUrl, data.apiKey, {
      billing: data.billing,
      plan: data.plan
    })
  )

  handleIpc(IPC.CONFIG_REMOVE_PROVIDER, (_e, id: string) => {
    removeProvider(id)
  })

  // allowEmpty：手动「获取模型列表」是显式要求最新，厂商返回空列表时如实清空并广播；
  // 定价探查（缺省）只把结果当关键词，空列表保留本地缓存
  handleIpc(IPC.CONFIG_GET_MODELS, (_e, providerId: string) => fetchAndCacheModels(providerId, { allowEmpty: true }))

  // T1：编辑厂商来源级字段（名称 / API 地址；仅 patch 传入字段更新）
  handleIpc(IPC.PROVIDERS_UPDATE, (_e, id: string, patch: ProviderUpdatePatch) =>
    updateProvider(id, patch)
  )

  // 改某账号的 API 密钥 —— 账号级单条语义（入参 accountId，只写本账号）
  handleIpc(IPC.PROVIDERS_UPDATE_KEY, (_e, accountId: string, apiKey: string) => {
    updateProviderKey(accountId, apiKey)
  })

  // ── 厂商账号（v5：一个来源可挂无限个账号，通道 / 订阅费 / Key 各归各的账号）──
  handleIpc(IPC.PROVIDERS_ADD_ACCOUNT, (_e, providerId: string, input: ProviderAccountInput) =>
    addProviderAccount(providerId, input)
  )

  handleIpc(IPC.PROVIDERS_UPDATE_ACCOUNT, (_e, accountId: string, patch: ProviderAccountPatch) =>
    updateProviderAccount(accountId, patch)
  )

  handleIpc(IPC.PROVIDERS_REMOVE_ACCOUNT, (_e, accountId: string) => {
    removeProviderAccount(accountId)
  })

  handleIpc(IPC.PROVIDERS_SET_ACTIVE_ACCOUNT, (_e, providerId: string, accountId: string) => {
    setActiveProviderAccount(providerId, accountId)
  })

  // ── Conversations ──
  handleIpc(IPC.DB_GET_CONVERSATIONS, () =>
    getDatabase().query('SELECT * FROM conversations ORDER BY updated_at DESC')
  )

  handleIpc(IPC.DB_DELETE_CONVERSATION, (_e, id: string) => {
    getDatabase().exec('DELETE FROM messages WHERE conversation_id = ?', [id])
    getDatabase().exec('DELETE FROM conversations WHERE id = ?', [id])
  })

  handleIpc(IPC.DB_GET_MESSAGES, (_e, conversationId: string) =>
    getDatabase().query(
      'SELECT * FROM messages WHERE conversation_id = ? ORDER BY timestamp',
      [conversationId]
    )
  )

  // ── Settings ──
  handleIpc(IPC.SETTINGS_GET_ALL, () => readAppSettings())

  handleIpc(IPC.SETTINGS_SET, (_e, key: string, value: unknown) => {
    const current = updateRawAppSettings((raw) => {
      if (key === 'display') {
        // display.usageOverlayPos 由主进程维护（悬浮窗拖拽回写，见 usageWindow.saveUsageOverlayPos），
        // 渲染端整块覆盖携带的快照可能过期 → 写入时保留主进程当前值，忽略 payload 中的该字段
        const incoming = { ...((value ?? {}) as Record<string, unknown>) }
        delete incoming.usageOverlayPos
        const prevPos = (raw.display as Record<string, unknown> | undefined)?.usageOverlayPos
        if (prevPos !== undefined) incoming.usageOverlayPos = prevPos
        raw.display = incoming
        return
      }
      raw[key] = value
    })

    // ── MoA 网关设置变更 → 运行态即时生效（enabled/host/port）──
    if (key === 'gateway') {
      applyGatewayServer()
        .then((actualPort) => {
          if (actualPort === null) return
          // 端口被占用时网关自动顺延：反馈实际监听端口，避免「改了设置但没生效」的错觉
          const { port } = readAppSettings().gateway
          if (actualPort !== port) {
            sendToastToRenderer({
              type: 'warning',
              title: '网关端口被占用',
              message: `网关端口 ${port} 被占用，实际监听 ${actualPort}`
            })
          }
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          console.error('[Main] Gateway apply failed:', msg)
          sendToastToRenderer({ type: 'error', title: '网关启动失败', message: msg })
        })
    }

    // ── 网络代理变更 → 清除代理缓存 ──
    if (key === 'network') {
      invalidateProxyCache()
    }

    // ── 桌面用量悬浮窗开关联动 ──
    if (key === 'display') {
      const display = (value as Partial<AppSettings['display']>) ?? {}
      if (display.usageOverlay === true) {
        createUsageWindow(current)
      } else if (display.usageOverlay === false) {
        destroyUsageWindow()
      }
    }
  })

  // ── MoA Config ──
  ipcMain.handle(IPC.MOA_GET_CONFIG, () => {
    return getMoaConfig()
  })

  handleIpc(IPC.MOA_SET_CONFIG, (_e, config) => setMoaConfig(config))

  // ── 主席团专家团生成（AI 规划专家角色）──
  handleIpc(IPC.MOA_GENERATE_EXPERTS, (_e, req: GenerateExpertsRequest) => generateExpertTeam(req))

  // ── MoA Send Message ──
  handleIpcRaw(IPC.MOA_SEND_MESSAGE, async (_e, msg: {
    conversationId?: string
    title?: string
    content: string
    mode: string
  }) => {
    moaRunning = true
    try {
      const db = getDatabase()
      let convId = msg.conversationId
      const now = Date.now()

      // ── Validate MoA config before execution ──
      const config = getMoaConfig()
      if (config.subModels.length === 0) {
        return { success: false, error: '请先配置子模型（MoA → 添加子模型）' }
      }
      if (msg.mode === 'aggregate' && !config.aggregator) {
        return { success: false, error: '聚合模式需要配置聚合模型（MoA → 聚合模型），或切换为 D 模式' }
      }

      // Auto-create conversation if none
      if (!convId) {
        convId = crypto.randomUUID()
        // 标题留空：渲染端 maybeAutoTitle 以「空标题」判定自动生成首轮标题，
        // 截取前 30 字会使其永不触发（侧栏对空标题回退显示「新对话」）
        const title = msg.title || ''
        db.exec(
          'INSERT INTO conversations (id, title, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          [convId, title, msg.mode, now, now]
        )

        // ── Fire-and-forget: first_message auto title generation ──
        // 注意：仅处理 autoMode='first_message'（用户首条消息一发出即生成标题）。
        // first_reply / first_and_manual 由渲染端在 onAllDone 收到完整回复后触发，
        // 此处必须排除，否则默认 first_and_manual 下两端会重复生成标题（双倍 API 调用）。
        ;(async () => {
          try {
            const ts = readAppSettings().title
            if (!ts.providerId || !ts.modelId) return
            if (ts.autoMode !== 'first_message') return
            const genResult = await generateTitle({
              messages: [{ role: 'user', content: msg.content }],
              providerId: ts.providerId,
              modelId: ts.modelId,
              maxLength: ts.maxLength || 50,
              language: ts.language || 'auto'
            })
            if (genResult.title) {
              db.exec('UPDATE conversations SET title = ? WHERE id = ?', [genResult.title, convId])
              const updatedConvs = db.query('SELECT * FROM conversations ORDER BY updated_at DESC')
              const wins = BrowserWindow.getAllWindows()
              for (const w of wins) {
                w.webContents.send(IPC_EVENT.TITLE_UPDATED, { conversationId: convId, title: genResult.title, conversations: updatedConvs })
              }

              // 标题生成成功且有 tokenUsage 时，记录一条用量日志（source='title'）；失败不记
              recordTitleUsage(ts.modelId, ts.providerId, genResult.tokenUsage)
            }
          } catch {
            // silent — title generation failure is non-critical
          }
        })()
      }

      // Load conversation history BEFORE saving user message (for multi-turn context)
      const historyRows = db.query<{ role: string; content: string }>(
        'SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY timestamp',
        [convId]
      )
      const historyMessages = historyRows.map((r) => ({ role: r.role, content: r.content }))

      // Save user message
      const userMsgId = crypto.randomUUID()
      db.exec(
        `INSERT INTO messages (id, conversation_id, role, content, mode, timestamp)
         VALUES (?, ?, 'user', ?, ?, ?)`,
        [userMsgId, convId, msg.content, msg.mode, now]
      )

      // 防丢失：在历史查询之后落 assistant 占位行，完成/失败后回填内容——
      // 执行中途退出不会留下孤儿 user 行（占位若在历史查询前插入，空消息会污染多轮上下文）
      const asstMsgId = crypto.randomUUID()
      db.exec(
        `INSERT INTO messages (id, conversation_id, role, content, mode, sub_outputs, timestamp)
         VALUES (?, ?, 'assistant', '', ?, NULL, ?)`,
        [asstMsgId, convId, msg.mode, Date.now()]
      )

      // 每轮发送新建节流发射器（STREAM_PUSH_INTERVAL_MS）：每个子模型 index 一个 + 聚合一个。
      // running 增量与聚合 chunk(done=false) 走 push（窗口内只保留最新累计文本）；
      // 终态（success/error、done=true）走 flush(终值) + dispose()：立即发出、丢弃 pending，
      // 此后 push/flush 均为无操作（绝不把 UI 打回旧文本）。一轮结束后统一 dispose 防泄漏。
      const subEmitters = new Map<number, ThrottledEmitter<SubOutputUpdate>>()
      const subEmitterOf = (index: number): ThrottledEmitter<SubOutputUpdate> => {
        let emitter = subEmitters.get(index)
        if (!emitter) {
          emitter = createThrottledEmitter<SubOutputUpdate>(STREAM_PUSH_INTERVAL_MS, (update) => {
            safeSendMain(IPC_EVENT.MOA_SUB_OUTPUT_UPDATE, update)
          })
          subEmitters.set(index, emitter)
        }
        return emitter
      }
      const aggEmitter = createThrottledEmitter<AggregationChunk>(STREAM_PUSH_INTERVAL_MS, (chunk) => {
        safeSendMain(IPC_EVENT.MOA_AGGREGATION_CHUNK, chunk)
      })

      // Execute MoA with event emission：事件经 safeSendMain 隔离，窗口销毁不得打断执行与落库
      let moaResult: MoaResponse
      try {
        moaResult = await executeMoAWithEvents({
          messages: [...historyMessages, { role: 'user', content: msg.content }],
          subModels: config.subModels,
          aggregator: config.aggregator || undefined,
          mode: msg.mode as 'aggregate' | 'compare' | 'direct',
          aggregationPromptVariant: config.aggregationPromptVariant,
          // 定制聚合提示词须随聊天路径一并传入（此前只在网关路径生效）
          customAggregationPrompt: config.customAggregationPrompt,
          architecture: config.architecture,
          // 上游会话 ID（= 会话 uuid）：同一对话跨轮复用（opencode 系上游 x-opencode-session 的路由/缓存语义）
          sessionId: convId,
          emitSubOutput: (output, index) => {
            const update = {
              index,
              modelId: output.modelId,
              providerId: output.providerId,
              content: output.content,
              status: output.status,
              error: output.error,
              durationMs: output.durationMs,
              tokenUsage: output.tokenUsage,
              role: output.role,
              expertName: output.expertName
            } satisfies SubOutputUpdate
            const emitter = subEmitterOf(index)
            if (output.status === 'running') {
              emitter.push(update)
            } else {
              // 终态：立即发终值（丢弃 pending）+ dispose，此后不得再补发旧文本
              emitter.flush(update)
              emitter.dispose()
            }
          },
          emitAggregationStart: () => {
            safeSendMain(IPC_EVENT.MOA_AGGREGATION_START)
          },
          emitAggregationChunk: (text, done) => {
            const chunk = { text, done } satisfies AggregationChunk
            if (!done) {
              aggEmitter.push(chunk)
            } else {
              // 终态：立即发终值（丢弃 pending）+ dispose
              aggEmitter.flush(chunk)
              aggEmitter.dispose()
            }
          }
        })
      } catch (err) {
        // 引擎整体抛错时转译为失败结果继续落库（与 gateway/server.ts 对同一调用的 .catch 先例一致）
        moaResult = {
          type: 'aggregate',
          content: '',
          subOutputs: [],
          success: false,
          error: `执行异常: ${err instanceof Error ? err.message : String(err)}`
        }
      } finally {
        // 一轮结束：清空全部发射器（防泄漏）；已 dispose 的重复调用为无操作
        for (const emitter of subEmitters.values()) emitter.dispose()
        aggEmitter.dispose()
      }

      // 回填 assistant 占位行（成功/失败均落内容，sub_outputs 记明细）
      const responseContent = moaResult.success ? moaResult.content : (moaResult.error || '处理失败')
      db.exec(
        'UPDATE messages SET content = ?, sub_outputs = ? WHERE id = ?',
        [responseContent, JSON.stringify(moaResult.subOutputs || []), asstMsgId]
      )

      // Update conversation
      db.exec('UPDATE conversations SET message_count = message_count + 2, updated_at = ?, mode = ? WHERE id = ?', [Date.now(), msg.mode, convId])

      // Log request
      const logId = crypto.randomUUID()
      const logDuration = Date.now() - now
      // 组装用量明细：成功且有 tokenUsage 的子模型（role='sub'）+ 聚合器（role='agg'，有则记）
      // 注意：SubModelOutput.providerId 已由 callSubModel 写入真实厂商 ID（providerId 参数），
      // 不再需要按 modelId 反查厂商（同名模型跨厂商会互相覆盖——旧实现的坑）。
      const usageInputs: Array<{ modelId: string; providerId?: string; role: 'sub' | 'agg' | 'title'; prompt: number; completion: number }> = []
      for (const o of (moaResult.subOutputs || [])) {
        if (o.status === 'success' && o.tokenUsage) {
          usageInputs.push({
            modelId: o.modelId,
            providerId: o.providerId,
            role: 'sub',
            prompt: o.tokenUsage.prompt,
            completion: o.tokenUsage.completion
          })
        }
      }
      if (moaResult.aggregatorUsage) {
        // fallback 聚合生效时 aggregatorModelId/ProviderId 是 fallback 的
        usageInputs.push({
          modelId: moaResult.aggregatorModelId || config.aggregator?.primaryModelId || '',
          providerId: moaResult.aggregatorProviderId || config.aggregator?.primaryProviderId,
          role: 'agg',
          prompt: moaResult.aggregatorUsage.prompt,
          completion: moaResult.aggregatorUsage.completion
        })
      }
      const usageEntries = buildUsageEntries(usageInputs)
      const usageTotals = sumUsage(usageEntries)
      db.exec(
        `INSERT INTO request_logs (request_id, timestamp, client_ip, source, moa_mode, sub_count, prompt_tokens, completion_tokens, cost, duration_ms, success, error_detail, models)
         VALUES (?, ?, '127.0.0.1', 'chat', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [logId, now, msg.mode, moaResult.subOutputs.length, usageTotals.prompt, usageTotals.completion, 0, logDuration, moaResult.success ? 1 : 0, moaResult.success ? null : (moaResult.error || null), JSON.stringify(usageEntries)]
      )

      // 用量更新广播（悬浮窗同步由后续任务接入）
      broadcastUsageUpdate()

      // Fetch updated conversation list
      const conversations = db.query('SELECT * FROM conversations ORDER BY updated_at DESC')

      // Emit allDone event
      safeSendMain(IPC_EVENT.MOA_ALL_DONE, {
        conversationId: convId,
        conversations
      })

      return { success: true, data: { conversationId: convId, moaResult, conversations } }
    } finally {
      moaRunning = false
    }
  })

  // ── Title Generate ──
  handleIpcRaw(IPC.TITLE_GENERATE, async (_e, data: {
    conversationId: string
    messages: Array<{ role: string; content: string }>
    providerId: string
    modelId: string
    maxLength: number
    language: 'auto' | 'zh' | 'en'
  }) => {
    const result = await generateTitle({
      messages: data.messages,
      providerId: data.providerId,
      modelId: data.modelId,
      maxLength: data.maxLength,
      language: data.language
    })
    if (result.title === null) {
      return { success: false, error: '标题生成失败：模型返回空或未配置正确（请检查厂商 API Key 和模型 ID）' }
    }
    // 渲染端手动/首次标题生成同样记录用量，与主进程 first_message 路径口径一致
    recordTitleUsage(data.modelId, data.providerId, result.tokenUsage)
    return { success: true, title: result.title }
  })

  // ── Update Conversation Title ──
  handleIpcRaw(IPC.DB_UPDATE_CONVERSATION_TITLE, (_e, conversationId: string, title: string, titleEdited?: boolean) => {
    const db = getDatabase()
    // Only update title & title_edited — never touch updated_at;
    // sort order must reflect real activity, not metadata changes.
    db.exec(
      'UPDATE conversations SET title = ?, title_edited = ? WHERE id = ?',
      [title, titleEdited ? 1 : 0, conversationId]
    )
    const conversations = db.query('SELECT * FROM conversations ORDER BY updated_at DESC')
    return { success: true, conversations }
  })

  // ── Usage Monitoring ──
  handleIpc(IPC.USAGE_GET_SUMMARY, (_e, params: { range: UsageRange; groupBy: UsageGroupBy }) => {
    const { range, groupBy } = params
    const now = Date.now()
    let since: number | null = null
    if (range === 'today') since = new Date().setHours(0, 0, 0, 0)
    else if (range === 'week') since = now - 7 * 86400000
    else if (range === 'month') since = now - 30 * 86400000
    // range === 'all' → 不限时间范围

    const rows = since === null
      ? getDatabase().query<RequestLogRow>('SELECT * FROM request_logs')
      : getDatabase().query<RequestLogRow>('SELECT * FROM request_logs WHERE timestamp >= ?', [since])

    // 厂商信息（getAllProviders 依赖 DB 已初始化，故在 handler 内调用）：
    // name/billing = 「来源名[·账号名]·通道」拆行 key（设计 §4，v4 恒带通道后缀）
    const allProviders: Provider[] = getAllProviders()
    // 账号级索引：分组按**明细快照的 accountId** 取，切当前账号 / 改通道不会把历史行并进别的账号
    const accountNameMap = new Map(
      allProviders.flatMap((p) =>
        p.accounts.map((a) => [a.id, { name: p.name, label: a.label, billing: a.billing }] as const)
      )
    )
    const providerNameMap = new Map(
      allProviders.map((p) => [p.id, { name: p.name, label: '', billing: p.billing }] as const)
    )
    /**
     * 拆行 key：账号有备注名时带上（同来源多账号互不合并），否则与 v4 的「来源名·通道」完全一致。
     * **隔离关键**：明细带 accountId → 只认该账号；账号已删则返回 undefined（调用点回退模型名），
     * 绝不回落到同来源的默认账号——否则 A 账号的历史请求会被并进 B 账号的分组行（串号）。
     * 只有旧数据（写入时还没有 accountId）才按 providerId 解析（默认账号 id = providerId）。
     */
    const groupKeyFor = (m: { providerId?: string; accountId?: string }): string | undefined => {
      const info = m.accountId
        ? accountNameMap.get(m.accountId)
        : m.providerId
          ? (accountNameMap.get(m.providerId) ?? providerNameMap.get(m.providerId))
          : undefined
      if (!info) return undefined
      const label = info.label ? `${info.label}·` : ''
      return `${info.name}·${label}${info.billing === 'plan' ? 'Plan' : '按量'}`
    }
    const MODE_LABELS: Record<string, string> = {
      aggregate: '聚合',
      compare: '对比',
      direct: '直通',
      passthrough: '透传'
    }

    // 总量：行数 / 成功行数 / 各列累加
    const totals = { requests: 0, success: 0, prompt: 0, completion: 0 }
    // 分组明细：Map<key, UsageRow>
    const rowMap = new Map<string, UsageRow>()

    // 解析 models 列（一次）；null/空/损坏 → 无明细，仅计入 totals
    const parsedModels = rows.map((r) => parseRequestLogModels(r.models))

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const models = parsedModels[i]
      totals.requests += 1
      if (row.success === 1) totals.success += 1
      totals.prompt += row.prompt_tokens || 0
      totals.completion += row.completion_tokens || 0

      if (!models || models.length === 0) {
        // 无明细行（网关 stats 模式写 models='[]'）：按行级字段补一条分组，保证 rows 合计与 totals 可对账
        const noDetailKey = groupBy === 'mode'
          ? (row.source === 'title' ? '标题' : (MODE_LABELS[row.moa_mode] || row.moa_mode || 'direct'))
          : '（仅统计·无明细）'
        const noDetail = rowMap.get(noDetailKey) || { key: noDetailKey, requests: 0, success: 0, prompt: 0, completion: 0 }
        noDetail.requests += 1
        noDetail.success += row.success === 1 ? 1 : 0
        noDetail.prompt += row.prompt_tokens || 0
        noDetail.completion += row.completion_tokens || 0
        rowMap.set(noDetailKey, noDetail)
        continue
      }

      // 按 groupBy 归组：model→modelId；provider→「来源名[·账号名]·通道」拆行（恒带后缀，v4 B 方案）；mode→中文模式标签
      for (let i = 0; i < models.length; i++) {
        const m = models[i]
        let key: string
        if (groupBy === 'model') {
          key = m.modelId
        } else if (groupBy === 'provider') {
          // 明细缺 providerId 或厂商/账号已删除 → 兜底显示模型名，避免 UUID
          key = groupKeyFor(m) ?? m.modelId
        } else {
          // 标题生成日志（source='title'）单独归组，避免污染「直通」模式
          key = row.source === 'title' ? '标题' : (MODE_LABELS[row.moa_mode] || row.moa_mode || 'direct')
        }
        const agg = rowMap.get(key) || { key, requests: 0, success: 0, prompt: 0, completion: 0 }
        agg.requests += 1
        agg.success += row.success === 1 ? 1 : 0
        agg.prompt += m.prompt || 0
        agg.completion += m.completion || 0
        rowMap.set(key, agg)
      }
    }

    return {
      range,
      groupBy,
      totals,
      rows: Array.from(rowMap.values())
    } satisfies UsageSummary
  })

  handleIpc(IPC.USAGE_GET_TODAY, () => {
    // today 范围：当天 0 点起
    const since = new Date().setHours(0, 0, 0, 0)
    const rows = getDatabase().query<RequestLogRow>('SELECT * FROM request_logs WHERE timestamp >= ?', [since])
    let prompt = 0
    let completion = 0
    for (const row of rows) {
      prompt += row.prompt_tokens || 0
      completion += row.completion_tokens || 0
    }
    return { prompt, completion, running: moaRunning } satisfies UsageToday
  })

  // ── Cloud Usage Monitoring (Command Code / Xiaomi MiMo / DeepSeek / OpenCode Go) ──
  // v5：入参一律 accountId。主进程按账号解析所属源，凭据 / 快照 / 本地累计 / 采集状态
  // 全部按账号读写——渲染层无法传入「不匹配的源」，同源多账号之间不可能串号。
  const resolveMonitorTarget = (accountId: string): RemoteUsageSource => {
    const m = readAppSettings().monitoring
    const account = m.accounts.find((a) => a.id === accountId)
    const source = account ? m.sources.find((s) => s.id === account.sourceId) : undefined
    if (!account || !source) throw new Error(`监控账号不存在: ${accountId}`)
    return source
  }

  handleIpc(IPC.MONITOR_GET_STATUS, (_e, accountId: string) => {
    const source = resolveMonitorTarget(accountId)
    return source.type === 'deepseek'
      ? getDeepSeekStatus(accountId)
      : source.type === 'opencode'
        ? getOpenCodeStatus(accountId)
        : getMonitorStatus(accountId)
  })

  handleIpc(IPC.MONITOR_LOGIN, (_e, accountId: string) => {
    const source = resolveMonitorTarget(accountId)
    // OpenCode Go 无登录窗（无 cookie 通道）：凭据唯一路径是面板配置 API Key
    if (source.type === 'opencode') {
      return { success: false, error: 'OpenCode Go 无登录窗，请直接配置 API Key' }
    }
    return source.type === 'mimo'
      ? loginToMimo(source, accountId, mainWindow)
      : source.type === 'deepseek'
        ? loginToDeepSeek(source, accountId, mainWindow)
        : loginToCommandCode(source, accountId, mainWindow)
  })

  handleIpc(IPC.MONITOR_LOGOUT, (_e, accountId: string) => {
    logoutCommandCode(accountId)
    logoutDeepSeek(accountId)
    logoutOpenCode(accountId)
    // 登出即清**该账号**的本地累计与用量快照：换账号后不得混入/展示旧账号数据，
    // 同源其它账号的数据保留
    clearCumulativeUsage(accountId)
    clearUsageSnapshot(accountId)
  })

  handleIpc(IPC.MONITOR_SET_API_KEY, (_e, accountId: string, apiKey: string) => {
    saveUsageCredential(usageApiKeyKey(accountId), apiKey)
  })

  // 本地累计（Command Code）：多次采集去重累积的按模型用量（按账号隔离）
  handleIpc(IPC.MONITOR_GET_CUMULATIVE, (_e, accountId: string) => getCumulativeUsage(accountId))

  // 后台采集器状态（是否启用 / 间隔 / 上次采集时间 / 上次错误）
  handleIpc(IPC.MONITOR_COLLECTOR_STATUS, () => getCollectorStatus())

  // 重启前持久化的用量快照（渲染层首进先渲染它，再按统一自动刷新间隔决定是否刷新）
  handleIpc(IPC.MONITOR_GET_SNAPSHOT, (_e, accountId: string) => getUsageSnapshot(accountId))

  handleIpcRaw(IPC.MONITOR_REFRESH, async (_e, accountId: string) => {
    const source = resolveMonitorTarget(accountId)
    // 页面刷新与后台采集共用同一「自动刷新间隔」：这里先按**本账号**占位，
    // 采集器据此跳过该账号间隔内的重复拉取（不影响同源其它账号）
    // OpenCode Go 有明细可累计（v2 export 落库）→ 同样占位
    if (source.type === 'commandcode' || source.type === 'mimo' || source.type === 'opencode') markUsageCollected(accountId)
    const result =
      source.type === 'mimo'
        ? await refreshMimoUsage(accountId)
        : source.type === 'deepseek'
          ? await refreshDeepSeekUsage(accountId)
          : source.type === 'opencode'
            ? await refreshOpenCodeUsage(accountId)
            : await refreshCommandCodeUsage(accountId)
    if (result.ok) {
      // 落盘快照：渲染层页面缓存只活在会话内，重启后首进由此恢复（一账号一行）
      saveUsageSnapshot(accountId, result.data)
      return { success: true, data: result.data }
    }
    return { success: false, error: result.error, code: result.code }
  })

}

app.whenReady().then(async () => {
  // Init database
  const db = getDatabase()
  try {
    await db.init()
    console.log('[Main] Database initialized')
  } catch (err) {
    console.error('[Main] Database init failed:', err)
  }

  // Load MoA config from DB
  try {
    loadMoaConfigFromDb()
  } catch (err) {
    console.error('[Main] MoA config load failed:', err)
  }

  // Seed built-in providers on first launch
  try {
    seedBuiltInProviders()
  } catch (err) {
    console.error('[Main] Failed to seed providers:', err)
  }

  // T1：按名称清单 backfill 旧记录的计费通道（v4.1 一次性：billingBackfillDone 置位后重启 no-op）
  try {
    backfillProviderBilling()
  } catch (err) {
    console.error('[Main] Failed to backfill provider billing:', err)
  }

  // Register IPC handlers
  registerIpcHandlers()

  // Command Code 用量后台采集（本地累计的数据来源；间隔从设置读取，0 = 关闭）
  startUsageCollector()

  // Set up Chinese application menu
  createApplicationMenu()

  // UI 广播桥注入：网关等模块经 broadcastToUi 推送直播事件（窗口未创建/销毁时静默）
  initUiBridge(safeSendMain)

  // Create window
  createWindow()

  // 用量悬浮窗：注册「打开用量页」回调；若设置已启用则创建
  setOpenUsageHandler(() => {
    mainWindow?.show()
    mainWindow?.focus()
    safeSendMain(IPC_EVENT.USAGE_OPEN)
  })
  maybeCreateUsageOverlay()

  // Start MoA gateway server（仅当设置启用；端口占用时自动顺延）
  try {
    const actualPort = await applyGatewayServer()
    if (actualPort !== null) {
      const { port } = readAppSettings().gateway
      console.log(`[Main] Gateway running on port ${actualPort}${actualPort !== port ? ` (requested ${port})` : ''}`)
      if (actualPort !== port) {
        sendToastToRenderer({
          type: 'warning',
          title: '网关端口被占用',
          message: `网关端口 ${port} 被占用，实际监听 ${actualPort}`
        })
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[Main] Gateway server failed to start:', msg)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
      maybeCreateUsageOverlay()
    }
  })
})

// ── 退出时等待进行中的 MoA 执行完成（防丢结果）──
// 首次退出：执行中则拦下等待（toast 提示；再次退出 = 强制放行）；
// 等待结束后 app.quit() 重入本回调走正常清理；兜底超时 120s 强退
let quitWaitStarted = false

app.on('before-quit', (e) => {
  if (moaRunning && !quitWaitStarted) {
    e.preventDefault()
    quitWaitStarted = true
    sendToastToRenderer({
      type: 'info',
      title: '等待 MoA 执行完成',
      message: '当前回复生成中，完成后将自动退出；再次退出可强制关闭',
      duration: 6000
    })
    const waitTimer = setInterval(() => {
      if (!moaRunning) {
        clearInterval(waitTimer)
        app.quit()
      }
    }, 250)
    setTimeout(() => {
      clearInterval(waitTimer)
      app.quit()
    }, 120_000)
    return
  }
  stopUsageCollector()
  stopGatewayServer()
  getDatabase().flush()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
