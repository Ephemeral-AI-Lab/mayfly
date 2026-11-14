/** Stable surface drafts and action execution, independent of a terminal renderer.
 * @module @ephemeral-ai/mayfly/core/ui-interaction-surface
 */
import { DECISION_NO, DECISION_YES, decisionStrip, freezeWire } from '@ephemeral-ai/mayfly-ui'
import type {
  MayflyActionItem, MayflyConfirmation, MayflyFeedback, MayflyFieldError, MayflyFeedbackRecord, MayflyFieldAddress, MayflyFieldValue, MayflyFormAddress,
  MayflyFormNode, MayflyListItem, MayflyListNode, MayflyPagePath, MayflyReviewNode, MayflySnapshotChange, MayflySourceStamp, MayflySubmission,
  MayflyPromptNode, MayflyScrollNode, MayflyTabsNode, MayflyUiActionReply, MayflyUiEvent, MayflyUiEventEndpoint, MayflyUiNode, MayflyUiScope,
} from '@ephemeral-ai/mayfly-ui'
import { createFormState, formAddressKey, formDirty, inspectForm, reconcileForm, reduceForm, submitForm, validateForm, type UiFormIntent, type UiFormState } from './ui-interaction-form.ts'
import { createPromptModel, reconcilePrompt, reducePrompt, type UiPromptEffect, type UiPromptIntent, type UiPromptModel } from './ui-interaction-prompt.ts'
import { createSliderModel, reconcileSlider, reduceSlider, type UiSliderIntent, type UiSliderModel } from './ui-interaction-slider.ts'
import { acknowledgeChoice, choiceError, choiceReportedSegment, createChoiceState, reconcileChoice, reduceChoice, type UiChoiceIntent, type UiChoiceState } from './ui-interaction-choice.ts'
import { prepareUiForms, uiControlKey, uiDeclarations, visitUiControls, type UiControlAddress } from './ui-interaction-tree.ts'
import { admittedListIndex, admittedListItem, createAdmissionCache, validateMayflyUiNode } from './ui-validator.ts'
import type { MayflyWorkCounters } from './ui-work-counters.ts'
import { moveDocument, reconcileDocument, type UiDocumentAnchor, type UiDocumentState } from './ui-interaction-document.ts'
import { admitNotificationMessage, UiNotificationStore } from './ui-interaction-notifications.ts'
import { untranslated, type UiTranslate } from './ui-interaction-locale.ts'
import { listSelectedIds } from './ui-list-selection.ts'

export interface UiSurfaceSnapshot {
  readonly id: string
  readonly node: MayflyUiNode | null
  readonly revision: number
  readonly source: readonly MayflySourceStamp[]
  readonly scope: MayflyUiScope
  readonly update: MayflySnapshotChange
  readonly events: MayflyUiEventEndpoint<MayflyUiNode | null>
  readonly definition: { readonly onEvent?: unknown, readonly dismissal?: 'confirm-dirty' | 'discard' }
}

interface UiAction {
  readonly item: MayflyActionItem
  readonly pagePath: MayflyPagePath
  readonly close?: boolean
}

interface UiAvailableAction {
  readonly actionId: string
  readonly pagePath: MayflyPagePath
  readonly verb: 'activate' | 'read' | 'submit' | 'navigate' | 'dismiss'
  readonly enabled: boolean
  readonly pending: boolean
  readonly targetRevision: number
  readonly disabledReason?: string
}

interface UiOperation {
  readonly id: string
  readonly key: string
  readonly actionId: string
  readonly phase: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
}

interface UiTask {
  readonly id: string
  readonly key: string
  readonly controller: AbortController
  readonly event: MayflyUiEvent
  readonly source: readonly MayflySourceStamp[]
  readonly sourceNode: MayflyUiNode | null
  readonly submission?: MayflySubmission
  readonly formKeys: ReadonlySet<string>
}

interface UiDecision {
  readonly confirmation: MayflyConfirmation
  /** The action or single-row acceptance that runs on Yes; undefined confirms closing a dirty surface. */
  readonly event: Extract<MayflyUiEvent, { readonly kind: 'activate' | 'selection-accept' }> | undefined
  readonly source: readonly MayflySourceStamp[]
  readonly focus?: UiControlAddress
}

export interface UiSurfaceBindings {
  readonly close?: () => void
  readonly onObserverError?: (error: unknown) => void
  /** Locale lookup for core-owned strings; English interpolation when absent. */
  readonly translate?: UiTranslate
  /** Measurement sink for admission work; production passes none. */
  readonly counters?: MayflyWorkCounters
}

const DISPOSED_EVENTS: MayflyUiEventEndpoint<MayflyUiNode | null> = Object.freeze({
  prepare: async () => Object.freeze({ reply: undefined, publish: () => false }),
})

function sameUiSource(left: readonly MayflySourceStamp[], right: readonly MayflySourceStamp[]): boolean {
  return left.length === right.length && left.every(stamp => right.some(other => other.resourceId === stamp.resourceId && other.revision === stamp.revision))
}

function baselineData(node: MayflyUiNode | null): string {
  const controls: [string, unknown][] = []
  if (node !== null) visitUiControls(node, (current, pagePath) => {
    if (current.kind === 'form') controls.push([uiControlKey({ pagePath, controlId: current.id }), current.fields.map(field => [field.id, field.kind, Array.isArray(field.value) ? field.value.toSorted() : field.value, field.origin ?? 'explicit']).toSorted((left, right) => String(left[0]).localeCompare(String(right[0])))])
    else if (current.kind === 'list') controls.push([uiControlKey({ pagePath, controlId: current.id }), listSelectedIds(current).toSorted()])
  })
  return JSON.stringify(controls.toSorted((left, right) => left[0].localeCompare(right[0])))
}

/** One registration instance owns every draft and continuation for its surface. */
export class UiSurfaceModel {
  private live = true
  private rawNode: MayflyUiNode | null = null
  /** The admitted tree as the wire sent it. `admittedNode` is the same tree with each review replaced by the list of the drafts it shows. */
  private sourceNode: MayflyUiNode | null = null
  private admittedNode: MayflyUiNode | null = null
  private readonly reviews = new Map<string, { readonly node: MayflyReviewNode, readonly pagePath: MayflyPagePath }>()
  private reviewSignature = ''
  /** Subtrees and list items this surface admitted before; a republish that shares them validates only what changed. */
  private readonly admission = createAdmissionCache()
  private admissionError: MayflyUiNode | undefined
  private input: UiSurfaceSnapshot
  private readonly forms = new Map<string, UiFormState>()
  private readonly formDefinitions = new Map<string, MayflyFormNode>()
  private readonly choices = new Map<string, UiChoiceState>()
  private readonly prompts = new Map<string, UiPromptModel>()
  private readonly promptDefinitions = new Map<string, MayflyPromptNode>()
  private readonly sliders = new Map<string, UiSliderModel>()
  private readonly tabs = new Map<string, { readonly definition: MayflyTabsNode, readonly activeId: string, readonly completed: ReadonlyMap<string, string> }>()
  private readonly documents = new Map<string, UiDocumentState>()
  private readonly actions = new Map<string, UiAction>()
  private readonly listeners = new Set<() => void>()
  private readonly tasks = new Map<string, UiTask>()
  private readonly activeKeys = new Map<string, string>()
  private readonly operations = new Map<string, UiOperation>()
  private readonly notifications: UiNotificationStore
  private decision: UiDecision | undefined
  private selectedControl: UiControlAddress | undefined
  private revisionValue = 0
  private nextOperation = 0
  private publication: { readonly source: MayflyUiNode, readonly admitted: MayflyUiNode } | undefined
  private escapeFallback: (() => void) | undefined

  constructor(readonly instanceId: string, snapshot: UiSurfaceSnapshot, private bindings: UiSurfaceBindings = {}) {
    this.input = snapshot
    this.notifications = new UiNotificationStore(() => this.changed())
    this.receive(snapshot)
  }

  get disposed(): boolean { return !this.live }
  get revision(): number { return this.revisionValue }
  get id(): string { return this.input.id }
  get scope(): MayflyUiScope { return this.input.scope }
  get source(): readonly MayflySourceStamp[] { return this.input.source }
  get endpoint(): UiSurfaceSnapshot['events'] { return this.input.events }
  get registration(): UiSurfaceSnapshot { return this.input }
  get node(): MayflyUiNode | null { return this.admittedNode ?? this.admissionError ?? null }

