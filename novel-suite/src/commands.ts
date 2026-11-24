/**
 * Human commands for the mystery-writing workflow (`novel-commands` plugin):
 * `/novel-phase` and the read-only `/novel-canon-dump`.
 *
 * `/novel-phase` is the human's direct phase control (PLAN §2.4): with no
 * argument it reports the current phase and its acceptance checklist;
 * `set <phase>` (or a bare phase name) enters a phase and resets its checklist
 * to the configured or built-in template; `check <n>` / `uncheck <n>` mark the
 * 1-based checklist item done or open. Any phase transition is allowed — the
 * human is the authority over the pipeline, including going back for another
 * revision round. The checklist templates and the phase vocabulary come from
 * `novel-phase.ts`, which owns the phase semantics; this module owns the
 * write path and the checklist overrides config.
 *
 * `/novel-canon-dump` prints every story-canon table's entry count and entry
 * titles as text, served from the truth-stripped public views.
 *
 * Command lifecycle (`command/run` / `command/done`) is recorded by the
 * command registry around each execution; `recordInput` stays at its default
 * so every phase change and checklist edit is logged with its input.
 *
 * The command registry is composed on interactive surfaces only: registration
 * happens through a soft `ctx.inject(['commands'], …)` child, so the plugin
 * stays healthy on surfaces without commands. The story-canon service is a
 * required dependency — both commands are unusable without the ledger.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { CommandDefinition, CommandDefinitionId, CommandResult } from '@deepseek-ai/dsh-commands'
import z from '@deepseek-ai/schemastery'
import {
  NOVEL_PHASE_ORDER,
  type NovelPhase,
  type StoryCanonService,
} from './story-canon-def.ts'
import {
  NOVEL_PHASE_DESCRIPTIONS,
  isNovelPhase,
  phaseRecordFor,
  type NovelPhaseChecklistOverrides,
} from './novel-phase.ts'

export const name = 'novel-commands'
export const inject = ['storyCanon']

/** Default entries listed per table in `/novel-canon-dump` before truncation. */
const DEFAULT_DUMP_ITEMS_PER_TABLE = 20

/** Plugin configuration for the novel human commands. */
export interface Config {
  /**
   * Optional per-phase replacement of the built-in acceptance checklist,
   * applied when `/novel-phase set <phase>` enters a phase. Keys must be
   * phase names and every item must be non-blank; violations fail at load.
   */
  checklists?: NovelPhaseChecklistOverrides
  /**
   * Maximum entries listed per table in `/novel-canon-dump` output before a
   * truncation line. Must be a positive safe integer; defaults to
   * {@link DEFAULT_DUMP_ITEMS_PER_TABLE}.
   */
  dumpItemsPerTable?: number
}

/** Schemastery configuration for the novel human commands. */
export const Config: z<Config> = z.object({
  checklists: z.dict(z.array(z.string())),
  dumpItemsPerTable: z.number().default(DEFAULT_DUMP_ITEMS_PER_TABLE),
})

/** Stable load-failure code: the plugin config violates a mount-time rule (checklist keys/items, dump limit). */
const NOVEL_COMMANDS_INVALID_CONFIG = 'NOVEL_COMMANDS_INVALID_CONFIG'

/** Resolved, validated form of {@link Config}. */
interface ResolvedConfig {
  checklists: NovelPhaseChecklistOverrides
  dumpItemsPerTable: number
}

/**
 * Validate the plugin config at load: checklist overrides must name phases and
 * carry non-empty, non-blank item lists; the dump limit must be a positive
 * safe integer.
 * @param config - validated schemastery config.
 * @returns the resolved values used by both command handlers.
 */
