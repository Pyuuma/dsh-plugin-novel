import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'

const identifier = z.string().trim().min(1).max(120)
const prose = z.string().trim().min(1)
const pathString = z.string().min(1).refine(path =>
  !path.includes('\\') && !isAbsolute(path) && path.split('/').every(part => part !== '..' && part !== '.' && part !== ''),
'Expected a project-relative path')
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const chapterSchema = z.strictObject({ id: identifier, path: pathString, order: z.int().nonnegative(), digest })
const sceneSchema = z.strictObject({
  id: identifier, chapterId: identifier, title: prose, order: z.int().nonnegative(), startQuote: prose.optional(),
})
const evidenceSchema = z.strictObject({
  id: identifier, clueId: identifier, sceneId: identifier, purpose: z.enum(['plant', 'echo', 'reveal', 'misdirect']),
  quote: prose.optional(),
})
const constraintSchema = z.strictObject({ id: identifier, statement: prose, evidenceIds: z.array(identifier) })
const alternativeSchema = z.strictObject({
  id: identifier, explanation: prose, evidenceIds: z.array(identifier),
  decision: z.enum(['open', 'exclude', 'retain']), reason: prose.optional(),
})
const trickSchema = z.strictObject({
  id: identifier, title: prose, question: prose, intendedSolution: prose, storyline: prose.optional(),
  revealSceneId: identifier.optional(), dependsOn: z.array(identifier), constraints: z.array(constraintSchema),
  alternatives: z.array(alternativeSchema),
})
const findingSchema = z.strictObject({
  constraintId: identifier, evidenceId: identifier.optional(),
  status: z.enum(['verified', 'missing', 'planned', 'ambiguous', 'after-reveal', 'supported', 'contradicted', 'insufficient']),
  detail: prose,
})
const auditInputSchema = z.strictObject({
  trickId: identifier, revision: digest, verdict: z.enum(['pass', 'fail', 'insufficient']), findings: z.array(findingSchema),
})
const auditSchema = auditInputSchema.extend({
  id: identifier, checkedAt: z.iso.datetime(), kind: z.enum(['evidence', 'semantic']),
})
const archiveSchema = z.strictObject({
  version: z.literal(1), chapters: z.array(chapterSchema), scenes: z.array(sceneSchema), tricks: z.array(trickSchema),
  evidence: z.array(evidenceSchema), audits: z.array(auditSchema),
})

export type ArchiveChapter = z.infer<typeof chapterSchema>
export type ArchiveScene = z.infer<typeof sceneSchema>
export type ArchiveEvidence = z.infer<typeof evidenceSchema>
export type ArchiveConstraint = z.infer<typeof constraintSchema>
export type ArchiveAlternative = z.infer<typeof alternativeSchema>
export type ArchiveTrick = z.infer<typeof trickSchema>
export type ArchiveFinding = z.infer<typeof findingSchema>
export type ArchiveAuditInput = z.infer<typeof auditInputSchema>
export type ArchiveAudit = z.infer<typeof auditSchema>
export type ArchiveSnapshot = z.infer<typeof archiveSchema>

export interface ArchiveImpact {
  trickId: string
  title: string
  paths: string[]
  status: 'unchecked' | 'current' | 'stale'
  latestAudit?: ArchiveAudit
  evidence: { status: ArchiveImpact['status'], audit?: ArchiveAudit }
  semantic: { status: ArchiveImpact['status'], audit?: ArchiveAudit }
}

interface ChapterScan {
  path: string
  digest: string
}

interface ArchiveLocation {
  project: string
  state: string
}

