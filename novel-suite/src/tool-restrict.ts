/**
 * Preset-facing tool restriction over `ctx.tools.restrict()`. A function
 * plugin mounted inside a preset composition: its `allow`/`deny` lists attach
 * to the mounting scope's registry layer, and the registry then filters every
 * tool an agent composed on that preset INHERITS — the global catalog and
 * every ancestor layer, this preset's own scoped registrations included —
 * through every restriction on its scope chain. Only the viewing agent's own
 * registrations bypass the filter. A preset row therefore cannot use `allow`
 * to mask globals while keeping its sibling rows visible: an allow list also
 * strips the preset's own tools (canon reads, fs, messaging) from the composed
 * agents. The stock compositions have no declarative restrict row, so this
 * module provides the suite's preset tool walls: writer and auditor presets
 * deny the host-plane tool names by name, and a deny list filters only the
 * named tools, so the preset's own scoped registrations stay visible to its
 * agents.
 *
 * Must mount inside an agent preset: `tools.restrict()` refuses unscoped
 * contexts (a context-global restriction would mask every agent). `allow` and
 * `deny` intersect across the scope chain, so several restriction rows can
 * compose. Named tools must exist in the global catalog when the row loads;
 * an empty allow list is valid and denies every inherited tool.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-error'

/** Cordis plugin name. */
export const name = 'tool-restrict'

/** Services required to reach the tool registry. */
export const inject = ['tools']

/** Plugin configuration: the tool mask applied at the mounting scope. */
export interface Config {
  /**
   * Keep only these names among the tools a composed agent inherits — the
   * global catalog and every ancestor layer, the preset's own scoped
   * registrations included. Prefer `deny` for preset walls: an allow list
   * here also strips the preset's own tools from its agents. Omitted or null
   * reads as absent.
   */
  allow?: string[] | undefined
  /** Remove these tool names from what a composed agent inherits; only the named tools are filtered, so sibling scoped registrations stay visible. Omitted or null reads as absent. */
  deny?: string[] | undefined
}

/** Schemastery configuration for the restrict rows. `default(undefined)` keeps omitted lists absent: schemastery otherwise materializes them as empty arrays, which would turn a deny-only row into a deny-all row. */
export const Config: z<Config> = z.object({
  allow: (z.array(z.string()) as z<string[] | undefined>).default(undefined),
  deny: (z.array(z.string()) as z<string[] | undefined>).default(undefined),
})

/**
 * Mount one restriction row: validate the filter is non-empty, then hand it
 * to the tool registry, which owns name validation and scope-chain semantics.
 * @param ctx - the preset-scoped context the restriction attaches to.
 * @param config - validated plugin config.
 * @returns after the restriction is registered.
 */
export function apply(ctx: Context, config: Config): void {
  // An explicit YAML null reads as an absent list, so an all-null row still
  // reaches the empty-filter failure instead of crashing inside the registry.
  const allow = config.allow ?? undefined
  const deny = config.deny ?? undefined
  if (allow === undefined && deny === undefined) {
    throw new HarnessError(
      'tool-restrict: a restrict row must set `allow` and/or `deny` (an empty filter would silently do nothing)',
      'TOOL_RESTRICT_EMPTY_FILTER',
    )
  }
  ctx.tools.restrict({
    ...(allow === undefined ? {} : { allow }),
    ...(deny === undefined ? {} : { deny }),
  })
}
