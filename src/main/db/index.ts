import { app } from 'electron'
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import log from 'electron-log/main'
import { saveDataUrlImageSync } from '../storage/images'
import type { ContentBlock } from '../../shared/types'

let db: Database.Database | null = null
let dbFilePath = ''

interface Migration {
  version: number
  sql: string
  /** 同事务内、sql 执行后运行的迁移钩子。 */
  afterSql?: (database: Database.Database) => void
  /** 事务提交后执行的收尾钩子（如 VACUUM，SQLite 禁止在事务内跑 VACUUM）。 */
  postTransaction?: (database: Database.Database) => void
}

/** v10 FTS5 纯文本提取表达式：只索引对话正文（text 块），排除海量工具原始日志与内部思考，防止 trigram 倒排索引膨胀到上百 MB。 */
function ftsPlainTextExpr(col: string): string {
  return `CASE WHEN json_valid(${col}) AND json_type(${col}) = 'array'
    THEN COALESCE((
      SELECT group_concat(
        CASE json_extract(value, '$.type')
          WHEN 'text' THEN json_extract(value, '$.text')
          ELSE NULL
        END, char(10))
      FROM json_each(${col})), '')
    ELSE substr(${col}, 1, 2000) END`
}

/** 把历史消息里的内联 base64 图片（含 tool_result.image 与旧 image 块）迁出到 userData/images。 */
function offloadInlineImagesInDb(database: Database.Database): { rowsUpdated: number; imagesMoved: number } {
  const rows = database
    .prepare(`SELECT id, conversation_id, blocks FROM messages WHERE blocks LIKE '%"data:image/%'`)
    .all() as { id: string; conversation_id: string; blocks: string }[]
  if (rows.length === 0) return { rowsUpdated: 0, imagesMoved: 0 }

  const updateStmt = database.prepare('UPDATE messages SET blocks = ? WHERE id = ?')
  let rowsUpdated = 0
  let imagesMoved = 0

  for (const row of rows) {
    let blocks: ContentBlock[]
    try {
      const parsed = JSON.parse(row.blocks)
      if (!Array.isArray(parsed)) continue
      blocks = parsed as ContentBlock[]
    } catch {
      continue
    }

    let changed = false
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]
      if (block.type === 'tool_result' && block.image?.dataUrl && !block.image.file) {
        const saved = saveDataUrlImageSync(row.conversation_id, block.image)
        if (saved) {
          blocks[i] = { ...block, image: saved }
          changed = true
          imagesMoved++
        }
      } else if (block.type === 'image' && block.dataUrl && !block.file) {
        const saved = saveDataUrlImageSync(row.conversation_id, {
          mimeType: block.mimeType,
          dataUrl: block.dataUrl
        })
        if (saved) {
          blocks[i] = { type: 'image', mimeType: saved.mimeType, file: saved.file }
          changed = true
          imagesMoved++
        }
      }
    }

    if (changed) {
      updateStmt.run(JSON.stringify(blocks), row.id)
      rowsUpdated++
    }
  }
  return { rowsUpdated, imagesMoved }
}

/**
 * 迁移一旦发布就不可修改，只能追加新版本。
 * 消息以 parent_id 组成树，而不是线性数组——「编辑重发」「重新生成」「分支切换」
 * 都建立在树结构上，这是本应用最不可妥协的数据模型决策。
 */
