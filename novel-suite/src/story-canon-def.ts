/**
 * Story-canon Service Definition (`ctx.storyCanon`): the typed contract for the
 * mystery-writing ledger. This module is the capability seam's definition layer
 * — it owns the record types, the truth-stripped public projections, the
 * abstract service the provider implements, and the Cordis `Context` merge. It
 * deliberately carries no storage-domain spec: the provider layer
 * (`story-canon.ts`) mirrors these types with zod schemas inside `defineDomain`
 * and opens the domain through `ctx.storageDomain`.
 *
 * Truth isolation is part of this contract. Every read method takes a
 * `'public' | 'truth'` view parameter and defaults to `'public'`, the
 * truth-stripped projection — a caller that forgets the argument gets the safe
 * view, never the truth side. The exported `project*` functions construct each
 * public view object literal field by field, so a truth-side field added to a
 * record later cannot silently leak: the literal neither names it nor has a
 * property to assign it to. The provider serves public reads through them, and
 * the model-facing `canon_*` tools re-apply the same projection as a second
 * enforcement layer; enforcement against the model lives in the tool layer
 * (writer-facing instances only ever pass `'public'`).
 *
 * @module
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Branded } from '@deepseek-ai/dsh-brand'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The story-canon ledger service. Declared once on the Host realm; every agent in the tree shares the instance. */
    storyCanon: StoryCanonService
  }
}

/**
 * Storage identity of the story-canon domain: the name the provider passes to
 * `defineDomain` and the version it declares. `story_canon` (not
 * `story-canon`) because domain and table names must match the storage
 * platform's `UNIT_NAME_RE` (`/^[a-z][a-z0-9_]*$/`), which forbids hyphens.
 */
export const STORY_CANON_DOMAIN_NAME = 'story_canon'

/** Current format version of the story-canon domain. */
export const STORY_CANON_DOMAIN_VERSION = 1

/** Cordis service name the provider registers the ledger under (`ctx.storyCanon`). */
export const STORY_CANON_SERVICE_NAME = 'storyCanon'

// ---------------------------------------------------------------------------
// Record identities
// ---------------------------------------------------------------------------

/** A clue record identity (`clues` table). */
export type ClueId = Branded<'ClueId'>

/**
 * Brand a raw string as a {@link ClueId}.
 * @param id - the raw id string.
 * @returns the same string, branded.
 */
export function ClueId(id: string): ClueId {
  return brandString<ClueId>(id)
}

/** A character record identity (`characters` table). */
export type CharacterId = Branded<'CharacterId'>

/**
 * Brand a raw string as a {@link CharacterId}.
 * @param id - the raw id string.
 * @returns the same string, branded.
 */
export function CharacterId(id: string): CharacterId {
  return brandString<CharacterId>(id)
}

/** A timeline event record identity (`timeline` table). */
export type TimelineId = Branded<'TimelineId'>

/**
 * Brand a raw string as a {@link TimelineId}.
 * @param id - the raw id string.
 * @returns the same string, branded.
 */
export function TimelineId(id: string): TimelineId {
  return brandString<TimelineId>(id)
}

/** A chapter record identity (`chapters` table). */
export type ChapterId = Branded<'ChapterId'>

/**
 * Brand a raw string as a {@link ChapterId}.
 * @param id - the raw id string.
 * @returns the same string, branded.
 */
export function ChapterId(id: string): ChapterId {
  return brandString<ChapterId>(id)
}

/** A trick record identity (`tricks` table). */
export type TrickId = Branded<'TrickId'>

/**
 * Brand a raw string as a {@link TrickId}.
 * @param id - the raw id string.
 * @returns the same string, branded.
 */
export function TrickId(id: string): TrickId {
  return brandString<TrickId>(id)
}

// ---------------------------------------------------------------------------
// View vocabulary
// ---------------------------------------------------------------------------

