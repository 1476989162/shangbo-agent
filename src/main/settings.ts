import type Database from 'better-sqlite3'
import { getDb, onDatabaseClose } from './db'

/**
 * 设置项以 JSON 字符串存于 settings 表，避免为每个开关加一次迁移。
 *
 * 写透内存缓存：设置是读多写少，getSetting 先查内存、未命中再读库；
 * 缺省未写入的键同步做负缓存（SETTING_MISSING），避免每轮 20+ 次默认配置读取
 * 反复 prepare + 查 SQLite；setSetting 写库成功后同步更新内存并覆盖负缓存。
 * 缓存与 DB 实例绑定（而非全局永久）：关库重开（测试多库切换）时实例变化即整体失效，
 * 并清理复用的 prepared statement，从根上杜绝跨库脏读。
 */

const SETTING_MISSING = Symbol('setting-missing')
const settingsCache = new Map<string, unknown>()
/** 缓存归属的 DB 实例；关库重开后实例变化，读写前自动整桶失效。 */
let cacheOwner: Database.Database | null = null
let selectSettingStmt: Database.Statement<[string], { value: string } | undefined> | null = null
let upsertSettingStmt: Database.Statement<[string, string], unknown> | null = null

function ensureCacheScope(): void {
  let db: Database.Database | null = null
  try {
    db = getDb()
  } catch {
    // 库尚未初始化（如单测只调 clearSettingsCache）：保持现状，不抛错
    return
  }
  if (db !== cacheOwner) {
    settingsCache.clear()
    cacheOwner = db
    selectSettingStmt = null
    upsertSettingStmt = null
  }
}

/** 测试/关库用：清空写透缓存并解绑 DB 实例。 */
export function clearSettingsCache(): void {
  settingsCache.clear()
  cacheOwner = null
  selectSettingStmt = null
  upsertSettingStmt = null
}

// 关库同步清理：db/index.ts 只暴露钩子、不反向依赖 settings，
// 静态单向依赖 settings → db，无循环导入。
onDatabaseClose(clearSettingsCache)

/** 设置项以 JSON 字符串存于 settings 表，避免为每个开关加一次迁移。 */
export function getSetting<T>(key: string, fallback: T): T {
  ensureCacheScope()
  if (settingsCache.has(key)) {
    const cached = settingsCache.get(key)
    return cached === SETTING_MISSING ? fallback : (cached as T)
  }
  if (!selectSettingStmt) {
    selectSettingStmt = getDb().prepare('SELECT value FROM settings WHERE key = ?') as Database.Statement<
      [string],
      { value: string } | undefined
    >
  }
  const stmt = selectSettingStmt
  const row = stmt.get(key)
  if (!row) {
    settingsCache.set(key, SETTING_MISSING)
    return fallback
  }
  try {
    const value = JSON.parse(row.value) as T
    settingsCache.set(key, value)
    return value
  } catch {
    return fallback
  }
}

export function setSetting(key: string, value: unknown): void {
  ensureCacheScope()
  if (!upsertSettingStmt) {
    upsertSettingStmt = getDb().prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ) as Database.Statement<[string, string], unknown>
  }
  const stmt = upsertSettingStmt
  stmt.run(key, JSON.stringify(value))
  // 写透：落库成功才更新内存；先对齐 DB 实例作用域，避免跨库污染。
  ensureCacheScope()
  settingsCache.set(key, value)
  // 缓存联动失效：技能/经验/MCP 都是读多写少，写时立即失效，避免 30s-5min 延迟。
  // 用动态 import 避免 settings ↔ loader/store 循环依赖；失效失败不影响主写。
  try {
    if (key === 'agent.skillDirs' || key.startsWith('agent.plugins') || key.startsWith('agent.skill')) {
      void import('./skills/loader').then((m) => m.invalidateSkillPacksCache?.()).catch(() => undefined)
      void import('./agent/runtime').then((m) => m.invalidateContextStaticsCache?.()).catch(() => undefined)
    }
    if (key.startsWith('agent.mcp') || key === 'agent.mcpServers' || key === 'browser.chromeAttach9222') {
      void import('./mcp/manager').then((m) => {
        try { m.mcpManager.invalidateStatusCache() } catch { /* 状态缓存失效失败不影响主写，下次读自动重建 */ }
        // 9222 附着开关翻转后旧 chrome-devtools 进程参数已过期，必须停掉等下次冷启动；
        // agent.mcp.servers 改参同样可能影响它，一并重建最稳（stopServer 幂等、无实例时仅清缓存）。
        if (key === 'browser.chromeAttach9222' || key === 'agent.mcp.servers') {
          void m.mcpManager.stopServer('chrome-devtools').catch(() => undefined)
        }
      }).catch(() => undefined)
      void import('./agent/agentLoop').then((m) => m.invalidateMcpSchemasCache?.()).catch(() => undefined)
      void import('./agent/runtime').then((m) => m.invalidateContextStaticsCache?.()).catch(() => undefined)
    }
    if (key === 'agent.plugins' || key === 'agent.instructions' || key === 'agent.computerUse') {
      void import('./agent/runtime').then((m) => m.invalidateContextStaticsCache?.()).catch(() => undefined)
    }
  } catch { /* 联动失效是 best-effort，主写已落库成功，不阻断 */ }
}

export function getAllSettings(): Record<string, unknown> {
  const rows = getDb().prepare('SELECT key, value FROM settings').all() as {
    key: string
    value: string
  }[]
  const out: Record<string, unknown> = {}
  for (const row of rows) {
    try {
      out[row.key] = JSON.parse(row.value)
    } catch {
      out[row.key] = row.value
    }
  }
  // 全量读顺手回填缓存：与单条读写同一份内存视图，不引入第二口径。
  ensureCacheScope()
  for (const [key, value] of Object.entries(out)) settingsCache.set(key, value)
  return out
}
