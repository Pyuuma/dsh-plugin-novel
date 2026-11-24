/**
 * Model-facing role dispatch for the mystery-writing suite: one
 * `novel_dispatch_<role>` tool per configured role, started on a fixed agent
 * preset with an auto-assembled context pack. This is the suite's constrained
 * alternative to the stock `subagent` delegation tool — the preset, the model
 * route, and the ledger digest are instance configuration, not model choices.
 *
 * Two dispatch modes coexist, with distinct tool descriptions and reporting
 * instructions:
 *
 * - `background` (writer/editor-style roles): `delivery: 'parent'`; the tool
 *   returns `{ kind: 'activation', name }` immediately and the runtime delivers
 *   the child's completion notice to the parent as a later turn. No
 *   `outputSchema` is requested.
 * - `sync` (audit roles): `delivery: 'caller'` plus the role's audit
 *   `outputSchema` (`audit-schemas.ts`); the tool awaits `activation.result`,
 *   maps a non-`completed` stop reason to an `isError` tool failure with a
 *   stable code, and formats the validated structured verdict as the tool
 *   result so the lead can loop deterministically.
 *
 * Truth isolation follows the story-canon contract: the packed digest reads
 * clues/characters/chapters through the instance's `ledgerView` (`public` by
 * default), and trick truth-side fields beyond the mandated `invariants`
 * injection are gated the same way.
 *
 * @module @local/dsh-plugin-novel/novel-dispatch
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ObjectJsonSchema, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { SubagentError, assertSubagentMaxDepth } from '@deepseek-ai/dsh-subagent'
import type { SubagentActivation, SubagentProvider, SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import { auditOutputSchema } from './audit-schemas.ts'
import type {
  CanonView,
  ChapterPublicView,
  ChapterRecord,
  CharacterPublicView,
  CharacterRecord,
  CluePublicView,
  ClueRecord,
  NovelPhaseRecord,
  StoryCanonService,
  TimelineEventRecord,
  TrickRecord,
} from './story-canon-def.ts'

export const name = 'novel-dispatch'
export const inject = ['tools', 'subagents', 'storyCanon', 'systemPrompt']

/** Default character budget for the packed story-canon digest. */
const DEFAULT_CONTEXT_PACK_LIMIT = 12000

/** A dispatch role doubles as the tool-name suffix and the audit-schema key, so it stays a slug. */
const ROLE_NAME_RE = /^[a-z][a-z0-9_]*$/

/** Per-record character cap of one digest line; keeps one wide record from consuming the whole budget. */
const DIGEST_LINE_MAX = 600

/** Characters reserved for the truncation note so a cut section can always report what it dropped. */
const DIGEST_NOTE_RESERVE = 64

/** Shown in place of the digest when nothing fits the budget. */
const DIGEST_OMITTED_NOTE = '(story-canon digest omitted: context-pack budget exhausted)'

/** Config: one fixed-role dispatch instance; mount one plugin line per role. */
export interface Config {
  /** Dispatch role id (e.g. `writer`, `logic_audit`); names the tool `novel_dispatch_<role>` and selects the sync audit schema. */
  role: string
  /** Registered `ctx.subagents` provider the child starts on (e.g. `spawn`). */
  provider: string
  /** Agent preset fixed for every child of this instance; owns persona and tool composition. */
  preset: string
  /** `background` returns the activation immediately; `sync` blocks for the structured audit verdict. */
  mode: 'background' | 'sync'
  /** Model-facing tool name; defaults to `novel_dispatch_<role>`. Each mounted instance needs a distinct name. */
  toolName?: string
  /**
   * Child Agent options override (provider, model, reasoningEffort, maxTokens); requires provider
   * `agentOptions` support. `undefined` is part of the declared type because the Schemastery default
   * preserves omission under `exactOptionalPropertyTypes`.
   */
  agentOptions?: AgentOptions | undefined
  /** Delegation-depth cap passed to every child; requires provider `depthLimit` support. Defaults to 1. */
  maxDepth?: number
  /** Ledger view packed into the child prompt. `truth` is for audit-facing instances; defaults to `public`. */
  ledgerView?: 'public' | 'truth'
  /** Character budget for the packed story-canon digest; the digest is trimmed before it can exceed it. Defaults to 12000. */
  contextPackLimit?: number
}

