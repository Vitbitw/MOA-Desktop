// ─── LLM 输出宽容解析工具（原 pricing/probe.ts 搬出，供专家团生成等复用）────

/** 包裹对象中可能承载数组的字段名 */
const WRAPPER_ARRAY_KEYS = ['data', 'pricing', 'prices', 'items', 'models', 'result', 'entries', 'experts'] as const

/** 从 LLM 输出中提取条目数组：支持数组 / { data|pricing|...: [...] } 包裹 / 单个对象。
 *  泛型 T 供复用方（如专家团生成器）指定条目形状 */
export function extractJsonArray<T = unknown>(content: string): T[] | null {
  let s = content.replace(/```[a-zA-Z]*/g, '').trim()
  // 截掉前置说明文字（定位到首个 [ 或 {）
  const firstJson = s.search(/[[{]/)
  if (firstJson > 0) s = s.slice(firstJson)

  // 1) 数组形态
  const arrStart = s.indexOf('[')
  const arrEnd = s.lastIndexOf(']')
  if (arrStart !== -1 && arrEnd > arrStart) {
    try {
      const parsed = JSON.parse(s.slice(arrStart, arrEnd + 1))
      if (Array.isArray(parsed)) return parsed as T[]
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>
        for (const key of WRAPPER_ARRAY_KEYS) {
          const v = obj[key]
          if (Array.isArray(v)) return v as T[]
        }
      }
    } catch {
      /* fallthrough */
    }
  }

  // 2) 单个对象（平衡花括号截取，避免拖尾文字导致 parse 失败）
  const braceStart = s.indexOf('{')
  if (braceStart !== -1) {
    let depth = 0
    let braceEnd = -1
    for (let i = braceStart; i < s.length; i++) {
      const ch = s[i]
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) { braceEnd = i; break }
      }
    }
    if (braceEnd !== -1) {
      try {
        const obj = JSON.parse(s.slice(braceStart, braceEnd + 1))
        if (obj && typeof obj === 'object') {
          const o = obj as Record<string, unknown>
          for (const key of WRAPPER_ARRAY_KEYS) {
            const v = o[key]
            if (Array.isArray(v)) return v as T[]
          }
          return [o as unknown as T]
        }
      } catch {
        /* ignore */
      }
    }
  }
  return null
}

/** 从 LLM 输出中提取第一个平衡花括号 JSON 对象（剥 markdown 代码块、容错前置说明与拖尾文字；字符串感知：引号内 {} 不计入平衡——N-1）。失败返回 null */
export function extractJsonObject(content: string): Record<string, unknown> | null {
  let s = content.replace(/```[a-zA-Z]*/g, '').trim()
  // 截掉前置说明文字（定位到首个 [ 或 {）
  const firstJson = s.search(/[[{]/)
  if (firstJson > 0) s = s.slice(firstJson)

  const braceStart = s.indexOf('{')
  if (braceStart === -1) return null
  let depth = 0
  let braceEnd = -1
  let inString = false // 字符串感知（N-1）：双引号内的 {} 不计入平衡深度
  for (let i = braceStart; i < s.length; i++) {
    const ch = s[i]
    if (inString) {
      if (ch === '\\') i++ // 转义：跳过被转义字符
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) { braceEnd = i; break }
    }
  }
  if (braceEnd === -1) return null

  try {
    const obj = JSON.parse(s.slice(braceStart, braceEnd + 1))
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** 可重试的 LLM 错误：5xx / 524（上游超时）/ 取消与超时（含 streamChat 的中文超时文案）/ 网络类 */
export function isRetriableLLMError(err: string): boolean {
  return /HTTP\s+5\d\d|HTTP\s+524|aborted|timed?\s*out|超时|流中断|temporarily unavailable|ECONNRESET|ECONNREFUSED|ENETUNREACH|network|fetch failed/i.test(err)
}
