export function category(row) {
  return row.question_id.endsWith('_abs') ? 'abstention' : row.question_type
}

export function selectQuestions(rows, suite, id) {
  if (!Array.isArray(rows) || !rows.length ||
      rows.some(row => typeof row?.question_id !== 'string' || typeof row.question_type !== 'string') ||
      new Set(rows.map(row => row.question_id)).size !== rows.length) {
    throw new Error('dataset must contain unique question IDs and question types')
  }
  if (id) {
    const row = rows.find(row => row.question_id === id)
    if (!row) throw new Error(`unknown question: ${id}`)
    return [row]
  }
  if (suite === 'full') {
    if (rows.length !== 500) throw new Error('full requires the complete 500-question dataset')
    return rows
  }
  const groups = Map.groupBy([...rows].sort((a, b) => a.question_id.localeCompare(b.question_id)), category)
  const selection = []
  while (selection.length < Math.min(20, rows.length)) {
    for (const group of groups.values()) {
      if (group.length && selection.length < 20) selection.push(group.shift())
    }
  }
  return selection
}

export function historyFor(row) {
  const { haystack_session_ids: ids, haystack_dates: dates, haystack_sessions: sessions } = row
  if (!Array.isArray(ids) || !ids.length || ids.length !== dates?.length || ids.length !== sessions?.length) {
    throw new Error(`invalid history arrays: ${row.question_id}`)
  }
  return ids.map((id, index) => {
    const date = dates[index]
    const at = typeof date !== 'string' ? NaN
      : Date.parse(date.includes('T') ? date : date.replace(/\s*\([A-Za-z]+\)\s*/, ' ') + ' UTC')
    if (typeof id !== 'string' || !Number.isFinite(at) || !Array.isArray(sessions[index])) {
      throw new Error(`invalid history entry: ${row.question_id}/${index}`)
    }
    const turns = sessions[index].map(({ role, content }) => {
      if (!['user', 'assistant'].includes(role) || typeof content !== 'string') throw new Error('invalid history turn')
      return { role, content }
    })
    return { id, date, timestamp: new Date(at).toISOString(), turns }
  }).sort((a, b) => a.timestamp.localeCompare(b.timestamp))
}

export function historyChunks(session, length) {
  return session.turns.flatMap(({ role, content }, index) => {
    const chunks = []
    let offset = 0
    while (offset < content.length) {
      const prefix = `[${session.id} | ${session.date} | turn ${index + 1} | ${role} | part ${chunks.length + 1}] `
      if (prefix.length + 2 > length) throw new Error('history provenance exceeds chunk budget')
      let end = Math.min(content.length, offset + length - prefix.length)
      const last = content.charCodeAt(end - 1)
      if (end < content.length && last >= 0xd800 && last <= 0xdbff) end--
      chunks.push(prefix + content.slice(offset, end))
      offset = end
    }
    return chunks
  })
}