interface ManuscriptSource {
  chapter: ArchiveChapter
  text: string | undefined
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function isWithin(parent: string, child: string): boolean {
  const suffix = relative(parent, child)
  return suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function emptyArchive(): ArchiveSnapshot {
  return { version: 1, chapters: [], scenes: [], tricks: [], evidence: [], audits: [] }
}

function requireItem<T extends { id: string }>(items: readonly T[], id: string, label: string): T {
  const item = items.find(candidate => candidate.id === id)
  if (!item) throw new Error(`Unknown ${label} "${id}".`)
  return item
}

function upsert<T extends { id: string }>(items: T[], value: T): void {
  const index = items.findIndex(item => item.id === value.id)
  if (index === -1) items.push(value)
  else items[index] = value
}

function unique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}.`)
}

function validateArchive(value: unknown): ArchiveSnapshot {
  const snapshot = archiveSchema.parse(value)
  for (const records of [snapshot.chapters, snapshot.scenes, snapshot.tricks, snapshot.evidence, snapshot.audits]) {
    unique(records.map(record => record.id), 'archive record ID')
  }
  unique(snapshot.chapters.map(chapter => chapter.path), 'chapter path')
  unique(snapshot.chapters.map(chapter => String(chapter.order)), 'chapter order')
  unique(snapshot.scenes.map(scene => `${scene.chapterId}/${scene.order}`), 'scene order in chapter')
  for (const scene of snapshot.scenes) requireItem(snapshot.chapters, scene.chapterId, 'chapter')
  for (const evidence of snapshot.evidence) requireItem(snapshot.scenes, evidence.sceneId, 'scene')
  for (const trick of snapshot.tricks) {
    unique(trick.constraints.map(constraint => constraint.id), 'constraint ID')
    unique(trick.alternatives.map(alternative => alternative.id), 'alternative ID')
    for (const record of [...trick.constraints, ...trick.alternatives]) {
      unique(record.evidenceIds, 'evidence reference')
      for (const id of record.evidenceIds) requireItem(snapshot.evidence, id, 'evidence')
    }
    if (trick.revealSceneId) requireItem(snapshot.scenes, trick.revealSceneId, 'reveal scene')
    unique(trick.dependsOn, 'trick dependency')
    collectTricks(snapshot, trick.id)
  }
  for (const audit of snapshot.audits) requireItem(snapshot.tricks, audit.trickId, 'trick')
  return snapshot
}

function collectTricks(snapshot: ArchiveSnapshot, trickId: string): ArchiveTrick[] {
  const resolved = new Map<string, ArchiveTrick>()
  const visiting = new Set<string>()
  function visit(id: string) {
    if (visiting.has(id)) throw new Error(`Trick dependency cycle at "${id}".`)
    if (resolved.has(id)) return
    visiting.add(id)
    const trick = requireItem(snapshot.tricks, id, 'trick')
    for (const dependency of trick.dependsOn) visit(dependency)
    visiting.delete(id)
    resolved.set(id, trick)
  }
  visit(trickId)
  return [...resolved.values()]
}

async function readSource(project: string, path: string): Promise<string> {
  const source = await realpath(resolve(project, path))
  if (!isWithin(project, source)) throw new Error(`Manuscript path leaves the project: ${path}`)
  if (!(await lstat(source)).isFile()) throw new Error(`Manuscript path is not a file: ${path}`)
  return readFile(source, 'utf8')
}

async function readArchive(state: string): Promise<ArchiveSnapshot> {
  const file = resolve(state, 'archive.json')
  try {
    if (!(await lstat(file)).isFile()) throw new Error('Archive file is not a regular file.')
    return validateArchive(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if (isMissing(error)) return emptyArchive()
    throw new Error(`Cannot read archive: ${describeError(error)}`, { cause: error })
  }
}

async function writeArchive(state: string, archive: ArchiveSnapshot): Promise<void> {
  const temporary = resolve(state, `.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(archive, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, resolve(state, 'archive.json'))
  } finally {
    await rm(temporary, { force: true })
  }
}

async function withArchiveLock<T>(state: string, action: () => Promise<T>): Promise<T> {
  const lock = resolve(state, '.write-lock')
  try {
    await mkdir(lock, { mode: 0o700 })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error(`Archive write already in progress. Retry when the other operation finishes. Lock: ${lock}`)
    }
    throw error
  }
  try {
    return await action()
  } finally {
    await rmdir(lock)
  }
}