  /** Derive a renderer's review labels without retaining its layout in frontend state. */
  rendererNode(reviewLabels: (labels: readonly string[]) => readonly string[]): MayflyUiNode | null {
    return this.sourceNode === null ? this.node : this.resolveReviews(this.sourceNode, reviewLabels)
  }
  get focus(): UiControlAddress | undefined { return this.decision === undefined ? this.selectedControl : this.decision.focus }
  /** A form holds an edit nobody has saved: the surface head says so. A surface that discards on dismissal has nothing to save (a decision's note). */
  get formsDirty(): boolean { return this.input.definition.dismissal !== 'discard' && [...this.forms.values()].some(formDirty) }
  get dirty(): boolean { return [...this.forms.values()].some(formDirty) || [...this.choices.values()].some(choice => choice.dirty) }
  get decisionNode(): MayflyUiNode | undefined {
    if (this.decision === undefined) return undefined
    const { title, detail, confirmLabel, cancelLabel, tone } = this.decision.confirmation
    // A panel draws no buttons: `y` answers yes and `n` no, both named on the hint row; Esc is No.
    return freezeWire(decisionStrip({
      title,
      ...detail === undefined ? {} : { detail },
      yesLabel: confirmLabel ?? this.t('Yes'),
      noLabel: cancelLabel ?? this.t('No'),
      danger: tone === 'danger',
    }))
  }

  private t(key: string, values?: Readonly<Record<string, string | number>>): string {
    return (this.bindings.translate ?? untranslated)(key, values)
  }

