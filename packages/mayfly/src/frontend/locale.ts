/**
 * Renderer-neutral locale registry and active-locale service. Dictionary
 * owners register plain message tables; consumers resolve the current service
 * at call time so provider reload never leaves a translator bound to a dead
 * frontend tree.
 *
 * @module @ephemeral-ai/mayfly/frontend/locale
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { MayflyTranslate } from '@ephemeral-ai/mayfly-ui'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mayflyLocale: MayflyLocaleService
  }
}

/** Locale identifiers supported by Mayfly. */
const MAYFLY_LOCALE_IDS = ['zh', 'en'] as const

/** A locale identifier supported by Mayfly. */
export type MayflyLocaleId = typeof MAYFLY_LOCALE_IDS[number]

/** Explicit preference; absence means follow the process locale. */
type MayflyLocalePreference = MayflyLocaleId | undefined

/** One namespace's messages for both shipped locales. */
export interface MayflyLocaleCatalog {
  /** Simplified Chinese messages. */
  readonly zh: Readonly<Record<string, string>>
  /** English source and fallback messages. */
  readonly en: Readonly<Record<string, string>>
}

/** Immutable locale/catalog revision snapshot. */
export interface MayflyLocaleSnapshot {
  /** Effective locale used for lookup. */
  readonly locale: MayflyLocaleId
  /** Explicit persisted preference, absent while following the system. */
  readonly preference: MayflyLocalePreference
  /** Monotonic preference and catalog revision. */
  readonly revision: number
}

/** Values interpolated into `{name}` message placeholders. */
type MayflyLocaleValues = Readonly<Record<string, string | number>>

/** Namespace-bound translation function (the type `@ephemeral-ai/mayfly-ui` exports for components). */
export type { MayflyTranslate }

/** Options for {@link MayflyLocaleService}. */
interface MayflyLocaleServiceOptions {
  /** Locale resolved from the process environment. */
  readonly systemLocale?: MayflyLocaleId
  /** Initial explicit preference. */
  readonly preference?: MayflyLocaleId
}

/** One shared namespace entry: its frozen catalog and live owner count. */
interface LocaleCatalogEntry {
  readonly catalog: MayflyLocaleCatalog
  count: number
}

/** Renderer-neutral locale registry scoped to one frontend tree. */
export class MayflyLocaleService extends Service {
  private readonly catalogs = new Map<string, LocaleCatalogEntry>()
  private readonly listeners = new Set<(snapshot: MayflyLocaleSnapshot) => void>()
  private readonly systemLocale: MayflyLocaleId
  private explicitPreference: MayflyLocalePreference
  private currentRevision = 0
  private disposed = false

  /**
   * Create the tree-scoped locale service.
   * @param ctx - owning Cordis context.
   * @param options - resolved system locale and optional preference.
   */
  constructor(ctx: Context, options: MayflyLocaleServiceOptions = {}) {
    super(ctx, 'mayflyLocale')
    this.systemLocale = options.systemLocale ?? 'en'
    this.explicitPreference = options.preference
  }

  /** Effective locale after applying the explicit preference. */
  get locale(): MayflyLocaleId {
    return this.explicitPreference ?? this.systemLocale
  }

  /** Explicit persisted preference, absent while following the system. */
  get preference(): MayflyLocalePreference {
    return this.explicitPreference
  }

  /** Current immutable service snapshot. */
  get snapshot(): MayflyLocaleSnapshot {
    return Object.freeze({
      locale: this.locale,
      preference: this.preference,
      revision: this.currentRevision,
    })
  }

  /**
   * Apply a persisted preference and notify only when state moved.
   * @param preference - explicit locale, or undefined to follow the system.
   * @returns whether the locale snapshot changed.
   */
  setPreference(preference: MayflyLocalePreference): boolean {
    if (this.disposed || preference === this.explicitPreference) return false
    this.explicitPreference = preference
    this.touch()
    return true
  }

  /**
   * Register one package-owned dictionary namespace. Independent owners may
   * register the same namespace when their catalogs are equivalent: the entry
   * is shared by reference count and released only by the last owner. A
   * conflicting catalog for a live namespace stays a programming error.
   * @param namespace - stable dictionary namespace.
   * @param catalog - English and Simplified Chinese messages.
   * @returns idempotent registration disposer.
   */
  register(namespace: string, catalog: MayflyLocaleCatalog): () => void {
    if (this.disposed) throw new Error('locale service is disposed')
    const existing = this.catalogs.get(namespace)
    if (existing !== undefined) {
      if (!catalogsEqual(existing.catalog, catalog)) {
        throw new Error(`locale namespace "${namespace}" is already registered`)
      }
      existing.count += 1
    } else {
      this.catalogs.set(namespace, {
        catalog: Object.freeze({
          zh: Object.freeze({ ...catalog.zh }),
          en: Object.freeze({ ...catalog.en }),
        }),
        count: 1,
      })
      this.touch()
    }
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.release(namespace)
    }
  }

  /** Drop one owner of a namespace, deleting the catalog only at zero. */
  private release(namespace: string): void {
    const entry = this.catalogs.get(namespace)
    if (entry === undefined) return
    entry.count -= 1
    if (entry.count > 0) return
    this.catalogs.delete(namespace)
    this.touch()
  }

  /**
   * Bind a translator to this service instance.
   * @param namespace - package dictionary namespace.
   * @returns stable translation function.
   */
  bind(namespace: string): MayflyTranslate {
    return (key, values) => this.translate(namespace, key, values)
  }

  /**
   * Resolve one message through namespace/common and English fallbacks.
   * @param namespace - package dictionary namespace.
   * @param key - message key.
   * @param values - optional placeholder values.
   * @returns resolved and interpolated message, or the key when absent.
   */
  translate(namespace: string, key: string, values?: MayflyLocaleValues): string {
    const locale = this.locale
    const own = this.catalogs.get(namespace)?.catalog
    const common = this.catalogs.get('common')?.catalog
    const message = own?.[locale][key]
      ?? own?.en[key]
      ?? common?.[locale][key]
      ?? common?.en[key]
      ?? key
    if (values === undefined) return message
    return interpolate(message, values)
  }

  /**
   * Subscribe to preference and catalog changes.
   * @param listener - snapshot listener, called immediately.
   * @returns subscription disposer.
   */
  subscribe(listener: (snapshot: MayflyLocaleSnapshot) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    listener(this.snapshot)
    return () => this.listeners.delete(listener)
  }

  /** Release dictionaries and listeners owned by this frontend tree. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.catalogs.clear()
    this.listeners.clear()
  }

  /** Advance one revision and notify current listeners. */
  private touch(): void {
    this.currentRevision += 1
    const snapshot = this.snapshot
    for (const listener of this.listeners) listener(snapshot)
  }
}

