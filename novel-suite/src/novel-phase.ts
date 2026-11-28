/**
 * Novel writing-phase plugin (`novel-phase`): the phase state's model-facing
 * injection and the acceptance-gate tool of the mystery-writing workflow.
 *
 * Responsibilities (PLAN §2.4):
 * - Own the phase vocabulary semantics: the one-line description and the
 *   default acceptance checklist of every phase in `NOVEL_PHASE_ORDER`, plus
 *   the pure `phaseRecordFor` builder used to enter a phase.
 * - Inject a `novel-phase` dynamic context (`ctx.systemPrompt.context`) that
 *   is re-evaluated for every model step: the current phase, its checklist,
 *   and a story-canon ledger snapshot (per-table entry counts, derived from
 *   the public views — never a truth-side field).
 * - Register the `novel_request_approval` tool: a blocking human approval
 *   decision over `ctx.userQuestions.ask` with the `approval` presentation
 *   intent, returning a structured approved/rejected verdict plus the human's
 *   comment.
 *
 * The plugin reads the ledger only. Phase writes belong to the human-side
 * `/novel-phase` command (`commands.ts`); nothing here writes the phase
 * global. The synchronous ledger snapshot exists because prompt-context
 * providers are synchronous while `StoryCanonService` reads are async: the
 * snapshot is warmed once at load and kept fresh from the storage domain's
 * `domain/changed` emissions (the phase global is applied synchronously from
 * the change payload; table counts are recomputed through an authoritative
 * async refresh, coalesced while one is in flight).
 *
 * Every registration is an effect; the Cordis fiber disposes the context, the
 * tool, and the change listener together on unload. The module carries no
 * deployment-varying tunable — its `Config` is intentionally empty.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { DomainChanged } from '@deepseek-ai/dsh-storage-domain'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { UserQuestionError, type AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-system-prompt'
import z from '@deepseek-ai/schemastery'
import {
  NOVEL_PHASE_ORDER,
  type ChapterPublicView,
  type CharacterPublicView,
  type CluePublicView,
  type NovelPhase,
  type NovelPhaseChecklistItem,
  type NovelPhaseRecord,
  type StoryCanonService,
  type TimelineEventPublicView,
  type TrickPublicView,
} from './story-canon-def.ts'

export const name = 'novel-phase'
export const inject = ['storyCanon', 'systemPrompt', 'tools']

/**
 * Plugin configuration. The novel-phase plugin currently takes no
 * deployment-varying choice: phase names and the approval labels are protocol
 * constants, and the checklist templates are workflow content shared with
 * `commands.ts`. The empty schema exists so a patch line can carry
 * `config: {}` without a loader failure.
 */
export interface Config {}

/** Schemastery configuration for the novel-phase plugin. */
export const Config: z<Config> = z.object({})

/** Name of the injected dynamic context (`ctx.systemPrompt.context`). */
export const NOVEL_PHASE_CONTEXT_NAME = 'novel-phase'

/**
 * Placement of the injected context among the runtime contexts. The registry's
 * centrally allocated orders end at 210 (WEB_SURFACE); the phase context sits
 * after them so operational harness context stays first.
 */
export const NOVEL_PHASE_CONTEXT_ORDER = 300

/** Model-facing name of the acceptance-gate tool. */
export const NOVEL_APPROVAL_TOOL_NAME = 'novel_request_approval'

/** Stable error code: the approval gate cannot reach a human in this call. */
export type NovelPhaseErrorCode = 'NOVEL_APPROVAL_UNAVAILABLE'

/**
 * Typed failure of the novel-phase plugin. Expected failures use this class so
 * tool results keep `{ name, code }` for routing; unexpected storage failures
 * propagate unchanged.
 */
export class NovelPhaseError extends HarnessError {
  /**
   * @param message - actionable human/model-facing failure description.
   * @param code - stable machine-routable failure class.
   * @param options - standard `cause` chaining.
   */
  constructor(message: string, code: NovelPhaseErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'NovelPhaseError'
  }
}