async function scan(project: string, relativeDir: string): Promise<ChapterScan[]> {
  const path = relativeDir === '.' ? '.' : pathString.parse(relativeDir)
  const directory = await realpath(resolve(project, path))
  if (!isWithin(project, directory)) throw new Error('Manuscript directory leaves the project.')
  const paths: string[] = []
  async function collect(current: string) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const absolute = resolve(current, entry.name)
      if (entry.isDirectory()) await collect(absolute)
      if (entry.isFile() && /\.(?:md|markdown|txt)$/i.test(entry.name)) {
        paths.push(relative(project, absolute).split(sep).join('/'))
      }
    }
  }
  await collect(directory)
  paths.sort(new Intl.Collator('en', { numeric: true }).compare)
  const chapters: ChapterScan[] = []
  for (const path of paths) chapters.push({ path, digest: sha256(await readSource(project, path)) })
  return chapters
}

async function loadSources(project: string, chapters: ArchiveChapter[]): Promise<Map<string, ManuscriptSource>> {
  const sources = await Promise.all(chapters.map(async chapter => {
    let text: string | undefined
    try { text = await readSource(project, chapter.path) } catch (error) {
      if (!isMissing(error)) throw error
    }
    return [chapter.id, { chapter, text }] as const
  }))
  return new Map(sources)
}

function trickMaterial(snapshot: ArchiveSnapshot, trickId: string) {
  const tricks = collectTricks(snapshot, trickId)
  const evidenceIds = new Set(tricks.flatMap(trick =>
    [...trick.constraints, ...trick.alternatives].flatMap(record => record.evidenceIds)))
  const evidence = snapshot.evidence.filter(item => evidenceIds.has(item.id))
  const sceneIds = new Set([
    ...evidence.map(item => item.sceneId),
    ...tricks.flatMap(trick => trick.revealSceneId ? [trick.revealSceneId] : []),
  ])
  const chapterIds = new Set(snapshot.scenes.filter(scene => sceneIds.has(scene.id)).map(scene => scene.chapterId))
  const scenes = snapshot.scenes.filter(scene => chapterIds.has(scene.chapterId))
  const chapters = snapshot.chapters.filter(chapter => chapterIds.has(chapter.id))
  return { tricks, evidence, scenes, chapters }
}

function inspectRevision(snapshot: ArchiveSnapshot, trickId: string, sources: Map<string, ManuscriptSource>): string {
  const { chapters, ...material } = trickMaterial(snapshot, trickId)
  const paths = chapters.map(chapter => {
    const text = sources.get(chapter.id)?.text
    return { id: chapter.id, path: chapter.path, order: chapter.order, digest: text === undefined ? null : sha256(text) }
  })
  return sha256(JSON.stringify({ ...material, paths }))
}

function uniquePosition(text: string, quote: string): number | undefined {
  const index = text.indexOf(quote)
  return index >= 0 && text.indexOf(quote, index + 1) === -1 ? index : undefined
}

function sceneText(snapshot: ArchiveSnapshot, scene: ArchiveScene, text: string): string | undefined {
  const peers = snapshot.scenes.filter(item => item.chapterId === scene.chapterId).sort((a, b) => a.order - b.order)
  const index = peers.findIndex(item => item.id === scene.id)
  const next = peers[index + 1]
  const start = scene.startQuote ? uniquePosition(text, scene.startQuote) : index === 0 ? 0 : undefined
  const end = next ? next.startQuote && uniquePosition(text, next.startQuote) : text.length
  return start !== undefined && typeof end === 'number' && start <= end ? text.slice(start, end) : undefined
}

function compareSceneOrder(snapshot: ArchiveSnapshot, first: ArchiveScene, second: ArchiveScene): number {
  if (first.chapterId === second.chapterId) return first.order - second.order
  return requireItem(snapshot.chapters, first.chapterId, 'chapter').order -
    requireItem(snapshot.chapters, second.chapterId, 'chapter').order
}