/** How many translated strings a memoized translator remembers for one locale revision. */
export const LOCALE_MEMO_ENTRIES = 512

/** A namespace translator that remembers its strings, and the bound provider's revision. */
export interface MayflyMemoTranslator {
  readonly translate: MayflyTranslate
  /** The bound locale provider's revision, or 0 while none is mounted. */
  readonly revision: () => number
}

/**
 * Translate through the current locale provider, resolving each string once per provider lifetime and revision.
 * Reaching the service through the context costs a proxy lookup per call, and a stream or a frame translates the same few
 * strings on every row, so a catalog is read only after the provider or its revision moved. Without a provider nothing
 * is remembered and the English key answers.
 * @param ctx - frontend-tree context; the provider observer is a Fiber of it.
 * @param namespace - package-owned dictionary namespace.
 * @returns the memoized translator and the provider's revision.
 */
export function memoizedLocaleTranslator(ctx: Context, namespace: string): MayflyMemoTranslator {
  // Some callers translate inside an event handler: one observer Fiber per context and namespace, not one per call.
  let byNamespace = memoTranslators.get(ctx)
  if (byNamespace === undefined) {
    byNamespace = new Map()
    memoTranslators.set(ctx, byNamespace)
  }
  const known = byNamespace.get(namespace)
  if (known !== undefined) return known
  const created = createMemoTranslator(ctx, namespace)
  byNamespace.set(namespace, created)
  return created
}

const memoTranslators = new WeakMap<Context, Map<string, MayflyMemoTranslator>>()

function createMemoTranslator(ctx: Context, namespace: string): MayflyMemoTranslator {
  let messages: Map<string, string> | undefined
  let revision = 0
  let service: MayflyLocaleService | undefined
  ctx.inject(['mayflyLocale'], (localeCtx) => {
    service = localeCtx.mayflyLocale
    const unsubscribe = service.subscribe((snapshot) => {
      messages = new Map()
      revision = snapshot.revision
    })
    localeCtx.effect(() => () => {
      unsubscribe()
      messages = undefined
      revision = 0
      service = undefined
    })
  })
  // The injected service is held for the provider's lifetime; a context proxy lookup per unique row string was hot.
  const lookup: MayflyTranslate = (key, values) => (service ?? ctx.get('mayflyLocale'))?.translate(namespace, key, values)
    ?? interpolateLocaleMessage(key, values)
  return {
    translate: (key, values) => {
      if (messages === undefined) return lookup(key, values)
      const id = values === undefined ? key : `${key}\0${JSON.stringify(values)}`
      let message = messages.get(id)
      if (message === undefined) {
        message = lookup(key, values)
        // Interpolated counts are unbounded; a full memo starts over rather than grow.
        if (messages.size >= LOCALE_MEMO_ENTRIES) messages.clear()
        messages.set(id, message)
      }
      return message
    },
    revision: () => revision,
  }
}

/** Interpolation values accepted by core UI translation helpers. */
export type UiTranslateValues = Readonly<Record<string, string | number>>

/** Pure translation function accepted by core UI interaction surfaces. */
export type UiTranslate = (key: string, values?: UiTranslateValues) => string

/** Interpolate `{name}` placeholders without a catalog. */
export const untranslated: UiTranslate = (key, values) => interpolateLocaleMessage(key, values)

/**
 * Interpolate catalog placeholders without exposing a locale service.
 * @param message - source message.
 * @param values - replacement values.
 * @returns interpolated message.
 */
export function interpolateLocaleMessage(message: string, values?: MayflyLocaleValues): string {
  return values === undefined ? message : interpolate(message, values)
}

function interpolate(message: string, values: MayflyLocaleValues): string {
  return message.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (placeholder, name: string) => {
    const value = values[name]
    return value === undefined ? placeholder : String(value)
  })
}

/** Whether two catalogs carry identical English and Chinese messages. */
function catalogsEqual(left: MayflyLocaleCatalog, right: MayflyLocaleCatalog): boolean {
  return sameMessages(left.en, right.en) && sameMessages(left.zh, right.zh)
}

function sameMessages(left: Readonly<Record<string, string>>, right: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => left[key] === right[key])
}