/**
 * Which side of the ledger a read serves. `'public'` (the default) serves the
 * truth-stripped projection every writer-facing consumer may see; `'truth'`
 * serves the full record and is reserved for the lead realm and audit-facing
 * consumers. The service-level view parameter is a contract for the provider's
 * projection, not an authorization check: the tool layer decides which agent
 * may ask for which view.
 */
export type CanonView = 'public' | 'truth'

/**
 * The record shape one canon read returns for a requested view. A caller with
 * an unresolved view (`CanonView`) receives the union of both shapes.
 * @param TTruth - the full record served through the `'truth'` view.
 * @param TPublic - the truth-stripped projection served through the `'public'` view.
 * @param TView - the requested view.
 */
export type CanonViewOf<TTruth, TPublic, TView extends CanonView> = TView extends 'truth' ? TTruth : TPublic

// ---------------------------------------------------------------------------
// clues
// ---------------------------------------------------------------------------

/** How far a clue has progressed from planting to resolution. */
export type ClueStatus = 'planted' | 'echoed' | 'resolved'

/** How the clue honors fair play with the reader. */
export type ClueFairPlay = 'visible' | 'implicit'

/** One clue: the reader-visible surface and the real explanation it encodes. */
export interface ClueRecord {
  /** Storage key of the record in the `clues` table. */
  id: ClueId
  /** Short human-facing label used in summaries and context packs. */
  title: string
  /** The reader-visible presentation: which chapter/passage plants it, and how. */
  surface: string
  /** The real explanation the clue encodes. Truth side: stripped from {@link CluePublicView}. */
  truth: string
  /** Planting lifecycle stage. */
  status: ClueStatus
  /** Chapters that plant the clue. */
  plantedIn: ChapterId[]
  /** Chapters that re-emphasize the clue without resolving it. */
  echoedIn: ChapterId[]
  /** The chapter that resolves the clue, once resolved. */
  resolvedIn?: ChapterId
  /** Whether the clue is shown outright or implied by mechanism. */
  fairPlay: ClueFairPlay
  /** Whether the clue is deliberate misdirection. Reader-side fact, not truth side: writers need it to plant the misdirection. */
  isRedHerring: boolean
  /** Clues this clue depends on. */
  dependsOn: ClueId[]
  /** Free-form working notes. */
  notes: string
}

/**
 * The `clues` record as the `'public'` view serves it: exactly
 * {@link ClueRecord} minus the truth-side `truth`. Every non-truth field is
 * listed explicitly so the projection fails closed — a field missing here
 * becomes invisible to public readers, never silently leaked.
 */
export interface CluePublicView {
  /** Storage key of the record in the `clues` table. */
  id: ClueId
  /** Short human-facing label used in summaries and context packs. */
  title: string
  /** The reader-visible presentation: which chapter/passage plants it, and how. */
  surface: string
  /** Planting lifecycle stage. */
  status: ClueStatus
  /** Chapters that plant the clue. */
  plantedIn: ChapterId[]
  /** Chapters that re-emphasize the clue without resolving it. */
  echoedIn: ChapterId[]
  /** The chapter that resolves the clue, once resolved. */
  resolvedIn?: ChapterId
  /** Whether the clue is shown outright or implied by mechanism. */
  fairPlay: ClueFairPlay
  /** Whether the clue is deliberate misdirection. */
  isRedHerring: boolean
  /** Clues this clue depends on. */
  dependsOn: ClueId[]
  /** Free-form working notes. */
  notes: string
}

// ---------------------------------------------------------------------------
// characters
// ---------------------------------------------------------------------------

/** One character: the reader-facing profile and the truth side it hides. */
export interface CharacterRecord {
  /** Storage key of the record in the `characters` table. */
  id: CharacterId
  /** Names and aliases the prose may use for this character. */
  aliases: string[]
  /** What a reader can know about the character. */
  publicInfo: string
  /** The character's secret and its role in the solution. Truth side: stripped from {@link CharacterPublicView}. */
  secrets: string
  /** Timeline events locating the character, mirroring the alibi structure. */
  whereAbouts: TimelineId[]
  /** Voice notes for drafting dialogue. */
  voice: string
}