function checkEvidence(
  snapshot: ArchiveSnapshot, trick: ArchiveTrick, constraint: ArchiveConstraint, evidence: ArchiveEvidence,
  sources: Map<string, ManuscriptSource>,
): ArchiveFinding {
  const ref = { constraintId: constraint.id, evidenceId: evidence.id }
  const scene = requireItem(snapshot.scenes, evidence.sceneId, 'scene')
  const source = sources.get(scene.chapterId)
  if (!evidence.quote) return { ...ref, status: 'planned', detail: 'Evidence is planned and has no manuscript excerpt.' }
  if (source?.text === undefined) return { ...ref, status: 'missing', detail: 'Manuscript file is missing.' }
  const text = sceneText(snapshot, scene, source.text)
  if (text === undefined) {
    return { ...ref, status: 'ambiguous', detail: `Check scene boundaries in ${source.chapter.path}.` }
  }
  if (!text.includes(evidence.quote)) {
    return { ...ref, status: 'missing', detail: `Excerpt is absent from scene "${scene.id}" in ${source.chapter.path}.` }
  }
  if (uniquePosition(text, evidence.quote) === undefined) {
    return { ...ref, status: 'ambiguous', detail: `Excerpt occurs more than once in scene "${scene.id}" in ${source.chapter.path}.` }
  }
  if (trick.revealSceneId && evidence.purpose !== 'reveal') {
    const reveal = requireItem(snapshot.scenes, trick.revealSceneId, 'scene')
    const revealSource = sources.get(reveal.chapterId)
    if (revealSource?.text === undefined || sceneText(snapshot, reveal, revealSource.text) === undefined) {
      return { ...ref, status: 'ambiguous', detail: 'The reveal scene cannot be located. Check its manuscript file and scene boundaries.' }
    }
    const order = compareSceneOrder(snapshot, scene, reveal)
    if (order > 0) {
      return { ...ref, status: 'after-reveal', detail: `Evidence appears after the planned reveal, in ${source.chapter.path}.` }
    }
    if (order === 0) {
      return { ...ref, status: 'ambiguous', detail: `Evidence and reveal are in the same scene in ${source.chapter.path}. Check their order manually.` }
    }
  }
  return { ...ref, status: 'verified', detail: `Excerpt located in scene "${scene.id}" in ${source.chapter.path}.` }
}

function evidenceFindings(
  snapshot: ArchiveSnapshot, trick: ArchiveTrick, sources: Map<string, ManuscriptSource>,
): ArchiveFinding[] {
  return trick.constraints.flatMap(constraint => {
    if (constraint.evidenceIds.length === 0) {
      return [{ constraintId: constraint.id, status: 'planned', detail: 'No evidence linked to this constraint.' }]
    }
    return constraint.evidenceIds.map(id =>
      checkEvidence(snapshot, trick, constraint, requireItem(snapshot.evidence, id, 'evidence'), sources))
  })
}

function auditVerdict(findings: ArchiveFinding[]): ArchiveAudit['verdict'] {
  if (findings.some(finding => finding.status === 'after-reveal' || finding.status === 'missing')) return 'fail'
  if (!findings.length || findings.some(finding => finding.status !== 'verified')) return 'insufficient'
  return 'pass'
}

function assertSemanticFindings(trick: ArchiveTrick, result: ArchiveAuditInput): void {
  for (const finding of result.findings) {
    const constraint = requireItem(trick.constraints, finding.constraintId, 'constraint')
    if (finding.evidenceId && !constraint.evidenceIds.includes(finding.evidenceId)) {
      throw new Error(`Evidence "${finding.evidenceId}" is not linked to constraint "${constraint.id}".`)
    }
    if (!['supported', 'contradicted', 'insufficient'].includes(finding.status)) {
      throw new Error('A semantic finding must be supported, contradicted, or insufficient.')
    }
  }
  const hasContradiction = result.findings.some(finding => finding.status === 'contradicted')
  const allSupported = trick.constraints.length > 0 && trick.constraints.every(constraint =>
    result.findings.some(finding => finding.constraintId === constraint.id && finding.status === 'supported')) &&
    result.findings.every(finding => finding.status === 'supported')
  const verdict = hasContradiction ? 'fail' : allSupported ? 'pass' : 'insufficient'
  if (result.verdict !== verdict) throw new Error(`Semantic verdict must be "${verdict}" for these findings.`)
}

