/**
 * Model-facing `canon_*` tools over the story-canon ledger (`ctx.storyCanon`).
 * A function plugin instantiated once per deployment row: the `view` config
 * selects which side of the ledger the instance serves, and the `tools`
 * switches trim the mounted tool set.
 *
 * Truth isolation is enforced twice. The service layer projects every public
 * read through the `project*` functions of `story-canon-def.ts` (field-by-field
 * public-view literals); this layer re-applies the same projection to every
 * read result before it reaches the model, so a service-layer regression
 * cannot leak truth-side fields. Writer-facing instances mount with
 * `view: 'public'`; the write tools are truth-side operations and fail loud at
 * load when enabled on a public instance.
 *
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, TOOL_ABORTED, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { DomainError } from '@deepseek-ai/dsh-storage-domain'
import {
  CharacterId,
  ChapterId,
  ClueId,
  TimelineId,
  TrickId,
  projectChapter,
  projectCharacter,
  projectClue,
  projectTimelineEvent,
  projectTrick,
} from './story-canon-def.ts'
import type {
  CanonView,
  ChapterPublicView,
  ChapterRecord,
  CharacterPublicView,
  CharacterRecord,
  CluePublicView,
  ClueRecord,
  StoryCanonService,
  TimelineEventRecord,
  TrickFallbackAnswer,
  TrickPublicView,
  TrickRecord,
} from './story-canon-def.ts'

/** Cordis plugin name. */
export const name = 'canon-tools'

/** Services required to register and execute the canon tools. */
export const inject = ['tools', 'storyCanon']

/** One ledger table the read tools address. */
export type CanonKind = 'clue' | 'character' | 'timeline' | 'chapter' | 'trick'

/** The ledger tables in `canon_get`/`canon_search` parameter order. */
const CANON_KINDS = ['clue', 'character', 'timeline', 'chapter', 'trick'] as const

/** Stable tool-failure code: a read, update, or link named a record id that does not exist. */
export const CANON_RECORD_NOT_FOUND = 'CANON_RECORD_NOT_FOUND'

/** Stable tool-failure code: a written record referenced ledger ids that do not exist. */
export const CANON_UNKNOWN_REF = 'CANON_UNKNOWN_REF'

/** Stable tool-failure code: a link would corrupt ledger integrity (self-reference or `dependsOn` cycle). */
export const CANON_INVALID_LINK = 'CANON_INVALID_LINK'

/** Stable load-failure code: an instance's config violates a mount-time rule (limits, view/tool contradictions). */
export const CANON_TOOLS_INVALID_CONFIG = 'CANON_TOOLS_INVALID_CONFIG'

/** Tool switches of one instance. Read tools default on; write tools default on for `view: 'truth'` instances and are refused on `view: 'public'` instances. */
export interface CanonToolSwitches {
  /** Mount `canon_get`. */
  get?: boolean
  /** Mount `canon_search`. */
  search?: boolean
  /** Mount `clue_add` (truth views only). */
  clueAdd?: boolean
  /** Mount `clue_update` (truth views only). */
  clueUpdate?: boolean
  /** Mount `clue_link` (truth views only). */
  clueLink?: boolean
  /** Mount `character_add` (truth views only). */
  characterAdd?: boolean
  /** Mount `character_update` (truth views only). */
  characterUpdate?: boolean
  /** Mount `timeline_add` (truth views only). */
  timelineAdd?: boolean
  /** Mount `chapter_register` (truth views only). */
  chapterRegister?: boolean
  /** Mount `trick_add` (truth views only). */
  trickAdd?: boolean
  /** Mount `trick_update` (truth views only). */
  trickUpdate?: boolean
}

/** Plugin configuration of one canon-tools instance. */
export interface Config {
  /**
   * Which side of the ledger this instance serves. `'public'` (the default)
   * strips every truth-side field from read results and mounts no write
   * tools; `'truth'` serves full records and mounts the write tools. The
   * choice belongs to the deployment (preset-scoped plugin rows), not to the
   * model: no tool parameter can widen the view.
   */
  view: 'public' | 'truth'
  /** Per-tool switches; omitted tools use the default documented per field. */
  tools?: CanonToolSwitches
  /** Default `canon_search` page size. */
  searchDefaultLimit: number
  /** Hard cap for the `canon_search` `limit` parameter. */
  searchMaxLimit: number
}

/** Schemastery configuration for the canon-tools rows. */
export const Config: z<Config> = z.object({
  view: z.union(['public', 'truth'] as const).default('public'),
  tools: z.object({
    get: z.boolean(),
    search: z.boolean(),
    clueAdd: z.boolean(),
    clueUpdate: z.boolean(),
    clueLink: z.boolean(),
    characterAdd: z.boolean(),
    characterUpdate: z.boolean(),
    timelineAdd: z.boolean(),
    chapterRegister: z.boolean(),
    trickAdd: z.boolean(),
    trickUpdate: z.boolean(),
  }).default({}),
  searchDefaultLimit: z.number().default(20),
  searchMaxLimit: z.number().default(200),
})

/** Write-capable tool switches; enabling any of them on a public instance is a load-time misconfiguration. */
const WRITE_TOOL_KEYS = [
  'clueAdd', 'clueUpdate', 'clueLink', 'characterAdd', 'characterUpdate',
  'timelineAdd', 'chapterRegister', 'trickAdd', 'trickUpdate',
] as const

/** A referenced ledger record to verify before a write lands. */
interface CanonRef {
  /** Table the referenced ids live in. */
  kind: CanonKind
  /** Referenced ids, already trimmed. */
  ids: readonly string[]
  /** Parameter the ids came from, for the error message. */
  field: string
}

// ---------------------------------------------------------------------------
// Output schemas (ValueSchemaSpec DSL; `as const` keeps the literal types the
// tool DSL compiles and validates against)
// ---------------------------------------------------------------------------

/** Public clue fields; the truth variant appends `truth`. */
const CLUE_PUBLIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    surface: { type: 'string' },
    status: { type: 'string', enum: ['planted', 'echoed', 'resolved'] },
    plantedIn: { type: 'array', items: { type: 'string' } },
    echoedIn: { type: 'array', items: { type: 'string' } },
    resolvedIn: { type: 'string' },
    fairPlay: { type: 'string', enum: ['visible', 'implicit'] },
    isRedHerring: { type: 'boolean' },
    dependsOn: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
  },
} as const

/** Full clue record as the truth view serves it. */
const CLUE_TRUTH_SCHEMA = {
  ...CLUE_PUBLIC_SCHEMA,
  properties: { ...CLUE_PUBLIC_SCHEMA.properties, truth: { type: 'string' } },
} as const

/** Public character fields; the truth variant appends `secrets`. */
const CHARACTER_PUBLIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    aliases: { type: 'array', items: { type: 'string' } },
    publicInfo: { type: 'string' },
    whereAbouts: { type: 'array', items: { type: 'string' } },
    voice: { type: 'string' },
  },
} as const

/** Full character record as the truth view serves it. */
const CHARACTER_TRUTH_SCHEMA = {
  ...CHARACTER_PUBLIC_SCHEMA,
  properties: { ...CHARACTER_PUBLIC_SCHEMA.properties, secrets: { type: 'string' } },
} as const

/** Timeline event; the table carries no truth-side fields, so both views serve the same shape. */
const TIMELINE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    time: { type: 'string' },
    event: { type: 'string' },
    sources: { type: 'array', items: { type: 'string' } },
    involves: { type: 'array', items: { type: 'string' } },
    contradicts: { type: 'array', items: { type: 'string' } },
  },
} as const

/** Public chapter fields; the truth variant appends the audit history. */
const CHAPTER_PUBLIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    path: { type: 'string' },
    status: { type: 'string', enum: ['draft', 'reviewed', 'accepted'] },
    wordCount: { type: 'integer' },
    summary: { type: 'string' },
  },
} as const

