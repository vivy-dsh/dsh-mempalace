import * as fs from 'node:fs'
import * as path from 'node:path'
import { createEmbeddingSource } from './store/embedding_source.mjs'
import { MemoryStore } from './store/memory_store.mjs'
import { isSensitiveText } from './recall/sensitive.mjs'
import { resolveProject } from './project.mjs'
import { contentHash, normalizeProjectLabel } from './store/chunk.mjs'
import { commitArchive, queryArchive, readArchiveRequest } from './archive.mjs'
import { KNOWLEDGE_ASSET_SCOPE, commitKeyFor, evaluateKnowledgeChecks } from './knowledge/checks.mjs'
import { isSubjectId } from '../../_shared/contracts.mjs'
import {
  publicConfig,
  savePersistedConfig,
  validateConfig,
} from './config.mjs'

const RECENT_MEMORY_HEADER = [
  '## 记忆宫殿 · 房间目录',
  '只读归档的房间目录：房间 · 条数 · 最近活动。要点全文用 memory_search / memory_browse action:"entry" 翻。',
].join('\n')

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export class MempalaceService {
  constructor({
    stateDir, config, logger = console, setupMarkerPath = '', subject = null,
    home = null, resolveKey = null, fetch = null, now, sleep, developerModeOff = () => false,
  }) {
    this.stateDir = stateDir
    this.home = home || path.dirname(stateDir)
    this.config = config
    this.logger = logger
    this.setupMarkerPath = setupMarkerPath
    this.subject = subject
    this.resolveKey = resolveKey || (async ref => process.env[ref] ?? null)
    this.fetch = fetch
    this.now = now
    this.sleep = sleep
    this.developerModeOff = developerModeOff
    this.resolvedSubject = null
    this.state = 'idle'
    this.readyError = null
    this.readyHint = null
    this.readyPromise = null
    this.sessions = new WeakMap()
    this.embeddings = this.#createEmbeddings()
    this.store = null
  }

  #createEmbeddings() {
    return createEmbeddingSource({
      config: this.config,
      home: this.home,
      resolveKey: this.resolveKey,
      fetch: this.fetch,
      now: this.now,
      sleep: this.sleep,
      logger: this.logger,
    })
  }

  /** The vector space every write currently targets. */
  get activeSpace() {
    return this.embeddings.space
  }

  #degraded(error) {
    const wrapped = new Error(`记忆宫殿数据层不可用：${errorMessage(error)}`)
    wrapped.code = 'MEMPALACE_UNAVAILABLE'
    wrapped.hint = this.readyHint || '运行 npm run setup:mempalace 安装原生依赖后重启服务'
    return wrapped
  }

  async ready() {
    if (this.readyPromise) return this.readyPromise
    this.state = 'loading'
    this.readyPromise = (async () => {
      const store = new MemoryStore({
        memoryDir: this.stateDir,
        embed: text => this.embeddings.embedIfReady(text),
        space: this.embeddings.space,
        sensitive: text => isSensitiveText(text),
        chunkSize: this.config.chunkSize,
        chunkOverlap: this.config.chunkOverlap,
        minChunkSize: this.config.minChunkSize,
        searchDefaultResults: this.config.searchDefaultResults,
        searchMaxResults: this.config.searchMaxResults,
        keywordsFallback: this.config.keywordsFallback,
        // Topic inference is best-effort and must never block a write: the embedder
        // exposes a non-blocking inferrer that throws while the model is cold.
        topicInferenceEnabled: this.config.topicInferenceEnabled && Boolean(this.config.topicModel),
        inferTopic: text => this.embeddings.inferTopicIfReady(text),
        topicInferenceTimeoutMs: this.config.topicInferenceTimeoutMs,
        logger: this.logger,
      })
      try {
        await store.open()
      } catch (error) {
        this.state = 'degraded'
        this.readyError = errorMessage(error)
        // The hint must name the actual failure class. A corrupt file used to get the
        // generic "check permissions and disk space" line, which sends the user looking in
        // the wrong place — and corruption is recoverable from backups/, while permissions
        // advice says nothing about that.
        this.readyHint = /better-sqlite3|sqlite-vec|Cannot find|ERR_MODULE|NODE_MODULE_VERSION/i.test(this.readyError)
          ? '原生依赖未安装或不匹配：运行 npm run setup:mempalace，然后重启服务'
          : /malformed|not a database|database disk image|SQLITE_CORRUPT/i.test(this.readyError)
            ? `数据库文件损坏：停服后用 ${path.join(this.stateDir, 'backups')} 里最近的 memories-*.db 覆盖 memories.db，然后点「重新打开数据层」（本进程内即可恢复，无需重启；目录为空说明还没备份过）`
            : /unable to open database|SQLITE_CANTOPEN|EACCES|EPERM|ENOSPC/i.test(this.readyError)
              ? '检查 $DSH_HOME/mempalace 的读写权限与磁盘空间'
              : '数据层打开失败：见 error 字段；可先运行 npm run setup:mempalace 重装依赖'
        this.logger.warn?.(`dsh-mempalace: ${this.readyError}`)
        try { store.close() } catch { /* not opened */ }
        throw error
      }
      this.store = store
      this.state = 'ready'
      this.readyError = null
      this.readyHint = null
      return store
    })()
    return this.readyPromise
  }

  async retry() {
    this.readyPromise = null
    this.state = 'idle'
    this.readyError = null
    this.readyHint = null
    try { this.store?.close() } catch { /* already closed */ }
    this.store = null
    return this.ready()
  }

  async #withStore(operation) {
    let store
    try {
      store = await this.ready()
    } catch (error) {
      throw this.#degraded(error)
    }
    return operation(store)
  }

  #session(session) {
    let state = this.sessions.get(session)
    if (!state) {
      state = { project: null, cwd: session?.header?.cwd || '' }
      this.sessions.set(session, state)
    }
    if (!state.cwd && session?.header?.cwd) state.cwd = session.header.cwd
    return state
  }

  getSessionProject(session) {
    const state = this.#session(session)
    return resolveProject({
      defaultProject: this.config.defaultProject,
      sessionProject: state.project,
      cwd: state.cwd,
    })
  }

  setSessionProject(session, project) {
    this.#session(session).project = normalizeProjectLabel(project)
    return this.getSessionProject(session)
  }

  updateCwd(session, cwd) {
    if (cwd) this.#session(session).cwd = cwd
  }

  async recentMemoryPreview({ project } = {}) {
    return this.#withStore(store => {
      const target = project || this.config.defaultProject || null
      if (store.size === 0) return { text: '', tokens: 0, project: target }
      const result = store.wakeup({
        project: target,
        max_tokens: this.config.wakeUpMaxTokens,
        includeDoing: true,
      })
      return {
        text: result.text.trim() ? `${RECENT_MEMORY_HEADER}\n\n${result.text}` : '',
        tokens: result.token_estimate,
        project: target,
      }
    })
  }

  async search(query, options = {}) {
    // The model's tool surface defaults to excluding sensitive rows unless the caller says
    // otherwise, mirroring `recall`. The panel passes `excludeSensitive: false` explicitly
    // when it shows the read-only archive, because that is the user reading their own data.
    const excludeSensitive = options.excludeSensitive !== false && this.config.searchExcludeSensitive !== false
    return this.#withStore(store => store.search(query, { ...options, excludeSensitive }))
  }

  async checkDuplicate(content, threshold) {
    return this.#withStore(store => store.checkDuplicate(content, threshold ?? this.config.dedupeThreshold))
  }

  async listMemories(options = {}) {
    return this.#withStore(store => store.listMemories(options))
  }

  async recall(options = {}) {
    return this.#withStore(store => store.recall(options))
  }

  /**
   * 按条目编号取回正文（卡上的 `#e4k2p`）。
   * @param entryId - 4–12 位编号，允许带 `#`。
   * @returns `{ entry_id, archive_id, project, topic, timestamp, content }` 或 null。
   */
  async entryById(entryId) {
    return this.#withStore(store => store.entryById(entryId))
  }

  /**
   * 房间目录正文，**同步**返回。
   *
   * system prompt 的 context 文本只能是同步字符串，所以这里不等待数据层：没就绪就返回
   * 空串（这一段这次装配就没有），而不是让装配去等一次磁盘打开。
   *
   * @returns 目录正文；未就绪或没有归档时是 ''。
   */
  wakeupText() {
    if (this.state !== 'ready' || !this.store || !this.store.opened) return ''
    try {
      const result = this.store.wakeup({
        project: this.config.defaultProject || null,
        max_tokens: this.config.indexMaxTokens,
        includeDoing: true,
      })
      return String(result.text ?? '').trim()
    } catch (error) {
      this.logger.warn?.(`dsh-mempalace: 房间目录不可用：${errorMessage(error)}`)
      return ''
    }
  }

  async stats() {
    return this.#withStore(store => store.computeStats())
  }

  async rooms(project) {
    return this.#withStore(store => store.listRooms(project))
  }

  async taxonomy() {
    return this.#withStore(store => store.getTaxonomy())
  }

  async palace() {
    return this.#withStore(store => store.getPalaceGraph())
  }

  async tunnel(topic, projectA, projectB, nResults) {
    return this.#withStore(store => store.traverseTunnel(topic, projectA, projectB, nResults))
  }

  /**
   * The single funnel for every knowledge-graph write. It derives the checks,
   * the namespaced commit key and the CAS anchor, so the panel, the HTTP API and
   * the model tools all land in `knowledge_commits` with a revision.
   */
  async knowledgeWrite(body = {}) {
    const subjectId = await this.#localSubject('MEMPALACE_KNOWLEDGE_SUBJECT_UNRESOLVED',
      '无法确定本安装的 subject，知识写入已拒绝', '确认 dsh-superagent 已启动，或为本安装设置 DSH_SUBJECT_ID 后重试')
    const op = body.op
    const assetScope = String(body.assetScope ?? KNOWLEDGE_ASSET_SCOPE).trim() || KNOWLEDGE_ASSET_SCOPE
    const checks = evaluateKnowledgeChecks({ op, provenance: body.provenance })
    const commitKey = String(body.commitKey ?? '').trim() || commitKeyFor({ subjectId, assetScope, op })
    return this.#withStore(store => {
      const expectedRevision = body.expectedRevision === undefined
        ? store.knowledgeHeadRevision({ subjectId, assetScope })
        : body.expectedRevision
      return store.commitKnowledge({
        subjectId,
        assetScope,
        commitKey,
        expectedRevision,
        ops: [op],
        checks,
        provenance: body.provenance,
      })
    })
  }

  async addEntity(input) {
    const name = String(input?.name ?? '').trim()
    if (!name) throw new Error('Entity name is required')
    const entityId = input.id || `ent_${contentHash(name.toLowerCase())}`
    return this.#withStore(async store => {
      const existing = store.db.prepare('SELECT id FROM entities WHERE id = ?').get(entityId)
      const view = await this.knowledgeWrite({
        op: {
          op: existing ? 'set_entity' : 'upsert_entity',
          entityId,
          name,
          entity_type: input.entity_type,
          properties: input.properties,
        },
      })
      // The read above is separated from the write by an await (the ledger needs its head
      // revision), so two concurrent callers both see "absent" and both would report
      // `created` for the same row. The ledger's effect carries `existed`, sampled inside
      // the write transaction — that is the honest answer.
      const effect = (view.effects ?? []).find(entry => entry.entityId === entityId)
      const created = effect?.existed === undefined ? !existing : effect.existed === false
      return { status: created ? 'created' : 'updated', id: entityId, revision: view.revision }
    })
  }

  async addTriple(input) {
    return this.#withStore(async () => {
      const view = await this.knowledgeWrite({
        op: {
          op: 'upsert_triple',
          subject: input?.subject,
          predicate: input?.predicate,
          object: input?.object,
          valid_from: input?.valid_from ?? null,
          valid_to: input?.valid_to ?? null,
          confidence: input?.confidence,
          project: input?.project,
        },
      })
      const effect = (view.effects ?? []).find(entry => entry.op === 'set_validity') ?? view.effects?.[0]
      return { status: 'created', id: effect?.tripleId ?? null, revision: view.revision }
    })
  }

  async queryEntity(name, options) {
    return this.#withStore(store => store.queryEntity(name, options))
  }

  async queryByPredicate(predicate, options) {
    return this.#withStore(store => store.queryByPredicate(predicate, options))
  }

  async invalidateTriple(id, validTo) {
    return this.#withStore(async () => {
      const view = await this.knowledgeWrite({
        op: { op: 'invalidate_triple', tripleId: Number(id), validTo: validTo || new Date().toISOString() },
      })
      return { status: 'invalidated', id: Number(id), revision: view.revision }
    })
  }

  /**
   * Invalidate a fact. With `id` the given triple is invalidated (must be a positive integer).
   * Without `id` the triple is looked up by (subject, predicate, object): 0 matches → not_found,
   * exactly 1 → that one, more than one → `ambiguous` with the candidate ids. Silently picking
   * the newest of several active facts could invalidate the wrong one.
   */
  async invalidateFact(subject, predicate, object, validTo, id = null) {
    return this.#withStore(async store => {
      let target = null
      if (id !== null && id !== undefined) {
        target = Number(id)
        if (!Number.isInteger(target) || target <= 0) {
          const error = new Error(`triple id 必须是正整数，收到 ${JSON.stringify(id)}`)
          error.code = 'INVALID_ARGS'
          throw error
        }
      } else {
        const ids = store.findActiveTriples(subject, predicate, object)
        if (ids.length === 0) return { status: 'not_found' }
        if (ids.length > 1) return { status: 'ambiguous', ids }
        target = ids[0]
      }
      const view = await this.knowledgeWrite({
        op: { op: 'invalidate_triple', tripleId: target, validTo: validTo || new Date().toISOString() },
      })
      return { status: 'invalidated', id: target, revision: view.revision }
    })
  }

  async knowledgeStats() {
    return this.#withStore(store => store.knowledgeStats())
  }

  async listEntities(options) {
    return this.#withStore(store => store.listEntities(options))
  }

  async timeline(entity) {
    return this.#withStore(store => store.kgTimeline(entity))
  }

  async diaryRead(input) {
    return this.#withStore(store => store.diaryRead(input))
  }

  /** 写一条日记（日报用；store 层已有 diaryWrite，服务层此前没暴露）。 */
  async diaryWrite(input) {
    return this.#withStore(store => store.diaryWrite(input))
  }

  async exportAll() {
    return this.#withStore(store => {
      store.checkpoint()
      return store.exportAll()
    })
  }

  async importAll(payload) {
    return this.#withStore(async store => {
      const result = await store.importAll(payload)
      store.invalidateWakeup()
      return result
    })
  }

  async reindex() {
    return this.#withStore(store => store.reindex())
  }

  #archiveLimits() {
    const config = this.config
    return {
      maxItems: config.archiveMaxItems,
      maxBytes: config.archiveMaxBytes,
      maxContentChars: config.archiveMaxContentChars,
      maxIds: config.archiveMaxStatusIds,
    }
  }

  /** An archive or knowledge write is only accepted when it belongs to this installation's subject. */
  async #localSubject(code = 'MEMPALACE_ARCHIVE_SUBJECT_UNRESOLVED',
    message = '无法确定本安装的 subject，归档已拒绝',
    hint = '确认 dsh-superagent 已启动，或为本安装设置 DSH_SUBJECT_ID 后重试') {
    if (isSubjectId(this.resolvedSubject)) return this.resolvedSubject
    const value = await this.subject?.()
    if (!isSubjectId(value)) {
      throw Object.assign(new Error(message), { code, hint })
    }
    this.resolvedSubject = value
    return value
  }

  async knowledgeCommit(body) {
    const subjectId = await this.#localSubject('MEMPALACE_KNOWLEDGE_SUBJECT_UNRESOLVED',
      '无法确定本安装的 subject，知识写入已拒绝', '确认 dsh-superagent 已启动，或为本安装设置 DSH_SUBJECT_ID 后重试')
    return this.#withStore(store => store.commitKnowledge({ ...body, subjectId }))
  }

  async knowledgeStatus(body) {
    const subjectId = await this.#localSubject('MEMPALACE_KNOWLEDGE_SUBJECT_UNRESOLVED',
      '无法确定本安装的 subject，知识查询已拒绝', '确认 dsh-superagent 已启动，或为本安装设置 DSH_SUBJECT_ID 后重试')
    return this.#withStore(store => store.knowledgeStatus({ ...body, subjectId }))
  }

  /** Read-only ledger listing for the panel; it never writes a revision. */
  async listKnowledgeCommits(input = {}) {
    const subjectId = await this.#localSubject('MEMPALACE_KNOWLEDGE_SUBJECT_UNRESOLVED',
      '无法确定本安装的 subject，知识查询已拒绝', '确认 dsh-superagent 已启动，或为本安装设置 DSH_SUBJECT_ID 后重试')
    return this.#withStore(store => store.listKnowledgeCommits({ ...input, subjectId }))
  }

  async knowledgeRollback(body) {
    const subjectId = await this.#localSubject('MEMPALACE_KNOWLEDGE_SUBJECT_UNRESOLVED',
      '无法确定本安装的 subject，知识回滚已拒绝', '确认 dsh-superagent 已启动，或为本安装设置 DSH_SUBJECT_ID 后重试')
    return this.#withStore(store => store.rollbackKnowledge({ ...body, subjectId }))
  }

  async archiveCommit(body) {
    const subjectId = await this.#localSubject()
    return this.#withStore(async store => {
      const request = readArchiveRequest(body, { subjectId, limits: this.#archiveLimits() })
      const result = await commitArchive(store, { subjectId: request.subjectId, items: request.items, now: Date.now() })
      if (result.results.some(entry => entry.state === 'archived')) store.invalidateWakeup()
      return result
    })
  }

  async archiveStatus(archiveIds) {
    return this.#withStore(store => queryArchive(store, { archiveIds }, { limits: this.#archiveLimits() }))
  }

  async vacuum() {
    return this.#withStore(store => store.vacuum())
  }

  /**
   * Snapshot the database on demand. Exposed because `backup()` existed with no caller:
   * the README promised `backups/` held pre-import snapshots while nothing wrote one.
   *
   * @returns `{path, sizeKb, rows}` for the new snapshot.
   */
  async backup() {
    return this.#withStore(store => store.backup())
  }

  /**
   * Every snapshot on disk, newest first, so the panel can show what is recoverable.
   *
   * A missing directory genuinely means "no backups yet", but any *other* read failure
   * (permissions, I/O error) must not look like an empty list — telling someone their backups
   * are gone when they are merely unreadable is the worst possible answer for this screen.
   * A single vanished file is skipped rather than failing the whole listing.
   */
  async listBackups() {
    const dir = path.join(this.stateDir, 'backups')
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return { dir, backups: [] }
      return {
        dir,
        backups: [],
        error: `无法读取备份目录：${errorMessage(error)}`,
        hint: '检查该目录的权限与磁盘状态；备份可能仍然存在，不要据此清空目录',
      }
    }
    const backups = []
    for (const name of names) {
      if (!/^memories-.+\.db$/.test(name)) continue
      const file = path.join(dir, name)
      try {
        const stat = fs.statSync(file)
        backups.push({ name, path: file, sizeKb: Math.round((stat.size / 1024) * 10) / 10, createdAt: stat.mtime.toISOString() })
      } catch { /* the file vanished between readdir and stat */ }
    }
    backups.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    return { dir, backups }
  }

  async warmModels() {
    const result = await this.embeddings.warmModels()
    if (result.embedding === 'ready') {
      void this.reindex().catch(error => this.logger.warn?.(`dsh-mempalace: reindex failed: ${errorMessage(error)}`))
    }
    return result
  }

  modelsStatus() {
    return this.embeddings.status()
  }

  /** One real embedding round trip; never writes, so it is safe as a settings check. */
  async probeEmbedding() {
    return this.embeddings.probe()
  }

  #setupDiagnostics() {
    if (!this.setupMarkerPath) return null
    try {
      return JSON.parse(fs.readFileSync(this.setupMarkerPath, 'utf-8'))
    } catch {
      return null
    }
  }

  #retirementReport() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.stateDir, 'migration.json'), 'utf-8'))
    } catch {
      return null
    }
  }

  async statusSnapshot() {
    const snapshot = {
      state: this.state,
      backend: this.state,
      error: this.readyError,
      hint: this.readyHint,
      config: publicConfig(this.config),
      models: this.embeddings.status(),
      embedding: {
        source: this.embeddings.source,
        model: this.embeddings.model,
        dim: this.embeddings.dim,
        space: this.embeddings.space,
      },
      diagnostics: this.#setupDiagnostics(),
      retirement: this.#retirementReport(),
      paths: {
        stateDir: this.stateDir,
        dbPath: path.join(this.stateDir, 'memories.db'),
      },
    }
    if (this.state === 'ready' && this.store?.opened) {
      snapshot.store = this.store.status()
      snapshot.space = snapshot.store.space
      snapshot.spaces = snapshot.store.spaces
      snapshot.missing_in_active_space = snapshot.store.missing_in_active_space
      snapshot.stats = this.store.computeStats()
      // Report what the indexes can do RIGHT NOW, not what they could do when the store
      // opened. `ftsTrigramEnabled` is a creation-time flag: if the table is later dropped or
      // corrupted, recall silently degrades to substring matching and nothing tells the user.
      const indexAlive = table => {
        try {
          return Boolean(this.store.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name = ?").get(table))
        } catch {
          return false
        }
      }
      snapshot.fts = {
        enabled: this.store.ftsEnabled && indexAlive('memories_fts'),
        trigram: this.store.ftsTrigramEnabled && indexAlive('memories_fts_tri'),
      }
    }
    return snapshot
  }

  async updateConfig(patch) {
    const next = validateConfig({ ...this.config, ...patch })
    savePersistedConfig(this.stateDir, next)
    const previous = this.config
    this.config = next

    if (this.store?.opened) {
      this.store.chunkSize = next.chunkSize
      this.store.chunkOverlap = next.chunkOverlap
      this.store.minChunkSize = next.minChunkSize
      this.store.searchDefaultResults = next.searchDefaultResults
      this.store.searchMaxResults = next.searchMaxResults
      this.store.keywordsFallback = next.keywordsFallback
      this.store.topicInferenceEnabled = next.topicInferenceEnabled && Boolean(next.topicModel)
      this.store.topicInferenceTimeoutMs = next.topicInferenceTimeoutMs
    }

    const modelChanged = previous.embeddingModel !== next.embeddingModel
      || previous.topicModel !== next.topicModel
      || previous.hfEndpoint !== next.hfEndpoint
      || previous.modelLoadTimeoutMs !== next.modelLoadTimeoutMs
      || (previous.modelCacheDir || path.join(this.stateDir, 'models'))
        !== (next.modelCacheDir || path.join(this.stateDir, 'models'))
    // Anything that changes the vector space itself also reopens the store: the
    // active space's physical table and width are fixed when memoris statements are
    // prepared, and switching them in place would mix two widths in one table.
    const spaceChanged = previous.embeddingSource !== next.embeddingSource
      || previous.embeddingDim !== next.embeddingDim
      || previous.cloudEmbeddingDim !== next.cloudEmbeddingDim
    if (modelChanged) {
      await this.embeddings.dispose()
      this.embeddings = this.#createEmbeddings()
    }
    if (spaceChanged || modelChanged) {
      const wasOpen = Boolean(this.store?.opened)
      try { this.store?.close() } catch (error) {
        this.logger.warn?.(`dsh-mempalace: close before space switch failed: ${errorMessage(error)}`)
      }
      this.store = null
      this.readyPromise = null
      if (wasOpen) {
        this.state = 'idle'
        try { await this.ready() } catch (error) {
          this.logger.warn?.(`dsh-mempalace: reopen after space switch failed: ${errorMessage(error)}`)
        }
      }
    }
    return publicConfig(this.config)
  }

  async dispose() {
    this.state = 'closing'
    try { this.store?.close() } catch (error) {
      this.logger.warn?.(`dsh-mempalace: close failed: ${errorMessage(error)}`)
    }
    await this.embeddings.dispose()
    this.state = 'closed'
  }
}