function makeAudit(input: ArchiveAuditInput, kind: ArchiveAudit['kind']): ArchiveAudit {
  return { ...input, kind, id: randomUUID(), checkedAt: new Date().toISOString() }
}

function auditFreshness(revision: string, audit?: ArchiveAudit): ArchiveImpact['evidence'] {
  if (!audit) return { status: 'unchecked' }
  return { status: revision === audit.revision ? 'current' : 'stale', audit }
}

function namedArtifact(state: string, name: string, format: 'json' | 'md'): string {
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,119}$/u.test(name)) {
    throw new Error('Use a filename with letters, numbers, underscores, dots or hyphens.')
  }
  return resolve(state, 'exports', name.endsWith(`.${format}`) ? name : `${name}.${format}`)
}

/** Project-scoped manuscript archive. Only trusted host adapters should call its write methods. */
export class NovelArchive {
  private readonly projectRoot: string
  private readonly stateRoot: string

  constructor(projectRoot: string, stateRoot: string) {
    this.projectRoot = projectRoot
    this.stateRoot = stateRoot
  }

  private async location(): Promise<ArchiveLocation> {
    const project = await realpath(this.projectRoot)
    if (!(await lstat(project)).isDirectory()) throw new Error('The manuscript root must be a directory.')
    const requestedState = resolve(this.stateRoot)
    if (isWithin(project, requestedState)) throw new Error('Archive state must be outside the manuscript directory.')
    await mkdir(requestedState, { recursive: true, mode: 0o700 })
    const root = await realpath(requestedState)
    const state = resolve(root, sha256(project))
    if (isWithin(project, root) || isWithin(state, project)) {
      throw new Error('Archive state must be outside the manuscript directory.')
    }
    await mkdir(state, { recursive: true, mode: 0o700 })
    if (!(await lstat(state)).isDirectory()) throw new Error('Archive directory must be a regular directory.')
    return { project, state }
  }

  private async update<T>(edit: (snapshot: ArchiveSnapshot, location: ArchiveLocation) => T | Promise<T>): Promise<T> {
    const location = await this.location()
    return withArchiveLock(location.state, async () => {
      const snapshot = await readArchive(location.state)
      const result = await edit(snapshot, location)
      await writeArchive(location.state, validateArchive(snapshot))
      return result
    })
  }

  async snapshot(): Promise<ArchiveSnapshot> {
    return readArchive((await this.location()).state)
  }

  async stateDirectory(): Promise<string> {
    return (await this.location()).state
  }

  async readPrefix(chapterId: string, through?: number, fromChapterId?: string): Promise<{ text: string, revision: string }> {
    const { project, state } = await this.location()
    const snapshot = await readArchive(state)
    const throughChapter = requireItem(snapshot.chapters, chapterId, 'chapter')
    const fromOrder = fromChapterId ? requireItem(snapshot.chapters, fromChapterId, 'chapter').order : 0
    if (fromOrder > throughChapter.order) throw new Error('The starting chapter is after the reading cutoff.')
    const chapters = snapshot.chapters.filter(chapter => chapter.order >= fromOrder && chapter.order <= throughChapter.order)
      .sort((a, b) => a.order - b.order)
    const separator = '\n\n'
    const parts: string[] = []
    const maximumLength = 120_000
    let length = 0
    for (const chapter of chapters) {
      let text = await readSource(project, chapter.path)
      if (chapter.id === chapterId && through !== undefined) {
        const lines = text.split(/\r?\n/)
        if (!Number.isSafeInteger(through) || through < 1 || through > lines.length) {
          throw new Error(`The reading cutoff must be a line from 1 to ${lines.length}.`)
        }
        text = lines.slice(0, through).join('\n')
      }
      length += text.length + (parts.length ? separator.length : 0)
      if (length > maximumLength) throw new Error(`The reading prefix exceeds ${maximumLength} characters.`)
      parts.push(text)
    }
    const text = parts.join(separator)
    return { text, revision: sha256(text) }
  }