/** Full chapter record as the truth view serves it, including audit verdicts. */
const CHAPTER_TRUTH_SCHEMA = {
  ...CHAPTER_PUBLIC_SCHEMA,
  properties: {
    ...CHAPTER_PUBLIC_SCHEMA.properties,
    auditVerdicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          auditor: { type: 'string' },
          verdict: { type: 'string', enum: ['pass', 'revise', 'fail'] },
          findings: { type: 'array', items: { type: 'string' } },
          auditedAt: { type: 'string' },
        },
      },
    },
  },
} as const

/** Public trick fields; the truth variant appends the solution internals. */
const TRICK_PUBLIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    surface: { type: 'string' },
    clueLinks: { type: 'array', items: { type: 'string' } },
    trickLinks: { type: 'array', items: { type: 'string' } },
    status: { type: 'string', enum: ['drafting', 'verified', 'locked'] },
  },
} as const

/** Full trick dossier as the truth view serves it. */
const TRICK_TRUTH_SCHEMA = {
  ...TRICK_PUBLIC_SCHEMA,
  properties: {
    ...TRICK_PUBLIC_SCHEMA.properties,
    intendedSolution: { type: 'string' },
    fallbackAnswers: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          answer: { type: 'string' },
          countermeasure: { type: 'string' },
        },
      },
    },
    invariants: { type: 'array', items: { type: 'string' } },
  },
} as const

/**
 * Author-facing property map of one ledger table's record schema, viewed
 * uniformly across kinds and views. The compiled schema still carries each
 * branch's exact per-kind fields; this union exists so the two read tools can
 * share one generated-branch shape and one execute body.
 */
type CanonRecordProperties =
  | typeof CLUE_PUBLIC_SCHEMA['properties']
  | typeof CLUE_TRUTH_SCHEMA['properties']
  | typeof CHARACTER_PUBLIC_SCHEMA['properties']
  | typeof CHARACTER_TRUTH_SCHEMA['properties']
  | typeof TIMELINE_SCHEMA['properties']
  | typeof CHAPTER_PUBLIC_SCHEMA['properties']
  | typeof CHAPTER_TRUTH_SCHEMA['properties']
  | typeof TRICK_PUBLIC_SCHEMA['properties']
  | typeof TRICK_TRUTH_SCHEMA['properties']

/** One ledger table's author-facing record schema, viewed uniformly across kinds and views. */
type CanonRecordSchema = {
  readonly type: 'object'
  readonly additionalProperties: false
  readonly properties: CanonRecordProperties
}

/**
 * Author-facing schema of one generated `canon_get` output branch. The static
 * shape is uniform across kinds so the shared execute body satisfies it; the
 * runtime values keep each branch's exact per-kind discriminant and record
 * fields, and the compiled schema enforces them on every result.
 */
type GetBranch = {
  readonly type: 'object'
  readonly additionalProperties: false
  readonly properties: {
    readonly kind: { readonly type: 'string'; readonly required: true; readonly const: CanonKind }
    readonly view: { readonly type: 'string'; readonly required: true; readonly const: CanonView }
    readonly record: { readonly type: 'object'; readonly additionalProperties: false; readonly required: true; readonly properties: CanonRecordProperties }
  }
}

/**
 * Author-facing schema of one generated `canon_search` output branch; the
 * uniform-shape note on {@link GetBranch} applies here too.
 */
type SearchBranch = {
  readonly type: 'object'
  readonly additionalProperties: false
  readonly properties: {
    readonly kind: { readonly type: 'string'; readonly required: true; readonly const: CanonKind }
    readonly view: { readonly type: 'string'; readonly required: true; readonly const: CanonView }
    readonly records: { readonly type: 'array'; readonly required: true; readonly items: CanonRecordSchema }
    readonly total: { readonly type: 'integer'; readonly required: true }
    readonly truncated: { readonly type: 'boolean'; readonly required: true }
  }
}

/** Read-tool output branches for one view: one branch per ledger table, in {@link CANON_KINDS} order. */
type ReadBranches<B> = readonly [B, B, B, B, B]

/** Per-kind record schema pair the read-tool branches embed, keyed in {@link CANON_KINDS} order. */
const KIND_RECORD_SCHEMAS: Record<CanonKind, { public: CanonRecordSchema; truth: CanonRecordSchema }> = {
  clue: { public: CLUE_PUBLIC_SCHEMA, truth: CLUE_TRUTH_SCHEMA },
  character: { public: CHARACTER_PUBLIC_SCHEMA, truth: CHARACTER_TRUTH_SCHEMA },
  timeline: { public: TIMELINE_SCHEMA, truth: TIMELINE_SCHEMA },
  chapter: { public: CHAPTER_PUBLIC_SCHEMA, truth: CHAPTER_TRUTH_SCHEMA },
  trick: { public: TRICK_PUBLIC_SCHEMA, truth: TRICK_TRUTH_SCHEMA },
}

/**
 * Build one `canon_get` output branch: the kind and view discriminants plus
 * one table's record schema.
 * @param kind - ledger table the branch serves.
 * @param view - instance view the branch discriminates.
 * @param record - the table's record schema for that view.
 * @returns the branch object.
 */
function getBranch(kind: CanonKind, view: CanonView, record: CanonRecordSchema): GetBranch {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string', required: true, const: kind },
      view: { type: 'string', required: true, const: view },
      record: { ...record, required: true as const },
    },
  }
}

/**
 * Build one `canon_search` output branch: the discriminants plus the paged
 * record list of one table and view.
 * @param kind - ledger table the branch serves.
 * @param view - instance view the branch discriminates.
 * @param record - the table's record schema for that view.
 * @returns the branch object.
 */
function searchBranch(kind: CanonKind, view: CanonView, record: CanonRecordSchema): SearchBranch {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string', required: true, const: kind },
      view: { type: 'string', required: true, const: view },
      records: { type: 'array', required: true, items: record },
      total: { type: 'integer', required: true },
      truncated: { type: 'boolean', required: true },
    },
  }
}

/** `canon_get` output branches per view. */
const GET_BRANCHES: Record<CanonView, ReadBranches<GetBranch>> = {
  public: [
    getBranch('clue', 'public', KIND_RECORD_SCHEMAS.clue.public),
    getBranch('character', 'public', KIND_RECORD_SCHEMAS.character.public),
    getBranch('timeline', 'public', KIND_RECORD_SCHEMAS.timeline.public),
    getBranch('chapter', 'public', KIND_RECORD_SCHEMAS.chapter.public),
    getBranch('trick', 'public', KIND_RECORD_SCHEMAS.trick.public),
  ],
  truth: [
    getBranch('clue', 'truth', KIND_RECORD_SCHEMAS.clue.truth),
    getBranch('character', 'truth', KIND_RECORD_SCHEMAS.character.truth),
    getBranch('timeline', 'truth', KIND_RECORD_SCHEMAS.timeline.truth),
    getBranch('chapter', 'truth', KIND_RECORD_SCHEMAS.chapter.truth),
    getBranch('trick', 'truth', KIND_RECORD_SCHEMAS.trick.truth),
  ],
}

/** `canon_search` output branches per view. */
const SEARCH_BRANCHES: Record<CanonView, ReadBranches<SearchBranch>> = {
  public: [
    searchBranch('clue', 'public', KIND_RECORD_SCHEMAS.clue.public),
    searchBranch('character', 'public', KIND_RECORD_SCHEMAS.character.public),
    searchBranch('timeline', 'public', KIND_RECORD_SCHEMAS.timeline.public),
    searchBranch('chapter', 'public', KIND_RECORD_SCHEMAS.chapter.public),
    searchBranch('trick', 'public', KIND_RECORD_SCHEMAS.trick.public),
  ],
  truth: [
    searchBranch('clue', 'truth', KIND_RECORD_SCHEMAS.clue.truth),
    searchBranch('character', 'truth', KIND_RECORD_SCHEMAS.character.truth),
    searchBranch('timeline', 'truth', KIND_RECORD_SCHEMAS.timeline.truth),
    searchBranch('chapter', 'truth', KIND_RECORD_SCHEMAS.chapter.truth),
    searchBranch('trick', 'truth', KIND_RECORD_SCHEMAS.trick.truth),
  ],
}

