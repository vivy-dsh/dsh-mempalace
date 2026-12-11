import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createMemoryService } from '../../../../plugins/memory/src/service.mjs'
import { createCardTools } from '../../../../plugins/memory/src/tools.mjs'
import { MempalaceService } from '../../../../plugins/dsh-mempalace/src/service.mjs'
import { createTools } from '../../../../plugins/dsh-mempalace/src/tools.mjs'
import { resolveConfig } from '../../../../plugins/dsh-mempalace/src/config.mjs'
import { ARCHIVE_SCHEMA_VERSION, archiveDigest } from '../../../../plugins/_shared/archive-contract.mjs'
import { historyChunks } from './dataset.mjs'

export const toolNames = ['memory_card_recall', 'memory_search']
const palaceConfig = resolveConfig()

export function memoryServices(home, subjectId, logger = console) {
  const subject = () => subjectId
  const palace = new MempalaceService({ home, stateDir: join(home, 'mempalace'), config: palaceConfig, subject, logger })
  const card = createMemoryService({
    stateDir: join(home, 'memory'), subject,
    archiveSend: (path, body) => path === '/archive' ? palace.archiveCommit(body) : palace.archiveStatus(body.archive_ids),
  })
  return { card, palace, close: async () => {
    try { await card.dispose() } finally { await palace.dispose() }
  } }
}

export function memoryTools({ card, palace }) {
  return [...createCardTools(card), ...createTools(palace)].filter(tool => toolNames.includes(tool.name))
}

export async function importHistory(services, subjectId, history, onImport) {
  const { card, palace } = services
  const recent = history.at(-1)
  const envelope = { schema_version: ARCHIVE_SCHEMA_VERSION, subject_id: subjectId }
  for (const [index, session] of history.slice(0, -1).entries()) {
    const meta = {
      project: 'longmemeval', topic: 'conversation', session_id: session.id,
      timestamp: session.timestamp, importance: 60, revision: 1,
      provenance: { source: 'manual', at: session.timestamp, externalId: `session:${session.id}` },
    }
    // One independently identified source span per store chunk keeps repeated text
    // and its provenance intact without colliding inside an archive item.
    const items = historyChunks(session, palaceConfig.chunkSize).map((content, part) => {
      const key = createHash('sha256').update(`${index}:${session.id}:${part}`).digest('hex').slice(0, 24)
      const item = { archive_id: `arch_${key}_r1`, content, meta }
      return { ...item, digest: archiveDigest({ ...envelope, ...item }) }
    })
    for (let offset = 0; offset < items.length; offset += 50) {
      const { results } = await palace.archiveCommit({ ...envelope, items: items.slice(offset, offset + 50) })
      for (const result of results) {
        if (!['archived', 'duplicate'].includes(result.state)) throw new Error(`archive rejected: ${result.code ?? result.state}`)
        onImport({ store: 'mempalace', sessionId: session.id, date: session.date, receipt: result.receipt })
      }
    }
  }
  for (const text of historyChunks(recent, 380)) {
    await card.action('add', { text, scope: 'local' })
    onImport({ store: 'actmem', sessionId: recent.id, date: recent.date, text })
  }
  await card.drainArchives()
  const archive = card.archiveOutStatus()
  if (archive.pending || archive.conflicts || archive.invalid) throw new Error('ActMem archive outbox did not settle')
}