  async scanChapters(relativeDir = '.'): Promise<ChapterScan[]> {
    return scan((await this.location()).project, relativeDir)
  }

  async importChapters(relativeDir = '.'): Promise<ArchiveSnapshot> {
    return this.update(async (snapshot, { project }) => {
      const chapters = await scan(project, relativeDir)
      let order = Math.max(-1, ...snapshot.chapters.map(chapter => chapter.order)) + 1
      for (const scanned of chapters) {
        const existing = snapshot.chapters.find(chapter => chapter.path === scanned.path)
        if (existing) {
          existing.digest = scanned.digest
          continue
        }
        const id = randomUUID()
        snapshot.chapters.push({ ...scanned, id, order })
        snapshot.scenes.push({ id, chapterId: id, title: basename(scanned.path), order: 0 })
        order += 1
      }
      return snapshot
    })
  }

  async orderChapters(chapterIds: string[]): Promise<void> {
    await this.update(snapshot => {
      unique(chapterIds, 'chapter ID')
      if (chapterIds.length !== snapshot.chapters.length) throw new Error('Supply all chapter IDs in manuscript order.')
      chapterIds.forEach((id, index) => { requireItem(snapshot.chapters, id, 'chapter').order = index })
      snapshot.chapters.sort((a, b) => a.order - b.order)
    })
  }

  async moveChapter(chapterId: string, path: string): Promise<ArchiveChapter> {
    return this.update(async (snapshot, { project }) => {
      const chapter = requireItem(snapshot.chapters, chapterId, 'chapter')
      chapter.path = pathString.parse(path)
      chapter.digest = sha256(await readSource(project, chapter.path))
      return chapter
    })
  }

  async putScene(input: unknown): Promise<void> {
    await this.update(snapshot => { upsert(snapshot.scenes, sceneSchema.parse(input)) })
  }

  async putEvidence(input: unknown): Promise<void> {
    await this.update(snapshot => { upsert(snapshot.evidence, evidenceSchema.parse(input)) })
  }

  async putTrick(input: unknown, options: { createOnly?: boolean } = {}): Promise<void> {
    await this.update(snapshot => {
      const trick = trickSchema.parse(input)
      if (options.createOnly && snapshot.tricks.some(existing => existing.id === trick.id)) {
        throw new Error(`Trick "${trick.id}" already exists.`)
      }
      upsert(snapshot.tricks, trick)
    })
  }

  async putConstraint(trickId: string, input: unknown): Promise<void> {
    await this.update(snapshot => {
      const trick = requireItem(snapshot.tricks, trickId, 'trick')
      upsert(trick.constraints, constraintSchema.parse(input))
    })
  }

  async putAlternative(trickId: string, input: unknown): Promise<void> {
    await this.update(snapshot => {
      const trick = requireItem(snapshot.tricks, trickId, 'trick')
      upsert(trick.alternatives, alternativeSchema.parse(input))
    })
  }

  async audit(trickId: string): Promise<ArchiveAudit> {
    return this.update(async (snapshot, { project }) => {
      const trick = requireItem(snapshot.tricks, trickId, 'trick')
      const sources = await loadSources(project, trickMaterial(snapshot, trickId).chapters)
      const revision = inspectRevision(snapshot, trickId, sources)
      const findings = evidenceFindings(snapshot, trick, sources)
      const audit = makeAudit({ trickId, revision, verdict: auditVerdict(findings), findings }, 'evidence')
      snapshot.audits.push(audit)
      return audit
    })
  }

