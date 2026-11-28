import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { apply as registerFilesystemSkills } from '@deepseek-ai/dsh-skill-filesystem'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'novel-skill'
export const inject = ['skills', 'tools']

const skillsRoot = new URL('../skills/', import.meta.url)
const topics = ['trick', 'archive', 'manuscript'] as const

export function apply(ctx: Context): void {
  registerFilesystemSkills(ctx, {
    providerName: 'dsh-plugin-novel',
    includeDefaultRoots: false,
    watch: false,
    bundledSkillDir: fileURLToPath(skillsRoot),
  })
  ctx.tools.register(defineTool({
    name: 'novel_writing_reference',
    description: 'Load one bundled reference for the mystery-writing skill.',
    parameters: {
      topic: { type: 'string', required: true, enum: topics },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute({ topic }, { signal }) {
      const reference = new URL(`mystery-writing/references/${topic}.md`, skillsRoot)
      return { text: await readFile(reference, { encoding: 'utf8', signal }) }
    },
  }))
}
