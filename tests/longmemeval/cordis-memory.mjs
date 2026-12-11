import { memoryServices, memoryTools } from './memory.mjs'

export const name = 'diva-eval-memory'
export const inject = ['tools']

export function apply(ctx) {
  const services = memoryServices(process.env.DSH_HOME, process.env.DSH_SUBJECT_ID, ctx.logger)
  let warming
  for (const tool of memoryTools(services)) {
    ctx.tools.register(tool.name !== 'memory_search' ? tool : {
      ...tool,
      async execute(args, execution) {
        warming ??= services.palace.probeEmbedding().catch(() => null)
        await warming
        return tool.execute(args, execution)
      },
    })
  }
  ctx.effect(() => services.close)
}
