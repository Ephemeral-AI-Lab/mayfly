/**
 * @ephemeral-ai/mayfly/core — Mayfly terminal UI core: the tree's only
 * `@earendil-works/pi-tui` adapter. Loading the plugin probes the terminal
 * background (OSC 11, before raw mode), starts the alternate-screen renderer
 * over `ProcessTerminal`, and registers the `mayflyScreen`, `mayflyKeymap`,
 * `mayflyTerminalInfo`, and `mayflyComponents` services; `mayflyTheme` is
 * provided separately by the `mayfly-theme-dark` subpath plugin. A global key
 * dispatcher mounted as a TUI input listener consumes handler-carrying key
 * actions before focus routing. Unloading stops the terminal and restores
 * its state.
 *
 * @module @ephemeral-ai/mayfly/core
 */

import type { Context } from '@deepseek-ai/cordis'
import { MayflyComponentsService } from './components.ts'
import { MayflyKeymapService } from './keymap.ts'
import { MayflyScreenService } from './screen.ts'
import { MayflyTerminalInfoService, backgroundFromRgb, probeTerminalBackground } from './terminal-info.ts'
import { startMayflyTerminal, type MayflyTerminalRuntime } from './terminal.ts'
import { mountMayflySurfaceRenderer } from './surface-renderer.ts'
import { contextHintTranslator, mountContextHintLocale } from './context-hint-locale.ts'
import { ThemeModelService } from '../frontend/theme.ts'

export { MayflyComponentsService, type MayflyComponentsDeps } from './components.ts'
export { GutterComponent } from './gutter.ts'
export { CompletionDrawer, hitDrawerRow } from './completion-drawer.ts'
export type { CompletionDrawerSource } from './completion-drawer.ts'
export { MayflyKeymapError, MayflyKeymapService, type MayflyKeymapErrorCode } from './keymap.ts'
export {
  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
  containsPoint,
  isMalformedMouseSequence,
  normalizePointerHit,
  parseMouseEvent,
  resolveMouseMode,
  type MayflyMouseButton,
  type MayflyMouseEvent,
  type MayflyMouseMode,
  type MayflyMouseModifiers,
  type MayflyPointerEvent,
  type MayflyPointerHit,
  type MayflyPointerHitKind,
  type MayflyPointerTarget,
  type PointerRect,
} from './mouse.ts'
export { MayflyScreenService } from './screen.ts'
export { normalizeWheelInput } from './terminal.ts'
export { sanitizeShellOutput } from './shell-output.ts'
export {
  PLUGIN_VIEW_MAX_DEPTH,
  paintPluginTone,
  sanitizePluginText,
  summarizePluginView,
} from './plugin-view.ts'
export {
  MayflyTerminalInfoService,
  PROBE_TIMEOUT_MS,
  backgroundFromRgb,
  probeTerminalBackground,
  type MayflyProbeProcess,
} from './terminal-info.ts'
export {
  MAYFLY_UI_IMAGE_CACHE,
  MayflyUiImagesService,
  type MayflyUiImageBytes,
  type MayflyUiImageLoader,
  type MayflyUiImageSource,
  type MayflyUiImageState,
} from './ui-images.ts'
export { concatRows } from './ui-rows.ts'
export { alignDiffLines, diffChangeCounts, diffModel, paintDiffRows, paintDiffSegment, DIFF_ALIGN_MAX_EDITS, DIFF_CONTEXT_ROWS, type DiffModel, type DiffOp, type DiffPaintColors, type DiffPaintOptions, type DiffRowModel, type DiffSegment, type DiffStyle, type DiffWidthHelpers } from './diff-align.ts'
export { WindowController, type MayflyWindow } from './window-controller.ts'
export { visibleWidth } from './width.ts'
export type { MayflyViewsSource } from './views-lane.ts'
export {
  compileMayflyEditorShellNode,
  compileMayflyStatusNode,
  compileMayflyUiNode,
  type MayflyCompiledEditorShell,
  type MayflyEditorShellComponent,
  type MayflyCompiledStatus,
  type MayflyEditorShellRenderOptions,
  type MayflyEditorShellRenderResult,
  type MayflyCompiledUi,
  type MayflyEditorShellCompileResult,
  type MayflyEditorShellCompilerOptions,
  type MayflyStatusCompileFailure,
  type MayflyStatusCompileResult,
  type MayflyStatusCompilerOptions,
  type MayflyStatusComponent,
  type MayflyStatusRenderResult,
  type MayflyUiCompileFailure,
  type MayflyUiCompileResult,
  type MayflyUiCompilerOptions,
  type MayflyUiViewport,
} from './ui-compiler.ts'
export {
  MAYFLY_UI_MAX_ATTACHMENT_ID,
  MAYFLY_UI_MAX_COLLECTION,
  MAYFLY_UI_MAX_IMAGES,
  MAYFLY_UI_MAX_IMAGE_ROWS,
  MAYFLY_UI_MAX_DEPTH,
  MAYFLY_UI_MAX_ID,
  MAYFLY_UI_MAX_LABEL,
  MAYFLY_UI_MAX_NODES,
  clipLabel,
  validateMayflyEditorShellNode,
  validateMayflyStatusNode,
  validateMayflyUiNode,
} from './ui-validator.ts'
export type {
  MayflyEditorShellNode,
  MayflyUiErrorCode,
  MayflyValidationResult,
} from './ui-contracts.ts'
export {
  TITLE_MAX_CHARS,
  buildClipboardOsc52,
  buildTitleOsc0,
  emitClipboardOsc52,
  sanitizeTitleText,
  type MayflyEscapeProcess,
} from './terminal-escape.ts'
export type {
  MayflyAutocompleteItem,
  MayflyAutocompleteProvider,
  MayflyAutocompleteSuggestions,
  MayflyColorFn,
  MayflyComponent,
  MayflyComponents,
  MayflyEditor,
  MayflyEditorOptions,
  MayflyEditorSubmitAttempt,
  MayflyFocusable,
  MayflyFocusIdentity,
  MayflyImage,
  MayflyImageOptions,
  MayflyKeyAction,
  MayflyKeyBinding,
  MayflyKeymap,
  MayflyKeyScope,
  MayflySeenAction,
  MayflyOverlayAnchor,
  MayflyOverlayHandle,
  MayflyOverlayOptions,
  MayflyOverlaySize,
  MayflyOverlayUnfocusOptions,
  MayflyRgbColor,
  MayflyScreen,
  MayflyScreenSlot,
  MayflySelectItem,
  MayflySemanticColors,
  MayflySubmittedDraft,
  MayflyTerminalInfo,
  MayflyTheme,
} from './types.ts'

