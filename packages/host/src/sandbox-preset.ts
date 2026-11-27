/**
 * Isolated Cordis preset plugin for `mayfly-cloud` sessions.
 *
 * Mounts transparent `SandboxRoutingFileSystem` (`ctx.fs`) and
 * `SandboxRoutingSubprocessRuntime` (`ctx.subprocess`) inside the preset's
 * isolated realm so standard coding tools (`read`, `write`, `edit`, `glob`,
 * `grep`, `bash`) execute inside the bound E2B + LayerFS 2.0 workspace while
 * leaving every other preset untouched.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox-preset
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from './sandbox/service.ts'

/** Stable Cordis plugin name for the `mayfly-cloud` execution-world bridge. */
export const name = 'mayfly-sandbox-preset'

/** Host coordinator required to route bound cloud sandbox sessions. */
export const inject = ['mayflySandbox']

/**
 * Provide isolated `fs` and `subprocess` routing services inside the
 * `mayfly-cloud` preset scope.
 * @param ctx - Isolated preset group context (`isolate: { fs, subprocess, shell }`).
 */
export function apply(ctx: Context): void {
  ctx.mayflySandbox.mountPresetRuntime(ctx)
}