export const Config: z<Config> = z.object({
  role: z.string().min(1).required(),
  provider: z.string().min(1).required(),
  preset: z.string().min(1).required(),
  mode: z.union([z.const('background' as const), z.const('sync' as const)]).required(),
  toolName: z.string().min(1),
  // Prevent Schemastery from materializing omitted agentOptions as `{}`.
  agentOptions: (z.object({
    provider: z.string(),
    model: z.string(),
    reasoningEffort: z.string().min(1) as z<ReasoningEffortId | undefined>,
    maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  }) as z<AgentOptions | undefined>).default(undefined),
  maxDepth: z.natural().max(Number.MAX_SAFE_INTEGER).default(1),
  ledgerView: z.union([z.const('public' as const), z.const('truth' as const)]).default('public'),
  contextPackLimit: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_CONTEXT_PACK_LIMIT),
})

/** Everything one mounted dispatch tool needs at execute time. */
interface ToolEnvironment {
  /** Owning context, for the logger. */
  readonly ctx: Context
  /** The story-canon ledger the context pack reads. */
  readonly canon: StoryCanonService
  /** The subagent runtime the child starts on. */
  readonly subagents: SubagentRuntime
  /** Dispatch role id. */
  readonly role: string
  /** Model-facing tool name. */
  readonly toolName: string
  /** Fixed child agent preset id. */
  readonly preset: string
  /** Dispatch mode. */
  readonly mode: 'background' | 'sync'
  /** Ledger view the pack serves. */
  readonly view: CanonView
  /** Context-pack digest budget in characters. */
  readonly limit: number
  /** Child agent options override, when configured. */
  readonly agentOptions: AgentOptions | undefined
  /** Configured delegation-depth cap, resolved against the volatile host setting at each delegation. */
  readonly maxDepth: number | undefined
  /** Provider name children start on. */
  readonly provider: string
}

/** Model-supplied dispatch arguments. */
interface DispatchArgs {
  /** The complete task for the role. */
  readonly task: string
  /** Novel-project-relative chapter file this dispatch targets. */
  readonly chapter_path?: string
  /** Extra emphasis folded into the pack. */
  readonly focus?: string
}

/** One visible dispatch tool's entry in the shared discipline roster. */
interface DispatchToolMeta {
  readonly toolName: string
  readonly mode: 'background' | 'sync'
  readonly role: string
}

/** One digest section's rendered record lines. */
interface DigestSection {
  readonly title: string
  lines: string[]
}

/** Context-pack inputs, as resolved from the tool arguments. */
interface ContextPackRequest {
  readonly role: string
  readonly preset: string
  readonly view: CanonView
  readonly task: string
  readonly focus?: string
  readonly chapterPath?: string
  readonly limit: number
  readonly reporting: string
}

/** The sync tool's canonical result, after the child's verdict settled. */
interface VerdictResult {
  readonly kind: 'verdict'
  readonly name: string
  readonly structured: JsonValue
  readonly text: string
}

/** Definitions of every mounted dispatch tool across compositions; the discipline section reads it per scope. */
const dispatchTools = new Map<ToolDefinition, DispatchToolMeta>()

/**
 * Code-unit name comparison — locale-independent, so the roster order is identical on every machine.
 * @param a - first name.
 * @param b - second name.
 * @returns negative/zero/positive per comparison.
 */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Render one thrown value for a log line.
 * @param error - the caught value.
 * @returns its message, or its string form for non-error throws.
 */
function renderThrowable(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Extract the child's final assistant text from its output blocks.
 * @param output - the child's final assistant output.
 * @returns the text blocks joined with blank lines; empty when the child produced none.
 */
function assistantText(output: readonly ContentBlock[]): string {
  return output.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n')
}

/**
 * Render an id list for a digest line.
 * @param ids - the record ids to list.
 * @returns a comma-joined list, or `(none)`.
 */
function idList(ids: readonly string[]): string {
  return ids.length > 0 ? ids.join(',') : '(none)'
}

/**
 * Collapse whitespace and cap one digest line. A single wide record must not consume the whole pack budget.
 * @param text - the composed record line.
 * @returns the clipped line, with an ellipsis when capped.
 */
function clip(text: string): string {
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length <= DIGEST_LINE_MAX ? single : `${single.slice(0, DIGEST_LINE_MAX)}…`
}

/**
 * Extract the digest relevance tokens from the dispatch text: ASCII words and
 * CJK runs of two or more characters. Tokens only reorder the digest; a record
 * is never hidden for being irrelevant.
 * @param text - task, focus, and chapter path joined.
 * @returns the distinct lowercase tokens.
 */
function digestTokens(text: string): string[] {
  const lower = text.toLowerCase()
  const matches = [
    ...lower.matchAll(/[a-z0-9][a-z0-9_-]+/g),
    ...lower.matchAll(/[一-鿿]{2,}/g), // CJK unified ideographs U+4E00–U+9FFF, run length 2+
  ]
  return [...new Set(matches.map(match => match[0]).filter((token): token is string => token !== undefined))]
}

/**
 * Count how many task tokens a record's text mentions.
 * @param recordText - the record's title and surface text.
 * @param tokens - the dispatch tokens.
 * @returns the number of distinct tokens present.
 */
function relevance(recordText: string, tokens: readonly string[]): number {
  const haystack = recordText.toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (haystack.includes(token)) score++
  }
  return score
}

