import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { parseEnv } from 'node:util'

const ref = 'OPENDESIGN_API_KEY'

function readOptional(file) {
  try { return readFileSync(file, 'utf8') }
  catch (error) { if (error.code !== 'ENOENT') throw error; return '' }
}

export function readOpenDesign({ root, home = join(root, '.artifacts', 'dsh-home'), env = process.env }) {
  const require = createRequire(join(root, 'deepseek-harness/packages/credentials/credentials-local/package.json'))
  const { parseDocument } = require('yaml')
  const config = parseDocument(readOptional(join(home, 'profiles/superagent-local/cordis.patch.yml')))
  const source = config.toJS()?.find?.(row => row?.id === 'llm-pi-ai')?.config?.providers?.opendesign
  if (config.errors.length || source?.apiKeyEnv !== ref || !Array.isArray(source.models) || !source.models[0]?.id) {
    throw new Error('OpenDesign provider is missing or invalid in superagent-local')
  }
  const endpoint = new URL(source.baseURL)
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('OpenDesign requires a credential-free HTTPS provider URL')
  }
  const usable = value => typeof value === 'string' ? value.trim() || undefined : undefined
  let key = usable(env[ref])
  if (!key) {
    const credentials = parseDocument(readOptional(join(home, '.credentials.yaml')))
    if (credentials.errors.length) throw new Error('OpenDesign credential store could not be parsed')
    key = usable(credentials.getIn(['refs', ref])) ?? usable(credentials.get(ref))
      ?? usable(parseEnv(readOptional(join(root, '.env')))[ref])
      ?? usable(parseEnv(readOptional(join(home, '.env')))[ref])
  }
  if (!key) throw new Error('OpenDesign key is missing from the environment and source credential store')
  const route = Object.fromEntries(['displayName', 'apiKeyEnv', 'api', 'baseURL', 'retryPolicy', 'models', 'compat']
    .filter(field => source[field] !== undefined).map(field => [field, source[field]]))
  route.retryPolicy = { ...route.retryPolicy, mode: 'normal', maxRetries: 100 }
  const patch = JSON.stringify({
    insert: [{ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { opendesign: route } } }],
  })
  return { provider: 'opendesign', model: source.models[0].id, models: source.models.map(model => model.id),
    providerConfig: route, patch: `- ${patch}\n`, env: { [ref]: key } }
}