const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS conversations (
        id            TEXT PRIMARY KEY,
        title         TEXT NOT NULL DEFAULT '新对话',
        project_id    TEXT,
        provider_id   TEXT,
        model         TEXT,
        system_prompt TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        archived_at   INTEGER
      );

      CREATE TABLE IF NOT EXISTS messages (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_id       TEXT REFERENCES messages(id) ON DELETE CASCADE,
        role            TEXT NOT NULL,
        blocks          TEXT NOT NULL DEFAULT '[]',
        status          TEXT NOT NULL DEFAULT 'done',
        error           TEXT,
        provider_id     TEXT,
        model           TEXT,
        usage           TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conv   ON messages(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_id);

      CREATE TABLE IF NOT EXISTS conversation_state (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        active_leaf_id  TEXT
      );

      CREATE TABLE IF NOT EXISTS providers (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        kind       TEXT NOT NULL,
        base_url   TEXT NOT NULL,
        models     TEXT NOT NULL DEFAULT '[]',
        enabled    INTEGER NOT NULL DEFAULT 1,
        priority   INTEGER NOT NULL DEFAULT 100,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id              TEXT PRIMARY KEY,
        scope           TEXT NOT NULL DEFAULT 'global',
        conversation_id TEXT,
        content         TEXT NOT NULL,
        embedding       BLOB,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        transport    TEXT NOT NULL,
        command      TEXT,
        args         TEXT NOT NULL DEFAULT '[]',
        url          TEXT,
        env          TEXT NOT NULL DEFAULT '{}',
        enabled      INTEGER NOT NULL DEFAULT 0,
        auto_approve TEXT NOT NULL DEFAULT '[]',
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      `
    },
    {
    // v2：供应商支持自定义 HTTP 请求头（部分网关如 opencode 要求 x-opencode-session）
    version: 2,
    sql: `ALTER TABLE providers ADD COLUMN headers TEXT NOT NULL DEFAULT '{}';`
  },
  {
    // v3：对话可绑定本机项目目录，作为工具相对路径与命令工作目录的锚点
    version: 3,
    sql: `ALTER TABLE conversations ADD COLUMN working_dir TEXT;`
  },
  {
    // v4：手机远程已配对设备（元数据；密钥与令牌走 secrets.ts，不落库明文）
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS remote_devices (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL DEFAULT '未命名手机',
        phone_public_key TEXT NOT NULL DEFAULT '',
        created_at       INTEGER NOT NULL,
        last_seen_at     INTEGER,
        revoked_at       INTEGER
      );
      CREATE TABLE IF NOT EXISTS remote_audit (
        id          TEXT PRIMARY KEY,
        kind        TEXT NOT NULL,
        detail      TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_remote_audit_time ON remote_audit(created_at);
    `
  },
  {
    // v5：许愿模式 / 自主任务 / 经验库
    version: 5,
    sql: `
      ALTER TABLE conversations ADD COLUMN mode TEXT;

      CREATE TABLE IF NOT EXISTS autonomous_tasks (
        id              TEXT PRIMARY KEY,
        name            TEXT NOT NULL,
        prompt          TEXT NOT NULL,
        acceptance      TEXT NOT NULL DEFAULT '',
        working_dir     TEXT NOT NULL,
        schedule        TEXT NOT NULL DEFAULT 'manual',
        interval_minutes INTEGER,
        verify_command  TEXT NOT NULL DEFAULT '',
        max_verify_attempts INTEGER NOT NULL DEFAULT 2,
        enabled         INTEGER NOT NULL DEFAULT 1,
        conversation_id TEXT,
        next_run_at     INTEGER,
        last_run_at     INTEGER,
        last_status     TEXT,
        last_error      TEXT,
        failure_count   INTEGER NOT NULL DEFAULT 0,
        max_steps       INTEGER NOT NULL DEFAULT 80,
        max_runs_per_day INTEGER NOT NULL DEFAULT 12,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_autonomous_due
        ON autonomous_tasks(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS autonomous_runs (
        id              TEXT PRIMARY KEY,
        task_id         TEXT NOT NULL REFERENCES autonomous_tasks(id) ON DELETE CASCADE,
        conversation_id TEXT,
        run_id          TEXT,
        status          TEXT NOT NULL,
        summary         TEXT NOT NULL DEFAULT '',
        error           TEXT,
        started_at      INTEGER NOT NULL,
        finished_at     INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_autonomous_runs_task
        ON autonomous_runs(task_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS lessons (
        id              TEXT PRIMARY KEY,
        scope           TEXT NOT NULL DEFAULT 'global',
        project_path    TEXT,
        title           TEXT NOT NULL,
        content         TEXT NOT NULL,
        source_task_id  TEXT,
        source_run_id   TEXT,
        confidence      REAL NOT NULL DEFAULT 0.5,
        use_count       INTEGER NOT NULL DEFAULT 0,
        last_used_at    INTEGER,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lessons_scope
        ON lessons(scope, project_path, updated_at DESC);
    `
    },
    {
      // v6：上下文轮间摘要缓存（覆盖到哪个 messageId + 摘要正文）
      version: 6,
      sql: `ALTER TABLE conversations ADD COLUMN summary_json TEXT;`
    },
    {
      // v7：记录消息发送时的协同 / 代码模式，避免统计时用“是否绑定目录”猜模式
      version: 7,
      sql: `ALTER TABLE messages ADD COLUMN usage_mode TEXT;`
    },
    {
      // v8：对标 linger 的双层记忆 / 主动决策 / 异步分身一次性建表。
      // 五个阶段共用这一个迁移，避免后续阶段反复追加版本号。
      // 注意：wiki_pages.changes 由代码生成，工具入参不接受伪造的 Change Log。
      version: 8,
      sql: `
      CREATE TABLE IF NOT EXISTS wiki_pages (
        id          TEXT PRIMARY KEY,
        kind        TEXT NOT NULL,
        title       TEXT NOT NULL,
        sections    TEXT NOT NULL DEFAULT '[]',
        links       TEXT NOT NULL DEFAULT '[]',
        changes     TEXT NOT NULL DEFAULT '[]',
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wiki_pages_kind ON wiki_pages(kind, updated_at DESC);

      CREATE TABLE IF NOT EXISTS proactive_rules (
        kind        TEXT PRIMARY KEY,
        action      TEXT NOT NULL,
        updated_at  INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proactive_clues (
        kind        TEXT NOT NULL,
        action      TEXT NOT NULL,
        seen        INTEGER NOT NULL DEFAULT 1,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (kind, action)
      );

      CREATE TABLE IF NOT EXISTS proactive_daily_log (
        day_str     TEXT NOT NULL,
        item_key    TEXT NOT NULL,
        action      TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (day_str, item_key)
      );

      CREATE TABLE IF NOT EXISTS delegated_tasks (
        id                     TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        child_conversation_id  TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        title                  TEXT NOT NULL,
        brief                  TEXT NOT NULL,
        state                  TEXT NOT NULL DEFAULT 'running',
        workspace_dir          TEXT,
        last_report            TEXT NOT NULL DEFAULT '',
        error                  TEXT,
        created_at             INTEGER NOT NULL,
        updated_at             INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_delegated_parent ON delegated_tasks(parent_conversation_id, created_at DESC);
    `
    },
  {
    // v9：消息全文检索（FTS5 trigram，支持中日韩子串）+ 索引补齐。
    // plain_text 只存“文本/思考/工具结果正文”，JSON 字段名（type/content/toolUseId）
    // 不进索引，从根上消除 LOWER(blocks) LIKE 误命中字段名的问题。
    // trigram 对 >=3 字符的中英文都可子串匹配；更短的词走 LIKE 回退（见 searchOriginalMessages）。
    version: 9,
    sql: `
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        id UNINDEXED,
        plain_text,
        tokenize='trigram'
      );
      CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
      CREATE INDEX IF NOT EXISTS idx_delegated_child ON delegated_tasks(child_conversation_id);
      DROP TRIGGER IF EXISTS trg_messages_fts_ai;
      CREATE TRIGGER trg_messages_fts_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, id, plain_text)
        VALUES (
          new.rowid,
          new.id,
          CASE WHEN json_valid(new.blocks) AND json_type(new.blocks) = 'array'
            THEN COALESCE((
              SELECT group_concat(
                CASE json_extract(value, '$.type')
                  WHEN 'text' THEN json_extract(value, '$.text')
                  WHEN 'reasoning' THEN json_extract(value, '$.text')
                  WHEN 'tool_result' THEN json_extract(value, '$.content')
                  ELSE ''
                END, char(10))
              FROM json_each(new.blocks)), '')
            ELSE new.blocks END
        );
      END;
      DROP TRIGGER IF EXISTS trg_messages_fts_ad;
      CREATE TRIGGER trg_messages_fts_ad AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts WHERE rowid = old.rowid;
      END;
      DROP TRIGGER IF EXISTS trg_messages_fts_au;
      CREATE TRIGGER trg_messages_fts_au AFTER UPDATE OF blocks ON messages BEGIN
        UPDATE messages_fts SET plain_text = (
          CASE WHEN json_valid(new.blocks) AND json_type(new.blocks) = 'array'
            THEN COALESCE((
              SELECT group_concat(
                CASE json_extract(value, '$.type')
                  WHEN 'text' THEN json_extract(value, '$.text')
                  WHEN 'reasoning' THEN json_extract(value, '$.text')
                  WHEN 'tool_result' THEN json_extract(value, '$.content')
                  ELSE '' END, char(10))
              FROM json_each(new.blocks)), '')
            ELSE new.blocks END
        ) WHERE rowid = new.rowid;
      END;
      INSERT INTO messages_fts(rowid, id, plain_text)
      SELECT m.rowid, m.id,
        CASE WHEN json_valid(m.blocks) AND json_type(m.blocks) = 'array'
          THEN COALESCE((
            SELECT group_concat(
              CASE json_extract(value, '$.type')
                WHEN 'text' THEN json_extract(value, '$.text')
                WHEN 'reasoning' THEN json_extract(value, '$.text')
                WHEN 'tool_result' THEN json_extract(value, '$.content')
                ELSE '' END, char(10))
            FROM json_each(m.blocks)), '')
          ELSE m.blocks END
      FROM messages AS m
      WHERE NOT EXISTS (SELECT 1 FROM messages_fts AS f WHERE f.rowid = m.rowid);
    `
  },
  {
    // v10：数据库瘦身与流式零写放大。
    // 1. 新增 tool_use_count 整型列 + 覆盖索引 idx_messages_usage_cover，getUsageStats 不再回表扫大 blocks 页；
    // 2. 把历史 tool_result.image / image 块的内联 base64 迁出到 userData/images；
    // 3. FTS5 改为流式期间不触发（仅 status != 'streaming' 入索引），仅索引对话正文 text 块，
    //    且必须 DROP + 重建虚拟表以彻底清除旧版海量 trigram 段（DELETE FROM 只写 tombstone 不回收段）；
    // 4. 事务提交后执行 VACUUM + wal_checkpoint(TRUNCATE) 同步回收主库与 WAL 文件体积。
    version: 10,
    sql: `
      ALTER TABLE messages ADD COLUMN tool_use_count INTEGER;
      DROP TRIGGER IF EXISTS trg_messages_fts_ai;
      DROP TRIGGER IF EXISTS trg_messages_fts_ad;
      DROP TRIGGER IF EXISTS trg_messages_fts_au;
      DROP TRIGGER IF EXISTS trg_messages_fts_au_stream;
      DROP TABLE IF EXISTS messages_fts;
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        id UNINDEXED,
        plain_text,
        tokenize='trigram'
      );
    `,
    afterSql: (database) => {
      const moved = offloadInlineImagesInDb(database)
      if (moved.imagesMoved > 0) {
        log.info(`[db] v10 已迁出 ${moved.imagesMoved} 张内联图片（涉及 ${moved.rowsUpdated} 条消息）`)
      }
      database.exec(`
        UPDATE messages
        SET tool_use_count = CASE
          WHEN json_valid(blocks) AND json_type(blocks) = 'array'
          THEN (SELECT COUNT(*) FROM json_each(blocks) WHERE json_extract(value, '$.type') = 'tool_use')
          ELSE 0
        END
        WHERE tool_use_count IS NULL;

        -- 覆盖索引：getUsageStats 所需的全部列都在部分索引内，完全不回表扫大 blocks 页
        CREATE INDEX IF NOT EXISTS idx_messages_usage_cover
          ON messages(created_at, usage_mode, tool_use_count, usage)
          WHERE usage IS NOT NULL;

        CREATE TRIGGER trg_messages_fts_ai AFTER INSERT ON messages
        WHEN new.status != 'streaming'
        BEGIN
          INSERT INTO messages_fts(rowid, id, plain_text)
          VALUES (new.rowid, new.id, ${ftsPlainTextExpr('new.blocks')});
        END;

        CREATE TRIGGER trg_messages_fts_ad AFTER DELETE ON messages BEGIN
          DELETE FROM messages_fts WHERE rowid = old.rowid;
        END;

        CREATE TRIGGER trg_messages_fts_au AFTER UPDATE OF blocks, status ON messages
        WHEN new.status != 'streaming'
        BEGIN
          DELETE FROM messages_fts WHERE rowid = new.rowid;
          INSERT INTO messages_fts(rowid, id, plain_text)
          VALUES (new.rowid, new.id, ${ftsPlainTextExpr('new.blocks')});
        END;

        CREATE TRIGGER trg_messages_fts_au_stream AFTER UPDATE OF status ON messages
        WHEN new.status = 'streaming'
        BEGIN
          DELETE FROM messages_fts WHERE rowid = new.rowid;
        END;

        INSERT INTO messages_fts(rowid, id, plain_text)
        SELECT m.rowid, m.id, ${ftsPlainTextExpr('m.blocks')}
        FROM messages AS m
        WHERE m.status != 'streaming';
      `)
    },
    postTransaction: (database) => {
      database.pragma('wal_checkpoint(TRUNCATE)')
      database.exec('VACUUM')
      database.pragma('wal_checkpoint(TRUNCATE)')
    }
  }
]

