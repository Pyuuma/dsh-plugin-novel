/**
 * Typecheck probe: verifies the novel-suite resolution path — the story-canon
 * contract types, the Cordis `Context` declaration merge, and `defineTool`
 * from harness source — without built artifacts. Types only; nothing here is
 * runtime code, and the module exports nothing meant for consumption.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ClueId } from '../src/story-canon-def.ts'
import type { CanonView, CluePublicView, ClueRecord, StoryCanonService } from '../src/story-canon-def.ts'

/**
 * Read one clue through both views against the contract. Assignments below
 * fail the build if the view projection types drift: the truth view must
 * expose the truth side, the default (public) view must not.
 * @param canon - the story-canon service as a consumer receives it.
 * @param id - clue to read.
 * @returns both view results.
 */
export async function probeCanonReads(
  canon: StoryCanonService,
  id: ClueId,
): Promise<{ truth: ClueRecord | undefined; public: CluePublicView | undefined; guard: string }> {
  const truth = await canon.getClue(id, 'truth')
  const truthSide: string | undefined = truth?.truth
  const publicView = await canon.getClue(id)
  // @ts-expect-error the public projection strips the truth-side field; if
  // this line ever type-checks, the leak guard has regressed.
  const leaked = publicView?.truth
  return {
    truth,
    public: publicView,
    guard: truthSide !== undefined || leaked !== undefined ? 'probe-read-both-sides' : 'probe-ok',
  }
}

/**
 * A view-typed query: the predicate must receive only the projected record,
 * so a `'public'` query cannot read truth-side fields.
 * @param canon - the story-canon service.
 * @param view - requested view.
 * @returns matching clue titles.
 */
export async function probeCanonQuery(canon: StoryCanonService, view: CanonView): Promise<string[]> {
  const records = await canon.queryClues((record) => {
    // @ts-expect-error the public-view predicate cannot see the truth side.
    return record.truth.length > 0 || record.title.length > 0
  }, view)
  return records.map((record) => record.title)
}

/**
 * Resolve the merged Cordis context member: fails the build if the
 * `declare module '@deepseek-ai/cordis'` merge in the contract is not picked
 * up through the harness-source paths.
 * @param ctx - any Cordis context.
 * @returns the context's story-canon service.
 */
export function probeContextMerge(ctx: Context): StoryCanonService {
  return ctx.storyCanon
}

/**
 * Build a minimal canon-backed tool through `defineTool`, exercising the
 * harness tool-definition types (parameter inference, output schema value
 * inference, `ContentBlock` rendering) against harness source.
 * @param canon - the story-canon service the tool reads from.
 * @returns the registry-ready tool definition.
 */
export function probeCanonTool(canon: StoryCanonService) {
  return defineTool({
    name: 'probe_canon_get',
    description: 'Typecheck-only probe tool: read one clue through the public view.',
    parameters: {
      id: { type: 'string', required: true, description: 'Clue id to look up.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          title: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.found ? `clue: ${value.title ?? ''}` : 'clue not found',
      }],
    },
    async execute(args) {
      const clue = await canon.getClue(ClueId(args.id))
      if (clue === undefined) return { found: false }
      return { found: true, title: clue.title }
    },
  })
}
