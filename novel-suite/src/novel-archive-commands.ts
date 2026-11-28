import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandDefinition, CommandDefinitionId, CommandResult } from '@deepseek-ai/dsh-commands'
import { ZodError } from 'zod'
import type { ArchiveImpact, NovelArchive } from './novel-archive.ts'
import { Config, openNovelArchive } from './novel-archive-config.ts'
import { TrickId, type StoryCanonService } from './story-canon-def.ts'

export { Config }
export const name = 'novel-archive-commands'
export const inject = ['storyCanon']

const commandId = brandString<CommandDefinitionId>('@local/dsh-plugin-novel/novel-archive')
const delegatedPresets = new Set(['preset-novel-writer', 'preset-novel-auditor', 'preset-novel-reader'])

const help = [
  'Novel archive',
  '  scan [directory] — preview the manuscript files in proposed reading order',
  '  import [directory] — register the manuscript files',
  '  order ["chapter-id", ...] — confirm or change the complete chapter order',
  '  move <chapter-id> <manuscript/path> — update a moved chapter without losing links',
  '  chapters — list registered chapters and IDs',
  '  chapter <chapter-id> — show the scenes and linked evidence for a chapter',
  '  tricks — list the trick IDs and validation status',
  '  dossier <trick-id> — write a private Markdown dossier',
  '  pending — show outstanding evidence, author decisions, and stale audits',
  '  impact [manuscript/path] — find tricks that need rechecking',
  '  audit <trick-id> — check registered evidence and its order',
  '  put-trick <JSON> — save a complete authored trick card by ID',
  '  put-scene <JSON> — register a stable scene within a chapter',
  '  put-evidence <JSON> — register a planned or observed clue appearance',
  '  put-constraint <trick-id> <JSON> — save a checkable requirement',
  '  put-alternative <trick-id> <JSON> — record a competing explanation or author decision',
  '  templates — show example cards, scenes, evidence and constraints',
  '  adopt-canon <trick-id> — copy a legacy canon trick into the archive',
  '  backup <filename.json> — write a private portable archive',
  '  restore <filename.json> — restore a backup into an empty archive',
  '  share-prefix <chapter-id> [line] — write a reader copy ending at the given checkpoint',
  '  location — show the private archive directory',
].join('\n')

const templates = [
  'Replace the IDs and descriptions with your project data.',
  'put-trick {"id":"clock","title":"Fast clock","question":"Why did the witness see eight?","intendedSolution":"The clock was fast.","dependsOn":[],"constraints":[],"alternatives":[]}',
  'put-scene {"id":"clock-visit","chapterId":"CHAPTER-ID","title":"Clock visit","order":1,"startQuote":"Opening words of the scene"}',
  'put-evidence {"id":"clock-cue","clueId":"independent-time","sceneId":"clock-visit","purpose":"plant","quote":"An exact excerpt from the manuscript"}',
  'put-constraint clock {"id":"independent-source","statement":"The reader encounters an independent time reference before the reveal.","evidenceIds":["clock-cue"]}',
  'put-alternative clock {"id":"second-signal","explanation":"The witness heard a different bell.","evidenceIds":[],"decision":"open"}',
  'Omit quote to record planned evidence. The import operation creates a scene for each chapter already; the chapter command shows its ID.',
].join('\n')

function success(text: string): CommandResult {
  return { kind: 'success', text }
}

function argument(input: string, description: string): string {
  if (!input) throw new Error(`Expected ${description}.`)
  return input
}

function splitFirst(input: string): [string, string] {
  const separator = input.search(/\s/u)
  return separator === -1
    ? [input, '']
    : [input.slice(0, separator), input.slice(separator).trim()]
}

function json(input: string): unknown {
  try {
    return JSON.parse(input) as unknown
  } catch {
    throw new Error('Expected valid JSON.')
  }
}

function idList(input: string): string[] {
  const parsed = json(input)
  if (!Array.isArray(parsed) || !parsed.every((id): id is string => typeof id === 'string')) {
    throw new Error('Expected a JSON array of chapter IDs.')
  }
  return parsed
}

function linesOrEmpty(lines: string[], empty: string): string {
  return lines.length ? lines.join('\n') : empty
}

