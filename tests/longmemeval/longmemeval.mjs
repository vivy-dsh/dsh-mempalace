import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { category, historyFor, selectQuestions } from './dataset.mjs'
import { importHistory, memoryServices, memoryTools } from './memory.mjs'
import { answer, proxyEnvironment, runtimePatch } from './runtime.mjs'
import { readOpenDesign } from './opendesign.mjs'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const digest = data => createHash('sha256').update(data).digest('hex')
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const readLines = path => readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
const append = (path, row) => appendFileSync(path, JSON.stringify(row) + '\n')
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const subject = () => `subject_${randomUUID()}`

function report(dir, rows, marks = new Map()) {
  const lines = ['# LongMemEval', '', '| 配置 | 类别 | 计划 | 已回答 | 已评分 | 正确 | 证据命中 | 关键词回退 | 失败 |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |']
  for (const [variant, batch] of Map.groupBy(rows, row => row.variant)) {
    const groups = new Map([['总计', batch], ...Map.groupBy(batch, row => row.category)])
    for (const [label, group] of groups) {
      const scored = group.map(row => marks.get(`${variant}/${row.question_id}`)).filter(mark => typeof mark === 'boolean')
      const correct = scored.filter(Boolean).length
      const score = scored.length ? `${correct}/${scored.length} (${(100 * correct / scored.length).toFixed(1)}%)` : '—'
      lines.push(`| ${variant} | ${label} | ${group.length} | ${group.filter(row => row.hypothesis).length} | ${scored.length} | ${score} | ${group.filter(row => row.evidenceHit).length} | ${group.filter(row => row.keywordFallback).length} | ${group.filter(row => row.error).length} |`)
    }
  }
  writeFileSync(join(dir, 'report.md'), lines.join('\n') + '\n')
}

