import { registerComponentInternal } from '../../_shared/ipc.mjs'
import { diaryEntryForDate, pickDiaryForDate } from './diary.mjs'

/**
 * Loopback-only intake used by ActMem to hand over archived memory bodies.
 * Kept separate from the panel API so the archive has exactly one write entry point.
 */
export function registerMempalaceInternal(ctx, home, service) {
  return registerComponentInternal(ctx, { home, name: 'mempalace', handle: async ({ method, path, body }) => {
    if (method === 'POST' && path === '/archive') return service.archiveCommit(body)
    if (method === 'POST' && path === '/archive/status') return service.archiveStatus(body?.archive_ids)
    if (method === 'POST' && path === '/knowledge/commit') return service.knowledgeCommit(body)
    if (method === 'POST' && path === '/knowledge/status') return service.knowledgeStatus(body)
    if (method === 'POST' && path === '/knowledge/rollback') return service.knowledgeRollback(body)
    /* 日报写入：按 agent + 日期幂等；entry 正文统一加 [YYYY-MM-DD] 前缀，读取/去重都靠它。 */
    if (method === 'POST' && path === '/diary/write') {
      const agentName = String(body?.agent_name ?? 'daily').trim() || 'daily'
      const date = String(body?.date ?? '').trim()
      const entry = String(body?.entry ?? '').trim()
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Object.assign(new Error('date must be YYYY-MM-DD'), { code: 'MEMPALACE_INVALID_DATE' })
      if (entry === '') throw Object.assign(new Error('diary entry is empty'), { code: 'MEMPALACE_DIARY_EMPTY' })
      const existing = await service.diaryRead({ agent_name: agentName, last_n: 100 })
      const duplicate = pickDiaryForDate(existing, date)
      if (duplicate !== null) return { ok: true, skipped: true, entry: duplicate }
      const written = await service.diaryWrite({
        agent_name: agentName,
        project: 'diary-' + agentName.toLowerCase().replace(/\s+/g, '_'),
        topic: 'daily',
        entry: diaryEntryForDate(date, entry),
      })
      return { ok: true, skipped: false, entry: written }
    }
    if (method === 'POST' && path === '/diary/read') {
      const agentName = String(body?.agent_name ?? 'daily').trim() || 'daily'
      const date = typeof body?.date === 'string' ? body.date.trim() : ''
      const entries = await service.diaryRead({ agent_name: agentName, last_n: 100 })
      const filtered = /^\d{4}-\d{2}-\d{2}$/.test(date)
        ? entries.filter(item => pickDiaryForDate([item], date) !== null)
        : entries
      return { ok: true, entries: filtered }
    }
    throw new Error('Unknown mempalace component operation')
  } })
}