/**
 * The `characters` record as the `'public'` view serves it: exactly
 * {@link CharacterRecord} minus the truth-side `secrets`.
 */
export interface CharacterPublicView {
  /** Storage key of the record in the `characters` table. */
  id: CharacterId
  /** Names and aliases the prose may use for this character. */
  aliases: string[]
  /** What a reader can know about the character. */
  publicInfo: string
  /** Timeline events locating the character, mirroring the alibi structure. */
  whereAbouts: TimelineId[]
  /** Voice notes for drafting dialogue. */
  voice: string
}

// ---------------------------------------------------------------------------
// timeline
// ---------------------------------------------------------------------------

/**
 * One timeline event: a dated fact of the story world. The table carries no
 * truth-side fields — event times are reader-reconstructible — so both views
 * serve the same record.
 */
export interface TimelineEventRecord {
  /** Storage key of the record in the `timeline` table. */
  id: TimelineId
  /** When the event happens, in the story's own time vocabulary. */
  time: string
  /** What happens. */
  event: string
  /** Chapters that establish or refer to the event. */
  sources: ChapterId[]
  /** Characters involved in the event. */
  involves: CharacterId[]
  /** Other timeline events this one contradicts (an unresolved inconsistency until reconciled). */
  contradicts?: TimelineId[]
}

/** The `timeline` record public view; identical to the record (no truth-side fields). */
export type TimelineEventPublicView = TimelineEventRecord

// ---------------------------------------------------------------------------
// chapters
// ---------------------------------------------------------------------------

/** Draft lifecycle stage of one chapter. */
export type ChapterStatus = 'draft' | 'reviewed' | 'accepted'

/** One audit verdict recorded against a chapter, condensed from the audit role's structured result. */
export interface ChapterAuditVerdict {
  /** The audit role that produced the verdict (e.g. `logic_audit`, `clue_audit`, `timeline_audit`). */
  auditor: string
  /** Outcome of the audit for this chapter. */
  verdict: 'pass' | 'revise' | 'fail'
  /** Findings to repair, in the auditor's own wording. Truth side in practice: verdicts compare the draft against the truth side, so the public view strips the whole array. */
  findings: string[]
  /** ISO-8601 instant the verdict was recorded. */
  auditedAt: string
}

/** One chapter of the novel: its file, draft stage, and audit history. */
export interface ChapterRecord {
  /** Storage key of the record in the `chapters` table. */
  id: ChapterId
  /** Chapter file path, relative to the novel project directory (`dsh-fs` cwd). */
  path: string
  /** Draft lifecycle stage. */
  status: ChapterStatus
  /** Word count of the chapter file at last registration. */
  wordCount: number
  /** Story-so-far summary used in context packs. */
  summary: string
  /** Audit history; entries append in audit order. Truth side in practice: stripped from {@link ChapterPublicView} because verdict findings compare against the truth side. */
  auditVerdicts: ChapterAuditVerdict[]
}

/**
 * The `chapters` record as the `'public'` view serves it: exactly
 * {@link ChapterRecord} minus `auditVerdicts`, whose findings quote the truth
 * side when auditors compare a draft against the intended solution.
 */
export interface ChapterPublicView {
  /** Storage key of the record in the `chapters` table. */
  id: ChapterId
  /** Chapter file path, relative to the novel project directory. */
  path: string
  /** Draft lifecycle stage. */
  status: ChapterStatus
  /** Word count of the chapter file at last registration. */
  wordCount: number
  /** Story-so-far summary used in context packs. */
  summary: string
}

// ---------------------------------------------------------------------------
// tricks
// ---------------------------------------------------------------------------

/** Working stage of one trick dossier. */
export type TrickStatus = 'drafting' | 'verified' | 'locked'

/** One anticipated reader solution and the countermeasure that closes it. */
export interface TrickFallbackAnswer {
  /** The unexpected solution a reader could construct from the planted surface. */
  answer: string
  /** How the draft closes that hole without breaking the planted clue. */
  countermeasure: string
}