function commandError(error: unknown): string {
  if (error instanceof ZodError) {
    const fields = error.issues.map(issue => issue.path.join('.') || 'root')
    return `Invalid archive data at ${[...new Set(fields)].join(', ')}. Use /novel-archive templates for examples.`
  }
  if (error instanceof SyntaxError) return 'The archive file is not valid JSON.'
  return error instanceof Error ? error.message : 'Archive action failed.'
}

function reviewStatus(review: ArchiveImpact['evidence']): string {
  return review.audit ? `${review.status} (${review.audit.verdict})` : review.status
}

function trickStatus(item: ArchiveImpact): string {
  return `${item.trickId} · evidence ${reviewStatus(item.evidence)} · semantic ${reviewStatus(item.semantic)}`
}

async function adoptCanon(archive: NovelArchive, canon: StoryCanonService, id: string): Promise<CommandResult> {
  const trick = await canon.getTrick(TrickId(id), 'truth')
  if (trick === undefined) throw new Error(`Canon trick "${id}" was not found.`)
  await archive.putTrick({
    id: trick.id,
    title: trick.title,
    question: trick.surface,
    intendedSolution: trick.intendedSolution,
    dependsOn: [],
    constraints: trick.invariants.map((statement, index) => ({
      id: `legacy-constraint-${index + 1}`,
      statement,
      evidenceIds: [],
    })),
    alternatives: trick.fallbackAnswers.map(({ answer, countermeasure }, index) => ({
      id: `legacy-alternative-${index + 1}`,
      explanation: answer,
      evidenceIds: [],
      decision: 'open',
      ...(countermeasure.trim() ? { reason: countermeasure } : {}),
    })),
  }, { createOnly: true })
  return success(`Archived canon trick "${id}". Link its evidence and review its dependencies before auditing.`)
}

async function showChapter(archive: NovelArchive, chapterId: string): Promise<string> {
  const state = await archive.snapshot()
  const chapter = state.chapters.find(item => item.id === chapterId)
  if (chapter === undefined) throw new Error(`Chapter "${chapterId}" was not found.`)
  const scenes = state.scenes.filter(scene => scene.chapterId === chapterId).sort((a, b) => a.order - b.order)
  const lines = [`Chapter ${chapter.id} · ${chapter.path}`, `Registered fingerprint ${chapter.digest.slice(0, 12)}`]
  for (const scene of scenes) {
    const evidence = state.evidence.filter(item => item.sceneId === scene.id)
    lines.push(`Scene ${scene.id}`)
    for (const item of evidence) {
      lines.push(`  ${item.id} · clue ${item.clueId} · ${item.purpose} · ${item.quote === undefined ? 'planned' : 'quote registered'}`)
    }
    const evidenceIds = new Set(evidence.map(item => item.id))
    const affected = state.tricks.filter(trick => (
      trick.revealSceneId === scene.id || trick.constraints.some(constraint => constraint.evidenceIds.some(id => evidenceIds.has(id))) ||
      trick.alternatives.some(alternative => alternative.evidenceIds.some(id => evidenceIds.has(id)))
    ))
    if (affected.length) lines.push(`  Tricks ${affected.map(trick => trick.id).join(', ')}`)
  }
  if (!scenes.length) lines.push('No scenes are registered for this chapter.')
  return lines.join('\n')
}

async function showPending(archive: NovelArchive): Promise<string> {
  const [state, impact] = await Promise.all([archive.snapshot(), archive.impact()])
  const lines = state.evidence
    .filter(item => item.quote === undefined)
    .map(item => `Planned evidence ${item.id} · scene ${item.sceneId}`)
  for (const trick of state.tricks) {
    for (const constraint of trick.constraints) {
      if (!constraint.evidenceIds.length) lines.push(`Constraint awaiting evidence ${trick.id}/${constraint.id}`)
    }
    for (const alternative of trick.alternatives) {
      if (alternative.decision === 'open') lines.push(`Alternative awaiting a decision ${trick.id}/${alternative.id}`)
    }
  }
  for (const item of impact) {
    if ([item.evidence, item.semantic].some(review => review.status !== 'current' || review.audit?.verdict !== 'pass')) {
      lines.push(trickStatus(item))
    }
  }
  return linesOrEmpty(lines, 'No archive follow-up is pending.')
}