function migrate(database: Database.Database): void {
  database.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)'
  )
  const applied = new Set(
    (database.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map(
      (row) => row.version
    )
  )

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue
    const run = database.transaction(() => {
      database.exec(migration.sql)
      migration.afterSql?.(database)
      database
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(migration.version, Date.now())
    })
    run()
    migration.postTransaction?.(database)
    log.info(`[db] 已应用迁移 v${migration.version}`)
  }
}

export function getDb(): Database.Database {
  if (db) return db

  const dir = app.getPath('userData')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // 忽略目录已存在或创建失败
  }
  dbFilePath = join(dir, 'shangbo-agent.db')
  db = new Database(dbFilePath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('synchronous = NORMAL')
  // 有界页缓存（4MB）+ WAL 体积封顶（8MB），防止大库读写与长轮流式写入把主进程原生内存撑高
  db.pragma('cache_size = -4000')
  db.pragma('journal_size_limit = 8388608')
  migrate(db)
  log.info(`[db] 已打开 ${dbFilePath}`)
  return db
}

export function getDbPath(): string {
  return dbFilePath || join(app.getPath('userData'), 'shangbo-agent.db')
}

/**
 * 关库同步钩子：由 settings.ts 注册 clearSettingsCache。
 * 用同步回调而非 closeDatabase 内动态 import——后者是微任务，
 * 若关库后立刻重开库并写新值，延迟执行的清理会误清下个 DB 的缓存。
 */
type DatabaseCloseHook = () => void
const closeHooks: DatabaseCloseHook[] = []

export function onDatabaseClose(hook: DatabaseCloseHook): void {
  closeHooks.push(hook)
}

export function closeDatabase(): void {
  if (!db) return
  db.close()
  db = null
  // 设置写透缓存与 DB 实例绑定（实例变化即整体失效），这里同步跑钩子做双保险。
  for (const hook of closeHooks) {
    try {
      hook()
    } catch {
      // 清理钩子失败不影响关库
    }
  }
  log.info('[db] 已关闭')
}