// ---------------------------------------------------------------------------
// Phase vocabulary: descriptions and checklist templates
// ---------------------------------------------------------------------------

/** One-line description of what a phase delivers, shown in the context and the command status. */
export const NOVEL_PHASE_DESCRIPTIONS: Record<NovelPhase, string> = {
  premise: 'Fix the premise: the central mystery question, the victim, the stakes, and the book scope.',
  outline: 'Write the chapter outline and assign every clue a planting chapter.',
  'puzzle-design': 'Design the trick dossiers, the clue surface/truth pairs, and the true crime timeline.',
  drafting: 'Draft chapters one by one against the outline and the clue ledger.',
  audit: 'Run the logic, clue, and timeline audits over every draft and repair the findings.',
  revision: 'Revise the drafts while preserving trick invariants and fair-play plantings.',
  final: 'Assemble the final manuscript and obtain the final human acceptance.',
}

/** Built-in acceptance checklist of each phase, in display order. */
const NOVEL_PHASE_DEFAULT_CHECKLISTS: Record<NovelPhase, readonly string[]> = {
  premise: [
    'The premise, victim, and central mystery question are written down',
    'The book scope (volume and chapter count, point-of-view rules) is agreed with the human',
    'The human approved the premise through the acceptance gate',
  ],
  outline: [
    'The chapter outline covers the whole book, including each chapter reveal and cliffhanger',
    'Every clue planned by the premise is assigned a planting chapter',
    'The human approved the outline through the acceptance gate',
  ],
  'puzzle-design': [
    'Every trick has a dossier with surface, intended solution, and revision invariants',
    'Every planned clue has a surface/truth pair recorded in the ledger',
    'The true timeline of the crime is written and free of contradictions',
    'The human approved the puzzle design through the acceptance gate',
  ],
  drafting: [
    'Every planned chapter file is written and registered with word count and summary',
    'No planned clue is left unplanted or unresolved without a deliberate recorded choice',
    'Every draft has passed its audits, or carries its open findings in the ledger',
  ],
  audit: [
    'The logic, clue, and timeline audits ran on every chapter',
    'Every audit finding is repaired or explicitly waived by the human',
    'A fresh read of the full draft found no unresolved contradiction',
  ],
  revision: [
    'Every trick invariant is verified against the revised text',
    'Red herrings resolve or mislead deliberately; no accidental loose thread remains',
    'The human approved the revised manuscript through the acceptance gate',
  ],
  final: [
    'The full manuscript is assembled and read end to end',
    'The title and the premise blurb are final',
    'The human gave final acceptance through the acceptance gate',
  ],
}

/**
 * Per-phase checklist overrides keyed by phase name. Configured on the plugin
 * that writes phases (`commands.ts`); keys are validated where the value is
 * read from config. Values are mutable arrays because that is what the
 * schemastery `dict` schema produces and what `setPhase` stores.
 */
export type NovelPhaseChecklistOverrides = Record<string, string[]>

/**
 * Narrow a string to a {@link NovelPhase} name.
 * @param value - candidate phase name.
 * @returns whether the value is a member of `NOVEL_PHASE_ORDER`.
 */
export function isNovelPhase(value: string): value is NovelPhase {
  return (NOVEL_PHASE_ORDER as readonly string[]).includes(value)
}

/**
 * Build the phase record that enters a phase: the phase as `current` and its
 * checklist (configured override, else the built-in template) with every item
 * open.
 * @param phase - phase to enter; must be a member of `NOVEL_PHASE_ORDER`.
 * @param overrides - configured per-phase checklist replacements; keys were
 *   validated where the config was resolved.
 * @returns the complete next phase record for `StoryCanonService.setPhase`.
 */
export function phaseRecordFor(phase: NovelPhase, overrides?: NovelPhaseChecklistOverrides): NovelPhaseRecord {
  const items = overrides?.[phase] ?? NOVEL_PHASE_DEFAULT_CHECKLISTS[phase]
  return {
    current: phase,
    checklist: items.map(item => ({ item, done: false })),
  }
}