/** Write tools return the full stored record; only truth-view instances mount them. */
const CLUE_WRITE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'clue' },
    id: { type: 'string', required: true },
    record: { ...CLUE_TRUTH_SCHEMA, required: true },
  },
} as const

/** `clue_link` additionally reports the relation, target, and direction. */
const CLUE_LINK_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'clue' },
    id: { type: 'string', required: true },
    relation: { type: 'string', required: true, enum: ['plantedIn', 'echoedIn', 'resolvedIn', 'dependsOn'] },
    target: { type: 'string', required: true },
    removed: { type: 'boolean', required: true },
    record: { ...CLUE_TRUTH_SCHEMA, required: true },
  },
} as const

const CHARACTER_WRITE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'character' },
    id: { type: 'string', required: true },
    record: { ...CHARACTER_TRUTH_SCHEMA, required: true },
  },
} as const

const TIMELINE_WRITE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'timeline' },
    id: { type: 'string', required: true },
    record: { ...TIMELINE_SCHEMA, required: true },
  },
} as const

const CHAPTER_WRITE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'chapter' },
    id: { type: 'string', required: true },
    created: { type: 'boolean', required: true },
    record: { ...CHAPTER_TRUTH_SCHEMA, required: true },
  },
} as const

const TRICK_WRITE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'trick' },
    id: { type: 'string', required: true },
    record: { ...TRICK_TRUTH_SCHEMA, required: true },
  },
} as const

/** Shared `kind` parameter of the two read tools. */
const KIND_PARAM = {
  type: 'string',
  required: true,
  enum: [...CANON_KINDS],
  description: 'Ledger table to address: clue, character, timeline (event), chapter, or trick (dossier).',
} as const

/** Shared model-facing renderer: one lossless JSON text block. */
const renderJson = (_args: unknown, value: unknown): ContentBlock[] => [
  { type: 'text', text: JSON.stringify(value) },
]

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Generate one storage key.
 * @param prefix - record family (`clue`, `chapter`, …).
 * @returns a collision-free id of the form `<prefix>-<uuid>`.
 */
