import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { Config, openNovelArchive } from './novel-archive-config.ts'

export { Config }
export const name = 'novel-archive-tools'
export const inject = ['tools', 'systemPrompt']

const trickId = { type: 'string', required: true, description: 'Stable id of an archived trick.' } as const
const result = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { data: { type: 'json', required: true } },
  },
  render: (_args: unknown, value: { data: unknown }) => [{
    type: 'text' as const,
    text: JSON.stringify(value.data, null, 2),
  }],
} as const

const jsonValue = z.json()
function resultData(value: unknown) {
  return { data: jsonValue.parse(JSON.parse(JSON.stringify(value))) }
}

function requireLead(exec: ToolRunContext): void {
  exec.signal.throwIfAborted()
  if (exec.agent === undefined || exec.agent.session.header.origin === 'subagent') {
    throw new ToolArgsError(['The detailed archive is available from the author session only.'])
  }
}

export function apply(ctx: Context, config: Config): void {
  const archive = openNovelArchive(config)

  const inspect = defineTool({
    name: 'novel_archive_inspect',
    description: 'Read an author-only trick dossier and its linked published or planned evidence. Never forward the dossier to a blind reader.',
    parameters: { trickId },
    output: result,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      requireLead(exec)
      const snapshot = await archive.snapshot()
      const trick = snapshot.tricks.find(candidate => candidate.id === args.trickId)
      if (trick === undefined) throw new ToolArgsError([`Unknown trick '${args.trickId}'.`])
      const evidenceIds = new Set([
        ...trick.constraints.flatMap(constraint => constraint.evidenceIds),
        ...trick.alternatives.flatMap(alternative => alternative.evidenceIds),
      ])
      const evidence = snapshot.evidence.filter(item => evidenceIds.has(item.id))
      const sceneIds = new Set([trick.revealSceneId, ...evidence.map(item => item.sceneId)])
      const scenes = snapshot.scenes.filter(scene => sceneIds.has(scene.id))
      const chapterIds = new Set(scenes.map(scene => scene.chapterId))
      return resultData({ trick, evidence, scenes, chapters: snapshot.chapters.filter(chapter => chapterIds.has(chapter.id)) })
    },
  })
  ctx.tools.register(inspect)

  ctx.systemPrompt.section({
    name: 'novel-archive-workflows',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    text: ({ agent, scope }) => {
      if (agent?.session.header.origin === 'subagent' || ctx.tools.get(inspect.name, scope) !== inspect) return ''
      return [
        'Novel archive workflows',
        'For an early trick test, ask the logic auditor for counterexamples, then run novel_blind_solve_outline with the author-approved reader-visible outline. Keep the solution out of that outline. Present alternate explanations and proposed constraints for the author to record with /novel-archive.',
        'For draft protection, inspect the archive or run novel_archive_recheck on the changed paths. Distinguish exact evidence checks from semantic support. Use novel_blind_read for a fixed reading cutoff and record semantic findings against the revision returned by novel_archive_verify.',
      ].join('\n')
    },
  })

  ctx.tools.register(defineTool({
    name: 'novel_archive_verify',
    description: 'Run and record exact-evidence and disclosure-order checks for an archived trick. A match confirms presence and timing. Use a semantic review to assess whether the passage supports the inference.',
    parameters: { trickId },
    output: result,
    async execute(args, exec) {
      requireLead(exec)
      return resultData(await archive.audit(args.trickId))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'novel_archive_impact',
    description: 'Identify archived tricks and prior reviews affected by changed manuscript files.',
    parameters: {
      paths: { type: 'array', items: { type: 'string' }, description: 'Optional project-relative file paths to check.' },
    },
    output: result,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      requireLead(exec)
      return resultData(await archive.impact(args.paths))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'novel_archive_recheck',
    description: 'Run exact-evidence checks for impacted tricks with missing or stale checks. Each successful check is recorded. Repeat for the remaining work, then review semantic findings separately.',
    parameters: {
      paths: { type: 'array', items: { type: 'string' }, description: 'Optional project-relative file paths to scope the check.' },
      limit: { type: 'integer', description: 'Maximum tricks per call, 1 to 20. Defaults to 8.' },
    },
    output: result,
    async execute(args, exec) {
      requireLead(exec)
      const limit = args.limit ?? 8
      if (limit < 1 || limit > 20) throw new ToolArgsError(['limit must be between 1 and 20.'])
      const impact = await archive.impact(args.paths)
      const pending = impact.filter(item => item.evidence.status !== 'current')
      const checks = []
      const errors = []
      for (const item of pending.slice(0, limit)) {
        exec.signal.throwIfAborted()
        try {
          checks.push(await archive.audit(item.trickId))
        } catch (error) {
          errors.push({ trickId: item.trickId, message: error instanceof Error ? error.message : String(error) })
        }
      }
      const semanticReviewNeeded = impact.filter(item => item.semantic.status !== 'current').map(item => item.trickId)
      return resultData({ checks, errors, remaining: Math.max(0, pending.length - limit), semanticReviewNeeded })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'novel_archive_record_review',
    description: 'Save a semantic review against the exact revision returned by novel_archive_verify. Review each constraint using the cited manuscript evidence. The archive rejects stale revisions.',
    parameters: {
      trickId,
      revision: { type: 'string', required: true, description: 'Revision previously returned by novel_archive_verify.' },
      findings: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            constraintId: { type: 'string', required: true },
            evidenceId: { type: 'string' },
            status: { type: 'string', required: true, enum: ['supported', 'contradicted', 'insufficient'] },
            detail: { type: 'string', required: true, description: 'Explain the judgment using the manuscript evidence.' },
          },
        },
      },
    },
    output: result,
    async execute(args, exec) {
      requireLead(exec)
      const snapshot = await archive.snapshot()
      const trick = snapshot.tricks.find(candidate => candidate.id === args.trickId)
      if (trick === undefined) throw new ToolArgsError([`Unknown trick '${args.trickId}'.`])
      const checked = new Set(args.findings.map(finding => finding.constraintId))
      if (checked.size === 0 || trick.constraints.some(constraint => !checked.has(constraint.id))) {
        throw new ToolArgsError(['Supply at least one finding for every constraint.'])
      }
      const verdict = args.findings.some(finding => finding.status === 'contradicted') ? 'fail'
        : args.findings.some(finding => finding.status === 'insufficient') ? 'insufficient' : 'pass'
      return resultData(await archive.recordAudit({
        trickId: args.trickId,
        revision: args.revision,
        verdict,
        findings: args.findings,
      }))
    },
  }))
}
