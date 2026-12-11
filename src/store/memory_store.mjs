import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import {
  CHUNK_OVERLAP,
  CHUNK_SIZE,
  EMBEDDING_DIM,
  MIN_CHUNK_SIZE,
  chunkText,
  contentHash,
  distanceToSimilarity,
  estimateTokens,
} from './chunk.mjs'
import {
  DEFAULT_LOCAL_MODEL,
  LEGACY_VEC_TABLE,
  assertEmbeddingDim,
  isVecTableName,
  normalizeSpaceDescriptor,
  parseVecTableDim,
  spaceIdFor,
  vecTableFor,
} from './spaces.mjs'
import {
  KEYWORD_GATE_WEIGHTS,
  KEYWORD_WEIGHTS,
  RECALL_GATE_WEIGHTS,
  RECALL_WEIGHTS,
  bigrams,
  queryCoverage,
  recencyScore,
  scoreCandidate,
} from '../recall/score.mjs'
import { ftsOrExpression, planIsEmpty, planQueryTerms } from '../recall/terms.mjs'
import { isSensitiveText } from '../recall/sensitive.mjs'
import { clearsVectorFloor, vectorDistributionIsInformative, vectorFloorFor } from '../recall/vector_floor.mjs'

const MAX_IMPORT_ERRORS = 20
/** How many candidates `search` fetches per requested page, so chunk collapsing still fills it. */
const CHUNK_FETCH_MULTIPLIER = 4
const ARCHIVE_EXTERNAL_ID = "CASE WHEN json_valid(archive_meta) THEN json_extract(archive_meta, '$.provenance.externalId') END"
const SOURCE_SCAN_LIMIT = 256
const SOURCE_EXCERPT_LIMIT = 2

const KNOWLEDGE_CHECKS = ['provenance', 'conflict', 'integrity', 'retrieval']


/**
 * Build a typed knowledge error.
 *
 * `hint` is appended to the message **and** kept as a property. The property serves the HTTP
 * layer (which renders `{code, error, hint}` separately), but the model's tool path only sees
 * `error.message` — DSH renders `Error: ${message}` and drops sibling fields — so a hint that
 * lived only as a property never reached the caller that needed it most.
 *
 * @param code - stable error code. @param message - what went wrong.
 * @param hint - what to do about it; merged into the message when present.
 * @returns the error, ready to throw.
 */
function knowledgeError(code, message, hint) {
  const text = hint ? `${message}（${hint}）` : message
  return Object.assign(new Error(text), { code, hint })
}

function knowledgeIdOf(subjectId, assetScope) {
  return `kn_${createHash('sha256').update(`${subjectId}\0${assetScope}`, 'utf8').digest('hex').slice(0, 32)}`
}

/** JSON with object keys sorted recursively, so the same knowledge commit always digests identically. */
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

function knowledgeDigest(assetScope, ops, checks) {
  return createHash('sha256').update(canonical({ assetScope, ops, checks }), 'utf8').digest('hex')
}