function resolveConfig(config: Config): ResolvedConfig {
  const checklists = config.checklists ?? {}
  for (const [phase, items] of Object.entries(checklists)) {
    if (!isNovelPhase(phase)) {
      throw new HarnessError(
        `novel-commands config: checklists key "${phase}" is not a novel phase (expected one of ${NOVEL_PHASE_ORDER.join(', ')})`,
        NOVEL_COMMANDS_INVALID_CONFIG,
      )
    }
    if (items.length === 0) {
      throw new HarnessError(
        `novel-commands config: checklists["${phase}"] must contain at least one item`,
        NOVEL_COMMANDS_INVALID_CONFIG,
      )
    }
    for (const item of items) {
      if (item.trim() === '') {
        throw new HarnessError(
          `novel-commands config: checklists["${phase}"] contains a blank item`,
          NOVEL_COMMANDS_INVALID_CONFIG,
        )
      }
    }
  }
  const dumpItemsPerTable = config.dumpItemsPerTable ?? DEFAULT_DUMP_ITEMS_PER_TABLE
  if (!Number.isSafeInteger(dumpItemsPerTable) || dumpItemsPerTable < 1) {
    throw new HarnessError(
      `novel-commands config: dumpItemsPerTable must be a positive safe integer, received ${String(dumpItemsPerTable)}`,
      NOVEL_COMMANDS_INVALID_CONFIG,
    )
  }
  return { checklists, dumpItemsPerTable }
}

// ---------------------------------------------------------------------------
// /novel-phase
// ---------------------------------------------------------------------------

/** One parsed `/novel-phase` invocation. */
type PhaseLineRequest =
  | { kind: 'status' }
  | { kind: 'set'; phase: NovelPhase }
  | { kind: 'toggle'; index: number; done: boolean }

/**
 * Parse the exact text after `/novel-phase` into a request, or return the
 * human-facing usage error. Grammar: `''` reports status, `set <phase>` or a
 * bare phase name enters a phase, `check <n>` / `uncheck <n>` mark the 1-based
 * checklist item done or open.
 * @param rawInput - the invocation's raw input.
 * @returns the parsed request, or the error text to settle the command with.
 */
function parsePhaseLine(rawInput: string): PhaseLineRequest | string {
  const input = rawInput.trim()
  if (input === '') return { kind: 'status' }
  const parts = input.split(/\s+/)
  const head = parts[0]
  if (head === undefined) return { kind: 'status' }
  const argument = parts.slice(1).join(' ')
  const usage = 'Usage: /novel-phase [<phase> | set <phase> | check <n> | uncheck <n>]'
  if (head === 'set') {
    if (!isNovelPhase(argument)) {
      return `/novel-phase: "set" needs a phase name; valid phases: ${NOVEL_PHASE_ORDER.join(', ')}. ${usage}`
    }
    return { kind: 'set', phase: argument }
  }
  if (head === 'check' || head === 'uncheck') {
    const index = Number(argument)
    if (argument === '' || !Number.isSafeInteger(index) || index < 1) {
      return `/novel-phase: "${head}" needs a 1-based checklist item number. ${usage}`
    }
    return { kind: 'toggle', index, done: head === 'check' }
  }
  if (isNovelPhase(head) && argument === '') {
    return { kind: 'set', phase: head }
  }
  return `/novel-phase: unknown input "${input}"; valid phases: ${NOVEL_PHASE_ORDER.join(', ')}. ${usage}`
}

/**
 * Settle a `/novel-phase` invocation against the ledger.
 * @param canon - the story-canon ledger.
 * @param checklists - configured checklist overrides for phase entries.
 * @param rawInput - the invocation's raw input.
 * @returns the command result; parse failures settle as errors without
 *   touching the ledger.
 */
async function runPhaseCommand(
  canon: StoryCanonService,
  checklists: NovelPhaseChecklistOverrides,
  rawInput: string,
): Promise<CommandResult> {
  const request = parsePhaseLine(rawInput)
  if (typeof request === 'string') return { kind: 'error', text: request }
  switch (request.kind) {
    case 'status':
      return phaseStatusResult(canon)
    case 'set':
      return setPhaseResult(canon, checklists, request.phase)
    case 'toggle':
      return toggleChecklistResult(canon, request.index, request.done)
    default: {
      const unreachable: never = request
      throw new Error(`unhandled /novel-phase request kind: ${String(unreachable)}`)
    }
  }
}