/** Stable Cordis plugin name. */
export const name = 'mayfly-core'

/**
 * Probe the terminal, start it, and mount the L1 services. `mayflyKeymap`
 * instantiates directly (see below); the remaining services are class
 * plugins on their own fibers, so unloading this plugin unregisters all of
 * them. The terminal's owner effect is registered before the probe and its
 * restore is awaited by the unload; the plugin's other disposables run
 * concurrently with it and tolerate a stopping runtime. `mayflyComponents`
 * mounts as a sub-plugin injecting `mayflyTheme`: while no theme provider is
 * loaded the sub-plugin waits, and a provider swap rebuilds the factory
 * through Cordis reload semantics.
 * @param ctx - plugin context.
 */
export async function apply(ctx: Context): Promise<void> {
  ctx.plugin(ThemeModelService)
  // The terminal's owner is registered before the probe acquires anything.
  // Terminal restore starts first at unload and is awaited by the Fiber; the
  // Fiber's children dispose concurrently with it and must tolerate a
  // stopping runtime — a stopped TUI ignores late requestRender calls.
  let runtime: MayflyTerminalRuntime | undefined
  ctx.effect(() => () => runtime?.stop())
  const background = backgroundFromRgb(await probeTerminalBackground())
  // Fiber invalidation is immediate; its effect cleanup waits for this asynchronous apply to settle.
  if (ctx.fiber.uid === null) return
  runtime = startMayflyTerminal(undefined, {
    background,
    onSchemeChange: (scheme) => {
      ctx.emit('mayfly/terminal-theme-changed', scheme)
    },
    screenMode: 'alternate',
    // A streaming tail rewrites the whole viewport through the index-aligned diff; the shadow grid turns one appended
    // row into a scroll plus only the rows it cannot explain, and unrecognized writes pass through and rebuild.
    outputOptimizer: true,
    ambientOutput: { stdout: process.stdout, stderr: process.stderr },
  })
  mountContextHintLocale(ctx, runtime.requestRender)
  // The keymap instantiates directly instead of as a class plugin so the
  // dispatcher below can close over the instance: the runtime predates the
  // service, and the Context proxy rejects service access without an inject
  // declaration — which a self-provided service cannot carry. Registration
  // is still effect-bound, so unloading reverts it.
  const keymap = new MayflyKeymapService(ctx)
  // A rebind changes hints on screen: repaint them at once.
  ctx.effect(() => keymap.subscribe(() => runtime.requestRender()))
  ctx.plugin(MayflyTerminalInfoService, { background: runtime.background, kittyKeyboard: runtime.kittyKeyboard })
  ctx.plugin(MayflyScreenService, runtime)
  ctx.plugin({
    name: 'mayfly-global-key-dispatcher',
    inject: ['mayflyScreen'],
    apply(owner: Context) {
      owner.effect(() => runtime.tui.addInputListener((data) => {
        return owner.mayflyScreen.capturesInput === true || !keymap.dispatch(data, owner.mayflyScreen.activeScope) ? undefined : { consume: true }
      }))
    },
  })
  ctx.plugin({
    name: 'mayfly-components',
    inject: ['mayflyTheme'],
    apply(subCtx: Context) {
      subCtx.plugin(MayflyComponentsService, { theme: subCtx.mayflyTheme, tui: runtime.tui })
    },
  })
  ctx.plugin({
    name: 'mayfly-surface-renderer',
    inject: ['mayflyUiInteraction', 'mayflyScreen', 'mayflyComponents', 'mayflyTheme', 'mayflyKeymap'],
    apply(subCtx: Context) {
      mountMayflySurfaceRenderer(subCtx as Parameters<typeof mountMayflySurfaceRenderer>[0], runtime, contextHintTranslator(ctx), subCtx.get('mayflyUiImages'))
    },
  })
}