function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`
}

/**
 * Trim one required text field and record a violation when it is blank.
 * @param field - parameter name for the violation message.
 * @param value - model-supplied value.
 * @param violations - accumulator the caller turns into one `ToolArgsError`.
 * @returns the trimmed value (blank when a violation was recorded).
 */
function requireText(field: string, value: string, violations: string[]): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) violations.push(`${field} must be a non-empty string`)
  return trimmed
}

/**
 * Trim every entry of a required string-list field and record violations for blank entries.
 * @param field - parameter name for the violation messages.
 * @param values - model-supplied list.
 * @param violations - accumulator the caller turns into one `ToolArgsError`.
 * @returns the trimmed list (entries kept verbatim when blank, so the caller can report once).
 */
function requireTextList(field: string, values: readonly string[], violations: string[]): string[] {
  return values.map((value, index) => {
    const trimmed = value.trim()
    if (trimmed.length === 0) violations.push(`${field}[${index}] must be a non-empty string`)
    return trimmed
  })
}

/**
 * Validate one chapter path: relative, slash-separated, inside the novel project directory.
 * @param value - model-supplied path.
 * @param violations - accumulator the caller turns into one `ToolArgsError`.
 * @returns the trimmed path.
 */
function requireChapterPath(value: string, violations: string[]): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    violations.push('path must be a non-empty string')
    return trimmed
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed) || trimmed.includes('\\')) {
    violations.push(`path must be relative to the novel project directory without backslashes, got '${trimmed}'`)
  }
  const segments = trimmed.split('/')
  if (segments.includes('.') || segments.includes('..')) {
    violations.push(`path must stay inside the novel project directory (no '.' or '..' segments), got '${trimmed}'`)
  }
  return trimmed
}

/**
 * Whether one search haystack matches. A missing needle matches everything (plain listing).
 * @param haystack - the record's searchable text.
 * @param needle - lowercased query substring, or `undefined` to match all.
 * @returns whether the record belongs in the result page.
 */
function matchesText(haystack: string, needle: string | undefined): boolean {
  return needle === undefined || haystack.toLowerCase().includes(needle)
}

/** Searchable public text of one clue. */
const clueHaystack = (record: ClueRecord | CluePublicView): string =>
  [record.title, record.surface, record.notes].join('\n')

/** Searchable public text of one character. */
const characterHaystack = (record: CharacterRecord | CharacterPublicView): string =>
  [record.aliases.join('\n'), record.publicInfo, record.voice].join('\n')

/** Searchable text of one timeline event (no truth side). */
const timelineHaystack = (record: TimelineEventRecord): string =>
  [record.time, record.event].join('\n')

/** Searchable public text of one chapter. */
const chapterHaystack = (record: ChapterRecord | ChapterPublicView): string =>
  [record.path, record.summary].join('\n')

/** Searchable public text of one trick dossier. */
const trickHaystack = (record: TrickRecord | TrickPublicView): string =>
  [record.title, record.surface].join('\n')

/** Searchable truth-side text of one clue (truth view only). */
const clueTruthHaystack = (record: ClueRecord): string => [clueHaystack(record), record.truth].join('\n')

/** Searchable truth-side text of one character (truth view only). */
const characterTruthHaystack = (record: CharacterRecord): string =>
  [characterHaystack(record), record.secrets].join('\n')

/** Searchable truth-side text of one chapter: its audit findings (truth view only). */
const chapterTruthHaystack = (record: ChapterRecord): string =>
  [chapterHaystack(record), ...record.auditVerdicts.map(verdict => [verdict.auditor, ...verdict.findings].join('\n'))].join('\n')

/** Searchable truth-side text of one trick dossier (truth view only). */
const trickTruthHaystack = (record: TrickRecord): string =>
  [
    trickHaystack(record),
    record.intendedSolution,
    ...record.fallbackAnswers.map(fallback => [fallback.answer, fallback.countermeasure].join('\n')),
    ...record.invariants,
  ].join('\n')

/**
 * Add or remove one branded id in a link list, keeping order and uniqueness.
 * @param list - current links.
 * @param target - id to add or remove.
 * @param remove - `true` removes the id, `false` appends it when absent.
 * @returns the next list (a fresh array in both directions).
 */
function adjustLinks<K extends string>(list: readonly K[], target: K, remove: boolean): K[] {
  if (remove) return list.filter(entry => entry !== target)
  return list.some(entry => entry === target) ? [...list] : [...list, target]
}

/**
 * Drop the optional `resolvedIn` key from one clue, preserving every other field.
 * @param current - clue to rebuild.
 * @returns the clue without a `resolvedIn` property.
 */
function withoutResolvedIn(current: ClueRecord): ClueRecord {
  const { resolvedIn: _resolvedIn, ...rest } = current
  return rest
}

/**
 * Throw the stable not-found failure for one record id.
 * @param kind - ledger table the id was expected in.
 * @param id - the missing id.
 * @returns never; throws {@link HarnessError} with code `CANON_RECORD_NOT_FOUND`.
 */
function recordNotFound(kind: CanonKind, id: string): never {
  throw new HarnessError(
    `${kind} '${id}' does not exist in the story canon ledger; use canon_search (kind='${kind}') to list existing ids.`,
    CANON_RECORD_NOT_FOUND,
  )
}

/**
 * Verify every referenced ledger record exists before a write lands.
 * @param canon - the story-canon service.
 * @param refs - referenced ids grouped by table and parameter.
 * @returns never; throws {@link HarnessError} with code `CANON_UNKNOWN_REF` listing every missing id.
 */
async function assertRefsExist(canon: StoryCanonService, refs: readonly CanonRef[]): Promise<void> {
  const missing: string[] = []
  for (const ref of refs) {
    for (const id of ref.ids) {
      if (!(await recordExists(canon, ref.kind, id))) missing.push(`${ref.field}: ${ref.kind} '${id}'`)
    }
  }
  if (missing.length > 0) {
    throw new HarnessError(
      `unknown ledger references: ${missing.join('; ')}. Register referenced records first `
        + '(chapter_register, clue_add, character_add, timeline_add, trick_add) or find ids with canon_search.',
      CANON_UNKNOWN_REF,
    )
  }
}

/** Existence probe per ledger table; existence is view-independent, so the public view serves it. */
const RECORD_EXISTS: Record<CanonKind, (canon: StoryCanonService, id: string) => Promise<boolean>> = {
  clue: (canon, id) => canon.getClue(ClueId(id)).then(record => record !== undefined),
  character: (canon, id) => canon.getCharacter(CharacterId(id)).then(record => record !== undefined),
  timeline: (canon, id) => canon.getTimelineEvent(TimelineId(id)).then(record => record !== undefined),
  chapter: (canon, id) => canon.getChapter(ChapterId(id)).then(record => record !== undefined),
  trick: (canon, id) => canon.getTrick(TrickId(id)).then(record => record !== undefined),
}

/**
 * Probe one ledger record's existence.
 * @param canon - the story-canon service.
 * @param kind - ledger table to probe.
 * @param id - record key.
 * @returns whether the record exists.
 */
async function recordExists(canon: StoryCanonService, kind: CanonKind, id: string): Promise<boolean> {
  return RECORD_EXISTS[kind](canon, id)
}

/**
 * Whether making `id` depend on `target` would close a `dependsOn` cycle.
 * Follows the existing `dependsOn` edges from `target`; `dependsOn` is a
 * public field, so the public view serves the walk.
 * @param canon - the story-canon service.
 * @param id - clue that would gain the dependency.
 * @param target - clue that would become the dependency.
 * @returns whether `id` is reachable from `target` through `dependsOn` edges.
 */
async function dependsOnCycleExists(canon: StoryCanonService, id: string, target: string): Promise<boolean> {
  const seen = new Set<string>([id])
  let frontier = [target]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const cursor of frontier) {
      if (seen.has(cursor)) return true
      seen.add(cursor)
      const record = await canon.getClue(ClueId(cursor))
      if (record !== undefined) next.push(...record.dependsOn)
    }
    frontier = next
  }
  return false
}

/**
 * Reject a call whose cancellation already fired. Storage-domain writes have
 * no cancellation surface: an abort after a write was dispatched must not
 * misreport a durable write as failed, so the entry check is the one
 * observation point and the write itself always reaches quiescence.
 * @param exec - execution context carrying the caller's signal.
 * @returns never when the signal is aborted; throws {@link HarnessError} with code `ABORTED`.
 */
function assertNotAborted(exec: ToolRunContext): void {
  if (exec.signal.aborted) {
    throw new HarnessError('canon tool call was aborted before its ledger operation started', TOOL_ABORTED)
  }
}

/** Translate the domain's atomic-update `missing-key` failure into the stable not-found tool failure. */
function isMissingKey(error: unknown): boolean {
  return error instanceof DomainError && error.code === 'missing-key'
}

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

/** Every record shape the read tools can serve, across kinds and views. */
type CanonReadRecord =
  | ClueRecord
  | CluePublicView
  | CharacterRecord
  | CharacterPublicView
  | TimelineEventRecord
  | ChapterRecord
  | ChapterPublicView
  | TrickRecord
  | TrickPublicView

/**
 * Per-table read access for the two canon read tools, keyed in
 * {@link CANON_KINDS} order. Every accessor takes the instance's view: truth
 * reads serve the stored record, public reads re-project through the
 * definition-layer `project*` functions (the tool layer's second
 * truth-isolation pass), and only truth views match truth-side search text.
 */
const KIND_READ: Record<CanonKind, {
  /** Read one record by id in the requested view, or `undefined` when absent. */
  get: (canon: StoryCanonService, id: string, view: CanonView) => Promise<CanonReadRecord | undefined>
  /** Filter one table in the requested view. */
  search: (canon: StoryCanonService, needle: string | undefined, view: CanonView) => Promise<CanonReadRecord[]>
}> = {
  clue: {
    get: async (canon, id, view) => {
      const record = await canon.getClue(ClueId(id), view)
      return record === undefined || view === 'truth' ? record : projectClue(record)
    },
    search: async (canon, needle, view) => view === 'truth'
      ? await canon.queryClues(record => matchesText(clueTruthHaystack(record), needle), 'truth')
      : (await canon.queryClues(record => matchesText(clueHaystack(record), needle), 'public')).map(projectClue),
  },
  character: {
    get: async (canon, id, view) => {
      const record = await canon.getCharacter(CharacterId(id), view)
      return record === undefined || view === 'truth' ? record : projectCharacter(record)
    },
    search: async (canon, needle, view) => view === 'truth'
      ? await canon.queryCharacters(record => matchesText(characterTruthHaystack(record), needle), 'truth')
      : (await canon.queryCharacters(record => matchesText(characterHaystack(record), needle), 'public')).map(projectCharacter),
  },
  timeline: {
    get: async (canon, id, view) => {
      const record = await canon.getTimelineEvent(TimelineId(id), view)
      return record === undefined || view === 'truth' ? record : projectTimelineEvent(record)
    },
    search: async (canon, needle, view) => view === 'truth'
      ? await canon.queryTimelineEvents(record => matchesText(timelineHaystack(record), needle), 'truth')
      : (await canon.queryTimelineEvents(record => matchesText(timelineHaystack(record), needle), 'public')).map(projectTimelineEvent),
  },
  chapter: {
    get: async (canon, id, view) => {
      const record = await canon.getChapter(ChapterId(id), view)
      return record === undefined || view === 'truth' ? record : projectChapter(record)
    },
    search: async (canon, needle, view) => view === 'truth'
      ? await canon.queryChapters(record => matchesText(chapterTruthHaystack(record), needle), 'truth')
      : (await canon.queryChapters(record => matchesText(chapterHaystack(record), needle), 'public')).map(projectChapter),
  },
  trick: {
    get: async (canon, id, view) => {
      const record = await canon.getTrick(TrickId(id), view)
      return record === undefined || view === 'truth' ? record : projectTrick(record)
    },
    search: async (canon, needle, view) => view === 'truth'
      ? await canon.queryTricks(record => matchesText(trickTruthHaystack(record), needle), 'truth')
      : (await canon.queryTricks(record => matchesText(trickHaystack(record), needle), 'public')).map(projectTrick),
  },
}

/**
 * Build `canon_get`: read one ledger record by kind and id.
 * @param canon - the story-canon service.
 * @param view - which side of the ledger this instance serves.
 * @returns the registry-ready tool definition.
 */
function canonGetTool(canon: StoryCanonService, view: CanonView): ToolDefinition {
  return defineTool({
    name: 'canon_get',
    description: 'Read one story-canon record by kind and id. Use canon_search first when you do not know the id. '
      + 'The record carries this instance\'s view: public records omit truth-side fields '
      + '(clue truth, character secrets, chapter audit verdicts, trick solution internals).',
    parameters: {
      kind: KIND_PARAM,
      id: { type: 'string', required: true, description: 'Record key as returned by canon_search or the write tools.' },
    },
    output: {
      schema: { oneOf: GET_BRANCHES[view] },
      render: renderJson,
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertNotAborted(exec)
      const { kind } = args
      const id = args.id.trim()
      // The accessor applies the second-enforcement-layer projection to
      // public reads; truth reads serve the stored record.
      const record = await KIND_READ[kind].get(canon, id, view)
      if (record === undefined) recordNotFound(kind, id)
      return { kind, view, record }
    },
  })
}

/**
 * Build `canon_search`: substring filter or plain listing over one ledger table.
 * @param canon - the story-canon service.
 * @param view - which side of the ledger this instance serves.
 * @param defaultLimit - page size when the model omits `limit`.
 * @param maxLimit - hard cap clamping the model-supplied `limit`.
 * @returns the registry-ready tool definition.
 */
function canonSearchTool(canon: StoryCanonService, view: CanonView, defaultLimit: number, maxLimit: number): ToolDefinition {
  return defineTool({
    name: 'canon_search',
    description: 'Search the story-canon ledger for records of one kind, or list them when the query is omitted. '
      + 'The case-insensitive substring matches: clue — title/surface/notes (plus truth on truth-view instances); '
      + 'character — aliases/publicInfo/voice (plus secrets on truth views); timeline — time/event; '
      + 'chapter — path/summary (plus audit findings on truth views); trick — title/surface '
      + '(plus intended solution, fallback answers, and invariants on truth views). '
      + 'Public results never match on truth-side text, so a public instance cannot discover truth content through search.',
    parameters: {
      kind: KIND_PARAM,
      query: { type: 'string', description: 'Case-insensitive substring to match; omit to list all records of the kind.' },
      limit: { type: 'integer', description: `Maximum records returned, 1 to ${maxLimit}; defaults to ${defaultLimit}.` },
    },
    output: {
      schema: { oneOf: SEARCH_BRANCHES[view] },
      render: renderJson,
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertNotAborted(exec)
      const { kind } = args
      const rawQuery = args.query?.trim()
      const needle = rawQuery === undefined || rawQuery.length === 0 ? undefined : rawQuery.toLowerCase()
      const limit = Math.min(Math.max(1, args.limit ?? defaultLimit), maxLimit)
      // The accessor matches truth-side text only on truth views and projects
      // public results (second enforcement layer).
      const all = await KIND_READ[kind].search(canon, needle, view)
      return { kind, view, total: all.length, truncated: all.length > limit, records: all.slice(0, limit) }
    },
  })
}

// ---------------------------------------------------------------------------
// Write tools (truth views only)
// ---------------------------------------------------------------------------

/**
 * Build `clue_add`: register one new clue with its reader-visible surface and real explanation.
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function clueAddTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'clue_add',
    description: 'Register a new clue: the reader-visible surface (which chapter/passage plants it, and how) '
      + 'and the real explanation it encodes (truth side; public views strip it). Reference chapters by ledger id '
      + '(register them with chapter_register first). Returns the new clue id and the stored record.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short human-facing label used in summaries and context packs.' },
      surface: { type: 'string', required: true, description: 'The reader-visible presentation: how and where the text plants the clue.' },
      truth: { type: 'string', required: true, description: 'The real explanation the clue encodes; only visible on truth-view instances.' },
      status: { type: 'string', enum: ['planted', 'echoed', 'resolved'], description: 'Planting lifecycle stage; defaults to planted.' },
      fairPlay: { type: 'string', enum: ['visible', 'implicit'], description: 'Whether the clue is shown outright or implied by mechanism; defaults to visible.' },
      isRedHerring: { type: 'boolean', description: 'Whether the clue is deliberate misdirection; defaults to false.' },
      plantedIn: { type: 'array', items: { type: 'string' }, description: 'Chapter ids that plant the clue; every id must exist.' },
      echoedIn: { type: 'array', items: { type: 'string' }, description: 'Chapter ids that re-emphasize the clue without resolving it; every id must exist.' },
      resolvedIn: { type: 'string', description: 'Chapter id that resolves the clue; must exist.' },
      dependsOn: { type: 'array', items: { type: 'string' }, description: 'Clue ids this clue depends on; every id must exist.' },
      notes: { type: 'string', description: 'Free-form working notes; defaults to empty.' },
    },
    output: { schema: CLUE_WRITE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'clue' as const
      const violations: string[] = []
      const title = requireText('title', args.title, violations)
      const surface = requireText('surface', args.surface, violations)
      const truth = requireText('truth', args.truth, violations)
      const resolvedIn = args.resolvedIn === undefined ? undefined : ChapterId(requireText('resolvedIn', args.resolvedIn, violations))
      const plantedIn = args.plantedIn === undefined ? undefined : requireTextList('plantedIn', args.plantedIn, violations).map(ChapterId)
      const echoedIn = args.echoedIn === undefined ? undefined : requireTextList('echoedIn', args.echoedIn, violations).map(ChapterId)
      const dependsOn = args.dependsOn === undefined ? undefined : requireTextList('dependsOn', args.dependsOn, violations).map(ClueId)
      if (violations.length > 0) throw new ToolArgsError(violations)
      const refs: CanonRef[] = [
        ...(plantedIn === undefined ? [] : [{ kind: 'chapter' as const, ids: plantedIn, field: 'plantedIn' }]),
        ...(echoedIn === undefined ? [] : [{ kind: 'chapter' as const, ids: echoedIn, field: 'echoedIn' }]),
        ...(resolvedIn === undefined ? [] : [{ kind: 'chapter' as const, ids: [resolvedIn], field: 'resolvedIn' }]),
        ...(dependsOn === undefined ? [] : [{ kind: 'clue' as const, ids: dependsOn, field: 'dependsOn' }]),
      ]
      await assertRefsExist(canon, refs)
      const record: ClueRecord = {
        id: ClueId(newId('clue')),
        title,
        surface,
        truth,
        status: args.status ?? 'planted',
        plantedIn: plantedIn ?? [],
        echoedIn: echoedIn ?? [],
        ...(resolvedIn !== undefined ? { resolvedIn } : {}),
        fairPlay: args.fairPlay ?? 'visible',
        isRedHerring: args.isRedHerring ?? false,
        dependsOn: dependsOn ?? [],
        notes: args.notes ?? '',
      }
      await canon.putClue(record)
      return { kind, id: record.id, record }
    },
  })
}

/**
 * Build `clue_update`: replace provided fields of one existing clue; omitted fields stay unchanged.
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function clueUpdateTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'clue_update',
    description: 'Replace fields of one existing clue by id; omitted fields stay unchanged, and list fields are '
      + 'replaced wholesale by the provided list. Pass resolvedIn: null to clear the resolution chapter. '
      + 'Referenced ids must exist.',
    parameters: {
      id: { type: 'string', required: true, description: 'Clue to update.' },
      title: { type: 'string', description: 'New label.' },
      surface: { type: 'string', description: 'New reader-visible presentation.' },
      truth: { type: 'string', description: 'New real explanation.' },
      status: { type: 'string', enum: ['planted', 'echoed', 'resolved'], description: 'New lifecycle stage.' },
      fairPlay: { type: 'string', enum: ['visible', 'implicit'], description: 'New fair-play mode.' },
      isRedHerring: { type: 'boolean', description: 'New misdirection flag.' },
      plantedIn: { type: 'array', items: { type: 'string' }, description: 'Replacement planting chapters; every id must exist.' },
      echoedIn: { type: 'array', items: { type: 'string' }, description: 'Replacement echo chapters; every id must exist.' },
      resolvedIn: {
        oneOf: [{ type: 'string' }, { type: 'null' }],
        description: 'Replacement resolution chapter (must exist), or null to clear the field.',
      },
      dependsOn: { type: 'array', items: { type: 'string' }, description: 'Replacement dependency clue ids; every id must exist.' },
      notes: { type: 'string', description: 'New working notes.' },
    },
    output: { schema: CLUE_WRITE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'clue' as const
      const violations: string[] = []
      const id = requireText('id', args.id, violations)
      const title = args.title === undefined ? undefined : requireText('title', args.title, violations)
      const surface = args.surface === undefined ? undefined : requireText('surface', args.surface, violations)
      const truth = args.truth === undefined ? undefined : requireText('truth', args.truth, violations)
      const notes = args.notes === undefined ? undefined : requireText('notes', args.notes, violations)
      const clearResolvedIn = args.resolvedIn === null
      const resolvedIn = args.resolvedIn === undefined || args.resolvedIn === null
        ? undefined
        : ChapterId(requireText('resolvedIn', args.resolvedIn, violations))
      const plantedIn = args.plantedIn === undefined ? undefined : requireTextList('plantedIn', args.plantedIn, violations).map(ChapterId)
      const echoedIn = args.echoedIn === undefined ? undefined : requireTextList('echoedIn', args.echoedIn, violations).map(ChapterId)
      const dependsOn = args.dependsOn === undefined ? undefined : requireTextList('dependsOn', args.dependsOn, violations).map(ClueId)
      if (violations.length > 0) throw new ToolArgsError(violations)
      if (dependsOn !== undefined) {
        for (const target of dependsOn) {
          if (target === id) throw new HarnessError(`clue '${id}' cannot depend on itself`, CANON_INVALID_LINK)
          if (await dependsOnCycleExists(canon, id, target)) {
            throw new HarnessError(
              `making clue '${id}' depend on clue '${target}' would create a dependsOn cycle`,
              CANON_INVALID_LINK,
            )
          }
        }
      }
      const refs: CanonRef[] = [
        ...(plantedIn === undefined ? [] : [{ kind: 'chapter' as const, ids: plantedIn, field: 'plantedIn' }]),
        ...(echoedIn === undefined ? [] : [{ kind: 'chapter' as const, ids: echoedIn, field: 'echoedIn' }]),
        ...(resolvedIn === undefined ? [] : [{ kind: 'chapter' as const, ids: [resolvedIn], field: 'resolvedIn' }]),
        ...(dependsOn === undefined ? [] : [{ kind: 'clue' as const, ids: dependsOn, field: 'dependsOn' }]),
      ]
      await assertRefsExist(canon, refs)
      try {
        const record = await canon.updateClue(ClueId(id), current => {
          const base = clearResolvedIn ? withoutResolvedIn(current) : current
          return {
            ...base,
            ...(title === undefined ? {} : { title }),
            ...(surface === undefined ? {} : { surface }),
            ...(truth === undefined ? {} : { truth }),
            ...(args.status === undefined ? {} : { status: args.status }),
            ...(args.fairPlay === undefined ? {} : { fairPlay: args.fairPlay }),
            ...(args.isRedHerring === undefined ? {} : { isRedHerring: args.isRedHerring }),
            ...(plantedIn === undefined ? {} : { plantedIn }),
            ...(echoedIn === undefined ? {} : { echoedIn }),
            ...(resolvedIn === undefined ? {} : { resolvedIn }),
            ...(dependsOn === undefined ? {} : { dependsOn }),
            ...(notes === undefined ? {} : { notes }),
          }
        })
        return { kind, id: record.id, record }
      } catch (error) {
        if (isMissingKey(error)) recordNotFound('clue', id)
        throw error
      }
    },
  })
}

/**
 * Build `clue_link`: attach or detach one chapter or clue relation of a clue.
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function clueLinkTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'clue_link',
    description: 'Link one clue to a chapter (plantedIn, echoedIn, resolvedIn) or to another clue (dependsOn); '
      + 'remove: true detaches instead. dependsOn rejects self-references and cycles. When removing a resolvedIn '
      + 'link, the target is ignored and the resolution chapter is cleared.',
    parameters: {
      id: { type: 'string', required: true, description: 'Clue to relink.' },
      relation: {
        type: 'string',
        required: true,
        enum: ['plantedIn', 'echoedIn', 'resolvedIn', 'dependsOn'],
        description: 'Which link field to change: plantedIn/echoedIn/resolvedIn address chapters, dependsOn addresses clues.',
      },
      target: { type: 'string', required: true, description: 'Chapter id (chapter relations) or clue id (dependsOn); must exist.' },
      remove: { type: 'boolean', description: 'true removes the link; defaults to false (add).' },
    },
    output: { schema: CLUE_LINK_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'clue' as const
      const violations: string[] = []
      const id = requireText('id', args.id, violations)
      const target = requireText('target', args.target, violations)
      if (violations.length > 0) throw new ToolArgsError(violations)
      const remove = args.remove === true
      if (args.relation === 'dependsOn' && !remove && target === id) {
        throw new HarnessError(`clue '${id}' cannot depend on itself`, CANON_INVALID_LINK)
      }
      // Removing a resolvedIn link ignores the target by contract, so it is not existence-checked.
      const refs: CanonRef[] = args.relation === 'resolvedIn' && remove
        ? []
        : [{ kind: args.relation === 'dependsOn' ? 'clue' : 'chapter', ids: [target], field: 'target' }]
      await assertRefsExist(canon, refs)
      if (args.relation === 'dependsOn' && !remove && await dependsOnCycleExists(canon, id, target)) {
        throw new HarnessError(
          `linking clue '${id}' to depend on clue '${target}' would create a dependsOn cycle`,
          CANON_INVALID_LINK,
        )
      }
      try {
        const record = await canon.updateClue(ClueId(id), current => {
          if (args.relation === 'resolvedIn') {
            if (remove) return withoutResolvedIn(current)
            return { ...current, resolvedIn: ChapterId(target) }
          }
          if (args.relation === 'plantedIn') {
            return { ...current, plantedIn: adjustLinks(current.plantedIn, ChapterId(target), remove) }
          }
          if (args.relation === 'echoedIn') {
            return { ...current, echoedIn: adjustLinks(current.echoedIn, ChapterId(target), remove) }
          }
          return { ...current, dependsOn: adjustLinks(current.dependsOn, ClueId(target), remove) }
        })
        return { kind, id: record.id, relation: args.relation, target, removed: remove, record }
      } catch (error) {
        if (isMissingKey(error)) recordNotFound('clue', id)
        throw error
      }
    },
  })
}

/**
 * Build `character_add`: register one character with its reader-visible profile and secret.
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function characterAddTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'character_add',
    description: 'Register a character: the names the prose may use, what a reader can know, and the secret with '
      + 'its role in the solution (truth side; public views strip it). Returns the new character id and the stored record.',
    parameters: {
      aliases: { type: 'array', required: true, items: { type: 'string' }, description: 'Names and aliases the prose may use; at least one non-empty entry.' },
      publicInfo: { type: 'string', required: true, description: 'What a reader can know about the character.' },
      secrets: { type: 'string', required: true, description: 'The character\'s secret and its role in the solution; only visible on truth-view instances.' },
      whereAbouts: { type: 'array', items: { type: 'string' }, description: 'Timeline event ids locating the character; every id must exist.' },
      voice: { type: 'string', description: 'Voice notes for drafting dialogue; defaults to empty.' },
    },
    output: { schema: CHARACTER_WRITE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'character' as const
      const violations: string[] = []
      const aliases = requireTextList('aliases', args.aliases, violations)
      if (aliases.length === 0) violations.push('aliases must contain at least one non-empty entry')
      const publicInfo = requireText('publicInfo', args.publicInfo, violations)
      const secrets = requireText('secrets', args.secrets, violations)
      const voice = args.voice === undefined ? undefined : requireText('voice', args.voice, violations)
      const whereAbouts = args.whereAbouts === undefined ? undefined : requireTextList('whereAbouts', args.whereAbouts, violations).map(TimelineId)
      if (violations.length > 0) throw new ToolArgsError(violations)
      const refs: CanonRef[] = [
        ...(whereAbouts === undefined ? [] : [{ kind: 'timeline' as const, ids: whereAbouts, field: 'whereAbouts' }]),
      ]
      await assertRefsExist(canon, refs)
      const record: CharacterRecord = {
        id: CharacterId(newId('character')),
        aliases,
        publicInfo,
        secrets,
        whereAbouts: whereAbouts ?? [],
        voice: voice ?? '',
      }
      await canon.putCharacter(record)
      return { kind, id: record.id, record }
    },
  })
}

/**
 * Build `character_update`: replace provided fields of one existing character.
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function characterUpdateTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'character_update',
    description: 'Replace fields of one existing character by id; omitted fields stay unchanged, and list fields '
      + 'are replaced wholesale by the provided list. Referenced timeline ids must exist.',
    parameters: {
      id: { type: 'string', required: true, description: 'Character to update.' },
      aliases: { type: 'array', items: { type: 'string' }, description: 'Replacement names and aliases; entries must be non-empty.' },
      publicInfo: { type: 'string', description: 'New reader-visible profile.' },
      secrets: { type: 'string', description: 'New secret and its role in the solution.' },
      whereAbouts: { type: 'array', items: { type: 'string' }, description: 'Replacement timeline event ids; every id must exist.' },
      voice: { type: 'string', description: 'New voice notes.' },
    },
    output: { schema: CHARACTER_WRITE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'character' as const
      const violations: string[] = []
      const id = requireText('id', args.id, violations)
      const aliases = args.aliases === undefined ? undefined : requireTextList('aliases', args.aliases, violations)
      const publicInfo = args.publicInfo === undefined ? undefined : requireText('publicInfo', args.publicInfo, violations)
      const secrets = args.secrets === undefined ? undefined : requireText('secrets', args.secrets, violations)
      const voice = args.voice === undefined ? undefined : requireText('voice', args.voice, violations)
      const whereAbouts = args.whereAbouts === undefined ? undefined : requireTextList('whereAbouts', args.whereAbouts, violations).map(TimelineId)
      if (violations.length > 0) throw new ToolArgsError(violations)
      const refs: CanonRef[] = [
        ...(whereAbouts === undefined ? [] : [{ kind: 'timeline' as const, ids: whereAbouts, field: 'whereAbouts' }]),
      ]
      await assertRefsExist(canon, refs)
      try {
        const record = await canon.updateCharacter(CharacterId(id), current => ({
          ...current,
          ...(aliases === undefined ? {} : { aliases }),
          ...(publicInfo === undefined ? {} : { publicInfo }),
          ...(secrets === undefined ? {} : { secrets }),
          ...(whereAbouts === undefined ? {} : { whereAbouts }),
          ...(voice === undefined ? {} : { voice }),
        }))
        return { kind, id: record.id, record }
      } catch (error) {
        if (isMissingKey(error)) recordNotFound('character', id)
        throw error
      }
    },
  })
}

/**
 * Build `timeline_add`: add one dated event of the story world.
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function timelineAddTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'timeline_add',
    description: 'Add one timeline event: a dated fact of the story world, the chapters that establish or refer to '
      + 'it, the characters involved, and optional contradictions with other events (an unresolved inconsistency '
      + 'until reconciled). Returns the new event id and the stored record.',
    parameters: {
      time: { type: 'string', required: true, description: 'When the event happens, in the story\'s own time vocabulary.' },
      event: { type: 'string', required: true, description: 'What happens.' },
      sources: { type: 'array', items: { type: 'string' }, description: 'Chapter ids that establish or refer to the event; every id must exist.' },
      involves: { type: 'array', items: { type: 'string' }, description: 'Character ids involved in the event; every id must exist.' },
      contradicts: { type: 'array', items: { type: 'string' }, description: 'Timeline event ids this one contradicts; every id must exist.' },
    },
    output: { schema: TIMELINE_WRITE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'timeline' as const
      const violations: string[] = []
      const time = requireText('time', args.time, violations)
      const event = requireText('event', args.event, violations)
      const sources = args.sources === undefined ? undefined : requireTextList('sources', args.sources, violations).map(ChapterId)
      const involves = args.involves === undefined ? undefined : requireTextList('involves', args.involves, violations).map(CharacterId)
      const contradicts = args.contradicts === undefined ? undefined : requireTextList('contradicts', args.contradicts, violations).map(TimelineId)
      if (violations.length > 0) throw new ToolArgsError(violations)
      const refs: CanonRef[] = [
        ...(sources === undefined ? [] : [{ kind: 'chapter' as const, ids: sources, field: 'sources' }]),
        ...(involves === undefined ? [] : [{ kind: 'character' as const, ids: involves, field: 'involves' }]),
        ...(contradicts === undefined ? [] : [{ kind: 'timeline' as const, ids: contradicts, field: 'contradicts' }]),
      ]
      await assertRefsExist(canon, refs)
      const record: TimelineEventRecord = {
        id: TimelineId(newId('event')),
        time,
        event,
        sources: sources ?? [],
        involves: involves ?? [],
        ...(contradicts !== undefined ? { contradicts } : {}),
      }
      await canon.putTimelineEvent(record)
      return { kind, id: record.id, record }
    },
  })
}

/**
 * Build `chapter_register`: register or refresh one chapter record (upsert by id).
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function chapterRegisterTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'chapter_register',
    description: 'Register or refresh a chapter record: file path relative to the novel project directory, draft '
      + 'status, word count, and story-so-far summary. Registration is an upsert keyed by id; refreshing keeps the '
      + 'existing audit verdicts. The chapter text itself lives on disk and is never stored here.',
    parameters: {
      id: { type: 'string', description: 'Chapter key, such as ch-03; generated when omitted. Re-registering an existing id refreshes it.' },
      path: { type: 'string', required: true, description: 'Chapter file path relative to the novel project directory; no absolute paths or dot segments.' },
      status: { type: 'string', enum: ['draft', 'reviewed', 'accepted'], description: 'Draft lifecycle stage; defaults to draft for new records.' },
      wordCount: { type: 'integer', description: 'Word count of the chapter file; defaults to 0 for new records.' },
      summary: { type: 'string', description: 'Story-so-far summary used in context packs; defaults to empty for new records.' },
    },
    output: { schema: CHAPTER_WRITE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'chapter' as const
      const violations: string[] = []
      const id = args.id === undefined ? newId('chapter') : requireText('id', args.id, violations)
      const path = requireChapterPath(args.path, violations)
      const summary = args.summary === undefined ? undefined : requireText('summary', args.summary, violations)
      if (args.wordCount !== undefined && args.wordCount < 0) violations.push(`wordCount must be >= 0, got ${args.wordCount}`)
      if (violations.length > 0) throw new ToolArgsError(violations)
      try {
        // Refresh path: the atomic transform preserves audit verdicts appended concurrently.
        const record = await canon.updateChapter(ChapterId(id), current => ({
          ...current,
          path,
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.wordCount !== undefined ? { wordCount: args.wordCount } : {}),
          ...(summary !== undefined ? { summary } : {}),
        }))
        return { kind, id: record.id, created: false, record }
      } catch (error) {
        if (!isMissingKey(error)) throw error
      }
      const record: ChapterRecord = {
        id: ChapterId(id),
        path,
        status: args.status ?? 'draft',
        wordCount: args.wordCount ?? 0,
        summary: summary ?? '',
        auditVerdicts: [],
      }
      await canon.putChapter(record)
      return { kind, id: record.id, created: true, record }
    },
  })
}

/**
 * Build `trick_add`: register one trick dossier.
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function trickAddTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'trick_add',
    description: 'Register a trick dossier: the misdirection surface the text shows, the intended solution it leads '
      + 'to (truth side; public views strip it), the clues it plants or rides on, interlocking tricks, and the '
      + 'invariants a revision must preserve. Returns the new trick id and the stored record.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short human-facing label used in summaries and context packs.' },
      surface: { type: 'string', required: true, description: 'The reader-visible presentation of the trick.' },
      intendedSolution: { type: 'string', required: true, description: 'The intended solution the trick leads to; only visible on truth-view instances.' },
      clueLinks: { type: 'array', items: { type: 'string' }, description: 'Clue ids this trick plants or rides on; every id must exist.' },
      trickLinks: { type: 'array', items: { type: 'string' }, description: 'Other trick ids this one interlocks with; every id must exist.' },
      invariants: { type: 'array', items: { type: 'string' }, description: 'Sentences, mechanisms, and surface presentations a revision must preserve; entries must be non-empty.' },
      status: { type: 'string', enum: ['drafting', 'verified', 'locked'], description: 'Working stage; defaults to drafting.' },
    },
    output: { schema: TRICK_WRITE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'trick' as const
      const violations: string[] = []
      const title = requireText('title', args.title, violations)
      const surface = requireText('surface', args.surface, violations)
      const intendedSolution = requireText('intendedSolution', args.intendedSolution, violations)
      const invariants = args.invariants === undefined ? undefined : requireTextList('invariants', args.invariants, violations)
      const clueLinks = args.clueLinks === undefined ? undefined : requireTextList('clueLinks', args.clueLinks, violations).map(ClueId)
      const trickLinks = args.trickLinks === undefined ? undefined : requireTextList('trickLinks', args.trickLinks, violations).map(TrickId)
      if (violations.length > 0) throw new ToolArgsError(violations)
      const refs: CanonRef[] = [
        ...(clueLinks === undefined ? [] : [{ kind: 'clue' as const, ids: clueLinks, field: 'clueLinks' }]),
        ...(trickLinks === undefined ? [] : [{ kind: 'trick' as const, ids: trickLinks, field: 'trickLinks' }]),
      ]
      await assertRefsExist(canon, refs)
      const record: TrickRecord = {
        id: TrickId(newId('trick')),
        title,
        surface,
        intendedSolution,
        fallbackAnswers: [],
        clueLinks: clueLinks ?? [],
        trickLinks: trickLinks ?? [],
        invariants: invariants ?? [],
        status: args.status ?? 'drafting',
      }
      await canon.putTrick(record)
      return { kind, id: record.id, record }
    },
  })
}

/**
 * Build `trick_update`: replace provided fields of one existing trick dossier and append fallback answers.
 * @param canon - the story-canon service.
 * @returns the registry-ready tool definition.
 */
function trickUpdateTool(canon: StoryCanonService): ToolDefinition {
  return defineTool({
    name: 'trick_update',
    description: 'Replace fields of one existing trick dossier by id; omitted fields stay unchanged, and list fields '
      + 'are replaced wholesale. addFallbackAnswer appends one anticipated reader solution and its countermeasure to '
      + 'the dossier instead of touching any other field. Referenced ids must exist.',
    parameters: {
      id: { type: 'string', required: true, description: 'Trick to update.' },
      title: { type: 'string', description: 'New label.' },
      surface: { type: 'string', description: 'New reader-visible presentation.' },
      intendedSolution: { type: 'string', description: 'New intended solution.' },
      status: { type: 'string', enum: ['drafting', 'verified', 'locked'], description: 'New working stage.' },
      clueLinks: { type: 'array', items: { type: 'string' }, description: 'Replacement clue ids; every id must exist.' },
      trickLinks: { type: 'array', items: { type: 'string' }, description: 'Replacement interlocked trick ids; every id must exist and cannot include the updated trick itself.' },
      invariants: { type: 'array', items: { type: 'string' }, description: 'Replacement invariants; entries must be non-empty.' },
      addFallbackAnswer: {
        type: 'object',
        additionalProperties: false,
        description: 'Append one anticipated unexpected reader solution and how the draft closes it.',
        properties: {
          answer: { type: 'string', required: true, description: 'The unexpected solution a reader could construct from the planted surface.' },
          countermeasure: { type: 'string', required: true, description: 'How the draft closes that hole without breaking the planted clue.' },
        },
      },
    },
    output: { schema: TRICK_WRITE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      assertNotAborted(exec)
      const kind = 'trick' as const
      const violations: string[] = []
      const id = requireText('id', args.id, violations)
      const title = args.title === undefined ? undefined : requireText('title', args.title, violations)
      const surface = args.surface === undefined ? undefined : requireText('surface', args.surface, violations)
      const intendedSolution = args.intendedSolution === undefined ? undefined : requireText('intendedSolution', args.intendedSolution, violations)
      const invariants = args.invariants === undefined ? undefined : requireTextList('invariants', args.invariants, violations)
      const addFallback: TrickFallbackAnswer | undefined = args.addFallbackAnswer === undefined
        ? undefined
        : {
          answer: requireText('addFallbackAnswer.answer', args.addFallbackAnswer.answer, violations),
          countermeasure: requireText('addFallbackAnswer.countermeasure', args.addFallbackAnswer.countermeasure, violations),
        }
      if (violations.length > 0) throw new ToolArgsError(violations)
      const clueLinks = args.clueLinks === undefined ? undefined : requireTextList('clueLinks', args.clueLinks, violations).map(ClueId)
      const trickLinks = args.trickLinks === undefined ? undefined : requireTextList('trickLinks', args.trickLinks, violations).map(TrickId)
      if (trickLinks !== undefined && trickLinks.includes(TrickId(id))) {
        throw new HarnessError(`trick '${id}' cannot interlock with itself`, CANON_INVALID_LINK)
      }
      const refs: CanonRef[] = [
        ...(clueLinks === undefined ? [] : [{ kind: 'clue' as const, ids: clueLinks, field: 'clueLinks' }]),
        ...(trickLinks === undefined ? [] : [{ kind: 'trick' as const, ids: trickLinks, field: 'trickLinks' }]),
      ]
      await assertRefsExist(canon, refs)
      try {
        const record = await canon.updateTrick(TrickId(id), current => ({
          ...current,
          ...(title === undefined ? {} : { title }),
          ...(surface === undefined ? {} : { surface }),
          ...(intendedSolution === undefined ? {} : { intendedSolution }),
          ...(args.status === undefined ? {} : { status: args.status }),
          ...(clueLinks === undefined ? {} : { clueLinks }),
          ...(trickLinks === undefined ? {} : { trickLinks }),
          ...(invariants === undefined ? {} : { invariants }),
          ...(addFallback === undefined ? {} : { fallbackAnswers: [...current.fallbackAnswers, addFallback] }),
        }))
        return { kind, id: record.id, record }
      } catch (error) {
        if (isMissingKey(error)) recordNotFound('trick', id)
        throw error
      }
    },
  })
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

/**
 * Mount one canon-tools instance: resolve the view/tool policy, fail loud on
 * contradictory switches, and register the applicable tools.
 * @param ctx - registrant context carrying the tool registry and the story-canon service.
 * @param config - validated plugin config.
 * @returns after the applicable tools are registered.
 */
export function apply(ctx: Context, config: Config): void {
  const view: CanonView = config.view
  const switches = config.tools ?? {}
  if (!Number.isInteger(config.searchDefaultLimit) || config.searchDefaultLimit < 1) {
    throw new HarnessError(
      `canon-tools: searchDefaultLimit must be a positive integer, got ${config.searchDefaultLimit}`,
      CANON_TOOLS_INVALID_CONFIG,
    )
  }
  if (!Number.isInteger(config.searchMaxLimit) || config.searchMaxLimit < config.searchDefaultLimit) {
    throw new HarnessError(
      `canon-tools: searchMaxLimit must be an integer >= searchDefaultLimit (${config.searchDefaultLimit}), got ${config.searchMaxLimit}`,
      CANON_TOOLS_INVALID_CONFIG,
    )
  }
  for (const key of WRITE_TOOL_KEYS) {
    if (switches[key] === true && view !== 'truth') {
      throw new HarnessError(
        `canon-tools: tools.${key} writes truth-side records and cannot be enabled on a view='${view}' instance; `
          + 'mount the write-capable instance with view=\'truth\'',
        CANON_TOOLS_INVALID_CONFIG,
      )
    }
  }
  const canon = ctx.storyCanon
  if (switches.get !== false) ctx.tools.register(canonGetTool(canon, view))
  if (switches.search !== false) ctx.tools.register(canonSearchTool(canon, view, config.searchDefaultLimit, config.searchMaxLimit))
  if (view !== 'truth') return
  if (switches.clueAdd !== false) ctx.tools.register(clueAddTool(canon))
  if (switches.clueUpdate !== false) ctx.tools.register(clueUpdateTool(canon))
  if (switches.clueLink !== false) ctx.tools.register(clueLinkTool(canon))
  if (switches.characterAdd !== false) ctx.tools.register(characterAddTool(canon))
  if (switches.characterUpdate !== false) ctx.tools.register(characterUpdateTool(canon))
  if (switches.timelineAdd !== false) ctx.tools.register(timelineAddTool(canon))
  if (switches.chapterRegister !== false) ctx.tools.register(chapterRegisterTool(canon))
  if (switches.trickAdd !== false) ctx.tools.register(trickAddTool(canon))
  if (switches.trickUpdate !== false) ctx.tools.register(trickUpdateTool(canon))
}
