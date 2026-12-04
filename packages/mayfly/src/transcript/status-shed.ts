/**
 * The shed ranks of the single-row status footer: what the row gives up first when it does not fit (see `MayflyShedNode`).
 * A lower rank gives way earlier across every entry of the row, so interactive views and active execution modes stay visible
 * while optional telemetry compacts cleanly: the provider, the cache bar, the thinking level (and sandbox layer tag),
 * the context bar's width (down to its percentage), the git/sandbox facts, the directory's depth, the directory's name,
 * the context readout, and last the model.
 *
 * @module @ephemeral-ai/mayfly/transcript/status-shed
 */

import { ui, type MayflyShedForm, type MayflyStatusNode } from '@ephemeral-ai/mayfly-ui'

/** Shed ranks, in the order they are given up. */
export const SHED = Object.freeze({ provider: 10, cache: 15, effort: 20, bar: 30, git: 40, cwd: 50, directory: 60, context: 70, model: 80 })

/**
 * A status node with its narrower forms, or the node itself when it has none.
 * @param full - the form shown while the row fits.
 * @param narrower - the forms the row falls back to, each at its rank.
 * @returns the node to publish.
 */
export function shedNode(full: MayflyStatusNode, narrower: readonly MayflyShedForm[]): MayflyStatusNode {
  return narrower.length === 0 ? full : ui.shed(full, narrower)
}
