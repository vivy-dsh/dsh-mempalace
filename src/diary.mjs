/** 日记日期格式与去重（日报用）。集中在这里，internal 写入/读取共用同一套规则。 */
export const DIARY_DATE = /^\d{4}-\d{2}-\d{2}$/

/** 把一天的内容装成带 [YYYY-MM-DD] 前缀的日记正文；空内容返回空串。 */
export function diaryEntryForDate(date, entry) {
  const text = String(entry ?? '').trim()
  if (!DIARY_DATE.test(String(date ?? '')) || text === '') return ''
  return '[' + date + '] ' + text.slice(0, 4000)
}

/** 这条日记是不是 date 那天的（按前缀判断，不解析时间戳）。 */
export function isDiaryForDate(text, date) {
  return typeof text === 'string' && DIARY_DATE.test(String(date ?? '')) && text.startsWith('[' + date + '] ')
}

/** 从最近条目里取这一天的第一条；用于「同一天只写一条」的幂等判断。 */
export function pickDiaryForDate(entries, date) {
  if (!Array.isArray(entries)) return null
  return entries.find(item => isDiaryForDate(item?.text, date)) ?? null
}
