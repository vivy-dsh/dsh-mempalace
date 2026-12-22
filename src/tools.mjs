import { normalizeProjectLabel, normalizeTopicLabel } from './store/chunk.mjs'

const MAX_TOOL_TEXT = 24_000
const MAX_GRAPH_TEXT = 12_000

const outputSchema = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'Model-facing summary of the result.' },
    data: { description: 'Structured result for diagnostics and UI consumers.' },
  },
  required: ['text'],
  additionalProperties: false,
}

function parameters(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

// DSH 调用 output.render(exec.arguments, value)：**参数在前、值在后**。
// 只声明一个形参时它绑定到调用参数，工具会静默渲染成空字符串（isError 仍是 false）。
// 同仓库的正确写法见 dsh-continual-harness/src/tool.ts 与 dsh-laputa/src/tool.ts。
function render(_args, value) {
  return [{ type: 'text', text: String(value?.text ?? '') }]
}

function result(text, data) {
  return data === undefined ? { text } : { text, data }
}

function truncate(text, limit = MAX_TOOL_TEXT) {
  return text.length > limit
    ? `${text.slice(0, limit)}\n...[truncated at ${limit} characters; use the 记忆宫殿 panel for the full result]`
    : text
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function invalid(message) {
  const error = new Error(`INVALID_ARGS: ${message}`)
  error.code = 'INVALID_ARGS'
  throw error
}

/**
 * Flatten a thrown value into an error a tool caller can act on.
 *
 * The message carries the hint (the tool pipeline renders only `message`), and `code` is
 * carried across as well: without it a caller cannot tell "retry later" (an upstream outage)
 * from "fix the request" (bad arguments). Dropping it made every failure look alike.
 */
function wrapError(error) {
  const hint = typeof error?.hint === 'string' && error.hint.length > 0 ? ` — ${error.hint}` : ''
  const wrapped = new Error(`${errorMessage(error)}${hint}`)
  if (typeof error?.code === 'string' && error.code) {
    wrapped.code = error.code
    // HTTP status is the other half of "is this my fault", so keep it when present.
    if (typeof error?.status === 'number') wrapped.status = error.status
  }
  return wrapped
}

function requireString(args, name, { max = 20_000 } = {}) {
  const value = typeof args?.[name] === 'string' ? args[name].trim() : ''
  if (!value) invalid(`"${name}" must be a non-empty string`)
  if (value.length > max) invalid(`"${name}" exceeds ${max} characters`)
  return value
}

function optionalString(args, name, { max = 200 } = {}) {
  if (args?.[name] === undefined || args?.[name] === null) return ''
  if (typeof args[name] !== 'string') invalid(`"${name}" must be a string`)
  const value = args[name].trim()
  if (value.length > max) invalid(`"${name}" exceeds ${max} characters`)
  return value
}

function optionalNumber(args, name, { min = -Infinity, max = Infinity } = {}) {
  if (args?.[name] === undefined || args?.[name] === null) return undefined
  const value = Number(args[name])
  if (!Number.isFinite(value)) invalid(`"${name}" must be a number`)
  if (value < min || value > max) invalid(`"${name}" must be between ${min} and ${max}`)
  return value
}

function formatMemory(item) {
  const score = item.source_excerpt === true
    ? ' (same-source excerpt)'
    : item.weak_match === true
    ? ` (weak match, ${(item.similarity * 100).toFixed(1)}% cosine similarity)`
    : typeof item.similarity === 'number' && item.similarity > 0
    ? ` (${(item.similarity * 100).toFixed(1)}% match)`
    : ''
  const id = entryIdOf(item)
  return `[${item.project}/${item.topic}]${score}${id ? ` #${id}` : ''} ${item.timestamp}\n${item.text}`
}

/**
 * 卡条目编号：从归档标识里取回（`arch_card_<id>_r<rev>`）。
 * @param item - 一条记忆结果。
 * @returns 6 位编号，或 ''（不是卡条目）。
 */
function entryIdOf(item) {
  const match = /^arch_card_([a-z0-9]{4,12})_r\d+$/.exec(String(item?.archive_id ?? ''))
  return match ? match[1] : ''
}

function formatFacts(facts) {
  return facts.map(fact => {
    const span = [fact.valid_from, fact.valid_to].filter(Boolean).join(' → ')
    const validity = span ? ` [${span}]` : ''
    return `- ${fact.subject} ${fact.predicate} ${fact.object}${validity} (confidence ${fact.confidence}, ${fact.project})`
  }).join('\n')
}

/**
 * Build the tool definitions bound to one service instance.
 * @param {import('./service.mjs').MempalaceService} service
 * @returns {Array<Record<string, unknown>>}
 */
export function createTools(service) {
  function projectFor(args, exec, { defaultToSession = false } = {}) {
    const explicit = optionalString(args, 'project')
    if (explicit) return normalizeProjectLabel(explicit)
    if (!defaultToSession || exec?.agent === undefined) return ''
    return service.getSessionProject(exec.agent.session)
  }

  /** 分派到具体的 `action`；未知值给出可用的候选，而不是静默成功。 */
  function requireAction(args, allowed) {
    const action = requireString(args, 'action', { max: 40 })
    if (!allowed.includes(action)) {
      invalid(`unknown action "${action}"; expected one of: ${allowed.join(', ')}`)
    }
    return action
  }

  const definitions = [
    {
      name: 'memory_search',
      description:
        'Find memories. action:"search" runs semantic/keyword search over stored memories (use it for past decisions, '
        + 'previous conversations and "what did we decide about X"); action:"recall" browses recent entries in one room '
        + '(`project`) by time — the deterministic way to answer "what have we been doing in room X". '
        + 'A memory card prints `#e4k2p`: that id is addressed exactly with memory_browse action:"entry" id:"e4k2p", '
        + 'no search involved. Every search result carries a similarity score; mode=keyword means the embedding backend '
        + 'was unavailable.',
      parameters: parameters({
        action: { type: 'string', enum: ['search', 'recall'], description: 'search = by meaning; recall = recent entries in a room, by time.' },
        query: { type: 'string', description: 'search only: what to look for, in natural language (required for search).' },
        project: { type: 'string', description: 'Room filter (recall defaults to the session project).' },
        topic: { type: 'string', description: 'Optional material-type filter (报错 / 决定 / 证据 …).' },
        since: { type: 'string', description: 'recall only: ISO date or date-time; only entries at or after it.' },
        n_results: { type: 'integer', minimum: 1, maximum: 50, description: 'Results to return (search default 5 max 20; recall default 10 max 50).' },
      }, ['action']),
      output: { schema: outputSchema, render },
      async execute(args, exec) {
        try {
          const action = requireAction(args, ['search', 'recall'])
          if (action === 'search') {
            const query = requireString(args, 'query', { max: 2_000 })
            const search = await service.search(query, {
              evidenceRanking: true,
              project: projectFor(args, exec) || null,
              topic: optionalString(args, 'topic') || null,
              n_results: optionalNumber(args, 'n_results', { min: 1, max: 20 }),
            })
            if (search.results.length === 0) {
              // A dead end is the most common failure the model hits, and "no results" alone
              // leaves it stuck: it either gives up or retries with the same words. Name the
              // two moves that actually work — widen the search, or look at what exists.
              const hint = search.mode === 'keyword'
                ? '（正在用关键字回退检索：向量模型不可用，措辞对不上就搜不到）'
                : ''
              return result(
                `No memories found for: "${query}"${hint}\n`
                + '可以试试：放宽关键词（少几个修饰词）；用 action:"recall" 按房间+时间看最近条目；'
                + '或者卡上有 #编号 时用 memory_browse action:"entry" id:"编号"。',
                { action, mode: search.mode, count: 0 },
              )
            }
            // Keep each source's best excerpt ahead of the supplements so all
            // top-ranked sources are visible before the tool's text limit.
            const supplements = search.results.flatMap(item => item.related_chunks ?? [])
            const readback = supplements.filter(item => item.source_excerpt === true)
            const additional = [...readback, ...supplements.filter(item => item.source_excerpt !== true)]
            const weak = [...search.results, ...additional].some(item => item.weak_match === true)
            const text = [
              `Found ${search.results.length} memories for "${query}" (${search.mode} search):`,
              ...(readback.length > 0
                ? ['Use excerpts that match the exact entity, role, and time period in the question. Treat earlier assistant estimates as estimates. If the requested fact is missing, state that before sharing related facts.']
                : []),
              ...(weak
                ? ['Weak matches are leads. Verify the text and date before using them. If evidence is insufficient, say so.']
                : []),
              '',
              ...search.results.map(formatMemory),
              ...(additional.length > 0
                ? ['Additional excerpts from the same sources:', ...additional.map(formatMemory)]
                : []),
            ].join('\n\n---\n\n')
            return result(truncate(text), { action, mode: search.mode, count: search.results.length, query })
          }
          const project = projectFor(args, exec, { defaultToSession: true }) || null
          const topic = optionalString(args, 'topic') || null
          const since = optionalString(args, 'since', { max: 40 }) || ''
          if (since.length > 0 && !Number.isFinite(Date.parse(since))) {
            invalid('"since" must be an ISO date or date-time, e.g. 2026-11-01 or 2026-11-01T09:00:00')
          }
          const recall = await service.recall({
            project,
            topic,
            since: since.length > 0 ? new Date(Date.parse(since)).toISOString() : '',
            n_results: optionalNumber(args, 'n_results', { min: 1, max: 50 }),
          })
          if (recall.results.length === 0) {
            return result(
              `No memories found for: ${[project, topic, since].filter(Boolean).join('/') || 'all'}\n`
              + '这个范围里没有记忆。用 memory_browse action:"taxonomy" 看看实际存在的房间与类型，'
              + '或去掉 project/topic/since 过滤再试。',
              { action, count: 0 },
            )
          }
          const label = [project, topic, since].filter(Boolean).join('/') || 'all rooms'
          const text = [
            `${recall.results.length} memories for ${label}:`,
            ...recall.results.map(formatMemory),
          ].join('\n\n---\n\n')
          return result(truncate(text), { action, count: recall.results.length, project, topic })
        } catch (error) {
          throw wrapError(error)
        }
      },
    },
    {
      name: 'memory_browse',
      description:
        'Navigate the archive without searching: action:"status" is the store overview (totals, storage, backend health, '
        + 'graph counts); "taxonomy" is the room → material-type → count tree; "rooms" lists rooms with their counts; '
        + '"topics" lists material types across rooms; "graph" is the palace graph of rooms and tunnels; '
        + '"tunnel" reads one shared material type across two rooms (topic + project_a + project_b); '
        + '"entry" reads one memory-card entry by its id (`#e4k2p`) — exact, no search; '
        + '"duplicate" checks whether content already exists before you write it (requires content). '
        + 'Start with status or taxonomy when you do not yet know which room to look in.',
      parameters: parameters({
        action: { type: 'string', enum: ['status', 'taxonomy', 'rooms', 'topics', 'graph', 'tunnel', 'entry', 'duplicate'], description: 'What to look at.' },
        id: { type: 'string', description: 'entry: the memory-card id printed as #e4k2p.' },
        project: { type: 'string', description: 'rooms/topics: optional room filter.' },
        topic: { type: 'string', description: 'tunnel: the shared material type to traverse.' },
        project_a: { type: 'string', description: 'tunnel: first room.' },
        project_b: { type: 'string', description: 'tunnel: second room.' },
        content: { type: 'string', description: 'duplicate: the content to check.' },
        threshold: { type: 'number', minimum: 0, maximum: 1, description: 'duplicate: similarity threshold (default 0.9).' },
        n_results: { type: 'integer', minimum: 1, maximum: 50, description: 'tunnel: results to return (default 10, max 50).' },
      }, ['action']),
      output: { schema: outputSchema, render },
      async execute(args) {
        try {
          const action = requireAction(args, ['status', 'taxonomy', 'rooms', 'topics', 'graph', 'tunnel', 'entry', 'duplicate'])
          if (action === 'entry') {
            const id = requireString(args, 'id', { max: 20 }).trim().replace(/^#/, '')
            const entry = await service.entryById(id)
            if (!entry) {
              return result(
                `没有编号为 ${id} 的条目。编号印在记忆卡上：\`[房间 · 12-11 15:20] #e4k2p 摘要\`，4–12 位小写字母数字。`,
                { action, count: 0 },
              )
            }
            const head = [
              `## 条目 #${entry.entry_id}`,
              '',
              `- 房间：${entry.project}`,
              `- 类型：${entry.topic}`,
              `- 时间：${entry.timestamp}`,
            ].join('\n')
            return result(truncate(`${head}\n\n---\n\n${entry.content}`), entry)
          }
          if (action === 'status') {
            const snapshot = await service.statusSnapshot()
            const lines = ['## Memory Status', '']
            if (snapshot.state !== 'ready') {
              lines.push(`- **Backend**: ${snapshot.state}${snapshot.error ? ` — ${snapshot.error}` : ''}`)
              if (snapshot.hint) lines.push(`- **Hint**: ${snapshot.hint}`)
              return result(lines.join('\n'), snapshot)
            }
            const stats = snapshot.stats
            const store = snapshot.store
            lines.push(
              `- **Total memories**: ${stats.total}`,
              `- **Storage**: ${stats.storageSizeKb} KB`,
              `- **Sessions**: ${stats.sessions}`,
              `- **Embedding backend**: ${snapshot.models.embedding}${store.embedding_error ? ` (${store.embedding_error})` : ''}`,
              `- **Keyword index**: ${snapshot.fts.enabled ? 'enabled' : 'disabled'}${snapshot.fts.trigram ? ' (trigram: Chinese substring search)' : ' (trigram unavailable: Chinese search degraded)'}`,
              `- **Default project**: ${snapshot.config.defaultProject || '(session project)'}`,
            )
            if (stats.oldest) lines.push(`- **Range**: ${stats.oldest} → ${stats.newest}`)
            const projects = Object.entries(stats.projects)
            if (projects.length > 0) {
              lines.push('', '### Rooms')
              for (const [name, count] of projects.sort((a, b) => b[1] - a[1])) lines.push(`- ${name}: ${count}`)
            }
            const knowledge = await service.knowledgeStats().catch(() => null)
            if (knowledge && knowledge.entityCount > 0) {
              lines.push('', '### Knowledge Graph', `- Entities: ${knowledge.entityCount}`, `- Facts: ${knowledge.tripleCount} (${knowledge.activeTriples} active)`)
            }
            const palace = await service.palace().catch(() => null)
            if (palace && palace.edges.length > 0) lines.push('', '### Palace Tunnels', `- ${palace.edges.length} tunnel(s) connect projects`)
            return result(lines.join('\n'), snapshot)
          }
          if (action === 'taxonomy') {
            const tree = await service.taxonomy()
            if (tree.length === 0) return result('No memories stored yet.', tree)
            const lines = ['## Taxonomy']
            for (const project of tree) {
              // `total` counts memories; a long memory occupies several rows. Say so once, at
              // the top of the tree, instead of letting the model read the number as row count.
              lines.push(project.total === undefined
                ? `- **${project.project}**`
                : `- **${project.project}** (${project.total} memories${project.chunks && project.chunks !== project.total ? `, ${project.chunks} chunks` : ''})`)
              for (const topic of project.topics) {
                const chunkNote = topic.chunks && topic.chunks !== topic.count ? ` (${topic.chunks} chunks)` : ''
                lines.push(`  - ${topic.topic}: ${topic.count}${chunkNote}`)
              }
            }
            return result(truncate(lines.join('\n')), tree)
          }
          if (action === 'rooms') {
            const tree = await service.taxonomy()
            if (tree.length === 0) return result('No rooms yet: no memories stored.', tree)
            const text = [...tree]
              .sort((a, b) => (b.total ?? 0) - (a.total ?? 0))
              .map(room => {
                const types = room.topics.map(topic => topic.topic).slice(0, 6).join(', ')
                return `- **${room.project}**: ${room.total ?? room.topics.reduce((sum, topic) => sum + topic.count, 0)} memories — 类型：${types || '（无）'}`
              })
              .join('\n')
            return result(`## Rooms\n\n${text}`, tree)
          }
          if (action === 'topics') {
            const topics = await service.rooms(optionalString(args, 'project') || undefined)
            if (topics.length === 0) return result('No material types yet for the selected scope.', topics)
            const text = topics.map(topic => `- **${topic.topic}**: ${topic.count} memories — rooms: ${topic.projects.join(', ')}`).join('\n')
            return result(`## Material types\n\n${text}`, topics)
          }
          if (action === 'graph') {
            const graph = await service.palace()
            if (graph.nodes.length === 0) return result('No rooms in the palace yet.', graph)
            const lines = ['## Palace Graph', '', '### Rooms']
            for (const node of [...graph.nodes].sort((a, b) => b.memoryCount - a.memoryCount)) {
              const topics = node.topics.length > 0 ? ` — 类型：${node.topics.join(', ')}` : ''
              lines.push(`- **${node.name}** (${node.memoryCount} memories)${topics}`)
            }
            lines.push('', '### Tunnels (shared material types)')
            if (graph.edges.length === 0) {
              lines.push('No tunnels yet: every material type is room-unique. Sharing a type across rooms creates a tunnel.')
            } else {
              for (const edge of [...graph.edges].sort((a, b) => b.strength - a.strength)) {
                lines.push(`- **${edge.projectA}** ↔ **${edge.projectB}** via "${edge.topic}" (${edge.strength} memories)`)
              }
            }
            return result(truncate(lines.join('\n'), MAX_GRAPH_TEXT), graph)
          }
          if (action === 'tunnel') {
            const topic = normalizeTopicLabel(requireString(args, 'topic'))
            const projectA = normalizeProjectLabel(requireString(args, 'project_a'))
            const projectB = normalizeProjectLabel(requireString(args, 'project_b'))
            const hits = await service.tunnel(topic, projectA, projectB, optionalNumber(args, 'n_results', { min: 1, max: 50 }))
            if (hits.length === 0) {
              // project/topic labels are normalised, so a typo silently becomes another name.
              return result(
                `No memories found in tunnel: ${projectA} ↔ ${projectB} via "${topic}".\n`
                + '先确认这三个名字确实存在：memory_browse action:"graph" 列出所有房间与隧道，'
                + 'action:"topics" 列出材料类型；标签会被规范化（小写、空格转连字符）。',
                { action, count: 0 },
              )
            }
            const text = [`## Tunnel: ${projectA} ↔ ${projectB} via "${topic}"`, '', ...hits.map(formatMemory)].join('\n\n---\n\n')
            return result(truncate(text), { action, count: hits.length, topic, projects: [projectA, projectB] })
          }
          const content = requireString(args, 'content', { max: 20_000 })
          const checked = await service.checkDuplicate(content, optionalNumber(args, 'threshold', { min: 0, max: 1 }))
          if (!checked.isDuplicate) return result('No duplicate found.', checked)
          if (checked.hashMatch) return result('Exact duplicate: identical content already exists.', checked)
          const match = checked.semanticMatch
          return result(`Similar memory found (${(match.similarity * 100).toFixed(1)}% match, ${match.project}/${match.topic}):\n${match.text}`, checked)
        } catch (error) {
          throw wrapError(error)
        }
      },
    },
    {
      name: 'memory_fact',
      description:
        'Read and write durable facts in the knowledge graph (subject → predicate → object, with validity spans). '
        + 'action:"add" records a fact when the user states a durable decision or dependency; "query" reads the facts '
        + 'about one entity (use it to re-read what you recorded, and pass at_time to see what was true then); '
        + '"invalidate" marks a fact no longer true by setting valid_to, never deleting history; "timeline" shows '
        + 'chronological fact history; "status" shows graph statistics. Common predicates: uses, depends_on, decided, '
        + 'created_by, replaces, implements. '
        + 'Record facts about THINGS (projects, components, dependencies, architectural decisions). Facts about the '
        + 'PERSON — name and how to address them, preferences and dislikes, boundaries, standing requests — belong to '
        + 'the active memory card (memory_card_remember), not here: this graph is for durable knowledge, and it has no '
        + 'decay, so a person-fact written here would never fade and would be duplicated there.',
      parameters: parameters({
        action: { type: 'string', enum: ['add', 'query', 'invalidate', 'timeline', 'status'], description: 'What to do with the knowledge graph.' },
        subject: { type: 'string', description: 'add/invalidate: subject entity, e.g. myapp or Alice.' },
        predicate: { type: 'string', description: 'add/invalidate: relationship, e.g. uses or depends_on.' },
        object: { type: 'string', description: 'add/invalidate: object entity, e.g. PostgreSQL or React.' },
        entity: { type: 'string', description: 'query/timeline: entity name (timeline may omit it for the global history).' },
        valid_from: { type: 'string', description: 'add: ISO date when the fact became true.' },
        valid_to: { type: 'string', description: 'add: ISO date when the fact stopped being true.' },
        at_time: { type: 'string', description: 'query: ISO date/time to read the facts as of that moment.' },
        ended: { type: 'string', description: 'invalidate: ISO date when the fact ended (default now).' },
        id: { type: 'integer', minimum: 1, description: 'invalidate: triple id (#123 from query/add); 多条同三元组时必填' },
        project: { type: 'string', description: 'Optional project context (add defaults to the session project; query filters by it).' },
      }, ['action']),
      output: { schema: outputSchema, render },
      async execute(args, exec) {
        try {
          const action = requireAction(args, ['add', 'query', 'invalidate', 'timeline', 'status'])
          if (action === 'add') {
            const subject = requireString(args, 'subject', { max: 300 })
            const predicate = requireString(args, 'predicate', { max: 200 })
            const object = requireString(args, 'object', { max: 300 })
            const added = await service.addTriple({
              subject, predicate, object,
              valid_from: optionalString(args, 'valid_from', { max: 64 }) || null,
              valid_to: optionalString(args, 'valid_to', { max: 64 }) || null,
              project: projectFor(args, exec, { defaultToSession: true }) || 'general',
            })
            const since = optionalString(args, 'valid_from', { max: 64 })
            return result(
              `Added fact: **${subject}** ${predicate} **${object}**${since ? ` (since ${since})` : ''} (#${added.id}, r${added.revision}).`,
              added,
            )
          }
          if (action === 'query') {
            const entity = requireString(args, 'entity', { max: 300 })
            const queried = await service.queryEntity(entity, {
              at_time: optionalString(args, 'at_time', { max: 64 }) || undefined,
              project: optionalString(args, 'project') || undefined,
            })
            if (!queried.entity) {
              // Entity names are exact. A miss usually means the caller guessed the label, so
              // point at the two actions that reveal the real ones.
              return result(
                `No entity found for "${entity}".\n`
                + '实体名需精确匹配（区分大小写）。用 memory_fact action:"status" 看实体总数与谓词分布，'
                + '或 action:"timeline" 浏览全部事实以找出正确名称。',
                queried,
              )
            }
            const facts = queried.facts
            if (facts.length === 0) {
              return result(
                `Entity ${queried.entity.name} has no matching facts${args.at_time ? ` at ${args.at_time}` : ''}.\n`
                + `${args.at_time ? '去掉 at_time 看看现在的有效事实，或' : ''}用 action:"timeline" 看这个实体的完整历史。`,
                queried,
              )
            }
            return result(truncate([`## ${queried.entity.name} (${queried.entity.type})`, '', formatFacts(facts)].join('\n')), queried)
          }
          if (action === 'invalidate') {
            const subject = requireString(args, 'subject', { max: 300 })
            const predicate = requireString(args, 'predicate', { max: 200 })
            const object = requireString(args, 'object', { max: 300 })
            let id
            if (args?.id !== undefined && args.id !== null && args.id !== '') {
              id = Number(args.id)
              if (!Number.isInteger(id) || id <= 0) invalid('"id" must be a positive integer')
            }
            const invalidated = await service.invalidateFact(
              subject, predicate, object,
              optionalString(args, 'ended', { max: 64 }) || new Date().toISOString(),
              id ?? null,
            )
            if (invalidated.status === 'not_found') {
              invalid(`no active fact found for ${subject} ${predicate} ${object}; use memory_fact action:"query" to inspect it`)
            }
            if (invalidated.status === 'ambiguous') {
              const candidates = (invalidated.ids ?? []).map(value => `#${value}`).join(', ')
              invalid(`multiple active facts match ${subject} ${predicate} ${object}: ${candidates}; pass "id" to choose one (#123)`)
            }
            return result(`Invalidated fact #${invalidated.id} (r${invalidated.revision}): ${subject} ${predicate} ${object}.`, invalidated)
          }
          if (action === 'timeline') {
            const entity = optionalString(args, 'entity', { max: 300 })
            const timeline = await service.timeline(entity || undefined)
            if (timeline.length === 0) return result(entity ? `No facts found for "${entity}".` : 'No facts recorded yet.', timeline)
            const text = timeline.map(fact => {
              const start = fact.valid_from || fact.created_at
              const end = fact.valid_to || 'present'
              return `- ${start} → ${end}: ${fact.subject} ${fact.predicate} ${fact.object} (${fact.project})`
            }).join('\n')
            return result(truncate(`## Timeline\n\n${text}`), timeline)
          }
          const stats = await service.knowledgeStats()
          const lines = ['## Knowledge Graph Status', '', `- **Entities**: ${stats.entityCount}`, `- **Facts**: ${stats.tripleCount} (${stats.activeTriples} active)`]
          const types = Object.entries(stats.entityTypes)
          if (types.length > 0) {
            lines.push('', '### Entity types')
            for (const [type, count] of types) lines.push(`- ${type}: ${count}`)
          }
          const predicates = Object.entries(stats.predicates)
          if (predicates.length > 0) {
            lines.push('', '### Top predicates')
            for (const [predicate, count] of predicates) lines.push(`- ${predicate}: ${count}`)
          }
          return result(lines.join('\n'), stats)
        } catch (error) {
          throw wrapError(error)
        }
      },
    },
    {
      name: 'memory_diary',
      description: 'Read the most recent diary entries for an agent, oldest first so the sequence reads chronologically.',
      parameters: parameters({
        agent_name: { type: 'string', description: 'Agent identity that owns the diary.' },
        last_n: { type: 'integer', minimum: 1, maximum: 100, description: 'Entries to return (default 10, max 100).' },
      }, ['agent_name']),
      output: { schema: outputSchema, render },
      async execute(args) {
        try {
          const agentName = requireString(args, 'agent_name', { max: 100 })
          const entries = await service.diaryRead({ agent_name: agentName, last_n: optionalNumber(args, 'last_n', { min: 1, max: 100 }) })
          if (entries.length === 0) return result(`No diary entries for ${agentName}.`, entries)
          const text = entries.map(entry => `### ${entry.timestamp}\n${entry.text}`).join('\n\n')
          return result(truncate(`## Diary — ${agentName}\n\n${text}`), entries)
        } catch (error) {
          throw wrapError(error)
        }
      },
    },
  ]

  return definitions
}

/**
 * Register every memory-palace tool on the composing context.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./service.mjs').MempalaceService} service
 */
export function applyTools(ctx, service) {
  for (const definition of createTools(service)) ctx.tools.register(definition)
}