// ---------------------------------------------------------------------------
// Ledger snapshot (synchronous view over async reads)
// ---------------------------------------------------------------------------

/** Per-table entry counts of the story-canon ledger, from the public views. */
export interface NovelPhaseLedgerStats {
  /** Clue counts by planting lifecycle stage. */
  clues: { total: number; planted: number; echoed: number; resolved: number }
  /** Character count. */
  characters: { total: number }
  /** Timeline event count. */
  timeline: { total: number }
  /** Chapter counts by draft stage. */
  chapters: { total: number; draft: number; reviewed: number; accepted: number }
  /** Trick counts by dossier stage. */
  tricks: { total: number; drafting: number; verified: number; locked: number }
}

/** Inputs of {@link computeLedgerStats}: one public-view record list per table. */
export interface NovelPhaseLedgerLists {
  clues: readonly CluePublicView[]
  characters: readonly CharacterPublicView[]
  timeline: readonly TimelineEventPublicView[]
  chapters: readonly ChapterPublicView[]
  tricks: readonly TrickPublicView[]
}

/**
 * Derive the per-table counts from the ledger's public views. Statuses come
 * from the record fields; the truth side is never read.
 * @param lists - one record list per story-canon table.
 * @returns the aggregated counts.
 */
export function computeLedgerStats(lists: NovelPhaseLedgerLists): NovelPhaseLedgerStats {
  const count = <T>(records: readonly T[], matches: (record: T) => boolean): number =>
    records.filter(matches).length
  return {
    clues: {
      total: lists.clues.length,
      planted: count(lists.clues, clue => clue.status === 'planted'),
      echoed: count(lists.clues, clue => clue.status === 'echoed'),
      resolved: count(lists.clues, clue => clue.status === 'resolved'),
    },
    characters: { total: lists.characters.length },
    timeline: { total: lists.timeline.length },
    chapters: {
      total: lists.chapters.length,
      draft: count(lists.chapters, chapter => chapter.status === 'draft'),
      reviewed: count(lists.chapters, chapter => chapter.status === 'reviewed'),
      accepted: count(lists.chapters, chapter => chapter.status === 'accepted'),
    },
    tricks: {
      total: lists.tricks.length,
      drafting: count(lists.tricks, trick => trick.status === 'drafting'),
      verified: count(lists.tricks, trick => trick.status === 'verified'),
      locked: count(lists.tricks, trick => trick.status === 'locked'),
    },
  }
}

/**
 * Render the model-facing `novel-phase` context text for one snapshot. The
 * text is re-evaluated per model step; it stays a pure, synchronous projection
 * of its arguments.
 * @param phase - the current phase record, or `undefined` before the first
 *   successful ledger read.
 * @param stats - the ledger counts, or `undefined` before the first
 *   successful read.
 * @returns the context text contributed to each request snapshot.
 */
export function renderPhaseContext(phase: NovelPhaseRecord | undefined, stats: NovelPhaseLedgerStats | undefined): string {
  if (phase === undefined) {
    return 'Novel writing phase: unavailable.\n'
      + 'The story-canon ledger has not delivered a phase record yet; confirm the current writing phase with the human before continuing novel work.'
  }
  const position = NOVEL_PHASE_ORDER.indexOf(phase.current) + 1
  const checklistLines = phase.checklist.length === 0
    ? ['Acceptance checklist: (none).']
    : [
      'Acceptance checklist (every open item must be done before the phase completes; the human marks items with /novel-phase check <n>):',
      ...phase.checklist.map((entry: NovelPhaseChecklistItem, index: number) => `${index + 1}. [${entry.done ? 'x' : ' '}] ${entry.item}`),
    ]
  const lines = [
    `Novel writing phase: ${phase.current} (${position}/${NOVEL_PHASE_ORDER.length}) — ${NOVEL_PHASE_DESCRIPTIONS[phase.current]}`,
    `Pipeline order: ${NOVEL_PHASE_ORDER.join(' → ')}. The human switches phases with /novel-phase; at a phase gate, request the human decision with ${NOVEL_APPROVAL_TOOL_NAME} and wait for its structured verdict.`,
    ...checklistLines,
    renderStatsLine(stats),
  ]
  return lines.join('\n')
}

