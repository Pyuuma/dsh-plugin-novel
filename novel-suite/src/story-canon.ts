/**
 * Story-canon service provider (`ctx.storyCanon`): the Service Provider half of
 * the capability seam declared in `story-canon-def.ts`. It opens the
 * `story_canon` storage domain through `ctx.storageDomain` (`per-record`
 * layout, schema-validated records, one durable write chain) and implements
 * {@link StoryCanonService} on the domain's five tables and phase global.
 *
 * Reads resolve synchronously against the domain's authoritative in-memory
 * state; writes queue on the domain's single write chain and resolve after
 * backend durability, then emit `domain/changed`. Truth isolation is produced
 * by the `project*` functions of the definition layer (`story-canon-def.ts`),
 * which this provider applies to every public read; each public view is
 * constructed as an object literal field by field, so a truth-side field added
 * to a record later cannot leak — the literal neither names it nor has a slot
 * to assign it to. The model-facing `canon_*` tools (`canon-tools.ts`)
 * re-apply the same projection on read results as a second enforcement layer.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import zConfig from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
// Type-only: resolves the ctx.storage declaration the backend check below reads.
import type {} from '@deepseek-ai/dsh-storage'
import { z } from 'zod'
import type { ZodType } from 'zod'
import { resolveNovelProjectRoot } from './novel-archive-config.ts'
import {
  CharacterId,
  ChapterId,
  ClueId,
  NOVEL_PHASE_ORDER,
  projectCharacter,
  projectChapter,
  projectClue,
  projectTimelineEvent,
  projectTrick,
  STORY_CANON_DOMAIN_NAME,
  STORY_CANON_DOMAIN_VERSION,
  STORY_CANON_SERVICE_NAME,
  StoryCanonService,
  TimelineId,
  TrickId,
} from './story-canon-def.ts'
import type {
  CanonView,
  CanonViewOf,
  ChapterPublicView,
  ChapterRecord,
  CharacterPublicView,
  CharacterRecord,
  CluePublicView,
  ClueRecord,
  NovelPhaseRecord,
  TimelineEventPublicView,
  TimelineEventRecord,
  TrickPublicView,
  TrickRecord,
} from './story-canon-def.ts'

// ---------------------------------------------------------------------------
// Durable record schemas
// ---------------------------------------------------------------------------

/** Storage-key schemas: non-empty strings branded at the durable read boundary; branding has no runtime representation. */
const clueIdSchema = z.string().min(1).transform(value => ClueId(value))
const characterIdSchema = z.string().min(1).transform(value => CharacterId(value))
const timelineIdSchema = z.string().min(1).transform(value => TimelineId(value))
const chapterIdSchema = z.string().min(1).transform(value => ChapterId(value))
const trickIdSchema = z.string().min(1).transform(value => TrickId(value))

/** One audit verdict condensed from an audit role's structured result. */
const chapterAuditVerdictSchema = z.object({
  auditor: z.string(),
  verdict: z.enum(['pass', 'revise', 'fail']),
  findings: z.array(z.string()),
  auditedAt: z.string(),
})

/** One anticipated reader solution and its countermeasure. */
const trickFallbackAnswerSchema = z.object({
  answer: z.string(),
  countermeasure: z.string(),
})

/**
 * Durable shape of one clue. `resolvedIn` is optional, so the zod output type
 * carries `| undefined`; the transform rebuilds the record without the key
 * when absent, because the hand-written {@link ClueRecord} forbids an
 * explicit `undefined` under `exactOptionalPropertyTypes`.
 */
const clueRecordSchema: ZodType<ClueRecord> = z.object({
  id: clueIdSchema,
  title: z.string(),
  surface: z.string(),
  truth: z.string(),
  status: z.enum(['planted', 'echoed', 'resolved']),
  plantedIn: z.array(chapterIdSchema),
  echoedIn: z.array(chapterIdSchema),
  resolvedIn: chapterIdSchema.optional(),
  fairPlay: z.enum(['visible', 'implicit']),
  isRedHerring: z.boolean(),
  dependsOn: z.array(clueIdSchema),
  notes: z.string(),
}).transform(({ resolvedIn, ...record }): ClueRecord => ({
  ...record,
  ...(resolvedIn !== undefined ? { resolvedIn } : {}),
}))

/** Durable shape of one character. */
const characterRecordSchema: ZodType<CharacterRecord> = z.object({
  id: characterIdSchema,
  aliases: z.array(z.string()),
  publicInfo: z.string(),
  secrets: z.string(),
  whereAbouts: z.array(timelineIdSchema),
  voice: z.string(),
})

/**
 * Durable shape of one timeline event. Same `exactOptionalPropertyTypes`
 * handling as {@link clueRecordSchema} for the optional `contradicts`.
 */
