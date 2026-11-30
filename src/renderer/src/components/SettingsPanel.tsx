import React, { useEffect, useState } from 'react'
import { useSettingsStore } from '../store/settingsStore'
import { useConfigStore } from '../store/configStore'
import { Plus, Trash2, Eye, EyeOff, Save, X, Pencil, RefreshCw } from 'lucide-react'
import type { SubModelConfig, AggregatorConfig, TitleSettings, Provider, ProviderAccount, MoaArchitecture } from '../../../shared/types'
import { BUILT_IN_PROVIDER_TEMPLATES } from '../../../shared/defaults'
import { splitModelKey } from '../../../shared/modelKey'
import { hasProviderAccess, isLocalBaseUrl } from '../../../shared/providerAccess'
import ExpertTeamSection from './ExpertTeamSection'
import { switchSeatModel } from '../utils/expertTeam'

type SettingsSection = 'moa' | 'providers' | 'network' | 'display' | 'title'

export default function SettingsPanel({ onClose }: { onClose?: () => void }) {
  const { settings, loaded, loadSettings, updateSetting } = useSettingsStore()
  const [activeSection, setActiveSection] = useState<SettingsSection>('moa')

  useEffect(() => {
    // 每次挂载都重新拉取设置：渲染端启动快照可能过期
    // （如用量悬浮窗位置由主进程读-改-写维护，整块覆盖会把它抹回旧值）
    loadSettings()
  }, [loadSettings])

  if (!loaded) {
    return (
      <div className="flex-1 overflow-y-auto p-6">
        <p className="text-muted-foreground text-sm">加载设置中...</p>
      </div>
    )
  }

  const sections: { key: SettingsSection; label: string }[] = [
    { key: 'moa', label: 'MoA' },
    { key: 'providers', label: '厂商' },
    { key: 'network', label: '网络代理' },
    { key: 'title', label: '对话标题' },
    { key: 'display', label: '显示设置' }
  ]

  return (
    <div className="flex-1 overflow-y-auto p-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-bold text-foreground">设置</h2>
        {onClose && (
          <button
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
            title="返回对话"
          >
            <X className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Section tabs */}
      <div className="flex gap-1 border-b border-border mb-6 flex-wrap">
        {sections.map((s) => (
          <button
            key={s.key}
            onClick={() => setActiveSection(s.key)}
            className={`px-4 py-2 text-sm border-b-2 transition-colors ${
              activeSection === s.key
                ? 'border-primary text-foreground font-medium'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {/* MoA Section */}
      {activeSection === 'moa' && <MoASection />}

      {/* Providers Section */}
      {activeSection === 'providers' && <ProvidersSection />}

      {/* Network Proxy Section */}
      {activeSection === 'network' && (
        <div className="space-y-5 max-w-xl">
          <SettingRow label="启用网络代理" hint="通过代理服务器访问外部网络（运行时下载、HuggingFace 搜索等）">
            <ToggleSwitch
              checked={settings.network?.enabled ?? false}
              onChange={(v) => updateSetting('network', { ...settings.network, enabled: v, proxyUrl: settings.network?.proxyUrl ?? '' })}
            />
          </SettingRow>

          {settings.network?.enabled && (
            <SettingRow label="代理地址" hint="如 http://127.0.0.1:7897">
              <input
                type="text"
                value={settings.network?.proxyUrl ?? ''}
                onChange={(e) => updateSetting('network', { ...settings.network, enabled: true, proxyUrl: e.target.value })}
                placeholder="http://127.0.0.1:7897"
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground"
              />
            </SettingRow>
          )}

          <SettingRow label="请求超时" hint="单次外发 API 请求等待上限（秒），0 = 不限制；超时或网络错误后自动重试">
            <input
              type="number"
              min={0}
              step={1}
              value={Math.round((settings.network?.timeoutMs ?? 15_000) / 1000)}
              onChange={(e) => {
                const sec = Number(e.target.value)
                updateSetting('network', {
                  ...settings.network,
                  timeoutMs: Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : 0
                })
              }}
              className="w-28 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            />
          </SettingRow>

          <SettingRow label="重试次数" hint="超时/网络错误后的自动重试次数（不含首次请求）。POST 类请求不按状态码重试，避免重复计费">
            <input
              type="number"
              min={0}
              step={1}
              value={settings.network?.retryCount ?? 2}
              onChange={(e) => {
                const n = Number(e.target.value)
                updateSetting('network', {
                  ...settings.network,
                  retryCount: Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
                })
              }}
              className="w-28 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            />
          </SettingRow>
        </div>
      )}

      {/* Display Section */}
      {activeSection === 'display' && (
        <div className="space-y-5 max-w-xl">
          <SettingRow label="货币" hint="用量与费用展示的货币单位（费用按固定汇率折算显示）">
            <select
              value={settings.currency}
              onChange={(e) => updateSetting('currency', e.target.value as 'USD' | 'CNY')}
              className="rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            >
              <option value="USD">美元 (USD)</option>
              <option value="CNY">人民币 (CNY)</option>
            </select>
          </SettingRow>

          <SettingRow label="桌面用量悬浮窗" hint="在桌面角落显示今日/总计用量数字徽章">
            <ToggleSwitch
              checked={settings.display.usageOverlay}
              onChange={(v) => updateSetting('display', { ...settings.display, usageOverlay: v })}
            />
          </SettingRow>
        </div>
      )}

      {/* Title Settings Section */}
      {activeSection === 'title' && <TitleSettingsSection />}
    </div>
  )
}

// ── MoA Section ──

/** moa:getConfig 返回形态兼容：裸配置对象 / { success, data }（主进程契约收紧后） */
function unwrapMoaConfig(res: any): any {
  return res && typeof res === 'object' && 'success' in res ? res.data : res
}

function MoASection() {
  const providers = useConfigStore((s) => s.providers)
  const notifySaveResult = useSettingsStore((s) => s.notifySaveResult)

  const [subModels, setSubModels] = useState<SubModelConfig[]>([])
  const [aggModelId, setAggModelId] = useState('')
  const [aggProviderId, setAggProviderId] = useState('')
  // 备用聚合模型（fallback，F8）：主聚合失败时引擎自动重试用；置空 = 不使用
  const [fallbackProviderId, setFallbackProviderId] = useState('')
  const [fallbackModelId, setFallbackModelId] = useState('')
  // 聚合提示词变体（F5）：UI 无编辑入口，加载后原值持有、保存时回传，避免静默重置
  const [promptVariant, setPromptVariant] = useState<'standard-zh' | 'concise-en' | 'custom'>('standard-zh')
  const [customAggPrompt, setCustomAggPrompt] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [architecture, setArchitecture] = useState<MoaArchitecture>('election')

  // Load existing config on mount
  useEffect(() => {
    window.moaAPI.getMoaConfig().then((res: any) => {
      const config = unwrapMoaConfig(res)
      if (config) {
        setSubModels(config.subModels || [])
        setAggModelId(config.aggregator?.primaryModelId || '')
        setAggProviderId(config.aggregator?.primaryProviderId || '')
        setFallbackProviderId(config.aggregator?.fallbackProviderId || '')
        setFallbackModelId(config.aggregator?.fallbackModelId || '')
        if (config.architecture) setArchitecture(config.architecture)
        if (config.aggregationPromptVariant) setPromptVariant(config.aggregationPromptVariant)
        setCustomAggPrompt(config.customAggregationPrompt)
      }
      setLoaded(true)
    })
  }, [])

  // Reload when providers change（只重载与模型池相关的字段：厂商增删后席位/聚合模型的可选项变化）
  useEffect(() => {
    if (loaded) {
      window.moaAPI.getMoaConfig().then((res: any) => {
        const config = unwrapMoaConfig(res)
        if (config) {
          setSubModels(config.subModels || [])
          setAggModelId(config.aggregator?.primaryModelId || '')
          setAggProviderId(config.aggregator?.primaryProviderId || '')
          setFallbackProviderId(config.aggregator?.fallbackProviderId || '')
          setFallbackModelId(config.aggregator?.fallbackModelId || '')
          // 不在此重载 architecture：它与模型池无关，且本面板即改即存（saveArchitecture）；
          // 这里用 DB 旧值回写会与进行中的即存竞态，把用户刚切的架构静默回滚。
        }
      })
    }
  }, [providers.length])

  // All usable models flattened from all providers（label 带计费通道徽标：按量 / Plan）
  const allModelOptions = providers.flatMap((p) =>
    (p.models || []).map((m) => ({
      label: `${p.name} · ${m.id}（${p.billing === 'plan' ? 'Plan' : '按量'}）`,
      value: `${p.id}:${m.id}`,
      providerId: p.id,
      modelId: m.id
    }))
  )
  // 模型池 key 集合：席位当前模型可能已不在池中（厂商/模型被删），切换下拉据此补占位项，避免受控 select 显示错位
  const modelPoolValues = new Set(allModelOptions.map((o) => o.value))

  const addSubModel = (value: string) => {
    const { providerId, modelId } = splitModelKey(value)
    if (!providerId || !modelId) return
    // 不拦截重复模型：同一模型可占多个席位（各配不同专家提示词），由席位 id 区分
    setSubModels((prev) => [
      ...prev,
      { id: crypto.randomUUID(), providerId, modelId, order: prev.length }
    ])
  }

  const removeSubModel = (idx: number) => {
    setSubModels((prev) => prev.filter((_, i) => i !== idx).map((s, i) => ({ ...s, order: i })))
  }

  const updateSubModel = (idx: number, patch: Partial<SubModelConfig>) => {
    setSubModels((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)))
  }

  /**
   * 协作架构：即改即存（与下方「MoA 网关」区的架构下拉一致）。
   * 架构是二选一开关，若只改本地 state、要用户再点「保存配置」才落库，会静默丢失：
   * 用户走「切架构 → AI 生成专家团（生成即写库）」路径时，架构从未落库，重启回退默认选举。
   */
  const saveArchitecture = async (arch: MoaArchitecture) => {
    setArchitecture(arch)
    try {
      const res: any = await window.moaAPI.setMoaConfig({ architecture: arch })
      if (res?.success === false) throw new Error(res?.error || '保存失败')
      notifySaveResult(true)
    } catch (err) {
      notifySaveResult(false, String(err))
    }
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      const aggregator: AggregatorConfig | null = aggModelId && aggProviderId
        ? {
            primaryModelId: aggModelId,
            primaryProviderId: aggProviderId,
            allowQuickSwitch: true,
            // 备用模型：有值才写入；留空 = 清除（引擎不再走重试路径）
            ...(fallbackModelId && fallbackProviderId
              ? { fallbackModelId, fallbackProviderId }
              : {})
          }
        : null

      // F1：不再写 mode —— 聊天模式仅由输入框按钮控制（不持久化）；
      // 网关出口模式（缺省聚合 / 可切单模型直通）与协作架构见下方「MoA 网关」区。
      // F5：aggregationPromptVariant / customAggregationPrompt 原值回传，避免静默重置。
      const res: any = await window.moaAPI.setMoaConfig({
        subModels,
        aggregator,
        aggregationPromptVariant: promptVariant,
        customAggregationPrompt: customAggPrompt,
        architecture
      })
      // 主进程 setMoaConfig 收紧为 { success, data | error } 后，失败须走失败提示
      if (res?.success === false) throw new Error(res?.error || '保存失败')
      notifySaveResult(true)
    } catch (err) {
      console.error('Failed to save MoA config:', err)
      notifySaveResult(false, String(err))
    } finally {
      setSaving(false)
    }
  }

  if (!loaded) return <p className="text-sm text-muted-foreground">加载配置中...</p>

  return (
    <div className="max-w-lg space-y-6">
      <p className="text-sm text-muted-foreground">配置子模型和聚合模型</p>

      {/* MoA architecture toggle（即改即存，见 saveArchitecture） */}
      <div>
        <label className="text-sm font-medium text-foreground block mb-2">协作架构</label>
        <div className="flex items-center gap-1 bg-muted rounded-lg p-0.5 w-fit">
          <button
            onClick={() => saveArchitecture('election')}
            className={`px-3 py-1 text-xs rounded-md transition-colors ${
              architecture === 'election' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
            }`}
            title="子模型并行输出完整答案，聚合模型拼接提炼"
          >
            🗳️ 选举模式
          </button>
          <button
            onClick={() => saveArchitecture('committee')}
            className={`px-3 py-1 text-xs rounded-md transition-colors ${
              architecture === 'committee' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
            }`}
            title="子模型带角色输出专家意见，主模型参考意见亲自作答"
          >
            🪑 主席团模式
          </button>
        </div>
        <p className="text-xs text-muted-foreground mt-1">
          {architecture === 'election'
            ? '多个子模型各自产出完整答案，由聚合模型融合成一个最终答案'
            : '子模型以不同角色身份提供参考意见，由主模型（聚合模型）参考意见后亲自作答'}
        </p>
      </div>

      {/* Sub-model selection */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <label className="text-sm font-medium text-foreground">子模型{architecture === 'committee' ? '（专家）' : ''}</label>
          <span className="text-xs text-muted-foreground">已选 {subModels.length} 个</span>
        </div>

        {/* AI 生成专家团（主席团模式）：折叠面板，生成 → 预览可编辑 → 一键导入（席位自动扩充/缩减） */}
        {architecture === 'committee' && (
          <ExpertTeamSection
            subModels={subModels}
            setSubModels={setSubModels}
            notifySaveResult={notifySaveResult}
          />
        )}

        {subModels.map((sm, i) => {
          const p = providers.find((pr) => pr.id === sm.providerId)
          // 稳定 key：优先席位 id（同模型可占多个席位）；旧配置未补全时回退 providerId:modelId
          const k = sm.id ?? `${sm.providerId}:${sm.modelId}`
          // 席位当前模型 key；不在模型池中（厂商/模型已删）时下拉补占位项，避免受控 select 显示错位
          const seatModelKey = `${sm.providerId}:${sm.modelId}`
          const seatModelInPool = modelPoolValues.has(seatModelKey)
          return (
            <div key={k} className="rounded-md border border-border bg-muted/30 p-2 mb-1 text-sm">
              <div className="flex items-center gap-2">
                {/* 切换模型：只改该席位的 providerId/modelId；id/角色/提示词/专家名全部保留（替代「删除再添加」） */}
                <select
                  value={seatModelKey}
                  onChange={(e) => {
                    // 同模型可占多席位，不做去重；非法 key（switchSeatModel 返回 null）跳过
                    const next = switchSeatModel(sm, e.target.value)
                    if (next) updateSubModel(i, next)
                  }}
                  title={seatModelInPool
                    ? `${p?.name || sm.providerId} · ${sm.modelId}`
                    : `${p?.name || sm.providerId} · ${sm.modelId}（已不在可用模型列表，可从下拉切换）`}
                  className={`min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-ring ${
                    seatModelInPool ? 'text-foreground' : 'text-muted-foreground'
                  }`}
                >
                  {!seatModelInPool && (
                    <option value={seatModelKey}>{p?.name || sm.providerId} · {sm.modelId}（当前）</option>
                  )}
                  {allModelOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
                <button
                  onClick={() => removeSubModel(i)}
                  className="text-muted-foreground hover:text-destructive shrink-0"
                  title="移除该席位"
                >✕</button>
              </div>
              {architecture === 'committee' && (
                <div className="mt-2 space-y-2">
                  {/* 角色：名字（短标签，主席团提示词署名用）+ 完整介绍（都可留空 = 无角色/通用）。
                      此处是「AI 生成专家团」的落点；预设角色模板已退役（v9） */}
                  <input
                    value={sm.expertName ?? ''}
                    onChange={(e) => updateSubModel(i, { expertName: e.target.value || undefined })}
                    placeholder="角色名（短，如：安全工程师；留空为无角色）"
                    className="w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  <textarea
                    value={sm.systemPrompt ?? ''}
                    onChange={(e) => updateSubModel(i, { systemPrompt: e.target.value || undefined })}
                    placeholder="该角色的完整介绍（专长、职责、分析视角）——「AI 生成专家团」在此自动填充"
                    rows={5}
                    className="w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
              )}
            </div>
          )
        })}

        {allModelOptions.length > 0 && (
          <select
            value=""
            onChange={(e) => { if (e.target.value) { addSubModel(e.target.value); e.target.value = '' } }}
            className="w-full mt-1 rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="">+ 添加子模型...</option>
            {allModelOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        )}

        {allModelOptions.length === 0 && (
          <p className="text-xs text-muted-foreground mt-1">
            请先在「设置 → 厂商」配置厂商并获取模型列表
          </p>
        )}
      </div>

      {/* Aggregator model */}
      <div>
        <label className="text-sm font-medium text-foreground block mb-2">
          {architecture === 'committee' ? '主模型（最终作答者）（可选）' : '聚合模型（可选）'}
        </label>
        <select
          value={aggProviderId ? `${aggProviderId}:${aggModelId}` : ''}
          onChange={(e) => {
            const { providerId: pid, modelId: mid } = splitModelKey(e.target.value)
            setAggProviderId(pid || '')
            setAggModelId(mid || '')
          }}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        >
          <option value="">不使用聚合（D 模式直接对比）</option>
          {allModelOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        <p className="text-xs text-muted-foreground mt-1">
          {architecture === 'committee'
            ? '主模型将参考各位专家的意见与完整对话历史，亲自给出最终答案。选择后 A 模式可用。'
            : '聚合模型将综合所有子模型输出生成最终答案。选择后 A 模式可用。'}
        </p>
      </div>

      {/* 备用聚合模型（fallback）：仅在主聚合模型调用失败时自动重试（F8） */}
      <div>
        <label className="text-sm font-medium text-foreground block mb-2">备用聚合模型（可选）</label>
        <select
          value={fallbackProviderId ? `${fallbackProviderId}:${fallbackModelId}` : ''}
          onChange={(e) => {
            const { providerId: pid, modelId: mid } = splitModelKey(e.target.value)
            setFallbackProviderId(pid || '')
            setFallbackModelId(mid || '')
          }}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        >
          <option value="">不使用备用模型</option>
          {allModelOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        <p className="text-xs text-muted-foreground mt-1">
          主聚合模型调用失败时，自动改用该模型重试一次；不选则失败直接报错。
        </p>
      </div>

      <button
        onClick={handleSave}
        disabled={saving}
        className="flex items-center gap-1.5 px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:opacity-90 disabled:opacity-50"
      >
        <Save className="w-3.5 h-3.5" />
        {saving ? '保存中...' : '保存配置'}
      </button>

      <GatewaySection architecture={architecture} />
    </div>
  )
}

// ── MoA Gateway Section（并入 MoA 面板：对外网关配置） ──

function GatewaySection({ architecture }: {
  /** 全局协作架构（只读）：网关独立架构缺省时跟随它，选项文案需展示当前全局值 */
  architecture: MoaArchitecture
}) {
  const { settings, updateSetting, notifySaveResult } = useSettingsStore()
  const providers = useConfigStore((s) => s.providers)
  // 网关独立协作架构（undefined = 跟随全局）：与聊天侧解耦，仅影响网关出口
  const [gatewayArch, setGatewayArch] = useState<MoaArchitecture | undefined>(undefined)
  // 网关出口模式：单模型直通模型（'providerId:modelId'；undefined = 聚合，席位全体参与）
  const [gatewayDirect, setGatewayDirect] = useState<string | undefined>(undefined)

  useEffect(() => {
    window.moaAPI.getMoaConfig().then((res: any) => {
      const config = unwrapMoaConfig(res)
      setGatewayArch(config?.gatewayArchitecture || undefined)
      setGatewayDirect(config?.gatewayDirectModel || undefined)
    })
  }, [])

  // 即改即存；选「跟随全局」传 undefined（JSON 序列化自动省略键，读回即跟随态）
  const saveGatewayArchitecture = async (arch: MoaArchitecture | undefined) => {
    setGatewayArch(arch)
    try {
      const res: any = await window.moaAPI.setMoaConfig({ gatewayArchitecture: arch })
      if (res?.success === false) throw new Error(res?.error || '保存失败')
      notifySaveResult(true)
    } catch (err) {
      notifySaveResult(false, String(err))
    }
  }

  // 出口模式即改即存；选「聚合」传 undefined（JSON 序列化自动省略键，读回即聚合态）
  const saveGatewayDirectModel = async (key: string | undefined) => {
    setGatewayDirect(key)
    try {
      const res: any = await window.moaAPI.setMoaConfig({ gatewayDirectModel: key })
      if (res?.success === false) throw new Error(res?.error || '保存失败')
      notifySaveResult(true)
    } catch (err) {
      notifySaveResult(false, String(err))
    }
  }

  // 直通模型候选：网关只路由「启用且可用」的厂商（与主进程 usableProviders 同口径）；
  // 当前值已不在候选（厂商/模型被删）时下拉补占位项，避免受控 select 显示错位
  const directModelOptions = providers
    .filter((p) => p.enabled && hasProviderAccess(p))
    .flatMap((p) => (p.models || []).map((m) => ({ label: `${p.name} · ${m.id}`, value: `${p.id}:${m.id}` })))
  const directInPool = gatewayDirect === undefined || directModelOptions.some((o) => o.value === gatewayDirect)

  return (
    <div className="border-t border-border pt-5 space-y-4">
      <div>
        <label className="text-sm font-medium text-foreground block">MoA 网关（对外暴露）</label>
        <p className="text-xs text-muted-foreground mt-1">
          把 MoA 能力以 OpenAI 兼容接口开放给第三方软件（Cline / Cursor / Cherry Studio 等）；
          出口默认聚合（输出一份融合后的最终答案），可切换为单模型直通；缺省模型遵循上方 MoA 配置的首个子模型。
        </p>
      </div>

      <SettingRow label="启用 MoA 网关" hint="关闭后立即停止监听">
        <ToggleSwitch
          checked={settings.gateway.enabled}
          onChange={(v) => updateSetting('gateway', { ...settings.gateway, enabled: v })}
        />
      </SettingRow>

      {settings.gateway.enabled && (
        <>
          <SettingRow
            label="出口模式"
            hint={gatewayDirect !== undefined
              ? '单模型直通：第三方请求一律由所选模型直接作答（不发起席位与聚合）；仅影响网关出口'
              : '聚合（默认）：席位全体参与，输出一份融合后的最终答案；仅影响网关出口'}
          >
            <select
              value={gatewayDirect !== undefined ? 'direct' : 'aggregate'}
              onChange={(e) => {
                if (e.target.value === 'aggregate') {
                  saveGatewayDirectModel(undefined)
                  return
                }
                // 首次切直通默认落到首个可用模型；无可用模型时不切换（避免存出无法路由的配置）
                const first = gatewayDirect ?? directModelOptions[0]?.value
                if (first) saveGatewayDirectModel(first)
              }}
              className="rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            >
              <option value="aggregate">聚合（全部席位参与）</option>
              <option value="direct" disabled={directModelOptions.length === 0 && gatewayDirect === undefined}>单模型直通</option>
            </select>
          </SettingRow>

          {gatewayDirect !== undefined && (
            <SettingRow label="直通模型" hint="网关出口固定使用的模型；桌面端聊天不受影响">
              <select
                value={gatewayDirect}
                onChange={(e) => { if (e.target.value) saveGatewayDirectModel(e.target.value) }}
                className="rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
              >
                {!directInPool && (
                  <option value={gatewayDirect}>{gatewayDirect}（已不在可用模型列表，请重选）</option>
                )}
                {directModelOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </select>
            </SettingRow>
          )}

          <SettingRow
            label="协作架构"
            hint={gatewayArch === undefined
              ? `跟随全局协作架构（上方 MoA 配置当前为${architecture === 'election' ? '选举' : '主席团'}）；仅影响网关出口`
              : gatewayArch === 'election'
                ? '子模型并行输出完整答案，聚合模型拼接提炼成最终答案；仅影响网关出口'
                : '子模型带角色输出专家意见，主模型（聚合模型）参考意见后亲自作答；仅影响网关出口'}
          >
            <select
              value={gatewayArch ?? 'follow'}
              onChange={(e) => saveGatewayArchitecture(e.target.value === 'follow' ? undefined : (e.target.value as MoaArchitecture))}
              className="rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            >
              <option value="follow">跟随全局（当前：{architecture === 'election' ? '选举' : '主席团'}）</option>
              <option value="election">🗳️ 选举模式</option>
              <option value="committee">🪑 主席团模式</option>
            </select>
          </SettingRow>

          <SettingRow label="监听地址" hint="默认 127.0.0.1">
            <input
              type="text"
              value={settings.gateway.host}
              onChange={(e) => updateSetting('gateway', { ...settings.gateway, host: e.target.value })}
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            />
          </SettingRow>

          <SettingRow label="监听端口" hint="默认 28888">
            <input
              type="number"
              min={1}
              max={65535}
              value={settings.gateway.port}
              onChange={(e) => updateSetting('gateway', { ...settings.gateway, port: Number(e.target.value) || 28888 })}
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            />
          </SettingRow>

          <SettingRow label="最大并发" hint="同时处理的最大请求数">
            <input
              type="number"
              min={1}
              max={20}
              value={settings.gateway.maxConcurrency}
              onChange={(e) => updateSetting('gateway', { ...settings.gateway, maxConcurrency: Number(e.target.value) || 3 })}
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            />
          </SettingRow>

          <SettingRow label="启用认证" hint="为网关请求添加 API Key 鉴权">
            <ToggleSwitch
              checked={settings.gateway.authEnabled}
              onChange={(v) => updateSetting('gateway', { ...settings.gateway, authEnabled: v })}
            />
          </SettingRow>

          {settings.gateway.authEnabled && (
            <SettingRow label="网关密钥" hint="第三方软件调用网关时的鉴权 Key">
              <input
                type="password"
                value={settings.gateway.gatewayKey}
                onChange={(e) => updateSetting('gateway', { ...settings.gateway, gatewayKey: e.target.value })}
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
              />
            </SettingRow>
          )}

          <SettingRow label="记录模式" hint="网关请求的日志记录级别">
            <select
              value={settings.gateway.recording}
              onChange={(e) => updateSetting('gateway', { ...settings.gateway, recording: e.target.value as 'full' | 'stats' })}
              className="rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            >
              <option value="full">完整记录</option>
              <option value="stats">仅统计</option>
            </select>
          </SettingRow>

          <SettingRow label="透明模式" hint="网关响应是否附模型执行明细">
            <select
              value={settings.gateway.transparency}
              onChange={(e) => updateSetting('gateway', { ...settings.gateway, transparency: e.target.value as 'default' | 'extended' })}
              className="rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            >
              <option value="default">标准</option>
              <option value="extended">扩展</option>
            </select>
          </SettingRow>
        </>
      )}
    </div>
  )
}

// ── Providers Section ──

function ProvidersSection() {
  const providers = useConfigStore((s) => s.providers)
  const setProviders = useConfigStore((s) => s.setProviders)
  const [loading, setLoading] = useState<string | null>(null)
  const [showKey, setShowKey] = useState<Record<string, boolean>>({})
  const [showAdd, setShowAdd] = useState(false)
  // 编辑模式：非空 = 正在编辑该厂商（AddProviderDialog 走 updateProvider / updateProviderKey）
  const [editing, setEditing] = useState<Provider | null>(null)

  const refresh = async () => {
    const res = await window.moaAPI.getProviders()
    if (res.success) setProviders(res.data as any)
  }

  useEffect(() => { refresh() }, [])

  const fetchModels = async (id: string) => {
    setLoading(id)
    await window.moaAPI.getModels(id)
    await refresh()
    setLoading(null)
  }

  const handleDelete = async (id: string) => {
    await window.moaAPI.removeProvider(id)
    await refresh()
  }

  // 仅显示可用的厂商（已配置 Key 或本地回环地址）；无凭据的内置模板占位不展示
  const availableProviders = providers.filter((p) => hasProviderAccess(p))

  return (
    <div className="max-w-xl">
      <div className="flex items-center justify-between mb-3">
        <p className="text-sm text-muted-foreground">管理 LLM API 厂商及密钥</p>
        <button
          onClick={() => setShowAdd(true)}
          className="flex items-center gap-1 text-sm text-primary hover:text-primary/80"
        >
          <Plus className="w-3.5 h-3.5" /> 添加厂商
        </button>
      </div>

      {availableProviders.length === 0 && (
        <p className="text-sm text-muted-foreground text-center py-8 border border-dashed border-border rounded-md">
          暂无可用的厂商（回环地址免 Key），点击上方按钮添加
        </p>
      )}

      <div className="space-y-2">
        {availableProviders.map((p) => (
          <div key={p.id} className="rounded-lg border border-border p-3 text-sm space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">
                {p.name}
                {/* 通道徽标：按量=中性灰、Plan=主题色（记录属性，与是否分组无关）——取自当前账号 */}
                <span className={`ml-1.5 text-[10px] font-normal ${p.billing === 'plan' ? 'text-primary' : 'text-muted-foreground'}`}>
                  （{p.billing === 'plan' ? 'Plan' : '按量'}）
                </span>
                {p.accounts.length > 1 && (
                  <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">
                    {p.accounts.length} 个账号
                  </span>
                )}
              </span>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => fetchModels(p.id)}
                  disabled={loading === p.id}
                  className="p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-30 rounded-md hover:bg-accent/50 transition-colors"
                  title="获取模型列表"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading === p.id ? 'animate-spin' : ''}`} />
                </button>
                <button
                  onClick={() => setEditing(p)}
                  className="p-1.5 text-muted-foreground hover:text-foreground rounded-md hover:bg-accent/50 transition-colors"
                  title="编辑厂商（多账号 / 密钥）"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => handleDelete(p.id)}
                  className="p-1.5 text-muted-foreground hover:text-destructive rounded-md hover:bg-accent/50 transition-colors"
                  title="删除厂商"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
            <div className="text-muted-foreground truncate text-xs">{p.baseUrl}</div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span className="text-green-500">●</span>
                <span className="font-mono truncate max-w-[140px]">
                  {p.apiKey
                    ? showKey[p.id] ? p.apiKey : `${p.apiKey.slice(0, 4)}...${p.apiKey.slice(-4)}`
                    : '本地 · 免 Key'}
                </span>
                {p.apiKey && (
                  <button
                    onClick={() => setShowKey((s) => ({ ...s, [p.id]: !s[p.id] }))}
                    className="text-muted-foreground hover:text-foreground p-0.5"
                  >
                    {showKey[p.id] ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                  </button>
                )}
              </div>
              <span className="text-xs text-muted-foreground">{p.models?.length || 0} 模型</span>
            </div>
          </div>
        ))}
      </div>

      {showAdd && (
        <AddProviderDialog
          onClose={() => setShowAdd(false)}
          onDone={() => { setShowAdd(false); refresh() }}
        />
      )}

      {editing && (
        <AddProviderDialog
          editingProvider={editing}
          onClose={() => setEditing(null)}
          onDone={() => { setEditing(null); refresh() }}
        />
      )}
    </div>
  )
}

/** 账号草稿：编辑厂商时先改本地、点「保存」统一提交；id=null 表示尚未落库的待建账号 */
interface AccountDraft {
  id: string | null
  label: string
  apiKey: string
}

const emptyAccountDraft = (): AccountDraft => ({
  id: null,
  label: '',
  apiKey: ''
})

const toAccountDraft = (a: ProviderAccount): AccountDraft => ({
  id: a.id,
  label: a.label,
  apiKey: a.apiKey
})

/** 草稿账号的展示名：有备注名用备注名，否则用序号占位（展示用，落库仍可为空） */
const accountDraftName = (d: AccountDraft, i: number): string => d.label.trim() || `账号 ${i + 1}`

function AddProviderDialog({ onClose, onDone, editingProvider }: { onClose: () => void; onDone: () => void; editingProvider?: Provider }) {
  const editing = !!editingProvider
  const [name, setName] = useState(editingProvider?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(editingProvider?.baseUrl ?? '')
  // 新建模式：单账号，字段与旧版一致（账号落库由 addProvider 一并完成）
  const [apiKey, setApiKey] = useState(editingProvider?.apiKey ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // ── 编辑模式：账号层（同来源可挂多个账号，通道/Key 各归各的账号）──
  const [drafts, setDrafts] = useState<AccountDraft[]>(() => (editingProvider?.accounts ?? []).map(toAccountDraft))
  const [sel, setSel] = useState(() => {
    if (!editingProvider) return 0
    const i = editingProvider.accounts.findIndex((a) => a.id === editingProvider.activeAccountId)
    return i >= 0 ? i : 0
  })
  /** 待删除账号 id（保存时逐个 removeProviderAccount） */
  const [removedIds, setRemovedIds] = useState<string[]>([])
  /** 期望的当前账号在 drafts 中的下标（允许指向待建账号；保存时解析成真实 id） */
  const [activeSel, setActiveSel] = useState(() => {
    if (!editingProvider) return 0
    const i = editingProvider.accounts.findIndex((a) => a.id === editingProvider.activeAccountId)
    return i >= 0 ? i : 0
  })

  /** 落库中的账号（排除待删 / 待建）数量：至少保留一个 */
  const liveCount = drafts.filter((d) => d.id !== null && !removedIds.includes(d.id)).length +
    drafts.filter((d) => d.id === null).length

  const cur = drafts[sel]

  const patchDraft = (i: number, patch: Partial<AccountDraft>) =>
    setDrafts((list) => list.map((d, idx) => (idx === i ? { ...d, ...patch } : d)))

  const addDraft = () => {
    setDrafts((list) => [
      ...list,
      { id: null, label: '', apiKey: '' }
    ])
    setSel(drafts.length)
  }

  const removeDraft = (i: number) => {
    const target = drafts[i]
    if (!target) return
    const next = drafts.filter((_, idx) => idx !== i)
    const nextRemoved = target.id ? [...removedIds, target.id] : removedIds
    setDrafts(next)
    setRemovedIds(nextRemoved)
    // 下标跟随删除位移；删的恰好是当前账号 → 当前账号回退到第一个
    const fix = (x: number) => (x > i ? x - 1 : x === i ? 0 : x)
    setSel((s) => Math.min(fix(s), next.length - 1))
    setActiveSel((a) => (nextRemoved.includes(drafts[a]?.id ?? '') ? 0 : fix(a)))
  }

  const accountPayload = (d: AccountDraft) => ({
    label: d.label.trim(),
    apiKey: d.apiKey.trim()
  })

  const handleSave = async () => {
    if (!name.trim()) {
      setError('名称为必填')
      return
    }
    // baseUrl 为空且选中了内置模板 → 用模板 URL；否则要求用户填 URL（不能拿 name 当 URL）
    const selectedTemplate = BUILT_IN_PROVIDER_TEMPLATES.find((t) => t.name === name.trim())
    const finalBaseUrl = baseUrl.trim() || selectedTemplate?.baseUrl || ''
    if (!finalBaseUrl) {
      setError('请填写 API 地址（或从上方快速选择内置厂商）')
      return
    }
    // 本地回环地址免 Key（本地推理服务不校验 Authorization）；云端厂商必须填 Key
    if (!apiKey.trim() && !isLocalBaseUrl(finalBaseUrl) && !editing) {
      setError('云端厂商需填写 API Key（回环地址可留空）')
      return
    }
    if (editing && liveCount === 0) {
      setError('至少保留一个账号')
      return
    }
    setSaving(true)
    setError(null)
    try {
      if (!editingProvider) {
        const res = await window.moaAPI.addProvider({
          name: name.trim(),
          baseUrl: finalBaseUrl,
          apiKey: apiKey.trim(),
        })
        if (res.success) {
          onDone()
        } else {
          setError(String(res.error || '保存失败'))
        }
        return
      }

      // ── 编辑：来源级字段 → 新增/更新账号 → 删除账号 → 切当前账号 ──
      // **先建后删**：用户「删掉唯一账号 + 同次保存新建一个」时，先建后删才不会撞上
      // 「至少保留一个账号」；且新建失败只多出账号（可再删），不会丢数据。
      const srcRes = await window.moaAPI.updateProvider(editingProvider.id, {
        name: name.trim(),
        baseUrl: finalBaseUrl
      })
      if (!srcRes.success) {
        setError(String(srcRes.error || '保存失败'))
        return
      }
      const createdIds = new Map<number, string>()
      for (let i = 0; i < drafts.length; i++) {
        const d = drafts[i]
        if (d.id === null) {
          const r = await window.moaAPI.addProviderAccount(editingProvider.id, accountPayload(d))
          if (!r.success) {
            setError(String(r.error || '添加账号失败'))
            return
          }
          createdIds.set(i, (r.data as { id: string }).id)
          continue
        }
        const orig = editingProvider.accounts.find((a) => a.id === d.id)
        if (!orig) continue
        if (d.label.trim() !== orig.label) {
          const r = await window.moaAPI.updateProviderAccount(d.id, {
            label: d.label.trim()
          })
          if (!r.success) {
            setError(String(r.error || '保存账号失败'))
            return
          }
        }
        if (d.apiKey !== orig.apiKey) {
          const kr = await window.moaAPI.updateProviderKey(d.id, d.apiKey)
          if (!kr.success) {
            setError(String(kr.error || '密钥保存失败'))
            return
          }
        }
      }
      // 新账号都已落库，再删（顺序保证不会出现「先删到只剩 0 个」的中间态）
      for (const rid of removedIds) {
        const rm = await window.moaAPI.removeProviderAccount(rid)
        if (!rm.success) {
          setError(String(rm.error || '删除账号失败'))
          return
        }
      }
      // 切换当前账号：指向待建账号时用它落库后的 id
      const nextActive = drafts[activeSel]?.id ?? createdIds.get(activeSel)
      if (nextActive && nextActive !== editingProvider.activeAccountId) {
        const ar = await window.moaAPI.setActiveProviderAccount(editingProvider.id, nextActive)
        if (!ar.success) {
          setError(String(ar.error || '切换账号失败'))
          return
        }
      }
      onDone()
      return
    } catch (err) {
      setError(String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div className="bg-card border border-border rounded-xl p-5 w-96 shadow-2xl max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-semibold text-foreground mb-4">{editing ? '编辑厂商' : '添加厂商'}</h3>

        {!editing && (
        <div className="mb-3">
          <p className="text-xs text-muted-foreground mb-1.5">快速选择：</p>
          <div className="flex flex-wrap gap-1.5">
            {BUILT_IN_PROVIDER_TEMPLATES.map((t) => (
              <button
                key={t.name}
                onClick={() => { setName(t.name); setBaseUrl(t.baseUrl) }}
                className={`px-2 py-1 text-xs rounded-md border transition-colors ${
                  name === t.name
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border text-muted-foreground hover:border-primary/50'
                }`}
              >
                {t.name}
              </button>
            ))}
          </div>
        </div>
        )}

        <div className="space-y-3">
          <div>
            <label className="text-xs text-muted-foreground block mb-1">名称 *</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              placeholder="例如：OpenAI"
            />
          </div>
          <div>
            <label className="text-xs text-muted-foreground block mb-1">API 地址</label>
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              placeholder="例如：https://api.openai.com/v1"
            />
          </div>
          {/* ── 新建：单账号（Key 与旧版一致）；编辑时下沉到下方「账号」区 ── */}
          {!editing && (
          <>
          <div>
            <label className="text-xs text-muted-foreground block mb-1">API Key（回环地址可留空）</label>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              placeholder="sk-...（本地回环地址可留空）"
            />
          </div>

          </>
          )}

          {/* ── 编辑：账号管理（同一来源可挂多个账号，Plan 账号与按量账号各配各的 Key）── */}
          {editing && cur && (
          <div className="rounded-md border border-border bg-muted/30 p-2 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">账号（{liveCount}）</span>
              <button
                type="button"
                onClick={addDraft}
                className="flex items-center gap-1 text-xs text-primary hover:text-primary/80"
              >
                <Plus className="w-3 h-3" /> 添加账号
              </button>
            </div>

            {/* 账号切换：点选后下方表单编辑该账号 */}
            <div className="flex flex-wrap gap-1">
              {drafts.map((d, i) => (
                <button
                  key={d.id ?? `new-${i}`}
                  type="button"
                  onClick={() => setSel(i)}
                  className={`px-2 py-1 text-xs rounded-md border transition-colors ${
                    i === sel
                      ? 'border-primary bg-primary/10 text-foreground'
                      : 'border-border text-muted-foreground hover:border-primary/50'
                  }`}
                  title={d.label || undefined}
                >
                  {accountDraftName(d, i)}
                  {d.id !== null && activeSel === i && (
                    <span className="ml-1 text-[10px] text-primary">当前</span>
                  )}
                  {d.id === null && <span className="ml-1 text-[10px] text-muted-foreground">新</span>}
                </button>
              ))}
            </div>

            <div>
              <label className="text-xs text-muted-foreground block mb-1">账号备注（可空）</label>
              <input
                value={cur.label}
                onChange={(e) => patchDraft(sel, { label: e.target.value })}
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="例如：工作号 / 家庭号"
              />
            </div>

            <div>
              <label className="text-xs text-muted-foreground block mb-1">该账号的 API Key（回环地址可留空）</label>
              <input
                type="password"
                value={cur.apiKey}
                onChange={(e) => patchDraft(sel, { apiKey: e.target.value })}
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="sk-...（每个账号各自独立，互不共享）"
              />
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => setActiveSel(sel)}
                disabled={activeSel === sel}
                className="px-2 py-1 text-xs rounded-md border border-border text-muted-foreground hover:text-foreground disabled:opacity-40"
                title="调用改用该账号"
              >
                {activeSel === sel ? '当前使用中' : '设为当前账号'}
              </button>
              <button
                type="button"
                onClick={() => removeDraft(sel)}
                disabled={liveCount <= 1}
                className="px-2 py-1 text-xs rounded-md border border-border text-muted-foreground hover:text-destructive disabled:opacity-40"
                title={liveCount <= 1 ? '至少保留一个账号' : '删除该账号（凭据与用量一并移除）'}
              >
                删除账号
              </button>
            </div>
          </div>
          )}
        </div>

        {error && <p className="text-xs text-destructive mt-2">{error}</p>}

        <div className="flex justify-end gap-2 mt-4">
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            取消
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-3 py-1.5 text-xs bg-primary text-primary-foreground rounded-md hover:opacity-90 disabled:opacity-50"
          >
            {saving ? '保存中...' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Title Settings Section ──

function TitleSettingsSection() {
  const { settings, updateSetting } = useSettingsStore()
  const providers = useConfigStore((s) => s.providers)
  const titleCfg = settings.title

  // Only show models from providers with access (API key or local endpoint) — title generation requires a working connection
  const allModelOptions = providers
    .filter((p) => hasProviderAccess(p))
    .flatMap((p) =>
    (p.models || []).map((m) => ({
      label: `${p.name} · ${m.id}（${p.billing === 'plan' ? 'Plan' : '按量'}）`,
      value: `${p.id}:${m.id}`,
      providerId: p.id,
      modelId: m.id
    }))
  )

  const setTitle = (partial: Partial<TitleSettings>) => {
    updateSetting('title', { ...titleCfg, ...partial })
  }

  return (
    <div className="space-y-5 max-w-xl">
      <p className="text-sm text-muted-foreground">
        配置 AI 自动为对话生成标题。需要选择一个可用的轻量模型（已配置 API Key 或回环地址）来执行标题生成。
      </p>

      <SettingRow label="标题模型" hint="用于生成标题的轻量模型（建议选择便宜快速的模型）">
        <select
          value={titleCfg.providerId ? `${titleCfg.providerId}:${titleCfg.modelId}` : ''}
          onChange={(e) => {
            const { providerId: pid, modelId: mid } = splitModelKey(e.target.value)
            setTitle({ providerId: pid || '', modelId: mid || '' })
          }}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
        >
          <option value="">未配置（不生成标题）</option>
          {allModelOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      </SettingRow>

      <SettingRow label="生成模式" hint="何时自动生成初始标题">
        <select
          value={titleCfg.autoMode}
          onChange={(e) => setTitle({ autoMode: e.target.value as TitleSettings['autoMode'] })}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
        >
          <option value="first_and_manual">首次回复后 + 手动</option>
          <option value="first_reply">仅首次回复后</option>
          <option value="first_message">首次消息后</option>
          <option value="manual_only">仅手动</option>
        </select>
      </SettingRow>

      <SettingRow label="实时更新" hint="对话进行中是否自动刷新标题">
        <select
          value={titleCfg.realtimeMode}
          onChange={(e) => setTitle({ realtimeMode: e.target.value as TitleSettings['realtimeMode'] })}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
        >
          <option value="off">关闭</option>
          <option value="every_reply">每次回复</option>
          <option value="every_n_rounds">每 N 轮</option>
        </select>
      </SettingRow>

      {titleCfg.realtimeMode === 'every_n_rounds' && (
        <SettingRow label="轮数间隔" hint="每 N 轮对话后更新标题">
          <input
            type="number"
            min={1}
            max={50}
            value={titleCfg.realtimeN}
            onChange={(e) => setTitle({ realtimeN: Math.max(1, Number(e.target.value) || 5) })}
            className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
          />
        </SettingRow>
      )}

      <SettingRow label="最大长度" hint="生成标题的最大字符数">
        <input
          type="number"
          min={10}
          max={100}
          value={titleCfg.maxLength}
          onChange={(e) => setTitle({ maxLength: Math.max(10, Math.min(100, Number(e.target.value) || 50)) })}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
        />
      </SettingRow>

      <SettingRow label="语言" hint="生成标题的语言偏好">
        <select
          value={titleCfg.language}
          onChange={(e) => setTitle({ language: e.target.value as TitleSettings['language'] })}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
        >
          <option value="auto">跟随对话</option>
          <option value="zh">中文</option>
          <option value="en">English</option>
        </select>
      </SettingRow>
    </div>
  )
}

// ── Shared sub-components ──

function SettingRow({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="flex-1 min-w-0">
        <label className="block text-sm font-medium text-foreground">{label}</label>
        {hint && <p className="text-xs text-muted-foreground mt-0.5">{hint}</p>}
      </div>
      <div className="flex-shrink-0 w-48">{children}</div>
    </div>
  )
}

function ToggleSwitch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors ${
        checked ? 'bg-primary' : 'bg-input'
      }`}
    >
      <span
        className={`pointer-events-none block h-4 w-4 rounded-full bg-background shadow-sm ring-0 transition-transform ${
          checked ? 'translate-x-4' : 'translate-x-0'
        }`}
      />
    </button>
  )
}
