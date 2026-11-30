// ─── 用量统计 ───
// 成本核算（手动/探查/内置单价链、峰谷窗口、Plan 期内摊销）已随「成本核算」功能移除（2026-11-30）。
// request_logs.cost 列保留在 schema 中（历史数据不迁移），新写入一律为 0。

import { getAllProviders } from '../providers/providerManager'

export interface UsageEntry {
  modelId: string
  /** 厂商 ID（用于按厂商分组；旧数据可能缺失） */
  providerId?: string
  /**
   * 记账账号 ID（写入时快照 = 当时的当前账号）。多账号来源下分组
   * 按它读，切账号不会把历史行重新归到别的账号头上（防串号）。
   * 旧数据无此字段 → 读取端回退 providerId（默认账号 id = providerId）。
   */
  accountId?: string
  role: 'sub' | 'agg' | 'title'
  prompt: number
  completion: number
}

/** 为每条用量记录补上账号快照（不再计算 cost） */
export function buildUsageEntries(
  entries: Array<{ modelId: string; providerId?: string; accountId?: string; role: UsageEntry['role']; prompt: number; completion: number }>
): UsageEntry[] {
  const providers = entries.some((e) => e.providerId !== undefined)
    ? new Map(getAllProviders().map((p) => [p.id, p] as const))
    : null
  return entries.map((e) => {
    const provider = e.providerId && providers ? providers.get(e.providerId) : undefined
    return { ...e, accountId: e.accountId ?? provider?.activeAccountId }
  })
}

/** 汇总多条用量记录 */
export function sumUsage(entries: UsageEntry[]): { prompt: number; completion: number } {
  let prompt = 0
  let completion = 0
  for (const e of entries) {
    prompt += e.prompt
    completion += e.completion
  }
  return { prompt, completion }
}