const timelineEventSchema: ZodType<TimelineEventRecord> = z.object({
  id: timelineIdSchema,
  time: z.string(),
  event: z.string(),
  sources: z.array(chapterIdSchema),
  involves: z.array(characterIdSchema),
  contradicts: z.array(timelineIdSchema).optional(),
}).transform(({ contradicts, ...record }): TimelineEventRecord => ({
  ...record,
  ...(contradicts !== undefined ? { contradicts } : {}),
}))

/** Durable shape of one chapter record. */
const chapterRecordSchema: ZodType<ChapterRecord> = z.object({
  id: chapterIdSchema,
  path: z.string(),
  status: z.enum(['draft', 'reviewed', 'accepted']),
  wordCount: z.number().int(),
  summary: z.string(),
  auditVerdicts: z.array(chapterAuditVerdictSchema),
})

/** Durable shape of one trick dossier. */
const trickRecordSchema: ZodType<TrickRecord> = z.object({
  id: trickIdSchema,
  title: z.string(),
  surface: z.string(),
  intendedSolution: z.string(),
  fallbackAnswers: z.array(trickFallbackAnswerSchema),
  clueLinks: z.array(clueIdSchema),
  trickLinks: z.array(trickIdSchema),
  invariants: z.array(z.string()),
  status: z.enum(['drafting', 'verified', 'locked']),
})

/** Durable shape of the phase global singleton. */
const novelPhaseRecordSchema: ZodType<NovelPhaseRecord> = z.object({
  current: z.enum(NOVEL_PHASE_ORDER),
  checklist: z.array(z.object({ item: z.string(), done: z.boolean() })),
})

/** Value served before the first phase write; the `novel-phase` plugin owns transitions past it. */
const initialPhase: NovelPhaseRecord = { current: 'premise', checklist: [] }

/**
 * The story-canon domain declaration: five tables plus the phase global,
 * stored per record so chapters and tricks stay individually disposable
 * documents. Opened once by {@link StoryCanonLedger}; the spec object is the
 * single source of the domain's identity, version, and schemas.
 */
export const storyCanonDomainSpec = defineDomain({
  name: STORY_CANON_DOMAIN_NAME,
  version: STORY_CANON_DOMAIN_VERSION,
  layout: 'per-record',
  tables: {
    clues: domainTable<ClueId, ClueRecord>(clueRecordSchema),
    characters: domainTable<CharacterId, CharacterRecord>(characterRecordSchema),
    timeline: domainTable<TimelineId, TimelineEventRecord>(timelineEventSchema),
    chapters: domainTable<ChapterId, ChapterRecord>(chapterRecordSchema),
    tricks: domainTable<TrickId, TrickRecord>(trickRecordSchema),
  },
  global: {
    schema: novelPhaseRecordSchema,
    initial: initialPhase,
  },
})

// ---------------------------------------------------------------------------
// Provider configuration
// ---------------------------------------------------------------------------

/** Provider configuration. */
export interface StoryCanonConfig {
  /**
   * Storage backend the `story_canon` domain must be routed to: the JSON
   * medium by default, SQLite for heavier point-update workloads. The values
   * are the names backends register on the storage hub (`dsh-storage-json`
   * registers `json`, `dsh-storage-sqlite` registers `sqlite`). The provider
   * verifies at startup that the named backend is registered on the storage
   * hub and fails loud otherwise; the actual route is declared on the
   * storage-domain plugin (`backend` default or `routes: { story_canon: <name> }`),
   * which owns routing for every domain.
   */
  backend: 'json' | 'sqlite'
  projectScoped?: boolean
}

// ---------------------------------------------------------------------------
// Service provider
// ---------------------------------------------------------------------------

/**
 * The story-canon ledger provider. A class plugin: the Loader instantiates it
 * with `(ctx, config)`, awaits {@link StoryCanonLedger.init}, and registers it
 * as `ctx.storyCanon` (the constructor's `super` call). One instance serves
 * the whole agent tree from the Host realm.
 *
 * The per-table `*InView` helpers branch on the view at runtime; the single
 * `as CanonViewOf<…>` cast per read method pins the caller's view parameter on
 * the two runtime arms (`ClueRecord | CluePublicView`), which the conditional
 * type cannot observe. An omitted view argument always serves the public view,
 * per the contract.
 */
export class StoryCanonLedger extends StoryCanonService {
  /** The domain form and the storage hub must be mounted before the ledger can open its domain. */
  static inject = ['storageDomain', 'storage']

  /** Schemastery configuration for the provider row. */
  static Config: zConfig<StoryCanonConfig> = zConfig.object({
    backend: zConfig.union(['json', 'sqlite'] as const).default('json'),
    projectScoped: zConfig.boolean(),
  })