/**
 * Order records by task relevance, most relevant first; equal scores keep their ledger order.
 * @param records - the ledger records.
 * @param textOf - the record text relevance reads.
 * @param tokens - the dispatch tokens.
 * @returns the reordered records.
 */
function byRelevance<T>(records: readonly T[], textOf: (record: T) => string, tokens: readonly string[]): T[] {
  return records
    .map((record, index) => ({ record, index, score: relevance(textOf(record), tokens) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(entry => entry.record)
}

/**
 * Render the phase global as one digest line.
 * @param phase - the current phase record.
 * @returns the phase line.
 */
function phaseLine(phase: NovelPhaseRecord): string {
  const checklist = phase.checklist.map(item => `[${item.done ? 'x' : ' '}] ${item.item}`).join('; ')
  return `current=${phase.current}; checklist: ${checklist.length > 0 ? checklist : '(empty)'}`
}

/**
 * Render trick dossiers. Public fields and `invariants` are always included —
 * the trick contract reserves invariant injection to the context pack; the
 * remaining truth-side fields appear only under the truth view.
 * @param tricks - the trick dossiers, read through the truth view.
 * @param truthSide - whether the instance's ledger view includes truth fields.
 * @param tokens - the dispatch tokens.
 * @returns one clipped line per trick.
 */
function trickDigestLines(tricks: readonly TrickRecord[], truthSide: boolean, tokens: readonly string[]): string[] {
  return byRelevance(tricks, trick => `${trick.title} ${trick.surface}`, tokens)
    .map(trick => clip([
      `${trick.id} ${trick.title} [${trick.status}]`,
      `surface: ${trick.surface}`,
      `links: clues=${idList(trick.clueLinks)} tricks=${idList(trick.trickLinks)}`,
      ...(truthSide ? [`intended solution: ${trick.intendedSolution}`] : []),
      ...(truthSide && trick.fallbackAnswers.length > 0
        ? [`fallbacks: ${trick.fallbackAnswers.map(fallback => `${fallback.answer} -> ${fallback.countermeasure}`).join('; ')}`]
        : []),
      ...(trick.invariants.length > 0 ? [`invariants: ${trick.invariants.join('; ')}`] : []),
    ].join(' | ')))
}

/**
 * Render clues; the truth-side note appears only when the record carries it.
 * @param clues - the clues in the instance's view.
 * @param tokens - the dispatch tokens.
 * @returns one clipped line per clue.
 */
function clueDigestLines(clues: readonly (ClueRecord | CluePublicView)[], tokens: readonly string[]): string[] {
  return byRelevance(clues, clue => `${clue.title} ${clue.surface}`, tokens)
    .map(clue => clip([
      `${clue.id} ${clue.title} [${clue.status}/${clue.fairPlay}${clue.isRedHerring ? '/red-herring' : ''}]`,
      `planted=${idList(clue.plantedIn)} echoed=${idList(clue.echoedIn)} resolved=${clue.resolvedIn ?? '(none)'} deps=${idList(clue.dependsOn)}`,
      `surface: ${clue.surface}`,
      ...('truth' in clue ? [`truth: ${clue.truth}`] : []),
    ].join(' | ')))
}

/**
 * Render chapter records with their file paths, in ledger order.
 * @param chapters - the chapters in the instance's view.
 * @returns one clipped line per chapter.
 */
function chapterDigestLines(chapters: readonly (ChapterRecord | ChapterPublicView)[]): string[] {
  return chapters.map(chapter => clip([
    `${chapter.id} ${chapter.path} [${chapter.status}] ${chapter.wordCount} words`,
    `summary: ${chapter.summary}`,
    ...('auditVerdicts' in chapter && chapter.auditVerdicts.length > 0
      ? [`audits: ${chapter.auditVerdicts.map(verdict => `${verdict.auditor}=${verdict.verdict} (${verdict.findings.join('; ')})`).join('; ')}`]
      : []),
  ].join(' | ')))
}

/**
 * Render character records; the secret note appears only when the record carries it.
 * @param characters - the characters in the instance's view.
 * @returns one clipped line per character.
 */
function characterDigestLines(characters: readonly (CharacterRecord | CharacterPublicView)[]): string[] {
  return characters.map(character => clip([
    `${character.id} ${character.aliases.join('/')}`,
    `public: ${character.publicInfo}`,
    ...('secrets' in character ? [`secret: ${character.secrets}`] : []),
    `voice: ${character.voice}`,
  ].join(' | ')))
}

/**
 * Render timeline events, in ledger order.
 * @param events - the timeline events.
 * @returns one clipped line per event.
 */
function timelineDigestLines(events: readonly TimelineEventRecord[]): string[] {
  return events.map(event => clip([
    `${event.id} ${event.time}: ${event.event}`,
    `involves=${idList(event.involves)} sources=${idList(event.sources)}`
      + (event.contradicts === undefined ? '' : ` contradicts=${idList(event.contradicts)}`),
  ].join(' | ')))
}

/**
 * Render the digest sections within the budget. Each record line is admitted
 * whole; when a line or a whole section no longer fits, the section and every
 * later section are named in a truncation note instead of being cut silently.
 * @param sections - the digest sections in priority order.
 * @param budget - the character budget for the whole digest.
 * @returns the rendered digest, or the omission note when nothing fits.
 */
function renderDigest(sections: readonly DigestSection[], budget: number): string {
  if (budget <= 0) return DIGEST_OMITTED_NOTE
  const parts: string[] = []
  let used = 0
  const skipped: string[] = []
  for (const section of sections) {
    const header = `## ${section.title}`
    if (used + header.length + 1 + DIGEST_NOTE_RESERVE > budget) {
      skipped.push(section.title)
      continue
    }
    const kept: string[] = []
    let sectionUsed = used + header.length + 1
    let stop = false
    for (const line of section.lines) {
      const cost = line.length + 1
      if (sectionUsed + cost + DIGEST_NOTE_RESERVE > budget) {
        stop = true
        break
      }
      kept.push(line)
      sectionUsed += cost
    }
    const omitted = section.lines.length - kept.length
    const note = omitted > 0 ? `\n(+${omitted} more records omitted at the context-pack limit)` : ''
    parts.push(`${header}\n${kept.join('\n')}${note}`)
    used = sectionUsed + note.length
    if (stop) skipped.push(section.title)
  }
  if (parts.length === 0) return DIGEST_OMITTED_NOTE
  const body = parts.join('\n')
  return skipped.length > 0 ? `${body}\n(digest truncated; fully or partially omitted: ${skipped.join(', ')})` : body
}

/**
 * Read the ledger and render the story-canon digest within the budget.
 * Sections render in priority order: phase, tricks, clues, chapters,
 * characters, timeline; tricks and clues are relevance-ordered against the
 * dispatch text, the rest keep ledger order.
 * @param canon - the story-canon ledger.
 * @param request - the resolved dispatch request.
 * @param budget - the character budget for the digest.
 * @returns the rendered digest.
 */
async function buildCanonDigest(canon: StoryCanonService, request: ContextPackRequest, budget: number): Promise<string> {
  const tokens = digestTokens([request.task, request.focus ?? '', request.chapterPath ?? ''].join('\n'))
  const [phase, tricks, clues, chapters, characters, timeline] = await Promise.all([
    canon.getPhase(),
    // Trick dossiers are read through the truth view on purpose: the trick
    // contract reserves invariant injection to the context pack ("the lead
    // injects them into writer context packs instead of exposing the table").
    // trickDigestLines projects each record — public fields and invariants
    // always, the remaining truth fields only under the truth view.
    canon.listTricks('truth'),
    canon.listClues(request.view),
    canon.listChapters(request.view),
    canon.listCharacters(request.view),
    canon.listTimelineEvents(),
  ])
  const sections: DigestSection[] = [
    { title: 'Writing phase', lines: [phaseLine(phase)] },
    { title: 'Trick dossiers', lines: trickDigestLines(tricks, request.view === 'truth', tokens) },
    { title: 'Clues', lines: clueDigestLines(clues, tokens) },
    { title: 'Chapters', lines: chapterDigestLines(chapters) },
    { title: 'Characters', lines: characterDigestLines(characters) },
    { title: 'Timeline', lines: timelineDigestLines(timeline) },
  ]
  // An empty table is information ("nothing recorded yet"), distinct from a
  // section dropped at the budget, so it renders instead of disappearing.
  for (const section of sections) {
    if (section.lines.length === 0) section.lines.push('(no records yet)')
  }
  return renderDigest(sections, budget)
}

/**
 * Assemble the child's self-contained prompt: the dispatch header, the task,
 * the optional target file and focus, the story-canon digest, and the
 * mode-specific reporting instructions. The digest gets whatever the
 * `contextPackLimit` leaves after the fixed sections, so the task text is
 * never truncated or dropped in favor of ledger content.
 * @param canon - the story-canon ledger.
 * @param request - the resolved dispatch request.
 * @returns the complete child prompt text.
 */
async function buildContextPack(canon: StoryCanonService, request: ContextPackRequest): Promise<string> {
  const header = `You are dispatched as the novel-writing ${request.role} role (agent preset ${request.preset}). `
    + 'This prompt is self-contained: you do not see the lead conversation, so everything you need is in this message or in the files it names.'
  const taskSection = `# Task\n${request.task}`
  const chapterSection = request.chapterPath === undefined ? undefined : `# Target file\n`
    + `The chapter file for this dispatch is ${request.chapterPath}, relative to the novel project directory. `
    + 'Read it yourself with your file tools; it is not included here.'
  const focusSection = request.focus === undefined ? undefined : `# Focus\n${request.focus}`
  const reportingSection = `# Reporting\n${request.reporting}`
  const prefix = [
    header,
    taskSection,
    ...(chapterSection === undefined ? [] : [chapterSection]),
    ...(focusSection === undefined ? [] : [focusSection]),
  ]
  const fixedLength = prefix.join('\n\n').length + 2 + reportingSection.length
  const digest = await buildCanonDigest(canon, request, Math.max(request.limit - fixedLength, 0))
  return [...prefix, digest, reportingSection].join('\n\n')
}

/**
 * Reporting instructions for a sync audit dispatch.
 * @param verdictKeys - the verdict object's required keys, from the role's schema.
 * @returns the reporting section text.
 */
function syncReporting(verdictKeys: readonly string[]): string {
  return 'Read every file you need yourself before judging; the digest locates records, it is not the full text. '
    + `Finish by calling structured_output with the verdict object; required keys: ${verdictKeys.join(', ')}. `
    + 'Keep every array empty when that dimension passes, and put your overall assessment and revision priorities in notes. '
    + 'Do not leave verdict content only in prose.'
}

/**
 * Reporting instructions for a background dispatch.
 * @param continuable - whether the provider accepts follow-up messages to the child.
 * @returns the reporting section text.
 */
function backgroundReporting(continuable: boolean): string {
  return continuable
    ? 'Collaborate with the lead through send_message while you work; your final assistant message is delivered to the lead as the completion notice.'
    : 'This backend accepts no follow-up messages; put everything the lead needs into your final assistant message, which is delivered as the completion notice.'
}

/**
 * Tool description for a background dispatch instance.
 * @param env - the mounted tool environment.
 * @returns the model-facing description.
 */
function backgroundDescription(env: ToolEnvironment): string {
  return `Dispatch the novel-writing ${env.role} role (agent preset ${env.preset}) as a background collaborator. `
    + 'Use it for role work that runs while you keep going — drafting, revising, co-designing — so its tokens and intermediate steps stay out of this conversation. '
    + `The tool assembles the child's prompt itself: your task plus a story-canon digest (${env.view} view), `
    + 'so pass the task and optional focus instead of restating ledger contents. '
    + 'Returns immediately with the child name; the completion notice with the final answer arrives as a new turn.'
}

/**
 * Tool description for a sync audit dispatch instance.
 * @param env - the mounted tool environment.
 * @param verdictKeys - the verdict object's required keys.
 * @returns the model-facing description.
 */
function syncDescription(env: ToolEnvironment, verdictKeys: readonly string[]): string {
  return `Dispatch the novel-writing ${env.role} audit role (agent preset ${env.preset}) and block until its verdict returns. `
    + 'Use it when the next step depends on the structured result, such as audit findings that must be repaired before drafting continues. '
    + `The tool assembles the child's prompt itself: your task plus a story-canon digest (${env.view} view), `
    + 'so pass the task and optional focus instead of restating ledger contents. '
    + `Returns the verdict object (${verdictKeys.join(', ')}) plus the auditor's closing notes. `
    + 'Batch independent audit dispatches together in one assistant message.'
}

/** The dispatch tool's model-facing parameters, shared by both modes. */
const dispatchParameters = {
  task: {
    type: 'string',
    required: true,
    description: 'The complete task for this role. The child does not see this conversation; include every decision it needs.',
  },
  chapter_path: {
    type: 'string',
    description: 'Novel-project-relative path of the chapter file this dispatch targets (to draft, revise, or audit). The child reads the file itself.',
  },
  focus: {
    type: 'string',
    description: 'Extra emphasis for this dispatch, e.g. the invariants to honor or the specific findings to re-check.',
  },
} as const

/**
 * Start the child activation for one dispatch call.
 * @param env - the mounted tool environment.
 * @param exec - the tool execution context.
 * @param args - the model-supplied dispatch arguments.
 * @param delivery - `parent` for background, `caller` for sync.
 * @param reporting - the mode-specific reporting instructions packed into the prompt.
 * @param outputSchema - the requested structured-output schema, when any.
 * @returns the started activation.
 * @throws {ToolContextUnavailableError} when the call has no owning agent.
 */
async function startDispatchChild(
  env: ToolEnvironment,
  exec: ToolRunContext,
  args: DispatchArgs,
  delivery: 'parent' | 'caller',
  reporting: string,
  outputSchema?: ObjectJsonSchema,
): Promise<SubagentActivation> {
  const parent = exec.agent
  if (parent === undefined) {
    throw new ToolContextUnavailableError(`${env.toolName} requires a calling agent (exec.agent was undefined)`)
  }
  const pack = await buildContextPack(env.canon, {
    role: env.role,
    preset: env.preset,
    view: env.view,
    limit: env.limit,
    reporting,
    task: args.task,
    ...(args.chapter_path === undefined ? {} : { chapterPath: args.chapter_path }),
    ...(args.focus === undefined ? {} : { focus: args.focus }),
  })
  exec.signal.throwIfAborted()
  // The host depth setting is volatile, so the cap resolves per delegation.
  const maxDepth = env.subagents.resolveMaxDepth(env.maxDepth)
  return await env.subagents.startActivation({
    provider: env.provider,
    label: args.chapter_path === undefined ? `novel:${env.role}` : `novel:${env.role} ${args.chapter_path}`,
    agentPreset: env.preset,
    prompt: [{ type: 'text', text: pack }],
    parent,
    signal: exec.signal,
    delivery,
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(env.agentOptions === undefined ? {} : { agentOptions: env.agentOptions }),
    ...(maxDepth === undefined ? {} : { maxDepth }),
  })
}

/**
 * Await a sync audit child's verdict and release the activation. The caller
 * owns the activation, so the activation is disposed on every path — result
 * captured, cancelled, or failed.
 * @param env - the mounted tool environment.
 * @param activation - the started audit activation.
 * @param signal - the calling tool's cancellation signal.
 * @returns the canonical verdict result.
 * @throws {HarnessError} `NOVEL_AUDIT_NOT_COMPLETED` when the child ended
 *   abnormally, or `NOVEL_AUDIT_VERDICT_MISSING` when it completed without a
 *   usable lossless JSON verdict object.
 */
async function collectVerdict(env: ToolEnvironment, activation: SubagentActivation, signal: AbortSignal): Promise<VerdictResult> {
  let disposing: Promise<void> | undefined
  const stop = (): void => {
    disposing ??= activation.dispose()
    void disposing.catch((error: unknown) => {
      env.ctx.logger.warn(`novel-dispatch: ${env.toolName} child dispose failed: ${renderThrowable(error)}`)
    })
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    if (signal.aborted) stop()
    const result = await activation.result
    signal.throwIfAborted()
    if (result.stopReason !== 'completed') {
      throw new HarnessError(
        `${env.toolName}: audit child "${activation.name}" ended with stopReason "${result.stopReason}"`
          + (result.diagnostic === undefined ? '' : `; diagnostic: ${result.diagnostic}`),
        'NOVEL_AUDIT_NOT_COMPLETED',
      )
    }
    const structured = snapshotJsonValue(result.structured)
    if (structured === undefined) {
      throw new HarnessError(
        `${env.toolName}: audit child "${activation.name}" completed without a lossless JSON verdict object`,
        'NOVEL_AUDIT_VERDICT_MISSING',
      )
    }
    return {
      kind: 'verdict',
      name: activation.name,
      // snapshotJsonValue proved the value lossless JSON, and the provider
      // validated it against the requested audit schema before publishing it;
      // the assertion restores the JSON-value type the tool output schema
      // declares (the validate-then-narrow pattern of workflow-ptc host.ts).
      structured: structured as JsonValue,
      text: assistantText(result.output),
    }
  } finally {
    signal.removeEventListener('abort', stop)
    // Teardown failure never replaces the captured result or the thrown audit
    // failure; the activation contract reports teardown separately.
    const disposal = disposing ?? activation.dispose()
    await disposal.catch((error: unknown) => {
      env.ctx.logger.warn(`novel-dispatch: ${env.toolName} child dispose failed: ${renderThrowable(error)}`)
    })
  }
}

/**
 * Build one dispatch tool definition for the instance's mode. The two modes
 * keep distinct output schemas, descriptions, and reporting instructions;
 * only the tool name, parameters, and pack assembly are shared.
 * @param env - the mounted tool environment.
 * @param subagentProvider - the currently registered delegation provider.
 * @returns the registry-ready tool definition.
 * @throws {HarnessError} `NOVEL_AUDIT_SCHEMA_UNKNOWN` when a sync instance's
 *   role has no audit verdict schema.
 */
function buildDispatchTool(env: ToolEnvironment, subagentProvider: SubagentProvider): ToolDefinition {
  if (env.mode === 'sync') {
    const schema = auditOutputSchema(env.role)
    const verdictKeys = Object.keys(schema.properties ?? {})
    const reporting = syncReporting(verdictKeys)
    return defineTool({
      name: env.toolName,
      description: syncDescription(env, verdictKeys),
      parameters: dispatchParameters,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'verdict' },
            name: { type: 'string', required: true },
            structured: {
              type: 'json',
              required: true,
              description: 'The audit verdict object; the provider validated it against the audit schema for this role.',
            },
            text: { type: 'string', description: "The auditor's final assistant text." },
          },
        },
        render: (_args, value) => {
          const closing = value.text === undefined || value.text.length === 0 ? '' : `\n\nAuditor closing notes:\n${value.text}`
          return [{ type: 'text', text: `verdict from ${env.role} ${value.name}:\n\n${JSON.stringify(value.structured, null, 2)}${closing}` }]
        },
        presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const activation = await startDispatchChild(env, exec, args, 'caller', reporting, schema)
        return await collectVerdict(env, activation, exec.signal)
      },
    })
  }
  const reporting = backgroundReporting(subagentProvider.prepareContinuable !== undefined)
  return defineTool({
    name: env.toolName,
    description: backgroundDescription(env),
    parameters: dispatchParameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'activation' },
          name: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `started background ${env.role} ${value.name}; its completion notice arrives as a new turn`,
      }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const activation = await startDispatchChild(env, exec, args, 'parent', reporting)
      return { kind: 'activation' as const, name: activation.name }
    },
  })
}