/**
 * One trick dossier: the misdirection mechanism, its intended solution, and
 * the invariants a revision must preserve. The truth-side fields
 * (`intendedSolution`, `fallbackAnswers`, `invariants`) are stripped from
 * {@link TrickPublicView}; `clueLinks`/`trickLinks` stay public so writers can
 * see which planted surfaces a trick rides on.
 */
export interface TrickRecord {
  /** Storage key of the record in the `tricks` table. */
  id: TrickId
  /** Short human-facing label used in summaries and context packs. */
  title: string
  /** The reader-visible presentation of the trick (what the text shows). */
  surface: string
  /** The intended solution the trick leads to. Truth side: stripped from {@link TrickPublicView}. */
  intendedSolution: string
  /** Anticipated unexpected solutions and their countermeasures, accumulated by the counter-audit loop. Truth side: stripped from {@link TrickPublicView}. */
  fallbackAnswers: TrickFallbackAnswer[]
  /** Clues this trick plants or rides on. */
  clueLinks: ClueId[]
  /** Other tricks this one interlocks with (scene-2 linkage proposals, adopted by a human). */
  trickLinks: TrickId[]
  /** Sentences, mechanisms, and surface presentations a revision must preserve. Truth side: stripped from {@link TrickPublicView}; the lead injects them into writer context packs instead of exposing the table. */
  invariants: string[]
  /** Working stage. */
  status: TrickStatus
}

/**
 * The `tricks` record as the `'public'` view serves it: exactly
 * {@link TrickRecord} minus the truth-side `intendedSolution`,
 * `fallbackAnswers`, and `invariants`.
 */
export interface TrickPublicView {
  /** Storage key of the record in the `tricks` table. */
  id: TrickId
  /** Short human-facing label used in summaries and context packs. */
  title: string
  /** The reader-visible presentation of the trick (what the text shows). */
  surface: string
  /** Clues this trick plants or rides on. */
  clueLinks: ClueId[]
  /** Other tricks this one interlocks with. */
  trickLinks: TrickId[]
  /** Working stage. */
  status: TrickStatus
}

// ---------------------------------------------------------------------------
// Public-view projections
// ---------------------------------------------------------------------------

/**
 * Project one clue onto {@link CluePublicView}: {@link ClueRecord} minus the
 * truth-side `truth`. The literal names every non-truth field explicitly, so
 * the projection fails closed — a field missing from the view type becomes
 * invisible to public readers, never silently leaked. Consumers of the
 * projection receive a detached copy; the stored record stays untouched.
 * @param record - stored clue, or an already-projected public view.
 * @returns the truth-stripped public view.
 */
export function projectClue(record: ClueRecord | CluePublicView): CluePublicView {
  return {
    id: record.id,
    title: record.title,
    surface: record.surface,
    status: record.status,
    plantedIn: [...record.plantedIn],
    echoedIn: [...record.echoedIn],
    ...(record.resolvedIn !== undefined ? { resolvedIn: record.resolvedIn } : {}),
    fairPlay: record.fairPlay,
    isRedHerring: record.isRedHerring,
    dependsOn: [...record.dependsOn],
    notes: record.notes,
  }
}

/**
 * Project one character onto {@link CharacterPublicView}: {@link CharacterRecord} minus `secrets`.
 * @param record - stored character, or an already-projected public view.
 * @returns the truth-stripped public view.
 */
export function projectCharacter(record: CharacterRecord | CharacterPublicView): CharacterPublicView {
  return {
    id: record.id,
    aliases: [...record.aliases],
    publicInfo: record.publicInfo,
    whereAbouts: [...record.whereAbouts],
    voice: record.voice,
  }
}

/**
 * Project one timeline event onto {@link TimelineEventPublicView}. The table
 * carries no truth-side fields, so the view equals the record; the projection
 * still rebuilds the literal field by field, so a truth-side field added to
 * {@link TimelineEventRecord} later fails compilation here instead of leaking.
 * @param record - stored event, or an already-projected public view.
 * @returns the public view (same fields, detached arrays).
 */