/** Render the ledger-statistics line of the context text. */
function renderStatsLine(stats: NovelPhaseLedgerStats | undefined): string {
  if (stats === undefined) return 'Ledger snapshot: unavailable.'
  return 'Ledger snapshot: '
    + `clues ${stats.clues.total} (planted ${stats.clues.planted}, echoed ${stats.clues.echoed}, resolved ${stats.clues.resolved})`
    + `; characters ${stats.characters.total}`
    + `; timeline ${stats.timeline.total}`
    + `; chapters ${stats.chapters.total} (draft ${stats.chapters.draft}, reviewed ${stats.chapters.reviewed}, accepted ${stats.chapters.accepted})`
    + `; tricks ${stats.tricks.total} (drafting ${stats.tricks.drafting}, verified ${stats.tricks.verified}, locked ${stats.tricks.locked})`
    + '.'
}

/**
 * Narrow a raw domain-change payload to a {@link NovelPhaseRecord}. The
 * provider validates the stored global, so a conforming payload is the
 * committed phase record; anything else falls back to the async refresh.
 * @param value - the change payload of a global-singleton `put`.
 * @returns whether the payload is a complete phase record.
 */
function isNovelPhaseRecord(value: unknown): value is NovelPhaseRecord {
  if (typeof value !== 'object' || value === null) return false
  const probe = value as { current?: unknown; checklist?: unknown }
  if (typeof probe.current !== 'string' || !isNovelPhase(probe.current)) return false
  if (!Array.isArray(probe.checklist)) return false
  return probe.checklist.every(isNovelPhaseChecklistItem)
}

/** Narrow one raw checklist entry to a {@link NovelPhaseChecklistItem}. */
function isNovelPhaseChecklistItem(value: unknown): value is NovelPhaseChecklistItem {
  if (typeof value !== 'object' || value === null) return false
  const probe = value as { item?: unknown; done?: unknown }
  return typeof probe.item === 'string' && typeof probe.done === 'boolean'
}

// ---------------------------------------------------------------------------
// Approval gate tool
// ---------------------------------------------------------------------------

/** Id of the single approval question, echoed by the answer batch. */
const NOVEL_APPROVAL_QUESTION_ID = 'novel-phase-approval'

/** Option label that approves the deliverable. */
const APPROVE_LABEL = 'Approve'

/** Option label that refuses the deliverable. */
const REJECT_LABEL = 'Reject'

/** Ask-failure codes whose caller can never receive a human answer in-process. */
const UNANSWERABLE_ASK_CODES = new Set<string>(['DELEGATED_CALLER', 'CALLER_NOT_LIVE', 'NO_PROVIDER'])

/**
 * Build the degradation guidance for an unanswerable approval request. The
 * message names the degrade path instead of only the failure, so a delegated
 * caller can recover without retrying the same call.
 * @param code - the `UserQuestionError` code that made the ask unanswerable.
 * @returns the model-facing error message with the degrade instruction.
 */
function approvalDegradeMessage(code: string): string {
  if (code === 'NO_PROVIDER') {
    return `${NOVEL_APPROVAL_TOOL_NAME} has no human channel in this deployment (no user-questions answerer is composed). `
      + 'Degrade: record the pending approval and the material to review in the phase checklist notes, ask the human in the next ordinary conversation turn, '
      + 'and re-request through this tool once a user-questions UI is connected.'
  }
  return `${NOVEL_APPROVAL_TOOL_NAME} cannot reach the human from this caller (${code}). `
    + 'Degrade: do not retry here — return the approval request and the material to review in your result to the lead agent; '
    + 'the lead calls this tool on your behalf and carries the structured verdict back.'
}