/**
 * Reject the first capability requirement the selected provider lacks, at
 * mount time, so a misconfigured instance never mounts a tool it cannot honor.
 * @param subagentProvider - the provider children would start on.
 * @param config - the instance configuration.
 * @param maxDepth - the resolved numeric depth cap, when one applies.
 */
function assertProviderCapabilities(subagentProvider: SubagentProvider, config: Config, maxDepth: number | undefined): void {
  if (!subagentProvider.capabilities.agentPreset || subagentProvider.inheritsParentContext) {
    throw new SubagentError(
      `novel-dispatch: provider "${subagentProvider.name}" does not support independent agent preset selection `
      + `(novel_dispatch_${config.role} fixes agentPreset "${config.preset}")`,
      'UNSUPPORTED_CAPABILITY',
    )
  }
  if (config.agentOptions !== undefined && !subagentProvider.capabilities.agentOptions) {
    throw new SubagentError(
      `novel-dispatch: provider "${subagentProvider.name}" does not support child agentOptions`,
      'UNSUPPORTED_CAPABILITY',
    )
  }
  if (config.mode === 'sync' && !subagentProvider.capabilities.outputSchema) {
    throw new SubagentError(
      `novel-dispatch: provider "${subagentProvider.name}" does not support the outputSchema capability a sync audit verdict requires`,
      'UNSUPPORTED_CAPABILITY',
    )
  }
  if (maxDepth !== undefined && !subagentProvider.capabilities.depthLimit) {
    throw new SubagentError(
      `novel-dispatch: provider "${subagentProvider.name}" cannot enforce maxDepth ${maxDepth} (no depthLimit capability)`,
      'UNSUPPORTED_CAPABILITY',
    )
  }
}