  private readonly backend: StoryCanonConfig['backend']
  readonly #domainName: string
  private domain?: Domain<typeof storyCanonDomainSpec>

  /**
   * @param ctx - context registering the `storyCanon` service.
   * @param config - validated provider configuration.
   */
  constructor(ctx: Context, config: StoryCanonConfig) {
    super(ctx, STORY_CANON_SERVICE_NAME)
    this.backend = config.backend
    const projectKey = config.projectScoped === true
      ? createHash('sha256').update(realpathSync(resolveNovelProjectRoot())).digest('hex').slice(0, 24)
      : undefined
    this.#domainName = projectKey === undefined
      ? STORY_CANON_DOMAIN_NAME
      : `${STORY_CANON_DOMAIN_NAME}_${projectKey}`
  }

  override get domainName(): string {
    return this.#domainName
  }

  /** Open the domain and release it when the owning fiber unmounts. */
  protected async [Service.init](): Promise<void> {
    // Fail loud before opening when the configured backend is absent from the
    // composition: `open` only rejects on the route it resolves, so a route
    // pointing elsewhere would otherwise silently ignore this setting. Suite
    // patch rows declare backend plugins ahead of this row.
    this.ctx.storage.backend.get(this.backend)
    const spec = this.domainName === STORY_CANON_DOMAIN_NAME ? storyCanonDomainSpec : defineDomain({
      ...storyCanonDomainSpec,
      name: this.domainName,
    })
    const domain = await this.ctx.storageDomain.open(spec)
    this.ctx.effect(() => () => domain.close(), 'story-canon.domainClose')
    this.domain = domain
  }

  private requireDomain(): Domain<typeof storyCanonDomainSpec> {
    if (this.domain === undefined) {
      throw new Error('story-canon service is not started yet')
    }
    return this.domain
  }

  private clueInView(record: ClueRecord, view: CanonView): ClueRecord | CluePublicView {
    return view === 'truth' ? record : projectClue(record)
  }

  private characterInView(record: CharacterRecord, view: CanonView): CharacterRecord | CharacterPublicView {
    return view === 'truth' ? record : projectCharacter(record)
  }

  private timelineInView(record: TimelineEventRecord, view: CanonView): TimelineEventRecord | TimelineEventPublicView {
    return view === 'truth' ? record : projectTimelineEvent(record)
  }

  private chapterInView(record: ChapterRecord, view: CanonView): ChapterRecord | ChapterPublicView {
    return view === 'truth' ? record : projectChapter(record)
  }

  private trickInView(record: TrickRecord, view: CanonView): TrickRecord | TrickPublicView {
    return view === 'truth' ? record : projectTrick(record)
  }

  // clues

  async getClue<V extends CanonView = 'public'>(id: ClueId, view?: V): Promise<CanonViewOf<ClueRecord, CluePublicView, V> | undefined> {
    const record = this.requireDomain().table('clues').get(id)
    if (record === undefined) return undefined
    return this.clueInView(record, view ?? 'public') as CanonViewOf<ClueRecord, CluePublicView, V>
  }