/**
 * Build the status result: the current phase, its description, and the full
 * checklist with done/open marks.
 * @param canon - the story-canon ledger.
 * @returns the human-facing status text.
 */
async function phaseStatusResult(canon: StoryCanonService): Promise<CommandResult> {
  const phase = await canon.getPhase()
  const position = NOVEL_PHASE_ORDER.indexOf(phase.current) + 1
  const lines = [
    `Novel phase ${position}/${NOVEL_PHASE_ORDER.length}: ${phase.current} — ${NOVEL_PHASE_DESCRIPTIONS[phase.current]}`,
    'Checklist:',
    ...phase.checklist.map((entry, index) => `${index + 1}. [${entry.done ? 'x' : ' '}] ${entry.item}`),
  ]
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * Enter a phase: write the phase record built from the configured or built-in
 * checklist template, resetting every item to open.
 * @param canon - the story-canon ledger.
 * @param checklists - configured checklist overrides.
 * @param phase - the phase to enter.
 * @returns the confirmation text.
 */
async function setPhaseResult(
  canon: StoryCanonService,
  checklists: NovelPhaseChecklistOverrides,
  phase: NovelPhase,
): Promise<CommandResult> {
  const record = phaseRecordFor(phase, checklists)
  await canon.setPhase(record)
  const position = NOVEL_PHASE_ORDER.indexOf(phase) + 1
  return {
    kind: 'success',
    text: `Novel phase set to "${phase}" (${position}/${NOVEL_PHASE_ORDER.length}). Acceptance checklist reset to ${record.checklist.length} open item(s).`,
  }
}

/**
 * Mark one checklist item of the current phase done or open. The edit is a
 * read-modify-write over the whole phase record (the contract offers no
 * per-item transform): two commands racing inside the read window settle
 * last-write-wins, which human-paced commands do not produce.
 * @param canon - the story-canon ledger.
 * @param index - 1-based checklist item number.
 * @param done - the item's next state.
 * @returns the confirmation text, or an error result when the item number is
 *   out of range.
 */
async function toggleChecklistResult(canon: StoryCanonService, index: number, done: boolean): Promise<CommandResult> {
  const phase = await canon.getPhase()
  const entry = phase.checklist[index - 1]
  if (entry === undefined) {
    return {
      kind: 'error',
      text: `/novel-phase: checklist item ${index} does not exist; "${phase.current}" has ${phase.checklist.length} item(s).`,
    }
  }
  await canon.setPhase({
    current: phase.current,
    checklist: phase.checklist.map((existing, position) => position === index - 1 ? { item: existing.item, done } : existing),
  })
  return {
    kind: 'success',
    text: `Checklist item ${index} of "${phase.current}" marked ${done ? 'done' : 'open'}: ${entry.item}`,
  }
}

// ---------------------------------------------------------------------------
// /novel-canon-dump
// ---------------------------------------------------------------------------

/**
 * Render the read-only ledger dump: the phase header, then per-table counts
 * and entry titles from the truth-stripped public views, truncated at
 * `dumpItemsPerTable` entries per table.
 * @param canon - the story-canon ledger.
 * @param dumpItemsPerTable - maximum entries listed per table.
 * @returns the human-facing dump text.
 */
async function renderLedgerDump(canon: StoryCanonService, dumpItemsPerTable: number): Promise<string> {
  const [clues, characters, timeline, chapters, tricks, phase] = await Promise.all([
    canon.listClues('public'),
    canon.listCharacters('public'),
    canon.listTimelineEvents('public'),
    canon.listChapters('public'),
    canon.listTricks('public'),
    canon.getPhase(),
  ])
  const position = NOVEL_PHASE_ORDER.indexOf(phase.current) + 1
  const lines = [
    `story-canon ledger — phase ${phase.current} (${position}/${NOVEL_PHASE_ORDER.length}), public view`,
    ...dumpSection('clues', clues, dumpItemsPerTable, clue =>
      `${clue.id} ${clue.title} [${clue.status}]${clue.isRedHerring ? ' (red herring)' : ''}`),
    ...dumpSection('characters', characters, dumpItemsPerTable, character =>
      `${character.id} ${character.aliases.join(' / ') || '(unnamed)'}`),
    ...dumpSection('timeline', timeline, dumpItemsPerTable, event =>
      `${event.id} ${event.time} — ${event.event}`),
    ...dumpSection('chapters', chapters, dumpItemsPerTable, chapter =>
      `${chapter.id} ${chapter.path} [${chapter.status}, ${chapter.wordCount} words]`),
    ...dumpSection('tricks', tricks, dumpItemsPerTable, trick =>
      `${trick.id} ${trick.title} [${trick.status}]`),
  ]
  return lines.join('\n')
}

/**
 * Render one table section: the count line, the rendered entries, and a
 * truncation line when entries were cut.
 * @param table - table name for the header.
 * @param records - the table's records.
 * @param dumpItemsPerTable - maximum entries to render.
 * @param render - entry renderer.
 * @returns the section's lines.
 */
function dumpSection<T>(
  table: string,
  records: readonly T[],
  dumpItemsPerTable: number,
  render: (record: T) => string,
): string[] {
  const lines = [`${table}: ${records.length}`]
  const listed = records.slice(0, dumpItemsPerTable)
  for (const record of listed) lines.push(`  - ${render(record)}`)
  if (records.length > listed.length) {
    lines.push(`  … ${records.length - listed.length} more`)
  }
  return lines
}

// ---------------------------------------------------------------------------
// Command definitions and plugin wiring
// ---------------------------------------------------------------------------

/** Plugin-owned identity of `/novel-phase`, for identity-based client behavior. */
const NOVEL_PHASE_COMMAND_ID = brandString<CommandDefinitionId>('@local/dsh-plugin-novel/novel-phase')

/** Plugin-owned identity of `/novel-canon-dump`, for identity-based client behavior. */
const NOVEL_CANON_DUMP_COMMAND_ID = brandString<CommandDefinitionId>('@local/dsh-plugin-novel/novel-canon-dump')

/**
 * Build the `/novel-phase` command definition: the human's direct phase
 * control over the ledger's phase global.
 * @param canon - the story-canon ledger.
 * @param checklists - configured checklist overrides for phase entries.
 * @returns the registration for `ctx.commands.register`.
 */
function novelPhaseCommand(canon: StoryCanonService, checklists: NovelPhaseChecklistOverrides): CommandDefinition {
  return {
    definitionId: NOVEL_PHASE_COMMAND_ID,
    name: 'novel-phase',
    description: 'Show or switch the mystery-writing phase and its acceptance checklist',
    input: { hint: '[<phase> | set <phase> | check <n> | uncheck <n>]' },
    handler: ({ rawInput }) => runPhaseCommand(canon, checklists, rawInput),
  }
}

/**
 * Build the `/novel-canon-dump` command definition: the read-only text dump of
 * the ledger's table counts and entry titles.
 * @param canon - the story-canon ledger.
 * @param dumpItemsPerTable - maximum entries listed per table.
 * @returns the registration for `ctx.commands.register`.
 */
function novelCanonDumpCommand(canon: StoryCanonService, dumpItemsPerTable: number): CommandDefinition {
  return {
    definitionId: NOVEL_CANON_DUMP_COMMAND_ID,
    name: 'novel-canon-dump',
    description: 'Dump story-canon ledger table counts and entry titles as text',
    handler: async () => ({ kind: 'success', text: await renderLedgerDump(canon, dumpItemsPerTable) }),
  }
}

/**
 * Apply the novel human commands: resolve the config, then register
 * `/novel-phase` and `/novel-canon-dump` through a soft commands child, so the
 * plugin loads without registering anything on surfaces without a command
 * registry.
 * @param ctx - plugin context with `storyCanon` available.
 * @param config - validated plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const canon = ctx.storyCanon
  const resolved = resolveConfig(config)
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register(novelPhaseCommand(canon, resolved.checklists))
    commandCtx.commands.register(novelCanonDumpCommand(canon, resolved.dumpItemsPerTable))
  })
}