/**
 * Render the shared dispatch discipline for the dispatch tools visible in one
 * scope, grouped by mode. Only the instance whose tool name sorts first emits,
 * so the guidance appears once regardless of how many roles are mounted.
 * @param visible - the visible dispatch tools, sorted by tool name.
 * @returns the section text.
 */
function dispatchDiscipline(visible: readonly DispatchToolMeta[]): string {
  const background = visible.filter(meta => meta.mode === 'background')
  const sync = visible.filter(meta => meta.mode === 'sync')
  const parts: string[] = []
  if (background.length > 0) {
    parts.push(
      'Start independent background collaborations together in one assistant message and continue useful work while they run; '
      + 'steer or discuss with them through send_message; their completion notices arrive as new turns — '
      + 'end your turn when only waiting remains instead of sleeping or polling.',
    )
  }
  if (sync.length > 0) {
    parts.push(
      'Synchronous audit dispatches block this tool call until the child returns its structured verdict; '
      + 'batch independent audits in one assistant message, and collect every verdict the next writing step depends on '
      + 'before revising chapters or answering the user.',
    )
  }
  const roster = visible.map(meta => `- \`${meta.toolName}\` — ${meta.mode} ${meta.role}`).join('\n')
  return 'These tools dispatch fixed novel-writing roles; each tool assembles the child prompt from the call arguments '
    + `plus a story-canon digest, so pass the task and optional focus rather than restating ledger contents.\n\n${roster}\n\n${parts.join('\n\n')}`
}