  async recordAudit(input: unknown): Promise<ArchiveAudit> {
    return this.update(async (snapshot, { project }) => {
      const result = auditInputSchema.parse(input)
      const trick = requireItem(snapshot.tricks, result.trickId, 'trick')
      const sources = await loadSources(project, trickMaterial(snapshot, trick.id).chapters)
      if (result.revision !== inspectRevision(snapshot, trick.id, sources)) {
        throw new Error('The manuscript or archive changed. Run the evidence audit again before recording a semantic verdict.')
      }
      assertSemanticFindings(trick, result)
      const audit = makeAudit(result, 'semantic')
      snapshot.audits.push(audit)
      return audit
    })
  }

  async impact(paths?: string[]): Promise<ArchiveImpact[]> {
    const { project, state } = await this.location()
    const snapshot = await readArchive(state)
    const selectedPaths = paths && new Set(paths.map(path => pathString.parse(path)))
    const scopes = snapshot.tricks.map(trick => ({ trick, chapters: trickMaterial(snapshot, trick.id).chapters }))
    const selected = scopes.filter(({ chapters }) => !selectedPaths || chapters.some(chapter => selectedPaths.has(chapter.path)))
    const referencedChapters = new Set(selected.flatMap(({ chapters }) => chapters.map(chapter => chapter.id)))
    const sources = await loadSources(project, snapshot.chapters.filter(chapter => referencedChapters.has(chapter.id)))
    return selected.map(({ trick, chapters }) => {
      const audits = snapshot.audits.filter(audit => audit.trickId === trick.id)
      const revision = inspectRevision(snapshot, trick.id, sources)
      const latestAudit = audits.at(-1)
      return {
        trickId: trick.id,
        title: trick.title,
        paths: chapters.map(chapter => chapter.path),
        status: auditFreshness(revision, latestAudit).status,
        ...(latestAudit ? { latestAudit } : {}),
        evidence: auditFreshness(revision, audits.findLast(audit => audit.kind === 'evidence')),
        semantic: auditFreshness(revision, audits.findLast(audit => audit.kind === 'semantic')),
      }
    })
  }

  async exportBackup(): Promise<ArchiveSnapshot> {
    return this.snapshot()
  }

  async restoreBackup(input: unknown): Promise<ArchiveSnapshot> {
    const backup = validateArchive(input)
    const { state } = await this.location()
    return withArchiveLock(state, async () => {
      const archive = await readArchive(state)
      if (archive.chapters.length || archive.scenes.length || archive.tricks.length || archive.evidence.length || archive.audits.length) {
        throw new Error('Restore requires an empty archive. Choose an empty project or a separate state directory.')
      }
      await writeArchive(state, backup)
      return backup
    })
  }

  private async writeArtifact(name: string, format: 'json' | 'md', content: string): Promise<string> {
    const file = namedArtifact((await this.location()).state, name, format)
    const directory = dirname(file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!(await lstat(directory)).isDirectory()) throw new Error('Archive exports must be stored in a regular directory.')
    await writeFile(file, content, { flag: 'wx', mode: 0o600 })
    return file
  }

  async exportBackupFile(name: string): Promise<string> {
    return this.writeArtifact(name, 'json', JSON.stringify(await this.exportBackup(), null, 2) + '\n')
  }

  async restoreBackupFile(name: string): Promise<ArchiveSnapshot> {
    const file = namedArtifact((await this.location()).state, name, 'json')
    if (!(await lstat(dirname(file))).isDirectory() || !(await lstat(file)).isFile()) {
      throw new Error('Restore requires a regular backup file in the archive export directory.')
    }
    return this.restoreBackup(JSON.parse(await readFile(file, 'utf8')))
  }

  async writeReportFile(name: string, content: string): Promise<string> {
    return this.writeArtifact(name, 'md', content)
  }
}