async function writeDossier(archive: NovelArchive, id: string): Promise<string> {
  const state = await archive.snapshot()
  const trick = state.tricks.find(item => item.id === id)
  if (trick === undefined) throw new Error(`Trick "${id}" was not found.`)
  const references = new Set([
    ...trick.constraints.flatMap(item => item.evidenceIds),
    ...trick.alternatives.flatMap(item => item.evidenceIds),
  ])
  const evidence = state.evidence.filter(item => references.has(item.id))
  const impact = (await archive.impact()).find(item => item.trickId === id)
  const lines = [
    `# ${trick.title}`, '', `ID ${trick.id}`, '',
    '## Question', '', trick.question, '', '## Intended solution', '', trick.intendedSolution, '',
    `Storyline ${trick.storyline ?? '—'}`,
    `Reveal scene ${trick.revealSceneId ?? '—'}`,
    `Depends on ${trick.dependsOn.join(', ') || '—'}`, '',
    '## Constraints', '',
    ...trick.constraints.map(item => `- ${item.id} · ${item.statement} · evidence ${item.evidenceIds.join(', ') || 'pending'}`), '',
    '## Alternative explanations', '',
    ...trick.alternatives.map(item => `- ${item.id} · ${item.decision} · ${item.explanation}${item.reason ? ` · ${item.reason}` : ''} · evidence ${item.evidenceIds.join(', ') || 'none'}`), '',
    '## Evidence', '',
  ]
  for (const item of evidence) {
    const scene = state.scenes.find(candidate => candidate.id === item.sceneId)
    const chapter = state.chapters.find(candidate => candidate.id === scene?.chapterId)
    lines.push(`- ${item.id} · ${item.purpose} · ${chapter?.path ?? 'unknown chapter'} · scene ${item.sceneId} · ${item.quote ?? 'planned'}`)
  }
  const audits = state.audits.filter(audit => audit.trickId === id).reverse()
  const status = impact?.latestAudit?.id === audits[0]?.id ? (impact?.status ?? 'unchecked') : 'archive advanced during export'
  lines.push('', '## Validation', '', `Status ${status}`, '')
  for (const audit of audits) {
    lines.push(`### ${audit.checkedAt} · ${audit.kind} · ${audit.verdict}`, '', `Revision ${audit.revision}`, '')
    for (const finding of audit.findings) {
      lines.push(`- ${finding.constraintId} · ${finding.status}${finding.evidenceId ? ` · ${finding.evidenceId}` : ''} · ${finding.detail}`)
    }
    lines.push('')
  }
  const label = id.replace(/[^a-zA-Z0-9_-]+/gu, '-').slice(0, 40)
  const identifier = createHash('sha256').update(id).digest('hex').slice(0, 12)
  const path = await archive.writeReportFile(`dossier-${label}-${identifier}-${randomUUID().slice(0, 8)}.md`, lines.join('\n') + '\n')
  return `Private dossier written to ${path}`
}

async function writeReaderCopy(archive: NovelArchive, input: string): Promise<string> {
  const [id, line] = splitFirst(input)
  const lineNumber = line === '' ? undefined : Number(line)
  if (lineNumber !== undefined && (!/^\d+$/u.test(line) || !Number.isSafeInteger(lineNumber) || lineNumber < 1)) {
    throw new Error('Use a positive whole line number or omit it to include the entire chapter.')
  }
  const prefix = await archive.readPrefix(argument(id, 'a chapter ID'), lineNumber)
  const path = await archive.writeReportFile(
    `reader-copy-${prefix.revision.slice(0, 12)}-${randomUUID().slice(0, 8)}.md`,
    prefix.text,
  )
  return `Reader copy written to ${path}`
}