  async listClues<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<ClueRecord, CluePublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('clues').entries()].map(([, record]) => this.clueInView(record, resolved))
    return records as CanonViewOf<ClueRecord, CluePublicView, V>[]
  }

  async queryClues<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<ClueRecord, CluePublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<ClueRecord, CluePublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('clues').entries()].map(([, record]) => this.clueInView(record, resolved))
    return (records as CanonViewOf<ClueRecord, CluePublicView, V>[]).filter(predicate)
  }

  async putClue(record: ClueRecord): Promise<void> {
    await this.requireDomain().table('clues').put(record.id, record)
  }

  async updateClue(id: ClueId, update: (current: ClueRecord) => ClueRecord): Promise<ClueRecord> {
    return this.requireDomain().table('clues').update(id, update)
  }

  // characters

  async getCharacter<V extends CanonView = 'public'>(id: CharacterId, view?: V): Promise<CanonViewOf<CharacterRecord, CharacterPublicView, V> | undefined> {
    const record = this.requireDomain().table('characters').get(id)
    if (record === undefined) return undefined
    return this.characterInView(record, view ?? 'public') as CanonViewOf<CharacterRecord, CharacterPublicView, V>
  }

  async listCharacters<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<CharacterRecord, CharacterPublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('characters').entries()].map(([, record]) => this.characterInView(record, resolved))
    return records as CanonViewOf<CharacterRecord, CharacterPublicView, V>[]
  }

  async queryCharacters<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<CharacterRecord, CharacterPublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<CharacterRecord, CharacterPublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('characters').entries()].map(([, record]) => this.characterInView(record, resolved))
    return (records as CanonViewOf<CharacterRecord, CharacterPublicView, V>[]).filter(predicate)
  }

  async putCharacter(record: CharacterRecord): Promise<void> {
    await this.requireDomain().table('characters').put(record.id, record)
  }

  async updateCharacter(id: CharacterId, update: (current: CharacterRecord) => CharacterRecord): Promise<CharacterRecord> {
    return this.requireDomain().table('characters').update(id, update)
  }

  // timeline

  async getTimelineEvent<V extends CanonView = 'public'>(id: TimelineId, view?: V): Promise<CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V> | undefined> {
    const record = this.requireDomain().table('timeline').get(id)
    if (record === undefined) return undefined
    return this.timelineInView(record, view ?? 'public') as CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>
  }

  async listTimelineEvents<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('timeline').entries()].map(([, record]) => this.timelineInView(record, resolved))
    return records as CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>[]
  }

  async queryTimelineEvents<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('timeline').entries()].map(([, record]) => this.timelineInView(record, resolved))
    return (records as CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>[]).filter(predicate)
  }

  async putTimelineEvent(record: TimelineEventRecord): Promise<void> {
    await this.requireDomain().table('timeline').put(record.id, record)
  }

  async updateTimelineEvent(id: TimelineId, update: (current: TimelineEventRecord) => TimelineEventRecord): Promise<TimelineEventRecord> {
    return this.requireDomain().table('timeline').update(id, update)
  }

  // chapters

  async getChapter<V extends CanonView = 'public'>(id: ChapterId, view?: V): Promise<CanonViewOf<ChapterRecord, ChapterPublicView, V> | undefined> {
    const record = this.requireDomain().table('chapters').get(id)
    if (record === undefined) return undefined
    return this.chapterInView(record, view ?? 'public') as CanonViewOf<ChapterRecord, ChapterPublicView, V>
  }

  async listChapters<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<ChapterRecord, ChapterPublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('chapters').entries()].map(([, record]) => this.chapterInView(record, resolved))
    return records as CanonViewOf<ChapterRecord, ChapterPublicView, V>[]
  }

  async queryChapters<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<ChapterRecord, ChapterPublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<ChapterRecord, ChapterPublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('chapters').entries()].map(([, record]) => this.chapterInView(record, resolved))
    return (records as CanonViewOf<ChapterRecord, ChapterPublicView, V>[]).filter(predicate)
  }

  async putChapter(record: ChapterRecord): Promise<void> {
    await this.requireDomain().table('chapters').put(record.id, record)
  }

  async updateChapter(id: ChapterId, update: (current: ChapterRecord) => ChapterRecord): Promise<ChapterRecord> {
    return this.requireDomain().table('chapters').update(id, update)
  }

  // tricks

  async getTrick<V extends CanonView = 'public'>(id: TrickId, view?: V): Promise<CanonViewOf<TrickRecord, TrickPublicView, V> | undefined> {
    const record = this.requireDomain().table('tricks').get(id)
    if (record === undefined) return undefined
    return this.trickInView(record, view ?? 'public') as CanonViewOf<TrickRecord, TrickPublicView, V>
  }

  async listTricks<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<TrickRecord, TrickPublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('tricks').entries()].map(([, record]) => this.trickInView(record, resolved))
    return records as CanonViewOf<TrickRecord, TrickPublicView, V>[]
  }

  async queryTricks<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<TrickRecord, TrickPublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<TrickRecord, TrickPublicView, V>[]> {
    const resolved: CanonView = view ?? 'public'
    const records = [...this.requireDomain().table('tricks').entries()].map(([, record]) => this.trickInView(record, resolved))
    return (records as CanonViewOf<TrickRecord, TrickPublicView, V>[]).filter(predicate)
  }

  async putTrick(record: TrickRecord): Promise<void> {
    await this.requireDomain().table('tricks').put(record.id, record)
  }

  async updateTrick(id: TrickId, update: (current: TrickRecord) => TrickRecord): Promise<TrickRecord> {
    return this.requireDomain().table('tricks').update(id, update)
  }

  // phase (global singleton)

  async getPhase(): Promise<NovelPhaseRecord> {
    return this.requireDomain().global.get()
  }

  async setPhase(phase: NovelPhaseRecord): Promise<void> {
    if (!NOVEL_PHASE_ORDER.includes(phase.current)) {
      throw new HarnessError(
        `unknown writing phase '${phase.current}' (allowed: ${NOVEL_PHASE_ORDER.join(', ')})`,
        'STORY_CANON_INVALID_PHASE',
      )
    }
    await this.requireDomain().global.set(phase)
  }
}

export default StoryCanonLedger
