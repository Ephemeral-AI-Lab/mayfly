/**
 * The editor's frame: a side-borderless surface framed by top and bottom horizontal rules, with the conversation title
 * in its top-right corner around the flush prompt whose symbol and buffer the host editor supplies. Shell mode shows as
 * the `!` symbol in the accent tone and the accent rule tone, never as text; a prompt that does not hold keyboard focus
 * is parked, its rules muted. A title too long for the rule keeps its start and ends in `…`; one that has no room is
 * dropped. The placeholder is the ladder of the empty prompt, as data. A pure function of facts:
 * the title arrives sanitized and final.
 *
 * @module components/editor
 */

import { ui, type MayflyInlineSpan, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'

/** The facts of the editor's frame. */
interface EditorFacts {
  /** The conversation's identity and/or title, one line, final; none while it has none. */
  readonly title?: string
  /** Left-anchored execution-mode badges (`plan`, `yolo`) shown only when active. */
  readonly badges?: readonly MayflyInlineSpan[]
  /** The buffer is a shell command: the symbol is `!` and the border accent. */
  readonly shell: boolean
  /** Keyboard focus is elsewhere (the conversation or a bar): the frame is muted. */
  readonly parked?: boolean
  /** The empty prompt's placeholder variants, longest first; the prompt shows the longest that fits. None: no placeholder. */
  readonly placeholder?: readonly string[]
}

/**
 * The editor's node: the frame and the prompt row it surrounds.
 * @param facts - the title, badges, mode, and whether the prompt is parked.
 * @returns the surface node; its one `prompt` is the face of the host editor.
 */
export function Editor(facts: EditorFacts): MayflyUiNode {
  const border = facts.parked === true ? 'muted' : facts.shell ? 'accent' : undefined
  return ui.surface({
    ...facts.title === undefined ? {} : { title: facts.title },
    ...facts.badges === undefined || facts.badges.length === 0 ? {} : { badges: facts.badges },
    titleAlign: 'right',
    titleCut: 'end',
    chrome: 'surface',
    hint: 'completions',
    ...border === undefined ? {} : { border },
    child: ui.prompt({
      id: 'prompt',
      symbol: facts.shell ? '! ' : '> ',
      ...facts.shell ? { symbolTone: 'accent' as const } : {},
      ...facts.placeholder === undefined || facts.placeholder.length === 0 ? {} : { placeholder: facts.placeholder },
    }),
  })
}
