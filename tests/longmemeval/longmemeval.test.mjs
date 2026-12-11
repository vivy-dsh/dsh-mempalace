import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { historyFor, selectQuestions } from './dataset.mjs'
import { readOpenDesign } from './opendesign.mjs'
import { runtimePatch } from './runtime.mjs'
import { importHistory } from './memory.mjs'
import { chunkText } from '../../src/store/chunk.mjs'

const example = {
  question_id: 'one', question_type: 'multi-session', question: 'What was it?',
  question_date: '2023/05/27 (Sat) 11:00', answer: 'SECRET', answer_session_ids: ['earlier'],
  haystack_session_ids: ['later', 'earlier'],
  haystack_dates: ['2023/05/26 (Fri) 11:00', '2023/05/25 (Thu) 11:00'],
  haystack_sessions: [[{ role: 'assistant', content: 'later' }], [{ role: 'user', content: 'earlier', has_answer: true }]],
}

test('periodic archive text keeps distinct IDs and avoids repeated store chunks within an archive', async () => {
  const archived = []
  const services = {
    palace: { async archiveCommit({ items }) {
      for (const item of items) {
        assert.equal(chunkText(item.content).length, 1)
        archived.push(item)
      }
      return { results: items.map(() => ({ state: 'archived' })) }
    } },
    card: { async action() {}, async drainArchives() {}, archiveOutStatus: () => ({}) },
  }
  const old = {
    id: 'older', date: '2026-01-01', timestamp: '2026-01-01T00:00:00.000Z',
    turns: [{ role: 'user', content: 'repeated text 😀 '.repeat(400) }],
  }
  await importHistory(services, 'subject_fixture', [old, { ...old, id: 'newer' }], () => {})
  assert.ok(archived.length > 1)
  assert.equal(new Set(archived.map(item => item.archive_id)).size, archived.length)
  assert.ok(archived.every(item => item.content.startsWith('[older | ')))
  assert.equal(archived.map(item => item.content.replace(/^\[[^\]]+\] /, '')).join(''), old.turns[0].content)
})

test('follow-up search is opt-in and applies only to the core memory benchmark', () => {
  assert.doesNotMatch(runtimePatch(true), /each fact needed/)
  assert.match(runtimePatch(true, { followupSearch: true }), /at most four memory_search calls/)
  assert.equal(runtimePatch(false, { followupSearch: true }), runtimePatch(false))
})

test('OpenDesign loads only its provider and keeps the stored key out of the patch', () => {
  const base = resolve('.artifacts/eval')
  mkdirSync(base, { recursive: true })
  const home = mkdtempSync(join(base, 'provider-test-'))
  const profile = join(home, 'profiles', 'superagent-local')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'cordis.patch.yml'), `
- id: llm-pi-ai
  config:
    providers:
      opendesign:
        apiKeyEnv: OPENDESIGN_API_KEY
        api: openai-responses
        baseURL: https://example.invalid/v1
        retryPolicy: { mode: normal, maxRetries: 3, backoff: { maxDelayMs: 15000 } }
        models: [{ id: test-model }]
      unrelated: { apiKey: unrelated-fixture }
`)
  writeFileSync(join(home, '.credentials.yaml'), 'version: 2\nrefs:\n  OPENDESIGN_API_KEY: stored-fixture\n  OTHER_KEY: other-fixture\n')
  const route = readOpenDesign({ root: resolve('.'), home, env: {} })
  assert.equal(route.model, 'test-model')
  assert.deepEqual(route.env, { OPENDESIGN_API_KEY: 'stored-fixture' })
  assert.doesNotMatch(route.patch, /stored-fixture|other-fixture|unrelated-fixture/)
  assert.equal(route.providerConfig.apiKeyEnv, 'OPENDESIGN_API_KEY')
  assert.doesNotMatch(JSON.stringify(route.providerConfig), /stored-fixture|other-fixture|unrelated-fixture/)
  assert.match(route.patch, /openai-responses/)
  const provider = JSON.parse(route.patch.trim().slice(2)).insert[0].config.providers.opendesign
  assert.deepEqual(provider.retryPolicy, { mode: 'normal', maxRetries: 100, backoff: { maxDelayMs: 15000 } })
})

test('history keeps session dates and roles while excluding evaluator labels', () => {
  const history = historyFor(example)
  assert.deepEqual(history.map(session => session.id), ['earlier', 'later'])
  assert.deepEqual(history[0].turns, [{ role: 'user', content: 'earlier' }])
  assert.ok(!JSON.stringify(history).includes('SECRET'))
})

test('pilot is deterministic and includes a refusal category', () => {
  const questions = [example, { ...example, question_id: 'z_abs' }]
  assert.deepEqual(selectQuestions(questions, 'pilot').map(row => row.question_id), ['one', 'z_abs'])
  assert.deepEqual(selectQuestions(questions, 'pilot', 'z_abs').map(row => row.question_id), ['z_abs'])
  assert.throws(() => selectQuestions(questions, 'pilot', 'unknown'), /unknown/)
})

test('score consumes official labels and leaves keyword fallbacks visible', () => {
  const base = resolve('.artifacts/eval')
  mkdirSync(base, { recursive: true })
  const run = mkdtempSync(join(base, 'score-test-'))
  const dataset = join(run, 'dataset.json')
  const evaluator = join(run, 'fixture-evaluator.mjs')
  const raw = JSON.stringify([example, { ...example, question_id: 'two' }])
  writeFileSync(dataset, raw)
  writeFileSync(join(run, 'manifest.json'), JSON.stringify({
    datasetSha256: createHash('sha256').update(raw).digest('hex'), variants: ['core'],
  }))
  const row = { question_id: 'one', variant: 'core', category: 'multi-session', hypothesis: 'answer' }
  writeFileSync(join(run, 'results.jsonl'),
    [row, { ...row, question_id: 'two', keywordFallback: true }].map(item => JSON.stringify(item)).join('\n'))
  writeFileSync(evaluator, `
    import assert from 'node:assert/strict'
    import { readFileSync, writeFileSync } from 'node:fs'
    const [, , judge, input] = process.argv
    const rows = readFileSync(input, 'utf8').trim().split('\\n').map(JSON.parse)
    assert.deepEqual(rows, [{ question_id: 'one', hypothesis: 'answer' }])
    writeFileSync(input + '.eval-results-' + judge, JSON.stringify({
      ...rows[0], autoeval_label: { model: judge, label: true },
    }))
  `)
  const output = execFileSync(process.execPath, [
    'scripts/eval/longmemeval.mjs', 'score', '--run', run, '--dataset', dataset,
    '--evaluator', evaluator, '--python', process.execPath,
  ], { encoding: 'utf8', env: { ...process.env, OPENAI_API_KEY: 'local-fixture' } }).trim()
  assert.match(readFileSync(join(output, 'report.md'), 'utf8'), /总计 \| 2 \| 2 \| 1 \| 1\/1 \(100\.0%\) \| 0 \| 1 \| 0/)
})