export function projectTimelineEvent(record: TimelineEventRecord | TimelineEventPublicView): TimelineEventPublicView {
  return {
    id: record.id,
    time: record.time,
    event: record.event,
    sources: [...record.sources],
    involves: [...record.involves],
    ...(record.contradicts !== undefined ? { contradicts: [...record.contradicts] } : {}),
  }
}

/**
 * Project one chapter onto {@link ChapterPublicView}: {@link ChapterRecord}
 * minus `auditVerdicts`, whose findings quote the truth side when auditors
 * compare a draft against the intended solution.
 * @param record - stored chapter, or an already-projected public view.
 * @returns the audit-stripped public view.
 */
export function projectChapter(record: ChapterRecord | ChapterPublicView): ChapterPublicView {
  return {
    id: record.id,
    path: record.path,
    status: record.status,
    wordCount: record.wordCount,
    summary: record.summary,
  }
}

/**
 * Project one trick dossier onto {@link TrickPublicView}:
 * {@link TrickRecord} minus the truth-side `intendedSolution`,
 * `fallbackAnswers`, and `invariants`. `clueLinks`/`trickLinks` stay public so
 * writers can see which planted surfaces a trick rides on.
 * @param record - stored trick, or an already-projected public view.
 * @returns the truth-stripped public view.
 */
export function projectTrick(record: TrickRecord | TrickPublicView): TrickPublicView {
  return {
    id: record.id,
    title: record.title,
    surface: record.surface,
    clueLinks: [...record.clueLinks],
    trickLinks: [...record.trickLinks],
    status: record.status,
  }
}

// ---------------------------------------------------------------------------
// phase (domain global)
// ---------------------------------------------------------------------------

/** The writing pipeline's phases, in mandatory order (PLAN §2.4). */
export const NOVEL_PHASE_ORDER = [
  'premise',
  'outline',
  'puzzle-design',
  'drafting',
  'audit',
  'revision',
  'final',
] as const

/** A writing phase name. */
export type NovelPhase = (typeof NOVEL_PHASE_ORDER)[number]

/** One acceptance-check item of the current phase. */
export interface NovelPhaseChecklistItem {
  /** What must hold before the phase can advance. */
  item: string
  /** Whether the item is satisfied. */
  done: boolean
}

/**
 * The phase global singleton: the current writing phase and its acceptance
 * checklist. Operational state, not truth side — no view parameter applies.
 */
export interface NovelPhaseRecord {
  /** Current phase; the provider rejects values outside {@link NOVEL_PHASE_ORDER}. */
  current: NovelPhase
  /** Acceptance checklist of the current phase, in display order. */
  checklist: NovelPhaseChecklistItem[]
}

// ---------------------------------------------------------------------------
// Service Definition
// ---------------------------------------------------------------------------

/**
 * The story-canon ledger service. All reads default to the `'public'` view;
 * writes are truth-side operations for lead-realm callers (the `canon_*`
 * tools) and take full records.
 *
 * Reads resolve synchronously against the provider's authoritative in-memory
 * state once the domain is open, but the surface is uniformly async so callers
 * never observe the open transition. Records are the stored objects: callers
 * must not mutate them in place — replace through `put`/`update`.
 *
 * @throws reads and writes reject with the storage domain's coded failures
 * (`missing-key`, `closed`, backend `unknown-state`) once the domain closes or
 * is quarantined.
 */
export abstract class StoryCanonService extends Service {
  get domainName(): string {
    return STORY_CANON_DOMAIN_NAME
  }

  /**
   * @param ctx - context registering the service.
   * @param name - service name; defaults to {@link STORY_CANON_SERVICE_NAME}.
   */
  protected constructor(ctx: Context, name = STORY_CANON_SERVICE_NAME) {
    super(ctx, name)
  }

  // clues

  /**
   * Read one clue.
   * @param id - clue to read.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns the clue in the requested view, or `undefined` when absent.
   */
  abstract getClue<V extends CanonView = 'public'>(id: ClueId, view?: V): Promise<CanonViewOf<ClueRecord, CluePublicView, V> | undefined>