function clamp(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * Resolve with the promise's value, or fall back to a rejection after `ms`.
 * Used to keep optional enrichment from turning a fast write into a slow one.
 */
function withDeadline(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) return promise
  let timer
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`topic inference exceeded ${ms}ms`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/** A SQLite unique-index collision, as better-sqlite3 reports it. */
function isUniqueViolation(error) {
  return error?.code === 'SQLITE_CONSTRAINT_UNIQUE'
    || error?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
    || /UNIQUE constraint failed/i.test(String(error?.message ?? ''))
}

function likeEscape(value) {
  return String(value).replace(/[\\%_]/g, match => `\\${match}`)
}

function normalizeImportArray(payload, key) {
  if (Array.isArray(payload)) return payload
  const value = payload && typeof payload === 'object' ? payload[key] : undefined
  return Array.isArray(value) ? value : []
}

/**
 * SQLite + sqlite-vec memory backend, ported from pi-mempalace 0.2.1.
 *
 * Native modules are loaded lazily so a missing or unbuildable dependency
 * degrades only this plugin. Callers await `open()` once; all query methods
 * stay synchronous afterwards, which matches better-sqlite3 semantics.
 */
export class MemoryStore {
  constructor(options = {}) {
    if (!options.memoryDir) throw new Error('dsh-mempalace: memoryDir is required')
    this.memoryDir = path.resolve(options.memoryDir)
    this.embed = options.embed
    if (typeof this.embed !== 'function') throw new Error('dsh-mempalace: embed function is required')
    this.space = normalizeSpaceDescriptor(options.space ?? {
      source: 'local',
      kind: '',
      model: options.embeddingModel ?? DEFAULT_LOCAL_MODEL,
      dim: options.embeddingDim ?? EMBEDDING_DIM,
    })
    // Width of the active space. Never a compile-time constant: every vector check
    // below compares against this, so a second width (cloud) needs no new query.
    this.embeddingDim = assertEmbeddingDim(this.space.dim)
    this.spaceId = null
    this.vecTable = null
    this.spaces = new Map()
    this.chunkSize = options.chunkSize ?? CHUNK_SIZE
    this.chunkOverlap = options.chunkOverlap ?? CHUNK_OVERLAP
    this.minChunkSize = options.minChunkSize ?? MIN_CHUNK_SIZE
    this.embedGraceMs = options.embedGraceMs
    // Result-count bounds are injected rather than read from config here, so the store
    // stays free of plugin config. They were validated and saved for a long time with no
    // reader, which is invisible only because the defaults happen to match the old
    // hard-coded numbers.
    this.searchDefaultResults = clamp(options.searchDefaultResults, 1, 50, 5)
    this.searchMaxResults = clamp(options.searchMaxResults, this.searchDefaultResults, 50, 20)
    /** Fall back to keyword search when the vector path fails or is cold. */
    this.keywordsFallback = options.keywordsFallback !== false
    /** Ask the local model for a topic when the caller did not supply one. */
    this.topicInferenceEnabled = options.topicInferenceEnabled === true
    /** `async (content) => topic` supplied by the embedding source; absent means none. */
    this.inferTopic = typeof options.inferTopic === 'function' ? options.inferTopic : null
    /** Cap on how long a write may wait for topic inference. Zero means no wait. */
    this.topicInferenceTimeoutMs = clamp(options.topicInferenceTimeoutMs, 0, 5000, 250)
    this.lastTopicInferenceSkipped = false
    this.logger = options.logger ?? console
    // Fail safe, not open: forgetting this option must not silently disable sensitivity
    // classification. `() => false` made every row look non-sensitive, so a key stored by a
    // caller that omitted the option came back through search — the dangerous default is the
    // silent one, not the strict one.
    this.sensitive = typeof options.sensitive === 'function' ? options.sensitive : isSensitiveText
    this.db = null
    this.opened = false
    this.opening = null
    this.ftsEnabled = false
    // Trigram index: FTS5's unicode61 tokenizer keeps a whole CJK clause as one
    // token, so Chinese queries miss it entirely. The trigram table is the net
    // that makes substring search work for CJK (and for mid-word Latin).
    this.ftsTrigramEnabled = false
    this.lastEmbeddingError = null
    this.lastEmbeddingErrorCode = null
    this.lastMigrationBackup = null
    this.l1Cache = new Map()
    this.stmts = {}
  }

  get dbPath() {
    return path.join(this.memoryDir, 'memories.db')
  }

  get storePath() {
    return path.join(this.memoryDir, 'memories.jsonl')
  }

  async open() {
    if (this.opened) return this
    if (this.opening) return this.opening
    this.opening = (async () => {
      fs.mkdirSync(this.memoryDir, { recursive: true })
      const databaseModule = await import('better-sqlite3')
      const Database = databaseModule.default ?? databaseModule
      const vecModule = await import('sqlite-vec')
      const loadVec = vecModule.load ?? vecModule.default?.load
      if (typeof loadVec !== 'function') throw new Error('sqlite-vec did not export load()')

      this.db = new Database(this.dbPath)
      loadVec(this.db)
      this.db.pragma('journal_mode = WAL')
      // Snapshot BEFORE any DDL. The old order ran the column migrations first, so the
      // "pre-migration" backup already carried chunk_index/archive_id/… — a rollback point
      // that contains the damage it is supposed to undo. Detect the need from the file
      // itself (no memories_fts yet / no embedding_spaces registry) rather than from
      // post-migration state.
      const needsSnapshot = this.#hasLegacyShape()
      if (needsSnapshot) await this.#backupBeforeSpaceMigration()
      this.#createSchema()
      this.#migrateLegacyColumns()
      this.#migrateArchiveColumns()
      await this.#ensureSpaces()
      // Clear orphaned FTS triggers BEFORE preparing statements: SQLite validates a trigger's
      // target table at prepare time, so a `memories_fts_tri_*` trigger left over from a
      // dropped index makes `INSERT INTO memories` fail to prepare and the palace cannot open.
      this.#clearOrphanedFtsTriggers()
      this.#prepare()
      this.#prepareFts()
      this.opened = true
      if (fs.existsSync(this.storePath) && this.countAll() === 0) this.migrateFromJsonl()
      return this
    })()
    try {
      return await this.opening
    } finally {
      this.opening = null
    }
  }

  #createSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL UNIQUE,
        project TEXT NOT NULL DEFAULT 'general',
        topic TEXT NOT NULL DEFAULT 'general',
        source TEXT NOT NULL DEFAULT 'manual',
        timestamp TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        importance REAL DEFAULT 0.5,
        chunk_index INTEGER DEFAULT 0,
        parent_id TEXT DEFAULT NULL,
        archive_id TEXT DEFAULT NULL,
        archive_digest TEXT DEFAULT NULL,
        subject_id TEXT DEFAULT NULL,
        archive_meta TEXT DEFAULT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project);
      CREATE INDEX IF NOT EXISTS idx_memories_topic ON memories(topic);
      CREATE INDEX IF NOT EXISTS idx_memories_timestamp ON memories(timestamp);
      CREATE INDEX IF NOT EXISTS idx_memories_content_hash ON memories(content_hash);

      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        entity_type TEXT DEFAULT 'unknown',
        properties TEXT DEFAULT '{}',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name);
      CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(entity_type);

      CREATE TABLE IF NOT EXISTS triples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subject TEXT NOT NULL,
        predicate TEXT NOT NULL,
        object TEXT NOT NULL,
        valid_from TEXT,
        valid_to TEXT,
        confidence REAL DEFAULT 1.0,
        source_memory_id TEXT,
        project TEXT DEFAULT 'general',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (subject) REFERENCES entities(id),
        FOREIGN KEY (object) REFERENCES entities(id)
      );
      CREATE INDEX IF NOT EXISTS idx_triples_subject ON triples(subject);
      CREATE INDEX IF NOT EXISTS idx_triples_object ON triples(object);
      CREATE INDEX IF NOT EXISTS idx_triples_predicate ON triples(predicate);
      CREATE INDEX IF NOT EXISTS idx_triples_valid ON triples(valid_from, valid_to);
      CREATE INDEX IF NOT EXISTS idx_triples_project ON triples(project);

      CREATE TABLE IF NOT EXISTS knowledge_commits (
        knowledge_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        commit_key TEXT NOT NULL,
        digest TEXT NOT NULL,
        state TEXT NOT NULL,
        asset_scope TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        ops TEXT NOT NULL,
        effects TEXT NOT NULL,
        inverse TEXT NOT NULL,
        checks TEXT NOT NULL,
        provenance TEXT NOT NULL,
        restores_revision INTEGER,
        created_at TEXT NOT NULL,
        PRIMARY KEY (knowledge_id, revision)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_commits_key ON knowledge_commits(commit_key);
      CREATE INDEX IF NOT EXISTS idx_knowledge_commits_state ON knowledge_commits(knowledge_id, state);
    `)
  }

  /**
   * Vector spaces and the per-space membership of each memory.
   *
   * `embedding_spaces` is the registry of live spaces (space id, model, width, physical
   * table); `memory_spaces` answers "does this memory have a vector in *that* space"
   * without trusting the single `embedded` flag. The registry is authoritative: an
   * existing but empty `vec0` table is still a space, which keeps a half-built space
   * from being overwritten by a different model of the same width.
   */
  async #ensureSpaces() {
    const db = this.db
    const hasRegistry = Boolean(db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'embedding_spaces'",
    ).get())
    db.exec(`
      CREATE TABLE IF NOT EXISTS embedding_spaces (
        space_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        table_name TEXT NOT NULL UNIQUE,
        provenance TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_spaces (
        memory_rowid INTEGER NOT NULL,
        space_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (memory_rowid, space_id)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_spaces_space ON memory_spaces(space_id, memory_rowid);
    `)
    if (!hasRegistry) this.#adoptLegacySpace()
    this.#resolveActiveSpace()
  }

  /**
   * Whether this file predates the current schema, judged without touching any DDL.
   *
   * A database written by an older version has a `memories` table but no `embedding_spaces`
   * registry. Reading sqlite_master is safe before `#createSchema()` runs.
   * @returns true when a pre-migration snapshot is warranted.
   */
  #hasLegacyShape() {
    try {
      const hasMemories = this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='memories'").get()
      if (!hasMemories) return false
      const hasRegistry = this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='embedding_spaces'").get()
      return !hasRegistry
    } catch (error) {
      // Fail closed: an unreadable sqlite_master means we cannot prove this file is current,
      // and a redundant snapshot costs one file while a skipped one costs the data. (In
      // practice the failure modes here — corrupt file, read-only mount — also break
      // #createSchema, so this is defence in depth rather than a live path.)
      this.logger.warn?.(`dsh-mempalace: 无法判断库是否为旧结构，保守起见仍备份：${error?.message ?? error}`)
      return true
    }
  }

  /** First run on an existing database: the current file is the rollback point. */
  async #backupBeforeSpaceMigration() {
    // Runs before #prepare() and before any DDL, so statements are not available and the
    // table shape is still the original one.
    const total = this.db.prepare('SELECT COUNT(*) AS cnt FROM memories').get().cnt
    if (total === 0) return
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dir = path.join(this.memoryDir, 'backups')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = path.join(dir, `memories-${stamp}.db`)
    await this.db.backup(target)
    this.lastMigrationBackup = target
    this.logger.info?.(`dsh-mempalace: 多空间迁移前已备份 ${target}`)
  }

  /**
   * Adopts the pre-existing `vec_memories` table in place instead of copying rows:
   * vec0 tables hold packed binary vectors, and a rename/copy would need a verified
   * round-trip for no benefit. Old data keeps its exact bytes and its dimension.
   */
  #adoptLegacySpace() {
    const db = this.db
    const legacy = db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(LEGACY_VEC_TABLE)
    if (!legacy) return
    const dim = parseVecTableDim(legacy.sql)
    if (!dim) {
      this.logger.warn?.('dsh-mempalace: 旧向量表维度无法识别，已跳过收养（旧数据保留在原表）')
      return
    }
    // The legacy table predates the model column; when the current config asks for the
    // local model at this width it *is* that space, otherwise record the shipped model.
    const model = this.space.source === 'local' && this.space.dim === dim
      ? this.space.model
      : DEFAULT_LOCAL_MODEL
    const descriptor = { source: 'local', kind: '', model, dim }
    const spaceId = spaceIdFor(descriptor)
    this.#insertSpaceRow({ spaceId, descriptor, tableName: LEGACY_VEC_TABLE, provenance: 'legacy-adopted' })
    db.prepare(`
      INSERT OR IGNORE INTO memory_spaces (memory_rowid, space_id, created_at)
      SELECT m.rowid, ?, ? FROM memories m JOIN ${LEGACY_VEC_TABLE} v ON v.rowid = m.rowid
    `).run(spaceId, new Date().toISOString())
  }

  #insertSpaceRow({ spaceId, descriptor, tableName, provenance }) {
    this.db.prepare(`
      INSERT INTO embedding_spaces (space_id, provider, kind, model, dim, table_name, provenance, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(spaceId, descriptor.source, descriptor.kind ?? '', descriptor.model, descriptor.dim,
      tableName, provenance, new Date().toISOString())
    const row = this.db.prepare('SELECT * FROM embedding_spaces WHERE space_id = ?').get(spaceId)
    this.spaces.set(spaceId, row)
    return row
  }

  /** Finds or creates the requested space and points the store's statements at its table. */
  #resolveActiveSpace() {
    const db = this.db
    const desired = this.space
    const spaceId = spaceIdFor(desired)
    let row = db.prepare('SELECT * FROM embedding_spaces WHERE space_id = ?').get(spaceId)
    if (!row) {
      const taken = new Set(db.prepare('SELECT table_name FROM embedding_spaces').all().map(entry => entry.table_name))
      const tableName = vecTableFor(spaceId, taken)
      try {
        db.exec(`CREATE VIRTUAL TABLE "${tableName}" USING vec0(embedding float[${desired.dim}])`)
      } catch (error) {
        throw Object.assign(new Error(`dsh-mempalace: 无法创建向量空间 ${spaceId} 的表 ${tableName}`), {
          code: 'MEMPALACE_SPACE_CREATE_FAILED',
          hint: `确认 sqlite-vec 已加载且 ${this.dbPath} 可写`,
          cause: error,
        })
      }
      row = this.#insertSpaceRow({ spaceId, descriptor: desired, tableName, provenance: 'created' })
    }
    if (!this.#vecTableExists(row.table_name)) {
      throw Object.assign(new Error(`dsh-mempalace: 向量空间 ${spaceId} 的表 ${row.table_name} 不存在`), {
        code: 'MEMPALACE_SPACE_MISSING',
        hint: `从 ${path.join(this.memoryDir, 'backups')} 恢复最近的 memories-*.db，或删除该空间注册后重建索引`,
      })
    }
    this.spaceId = spaceId
    this.vecTable = row.table_name
    this.spaces = new Map(db.prepare('SELECT * FROM embedding_spaces').all().map(entry => [entry.space_id, entry]))
    this.space = normalizeSpaceDescriptor({
      source: row.provider,
      kind: row.kind,
      model: row.model,
      dim: Number(row.dim),
    })
    this.embeddingDim = this.space.dim
  }

  #vecTableExists(tableName) {
    return Boolean(this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).get(tableName))
  }

  #migrateLegacyColumns() {
    for (const sql of [
      'ALTER TABLE memories ADD COLUMN chunk_index INTEGER DEFAULT 0',
      'ALTER TABLE memories ADD COLUMN parent_id TEXT DEFAULT NULL',
      'ALTER TABLE memories ADD COLUMN embedded INTEGER NOT NULL DEFAULT 1',
      'ALTER TABLE memories ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0',
    ]) {
      try { this.db.exec(sql) } catch { /* column already exists */ }
    }
  }

  /**
   * Archive ledger columns. The unique index is what makes a double submit impossible instead of
   * merely unlikely, so index creation is never swallowed.
   */
  #migrateArchiveColumns() {
    for (const sql of [
      'ALTER TABLE memories ADD COLUMN archive_id TEXT DEFAULT NULL',
      'ALTER TABLE memories ADD COLUMN archive_digest TEXT DEFAULT NULL',
      'ALTER TABLE memories ADD COLUMN subject_id TEXT DEFAULT NULL',
      'ALTER TABLE memories ADD COLUMN archive_meta TEXT DEFAULT NULL',
    ]) {
      try { this.db.exec(sql) } catch { /* column already exists */ }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_archive_id ON memories(archive_id);
      CREATE INDEX IF NOT EXISTS idx_memories_archive_source
        ON memories(subject_id, (${ARCHIVE_EXTERNAL_ID})) WHERE archive_meta IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_archive_chunk ON memories(archive_id, chunk_index) WHERE archive_id IS NOT NULL;
    `)
  }

  /**
   * Drop FTS triggers whose backing table is gone.
   *
   * Trigger bodies are validated when a statement is prepared, so a leftover trigger on a
   * missing `memories_fts*` table makes every write fail to prepare — losing one index would
   * otherwise make the whole palace unopenable. Runs before `#prepare()` for that reason.
   * @returns nothing.
   */
  #clearOrphanedFtsTriggers() {
    const pairs = [['memories_fts', 'memories_fts_'], ['memories_fts_tri', 'memories_fts_tri_']]
    for (const [table, prefix] of pairs) {
      const alive = this.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name = ?").get(table)
      if (alive) continue
      try {
        this.db.exec(`
          DROP TRIGGER IF EXISTS ${prefix}ai;
          DROP TRIGGER IF EXISTS ${prefix}ad;
          DROP TRIGGER IF EXISTS ${prefix}au;
        `)
      } catch { /* nothing to clean */ }
    }
  }

  #prepareFts() {
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          content, content='memories', content_rowid='rowid', tokenize='unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS memories_fts_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_fts_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_fts_au AFTER UPDATE OF content ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
          INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
      `)
      this.#rebuildIfStale('memories_fts')
      this.ftsEnabled = true
    } catch (error) {
      this.ftsEnabled = false
      this.logger.warn?.(`dsh-mempalace: FTS5 unavailable, keyword fallback disabled: ${error?.message ?? error}`)
    }
    this.#prepareTrigramFts()
  }

  /**
   * Bring one external-content FTS index in line with `memories`.
   *
   * `SELECT COUNT(*) FROM <fts>` cannot detect staleness here: an external-content
   * table reads straight through to `memories`, so it always reports the same count as
   * the source no matter how empty the index actually is. A freshly created index would
   * therefore look complete and stay unbuilt, which silently disabled Chinese search.
   * `<fts>_docsize` holds one row per indexed document, which is the real index size;
   * `<fts>_data` does not work because it also carries header and term blocks.
   *
   * @param table - the FTS5 virtual table name.
   */
  #rebuildIfStale(table) {
    const indexed = this.db.prepare(`SELECT COUNT(*) AS cnt FROM "${table}_docsize"`).get().cnt
    if (indexed === this.countAll()) return false
    this.db.exec(`INSERT INTO "${table}"("${table}") VALUES ('rebuild')`)
    return true
  }

  /**
   * Recreate the trigram index and clear its orphaned triggers.
   *
   * A dropped FTS table leaves three triggers that fire on every `memories` write and then
   * fail with "no such table" — so losing the index turns the palace read-only. Callers use
   * this to self-heal instead of failing the write.
   * @returns true when the index is usable afterwards.
   */
  #repairTrigramIndex() {
    try {
      this.db.exec(`
        DROP TRIGGER IF EXISTS memories_fts_tri_ai;
        DROP TRIGGER IF EXISTS memories_fts_tri_ad;
        DROP TRIGGER IF EXISTS memories_fts_tri_au;
      `)
      this.#prepareTrigramFts()
      return this.ftsTrigramEnabled === true
    } catch (error) {
      this.logger.warn?.(`dsh-mempalace: trigram 索引修复失败：${error?.message ?? error}`)
      return false
    }
  }

  /**
   * Trigram companion index. `unicode61` tokenizes `记忆宫殿的召回` as one token, so a
   * Chinese query can never match it; trigram indexes every 3-character window and
   * turns the same query into a substring match. Kept separate from `memories_fts`
   * so a build without trigram support still has the word-level index.
   */
  #prepareTrigramFts() {
    try {
      // A missing FTS table can leave its triggers behind. Those triggers fire on every
      // INSERT into `memories` and fail with "no such table", which breaks *writes*, not just
      // Chinese search — the palace becomes read-only and cannot even reopen. Clear the
      // orphans before recreating so a dropped index degrades to substring matching instead.
      const alive = this.db.prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='memories_fts_tri'",
      ).get()
      if (!alive) {
        this.db.exec(`
          DROP TRIGGER IF EXISTS memories_fts_tri_ai;
          DROP TRIGGER IF EXISTS memories_fts_tri_ad;
          DROP TRIGGER IF EXISTS memories_fts_tri_au;
        `)
      }
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts_tri USING fts5(
          content, content='memories', content_rowid='rowid', tokenize='trigram'
        );
        CREATE TRIGGER IF NOT EXISTS memories_fts_tri_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts_tri(rowid, content) VALUES (new.rowid, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_fts_tri_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts_tri(memories_fts_tri, rowid, content) VALUES ('delete', old.rowid, old.content);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_fts_tri_au AFTER UPDATE OF content ON memories BEGIN
          INSERT INTO memories_fts_tri(memories_fts_tri, rowid, content) VALUES ('delete', old.rowid, old.content);
          INSERT INTO memories_fts_tri(rowid, content) VALUES (new.rowid, new.content);
        END;
      `)
      this.#rebuildIfStale('memories_fts_tri')
      this.ftsTrigramEnabled = true
    } catch (error) {
      this.ftsTrigramEnabled = false
      this.logger.warn?.(`dsh-mempalace: trigram FTS unavailable, Chinese substring search stays disabled: ${error?.message ?? error}`)
    }
  }

  #prepare() {
    const db = this.db
    this.stmts.insertMemory = db.prepare(`
      INSERT INTO memories (id, content, content_hash, project, topic, source, timestamp, session_id, importance, chunk_index, parent_id, embedded, sensitive)
      VALUES (@id, @content, @content_hash, @project, @topic, @source, @timestamp, @session_id, @importance, @chunk_index, @parent_id, @embedded, @sensitive)
    `)
    this.stmts.insertVec = db.prepare(`INSERT INTO "${this.vecTable}" (rowid, embedding) VALUES (?, ?)`)
    this.stmts.deleteVec = db.prepare(`DELETE FROM "${this.vecTable}" WHERE rowid = ?`)
    this.stmts.markSpace = db.prepare(
      'INSERT OR IGNORE INTO memory_spaces (memory_rowid, space_id, created_at) VALUES (?, ?, ?)',
    )
    this.stmts.unmarkSpace = db.prepare('DELETE FROM memory_spaces WHERE memory_rowid = ? AND space_id = ?')
    this.stmts.unmarkAllSpaces = db.prepare('DELETE FROM memory_spaces WHERE memory_rowid = ?')
    this.stmts.spaceRow = db.prepare('SELECT * FROM embedding_spaces WHERE space_id = ?')
    this.stmts.missingInSpace = db.prepare(`
      SELECT m.rowid, m.content FROM memories m
      WHERE m.embedded = 0 OR NOT EXISTS (
        SELECT 1 FROM memory_spaces ms WHERE ms.memory_rowid = m.rowid AND ms.space_id = ?
      )
      ORDER BY m.rowid
    `)
    this.stmts.insertArchiveMemory = db.prepare(`
      INSERT INTO memories (id, content, content_hash, project, topic, source, timestamp, session_id, importance, chunk_index, parent_id, embedded, sensitive, archive_id, archive_digest, subject_id, archive_meta)
      VALUES (@id, @content, @content_hash, @project, @topic, @source, @timestamp, @session_id, @importance, @chunk_index, @parent_id, @embedded, @sensitive, @archive_id, @archive_digest, @subject_id, @archive_meta)
    `)
    this.stmts.findArchiveRows = db.prepare('SELECT id, archive_digest, subject_id, archive_meta FROM memories WHERE archive_id = ? ORDER BY chunk_index')
    this.stmts.findByHash = db.prepare('SELECT id FROM memories WHERE content_hash = ?')
    this.stmts.findById = db.prepare('SELECT * FROM memories WHERE id = ?')
    this.stmts.deleteMemory = db.prepare('DELETE FROM memories WHERE id = ?')
    this.stmts.countAll = db.prepare('SELECT COUNT(*) AS cnt FROM memories')
    this.stmts.hasId = db.prepare('SELECT 1 FROM memories WHERE id = ? LIMIT 1')
  }

  countAll() {
    return this.stmts.countAll.get().cnt
  }

  /**
   * How long a save may wait for the embedder before it persists the body without a vector.
   *
   * Zero means "never wait": the write is durable immediately and the vector is attached in
   * the background. A warm embedder resolves in single-digit milliseconds, so a small grace
   * period keeps the common case fully indexed without reintroducing the cold-start stall.
   * Tests set 0 to get deterministic behaviour.
   */
  #embedGraceMs() {
    const configured = Number(this.embedGraceMs)
    return Number.isFinite(configured) && configured >= 0 ? configured : 250
  }

  /**
   * Attach the vector to a row that was persisted without one.
   *
   * Runs after the caller already has its answer, so a slow or failing model cannot delay or
   * lose the save. Failures only update the diagnostic fields; `reindex` remains the backstop.
   * @param id - memory id; @param text - the content to embed.
   * @returns nothing (fire-and-forget by design).
   */
  #attachVectorLater(id, text) {
    const run = (async () => {
      try {
        const { vector, embedded } = await this.#embeddingFor(text)
        if (!embedded || !(vector instanceof Float32Array)) return
        const row = this.db.prepare('SELECT rowid FROM memories WHERE id = ?').get(id)
        if (!row) return
        const write = this.db.transaction(() => {
          this.stmts.deleteVec.run(BigInt(row.rowid))
          this.#writeVector(row.rowid, vector)
          this.db.prepare('UPDATE memories SET embedded = 1 WHERE rowid = ?').run(row.rowid)
        })
        write()
        this.#invalidateL1()
      } catch { /* the body is already safe; reindex is the backstop */ }
    })()
    this.backgroundEmbedding = run
    return run
  }

  #embeddingFor(text) {
    return (async () => {
      try {
        const vector = await this.embed(text)
        if (!(vector instanceof Float32Array) || vector.length !== this.embeddingDim) {
          throw Object.assign(
            new Error(`embedding length ${vector?.length ?? 0} != ${this.embeddingDim} (${this.spaceId})`),
            {
              code: 'MEMPALACE_SPACE_MISMATCH',
              hint: '向量的维度与当前活动空间不一致：在设置里把「向量来源 / 维度」改成与模型输出一致，或换回产生这些向量的模型',
            },
          )
        }
        this.lastEmbeddingError = null
        this.lastEmbeddingErrorCode = null
        return { vector, embedded: 1 }
      } catch (error) {
        this.lastEmbeddingError = error?.message ?? String(error)
        this.lastEmbeddingErrorCode = error?.code ?? 'MEMPALACE_EMBEDDING_FAILED'
        // No vector at all: a zero vector would be indexed and silently poison similarity,
        // so an un-embeddable memory stays keyword-searchable until the index is rebuilt.
        return { vector: null, embedded: 0 }
      }
    })()
  }

  #insertMemoryAndVec(row) {
    const insert = this.db.transaction(() => {
      const info = this.stmts.insertMemory.run(row)
      const rowid = Number(info.lastInsertRowid)
      this.#writeVector(rowid, row.embedding)
      return rowid
    })
    return insert()
  }

  /** Writes one vector plus its space membership; the caller owns the transaction. */
  #writeVector(rowid, vector) {
    if (!(vector instanceof Float32Array) || vector.length !== this.embeddingDim) return false
    this.stmts.insertVec.run(BigInt(rowid), vector)
    this.stmts.markSpace.run(rowid, this.spaceId, new Date().toISOString())
    return true
  }

  /** Persisted sensitivity flag; a failing classifier must never block a write. */
  /**
   * Classify one body as sensitive (1) or not (0).
   *
   * A detector that throws must not be read as "not sensitive". The failure mode of the old
   * `catch { return 0 }` was that a detector bug — on one odd input, or after a bad config —
   * silently let that row through every filter, which is exactly the case the gate exists for.
   * Fail closed instead, and leave a trace so the bug is findable.
   *
   * @param text - the body being written.
   * @returns 1 when sensitive (including when classification failed), 0 otherwise.
   */
  #sensitiveFlag(text) {
    try {
      return this.sensitive(text) ? 1 : 0
    } catch (error) {
      this.logger.warn?.(`dsh-mempalace: 敏感检测失败，按敏感处理：${error?.message ?? error}`)
      return 1
    }
  }

  #invalidateL1() {
    this.l1Cache.clear()
  }

  invalidateWakeup() {
    this.l1Cache.clear()
  }

  get size() {
    return this.countAll()
  }

  has(id) {
    return Boolean(this.stmts.hasId.get(id))
  }

  /**
   * Pick the topic for one memory.
   *
   * An explicit topic always wins. Otherwise, when `topicInferenceEnabled` is on and an
   * inferrer is available, the local topic model is asked — otherwise the row lands in
   * `general`.
   *
   * This is **bounded, not open-ended**: the README promises model work never blocks a
   * save, and a real inference call costs tens to hundreds of milliseconds. Waiting for
   * it would turn every archive write into a latency spike, so the wait is capped by
   * `topicInferenceTimeoutMs`; a slow or cold model yields `general` and the write
   * proceeds.
   *
   * @param content - the memory body.
   * @param explicit - the topic the caller supplied, if any.
   * @returns the topic label to persist.
   */
  async #resolveTopic(content, explicit) {
    const given = String(explicit ?? '').trim()
    if (given) return given
    if (!this.topicInferenceEnabled || typeof this.inferTopic !== 'function') return 'general'
    try {
      const inferred = await withDeadline(this.inferTopic(content), this.topicInferenceTimeoutMs)
      return inferred || 'general'
    } catch {
      // Cold, slow or failing model: the row is still worth storing, unclassified.
      this.lastTopicInferenceSkipped = true
      return 'general'
    }
  }

  async store(input) {
    const content = String(input?.content ?? '').trim()
    if (!content) throw new Error('Empty content')
    const project = String(input.project || 'general')
    const topic = await this.#resolveTopic(content, input.topic)
    const source = String(input.source || 'manual')
    const timestamp = input.timestamp || new Date().toISOString()
    const sessionId = String(input.session_id || '')
    const importance = clamp(input.importance, 0, 1, 0.5)

    const chunks = chunkText(content, {
      chunkSize: this.chunkSize,
      chunkOverlap: this.chunkOverlap,
      minChunkSize: this.minChunkSize,
    })

    if (chunks.length === 1) {
      const hash = contentHash(content)
      const id = `mem_${hash}`
      if (this.stmts.findByHash.get(hash)) return { status: 'duplicate', id }
      // Persist the body FIRST, then attach the vector. Awaiting the embedder here made the
      // very first save after install wait for a model download (measured 20s with a 20s
      // loader, and nothing was in the database until it finished) — so closing the app
      // mid-load lost the memory outright, contradicting "模型加载在后台进行，不阻塞保存".
      //
      // The fallback is already the documented one: `embedded=0`, keyword-searchable, and
      // `reindex` / the background top-up fills the vector later. `#embeddingFor` still owns
      // the width check and error bookkeeping.
      let embeddedReady = null
      let embeddedError = null
      try {
        embeddedReady = await Promise.race([
          this.#embeddingFor(content),
          // A short grace period keeps the common warm case instant without holding the write.
          new Promise(resolve => setTimeout(() => resolve(null), this.#embedGraceMs())),
        ])
      } catch (error) { embeddedError = error }
      const { vector, embedded } = embeddedReady ?? { vector: null, embedded: 0 }
      try {
        this.#insertMemoryAndVec({
          id,
          content,
          content_hash: hash,
          project,
          topic,
          source,
          timestamp,
          session_id: sessionId,
          importance,
          chunk_index: 0,
          parent_id: null,
          embedded,
          sensitive: this.#sensitiveFlag(content),
          embedding: vector,
        })
      } catch (error) {
        // The dedupe check above is a read-then-write across an `await` (the embedder),
        // so two callers can both pass it and race to the unique hash index. The loser
        // must see the same answer the winner's caller would get — `duplicate` — not an
        // unhandled UNIQUE constraint error. Nothing is lost: the row exists exactly once.
        if (isUniqueViolation(error)) return { status: 'duplicate', id }
        // A dropped FTS index leaves triggers that break every INSERT. Repair once, retry once:
        // losing the index must degrade Chinese search, never block saving a memory.
        if (/no such table/i.test(String(error?.message ?? '')) && this.#repairTrigramIndex()) {
          this.#insertMemoryAndVec({
            id, content, content_hash: hash, project, topic, source, timestamp,
            session_id: sessionId, importance, chunk_index: 0, parent_id: null,
            embedded, sensitive: this.#sensitiveFlag(content), embedding: vector,
          })
          this.#invalidateL1()
          if (embedded === 0) this.#attachVectorLater(id, content)
          return { status: 'stored', id, embedded }
        }
        throw error
      }
      this.#invalidateL1()
      if (embedded === 0) this.#attachVectorLater(id, content)
      return { status: 'stored', id, embedded }
    }

    const baseHash = contentHash(content)
    const parentId = `mem_${baseHash}_c0`
    let stored = false
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      const hash = contentHash(chunk)
      if (this.stmts.findByHash.get(hash)) continue
      let embeddedReady = null
      try {
        embeddedReady = await Promise.race([
          this.#embeddingFor(chunk),
          new Promise(resolve => setTimeout(() => resolve(null), this.#embedGraceMs())),
        ])
      } catch { /* handled below as embedded=0 */ }
      const { vector, embedded } = embeddedReady ?? { vector: null, embedded: 0 }
      const chunkId = `mem_${baseHash}_c${index}`
      try {
        this.#insertMemoryAndVec({
          id: `mem_${baseHash}_c${index}`,
          content: chunk,
          content_hash: hash,
          project,
          topic,
          source,
          timestamp,
          session_id: sessionId,
          importance,
          chunk_index: index,
          parent_id: index === 0 ? null : parentId,
          embedded,
          sensitive: this.#sensitiveFlag(chunk),
          embedding: vector,
        })
        stored = true
        if (embedded === 0) this.#attachVectorLater(chunkId, chunk)
      } catch (error) {
        this.logger.warn?.(`dsh-mempalace: skipped chunk ${index}: ${error?.message ?? error}`)
      }
    }
    this.#invalidateL1()
    return { status: stored ? 'stored' : 'duplicate', id: parentId }
  }

  async batchStore(items) {
    if (!Array.isArray(items) || items.length === 0) throw new Error('No items provided')
    const results = []
    let stored = 0
    let duplicates = 0
    for (const item of items) {
      if (!String(item?.content ?? '').trim()) continue
      const result = await this.store(item)
      results.push(result)
      if (result.status === 'stored') stored += 1
      else duplicates += 1
    }
    return { stored, duplicates, results }
  }

  /**
   * Writes one delivered archive as chunked `memories` rows tagged with the sender's archive_id.
   * Ids and content hashes are archive-scoped so the same text may also exist as a legacy auto-captured memory,
   * and every chunk lands in a single transaction so a half-written archive cannot survive a crash.
   */
  async insertArchive(item) {
    const content = String(item?.content ?? '').trim()
    const archiveId = String(item?.archive_id ?? '')
    if (!archiveId) throw new Error('dsh-mempalace: archive_id is required')
    if (!content) throw new Error(`dsh-mempalace: archive ${archiveId} has no content`)
    const digest = String(item?.digest ?? '')
    const meta = item.meta && typeof item.meta === 'object' ? item.meta : {}
    const base = `arc_${contentHash(archiveId)}`
    const chunks = chunkText(content, {
      chunkSize: this.chunkSize,
      chunkOverlap: this.chunkOverlap,
      minChunkSize: this.minChunkSize,
    })
    const parentId = chunks.length > 1 ? `${base}_c0` : null
    const rows = []
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]
      const { vector, embedded } = await this.#embeddingFor(chunk)
      rows.push({
        id: `${base}_c${index}`,
        content: chunk,
        content_hash: contentHash(`${archiveId}\n${chunk}`),
        project: String(meta.project || 'general'),
        topic: String(meta.topic || 'general'),
        source: String(item.source || 'actmem-archive'),
        timestamp: String(meta.timestamp || item.received_at || new Date().toISOString()),
        session_id: String(meta.session_id || ''),
        importance: clamp(meta.importance, 0, 1, 0.5),
        chunk_index: index,
        parent_id: index === 0 ? null : parentId,
        embedded,
        sensitive: this.#sensitiveFlag(chunk),
        embedding: vector,
        archive_id: archiveId,
        archive_digest: digest,
        subject_id: String(item.subject_id || ''),
        archive_meta: JSON.stringify({ ...meta, received_at: item.received_at ?? null }),
      })
    }
    const write = this.db.transaction(() => {
      const memoryIds = []
      for (const row of rows) {
        const info = this.stmts.insertArchiveMemory.run(row)
        this.#writeVector(Number(info.lastInsertRowid), row.embedding)
        memoryIds.push(row.id)
      }
      return memoryIds
    })
    const memory_ids = write()
    this.#invalidateL1()
    return { archive_id: archiveId, digest, memory_ids, chunks: memory_ids.length }
  }

  /** Ledger read used by reconciliation; inconsistent digests surface as a conflict instead of a receipt. */
  findArchiveById(archiveId) {
    const key = String(archiveId ?? '')
    if (!key) return null
    const rows = this.stmts.findArchiveRows.all(key)
    if (!rows.length) return null
    const digests = [...new Set(rows.map(row => row.archive_digest))]
    if (digests.length > 1) return { archive_id: key, conflict: true, digests }
    let receivedAt = null
    try {
      receivedAt = JSON.parse(rows[0].archive_meta ?? '{}')?.received_at ?? null
    } catch { /* unreadable meta keeps the receipt but loses the timestamp */ }
    return {
      archive_id: key,
      digest: digests[0],
      subject_id: rows[0].subject_id || null,
      memory_ids: rows.map(row => row.id),
      chunks: rows.length,
      received_at: receivedAt,
    }
  }

  #searchSourceKeys(rows) {
    if (rows.length === 0) return new Map()
    const placeholders = rows.map(() => '?').join(',')
    const sources = this.db.prepare(`
      SELECT id, subject_id, ${ARCHIVE_EXTERNAL_ID} AS external_id
      FROM memories WHERE id IN (${placeholders})
    `).all(...rows.map(row => row.id))
    const anchor = /^session:[A-Za-z0-9_-]{1,128}$/
    return new Map(sources.flatMap(row => {
      // ActMem stores long-lived conversation keys in session_id. Provenance
      // identifies the original session independently of that routing key.
      const session = row.external_id
      return typeof session === 'string' && anchor.test(session)
        ? [[row.id, JSON.stringify([row.subject_id, session])]]
        : []
    }))
  }

  #readSourceExcerpts(key, returned, query, { project, topic, excludeSensitive }) {
    const [subject, anchor] = JSON.parse(key)
    const filters = ['archive_meta IS NOT NULL', 'subject_id IS ?', `(${ARCHIVE_EXTERNAL_ID}) = ?`]
    const params = [subject, anchor]
    if (project) { filters.push('project = ?'); params.push(project) }
    if (topic) { filters.push('topic = ?'); params.push(topic) }
    if (excludeSensitive) filters.push('sensitive = 0')
    const rows = this.db.prepare(`
      SELECT id, archive_id, content AS text, project, topic, timestamp
      FROM memories WHERE ${filters.join(' AND ')}
      ORDER BY rowid DESC LIMIT ?
    `).all(...params, SOURCE_SCAN_LIMIT)
    const seen = new Set(returned.map(row => row.id))
    return rows
      .filter(row => !seen.has(row.id))
      .map(row => {
        // Archived excerpts can have a provenance header. Match the statement itself.
        const header = /^\[[^\]\n]+ \| [^\]\n]+\]\s*/.exec(row.text)?.[0] ?? ''
        const coverage = queryCoverage(query, row.text.slice(header.length)).coverage
        const userStatement = header.includes(' | user | ')
        return { row, coverage, rank: coverage + (userStatement ? 0.25 : 0) }
      })
      .filter(item => item.coverage >= 0.1)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, SOURCE_EXCERPT_LIMIT)
      .map(({ row }) => ({ ...row, source_excerpt: true }))
  }

  async search(query, options = {}) {
    const text = String(query ?? '').trim()
    if (!text) throw new Error('Empty query')
    // Sensitivity filtering has to happen here too, not only in recall. The recall path
    // guards automatic injection; the tool path is a model asking for text, and a stored key
    // must not come back through it either. Callers opt out explicitly (the panel's read-only
    // archive view does, because the user is looking at their own data).
    const excludeSensitive = options.excludeSensitive === true
    const evidenceRanking = options.evidenceRanking === true
    const dropSensitive = rows => (excludeSensitive ? rows.filter(row => row.sensitive !== true) : rows)
    // A long memory is stored as several rows sharing one `parent_id`. `search` used to
    // return every chunk, so the panel showed one memory as three near-identical results.
    // Collapse the same way here, keeping the best-ranked chunk (the rows arrive in
    // relevance order) and preserving the caller's limit.
    const collapseChunks = (rows, expandSources = false) => {
      const seen = new Set()
      const out = []
      const sources = evidenceRanking ? this.#searchSourceKeys(rows) : new Map()
      const sourceOf = row => sources.get(row.id) ?? `memory:${row.parent_id ?? row.id}`
      const excerpts = evidenceRanking ? Map.groupBy(rows, sourceOf) : new Map()
      for (const row of rows) {
        const key = sourceOf(row)
        if (seen.has(key)) continue
        seen.add(key)
        const related = excerpts.get(key) ?? []
        const readback = expandSources && sources.has(row.id)
          ? this.#readSourceExcerpts(key, related, text, { project, topic, excludeSensitive })
          : []
        const relatedChunks = [...readback, ...related.slice(1)]
        out.push(relatedChunks.length > 0 ? { ...row, related_chunks: relatedChunks } : row)
        if (out.length >= limit) break
      }
      return out
    }
    const project = options.project || null
    const topic = options.topic || null
    const limit = clamp(options.n_results, 1, this.searchMaxResults, this.searchDefaultResults)
    // Collapsing chunks removes rows, so fetch a wider candidate set than the page size —
    // otherwise a palace full of long memories would return fewer hits than asked for.
    const fetchLimit = Math.min(limit * CHUNK_FETCH_MULTIPLIER, this.searchMaxResults)
    const evidence = evidenceRanking ? { query: text, excludeSensitive } : null
    let semantic = null
    try {
      const vector = await this.embed(text)
      if (vector instanceof Float32Array && vector.length === this.embeddingDim) {
        semantic = this.#searchSemantic(vector, project, topic, evidence ? 20 : fetchLimit, evidence)
      }
    } catch (error) {
      this.lastEmbeddingError = error?.message ?? String(error)
    }

    if (semantic && semantic.length > 0) {
      const missing = fetchLimit - semantic.length
      const extra = missing > 0 && this.ftsEnabled
        ? this.#searchKeyword(text, project, topic, missing, true).filter(
          row => !semantic.some(found => found.id === row.id),
        )
        : []
      return {
        query: text,
        filters: { project, topic },
        mode: extra.length > 0 ? 'mixed' : 'semantic',
        vector_signal: this.lastVectorSignal,
        results: collapseChunks(dropSensitive([...semantic, ...extra]), evidenceRanking),
      }
    }

    // `keywordsFallback` decides whether a failed vector path degrades to keyword search
    // or reports the failure. It was a panel toggle with no reader: fallback happened
    // regardless, so turning it off could not make a broken embedder visible.
    if (this.ftsEnabled && this.keywordsFallback) {
      return {
        query: text,
        filters: { project, topic },
        mode: 'keyword',
        vector_signal: null,
        results: collapseChunks(dropSensitive(this.#searchKeyword(text, project, topic, fetchLimit, false))),
      }
    }

    throw new Error(this.lastEmbeddingError
      ? `语义检索不可用（${this.lastEmbeddingError}），且${this.ftsEnabled ? '关键字回退已关闭' : '关键字索引未启用'}`
      : `语义检索不可用，且${this.ftsEnabled ? '关键字回退已关闭' : '关键字索引未启用'}`)
  }

  #searchSemantic(vector, project, topic, limit, evidence) {
    const hasFilters = Boolean(project || topic)
    const candidateLimit = !evidence && hasFilters ? Math.max(limit * 10, 50) : limit
    const conditions = []
    const params = []
    if (evidence) {
      if (project) { conditions.push('project = ?'); params.push(project) }
      if (topic) { conditions.push('topic = ?'); params.push(topic) }
      if (evidence.excludeSensitive) conditions.push('sensitive = 0')
    }
    const eligible = conditions.length > 0
      ? ` AND rowid IN (SELECT rowid FROM memories WHERE ${conditions.join(' AND ')})`
      : ''
    const vecRows = this.db.prepare(`
      SELECT rowid, distance FROM "${this.vecTable}"
      WHERE embedding MATCH ?${eligible} ORDER BY distance LIMIT ?
    `).all(vector, ...params, candidateLimit)
    if (vecRows.length === 0) return []

    // The nearest neighbour is not automatically a match. Without this floor an
    // off-topic query still returns its closest memory and the panel prints it as a
    // 64% match, which reads as evidence when it is only the shape of the distribution.
    const band = this.#vectorBand(vector, candidateLimit)
    const admitted = evidence ? vecRows
      : vecRows.filter(row => clearsVectorFloor(distanceToSimilarity(row.distance), band.floor))
    if (admitted.length === 0) return []

    const distances = new Map(admitted.map(row => [row.rowid, row.distance]))
    const placeholders = admitted.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT rowid, id, content, project, topic, source, timestamp, importance, chunk_index, parent_id, sensitive
      FROM memories WHERE rowid IN (${placeholders}) AND embedded = 1
    `).all(...admitted.map(row => row.rowid))

    const format = (row, similarity) => ({
      id: row.id,
      text: row.content,
      project: row.project,
      topic: row.topic,
      source: row.source,
      timestamp: row.timestamp,
      importance: row.importance,
      chunk_index: row.chunk_index,
      parent_id: row.parent_id,
      sensitive: Number(row.sensitive) === 1,
      similarity: Math.round(similarity * 10000) / 10000,
    })
    if (evidence) {
      const byId = new Map(rows.map(row => [row.rowid, row]))
      return admitted.filter(hit => byId.has(hit.rowid)).map(hit => {
        const row = byId.get(hit.rowid)
        const similarity = distanceToSimilarity(hit.distance)
        return {
          rank: similarity + 0.05 * queryCoverage(evidence.query, row.content).coverage,
          result: { ...format(row, similarity), weak_match: !clearsVectorFloor(similarity, band.floor) },
        }
      }).sort((a, b) => b.rank - a.rank).map(hit => hit.result)
    }
    return rows
      .filter(row => (!project || row.project === project) && (!topic || row.topic === topic))
      .map(row => format(row, distanceToSimilarity(distances.get(row.rowid) ?? Infinity)))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit)
  }

  #searchKeyword(text, project, topic, limit, onlyUnembedded) {
    // The word-level index cannot serve Han runs (unicode61 keeps a whole clause as one
    // token), so Han must go through the trigram index. Latin and Han are routed
    // separately rather than "all or nothing": a mixed query like `surfchannel 架构`
    // has a Latin word the word index can serve and a Han run it cannot, and choosing
    // one table for the whole query dropped whichever half lost.
    const plan = planQueryTerms(text)
    const routes = []
    if (this.ftsTrigramEnabled && plan.cjkWindows.length > 0) {
      routes.push({ table: 'memories_fts_tri', match: ftsOrExpression(plan.cjkWindows) })
    }
    if (plan.latin.length > 0 || !this.ftsTrigramEnabled) {
      const latinMatch = ftsOrExpression(plan.latin)
      if (latinMatch) routes.push({ table: 'memories_fts', match: latinMatch })
    }
    // Two-character Han runs are below the trigram floor (`接入` indexes no trigram at
    // all), so they can only be served by substring matching. Dropping them made every
    // query whose Chinese happened to be two characters long return nothing.
    const shortRuns = plan.cjkShort
    if (routes.length === 0 && shortRuns.length === 0) {
      return this.#searchLike(text, project, topic, limit, onlyUnembedded)
    }

    const filters = []
    const filterParams = []
    if (project) { filters.push('m.project = ?'); filterParams.push(project) }
    if (topic) { filters.push('m.topic = ?'); filterParams.push(topic) }
    // "not embedded" now means "has no vector in the *active* space", not "embedded = 0":
    // a memory indexed by another model is still a keyword-only hit for this space.
    if (onlyUnembedded) {
      filters.push('NOT EXISTS (SELECT 1 FROM memory_spaces ms WHERE ms.memory_rowid = m.rowid AND ms.space_id = ?)')
      filterParams.push(this.spaceId)
    }

    const found = new Map()
    let failed = false
    for (const route of routes) {
      try {
        const rows = this.db.prepare(`
          SELECT m.rowid, m.id, m.content, m.project, m.topic, m.source, m.timestamp,
                 m.importance, m.chunk_index, m.parent_id, m.sensitive, bm25(${route.table}) AS rank
          FROM ${route.table}
          JOIN memories m ON m.rowid = ${route.table}.rowid
          WHERE ${[`${route.table} MATCH ?`, ...filters].join(' AND ')}
          ORDER BY rank LIMIT ?
        `).all(route.match, ...filterParams, limit)
        for (const row of rows) {
          // A row matched by both routes is one result; keep its best rank.
          const previous = found.get(row.rowid)
          if (previous === undefined || row.rank < previous.rank) found.set(row.rowid, { ...row })
        }
      } catch (error) {
        failed = true
        this.logger.warn?.(`dsh-mempalace: FTS query failed on ${route.table}: ${error?.message ?? error}`)
      }
    }
    for (const run of shortRuns) {
      const likeConditions = ["m.content LIKE ? ESCAPE '\\'", ...filters]
      try {
        const rows = this.db.prepare(`
          SELECT m.rowid, m.id, m.content, m.project, m.topic, m.source, m.timestamp,
                 m.importance, m.chunk_index, m.parent_id, m.sensitive, 0 AS rank
          FROM memories m
          WHERE ${likeConditions.join(' AND ')}
          ORDER BY m.timestamp DESC LIMIT ?
        `).all(`%${likeEscape(run)}%`, ...filterParams, limit)
        for (const row of rows) {
          if (!found.has(row.rowid)) found.set(row.rowid, { ...row })
        }
      } catch (error) {
        failed = true
        this.logger.warn?.(`dsh-mempalace: substring search failed: ${error?.message ?? error}`)
      }
    }
    if (found.size === 0) {
      return failed ? this.#searchLike(text, project, topic, limit, onlyUnembedded) : []
    }
    return [...found.values()]
      .sort((left, right) => left.rank - right.rank)
      .slice(0, limit)
      .map(row => ({
        id: row.id,
        text: row.content,
        project: row.project,
        topic: row.topic,
        source: row.source,
        timestamp: row.timestamp,
        importance: row.importance,
        chunk_index: row.chunk_index,
        parent_id: row.parent_id,
        sensitive: Number(row.sensitive) === 1,
        similarity: Math.round(Math.min(1, 1 / (1 + Math.abs(row.rank))) * 10000) / 10000,
      }))
  }

  #searchLike(text, project, topic, limit, onlyUnembedded) {
    const conditions = ["content LIKE ? ESCAPE '\\'"]
    const params = [`%${likeEscape(text)}%`]
    if (project) { conditions.push('project = ?'); params.push(project) }
    if (topic) { conditions.push('topic = ?'); params.push(topic) }
    if (onlyUnembedded) {
      conditions.push('NOT EXISTS (SELECT 1 FROM memory_spaces ms WHERE ms.memory_rowid = memories.rowid AND ms.space_id = ?)')
      params.push(this.spaceId)
    }
    const rows = this.db.prepare(`
      SELECT rowid, id, content, project, topic, source, timestamp, importance, chunk_index, parent_id, sensitive
      FROM memories WHERE ${conditions.join(' AND ')}
      ORDER BY timestamp DESC LIMIT ?
    `).all(...params, limit)
    return rows.map(row => ({
      id: row.id,
      text: row.content,
      project: row.project,
      topic: row.topic,
      source: row.source,
      timestamp: row.timestamp,
      importance: row.importance,
      chunk_index: row.chunk_index,
      parent_id: row.parent_id,
      // The query selects ; the mapper used to drop it, so every row from this
      // branch looked non-sensitive and  let it through. Round 52 fixed the
      // SELECT lists but missed this mapper.
      sensitive: Number(row.sensitive) === 1,
      similarity: 0,
    }))
  }

  listMemories(options = {}) {
    const conditions = []
    const params = []
    if (options.project) { conditions.push('project = ?'); params.push(options.project) }
    if (options.topic) { conditions.push('topic = ?'); params.push(options.topic) }
    if (options.source) { conditions.push('source = ?'); params.push(options.source) }
    if (options.q) {
      conditions.push("content LIKE ? ESCAPE '\\'")
      params.push(`%${likeEscape(options.q)}%`)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const limit = clamp(options.limit, 1, 100, 20)
    const offset = Math.max(0, Number(options.offset) || 0)
    const order = options.sort === 'oldest'
      ? 'timestamp ASC, rowid ASC'
      : options.sort === 'importance'
        ? 'importance DESC, timestamp DESC'
        : 'timestamp DESC, rowid DESC'
    const total = this.db.prepare(`SELECT COUNT(*) AS cnt FROM memories ${where}`).get(...params).cnt
    const items = this.db.prepare(`
      SELECT id, content, project, topic, source, timestamp, session_id, importance,
             chunk_index, parent_id, embedded, sensitive,
             EXISTS (SELECT 1 FROM memory_spaces ms WHERE ms.memory_rowid = memories.rowid AND ms.space_id = ?) AS embedded_in_space
      FROM memories ${where} ORDER BY ${order} LIMIT ? OFFSET ?
    `).all(this.spaceId, ...params, limit, offset)
    // This is the user's own read-only archive (`/memories`, the panel's memory tab): the
    // content is returned in full because browsing is an explicit act, unlike recall which is
    // injected. The flag travels with each row so the panel can mark it — a sensitive row the
    // UI cannot see is a row it cannot warn about.
    return { items, total, limit, offset }
  }

  /**
   * Recent memories within a project/topic scope, newest first.
   *
   * This is a *model-facing* listing (`memory_browse action:"recall"`), so it must apply the
   * same sensitivity rule as recall/search/tunnel. It did not: the query never selected
   * `sensitive` and nothing filtered, so a stored key could be read straight out through the
   * tool surface — the sixth distinct leak found on this one promise.
   *
   * @param options.project / topic / n_results / excludeSensitive (defaults to true).
   * @returns `{filters, count, results}` where each row carries `sensitive`.
   */
  recall(options = {}) {
    const project = options.project || null
    const topic = options.topic || null
    const limit = clamp(options.n_results, 1, 50, 10)
    const excludeSensitive = options.excludeSensitive !== false
    const conditions = []
    const params = []
    if (project) { conditions.push('project = ?'); params.push(project) }
    if (topic) { conditions.push('topic = ?'); params.push(topic) }
    if (excludeSensitive) conditions.push('sensitive = 0')
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    // Collapse chunks like every other model-facing listing: `recallRanked` and `search` return
    // one entry per memory, but this method returned every chunk, so one long memory appeared as
    // four near-identical results to the model. Fetch a wider window so collapsing still fills
    // the requested page.
    const rows = this.db.prepare(`
      SELECT id, content, project, topic, source, timestamp, sensitive, parent_id, chunk_index
      FROM memories ${where} ORDER BY timestamp DESC LIMIT ?
    `).all(...params, limit * CHUNK_FETCH_MULTIPLIER)
    const seen = new Set()
    const collapsed = []
    for (const row of rows) {
      const key = row.parent_id ?? row.id
      if (seen.has(key)) continue
      seen.add(key)
      collapsed.push(row)
      if (collapsed.length >= limit) break
    }
    return {
      filters: { project, topic },
      count: collapsed.length,
      results: collapsed.map(row => ({
        id: row.id,
        text: row.content,
        project: row.project,
        topic: row.topic,
        source: row.source,
        timestamp: row.timestamp,
        sensitive: Number(row.sensitive) === 1,
        chunk_index: Number(row.chunk_index ?? 0),
        parent_id: row.parent_id ?? null,
        similarity: 0,
      })),
    }
  }

  /**
   * Ranked recall for prompt injection: semantic and keyword candidates scored on the
   * four fixed signals. Sensitive rows never enter the result, and without a query
   * vector the three remaining signals are renormalized instead of scoring cosine 0.
   *
   * Recall spans every project by default. Injection is meant to surface an old note
   * from another wing of the palace, so scoping it to the session's project would hide
   * exactly the memories worth recalling; `project` is offered for callers that do want
   * a scoped read, and is deliberately opt-in.
   *
   * @param query - the human message that recall answers.
   * @param options.topK / minScore / excludeSensitive / allowVector / minCoverage /
   *   project / topic (both optional filters).
   * @returns `{query, mode, space_id, count, results}` with `score` and `signals` per row.
   */
  async recallRanked(query, options = {}) {
    const text = String(query ?? '').trim()
    if (!text) return { query: '', mode: 'none', space_id: this.spaceId, count: 0, results: [] }
    const projectFilter = options.project ? String(options.project) : ''
    const topicFilter = options.topic ? String(options.topic) : ''
    const topK = clamp(options.topK, 1, 20, 4)
    const minScore = clamp(options.minScore, 0, 1, 0.4)
    const minCoverage = clamp(options.minCoverage, 0, 1, 0)
    const excludeSensitive = options.excludeSensitive !== false
    const candidateLimit = Math.max(topK * 16, 48)
    // Absolute evidence floor: a hit must share three bigrams, or the whole query when
    // the query is shorter than that. Coverage alone cannot carry this: `继续` has one
    // bigram, so any memory containing it scores 1.0 coverage and would be recalled as
    // if the user had asked about its subject. Three is where relevance starts on this
    // corpus — measured on 18 on-topic and 17 conversational queries, it keeps 17 of 18
    // real questions and admits none of the small talk.
    const queryBigrams = bigrams(text).size
    const sharedFloor = Math.min(3, queryBigrams)
    // A one-character query produces at most one bigram, and a bigram that appears nowhere in
    // the text (`卡` vs `记忆卡要…`) therefore scores coverage 0 even though the character is
    // literally present. For such queries the bigram metric cannot carry lexical support, so
    // fall back to substring presence: the memory contains the character or it does not.
    const substringOnly = text.length === 1 && queryBigrams <= 1
    let vector = null
    if (options.allowVector !== false) {
      try {
        const embedded = await this.embed(text)
        if (embedded instanceof Float32Array && embedded.length === this.embeddingDim) {
          vector = embedded
        } else {
          this.lastEmbeddingErrorCode = 'MEMPALACE_SPACE_MISMATCH'
        }
      } catch (error) {
        this.lastEmbeddingError = error?.message ?? String(error)
        this.lastEmbeddingErrorCode = error?.code ?? 'MEMPALACE_EMBEDDING_FAILED'
      }
    }
    const candidates = new Map()
    const band = vector ? this.#vectorBand(vector, candidateLimit) : { floor: 0, informative: false }
    if (vector) {
      const vecRows = this.db.prepare(`
        SELECT rowid, distance FROM "${this.vecTable}"
        WHERE embedding MATCH ? ORDER BY distance LIMIT ?
      `).all(vector, candidateLimit)
      for (const row of vecRows) {
        const similarity = distanceToSimilarity(row.distance)
        // Vector-only hits must clear the distribution's own noise floor. An absolute
        // cutoff cannot do this: the bundled English model scores unrelated Chinese text
        // around 0.5 while a multilingual model or a code corpus would sit elsewhere.
        if (clearsVectorFloor(similarity, band.floor)) candidates.set(row.rowid, similarity)
      }
    }
    for (const rowid of this.#keywordCandidateIds(text, candidateLimit)) {
      if (!candidates.has(rowid)) candidates.set(rowid, 0)
    }
    const mode = vector ? 'hybrid' : 'keyword'
    if (candidates.size === 0) {
      return { query: text, mode, space_id: this.spaceId, count: 0, results: [] }
    }
    const placeholders = [...candidates.keys()].map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT rowid, id, content, project, topic, source, timestamp, importance, sensitive,
             chunk_index, parent_id, archive_id
      FROM memories WHERE rowid IN (${placeholders})
        ${projectFilter ? 'AND project = ?' : ''}
        ${topicFilter ? 'AND topic = ?' : ''}
    `).all(...candidates.keys(), ...(projectFilter ? [projectFilter] : []), ...(topicFilter ? [topicFilter] : []))
    const nowMs = Date.now()
    const results = rows
      .filter(row => !(excludeSensitive && Number(row.sensitive) === 1))
      .map(row => {
        const measured = queryCoverage(text, row.content)
        // One-character queries: bigrams cannot express "contains this character", so treat a
        // substring hit as the evidence floor instead of forcing coverage to 1.0 — forcing it
        // would make every hit indistinguishable and let the noise rank alongside real ones.
        const contains = substringOnly && row.content.includes(text)
        const coverage = contains ? Math.max(measured.coverage, minCoverage) : measured.coverage
        const shared = contains ? Math.max(1, measured.shared) : measured.shared
        const cosine = candidates.get(row.rowid) ?? 0
        const signals = {
          cosine,
          // Coverage, not Jaccard: a long memory quoting the whole query must be able
          // to win, and Jaccard's union denominator made that impossible.
          lexical: coverage,
          importance: Number(row.importance ?? 0.5),
          recency: recencyScore(row.timestamp, nowMs),
        }
        // Renormalize per row, not per query: a keyword-only candidate (no vector in the
        // active space) otherwise peaks at 0.35 under the vector weights and can never
        // clear the 0.4 default threshold, so in hybrid mode a memory that quotes the
        // query verbatim but was never embedded is silently unreachable.
        const weights = cosine > 0 ? RECALL_WEIGHTS : KEYWORD_WEIGHTS
        const gateWeights = cosine > 0 ? RECALL_GATE_WEIGHTS : KEYWORD_GATE_WEIGHTS
        return {
          id: row.id,
          text: row.content,
          project: row.project,
          topic: row.topic,
          source: row.source,
          timestamp: row.timestamp,
          score: scoreCandidate(signals, weights),
          // The threshold applies to the recency-free score: age must order results, not
          // decide whether an old-but-on-topic memory is allowed to come back at all.
          gate: scoreCandidate(signals, gateWeights),
          signals,
          shared_bigrams: shared,
          // A long memory is split into several rows; these two fields are how the
          // caller knows that several hits are one memory rather than several.
          chunk_index: Number(row.chunk_index ?? 0),
          parent_id: row.parent_id ?? null,
        }
      })
      // A hit must both rank high and be substantive. The composite alone lets a short
      // memory win on recency and importance while sharing one stray bigram, which is
      // how an off-topic question used to recall three unrelated notes.
      //
      // Every hit needs lexical support, including one that arrived from the vector
      // index. That is deliberate and it reverses the usual "vector may stand alone"
      // rule, because the bundled model cannot carry it here: measured on 6 on-topic
      // and 6 off-topic Chinese queries, the top-minus-median margin was 0.180–0.375
      // on-topic and 0.206–0.340 off-topic — overlapping ranges, no separator. With no
      // separating statistic, a cosine-only hit is not evidence. Cosine still earns its
      // place as a ranker among hits that do have lexical support. Revisit this the day
      // the embedding model is multilingual; it is a measurement, not a principle.
      .filter(item => item.shared_bigrams >= sharedFloor)
      .filter(item => item.signals.lexical >= minCoverage)
      .filter(item => item.gate >= minScore)
      .sort((a, b) => b.score - a.score)
    // One memory must not fill the whole result list. A 1,550-character memory is three
    // rows, and as three independent hits it used every recall slot — the model was told
    // one thing and told it three times, while two other memories were dropped. Siblings
    // collapse into their best-scoring row; a memory that is only represented by an
    // excerpt says so via its chunk fields instead of pretending to be the whole thing.
    const byMemory = new Map()
    for (const item of results) {
      const key = item.parent_id ?? item.id
      if (!byMemory.has(key)) byMemory.set(key, item)
    }
    const collapsed = [...byMemory.values()].slice(0, topK)
    return { query: text, mode, space_id: this.spaceId, min_score: minScore, count: collapsed.length, results: collapsed }
  }

  /**
   * Similarity floor for one query, from the query's own candidate band.
   *
   * The band is deliberately wider than the result limit: it is a sample of the
   * background, and a band the size of the result set would be all signal.
   *
   * @param vector - the query embedding.
   * @param candidateLimit - how many candidates the caller will keep.
   * @returns the floor a hit must reach (see `vectorFloorFor`).
   */
  #vectorBand(vector, candidateLimit) {
    const bandSize = Math.max(candidateLimit * 4, 200)
    let samples = []
    try {
      samples = this.db.prepare(`
        SELECT distance FROM "${this.vecTable}"
        WHERE embedding MATCH ? ORDER BY distance LIMIT ?
      `).all(vector, bandSize).map(row => distanceToSimilarity(row.distance))
    } catch {
      return { floor: vectorFloorFor([]), informative: false }
    }
    const informative = vectorDistributionIsInformative(samples)
    // Reported, never used as a silent filter: measured on Chinese, on-topic and
    // off-topic queries have overlapping margins (0.180 minimum on-topic vs 0.206
    // off-topic), so no threshold on this number separates them. Callers show it as
    // "the vector signal is weak here" instead of pretending it sorted anything.
    this.lastVectorSignal = informative ? 'informative' : 'flat'
    return { floor: vectorFloorFor(samples), informative }
  }

  /**
   * Candidate rowids whose text overlaps the query lexically.
   *
   * Three indexes cooperate because no single one covers both scripts: Latin words use
   * the word-level FTS table, Han runs of three or more characters use the trigram
   * table, and two-character Han runs use substring matching. A plain `LIKE '%query%'`
   * net runs last so a query that no index tokenized still finds its memory.
   *
   * @returns rowids ordered by how many term families matched, then by FTS rank.
   */
  #keywordCandidateIds(text, limit) {
    const plan = planQueryTerms(text)
    if (planIsEmpty(plan)) return this.#likeCandidates(text, limit)
    const votes = new Map()
    const bump = rowid => votes.set(rowid, (votes.get(rowid) ?? 0) + 1)
    if (plan.latin.length > 0 && this.ftsEnabled) {
      try {
        for (const row of this.db.prepare(`
          SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?
          ORDER BY bm25(memories_fts) LIMIT ?
        `).all(ftsOrExpression(plan.latin), limit)) bump(row.rowid)
      } catch { /* a broken word index falls through to the other families */ }
    }
    if (plan.cjkWindows.length > 0 && this.ftsTrigramEnabled) {
      try {
        for (const row of this.db.prepare(`
          SELECT rowid FROM memories_fts_tri WHERE memories_fts_tri MATCH ?
          ORDER BY bm25(memories_fts_tri) LIMIT ?
        `).all(ftsOrExpression(plan.cjkWindows), limit)) bump(row.rowid)
      } catch { /* a broken trigram index falls through to substring matching */ }
    }
    for (const run of plan.cjkShort) {
      for (const row of this.db.prepare(
        "SELECT rowid FROM memories WHERE content LIKE ? ESCAPE '\\' LIMIT ?",
      ).all(`%${likeEscape(run)}%`, limit)) bump(row.rowid)
    }
    if (votes.size === 0) return this.#likeCandidates(text, limit)
    return [...votes.entries()]
      .sort((left, right) => right[1] - left[1] || left[0] - right[0])
      .slice(0, limit)
      .map(entry => entry[0])
  }

  /** Last-resort substring net: the raw query as one phrase, newest first. */
  #likeCandidates(text, limit) {
    const phrase = String(text ?? '').trim()
    if (!phrase) return []
    return this.db.prepare(
      "SELECT rowid FROM memories WHERE content LIKE ? ESCAPE '\\' ORDER BY timestamp DESC LIMIT ?",
    ).all(`%${likeEscape(phrase)}%`, limit).map(row => row.rowid)
  }

  wakeup(options = {}) {
    const project = options.project || null
    const maxTokens = clamp(options.max_tokens, 64, 8000, 800)
    const maxChars = maxTokens * 4
    // The budget is part of the key. Keying on project alone meant the first call's
    // budget was the only budget: changing `wakeUpMaxTokens` in the panel changed
    // nothing, because the cached preview was returned regardless of the new size.
    const key = `${project ?? '*'}:${maxTokens}`
    const cached = this.l1Cache.get(key)
    if (cached) return cached

    // The body is already fitted to `maxChars`; a blunt slice here would cut off the
    // "N more not shown" footer, which is the one line that keeps a bounded preview
    // from being read as the whole palace.
    const text = this.#generateL1(project, maxChars)
    const result = { text, token_estimate: estimateTokens(text) }
    this.l1Cache.set(key, result)
    return result
  }

  /**
   * The preview body, fitted to a character budget.
   *
   * The budget is the constraint, not a row count: a previous version capped at 15 rows
   * and 5 per project, so `wakeUpMaxTokens` could never take effect — 60 memories showed
   * 15 at any budget from 200 to 4000 tokens. Rows are read newest-and-most-important
   * first and appended until the budget is spent, so the setting now means what it says.
   *
   * @param project - restrict to one project, or `null` for the whole palace.
   * @param maxChars - character budget for the body (the caller adds the header).
   */
  #generateL1(project, maxChars) {
    if (this.countAll() === 0) return '\n## Recent context\nNo memories stored yet.'
    // Sensitive rows stay out of the preview for the same reason they stay out of recall:
    // this text is rendered on screen (and in a tool result) without the user asking for it.
    // A stored key must not appear just because it happens to rank high.
    const conditions = ['sensitive = 0']
    const params = []
    if (project) { conditions.push('project = ?'); params.push(project) }
    // Read a generous window; the budget decides how much of it survives.
    const rows = this.db.prepare(`
      SELECT content, project, topic FROM memories WHERE ${conditions.join(' AND ')}
      ORDER BY importance DESC, timestamp DESC LIMIT 400
    `).all(...params)
    if (rows.length === 0) return '\n## Recent context\nNo memories stored yet.'

    const grouped = new Map()
    for (const row of rows) {
      const name = row.project || 'general'
      if (!grouped.has(name)) grouped.set(name, [])
      grouped.get(name).push(row)
    }

    const lines = ['\n## Recent context']
    let used = 0
    let shownTotal = 0
    // Split the budget across projects instead of guessing a row count per project. A
    // fixed `maxChars / 160` estimate starved small budgets: with two projects and 200
    // tokens it stopped at 526 of 800 characters while budget remained.
    const projectCount = grouped.size || 1
    const perProjectShare = Math.max(1, Math.floor(maxChars / projectCount))

    for (const [name, entries] of [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      const header = `\n[${name}]`
      // Only open a section when at least one line can follow it.
      if (used + header.length + 24 > maxChars) break
      let projectUsed = 0
      const section = []
      for (const row of entries) {
        const snippetRaw = String(row.content).trim().replace(/\n/g, ' ')
        const snippet = snippetRaw.length > 200 ? `${snippetRaw.slice(0, 197)}...` : snippetRaw
        const topic = row.topic && row.topic !== 'general' ? `[${row.topic}] ` : ''
        const line = `  - ${topic}${snippet}`
        // Stop this project at its share so one project cannot crowd out the others, and
        // stop everything once the overall budget is gone.
        if (projectUsed >= perProjectShare || used + header.length + line.length + 1 > maxChars) break
        section.push(line)
        projectUsed += line.length + 1
        used += line.length + 1
      }
      if (section.length === 0) break
      lines.push(header, ...section)
      shownTotal += section.length
    }

    // Say what did not fit. Without this the preview reads as the whole palace, which is
    // exactly the mistake a bounded summary invites.
    const omitted = rows.length - shownTotal
    if (omitted > 0) lines.push(`  ... 另有 ${omitted} 条未显示（用 memory_search 或调大「预览 token 上限」）`)
    return lines.join('\n')
  }

  status() {
    const projects = this.groupedCounts('project')
    const spaces = this.spacesStatus()
    return {
      memory_dir: this.memoryDir,
      store_path: this.dbPath,
      total_memories: this.countAll(),
      projects,
      storage_size_kb: this.getStorageSizeKb(),
      fts_enabled: this.ftsEnabled,
      fts_trigram_enabled: this.ftsTrigramEnabled,
      embedding_error: this.lastEmbeddingError,
      embedding_error_code: this.lastEmbeddingErrorCode,
      space: spaces.spaces.find(entry => entry.active) ?? null,
      spaces: spaces.spaces,
      missing_in_active_space: spaces.missing_in_active_space,
      migration_backup: this.lastMigrationBackup ?? null,
    }
  }

  /** Summary of every registered space plus the one this store writes to. */
  spacesStatus() {
    const counts = new Map(this.db.prepare(
      'SELECT space_id, COUNT(*) AS cnt FROM memory_spaces GROUP BY space_id',
    ).all().map(row => [row.space_id, row.cnt]))
    const spaces = this.db.prepare('SELECT * FROM embedding_spaces ORDER BY created_at, space_id').all().map(row => ({
      space_id: row.space_id,
      source: row.provider,
      kind: row.kind,
      model: row.model,
      dim: Number(row.dim),
      table: row.table_name,
      provenance: row.provenance,
      created_at: row.created_at,
      vectors: this.#vectorCount(row.table_name),
      memories: counts.get(row.space_id) ?? 0,
      active: row.space_id === this.spaceId,
    }))
    return {
      active_space: this.spaceId,
      missing_in_active_space: this.#missingInSpace(this.spaceId),
      spaces,
    }
  }

  #vectorCount(tableName) {
    if (!isVecTableName(tableName) || !this.#vecTableExists(tableName)) return 0
    try {
      return this.db.prepare(`SELECT COUNT(*) AS cnt FROM "${tableName}"`).get().cnt
    } catch { return 0 }
  }

  #missingInSpace(spaceId) {
    return this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM memories m WHERE m.embedded = 0 OR NOT EXISTS (
        SELECT 1 FROM memory_spaces ms WHERE ms.memory_rowid = m.rowid AND ms.space_id = ?
      )
    `).get(spaceId).cnt
  }

  listProjects() {
    const status = this.status()
    return { projects: status.projects, total: status.total_memories }
  }

  delete(id) {
    const key = String(id ?? '').trim()
    if (!key) throw new Error('No id provided')
    const row = this.stmts.findById.get(key)
    if (!row) throw new Error(`Memory not found: ${key}`)
    const remove = this.db.transaction(() => {
      // A memory may hold vectors in several spaces; every one must go with it.
      for (const entry of this.spaces.values()) {
        if (!isVecTableName(entry.table_name)) continue
        if (!this.#vecTableExists(entry.table_name)) continue
        this.db.prepare(`DELETE FROM "${entry.table_name}" WHERE rowid = ?`).run(BigInt(row.rowid))
      }
      this.stmts.unmarkAllSpaces.run(row.rowid)
      this.stmts.deleteMemory.run(key)
    })
    remove()
    this.#invalidateL1()
    return { status: 'deleted', id: key }
  }

  computeStats() {
    const total = this.countAll()
    if (total === 0) {
      return {
        total: 0, projects: {}, topics: {}, sources: {}, sessions: 0,
        oldest: null, newest: null, timeline: {}, avgContentLength: 0,
        storageSizeKb: this.getStorageSizeKb(),
      }
    }
    const sessions = this.db.prepare(
      "SELECT COUNT(DISTINCT session_id) AS cnt FROM memories WHERE session_id != ''",
    ).get().cnt
    const oldest = this.db.prepare('SELECT MIN(timestamp) AS val FROM memories').get().val
    const newest = this.db.prepare('SELECT MAX(timestamp) AS val FROM memories').get().val
    const timeline = {}
    for (const row of this.db.prepare(
      'SELECT SUBSTR(timestamp, 1, 10) AS day, COUNT(*) AS cnt FROM memories GROUP BY day ORDER BY day',
    ).all()) timeline[row.day] = row.cnt
    const avg = this.db.prepare('SELECT AVG(LENGTH(content)) AS val FROM memories').get().val
    return {
      total,
      projects: this.groupedCounts('project'),
      topics: this.groupedCounts('topic'),
      sources: this.groupedCounts('source'),
      sessions,
      oldest,
      newest,
      timeline,
      avgContentLength: Math.round(avg || 0),
      storageSizeKb: this.getStorageSizeKb(),
    }
  }

  groupedCounts(column) {
    if (!['project', 'topic', 'source'].includes(column)) throw new Error('unsupported group column')
    const result = {}
    for (const row of this.db.prepare(
      `SELECT ${column} AS name, COUNT(*) AS cnt FROM memories GROUP BY ${column}`,
    ).all()) result[row.name || 'general'] = row.cnt
    return result
  }

  getStorageSizeKb() {
    let bytes = 0
    for (const suffix of ['', '-wal', '-shm']) {
      try { bytes += fs.statSync(`${this.dbPath}${suffix}`).size } catch { /* absent */ }
    }
    return Math.round((bytes / 1024) * 10) / 10
  }

  discoverTunnels() {
    const rows = this.db.prepare(`
      SELECT topic, project, COUNT(*) AS cnt FROM memories
      WHERE topic != 'general' GROUP BY topic, project ORDER BY cnt DESC
    `).all()
    const byTopic = {}
    for (const row of rows) {
      if (!byTopic[row.topic]) byTopic[row.topic] = []
      byTopic[row.topic].push({ project: row.project, count: row.cnt })
    }
    const tunnels = []
    for (const [topic, projects] of Object.entries(byTopic)) {
      if (projects.length < 2) continue
      for (let i = 0; i < projects.length; i += 1) {
        for (let j = i + 1; j < projects.length; j += 1) {
          const [a, b] = [projects[i], projects[j]].sort((x, y) => x.project.localeCompare(y.project))
          tunnels.push({
            topic,
            projects: [a.project, b.project],
            memoryCounts: [a.count, b.count],
          })
        }
      }
    }
    return tunnels
  }

  getPalaceGraph() {
    const projects = this.groupedCounts('project')
    const tunnels = this.discoverTunnels()
    return {
      nodes: Object.entries(projects).map(([name, count]) => ({
        name,
        memoryCount: count,
        topics: this.#projectTopics(name),
      })),
      edges: tunnels.map(tunnel => ({
        topic: tunnel.topic,
        projectA: tunnel.projects[0],
        projectB: tunnel.projects[1],
        strength: tunnel.memoryCounts[0] + tunnel.memoryCounts[1],
      })),
    }
  }

  #projectTopics(project) {
    return this.db.prepare(
      "SELECT DISTINCT topic FROM memories WHERE project = ? AND topic != 'general'",
    ).all(project).map(row => row.topic)
  }

  /**
   * One topic read across two projects.
   *
   * Two things every other read path already does and this one did not: skip sensitive rows
   * (a tunnel is rendered in a tool result like any other hit) and collapse a chunked memory
   * into a single entry (otherwise one long memory fills the tunnel with its own chunks).
   * The extra rows fetched cover the chunks that collapsing removes.
   *
   * @param topic - topic label. @param projectA/projectB - the two sides.
   * @param nResults - how many entries to return.
   * @returns `[{id, text, project, topic, source, timestamp, importance, chunk_index, parent_id, similarity}]`.
   */
  traverseTunnel(topic, projectA, projectB, nResults) {
    const limit = clamp(nResults, 1, 50, 10)
    const rows = this.db.prepare(`
      SELECT id, content, project, topic, source, timestamp, importance, chunk_index, parent_id, sensitive
      FROM memories WHERE topic = ? AND project IN (?, ?) AND sensitive = 0
      ORDER BY timestamp DESC LIMIT ?
    `).all(topic, projectA, projectB, limit * CHUNK_FETCH_MULTIPLIER)
    const seen = new Set()
    const out = []
    for (const row of rows) {
      const key = row.parent_id ?? row.id
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        id: row.id,
        text: row.content,
        project: row.project,
        topic: row.topic,
        source: row.source,
        timestamp: row.timestamp,
        importance: row.importance,
        chunk_index: row.chunk_index,
        parent_id: row.parent_id,
        similarity: 0,
      })
      if (out.length >= limit) break
    }
    return out
  }

  /**
   * Topic rooms with their size.
   *
   * `count` counts **memories**, matching `getTaxonomy` — a long memory occupies several rows,
   * and reporting one memory as four made the two listings disagree about the same topic.
   * `chunks` carries the physical row count for callers that want it.
   */
  listRooms(project) {
    const sql = `
      SELECT topic,
             SUM(CASE WHEN parent_id IS NULL THEN 1 ELSE 0 END) AS cnt,
             COUNT(*) AS chunks
      FROM memories ${project ? 'WHERE project = ? ' : ''}
      GROUP BY topic ORDER BY cnt DESC
    `
    const rows = project ? this.db.prepare(sql).all(project) : this.db.prepare(sql).all()
    const stmt = this.db.prepare('SELECT DISTINCT project FROM memories WHERE topic = ?')
    return rows.map(row => ({
      topic: row.topic,
      count: row.cnt,
      chunks: row.chunks,
      projects: stmt.all(row.topic).map(entry => entry.project),
    }))
  }

  /**
   * Project → topic → count tree.
   *
   * A long memory is stored as several rows sharing one `parent_id`. Counting rows therefore
   * reported one memory as seven, and the tool rendered it as "7 memories" with no qualifier —
   * a number the model would repeat as fact. Count **memories** (rows whose `parent_id` is
   * null, i.e. the first chunk) and expose the physical row count separately, so a caller that
   * wants either number can have it.
   *
   * @returns `[{project, topics: [{topic, count, chunks}], total, chunks}]`.
   */
  getTaxonomy() {
    const rows = this.db.prepare(`
      SELECT project, topic,
             SUM(CASE WHEN parent_id IS NULL THEN 1 ELSE 0 END) AS cnt,
             COUNT(*) AS chunks
      FROM memories GROUP BY project, topic ORDER BY project, cnt DESC
    `).all()
    const grouped = {}
    for (const row of rows) {
      if (!grouped[row.project]) grouped[row.project] = { topics: [], total: 0, chunks: 0 }
      grouped[row.project].topics.push({ topic: row.topic, count: row.cnt, chunks: row.chunks })
      grouped[row.project].total += row.cnt
      grouped[row.project].chunks += row.chunks
    }
    return Object.entries(grouped)
      .map(([project, value]) => ({ project, topics: value.topics, total: value.total, chunks: value.chunks }))
      .sort((a, b) => b.total - a.total)
  }

  async checkDuplicate(content, threshold = 0.9) {
    const text = String(content ?? '').trim()
    if (!text) return { isDuplicate: false, hashMatch: false, semanticMatch: null }
    const hash = contentHash(text)
    if (this.stmts.findByHash.get(hash)) {
      return { isDuplicate: true, hashMatch: true, semanticMatch: null }
    }
    try {
      const result = await this.search(text, { n_results: 1 })
      const first = result.results[0]
      if (first && first.similarity >= threshold) {
        return { isDuplicate: true, hashMatch: false, semanticMatch: first }
      }
    } catch { /* semantic unavailable: hash is the only signal */ }
    return { isDuplicate: false, hashMatch: false, semanticMatch: null }
  }

  addEntity(input) {
    const name = String(input?.name ?? '').trim()
    if (!name) throw new Error('Entity name is required')
    const id = input.id || `ent_${contentHash(name.toLowerCase())}`
    const existing = this.db.prepare('SELECT id FROM entities WHERE id = ?').get(id)
    const properties = input.properties === undefined ? null : JSON.stringify(input.properties)
    const type = input.entity_type || null
    if (existing) {
      this.db.prepare(`
        UPDATE entities SET name = ?,
          entity_type = COALESCE(?, entity_type),
          properties = COALESCE(?, properties)
        WHERE id = ?
      `).run(name, type, properties, id)
      return { status: 'updated', id }
    }
    this.db.prepare(
      'INSERT INTO entities (id, name, entity_type, properties, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(id, name, type || 'unknown', properties || '{}', new Date().toISOString())
    return { status: 'created', id }
  }

  addTriple(input) {
    const subject = String(input?.subject ?? '').trim()
    const predicate = String(input?.predicate ?? '').trim()
    const object = String(input?.object ?? '').trim()
    if (!subject || !predicate || !object) throw new Error('subject, predicate and object are required')
    const subjectId = this.addEntity({ name: subject }).id
    const objectId = this.addEntity({ name: object }).id
    const info = this.db.prepare(`
      INSERT INTO triples (subject, predicate, object, valid_from, valid_to, confidence, source_memory_id, project, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      subjectId,
      predicate,
      objectId,
      input.valid_from || null,
      input.valid_to || null,
      clamp(input.confidence, 0, 1, 1),
      input.source_memory_id || null,
      input.project || 'general',
      new Date().toISOString(),
    )
    return { status: 'created', id: Number(info.lastInsertRowid) }
  }

  queryEntity(name, options = {}) {
    const entityId = `ent_${contentHash(String(name ?? '').toLowerCase())}`
    const entity = this.db.prepare('SELECT * FROM entities WHERE id = ?').get(entityId)
    if (!entity) return { entity: null, facts: [] }
    let query = `
      SELECT t.*, s.name AS subject_name, o.name AS object_name
      FROM triples t JOIN entities s ON t.subject = s.id JOIN entities o ON t.object = o.id
      WHERE (t.subject = ? OR t.object = ?)
    `
    const params = [entityId, entityId]
    if (options.at_time) {
      query += ' AND (t.valid_from IS NULL OR t.valid_from <= ?) AND (t.valid_to IS NULL OR t.valid_to >= ?)'
      params.push(options.at_time, options.at_time)
    }
    if (options.project) { query += ' AND t.project = ?'; params.push(options.project) }
    query += ' ORDER BY t.created_at DESC'
    return {
      entity: {
        id: entity.id,
        name: entity.name,
        type: entity.entity_type,
        properties: JSON.parse(entity.properties || '{}'),
      },
      facts: this.db.prepare(query).all(...params).map(row => ({
        subject: row.subject_name,
        predicate: row.predicate,
        object: row.object_name,
        valid_from: row.valid_from,
        valid_to: row.valid_to,
        confidence: row.confidence,
        project: row.project,
        id: row.id,
      })),
    }
  }

  queryByPredicate(predicate, options = {}) {
    let query = `
      SELECT t.*, s.name AS subject_name, o.name AS object_name
      FROM triples t JOIN entities s ON t.subject = s.id JOIN entities o ON t.object = o.id
      WHERE t.predicate = ?
    `
    const params = [predicate]
    if (options.at_time) {
      query += ' AND (t.valid_from IS NULL OR t.valid_from <= ?) AND (t.valid_to IS NULL OR t.valid_to >= ?)'
      params.push(options.at_time, options.at_time)
    }
    if (options.project) { query += ' AND t.project = ?'; params.push(options.project) }
    query += ' ORDER BY t.created_at DESC'
    return this.db.prepare(query).all(...params).map(row => ({
      subject: row.subject_name,
      predicate: row.predicate,
      object: row.object_name,
      valid_from: row.valid_from,
      valid_to: row.valid_to,
      confidence: row.confidence,
      project: row.project,
      id: row.id,
    }))
  }

  invalidateTriple(tripleId, validTo) {
    const id = Number(tripleId)
    if (!Number.isInteger(id)) throw new Error('triple id must be an integer')
    const info = this.db.prepare('UPDATE triples SET valid_to = ? WHERE id = ?')
      .run(validTo || new Date().toISOString(), id)
    if (info.changes === 0) throw new Error(`Triple not found: ${id}`)
    return { status: 'invalidated', id }
  }

  /** Sets a triple's validity directly; used only to replay a commit's inverse. */
  setTripleValidity(tripleId, validTo) {
    const id = Number(tripleId)
    if (!Number.isInteger(id)) throw new Error('triple id must be an integer')
    const info = this.db.prepare('UPDATE triples SET valid_to = ? WHERE id = ?').run(validTo ?? null, id)
    if (info.changes === 0) throw new Error(`Triple not found: ${id}`)
    return { status: 'updated', id }
  }

  commitKnowledge(input = {}) {
    const subjectId = String(input.subjectId ?? '').trim()
    const assetScope = String(input.assetScope ?? '').trim()
    const commitKey = String(input.commitKey ?? '').trim()
    if (!subjectId || !assetScope) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', 'subjectId and assetScope are required')
    if (!commitKey) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', 'commitKey is required')
    const checks = input.checks ?? {}
    for (const name of KNOWLEDGE_CHECKS) {
      if (checks[name] !== true) {
        // Name which of the four checks failed and what each one means, or the caller has a
        // code with no way to act on it.
        const meaning = {
          provenance: '提交必须带 provenance（来源与时间）',
          conflict: 'op 必须是已知的写入动作',
          integrity: '该 op 的必填字段不全',
          retrieval: '该 op 指向的目标必须存在（先写入再引用）',
        }[name] ?? '检查未通过'
        throw knowledgeError('MEMPALACE_KNOWLEDGE_CHECKS', `check ${name} must pass before a knowledge commit`,
          `${meaning}；四项检查都不通过时不写任何行`)
      }
    }
    // An omitted anchor defaults to the live head (CAS); an explicit anchor is compared strictly below.
    const expectedRevision = input.expectedRevision === undefined
      ? this.knowledgeHeadRevision({ subjectId, assetScope })
      : Number(input.expectedRevision)
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', `expectedRevision must be a non-negative integer, got ${JSON.stringify(input.expectedRevision)}`)
    }
    const knowledgeId = knowledgeIdOf(subjectId, assetScope)
    const existing = this.db.prepare('SELECT * FROM knowledge_commits WHERE commit_key = ?').get(commitKey)
    if (existing) {
      if (existing.knowledge_id !== knowledgeId) {
        throw knowledgeError('MEMPALACE_KNOWLEDGE_CONFLICT', `commitKey ${commitKey} belongs to another knowledge asset`,
          '同一个 commitKey 不能跨知识资产复用；换一个新的 commitKey')
      }
      // A replay returns the first revision; reusing the key for another payload is a conflict, not a write.
      if (Array.isArray(input.ops) && existing.digest !== knowledgeDigest(assetScope, input.ops, checks)) {
        throw knowledgeError('MEMPALACE_KNOWLEDGE_CONFLICT', `commitKey ${commitKey} was already used for different knowledge content`)
      }
      return this.#knowledgeView(existing, { withOps: true })
    }
    const ops = input.ops
    if (!Array.isArray(ops) || ops.length === 0) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', 'ops must be a non-empty array')
    const head = this.db.prepare("SELECT * FROM knowledge_commits WHERE knowledge_id = ? AND state = 'live' ORDER BY revision DESC LIMIT 1").get(knowledgeId)
    const currentRevision = head ? Number(head.revision) : 0
    if (expectedRevision !== currentRevision) {
      throw knowledgeError('MEMPALACE_KNOWLEDGE_REVISION', `expected revision ${expectedRevision}, current ${currentRevision}`,
        '带有期望修订的提交被别处抢先了。用 listKnowledgeCommits 读当前修订后重试，或省略 expectedRevision 让对方排他落账')
    }
    const digest = knowledgeDigest(assetScope, ops, checks)
    const revision = currentRevision + 1
    const now = new Date().toISOString()
    const run = this.db.transaction(() => {
      if (head) this.db.prepare("UPDATE knowledge_commits SET state = 'superseded' WHERE knowledge_id = ? AND revision = ?").run(knowledgeId, head.revision)
      const effects = ops.map(op => this.#applyKnowledgeOp(op, assetScope, now))
      const inverse = effects.slice().reverse()
      this.db.prepare(`INSERT INTO knowledge_commits
        (knowledge_id, revision, commit_key, digest, state, asset_scope, subject_id, ops, effects, inverse, checks, provenance, restores_revision, created_at)
        VALUES (?, ?, ?, ?, 'live', ?, ?, ?, ?, ?, ?, ?, NULL, ?)`).run(
        knowledgeId, revision, commitKey, digest, assetScope, subjectId, JSON.stringify(ops), JSON.stringify(effects),
        JSON.stringify(inverse), JSON.stringify(checks), JSON.stringify(input.provenance ?? {}), now)
      return this.db.prepare('SELECT * FROM knowledge_commits WHERE knowledge_id = ? AND revision = ?').get(knowledgeId, revision)
    })
    return this.#knowledgeView(run(), { withOps: true })
  }

  /** The live head revision for one asset, or 0 when it has never been committed. */
  knowledgeHeadRevision(input = {}) {
    const subjectId = String(input.subjectId ?? '').trim()
    const assetScope = String(input.assetScope ?? '').trim()
    if (!subjectId || !assetScope) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', 'subjectId and assetScope are required')
    const head = this.db.prepare("SELECT revision FROM knowledge_commits WHERE knowledge_id = ? AND state = 'live' ORDER BY revision DESC LIMIT 1")
      .get(knowledgeIdOf(subjectId, assetScope))
    return head ? Number(head.revision) : 0
  }

  rollbackKnowledge(input = {}) {
    const subjectId = String(input.subjectId ?? '').trim()
    const assetScope = String(input.assetScope ?? '').trim()
    const commitKey = String(input.commitKey ?? '').trim()
    const targetRevision = Number(input.targetRevision)
    if (!subjectId || !assetScope || !commitKey || !Number.isInteger(targetRevision) || targetRevision < 0) {
      throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', 'subjectId, assetScope, commitKey and a non-negative targetRevision are required')
    }
    const knowledgeId = knowledgeIdOf(subjectId, assetScope)
    const existing = this.db.prepare('SELECT * FROM knowledge_commits WHERE commit_key = ?').get(commitKey)
    if (existing) {
      if (existing.knowledge_id !== knowledgeId) throw knowledgeError('MEMPALACE_KNOWLEDGE_CONFLICT', `commitKey ${commitKey} belongs to another knowledge asset`)
      // Only the same rollback replays; the same key pointed at another target would restore the wrong revision.
      if (existing.restores_revision === null || Number(existing.restores_revision) !== targetRevision) {
        throw knowledgeError('MEMPALACE_KNOWLEDGE_CONFLICT', `commitKey ${commitKey} was already used for a rollback to revision ${existing.restores_revision ?? 'a normal commit'}`)
      }
      return this.#knowledgeView(existing)
    }
    const head = this.db.prepare("SELECT * FROM knowledge_commits WHERE knowledge_id = ? AND state = 'live' ORDER BY revision DESC LIMIT 1").get(knowledgeId)
    if (!head) throw knowledgeError('MEMPALACE_KNOWLEDGE_TARGET', `knowledge ${knowledgeId} has no live revision`,
      '这个知识资产还没有任何提交流，先提交一次再回滚')
    const current = Number(head.revision)
    if (targetRevision >= current) throw knowledgeError('MEMPALACE_KNOWLEDGE_TARGET', `target revision ${targetRevision} is not older than ${current}`)
    const range = this.db.prepare(`SELECT * FROM knowledge_commits
      WHERE knowledge_id = ? AND revision > ? AND revision <= ? ORDER BY revision DESC`).all(knowledgeId, targetRevision, current)
    if (range.some(commit => commit.restores_revision !== null)) {
      throw knowledgeError('MEMPALACE_KNOWLEDGE_TARGET', 'cannot roll back across a rollback revision; choose that rollback revision or a later normal commit')
    }
    const now = new Date().toISOString()
    const revision = current + 1
    const run = this.db.transaction(() => {
      this.db.prepare("UPDATE knowledge_commits SET state = 'rolled_back' WHERE knowledge_id = ? AND revision = ?").run(knowledgeId, current)
      const ops = range.flatMap(commit => JSON.parse(commit.inverse))
      const effects = ops.map(op => this.#applyKnowledgeOp(op, assetScope, now))
      this.db.prepare(`INSERT INTO knowledge_commits
        (knowledge_id, revision, commit_key, digest, state, asset_scope, subject_id, ops, effects, inverse, checks, provenance, restores_revision, created_at)
        VALUES (?, ?, ?, ?, 'live', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        knowledgeId, revision, commitKey,
        knowledgeDigest(assetScope, ops, {}),
        assetScope, subjectId, JSON.stringify(ops), JSON.stringify(effects), JSON.stringify(effects.slice().reverse()),
        JSON.stringify({}), JSON.stringify(input.provenance ?? {}), targetRevision, now)
      return this.db.prepare('SELECT * FROM knowledge_commits WHERE knowledge_id = ? AND revision = ?').get(knowledgeId, revision)
    })
    return this.#knowledgeView(run())
  }

  knowledgeStatus(input = {}) {
    const { knowledgeId, subjectId, assetScope, commitKeys } = input
    if (Array.isArray(commitKeys)) {
      if (commitKeys.length === 0) return { commits: [] }
      const rows = this.db.prepare(`SELECT * FROM knowledge_commits WHERE commit_key IN (${commitKeys.map(() => '?').join(',')}) ORDER BY created_at`).all(...commitKeys)
      return { commits: rows.map(row => this.#knowledgeView(row)) }
    }
    const id = knowledgeId ?? (subjectId && assetScope ? knowledgeIdOf(subjectId, assetScope) : undefined)
    if (!id) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', 'knowledgeId or subjectId + assetScope is required')
    const rows = this.db.prepare('SELECT * FROM knowledge_commits WHERE knowledge_id = ? ORDER BY revision').all(id)
    return { commits: rows.map(row => this.#knowledgeView(row)) }
  }

  /** Read-only ledger listing for one subject, newest first; it never writes a revision. */
  listKnowledgeCommits(input = {}) {
    const subjectId = String(input.subjectId ?? '').trim()
    if (!subjectId) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', 'subjectId is required')
    const assetScope = String(input.assetScope ?? '').trim()
    const limit = clamp(input.limit, 1, 200, 50)
    const rows = assetScope
      ? this.db.prepare(`SELECT * FROM knowledge_commits
          WHERE subject_id = ? AND asset_scope = ?
          ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(subjectId, assetScope, limit)
      : this.db.prepare(`SELECT * FROM knowledge_commits
          WHERE subject_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(subjectId, limit)
    return { commits: rows.map(row => this.#knowledgeView(row)) }
  }

  #knowledgeView(row, options = {}) {
    const view = {
      knowledgeId: row.knowledge_id,
      revision: Number(row.revision),
      commitKey: row.commit_key,
      digest: row.digest,
      state: row.state,
      assetScope: row.asset_scope,
      restoresRevision: row.restores_revision === null ? null : Number(row.restores_revision),
      createdAt: row.created_at,
    }
    // Fresh commits and their replays both expose the applied ops so a write can report its own effect.
    if (options.withOps) {
      view.ops = JSON.parse(row.ops)
      view.effects = JSON.parse(row.effects)
      view.inverse = JSON.parse(row.inverse)
    }
    return view
  }

  #applyKnowledgeOp(op, assetScope, now) {
    if (op?.op === 'upsert_entity') {
      const id = op.entityId || `ent_${contentHash(String(op.name ?? '').toLowerCase())}`
      const existing = this.db.prepare('SELECT id FROM entities WHERE id = ?').get(id)
      this.addEntity({ id, name: op.name, entity_type: op.entity_type ?? op.type, properties: op.properties })
      return { op: 'restore_entity', entityId: id, existed: Boolean(existing) }
    }
    if (op?.op === 'set_entity') {
      const id = op.entityId || `ent_${contentHash(String(op.name ?? '').toLowerCase())}`
      const existing = this.db.prepare('SELECT * FROM entities WHERE id = ?').get(id)
      if (!existing) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', `entity ${id} was not found`,
        'set_entity 只能改已存在的实体；新实体请用 upsert_entity')
      if (op.name !== undefined || op.entity_type !== undefined || op.properties !== undefined) {
        this.addEntity({
          id,
          name: op.name ?? existing.name,
          entity_type: op.entity_type ?? existing.entity_type,
          properties: op.properties,
        })
      }
      return {
        op: 'restore_entity',
        entityId: id,
        existed: true,
        name: existing.name,
        entity_type: existing.entity_type,
        properties: JSON.parse(existing.properties || '{}'),
      }
    }
    if (op?.op === 'restore_entity') {
      const id = op.entityId
      if (op.existed === false) {
        this.db.prepare('DELETE FROM entities WHERE id = ?').run(id)
        return { op: 'upsert_entity', entityId: id, existed: false }
      }
      if (op.name !== undefined || op.entity_type !== undefined || op.properties !== undefined) {
        this.addEntity({ id, name: op.name, entity_type: op.entity_type, properties: op.properties })
      }
      return { op: 'upsert_entity', entityId: id, existed: true }
    }
    if (op?.op === 'upsert_triple') {
      const written = this.addTriple({ ...op, project: op.project ?? assetScope })
      return { op: 'set_validity', tripleId: written.id, validTo: now }
    }
    if (op?.op === 'invalidate_triple') {
      const existing = this.db.prepare('SELECT valid_to FROM triples WHERE id = ?').get(Number(op.tripleId))
      if (!existing) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', `triple ${op.tripleId} was not found`,
        '用 memory_fact action:"timeline" 找到正确的 tripleId；失效只针对已存在的事实')
      this.invalidateTriple(op.tripleId, op.validTo)
      return { op: 'set_validity', tripleId: Number(op.tripleId), validTo: existing.valid_to ?? null }
    }
    if (op?.op === 'set_validity') {
      const existing = this.db.prepare('SELECT valid_to FROM triples WHERE id = ?').get(Number(op.tripleId))
      if (!existing) throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', `triple ${op.tripleId} was not found`)
      this.setTripleValidity(op.tripleId, op.validTo)
      return { op: 'set_validity', tripleId: Number(op.tripleId), validTo: existing.valid_to ?? null }
    }
    throw knowledgeError('MEMPALACE_KNOWLEDGE_INVALID', `unknown knowledge op ${JSON.stringify(op?.op)}`)
  }

  knowledgeStats() {
    const entityCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM entities').get().cnt
    const tripleCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM triples').get().cnt
    const activeTriples = this.db.prepare('SELECT COUNT(*) AS cnt FROM triples WHERE valid_to IS NULL').get().cnt
    const entityTypes = {}
    for (const row of this.db.prepare('SELECT entity_type, COUNT(*) AS cnt FROM entities GROUP BY entity_type').all()) {
      entityTypes[row.entity_type] = row.cnt
    }
    const predicates = {}
    for (const row of this.db.prepare('SELECT predicate, COUNT(*) AS cnt FROM triples GROUP BY predicate ORDER BY cnt DESC LIMIT 20').all()) {
      predicates[row.predicate] = row.cnt
    }
    return { entityCount, tripleCount, activeTriples, entityTypes, predicates }
  }

  listEntities(options = {}) {
    const limit = clamp(options.limit, 1, 200, 50)
    const q = String(options.q ?? '').trim()
    const rows = q
      ? this.db.prepare('SELECT * FROM entities WHERE name LIKE ? ORDER BY name LIMIT ?').all(`%${likeEscape(q)}%`, limit)
      : this.db.prepare('SELECT * FROM entities ORDER BY name LIMIT ?').all(limit)
    const factCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM triples WHERE subject = ? OR object = ?')
    return rows.map(row => ({
      id: row.id,
      name: row.name,
      type: row.entity_type,
      properties: JSON.parse(row.properties || '{}'),
      facts: factCount.get(row.id, row.id).cnt,
    }))
  }

  kgTimeline(entity) {
    const base = `
      SELECT t.id, t.predicate, t.valid_from, t.valid_to, t.confidence, t.project, t.created_at,
             s.name AS subject_name, o.name AS object_name
      FROM triples t JOIN entities s ON t.subject = s.id JOIN entities o ON t.object = o.id
    `
    const rows = entity
      ? this.db.prepare(`${base} WHERE t.subject = ? OR t.object = ? ORDER BY COALESCE(t.valid_from, t.created_at) ASC`)
        .all(`ent_${contentHash(entity.toLowerCase())}`, `ent_${contentHash(entity.toLowerCase())}`)
      : this.db.prepare(`${base} ORDER BY COALESCE(t.valid_from, t.created_at) ASC`).all()
    return rows.map(row => ({
      id: row.id,
      subject: row.subject_name,
      predicate: row.predicate,
      object: row.object_name,
      valid_from: row.valid_from,
      valid_to: row.valid_to,
      confidence: row.confidence,
      project: row.project,
      created_at: row.created_at,
    }))
  }

  findTriple(subject, predicate, object) {
    return this.db.prepare(`
      SELECT id FROM triples
      WHERE subject = ? AND predicate = ? AND object = ? AND valid_to IS NULL
      ORDER BY created_at DESC LIMIT 1
    `).get(
      `ent_${contentHash(String(subject).toLowerCase())}`,
      predicate,
      `ent_${contentHash(String(object).toLowerCase())}`,
    )?.id ?? null
  }

  findAnyTriple(subject, predicate, object) {
    return this.db.prepare(`
      SELECT id FROM triples WHERE subject = ? AND predicate = ? AND object = ?
      ORDER BY created_at DESC LIMIT 1
    `).get(
      `ent_${contentHash(String(subject).toLowerCase())}`,
      predicate,
      `ent_${contentHash(String(object).toLowerCase())}`,
    )?.id ?? null
  }

  async diaryWrite(input) {
    const agentName = String(input?.agent_name ?? 'agent').trim() || 'agent'
    const entry = String(input?.entry ?? '').trim()
    if (!entry) throw new Error('Diary entry is required')
    return this.store({
      content: entry,
      project: input.project || `diary-${agentName.toLowerCase().replace(/\s+/g, '_')}`,
      topic: input.topic || 'diary',
      source: 'diary',
      importance: 0.7,
      timestamp: new Date().toISOString(),
    })
  }

  diaryRead(input = {}) {
    const agentName = String(input.agent_name ?? 'agent').trim() || 'agent'
    const project = input.project || `diary-${agentName.toLowerCase().replace(/\s+/g, '_')}`
    const limit = clamp(input.last_n, 1, 100, 10)
    // Diary entries are handed to the model through `memory_diary`, so the same rule as recall
    // applies: a sensitivity-flagged entry stays out. This was the eighth distinct entry that
    // could return a flagged body, because the query lists its columns explicitly and simply
    // omitted the flag (and any filter).
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT id, content, project, topic, source, timestamp, sensitive
        FROM memories WHERE project = ? AND source = 'diary' AND sensitive = 0
        ORDER BY timestamp DESC LIMIT ?
      ) ORDER BY timestamp ASC
    `).all(project, limit)
    return rows.map(row => ({
      id: row.id,
      text: row.content,
      project: row.project,
      topic: row.topic,
      source: row.source,
      timestamp: row.timestamp,
      sensitive: Number(row.sensitive) === 1,
      similarity: 0,
    }))
  }

  exportAll() {
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      spaces: this.spacesStatus(),
      memories: this.db.prepare(`
        SELECT id, content, project, topic, source, timestamp, session_id, importance,
               chunk_index, parent_id, embedded, sensitive
        FROM memories ORDER BY timestamp ASC
      `).all(),
      entities: this.db.prepare('SELECT id, name, entity_type, properties, created_at FROM entities').all(),
      triples: this.db.prepare(`
        SELECT id, subject, predicate, object, valid_from, valid_to, confidence,
               source_memory_id, project, created_at FROM triples ORDER BY id ASC
      `).all(),
    }
  }

  /**
   * Insert one exported row without re-chunking it.
   *
   * Used by `importAll` when the payload already carries chunk coordinates: the body was
   * chunked when it was written, and re-deriving boundaries would silently produce a
   * different shape. Content hashing still decides duplicates, so importing twice is safe.
   * @param item - one exported memory row.
   * @returns `{status}` with `stored` or `duplicate`, like `store()`.
   */
  async #importRow(item) {
    const content = String(item.content ?? '').trim()
    const hash = contentHash(content)
    const id = typeof item.id === 'string' && item.id ? item.id : `mem_${hash}`
    if (this.stmts.findByHash.get(hash)) return { status: 'duplicate', id }
    let vector = null
    let embedded = 0
    if (item.embedded !== 0) {
      try {
        const ready = await this.#embeddingFor(content)
        vector = ready.vector
        embedded = ready.embedded
      } catch { /* keep it keyword-searchable, like a cold store */ }
    }
    try {
      this.#insertMemoryAndVec({
        id,
        content,
        content_hash: hash,
        project: String(item.project || 'general'),
        topic: String(item.topic || 'general'),
        source: String(item.source || 'import'),
        timestamp: item.timestamp || new Date().toISOString(),
        session_id: String(item.session_id || ''),
        importance: clamp(item.importance, 0, 1, 0.5),
        chunk_index: Number.isInteger(item.chunk_index) ? item.chunk_index : 0,
        parent_id: typeof item.parent_id === 'string' ? item.parent_id : null,
        embedded,
        sensitive: this.#sensitiveFlag(content),
        embedding: vector,
      })
    } catch (error) {
      if (isUniqueViolation(error)) return { status: 'duplicate', id }
      throw error
    }
    if (embedded === 0) this.#attachVectorLater(id, content)
    return { status: 'stored', id }
  }

  async importAll(payload) {
    // Snapshot before bulk-writing. Import is the only path that can add many rows over
    // existing data in one call, and the README has always promised `backups/` holds
    // pre-import snapshots — but nothing wrote one, so a bad import was unrecoverable.
    const backup = await this.backup('', { skipEmpty: true })
    const memories = normalizeImportArray(payload, 'memories')
    const entities = normalizeImportArray(payload, 'entities')
    const triples = normalizeImportArray(payload, 'triples')
    const summary = {
      memories: { stored: 0, duplicate: 0, skipped: 0 },
      entities: { created: 0, updated: 0, skipped: 0 },
      triples: { created: 0, duplicate: 0, skipped: 0 },
      errors: [],
    }
    const fail = (message) => {
      if (summary.errors.length < MAX_IMPORT_ERRORS) summary.errors.push(message)
    }

    for (const [index, item] of memories.entries()) {
      if (!item || typeof item.content !== 'string' || !item.content.trim()) {
        summary.memories.skipped += 1
        continue
      }
      try {
        // A row that already carries its own chunk coordinates is imported verbatim: the
        // export groups a long memory into N rows sharing one `parent_id`, and re-chunking
        // them through `store()` would invent different boundaries and drop the parent link,
        // so a re-imported backup would not be the backup it claims to be.
        const carriesChunkLayout = Number.isInteger(item.chunk_index) && Object.hasOwn(item, 'parent_id')
        const result = carriesChunkLayout
          ? await this.#importRow(item)
          : await this.store({
            content: item.content,
            project: item.project,
            topic: item.topic,
            source: item.source || 'import',
            timestamp: item.timestamp,
            session_id: item.session_id || '',
            importance: item.importance,
          })
        if (result.status === 'stored') summary.memories.stored += 1
        else summary.memories.duplicate += 1
      } catch (error) {
        summary.memories.skipped += 1
        fail(`memory[${index}]: ${error?.message ?? error}`)
      }
    }

    for (const [index, item] of entities.entries()) {
      if (!item || typeof item.name !== 'string' || !item.name.trim()) {
        summary.entities.skipped += 1
        continue
      }
      try {
        const result = this.addEntity({
          id: typeof item.id === 'string' ? item.id : undefined,
          name: item.name,
          entity_type: item.entity_type || item.type,
          properties: item.properties,
        })
        summary.entities[result.status] += 1
      } catch (error) {
        summary.entities.skipped += 1
        fail(`entity[${index}]: ${error?.message ?? error}`)
      }
    }

    const nameById = new Map(
      this.db.prepare('SELECT id, name FROM entities').all().map(row => [row.id, row.name]),
    )
    for (const [index, item] of triples.entries()) {
      if (!item || typeof item.predicate !== 'string') {
        summary.triples.skipped += 1
        continue
      }
      const subject = item.subject_name || nameById.get(item.subject) || item.subject
      const object = item.object_name || nameById.get(item.object) || item.object
      if (!subject || !object) {
        summary.triples.skipped += 1
        continue
      }
      if (this.findAnyTriple(subject, item.predicate, object)) {
        summary.triples.duplicate += 1
        continue
      }
      try {
        this.addTriple({
          subject,
          predicate: item.predicate,
          object,
          valid_from: item.valid_from,
          valid_to: item.valid_to,
          confidence: item.confidence,
          source_memory_id: item.source_memory_id,
          project: item.project,
        })
        summary.triples.created += 1
      } catch (error) {
        summary.triples.skipped += 1
        fail(`triple[${index}]: ${error?.message ?? error}`)
      }
    }

    this.#invalidateL1()
    // Report the snapshot so a caller can tell the user where the rollback point is.
    summary.backup = backup ? { path: backup.path, sizeKb: backup.sizeKb, rows: backup.rows } : null
    return summary
  }

  async reindex() {
    // Only rows without a vector in the *active* space: rows vectorized by another
    // model stay untouched, so switching back never costs a re-embedding.
    const rows = this.stmts.missingInSpace.all(this.spaceId)
    const result = { total: rows.length, updated: 0, failed: 0, space_id: this.spaceId, errors: [] }
    for (const row of rows) {
      try {
        const vector = await this.embed(row.content)
        if (!(vector instanceof Float32Array) || vector.length !== this.embeddingDim) {
          throw Object.assign(
            new Error(`embedding length ${vector?.length ?? 0} != ${this.embeddingDim}`),
            { code: 'MEMPALACE_SPACE_MISMATCH' },
          )
        }
        const update = this.db.transaction(() => {
          this.stmts.deleteVec.run(BigInt(row.rowid))
          this.#writeVector(row.rowid, vector)
          this.db.prepare('UPDATE memories SET embedded = 1 WHERE rowid = ?').run(row.rowid)
        })
        update()
        result.updated += 1
      } catch (error) {
        result.failed += 1
        if (result.errors.length < MAX_IMPORT_ERRORS) result.errors.push(error?.message ?? String(error))
      }
    }
    if (result.updated > 0) this.#invalidateL1()
    return result
  }

  checkpoint() {
    this.db.pragma('wal_checkpoint(TRUNCATE)')
    return { status: 'checkpointed' }
  }

  vacuum() {
    this.db.exec('VACUUM')
    return { status: 'vacuumed' }
  }

  migrateFromJsonl(jsonlPath = this.storePath) {
    if (!fs.existsSync(jsonlPath)) return { migrated: 0 }
    const lines = fs.readFileSync(jsonlPath, 'utf-8').trim().split('\n').filter(Boolean)
    let migrated = 0
    const insert = this.db.transaction(() => {
      for (const line of lines) {
        let memory
        try { memory = JSON.parse(line) } catch { continue }
        if (!memory?.content || !memory?.id) continue
        const hash = contentHash(memory.content)
        if (this.stmts.findByHash.get(hash)) continue
        let vector
        try {
          const buffer = Buffer.from(memory.embedding, 'base64')
          vector = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4)
        } catch { continue }
        if (vector.length !== this.embeddingDim) continue
        try {
          this.#insertMemoryAndVec({
            id: memory.id,
            content: memory.content,
            content_hash: hash,
            project: memory.metadata?.project || 'general',
            topic: memory.metadata?.topic || 'general',
            source: memory.metadata?.source || 'import',
            timestamp: memory.metadata?.timestamp || new Date().toISOString(),
            session_id: memory.metadata?.session_id || '',
            importance: 0.5,
            chunk_index: 0,
            parent_id: null,
            embedded: 1,
            sensitive: this.#sensitiveFlag(memory.content),
            embedding: vector,
          })
          migrated += 1
        } catch { /* duplicate or corrupt row */ }
      }
    })
    insert()
    try { fs.renameSync(jsonlPath, `${jsonlPath}.bak`) } catch { /* leave original */ }
    if (migrated > 0) this.#invalidateL1()
    return { migrated }
  }

  /**
   * Snapshot the live database with SQLite's online backup API.
   *
   * @param destination - optional explicit path; omitted means `backups/memories-<stamp>.db`,
   *   the same naming the pre-migration snapshot uses, so `backups/` holds one shape.
   * @param options.skipEmpty - do not snapshot an empty database (a first import into a
   *   fresh store has nothing to lose, and an empty file is noise).
   * @returns `{path, sizeKb, rows}` or `null` when skipped.
   */
  async backup(destination = '', { skipEmpty = false } = {}) {
    const rows = this.countAll()
    if (skipEmpty && rows === 0) return null
    const target = destination
      ? path.resolve(destination)
      : path.join(this.memoryDir, 'backups', `memories-${new Date().toISOString().replace(/[:.]/g, '-')}.db`)
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    await this.db.backup(target)
    // The snapshot is a copy of the user's memories: keep it private like the originals.
    try { fs.chmodSync(target, 0o600) } catch { /* best effort on filesystems without modes */ }
    return { path: target, sizeKb: Math.round((fs.statSync(target).size / 1024) * 10) / 10, rows }
  }

  close() {
    if (!this.db) return
    try { this.db.pragma('wal_checkpoint(TRUNCATE)') } catch { /* best effort */ }
    this.db.close()
    this.db = null
    this.opened = false
    this.l1Cache.clear()
  }
}