/**
 * Install one role dispatch composition: validate the configuration against
 * the selected provider, mount the `novel_dispatch_<role>` tool while the
 * provider is registered, and register the shared dispatch-discipline section.
 * @param ctx - Context that owns the registrations.
 * @param config - dispatch configuration for one role.
 */
export function apply(ctx: Context, config: Config): void {
  if (!ROLE_NAME_RE.test(config.role)) {
    throw new HarnessError(
      `novel-dispatch: role "${config.role}" must match ${String(ROLE_NAME_RE)} `
      + 'because it names the tool (novel_dispatch_<role>) and selects the sync audit schema',
      'NOVEL_DISPATCH_INVALID_ROLE',
    )
  }
  assertSubagentMaxDepth(config.maxDepth)
  const toolName = config.toolName ?? `novel_dispatch_${config.role}`
  const env: ToolEnvironment = {
    ctx,
    canon: ctx.storyCanon,
    subagents: ctx.subagents,
    role: config.role,
    toolName,
    preset: config.preset,
    mode: config.mode,
    view: config.ledgerView ?? 'public',
    limit: config.contextPackLimit ?? DEFAULT_CONTEXT_PACK_LIMIT,
    agentOptions: config.agentOptions,
    maxDepth: config.maxDepth,
    provider: config.provider,
  }

  const initialProvider = ctx.subagents.getProvider(config.provider)
  if (initialProvider === undefined) {
    throw new SubagentError(
      `novel-dispatch: no subagent provider registered for "${config.provider}"; `
      + `register one (e.g. subagent-spawn-in-process) before the ${toolName} instance`,
      'NO_PROVIDER',
    )
  }
  // Preflight the sync audit schema before any registration so an unknown
  // audit role fails this plugin's load instead of a later mount path.
  if (config.mode === 'sync') auditOutputSchema(config.role)

  let mounted: { definition: ToolDefinition; disposeTool: () => void } | undefined
  const mount = (subagentProvider: SubagentProvider): void => {
    // The capability check snapshots the current host depth setting; the
    // delegation request re-resolves it at each start.
    assertProviderCapabilities(subagentProvider, config, env.subagents.resolveMaxDepth(config.maxDepth))
    const definition = buildDispatchTool(env, subagentProvider)
    const disposeTool = ctx.effect(() => {
      const unregister = ctx.tools.register(definition)
      dispatchTools.set(definition, { toolName, mode: config.mode, role: config.role })
      return () => {
        dispatchTools.delete(definition)
        unregister()
      }
    })
    mounted = { definition, disposeTool }
  }

  // Load order and HMR replacement can change provider availability while this fiber remains active.
  ctx.on('subagent/provider-added', (subagentProvider) => {
    if (subagentProvider.name === config.provider && mounted === undefined) mount(subagentProvider)
  })
  ctx.on('subagent/provider-removed', (name) => {
    if (name !== config.provider || mounted === undefined) return
    mounted.disposeTool()
    mounted = undefined
  })
  mount(initialProvider)

  ctx.systemPrompt.section({
    name: `tool:${toolName}`,
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    text: (context) => {
      if (mounted === undefined) return ''
      const visible = [...dispatchTools.entries()]
        .filter(([tool]) => ctx.tools.get(tool.name, context.scope) === tool)
        .map(([, meta]) => meta)
        .sort((a, b) => compareNames(a.toolName, b.toolName))
      if (visible[0] === undefined || visible[0].toolName !== toolName) return ''
      return dispatchDiscipline(visible)
    },
  })
}