  /**
   * List every clue, in the domain's record iteration order.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns all clues in the requested view.
   */
  abstract listClues<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<ClueRecord, CluePublicView, V>[]>

  /**
   * Filter the `clues` table. The predicate receives the same view-typed
   * record the method returns, so a `'public'` query cannot branch on
   * truth-side fields.
   * @param predicate - match condition evaluated against each record.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns matching clues in the domain's record iteration order.
   */
  abstract queryClues<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<ClueRecord, CluePublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<ClueRecord, CluePublicView, V>[]>

  /**
   * Insert or overwrite one clue.
   * @param record - the full clue; its `id` is the storage key and must match the key of any record it replaces.
   * @returns resolution after durability and change emission.
   */
  abstract putClue(record: ClueRecord): Promise<void>

  /**
   * Atomically transform one clue.
   * @param id - clue to transform.
   * @param update - pure transform from the current record to the next.
   * @returns the stored next record.
   * @throws `missing-key` when the clue does not exist.
   */
  abstract updateClue(id: ClueId, update: (current: ClueRecord) => ClueRecord): Promise<ClueRecord>

  // characters

  /**
   * Read one character.
   * @param id - character to read.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns the character in the requested view, or `undefined` when absent.
   */
  abstract getCharacter<V extends CanonView = 'public'>(id: CharacterId, view?: V): Promise<CanonViewOf<CharacterRecord, CharacterPublicView, V> | undefined>

  /**
   * List every character, in the domain's record iteration order.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns all characters in the requested view.
   */
  abstract listCharacters<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<CharacterRecord, CharacterPublicView, V>[]>

  /**
   * Filter the `characters` table. The predicate receives the same view-typed
   * record the method returns.
   * @param predicate - match condition evaluated against each record.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns matching characters in the domain's record iteration order.
   */
  abstract queryCharacters<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<CharacterRecord, CharacterPublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<CharacterRecord, CharacterPublicView, V>[]>

  /**
   * Insert or overwrite one character.
   * @param record - the full character; its `id` is the storage key.
   * @returns resolution after durability and change emission.
   */
  abstract putCharacter(record: CharacterRecord): Promise<void>

  /**
   * Atomically transform one character.
   * @param id - character to transform.
   * @param update - pure transform from the current record to the next.
   * @returns the stored next record.
   * @throws `missing-key` when the character does not exist.
   */
  abstract updateCharacter(id: CharacterId, update: (current: CharacterRecord) => CharacterRecord): Promise<CharacterRecord>

  // timeline

  /**
   * Read one timeline event.
   * @param id - event to read.
   * @param view - accepted for uniformity; both views serve the same record.
   * @returns the event, or `undefined` when absent.
   */
  abstract getTimelineEvent<V extends CanonView = 'public'>(id: TimelineId, view?: V): Promise<CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V> | undefined>

  /**
   * List every timeline event, in the domain's record iteration order.
   * @param view - accepted for uniformity; both views serve the same record.
   * @returns all timeline events.
   */
  abstract listTimelineEvents<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>[]>

  /**
   * Filter the `timeline` table.
   * @param predicate - match condition evaluated against each record.
   * @param view - accepted for uniformity; both views serve the same record.
   * @returns matching events in the domain's record iteration order.
   */
  abstract queryTimelineEvents<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<TimelineEventRecord, TimelineEventPublicView, V>[]>

  /**
   * Insert or overwrite one timeline event.
   * @param record - the full event; its `id` is the storage key.
   * @returns resolution after durability and change emission.
   */
  abstract putTimelineEvent(record: TimelineEventRecord): Promise<void>

  /**
   * Atomically transform one timeline event.
   * @param id - event to transform.
   * @param update - pure transform from the current record to the next.
   * @returns the stored next record.
   * @throws `missing-key` when the event does not exist.
   */
  abstract updateTimelineEvent(id: TimelineId, update: (current: TimelineEventRecord) => TimelineEventRecord): Promise<TimelineEventRecord>

