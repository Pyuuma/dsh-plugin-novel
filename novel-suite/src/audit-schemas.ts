/**
 * Structured audit-verdict `outputSchema` constants for the novel-dispatch
 * sync instances. Every audit role shares one five-key verdict frame —
 * `contradictions`, `uncluedClues`, `fairnessViolations`, `unresolved`,
 * `notes` — so the lead aggregates verdicts from different auditors with one
 * deterministic shape; the per-role constants differ only in the field
 * descriptions that aim each auditor at its own dimension.
 *
 * The constants are object-rooted JSON Schemas within
 * `assertObjectJsonSchema`'s enforced subset (`@deepseek-ai/dsh-tools`), which
 * `startActivation` re-asserts before handing them to a provider. The child
 * captures the verdict through its injected `structured_output` tool; the
 * provider validates the captured value against the requested schema before
 * publishing {@link SubagentResult.structured}.
 *
 * @module
 */
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'

/**
 * The audit roles this suite ships verdict schemas for. A sync-mode
 * `novel_dispatch_<role>` instance must select its schema from this set; a
 * background-mode instance never reads it.
 */
export const AUDIT_OUTPUT_SCHEMAS: Readonly<Record<string, ObjectJsonSchema>> = {
  logic_audit: {
    type: 'object',
    description: 'Structured logic-audit verdict for the assigned chapters. An empty array means that dimension passed.',
    additionalProperties: false,
    properties: {
      contradictions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Logical contradictions: pairs of statements (across chapters, the canon digest, or character testimony) that cannot both hold. Each entry names both locations.',
      },
      uncluedClues: {
        type: 'array',
        items: { type: 'string' },
        description: 'Critical story facts the draft relies on without any planted clue supporting them.',
      },
      fairnessViolations: {
        type: 'array',
        items: { type: 'string' },
        description: 'Fair-play violations: the intended solution (truth view) uses information the reader-visible text never presents.',
      },
      unresolved: {
        type: 'array',
        items: { type: 'string' },
        description: 'Open questions the draft raised without answering them or explicitly deferring them to a later chapter.',
      },
      notes: {
        type: 'string',
        description: 'Overall assessment and revision priorities, most urgent first.',
      },
    },
    required: ['contradictions', 'uncluedClues', 'fairnessViolations', 'unresolved', 'notes'],
  },
  clue_audit: {
    type: 'object',
    description: 'Structured clue-ledger audit verdict for the assigned chapters. An empty array means that dimension passed.',
    additionalProperties: false,
    properties: {
      contradictions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Clue conflicts: clues whose planted surface and recorded truth side disagree, or whose dependsOn links point at missing clues.',
      },
      uncluedClues: {
        type: 'array',
        items: { type: 'string' },
        description: 'Ledger clues that no chapter plants or echoes, and chapter passages that present clue-like information no ledger record covers.',
      },
      fairnessViolations: {
        type: 'array',
        items: { type: 'string' },
        description: 'Fair-play violations: clues marked fair-play visible that the text only implies, or red herrings presented with unfair emphasis.',
      },
      unresolved: {
        type: 'array',
        items: { type: 'string' },
        description: 'Clues left in planted/echoed status past their planned resolution point, and resolutions that skip a planned echo.',
      },
      notes: {
        type: 'string',
        description: 'Overall assessment of clue coverage and suggested ledger updates.',
      },
    },
    required: ['contradictions', 'uncluedClues', 'fairnessViolations', 'unresolved', 'notes'],
  },
  timeline_audit: {
    type: 'object',
    description: 'Structured timeline audit verdict for the assigned chapters. An empty array means that dimension passed.',
    additionalProperties: false,
    properties: {
      contradictions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Timeline contradictions: events that cannot coexist in the story chronology, including unresolved contradicts links.',
      },
      uncluedClues: {
        type: 'array',
        items: { type: 'string' },
        description: 'Chapter passages that assert dated facts no timeline event records.',
      },
      fairnessViolations: {
        type: 'array',
        items: { type: 'string' },
        description: 'Chronology fair-play violations: reader-visible timing that makes the real sequence impossible to reconstruct honestly.',
      },
      unresolved: {
        type: 'array',
        items: { type: 'string' },
        description: 'Gaps the draft depends on: unplaced intervals, characters with no whereAbouts coverage in a scene they appear in.',
      },
      notes: {
        type: 'string',
        description: 'Overall assessment of chronology integrity and suggested timeline events to add or reconcile.',
      },
    },
    required: ['contradictions', 'uncluedClues', 'fairnessViolations', 'unresolved', 'notes'],
  },
}

/**
 * The verdict schema for one audit role.
 * @param role - the dispatch role id (e.g. `logic_audit`).
 * @returns the role's object-rooted verdict schema for `startActivation`.
 * @throws {HarnessError} `NOVEL_AUDIT_SCHEMA_UNKNOWN` when the role has no
 *   schema — a sync-mode instance must use one of {@link AUDIT_OUTPUT_SCHEMAS}'s
 *   roles, or background mode.
 */
export function auditOutputSchema(role: string): ObjectJsonSchema {
  const schema = AUDIT_OUTPUT_SCHEMAS[role]
  if (schema === undefined) {
    throw new HarnessError(
      `novel-dispatch: sync mode has no audit verdict schema for role "${role}"; `
      + `use one of ${Object.keys(AUDIT_OUTPUT_SCHEMAS).join(', ')} or switch the instance to background mode`,
      'NOVEL_AUDIT_SCHEMA_UNKNOWN',
    )
  }
  return schema
}