/** Render the human-comment suffix of the gate result text. */
function renderComment(comment: string): string {
  return comment === '' ? '' : ` Human comment: ${comment}`
}

/**
 * Register the approval-gate tool on the plugin's tool registry. The tool
 * blocks the model step on a human decision; a dismissed card ends the turn
 * (the gate stays open), an unanswerable ask fails with
 * `NOVEL_APPROVAL_UNAVAILABLE` and its degrade path, and any other ask failure
 * propagates with its stable code.
 * @param ctx - the plugin context providing `tools` and optionally
 *   `userQuestions`.
 * @param canon - the story-canon ledger, read for the phase and open checklist.
 */
function registerApprovalTool(ctx: Context, canon: StoryCanonService): void {
  ctx.tools.register(defineTool({
    name: NOVEL_APPROVAL_TOOL_NAME,
    description:
      'Use at an acceptance gate of the mystery-writing workflow: call it when the current novel-phase checklist is complete and the '
      + 'stage deliverable (premise, outline, puzzle design, chapter draft, revision, final manuscript) is ready for the human to approve. '
      + 'The call blocks until the human approves or rejects. On rejection, read `comment`, address the feedback, and request again; '
      + 'the human then switches the phase with /novel-phase. Do not use it for free-form questions.',
    parameters: {
      subject: { type: 'string', required: true, description: 'Short label of the deliverable under review, e.g. "chapter 3 draft".' },
      detail: {
        type: 'string',
        required: true,
        description: 'The material the human reviews, as compact markdown; reference chapter files by path instead of pasting full text.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          approved: { type: 'boolean', required: true },
          comment: { type: 'string', required: true },
          phase: { type: 'string', required: true },
          pendingItems: { type: 'array', items: { type: 'string' }, required: true },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.approved
          ? `Approval gate "${args.subject}" (phase ${value.phase}): approved.${renderComment(value.comment)}`
          : `Approval gate "${args.subject}" (phase ${value.phase}): rejected. Address the feedback and request again.${renderComment(value.comment)}`,
      }],
    },
    execute: async (args, exec) => {
      const agent = exec.agent
      if (agent === undefined) {
        throw new ToolContextUnavailableError(`${NOVEL_APPROVAL_TOOL_NAME} requires a calling agent to host the human question`)
      }
      const phaseRecord = await canon.getPhase()
      const pendingItems = phaseRecord.checklist.filter(entry => !entry.done).map(entry => entry.item)
      const interaction = ctx.get('userQuestions')
      if (interaction === undefined) {
        throw new NovelPhaseError(approvalDegradeMessage('NO_PROVIDER'), 'NOVEL_APPROVAL_UNAVAILABLE')
      }
      let answer: AskUserQuestionAnswer
      try {
        answer = await interaction.ask({
          questions: [{
            id: NOVEL_APPROVAL_QUESTION_ID,
            header: 'Novel phase gate',
            question: `Approve ${args.subject}?`,
            detail: args.detail,
            options: [
              { label: APPROVE_LABEL, description: 'Accept the deliverable; the human advances the phase with /novel-phase.' },
              { label: REJECT_LABEL, description: 'Decline; your comment comes back as feedback for another round.' },
            ],
            // Presentation intent only: capable UIs render a fixed approval
            // card; the answer encoding is identical either way.
            intent: { kind: 'approval', approve: APPROVE_LABEL, reject: REJECT_LABEL },
          }],
          agent,
          signal: exec.signal,
        })
      } catch (cause: unknown) {
        // A dismissed gate card is not a failed one: the user took the turn
        // back, so end the turn with the gate still open instead of spending a
        // model request on waiting. An abort keeps its own failure.
        if (cause instanceof UserQuestionError && cause.code === 'ASK_CANCELLED') {
          exec.concludeTurn()
          return {
            approved: false,
            comment: 'The approval request was dismissed; the gate stays open.',
            phase: phaseRecord.current,
            pendingItems,
          }
        }
        if (cause instanceof UserQuestionError && UNANSWERABLE_ASK_CODES.has(cause.code)) {
          throw new NovelPhaseError(approvalDegradeMessage(cause.code), 'NOVEL_APPROVAL_UNAVAILABLE', { cause })
        }
        throw cause
      }
      const item = answer.answers.find(entry => entry.id === NOVEL_APPROVAL_QUESTION_ID)
      // Fail closed: only a clean single selection of the approve label (and
      // no overriding free text) counts as approval; a skipped question does
      // not.
      const approved = item !== undefined
        && item.custom === undefined
        && item.selected.length === 1
        && item.selected[0] === APPROVE_LABEL
      return {
        approved,
        comment: item?.custom ?? '',
        phase: phaseRecord.current,
        pendingItems,
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Approval gate: ${args.subject}`,
      kind: 'other',
      content: [{ type: 'text', text: args.detail }] satisfies ContentBlock[],
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: 'Novel approval',
      content: result.content,
    }),
  }))
}

// ---------------------------------------------------------------------------
// Plugin wiring
// ---------------------------------------------------------------------------

/**
 * Apply the novel-phase plugin: register the ledger change listener, warm and
 * maintain the ledger snapshot, register the `novel-phase` dynamic context,
 * and register the `novel_request_approval` approval-gate tool.
 * @param ctx - plugin context with `storyCanon`, `systemPrompt`, and `tools`
 *   available.
 * @param config - validated plugin config (currently empty).
 * @returns resolves after the first ledger snapshot read; a failed read
 *   degrades to the cold snapshot and keeps the plugin healthy.
 */
export async function apply(ctx: Context, _config: Config): Promise<void> {
  const canon = ctx.storyCanon

  // The synchronous snapshot behind the prompt-context provider. The change
  // listener is registered BEFORE the first read so a write landing during the
  // warm-up reschedules instead of being missed.
  let phase: NovelPhaseRecord | undefined
  let stats: NovelPhaseLedgerStats | undefined
  let refreshing = false
  let rescheduled = false

  const refresh = async (): Promise<void> => {
    if (refreshing) {
      rescheduled = true
      return
    }
    refreshing = true
    try {
      const [clues, characters, timeline, chapters, tricks, phaseRecord] = await Promise.all([
        canon.listClues('public'),
        canon.listCharacters('public'),
        canon.listTimelineEvents('public'),
        canon.listChapters('public'),
        canon.listTricks('public'),
        canon.getPhase(),
      ])
      phase = phaseRecord
      stats = computeLedgerStats({ clues, characters, timeline, chapters, tricks })
    } catch (error: unknown) {
      // Keep the previous snapshot: the ledger read failed (closed or
      // quarantined domain), and a degraded context line is safer than
      // throwing out of a prompt provider.
      const message = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`novel-phase: story-canon ledger snapshot refresh failed, keeping the previous snapshot (${message})`)
    } finally {
      refreshing = false
      if (rescheduled) {
        rescheduled = false
        void refresh()
      }
    }
  }

  ctx.on('domain/changed', (change: DomainChanged): void => {
    if (change.domain !== canon.domainName) return
    // The phase global is applied synchronously from the committed payload so
    // the next step's context never shows a stale phase; anything else (table
    // writes, unexpected payloads) recomputes through the coalesced refresh.
    if (change.table === '' && change.operation === 'put' && isNovelPhaseRecord(change.value)) {
      phase = change.value
      return
    }
    void refresh()
  })

  await refresh()

  ctx.systemPrompt.context({
    name: NOVEL_PHASE_CONTEXT_NAME,
    order: NOVEL_PHASE_CONTEXT_ORDER,
    // Operational state of the workflow: keep it even when optional runtime
    // context is disabled for this deployment.
    required: true,
    text: ({ agent }) => agent?.session.header.agentPreset === 'preset-novel-reader'
      ? ''
      : renderPhaseContext(phase, stats),
  })

  registerApprovalTool(ctx, canon)
}