async function runCommand(archive: NovelArchive, canon: StoryCanonService, input: string): Promise<CommandResult> {
  const [command, rest] = splitFirst(input.trim())
  switch (command) {
    case '':
    case 'help':
      return success(help)
    case 'templates':
      return success(templates)
    case 'scan': {
      const chapters = await archive.scanChapters(rest || undefined)
      return success(linesOrEmpty(chapters.map((chapter, index) => `${index + 1}. ${chapter.path}`), 'No manuscript files found.'))
    }
    case 'import': {
      const state = await archive.importChapters(rest || undefined)
      return success(`Registered ${state.chapters.length} chapters. Use /novel-archive chapters to review their order.`)
    }
    case 'order': {
      await archive.orderChapters(idList(rest))
      return success('Chapter order saved.')
    }
    case 'move': {
      const [chapterId, path] = splitFirst(rest)
      await archive.moveChapter(argument(chapterId, 'a chapter ID'), argument(path, 'a manuscript-relative file path'))
      return success(`Updated manuscript path for ${chapterId}.`)
    }
    case 'chapters': {
      const state = await archive.snapshot()
      const chapters = [...state.chapters].sort((a, b) => a.order - b.order)
      return success(linesOrEmpty(chapters.map((chapter, index) => `${index + 1}. ${chapter.id} · ${chapter.path}`), 'No chapters are registered.'))
    }
    case 'chapter':
      return success(await showChapter(archive, argument(rest, 'a chapter ID')))
    case 'tricks': {
      const impact = await archive.impact()
      return success(linesOrEmpty(impact.map(trickStatus), 'No tricks are archived.'))
    }
    case 'dossier':
      return success(await writeDossier(archive, argument(rest, 'a trick ID')))
    case 'pending':
      return success(await showPending(archive))
    case 'impact': {
      const impact = await archive.impact(rest ? [rest] : undefined)
      return success(linesOrEmpty(impact.map(item => `${trickStatus(item)} · ${item.paths.join(', ') || 'no manuscript references'}`), 'No archived tricks match.'))
    }
    case 'audit': {
      const trickId = argument(rest, 'a trick ID')
      const audit = await archive.audit(trickId)
      return success(`Evidence check for ${trickId} · ${audit.verdict}. Use /novel-archive dossier ${trickId} for the findings.`)
    }
    case 'put-trick':
      await archive.putTrick(json(rest))
      return success('Trick card saved.')
    case 'put-scene':
      await archive.putScene(json(rest))
      return success('Scene saved.')
    case 'put-evidence':
      await archive.putEvidence(json(rest))
      return success('Evidence saved.')
    case 'put-constraint': {
      const [id, payload] = splitFirst(rest)
      await archive.putConstraint(argument(id, 'a trick ID'), json(payload))
      return success('Constraint saved.')
    }
    case 'put-alternative': {
      const [id, payload] = splitFirst(rest)
      await archive.putAlternative(argument(id, 'a trick ID'), json(payload))
      return success('Alternative explanation saved.')
    }
    case 'adopt-canon':
      return adoptCanon(archive, canon, argument(rest, 'a canon trick ID'))
    case 'backup': {
      const path = await archive.exportBackupFile(argument(rest, 'a JSON filename'))
      return success(`Private archive backup written to ${path}`)
    }
    case 'restore':
      await archive.restoreBackupFile(argument(rest, 'a JSON filename'))
      return success('Archive restored.')
    case 'location':
      return success(`Place backups for restore in ${join(await archive.stateDirectory(), 'exports')}`)
    case 'share-prefix':
      return success(await writeReaderCopy(archive, rest))
    default:
      return { kind: 'error', text: 'Unknown archive action. Use /novel-archive help.' }
  }
}

export function apply(ctx: Context, config: Config): void {
  const archive = openNovelArchive(config)
  const canon = ctx.storyCanon
  const command: CommandDefinition = {
    definitionId: commandId,
    name: 'novel-archive',
    description: 'Manage manuscript chapters, trick dossiers, evidence and validation',
    input: { hint: 'help | scan | import | chapters | tricks | dossier | pending | impact | audit | backup | restore' },
    recordInput: false,
    async handler({ agent, rawInput }) {
      const { origin, agentPreset } = agent.session.header
      if (origin === 'subagent' || (agentPreset !== undefined && delegatedPresets.has(agentPreset))) {
        return { kind: 'error', text: 'The novel archive command is available in the author session.' }
      }
      try {
        return await runCommand(archive, canon, rawInput)
      } catch (error) {
        return { kind: 'error', text: commandError(error) }
      }
    },
  }
  ctx.inject(['commands'], commandCtx => {
    commandCtx.commands.register(command)
  })
}