async function smoke(dir, followupSearch) {
  const home = join(dir, 'smoke-home')
  mkdirSync(join(home, 'memory'), { recursive: true })
  save(join(home, 'memory', 'config.json'), { memoryCard: { maxChars: 1800 } })
  const subjectId = subject()
  const services = memoryServices(home, subjectId)
  try {
    await services.palace.ready()
    const fact = 'The lighthouse passphrase is amber narwhal.'
    const tools = new Map(memoryTools(services).map(tool => [tool.name, tool]))
    const recall = query => tools.get('memory_card_recall').execute({ query })
    const search = query => tools.get('memory_search').execute({ action: 'search', query })
    assert.doesNotMatch(JSON.stringify(await recall('amber narwhal')), /lighthouse passphrase/)
    await services.card.action('add', { scope: 'local', text: fact })
    assert.match(JSON.stringify(await recall('amber narwhal')), /lighthouse passphrase/)
    // Compact an over-budget active card through the normal service action.
    for (let index = 0; index < 5; index++) {
      await services.card.action('add', {
        scope: 'local', importance: 90, text: `Filler ${index}. ${'The weather stayed unexpectedly warm. '.repeat(14)}`,
      })
    }
    await services.card.action('compact', { targetRatio: 0.2 })
    await services.card.drainArchives()
    const archive = services.card.archiveOutStatus()
    assert.ok(archive.receipts > 0, `missing archive receipt: ${JSON.stringify(archive)}`)
    assert.doesNotMatch(JSON.stringify(await recall('amber narwhal')), /lighthouse passphrase/)
    const result = await search('amber narwhal')
    assert.match(JSON.stringify(result), /lighthouse passphrase/)
    await importHistory(services, subjectId, [
      { id: 'older', date: '2023-05-25', timestamp: '2023-05-25T00:00:00.000Z', turns: [{ role: 'assistant', content: 'The observatory key is jade comet.' }] },
      { id: 'newer', date: '2023-05-26', timestamp: '2023-05-26T00:00:00.000Z', turns: [{ role: 'user', content: 'The door code is silver tern.' }] },
    ], item => append(join(dir, 'smoke-import.jsonl'), item))
    assert.match(JSON.stringify(await search('jade comet')), /observatory key/)
    assert.match(JSON.stringify(await recall('silver tern')), /door code/)
    save(join(dir, 'smoke.json'), { archive: services.card.archiveOutStatus(), recall: result })
  } finally {
    await services.close()
  }
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push(body)
    const toolCall = requests.length === 1
    const content = toolCall
      ? { type: 'tool_use', id: 'call_recall', name: 'memory_card_recall', input: { query: 'silver tern' } }
      : { type: 'text', text: 'silver tern' }
    const events = [
      { type: 'message_start', message: { id: `msg_${requests.length}`, model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: content },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: toolCall ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
  await new Promise((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready))
  try {
    const trace = join(dir, 'smoke-events.jsonl')
    const reply = await answer({
      root, home, subjectId, core: true, followupSearch, prompt: 'What is the door code?',
      fixtureURL: `http://127.0.0.1:${server.address().port}`,
      onEvent: event => append(trace, event),
    })
    assert.equal(reply, 'silver tern')
    assert.deepEqual(requests[0].tools.map(tool => tool.name).sort(), ['memory_card_recall', 'memory_search'])
    if (followupSearch) assert.match(JSON.stringify(requests[0]), /at most four memory_search calls/)
    assert.match(JSON.stringify(requests[1].messages), /The door code is silver tern/)
    assert.doesNotMatch(JSON.stringify(requests[0].messages), /The door code is silver tern/)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

async function run(options) {
  const { suite = 'pilot', dataset, question, variant, provider = 'opendesign', proxy, 'followup-search': followupSearch = false } = options
  if (!['smoke', 'pilot', 'full'].includes(suite)) throw new Error('suite must be smoke, pilot or full')
  if (variant && !['core', 'no-memory', 'oracle'].includes(variant)) throw new Error('invalid variant')
  if (!['opendesign', 'deepseek-official'].includes(provider)) throw new Error('unsupported provider')
  proxyEnvironment(proxy)
  if (suite !== 'smoke' && (!dataset || (provider === 'deepseek-official' && !process.env.DEEPSEEK_API_KEY))) {
    throw new Error('run requires --dataset and the selected provider credentials')
  }
  const dir = join(root, '.artifacts', 'eval', randomUUID())
  mkdirSync(dir, { recursive: true })
  console.log(dir)
  if (suite === 'smoke') return smoke(dir, followupSearch)
  const source = readFileSync(dataset)
  const route = provider === 'opendesign' ? readOpenDesign({ root }) : undefined
  const model = options.model ?? route?.model ?? 'deepseek-v4-flash'
  const questions = selectQuestions(JSON.parse(source), suite, question)
  const variants = variant ? [variant] : suite === 'full' ? ['core', 'no-memory'] : ['core', 'no-memory', 'oracle']
  save(join(dir, 'manifest.json'), {
    suite, provider, model, variants, proxyEnabled: Boolean(proxy), datasetSha256: digest(source), questions: questions.map(row => row.question_id),
    patches: Object.fromEntries(variants.map(mode => [mode, digest(runtimePatch(mode === 'core', { followupSearch }) + (route?.patch ?? ''))])),
    ...(followupSearch ? { followupSearch } : {}),
    embedding: 'local:Xenova/all-MiniLM-L6-v2:384',
  })
  const results = []
  for (const mode of variants) {
    const output = join(dir, mode)
    mkdirSync(output)
    for (const [index, row] of questions.entries()) {
      const home = join(output, String(index + 1))
      mkdirSync(home)
      const subjectId = subject()
      const start = Date.now()
      const result = { question_id: row.question_id, variant: mode, category: category(row), attempt: home }
      let stage = 'import'
      try {
        if (mode === 'core') {
          const memory = memoryServices(home, subjectId)
          try {
            await memory.palace.ready()
            const probe = await memory.palace.probeEmbedding()
            if (!probe.ok) throw new Error(`embedding model unavailable: ${probe.error ?? 'probe failed'}`)
            await importHistory(memory, subjectId, historyFor(row), item => append(join(home, 'import.jsonl'), item))
            await memory.palace.reindex()
            const snapshot = await memory.palace.statusSnapshot()
            if (snapshot.missing_in_active_space > 0) throw new Error('archive index has missing vectors')
          } finally {
            await memory.close()
          }
        }
        stage = 'answer'
        const evidence = mode === 'oracle' ? historyFor(row).filter(session => row.answer_session_ids.includes(session.id)) : []
        const prompt = [
          ...evidence.map(session => historyChunksForPrompt(session)),
          `Question date: ${row.question_date}\nQuestion: ${row.question}`,
        ].join('\n\n')
        const usage = {}
        result.hypothesis = await answer({ root, home, subjectId, model, route, proxy, prompt, followupSearch, core: mode === 'core', onEvent(event) {
          append(join(home, 'events.jsonl'), event)
          if (event.type === 'tool/result') {
            const data = JSON.stringify(event.data)
            result.evidenceHit ||= row.answer_session_ids.some(id => data.includes(`[${id} | `))
            result.keywordFallback ||= /"mode":"keyword"|\(keyword search\)|关键字回退检索/.test(data)
          }
          if (event.type === 'assistant/message') {
            for (const [key, value] of Object.entries(event.data.usage ?? {})) {
              if (Number.isFinite(value)) usage[key] = (usage[key] ?? 0) + value
            }
          }
        } })
        result.usage = usage
        append(join(output, 'hypotheses.jsonl'), { question_id: row.question_id, hypothesis: result.hypothesis })
      } catch (error) {
        result.error = { stage, message: error.message }
      }
      result.elapsedMs = Date.now() - start
      append(join(dir, 'results.jsonl'), result)
      results.push(result)
      console.log(`${mode} ${index + 1}/${questions.length} ${row.question_id} ${result.error?.stage ?? (result.keywordFallback ? 'keyword fallback' : 'answered')}`)
    }
  }
  report(dir, results)
  if (results.some(row => row.error || row.keywordFallback)) process.exitCode = 1
}

function historyChunksForPrompt(session) {
  return `Historical session ${session.date}\n${session.turns.map(turn => `${turn.role}: ${turn.content}`).join('\n')}`
}

const rubricLoader = `
import ast, json, sys
with open(sys.argv[1], encoding='utf-8') as stream:
    tree = ast.parse(stream.read(), sys.argv[1])
functions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'get_anscheck_prompt']
assert len(functions) == 1, 'expected one official rubric function'
scope = {}
exec(compile(ast.Module(body=functions, type_ignores=[]), sys.argv[1], 'exec'), scope)
rubric = scope['get_anscheck_prompt']
with open(sys.argv[2], encoding='utf-8') as stream:
    reference = {row['question_id']: row for row in json.load(stream)}
with open(sys.argv[3], encoding='utf-8') as stream:
    for line in stream:
        row = json.loads(line)
        qid = row['question_id']
        item = reference[qid]
        prompt = rubric(item['question_type'], item['question'], item['answer'], row['hypothesis'], abstention=qid.endswith('_abs'))
        print(json.dumps({'question_id': qid, 'prompt': prompt}))
`

async function scoreWithOpenDesign({ route, model, python, evaluator, dataset, input, output, proxy }) {
  const prompts = spawnSync(python, ['-c', rubricLoader, resolve(evaluator), resolve(dataset), input], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60_000, env: { ...process.env, PYTHONUTF8: '1' },
  })
  if (prompts.error || prompts.status !== 0) throw new Error('could not load the official LongMemEval rubric')
  const grades = []
  for (const [index, row] of prompts.stdout.trim().split(/\r?\n/).entries()) {
    const item = JSON.parse(row)
    const home = join(dirname(output), `judge-${basename(input, '.jsonl')}-${index + 1}`)
    mkdirSync(home)
    const reply = await answer({ root, home, subjectId: subject(), route, model, proxy,
      core: false, prompt: item.prompt, onEvent: () => {} })
    const label = /^(yes|no)[.!]?$/i.exec(reply.trim())
    if (!label) throw new Error(`OpenDesign judge returned an invalid label for ${item.question_id}`)
    const grade = { question_id: item.question_id, autoeval_label: { model, label: label[1].toLowerCase() === 'yes' } }
    append(output, grade)
    grades.push(grade)
  }
  return grades
}

async function score({ run: runPath, dataset, evaluator, python = 'python', judge = 'gpt-4o', 'judge-model': judgeModel, proxy }) {
  if (!runPath || !dataset || !evaluator) throw new Error('score requires --run, --dataset and --evaluator')
  if (!['gpt-4o', 'gpt-4o-mini', 'opendesign'].includes(judge)) throw new Error('unsupported judge')
  const proxyEnv = proxyEnvironment(proxy)
  const route = judge === 'opendesign' ? readOpenDesign({ root }) : undefined
  if (!route && !process.env.OPENAI_API_KEY) throw new Error('official judge requires OPENAI_API_KEY')
  if (judgeModel && !route) throw new Error('--judge-model applies to the OpenDesign judge')
  const dir = resolve(runPath)
  const manifest = readJson(join(dir, 'manifest.json'))
  const model = route ? (judgeModel ?? route.models.find(id => id !== manifest.model) ?? route.model) : judge
  if (route && !route.models.includes(model)) throw new Error('judge model is missing from the OpenDesign provider config')
  if (manifest.datasetSha256 !== digest(readFileSync(dataset))) throw new Error('dataset differs from run')
  const attempts = readLines(join(dir, 'results.jsonl'))
  if (!attempts.some(row => row.hypothesis && !row.keywordFallback)) throw new Error('run has no eligible answers to score')
  const scoreDir = join(dir, `score-${randomUUID()}`)
  mkdirSync(scoreDir)
  save(join(scoreDir, 'manifest.json'), { judge, model, protocol: route ? 'official-rubric-custom-judge' : 'official-script', evaluatorSha256: digest(readFileSync(evaluator)) })
  const marks = new Map()
  try {
    for (const mode of manifest.variants) {
      const attempted = attempts.filter(row => row.variant === mode && row.hypothesis && !row.keywordFallback)
      if (!attempted.length) continue
      const input = join(scoreDir, `${mode}.jsonl`)
      for (const { question_id, hypothesis } of attempted) append(input, { question_id, hypothesis })
      const script = resolve(evaluator)
      let grades
      if (route) {
        grades = await scoreWithOpenDesign({ route, model, python, evaluator, dataset, input, proxy,
          output: join(scoreDir, `${mode}.grades.jsonl`) })
      } else {
        const result = spawnSync(python, [script, judge, input, resolve(dataset)], {
          cwd: dirname(script), stdio: ['ignore', 'ignore', 'inherit'], timeout: 60 * 60 * 1000,
          env: { ...process.env, ...proxyEnv, PYTHONUTF8: '1' },
        })
        if (result.error || result.status !== 0) throw new Error(`judge failed for ${mode}: ${result.error?.message ?? result.status}`)
        for (const suffix of ['.log', `.eval-results-${judge}`]) {
          try { grades = readLines(input + suffix); break }
          catch (error) { if (error.code !== 'ENOENT') throw error }
        }
      }
      const expected = new Set(attempted.map(row => row.question_id))
      for (const row of grades ?? []) {
        if (!expected.delete(row.question_id) || typeof row.autoeval_label?.label !== 'boolean') throw new Error('invalid judge output')
        marks.set(`${mode}/${row.question_id}`, row.autoeval_label.label)
      }
      if (expected.size) throw new Error(`missing ${expected.size} judge labels for ${mode}`)
    }
  } finally {
    report(scoreDir, attempts, marks)
    appendFileSync(join(scoreDir, 'report.md'), `\nJudge ${judge} / ${model}\n`)
    console.log(scoreDir)
  }
}

const [command, ...args] = process.argv.slice(2)
const help = 'node scripts/eval/longmemeval.mjs run --suite smoke|pilot|full [--dataset file] [--question id] [--variant core|no-memory|oracle] [--followup-search] [--provider opendesign|deepseek-official] [--proxy URL]\n'
  + 'node scripts/eval/longmemeval.mjs score --run folder --dataset file --evaluator path/to/evaluate_qa.py [--judge gpt-4o|gpt-4o-mini|opendesign] [--judge-model model] [--proxy URL]'
try {
  if (!command || command === '--help') console.log(help)
  else {
    const options = Object.fromEntries(
      (command === 'run' ? ['suite', 'dataset', 'question', 'variant', 'model', 'provider', 'proxy'] : ['run', 'dataset', 'evaluator', 'python', 'judge', 'judge-model', 'proxy'])
        .map(key => [key, { type: 'string' }]),
    )
    if (command === 'run') options['followup-search'] = { type: 'boolean' }
    const { values } = parseArgs({ args, options })
    if (command === 'run') await run(values)
    else if (command === 'score') await score(values)
    else throw new Error(help)
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