  // chapters

  /**
   * Read one chapter record.
   * @param id - chapter to read.
   * @param view - which side to serve; defaults to `'public'` (no audit history).
   * @returns the chapter in the requested view, or `undefined` when absent. The chapter's text is never here: read it from `path` through the filesystem seam.
   */
  abstract getChapter<V extends CanonView = 'public'>(id: ChapterId, view?: V): Promise<CanonViewOf<ChapterRecord, ChapterPublicView, V> | undefined>

  /**
   * List every chapter, in the domain's record iteration order.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns all chapters in the requested view.
   */
  abstract listChapters<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<ChapterRecord, ChapterPublicView, V>[]>

  /**
   * Filter the `chapters` table. The predicate receives the same view-typed
   * record the method returns.
   * @param predicate - match condition evaluated against each record.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns matching chapters in the domain's record iteration order.
   */
  abstract queryChapters<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<ChapterRecord, ChapterPublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<ChapterRecord, ChapterPublicView, V>[]>

  /**
   * Insert or overwrite one chapter record.
   * @param record - the full chapter; its `id` is the storage key.
   * @returns resolution after durability and change emission.
   */
  abstract putChapter(record: ChapterRecord): Promise<void>

  /**
   * Atomically transform one chapter record — the accepted way to append an
   * audit verdict or advance `status`.
   * @param id - chapter to transform.
   * @param update - pure transform from the current record to the next.
   * @returns the stored next record.
   * @throws `missing-key` when the chapter does not exist.
   */
  abstract updateChapter(id: ChapterId, update: (current: ChapterRecord) => ChapterRecord): Promise<ChapterRecord>

  // tricks

  /**
   * Read one trick dossier.
   * @param id - trick to read.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns the trick in the requested view, or `undefined` when absent.
   */
  abstract getTrick<V extends CanonView = 'public'>(id: TrickId, view?: V): Promise<CanonViewOf<TrickRecord, TrickPublicView, V> | undefined>

  /**
   * List every trick, in the domain's record iteration order.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns all tricks in the requested view.
   */
  abstract listTricks<V extends CanonView = 'public'>(view?: V): Promise<CanonViewOf<TrickRecord, TrickPublicView, V>[]>

  /**
   * Filter the `tricks` table. The predicate receives the same view-typed
   * record the method returns.
   * @param predicate - match condition evaluated against each record.
   * @param view - which side to serve; defaults to `'public'`.
   * @returns matching tricks in the domain's record iteration order.
   */
  abstract queryTricks<V extends CanonView = 'public'>(
    predicate: (record: CanonViewOf<TrickRecord, TrickPublicView, V>) => boolean,
    view?: V,
  ): Promise<CanonViewOf<TrickRecord, TrickPublicView, V>[]>

  /**
   * Insert or overwrite one trick dossier.
   * @param record - the full trick; its `id` is the storage key.
   * @returns resolution after durability and change emission.
   */
  abstract putTrick(record: TrickRecord): Promise<void>

  /**
   * Atomically transform one trick dossier — the accepted way to record a
   * fallback answer, adopt a linkage, or advance `status`.
   * @param id - trick to transform.
   * @param update - pure transform from the current record to the next.
   * @returns the stored next record.
   * @throws `missing-key` when the trick does not exist.
   */
  abstract updateTrick(id: TrickId, update: (current: TrickRecord) => TrickRecord): Promise<TrickRecord>

  // phase (global singleton)

  /**
   * Read the current writing phase and its checklist.
   * @returns the current phase record.
   */
  abstract getPhase(): Promise<NovelPhaseRecord>

  /**
   * Replace the phase record. The `novel-phase` plugin owns phase transitions;
   * other callers should not write this global.
   * @param phase - the full next phase record; `current` must be a member of {@link NOVEL_PHASE_ORDER}.
   * @returns resolution after durability and change emission.
   */
  abstract setPhase(phase: NovelPhaseRecord): Promise<void>
}