  subscribe(listener: () => void): () => void {
    if (!this.live) return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  form(address: MayflyFormAddress): UiFormState | undefined { return this.forms.get(formAddressKey(address)) }
  choice(address: UiControlAddress): UiChoiceState | undefined { return this.choices.get(uiControlKey(address)) }
  prompt(address: UiControlAddress): UiPromptModel | undefined { return this.prompts.get(uiControlKey(address)) }
  slider(address: UiControlAddress): UiSliderModel | undefined { return this.sliders.get(uiControlKey(address)) }
  activeTab(address: UiControlAddress): string | undefined { return this.tabs.get(uiControlKey(address))?.activeId }
  completedSteps(address: UiControlAddress): readonly string[] {
    const tabs = this.tabs.get(uiControlKey(address))
    if (tabs?.definition.mode !== 'wizard') return []
    return tabs.definition.items.filter(item => tabs.completed.get(item.id) === this.stepRevision([...address.pagePath, { controlId: address.controlId, itemId: item.id }])).map(item => item.id)
  }
  document(address: UiControlAddress): UiDocumentState | undefined { return this.documents.get(uiControlKey(address)) }
  moveDocument(address: UiControlAddress, anchor: UiDocumentAnchor): void {
    const key = uiControlKey(address)
    const current = this.documents.get(key)
    if (current !== undefined) this.documents.set(key, moveDocument(current, anchor))
  }

  private stepRevision(pagePath: MayflyPagePath): string {
    const path = JSON.stringify(pagePath)
    const prefix = JSON.stringify(pagePath.map(segment => [segment.controlId, segment.itemId]))
    return JSON.stringify([
      [...this.forms].filter(([, form]) => JSON.stringify(form.address.pagePath.slice(0, pagePath.length)) === path)
        .map(([key, form]) => [key, form.draftRevision, form.schemaRevision, Object.values(form.fields).map(field => [field.definition.id, field.revision, field.conflict, field.error !== undefined]).toSorted((left, right) => String(left[0]).localeCompare(String(right[0])))]).toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
      [...this.choices].flatMap(([key, choice]) => {
        const segments = JSON.parse(key)[0] as [string, string][]
        return JSON.stringify(segments.slice(0, pagePath.length)) === prefix ? [[key, choice.selectedIds, choice.inputs]] : []
      }),
    ])
  }
  /** The forms and lists on one step's page (and the pages under it): what the step's answer is made of. */
  private stepControls(stepPath: MayflyPagePath): { readonly forms: readonly UiFormState[], readonly choices: readonly UiChoiceState[] } {
    const path = JSON.stringify(stepPath)
    const prefix = JSON.stringify(stepPath.map(segment => [segment.controlId, segment.itemId]))
    return {
      forms: [...this.forms.values()].filter(form => JSON.stringify(form.address.pagePath.slice(0, stepPath.length)) === path),
      choices: [...this.choices].flatMap(([key, choice]) => JSON.stringify((JSON.parse(key)[0] as [string, string][]).slice(0, stepPath.length)) === prefix ? [choice] : []),
    }
  }

  feedbackSnapshot(): readonly MayflyFeedbackRecord[] { return this.notifications.snapshot() }
  setVisible(visible: boolean): void { if (this.live) this.notifications.setVisible(visible) }
  operationSnapshot(): readonly UiOperation[] { return freezeWire([...this.operations.values()]) }
  availableActions(): readonly UiAvailableAction[] {
    return freezeWire([...this.actions.values()].map(action => {
      const key = uiControlKey({ pagePath: action.pagePath, controlId: action.item.id })
      const pending = this.activeKeys.has(key) || action.item.busy === true
      const unavailable = this.unavailableReason(action.item)
      const disabledReason = action.item.disabledReason ?? unavailable
      const verb = action.close || action.item.dismiss === true ? 'dismiss'
        : action.item.submit !== undefined ? 'submit'
          : action.item.read !== undefined ? 'read'
            : action.item.navigate !== undefined ? 'navigate' : 'activate'
      return {
        actionId: action.item.id,
        pagePath: action.pagePath,
        verb,
        enabled: action.item.disabled !== true && unavailable === undefined && !pending,
        pending,
        targetRevision: this.revision,
        ...(disabledReason === undefined ? {} : { disabledReason }),
      }
    }))
  }
  inspect() { return freezeWire({ id: this.id, instanceId: this.instanceId, scope: this.scope, revision: this.revision, forms: [...this.forms.values()].map(inspectForm), operations: this.operationSnapshot() }) }

  /** True while the addressed action has a handled invoke in flight. */
  actionPending(address: UiControlAddress): boolean { return this.activeKeys.has(uiControlKey(address)) }

  focusControl(address: UiControlAddress): void {
    const previous = this.focus
    if (!this.live || (previous !== undefined && uiControlKey(previous) === uiControlKey(address) && previous.itemId === address.itemId)) return
    if (this.decision === undefined) this.selectedControl = freezeWire(address)
    else this.decision = { ...this.decision, focus: freezeWire(address) }
    this.changed()
  }

  receive(snapshot: UiSurfaceSnapshot): void {
    if (!this.live) return
    if (snapshot.events !== this.input.events) throw new Error('replacement requires a new surface instance')
    if (snapshot.node === this.rawNode && snapshot.revision === this.input.revision) {
      if (!sameUiSource(this.input.source, snapshot.source)) this.decision = undefined
      this.input = snapshot
      this.changed()
      return
    }
    if (snapshot.node === null) {
      this.admissionError = undefined
      this.notifications.clear('snapshot', false)
      this.cancelTasks()
      this.forms.clear(); this.formDefinitions.clear(); this.choices.clear(); this.prompts.clear(); this.promptDefinitions.clear(); this.sliders.clear(); this.tabs.clear(); this.documents.clear(); this.actions.clear()
      this.decision = undefined
      this.rawNode = null; this.sourceNode = null; this.admittedNode = null; this.reviews.clear(); this.reviewSignature = ''; this.input = snapshot
      this.changed()
      return
    }
    const admitted = this.publication?.source === snapshot.node ? { ok: true as const, value: this.publication.admitted }
      : snapshot.node === this.rawNode && this.sourceNode !== null ? { ok: true as const, value: this.sourceNode } : validateMayflyUiNode(snapshot.node, this.bindings.counters, this.admission)
    if (!admitted.ok) {
      // The technical JSON-pointer path stays in the report/log; the surface
      // shows a user-facing sentence instead.
      this.admissionError = freezeWire({ kind: 'text', tone: 'danger', content: this.t('This surface could not be displayed') })
      this.report('snapshot', { severity: 'error', message: admitted.message })
      return
    }
    this.admissionError = undefined
    this.notifications.clear('snapshot', false)
    const sourceChanged = !sameUiSource(this.input.source, snapshot.source)
    const firstAdmit = this.admittedNode === null
    this.rawNode = snapshot.node
    this.sourceNode = admitted.value
    this.collectReviews(admitted.value)
    this.reviewSignature = this.reviewSignatureNow()
    this.admittedNode = this.resolveReviews(admitted.value)
    this.input = snapshot
    if (this.decision !== undefined && sourceChanged) this.decision = undefined
    this.reconcileControls(snapshot.update)
    /* A freshly admitted surface mirrors navigate()'s focus preference on its
       active page — a default-focus action or a choose list's focused row —
       so keyboard users start on the options instead of the tab strip. */
    if (firstAdmit && this.selectedControl === undefined) {
      const pagePath = this.activePagePath()
      const preferred = [...this.actions.values()].find(action => action.item.defaultFocus === true && JSON.stringify(action.pagePath) === JSON.stringify(pagePath))
      const seed = preferred !== undefined ? { pagePath, controlId: preferred.item.id } : this.chooseFocus(pagePath)
      if (seed !== undefined) this.selectedControl = seed
    }
    this.changed()
  }

  /** Admit a newly visible responsive branch after the renderer validates it. */
  admitVisibleControls(): void {
    if (!this.live || this.admittedNode === null) return
    if (this.reconcileControls({ reason: 'data' })) this.changed()
  }

  private reconcileControls(update: MayflySnapshotChange): boolean {
    const node = this.admittedNode!
    const declarations = uiDeclarations(this.rawNode)
    let changed = false
    for (const [key, state] of this.forms) {
      const declared = declarations.controls.get(key)
      if (declarations.complete && (declared === undefined || declared.kind !== 'form')) { this.forms.delete(key); this.formDefinitions.delete(key); changed = true; continue }
      if (declared?.fields !== undefined) {
        const fields = state.definition.fields.filter(field => declared.fields!.get(field.id) === field.kind)
        if (fields.length !== state.definition.fields.length) {
          this.forms.set(key, reconcileForm(state, { ...state.definition, fields }))
          changed = true
        }
      }
    }
    for (const [key] of this.choices) if (declarations.complete && declarations.controls.get(key)?.kind !== 'list' && declarations.controls.get(key)?.kind !== 'review') { this.choices.delete(key); changed = true }
    for (const [key] of this.prompts) if (declarations.complete && declarations.controls.get(key)?.kind !== 'prompt') { this.prompts.delete(key); this.promptDefinitions.delete(key); changed = true }
    for (const [key] of this.sliders) if (declarations.complete && declarations.controls.get(key)?.kind !== 'slider') { this.sliders.delete(key); changed = true }
    for (const [key] of this.tabs) if (declarations.complete && declarations.controls.get(key)?.kind !== 'tabs') { this.tabs.delete(key); changed = true }
    for (const [key] of this.documents) if (declarations.complete && declarations.controls.get(key)?.kind !== 'scroll') { this.documents.delete(key); changed = true }
    this.actions.clear()
    /** The wizard steps a driven move left (they count as answered when they hold an answer) and the pages it arrived on (focus starts there, as after any navigation). */
    const drivenSteps: { readonly left: MayflyPagePath, readonly to: MayflyPagePath }[] = []
    // Exclusive responsive aliases admit independently, but they own one semantic draft.
    // Replaying both definitions would alternate their identities and publish a change on every walk.
    const reconciled = new Set<string>()
    visitUiControls(node, (current, pagePath) => {
      if ((current.kind === 'form' || current.kind === 'list' || current.kind === 'prompt' || current.kind === 'slider' || current.kind === 'tabs' || current.kind === 'scroll') && current.id !== undefined) {
        const key = uiControlKey({ pagePath, controlId: current.id })
        if (reconciled.has(key)) return
        reconciled.add(key)
      }
      if (current.kind === 'form') {
        const address = { pagePath, formId: current.id }
        const key = formAddressKey(address)
        const previous = this.forms.get(key)
        let next = previous === undefined ? createFormState(address, current) : this.formDefinitions.get(key) === current ? previous : reconcileForm(previous, current)
        if (update.reason === 'ack' && previous !== undefined) {
          const task = this.tasks.get(update.operationId)
          const submitted = task?.submission?.forms.find(form => formAddressKey(form) === key)
          if (submitted !== undefined && task?.submission?.draftRevision === update.draftRevision) {
            next = update.acceptedFields === undefined
              ? reduceForm(previous, { kind: 'ack', operationId: update.operationId, draftRevision: submitted.draftRevision, definition: current })
              : reduceForm(previous, { kind: 'ack-fields', operationId: update.operationId, draftRevision: submitted.draftRevision, definition: current, fieldIds: update.acceptedFields.filter(field => formAddressKey(field) === key).map(field => field.fieldId) })
          }
        }
        this.forms.set(key, next)
        this.formDefinitions.set(key, current)
        changed ||= next !== previous
        if (current.submitActionId !== undefined) {
          const actionKey = uiControlKey({ pagePath, controlId: current.submitActionId })
          const previousAction = this.actions.get(actionKey)
          this.actions.set(actionKey, { pagePath, item: { id: current.submitActionId, label: current.submitLabel ?? 'Submit', ...previousAction?.item, submit: previousAction?.item.submit ?? [address] } })
        }
        if (current.cancelActionId !== undefined) {
          const actionKey = uiControlKey({ pagePath, controlId: current.cancelActionId })
          const previousAction = this.actions.get(actionKey)
          this.actions.set(actionKey, { pagePath, item: { id: current.cancelActionId, label: current.cancelLabel ?? 'Cancel', ...previousAction?.item }, close: true })
        }
      } else if (current.kind === 'list') {
        const key = uiControlKey({ pagePath, controlId: current.id })
        const previous = this.choices.get(key)
        const task = update.reason === 'ack' ? this.tasks.get(update.operationId) : undefined
        const accepted = update.reason === 'ack' && update.acceptedFields === undefined && (task?.submission?.selections?.some(selection => uiControlKey(selection) === key) === true || (task?.event.kind === 'selection-accept' && uiControlKey(task.event) === key))
        const submittedSelection = accepted ? task?.submission?.selections?.find(selection => uiControlKey(selection) === key)?.selectedIds : undefined
        const next = previous === undefined ? createChoiceState(current) : accepted ? acknowledgeChoice(previous, current, submittedSelection) : reconcileChoice(previous, current)
        this.choices.set(key, next)
        changed ||= next !== previous
      } else if (current.kind === 'prompt') {
        const address = { pagePath, controlId: current.id }
        const key = uiControlKey(address)
        const previous = this.prompts.get(key)
        const next = previous === undefined ? createPromptModel(address, current) : this.promptDefinitions.get(key) === current ? previous : reconcilePrompt(previous, current)
        this.prompts.set(key, next)
        this.promptDefinitions.set(key, current)
        changed ||= next !== previous
      } else if (current.kind === 'slider') {
        const address = { pagePath, controlId: current.id }
        const key = uiControlKey(address)
        const previous = this.sliders.get(key)
        const next = previous === undefined ? createSliderModel(address, current) : reconcileSlider(previous, current)
        this.sliders.set(key, next)
        changed ||= next !== previous
      } else if (current.kind === 'tabs') {
        const key = uiControlKey({ pagePath, controlId: current.id })
        const previous = this.tabs.get(key)
        /* a republish that names another active step than the last publish did moves the reader there (a consumer finishing work in the background); one that repeats it leaves the reader where they are */
        const driven = previous !== undefined && previous.definition.activeId !== current.activeId && current.items.some(item => item.id === current.activeId && item.disabled !== true)
        const activeId = driven ? current.activeId : previous !== undefined && current.items.some(item => item.id === previous.activeId && item.disabled !== true) ? previous.activeId : current.activeId
        if (driven && current.mode === 'wizard') drivenSteps.push({ left: [...pagePath, { controlId: current.id, itemId: previous.activeId }], to: [...pagePath, { controlId: current.id, itemId: current.activeId }] })
        if (previous?.definition !== current || previous.activeId !== activeId) {
          this.tabs.set(key, { definition: current, activeId, completed: new Map([...(current.mode === previous?.definition.mode ? previous?.completed : undefined) ?? []].filter(([id]) => current.items.some(item => item.id === id))) }); changed = true
        }
      } else if (current.kind === 'scroll' && current.id !== undefined) {
        const key = uiControlKey({ pagePath, controlId: current.id })
        const previous = this.documents.get(key)
        const next = reconcileDocument(previous, current as MayflyScrollNode)
        this.documents.set(key, next)
        changed ||= next !== previous
      } else if (current.kind === 'actions') {
        for (const item of current.items) {
          const key = uiControlKey({ pagePath, controlId: item.id })
          const previous = this.actions.get(key)
          this.actions.set(key, { pagePath, item: { ...previous?.item, ...item }, close: previous?.close === true })
        }
      } else if (current.kind === 'loader' && current.cancelActionId !== undefined) {
        this.actions.set(uiControlKey({ pagePath, controlId: current.cancelActionId }), { pagePath, item: { id: current.cancelActionId, label: 'Cancel' } })
      }
    })
    for (const move of drivenSteps) { this.completeSteps(move.left); this.navigate(move.to) }
    for (const task of this.tasks.values()) {
      if (update.reason === 'ack' && update.operationId === task.id) continue
      if ([...task.formKeys].some(key => {
        const state = this.forms.get(key)
        return state === undefined || (state.pending?.operationId === task.id && state.pending.schemaRevision !== state.schemaRevision)
      })) task.controller.abort()
    }
    return changed
  }

  edit(address: MayflyFieldAddress, value: MayflyFieldValue): void {
    const state = this.form(address)
    if (!this.live || state === undefined || this.decision !== undefined) return
    const next = reduceForm(state, { kind: 'edit', fieldId: address.fieldId, value })
    if (next === state) return
    this.forms.set(formAddressKey(address), next)
    this.changed()
    this.observe({ kind: 'value-change', pagePath: address.pagePath, controlId: address.fieldId, formId: address.formId, value, draftRevision: next.fields[address.fieldId]!.revision })
  }

  updateForm(address: MayflyFormAddress, intent: UiFormIntent): void {
    const state = this.form(address)
    if (!this.live || state === undefined) return
    const next = reduceForm(state, intent)
    if (next !== state) {
      this.forms.set(formAddressKey(address), next)
      this.changed()
      if (intent.kind === 'edit' || intent.kind === 'reset' || intent.kind === 'resolve-conflict' || (intent.kind === 'finish-picker' && !intent.cancel)) {
        const field = next.fields[intent.fieldId]!
        this.observe({ kind: 'value-change', pagePath: address.pagePath, formId: address.formId, controlId: intent.fieldId, value: field.value, draftRevision: field.revision })
      }
    }
  }

  updateChoice(address: UiControlAddress, intent: UiChoiceIntent): void {
    const state = this.choice(address)
    if (!this.live || state === undefined || this.decision !== undefined) return
    const next = reduceChoice(state, intent)
    if (next === state) return
    this.choices.set(uiControlKey(address), next)
    this.changed()
  }

  /**
   * Apply one intent to a prompt's draft and tell the host what it caused: the observations at once, the actions as
   * handled events (an action already in flight for the same token, row, or prompt is not asked twice).
   */
  updatePrompt(address: UiControlAddress, intent: UiPromptIntent): void {
    const key = uiControlKey(address)
    const state = this.prompts.get(key)
    if (!this.live || state === undefined || this.decision !== undefined) return
    const { model, effects } = reducePrompt(state, intent)
    if (model !== state) {
      this.prompts.set(key, model)
      this.changed()
    }
    for (const effect of effects) this.promptEffect(address, key, effect)
  }

  private promptEffect(address: UiControlAddress, key: string, effect: UiPromptEffect): void {
    const { pagePath, controlId } = address
    const act = (id: string, event: MayflyUiEvent): void => { if (!this.activeKeys.has(id)) this.start(id, event) }
    switch (effect.kind) {
      case 'value-change': this.observe({ kind: 'value-change', pagePath, controlId: 'text', formId: controlId, value: effect.value, draftRevision: effect.draftRevision }); break
      case 'recall-change': this.observe({ kind: 'recall-change', pagePath, controlId, source: effect.source, index: effect.index }); break
      case 'token-remove': act(`${key}:token-remove:${effect.tokenId}`, { kind: 'token-remove', pagePath, controlId, tokenId: effect.tokenId }); break
      case 'completion-accept': act(`${key}:completion-accept`, { kind: 'completion-accept', pagePath, controlId, itemId: effect.itemId }); break
      case 'completion-dismiss': act(`${key}:completion-dismiss`, { kind: 'completion-dismiss', pagePath, controlId }); break
      case 'submit': {
        const fields = [{ id: 'text', change: 'set' as const, value: effect.text }, { id: 'tokens', change: 'set' as const, value: effect.tokens }]
        // Tokens alone are the same submission until the host answers; a typed message is a new one each time.
        act(effect.text.trim() === '' ? `${key}:submit` : `${key}:submit:${String(effect.draftRevision)}`, { kind: 'submit', pagePath, controlId, submission: freezeWire({ actionId: controlId, draftRevision: effect.draftRevision, source: this.source, forms: [{ pagePath, formId: controlId, draftRevision: effect.draftRevision, fields }] }) })
        break
      }
    }
  }

  /**
   * Apply one intent to a slider's pinned level. A step only repaints; `Enter` tells the host which level is pinned, as a
   * handled event (an accept already in flight for the same slider is not asked twice).
   */
  updateSlider(address: UiControlAddress, intent: UiSliderIntent): void {
    const key = uiControlKey(address)
    const state = this.sliders.get(key)
    if (!this.live || state === undefined || this.decision !== undefined) return
    const { model, effects } = reduceSlider(state, intent)
    if (model !== state) {
      this.sliders.set(key, model)
      this.changed()
    }
    for (const effect of effects) {
      if (!this.activeKeys.has(`${key}:accept`)) this.start(`${key}:accept`, { kind: 'slider-accept', pagePath: address.pagePath, controlId: address.controlId, value: effect.value })
    }
  }

  activateTab(address: UiControlAddress, tabId: string): void {
    const key = uiControlKey(address)
    const current = this.tabs.get(key)
    if (!this.live || this.decision !== undefined || current === undefined || current.activeId === tabId || !current.definition.items.some(item => item.id === tabId && item.disabled !== true)) return
    this.tabs.set(key, { ...current, activeId: tabId })
    this.changed()
    this.observe({ kind: 'tab-change', ...address, tabId })
  }

  /** Explicit page links share validation and focus restoration across all consumers. */
  private canNavigate(pagePath: MayflyPagePath): boolean {
    return pagePath.length > 0 && pagePath.every((segment, index) => this.tabs.get(uiControlKey({ pagePath: pagePath.slice(0, index), controlId: segment.controlId }))?.definition.items.some(item => item.id === segment.itemId && item.disabled !== true))
  }

  /** The deepest page path whose tab segments are all currently active. */
  private activePagePath(): MayflyPagePath {
    let target: MayflyPagePath = []
    visitUiControls(this.admittedNode!, (_node, pagePath) => {
      if (pagePath.length <= target.length) return
      if (!pagePath.every((segment, index) => this.activeTab({ pagePath: pagePath.slice(0, index), controlId: segment.controlId }) === segment.itemId)) return
      target = pagePath
    })
    return target
  }

  /** The focused row of a choose list living on the given page, if any. */
  private chooseFocus(pagePath: MayflyPagePath): UiControlAddress | undefined {
    let choice: UiControlAddress | undefined
    visitUiControls(this.admittedNode!, (node, path) => {
      if (choice !== undefined || node.kind !== 'list' || node.role !== 'choose' || JSON.stringify(path) !== JSON.stringify(pagePath)) return
      const itemId = this.choices.get(uiControlKey({ pagePath: path, controlId: node.id }))?.focusedId
      if (itemId !== undefined) choice = { pagePath: path, controlId: node.id, itemId }
    })
    return choice
  }

  private navigate(pagePath: MayflyPagePath): boolean {
    if (!this.canNavigate(pagePath)) return false
    for (const [index, segment] of pagePath.entries()) this.activateTab({ pagePath: pagePath.slice(0, index), controlId: segment.controlId }, segment.itemId)
    const preferred = [...this.actions.values()].find(action => action.item.defaultFocus === true && JSON.stringify(action.pagePath) === JSON.stringify(pagePath))
    const field = [...this.forms.values()].find(form => JSON.stringify(form.address.pagePath) === JSON.stringify(pagePath))?.definition.fields.find(field => field.disabled !== true)
    this.focusControl(preferred !== undefined ? { pagePath, controlId: preferred.item.id } : this.chooseFocus(pagePath) ?? (field !== undefined ? { pagePath, controlId: field.id } : { pagePath: pagePath.slice(0, -1), controlId: pagePath.at(-1)!.controlId, itemId: pagePath.at(-1)!.itemId }))
    return true
  }

  back(): boolean {
    const target = this.backTarget()
    return target !== undefined && this.navigate(target)
  }

  backTarget(): MayflyPagePath | undefined {
    if (!this.live || this.decision !== undefined || this.admittedNode === null) return undefined
    let target: MayflyPagePath | undefined
    visitUiControls(this.admittedNode, (node, pagePath) => {
      if (node.kind !== 'tabs' || !pagePath.every((segment, index) => this.activeTab({ pagePath: pagePath.slice(0, index), controlId: segment.controlId }) === segment.itemId)) return
      const item = node.items.find(item => item.id === this.activeTab({ pagePath, controlId: node.id }))
      if (item?.backId !== undefined && (target === undefined || target.length <= pagePath.length + 1)) target = [...pagePath, { controlId: node.id, itemId: item.backId }]
    })
    return target
  }

  emit(event: MayflyUiEvent): void {
    if (!this.live) return
    if (this.decision !== undefined) {
      if (event.kind === 'dismiss') this.answerDecision(false)
      else if (event.kind === 'activate' && (event.actionId === DECISION_YES || event.actionId === DECISION_NO)) this.answerDecision(event.actionId === DECISION_YES)
      return
    }
    switch (event.kind) {
      case 'value-change': this.edit({ pagePath: event.pagePath, formId: event.formId, fieldId: event.controlId }, event.value); break
      case 'tab-change': if (this.wizardStepValid(event, event.tabId)) this.activateTab(event, event.tabId); break
      case 'dismiss': this.requestClose(); break
      case 'selection-toggle':
        this.updateChoice(event, { kind: 'select', ids: event.selectedIds })
        this.observe(event)
        break
      case 'selection-accept': this.acceptSelection(event, false); break
      case 'submit': this.invoke(event.submission.actionId, event.pagePath); break
      case 'activate': this.invoke(event.actionId, event.pagePath, false, event); break
    }
  }

  /** Register the compiled surface's Escape release callback when the host owns no `bindings.close` (panes/views/slots). */
  setEscapeFallback(fallback: (() => void) | undefined): void {
    this.escapeFallback = fallback
  }

  /** The cancel action a form declared (`cancelActionId`): Escape's last step runs it, and it closes the surface. */
  formCancel(): { readonly actionId: string, readonly pagePath: MayflyPagePath } | undefined {
    if (this.activeKeys.has(`dismiss:${this.instanceId}`)) return undefined
    const action = [...this.actions.values()].find(candidate => {
      if (candidate.close !== true || candidate.item.disabled === true || candidate.item.busy === true) return false
      if (!candidate.pagePath.every((segment, index) => this.activeTab({ pagePath: candidate.pagePath.slice(0, index), controlId: segment.controlId }) === segment.itemId)) return false
      return !this.activeKeys.has(uiControlKey({ pagePath: candidate.pagePath, controlId: candidate.item.id }))
    })
    return action === undefined ? undefined : { actionId: action.item.id, pagePath: action.pagePath }
  }

  /** The action that submits a form, for `ui.save` to run: a primary one first, then the first declared. */
  saveActionFor(address: MayflyFormAddress): string | undefined {
    const key = formAddressKey(address)
    const submitting = [...this.actions.values()].filter(action => action.item.submit?.some(target => formAddressKey(target) === key) === true && action.item.disabled !== true)
    return (submitting.find(action => action.item.intent === 'primary') ?? submitting[0])?.item.id
  }

  invoke(actionId: string, requestedPath: MayflyPagePath = [], confirmed = false, supplied?: Extract<MayflyUiEvent, { readonly kind: 'activate' }>): void {
    if (!this.live || this.decision !== undefined) return
    /* A nested page's accept or Enter binding may name an action declared on an enclosing page. */
    let pagePath = requestedPath
    while (pagePath.length > 0 && !this.actions.has(uiControlKey({ pagePath, controlId: actionId }))) pagePath = pagePath.slice(0, -1)
    const key = uiControlKey({ pagePath, controlId: actionId })
    const action = this.actions.get(key)
    if (action === undefined || action.item.disabled === true || action.item.busy === true || this.activeKeys.has(key)) return
    if (action.close || action.item.dismiss === true) { this.requestClose(); return }
    const event = supplied ?? { kind: 'activate' as const, pagePath, controlId: actionId, actionId }
    /* Row availability is known before any confirmation: never ask to confirm an action the selection cannot run. */
    const unavailable = this.unavailableReason(action.item)
    if (unavailable !== undefined) { this.report(key, { message: unavailable, severity: 'warning' }); return }
    if (!confirmed && action.item.confirm !== undefined) {
      const confirm = action.item.confirm
      this.decision = { confirmation: typeof confirm === 'string' ? { title: confirm } : confirm, event, source: this.source }
      this.changed()
      return
    }
    const targets = action.item.submit ?? action.item.read
    if (targets !== undefined) {
      try {
        prepareUiForms(this.admittedNode!, targets)
        this.admitVisibleControls()
      } catch {
        this.report(key, { message: this.t('A submitted form is unavailable or invalid'), severity: 'error' })
        return
      }
      for (const address of targets) for (const field of Object.values(this.form(address)!.fields)) {
        if (field.picker !== undefined) this.updateForm(address, { kind: 'finish-picker', fieldId: field.definition.id, cancel: false })
      }
    }
    const forms = targets?.map(address => this.form(address)) ?? []
    if (forms.some(form => form === undefined || form.pending !== undefined)) return
    const validatedForms = new Set(forms.map(form => formAddressKey(form!.address)))
    /* A new read or submit boundary retires older validations of the same forms: field validators and earlier read actions alike. */
    for (const task of this.tasks.values()) {
      if (task.event.kind === 'value-change' && validatedForms.has(formAddressKey({ pagePath: task.event.pagePath, formId: task.event.formId }))) task.controller.abort()
      else if (task.submission === undefined && task.event.kind === 'activate' && [...task.formKeys].some(formKey => validatedForms.has(formKey))) task.controller.abort()
    }
    const errors = forms.flatMap(form => validateForm(form!, this.t.bind(this)))
    if (errors.length > 0) { this.showValidationErrors(key, errors); return }
    const selections = (action.item.selections ?? []).map(address => {
      const state = this.choice(address)
      if (state !== undefined && state.definition.role === 'browse' && state.selectedIds.length === 0 && state.focusedId !== undefined) {
        return { address, state: { ...state, selectedIds: [state.focusedId] } }
      }
      return { address, state }
    })
    for (const selection of selections) {
      const message = selection.state === undefined ? this.t('A selection is no longer available') : choiceError(selection.state, this.t.bind(this))
      if (message !== undefined) { this.focusControl(selection.address); this.report(key, { message, severity: 'error' }); return }
    }
    if (action.item.navigate !== undefined) {
      if (!this.canNavigate(action.item.navigate)) { this.report(key, { message: this.t('The destination page is unavailable'), severity: 'error' }); return }
      for (const [index, segment] of pagePath.entries()) {
        const address = { pagePath: pagePath.slice(0, index), controlId: segment.controlId }
        const tabsKey = uiControlKey(address)
        const tabs = this.tabs.get(tabsKey)
        if (tabs?.definition.mode !== 'wizard') continue
        const stepPath = pagePath.slice(0, index + 1)
        const { forms: stepForms, choices } = this.stepControls(stepPath)
        /* A step the action does not read in full is not answered by it. */
        if (stepForms.some(form => targets?.some(target => formAddressKey(target) === formAddressKey(form.address)) !== true)) continue
        if (stepForms.length === 0 && !choices.some(choice => choice.selectedIds.length > 0)) continue
        this.tabs.set(tabsKey, { ...tabs, completed: new Map(tabs.completed).set(segment.itemId, this.stepRevision(stepPath)) })
      }
      this.clearFeedback(key)
      this.navigate(action.item.navigate)
      return
    }
    const inputs = targets === undefined && selections.length === 0 ? undefined : freezeWire({ actionId, draftRevision: this.revision, source: this.source, forms: forms.map(form => submitForm(form!)), selections: selections.map(selection => {
      const selected = selection.state!
      const segmentId = selected.selectedIds.length === 1 && selected.definition.mode !== 'multiple' ? choiceReportedSegment(selected, selected.selectedIds[0]!) : undefined
      const typed = Object.fromEntries(selected.selectedIds.filter(id => (selected.inputs?.[id] ?? '') !== '').map(id => [id, selected.inputs![id]!]))
      return { ...selection.address, selectedIds: selected.selectedIds, ...segmentId === undefined ? {} : { segmentId }, ...Object.keys(typed).length === 0 ? {} : { inputs: typed } }
    }) })
    const submission = action.item.submit === undefined ? undefined : inputs
    this.start(key, submission !== undefined ? { kind: 'submit', pagePath, controlId: forms[0]?.definition.id ?? actionId, submission }
      : inputs !== undefined ? { kind: 'activate', pagePath, controlId: actionId, actionId, inputs } : event, submission)
  }

  /** Mark every wizard step on a page path answered, when it holds a form or a selection (the rule of a step's own Next). */
  private completeSteps(pagePath: MayflyPagePath): void {
    for (const [index, segment] of pagePath.entries()) {
      const tabsKey = uiControlKey({ pagePath: pagePath.slice(0, index), controlId: segment.controlId })
      const tabs = this.tabs.get(tabsKey)
      if (tabs?.definition.mode !== 'wizard') continue
      const stepPath = pagePath.slice(0, index + 1)
      const { forms, choices } = this.stepControls(stepPath)
      if (forms.length === 0 && !choices.some(choice => choice.selectedIds.length > 0)) continue
      this.tabs.set(tabsKey, { ...tabs, completed: new Map(tabs.completed).set(segment.itemId, this.stepRevision(stepPath)) })
    }
  }

  private showValidationErrors(key: string, errors: readonly MayflyFieldError[]): void {
    for (const error of errors) {
      const field = this.form(error)!.fields[error.fieldId]!
      this.updateForm(error, { kind: 'validated', fieldId: error.fieldId, revision: field.revision, error: error.message })
    }
    const first = errors[0]!
    // An error on the page the reader is on shows beside its field and the focus stays; one on another page is brought forward.
    if (JSON.stringify(this.focus?.pagePath ?? []) !== JSON.stringify(first.pagePath)) {
      this.selectedControl = { pagePath: first.pagePath, controlId: first.fieldId }
      for (const segment of first.pagePath) {
        const parent = first.pagePath.slice(0, first.pagePath.indexOf(segment))
        this.activateTab({ pagePath: parent, controlId: segment.controlId }, segment.itemId)
      }
    }
    this.report(key, { message: this.t('Fix the highlighted fields'), severity: 'warning' })
  }

  /** Moving forward through a wizard strip validates every step passed, like each step's own Next read boundary. */
  private wizardStepValid(address: UiControlAddress, tabId: string): boolean {
    const key = uiControlKey(address)
    const first = this.tabs.get(key)
    if (first?.definition.mode !== 'wizard') return true
    const items = first.definition.items
    const from = items.findIndex(item => item.id === first.activeId)
    const to = items.findIndex(item => item.id === tabId)
    if (to <= from) return true
    for (let index = from; index < to; index += 1) {
      const item = items[index]!
      const stepPath = [...address.pagePath, { controlId: address.controlId, itemId: item.id }]
      const { forms, choices } = this.stepControls(stepPath)
      const errors = forms.flatMap(form => validateForm(form, this.t.bind(this)))
      const choiceProblem = choices.map(choice => choiceError(choice, this.t.bind(this))).find(message => message !== undefined)
      if (errors.length > 0 || choiceProblem !== undefined) {
        // A step further on that cannot be passed is brought forward, so the reader sees what to fix.
        if (item.id !== this.tabs.get(key)!.activeId) this.activateTab(address, item.id)
        if (errors.length > 0) this.showValidationErrors(key, errors)
        else this.report(key, { message: choiceProblem!, severity: 'warning' })
        return false
      }
      if (forms.length > 0 || choices.some(choice => choice.selectedIds.length > 0)) {
        const current = this.tabs.get(key)!
        this.tabs.set(key, { ...current, completed: new Map(current.completed).set(item.id, this.stepRevision(stepPath)) })
      }
    }
    return true
  }

  private acceptSelection(event: Extract<MayflyUiEvent, { readonly kind: 'selection-accept' }>, confirmed: boolean): void {
    const key = uiControlKey(event)
    const state = this.choices.get(key)
    if (state === undefined) return
    const review = this.reviews.get(key)
    if (review !== undefined) { this.acceptReview(review, event.selectedIds[0]); return }
    const single = event.selectedIds.length === 1 ? admittedListItem(state.definition.items, admittedListIndex(state.definition.items, event.selectedIds[0]!)) : undefined
    // A row typed in place is an answer only once something is typed.
    if (single?.input !== undefined && (state.inputs?.[single.id] ?? '') === '') return
    /* A row that asks for confirmation shows the shared decision before its selection changes. */
    if (!confirmed && single?.confirm !== undefined && single.disabled !== true) {
      this.decision = { confirmation: typeof single.confirm === 'string' ? { title: single.confirm } : single.confirm, event, source: this.source }
      this.changed()
      return
    }
    if (state.definition.role === 'browse') {
      if (single === undefined || single.disabled === true) return
    } else {
      const next = reduceChoice(state, { kind: 'select', ids: event.selectedIds })
      const error = choiceError(next, this.t.bind(this))
      this.choices.set(key, next)
      if (error !== undefined) { this.report(key, { message: error, severity: 'error' }); return }
    }
    /* A declared accept action runs the ordinary invoke pipeline instead of
       reporting the event, so Enter shares validation, confirmation, and
       navigation with its action item. */
    if (state.definition.acceptActionId !== undefined) { this.invoke(state.definition.acceptActionId, event.pagePath); return }
    const segmentId = event.selectedIds.length === 1 && state.definition.mode !== 'multiple' ? choiceReportedSegment(this.choices.get(key)!, event.selectedIds[0]!) : undefined
    if (!this.activeKeys.has(key)) this.start(key, { ...event, selectedIds: state.definition.role === 'browse' ? event.selectedIds : this.choices.get(key)!.selectedIds, ...(segmentId === undefined ? {} : { segmentId }) })
  }

  /** Close the surface; Back is Escape's job, so dismiss actions never navigate. An open decision answers No first. */
  requestClose(): void {
    if (!this.live) return
    if (this.decision !== undefined) { this.answerDecision(false); return }
    if (this.dirty && this.input.definition.dismissal !== 'discard') { this.decision = { confirmation: { title: this.t('Discard unsaved changes?') }, event: undefined, source: this.source }; this.changed() }
    else this.finishClose()
  }

  /** The reason a targeted selection row declares this action unavailable, if any. */
  unavailableReason(item: MayflyActionItem): string | undefined {
    for (const address of item.selections ?? []) {
      const state = this.choice(address)
      const ids = state === undefined ? [] : state.definition.role === 'browse' && state.selectedIds.length === 0 && state.focusedId !== undefined ? [state.focusedId] : state.selectedIds
      for (const id of ids) {
        const reason = admittedListItem(state!.definition.items, admittedListIndex(state!.definition.items, id))?.unavailableActions?.[item.id]
        if (reason !== undefined) return reason
      }
    }
    return undefined
  }

  answerDecision(yes: boolean): void {
    const decision = this.decision
    if (!this.live || decision === undefined) return
    this.decision = undefined
    this.changed()
    if (!yes || !sameUiSource(decision.source, this.source)) return
    if (decision.event === undefined) this.finishClose()
    else if (decision.event.kind === 'selection-accept') this.acceptSelection(decision.event, true)
    else this.invoke(decision.event.actionId, decision.event.pagePath, true, decision.event)
  }

  /**
   * Focus moved to a control or one of its items. Observers hear it as `focus-change`, a fact that cannot publish,
   * navigate, or dismiss; the newest report supersedes an earlier one still in flight.
   */
  observeFocus(address: UiControlAddress): void {
    if (!this.live) return
    this.observe({ kind: 'focus-change', pagePath: address.pagePath, controlId: address.controlId, ...(address.itemId === undefined ? {} : { itemId: address.itemId }) })
  }

  private observe(event: MayflyUiEvent): void {
    if (this.input.definition.onEvent === undefined) return
    // Focus reports keep their own slot, so one never cancels a control's `tab-change` or `value-change` in flight.
    const key = event.kind === 'focus-change' ? 'observe:focus' : `observe:${uiControlKey({ pagePath: event.pagePath, controlId: (event as { readonly controlId: string }).controlId })}`
    const previous = this.activeKeys.get(key)
    if (previous !== undefined) this.tasks.get(previous)?.controller.abort()
    this.start(key, event)
  }

  private closeOrEscape(): void {
    (this.bindings.close ?? this.escapeFallback)?.()
  }

  private finishClose(): void {
    const key = `dismiss:${this.instanceId}`
    if (this.input.definition.onEvent === undefined) this.closeOrEscape()
    else if (!this.activeKeys.has(key)) this.start(key, { kind: 'dismiss', pagePath: [] })
  }

  private start(key: string, event: MayflyUiEvent, submission?: MayflySubmission): void {
    const id = `${this.instanceId}/${++this.nextOperation}`
    const controller = new AbortController()
    const task: UiTask = { id, key, controller, event, source: this.source, sourceNode: this.sourceNode, formKeys: new Set((submission ?? (event.kind === 'activate' ? event.inputs : undefined))?.forms.map(formAddressKey)), ...(submission === undefined ? {} : { submission }) }
    for (const form of submission?.forms ?? []) this.updateForm(form, { kind: 'submit', operationId: id })
    this.notifications.clear(key, false)
    for (const operation of this.operations.values()) if (operation.key === key && operation.phase !== 'running') this.notifications.clear(operation.id, false)
    this.tasks.set(id, task)
    this.activeKeys.set(key, id)
    this.operations.set(id, Object.freeze({ id, key, actionId: submission?.actionId ?? ('actionId' in event ? event.actionId : 'controlId' in event ? event.controlId : 'dismiss'), phase: 'running' }))
    this.changed()
    void this.execute(task)
  }

  private async execute(task: UiTask): Promise<void> {
    let nativeAccepted = false
    try {
      const prepared = await this.endpoint.prepare(task.event, {
        surfaceId: this.id, source: task.source, signal: task.controller.signal, operationId: task.id, revision: this.revision,
        report: feedback => { if (this.live && !task.controller.signal.aborted) this.report(task.id, feedback) },
      })
      if (!this.live || task.controller.signal.aborted) return
      // Every draft change runs changed(), which aborts stale reads before this continuation resumes.
      const reply = prepared.reply
      if (reply === undefined) {
        this.setPhase(task, 'succeeded')
        if (task.event.kind === 'dismiss') this.closeOrEscape()
        return
      }
      nativeAccepted = reply.kind === 'accepted' || reply.kind === 'completed'
      let publication: typeof this.publication
      if ('node' in reply && reply.node !== undefined && reply.node !== null) {
        const admitted = validateMayflyUiNode(reply.node, this.bindings.counters, this.admission)
        if (!admitted.ok) throw new Error(admitted.message)
        if (task.submission !== undefined && (reply.kind === 'accepted' || (reply.kind === 'failed' && reply.acceptedFields !== undefined))) prepareUiForms(admitted.value, task.submission.forms)
        publication = { source: reply.node, admitted: admitted.value }
        if (this.admittedNode !== null && task.submission !== undefined) {
          prepareUiForms(this.admittedNode, task.submission.forms)
          this.admitVisibleControls()
        }
        if (task.controller.signal.aborted) return
        const currentData = baselineData(this.sourceNode)
        const dataChanged = currentData !== baselineData(task.sourceNode) || !sameUiSource(this.source, task.source)
        const confirmsCurrent = this.source.length > 0
          ? reply.source !== undefined && sameUiSource(this.source, reply.source)
          : (reply.source?.length ?? 0) === 0 && currentData === baselineData(publication.admitted)
        if (dataChanged && !confirmsCurrent) {
          this.setPhase(task, reply.kind === 'accepted' ? 'succeeded' : 'failed')
          this.report(task.id, { message: reply.kind === 'accepted' ? this.t('The action completed, but newer data must be reviewed') : reply.message, severity: reply.kind === 'accepted' ? 'warning' : 'error' })
          return
        }
      }
      if (reply.kind === 'accepted' && reply.node === null && task.submission !== undefined) throw new Error('submitted form acknowledgement has no snapshot')
      if (reply.kind === 'invalid') this.applyErrors(task, reply)
      if (reply.kind === 'failed' && reply.acceptedFields !== undefined) {
        if (reply.acceptedFields.some(field => !task.formKeys.has(formAddressKey(field)) || !Object.hasOwn(this.form(field)!.fields, field.fieldId))) throw new TypeError('partial acknowledgement addresses an unknown submitted field')
      }
      else if (reply.kind === 'completed' && task.event.kind === 'value-change') {
        this.updateForm({ pagePath: task.event.pagePath, formId: task.event.formId }, { kind: 'validated', fieldId: task.event.controlId, revision: task.event.draftRevision })
      }
      this.publication = publication
      try {
        if (!prepared.publish()) {
          this.setPhase(task, nativeAccepted ? 'succeeded' : 'unknown')
          return
        }
      }
      finally { this.publication = undefined }
      if (!this.live || task.controller.signal.aborted) return
      this.setPhase(task, reply.kind === 'accepted' || reply.kind === 'completed' ? 'succeeded' : reply.kind === 'cancelled' ? 'cancelled' : 'failed')
      if (reply.feedback !== undefined) this.report(task.id, reply.feedback)
      else if (reply.kind === 'failed' || reply.kind === 'conflict') this.report(task.id, { severity: 'error', message: reply.message })
      if (reply.navigate !== undefined && reply.navigate.length > 0) {
        /* A step that settles its own answer is answered once the consumer accepts it and the reader moves on. */
        if (reply.kind === 'accepted') this.completeSteps(task.event.pagePath)
        this.navigate(reply.navigate)
      }
      /* a handler of a dismiss may keep the surface open with `dismiss: false` (a back step inside the page) */
      if ((reply.dismiss === true || (task.event.kind === 'dismiss' && reply.dismiss !== false)) && (reply.kind === 'accepted' || reply.kind === 'completed' || reply.kind === 'cancelled')) this.closeOrEscape()
    } catch (error) {
      if (this.live && !task.controller.signal.aborted) {
        this.setPhase(task, nativeAccepted ? 'succeeded' : 'failed')
        this.report(task.id, { message: nativeAccepted ? this.t('The action completed, but its result could not be displayed') : task.submission === undefined && task.event.kind !== 'value-change' && error instanceof Error ? error.message : this.t('The action could not be completed'), severity: 'error' })
      }
    } finally {
      if (this.live) {
        if (task.controller.signal.aborted) this.setPhase(task, task.event.kind === 'value-change' || task.event.kind === 'selection-toggle' || task.event.kind === 'tab-change' || task.event.kind === 'focus-change' || task.event.kind === 'recall-change' || (task.event.kind === 'activate' && task.event.inputs !== undefined) ? 'cancelled' : 'unknown')
        if (this.notifications.get(task.id)?.purpose === 'progress') this.notifications.clear(task.id, false)
        for (const form of task.submission?.forms ?? []) this.updateForm(form, { kind: 'release', operationId: task.id })
        if (this.activeKeys.get(task.key) === task.id) this.activeKeys.delete(task.key)
        this.tasks.delete(task.id)
        this.trimOperations()
        this.changed()
      }
      task.controller.abort()
    }
  }

  private applyErrors(task: UiTask, reply: Extract<MayflyUiActionReply, { readonly kind: 'invalid' }>): void {
    const errors = reply.errors.map(error => ({ ...error, message: admitNotificationMessage(error.message) }))
    if (task.event.kind === 'value-change') {
      const event = task.event
      const address = { pagePath: event.pagePath, formId: event.formId }
      if (errors.some(error => formAddressKey(error) !== formAddressKey(address) || error.fieldId !== event.controlId)) throw new TypeError('validation error addresses another field')
      this.updateForm(address, { kind: 'validated', fieldId: event.controlId, revision: event.draftRevision, error: errors[0]!.message })
      return
    }
    for (const error of errors) {
      const form = this.form(error)
      if (!task.formKeys.has(formAddressKey(error)) || form === undefined || !Object.hasOwn(form.fields, error.fieldId)) throw new TypeError('action error addresses an unknown submitted field')
    }
    if (task.submission === undefined) {
      for (const error of errors) {
        const field = this.form(error)!.fields[error.fieldId]!
        this.updateForm(error, { kind: 'validated', fieldId: error.fieldId, revision: field.revision, error: error.message })
      }
    } else for (const form of task.submission.forms) this.updateForm(form, { kind: 'invalid', operationId: task.id, errors: errors.filter(error => formAddressKey(error) === formAddressKey(form)) })
    const first = errors[0]!
    this.focusControl({ pagePath: first.pagePath, controlId: first.fieldId })
  }

  private setPhase(task: UiTask, phase: UiOperation['phase']): void {
    const operation = this.operations.get(task.id)!
    this.operations.set(task.id, Object.freeze({ ...operation, phase }))
  }

  private readInputsCurrent(task: UiTask): boolean {
    if (task.event.kind !== 'activate' || task.event.inputs === undefined) return true
    const current = task.event.inputs.forms.every(form => this.form(form)?.draftRevision === form.draftRevision)
      && (task.event.inputs.selections ?? []).every(selection => {
        const state = this.choice(selection)
        const ids = state?.definition.role === 'browse' && state.selectedIds.length === 0 && state.focusedId !== undefined
          ? [state.focusedId]
          : state?.selectedIds
        if (ids === undefined || ids.length !== selection.selectedIds.length || !ids.every(id => selection.selectedIds.includes(id))) return false
        const segmentId = ids.length === 1 && state!.definition.mode !== 'multiple' ? choiceReportedSegment(state!, ids[0]!) : undefined
        return segmentId === selection.segmentId && ids.every(id => (state!.inputs![id] ?? '') === (selection.inputs?.[id] ?? ''))
      })
    if (!current) task.controller.abort()
    return current
  }

  private report(id: string, feedback: MayflyFeedback): void {
    this.notifications.report(id, { owner: this.instanceId, scope: this.scope, ...(id.includes('/') ? { operationId: id } : {}) }, feedback)
  }
  clearFeedback(id: string): void { this.notifications.clear(id) }
  cancelOperation(id: string): void { this.tasks.get(id)?.controller.abort() }
  private cancelTasks(): void { for (const task of this.tasks.values()) task.controller.abort() }
  private trimOperations(): void {
    for (const [id, operation] of this.operations) {
      if (this.operations.size <= 64) break
      if (operation.phase !== 'running' && this.notifications.get(id) === undefined) this.operations.delete(id)
    }
  }
  /** The review nodes of the admitted tree, with the page each one is on. */
  private collectReviews(source: MayflyUiNode): void {
    this.reviews.clear()
    visitUiControls(source, (current, pagePath) => {
      if (current.kind === 'review') this.reviews.set(uiControlKey({ pagePath, controlId: current.id }), { node: current, pagePath })
    })
  }

  /** What the drafts hold for one review row, or undefined when the reader gave no answer. */
  private answerText(item: MayflyReviewNode['items'][number]): string | undefined {
    const source = item.source
    if (source.kind === 'form') {
      const value = this.form({ pagePath: source.pagePath, formId: source.formId })?.fields[source.fieldId]?.value
      const text = Array.isArray(value) ? value.join(' · ') : value === undefined || value === null ? '' : String(value)
      return text === '' ? undefined : text
    }
    const state = this.choice({ pagePath: source.pagePath, controlId: source.controlId })
    if (state === undefined) return undefined
    const texts = state.selectedIds.flatMap(id => {
      const row = admittedListItem(state.definition.items, admittedListIndex(state.definition.items, id))
      return row === undefined ? [] : [row.input === undefined ? row.label : state.inputs?.[id] ?? '']
    }).filter(text => text !== '')
    return texts.length === 0 ? undefined : texts.join(' · ')
  }

  private reviewSignatureNow(): string {
    return JSON.stringify([...this.reviews.values()].map(({ node }) => node.items.map(item => this.answerText(item) ?? null)))
  }

  /** The list a review shows: one numbered row per step with its answer after the label, then the submit row. */
  private reviewList(node: MayflyReviewNode, reviewLabels: (labels: readonly string[]) => readonly string[]): MayflyListNode {
    const labels = reviewLabels(node.items.map(item => item.label))
    const rows: MayflyListItem[] = node.items.map((item, index) => {
      const answer = this.answerText(item)
      const lead = { text: labels[index]! }
      return { id: `step:${item.id}`, label: item.label, labelSpans: [lead, answer === undefined ? { text: node.skippedLabel, tone: 'warning' as const } : { text: answer }] }
    })
    rows.push({ id: 'submit', label: node.submitLabel, labelSpans: [{ text: node.submitLabel, styles: ['strong'] }] })
    return freezeWire({ kind: 'list', id: node.id, role: 'choose', numbered: true, selectedIds: [], items: rows, ...node.autofocus === true ? { autofocus: true } : {} })
  }

  /** The admitted tree with each review replaced by the list of the drafts it shows; subtrees without one keep their identity. */
  private resolveReviews(source: MayflyUiNode, reviewLabels: (labels: readonly string[]) => readonly string[] = labels => labels.map(label => `${label}  `)): MayflyUiNode {
    if (this.reviews.size === 0) return source
    const swap = (node: MayflyUiNode): MayflyUiNode => {
      switch (node.kind) {
        case 'review': return this.reviewList(node, reviewLabels)
        case 'stack': {
          let replaced = false
          const children = node.children.map(child => {
            const next = swap(child.node)
            if (next === child.node) return child
            replaced = true
            return { ...child, node: next }
          })
          return replaced ? freezeWire({ ...node, children }) : node
        }
        case 'surface': {
          const child = swap(node.child)
          const footer = node.footer === undefined ? undefined : swap(node.footer)
          return child === node.child && footer === node.footer ? node : freezeWire({ ...node, child, ...footer === undefined ? {} : { footer } })
        }
        case 'scroll': {
          const child = swap(node.child)
          return child === node.child ? node : freezeWire({ ...node, child })
        }
        default: return node
      }
    }
    return swap(source)
  }

  /** A draft a review shows changed: rebuild its list so the page reads the drafts as they are. */
  private refreshReviews(): void {
    if (this.reviews.size === 0 || this.sourceNode === null) return
    const signature = this.reviewSignatureNow()
    if (signature === this.reviewSignature) return
    this.reviewSignature = signature
    this.admittedNode = this.resolveReviews(this.sourceNode)
    this.reconcileControls({ reason: 'data' })
  }

  /** `Enter` or a digit on a review row: back to the step it names, or the submit action. */
  private acceptReview(review: { readonly node: MayflyReviewNode, readonly pagePath: MayflyPagePath }, itemId: string | undefined): void {
    if (itemId === 'submit') { this.invoke(review.node.submitActionId, review.pagePath); return }
    if (itemId === undefined || !itemId.startsWith('step:')) return
    const base = review.pagePath.slice(0, Math.max(0, review.pagePath.findLastIndex(segment => segment.controlId === review.node.tabsId)))
    this.navigate([...base, { controlId: review.node.tabsId, itemId: itemId.slice('step:'.length) }])
  }

  private changed(): void {
    if (!this.live) return
    this.refreshReviews()
    for (const task of this.tasks.values()) this.readInputsCurrent(task)
    this.revisionValue += 1
    for (const listener of this.listeners) {
      try { listener() } catch (error) { this.bindings.onObserverError?.(error) }
    }
  }

  dispose(): void {
    if (!this.live) return
    this.live = false
    this.cancelTasks()
    this.tasks.clear(); this.activeKeys.clear(); this.forms.clear(); this.formDefinitions.clear(); this.choices.clear(); this.prompts.clear(); this.promptDefinitions.clear(); this.sliders.clear(); this.tabs.clear(); this.documents.clear(); this.actions.clear()
    this.operations.clear(); this.notifications.dispose(); this.listeners.clear()
    this.rawNode = null; this.sourceNode = null; this.admittedNode = null; this.decision = undefined; this.selectedControl = undefined
    this.publication = undefined
    this.escapeFallback = undefined
    this.input = { id: this.id, revision: this.input.revision, scope: this.scope, source: [], update: { reason: 'replace' }, node: null, definition: {}, events: DISPOSED_EVENTS }
    this.bindings = {}
  }
}
