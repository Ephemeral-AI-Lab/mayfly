# Bottom panes

Between the transcript and the input editor sits the **bottom dock**: two passive panes stacked by priority, activity above notification, so the notification row sits directly above the editor (the status bar stays below it). Agents, jobs, workflow, goal, and todo are not panes: they are the items of the status row ([Status bar](/en/features/status-bar)). Panes with nothing to say render zero rows, so the dock does not jump. BTW and sessions opened from `/agents` are not panes: they are side conversations shown in the transcript pane.

## Dock budget

The dock never takes more than a third of the terminal height. When several panes are active they share one rule instead of repeating it, and rows are handed out by a fixed rule: every pane first gets its head row (title or summary), starting nearest the editor, then the remaining rows go round-robin in the same order. A pane with more rows than its share keeps its head and ends in a muted `… +K more rows`; panes never lose rows from the middle or run into each other. Each pane row is a single line — long labels truncate with `…` instead of wrapping.

## Activity pane

The one live-status row for the current Agent: the transcript only records what happened, while this row says what is happening now — the phase glyph, a present-tense label, the turn's elapsed time, token counters (`↑` context, `↓` estimated output, characters / 4), the output rate while text streams, and a rotating tip:

```
🌔 Deep diving · 3s · Tip: …
⠋ Thinking · 8s · ↓2 · ≈42 tok/s · Tip: …
⠋ Writing · 14s · ↓120 · ≈40 tok/s · Tip: …
● Running commands · Tip: …
● Reading files · 3 in flight · oldest 12s
● Calling github
```

| Mode | Presentation |
| --- | --- |
| waiting | fill glyph + `Deep diving` |
| tool | still `●` + the running category (`Running commands`, `Reading files`, `Calling github`), or its preparing label while a call's arguments still stream (`Preparing to write files`); a spawn counts until the Harness answers it, which is at once, and then the row returns to `Deep diving` because the Agents item shows the child |
| thinking | bloom glyph + `Thinking` |
| composing | fill glyph + `Writing` — no output cursor; this line is the "writing" signal |
| stopping | a static `■ interrupting...` while an interrupt drains |
| idle | a one-row placeholder (stable dock edge) |
| dialog open | the row hides (a panel holds the editor slot) |

While tools run, the row says how many of one tool are in flight (`3 in flight`) and, from ten seconds on, how old the oldest is (`oldest 12s`). Tools that differ read `Running 2 tools`, with their names on the line under the row in place of the tip (`Read · github › get_issue`, three names and `+N more`). What a call was given and how long it has run are on its line in the stream, at every level. As the terminal narrows, the row sheds the tail first (a long detail truncates before it goes), then the rate, the counters, the elapsed time, and finally the label; it never wraps.

## Notification pane

One row on the line above the editor — blank when there is nothing to say, so the editor never moves. It shows the notice to read now, the most severe and then the newest of the app's and the current session's records, with a muted `· +N` for the ones waiting behind it. The notice sits at the right edge and may use the whole row between the margins; a notice that is still too long is cut at its front with `…` and keeps its tail, the count or countdown it ends with (`⚠ Rate lim… · retrying in 9s · 1/5`). Information has no glyph: its words are the notice. When the stream is scrolled away from its tail the row also carries the centered `Back to bottom · End` chip.

With no notice the row says what the prompt is waiting for (`Searching files…`, with the loader), where `↑`/`↓` stand in the prompt history (`↑ history 2/4`), or the keys of the token under the caret; otherwise it teaches the keys that leave the prompt (`Ctrl+X conversation · ↓ views`), rotating while a turn runs through the keys that steer or stop it, the draft's keys, and the plan and model keys. With a side conversation open, `/back btw · /close close` comes first on the right and takes the place of that generic hint.

While focus is on the conversation or on a search, the keys of that mode take the left of the row as parts the row sheds by priority — `↑/↓ select · Enter expand · c copy · / ? search · Ctrl+G editor · Ctrl+C JSON · Esc back` — and `Esc` is the last to go; on a queued or steering message the row's own keys read first (`e edit · s send now · d cancel · Enter expand · c copy · ↑/↓ select · Esc back`). The notice yields to its glyph and its tail while the mode holds.

## Queued messages

Follow-ups you submit while the agent runs queue in the harness inbox. They are not a pane: each one is a row at the end of the conversation stream, in the prompt style, marked `⏎ queued` (waits for the next turn) or `⏎ steering` (read at the running turn's next step; user messages only). `Ctrl+X` moves focus into the stream at its newest row and `↑`/`↓` (or `j`/`k`) walk the rows; on a queued row `e` takes the message into the prompt, `s` sends it now (as a steer), and `x` cancels it, with `u` to undo for a few seconds. `Enter` opens the whole text; `c`, `Shift+C` and `Ctrl+G` copy it or open it in `$EDITOR`. The prompt's `↑`/`↓` belong to editor history (see [Input editor](/en/features/editor)).

## Todo view

The session's todo list (whole-list snapshots, last-write-wins) is the **Todo view** of the status row. The row shows only `● todo 2/12 4m 12s` (done over total, and how long the list has been tracked; the time is the first thing a crowded row gives up); when the list settles it reads `✓ todo 12/12 12s` for five seconds and then goes. `↓` on an empty prompt opens its panel under the status row (the row itself stays, with a heavy line under the item): every row with three-state marks — `✓` completed (muted, struck through), `●` in progress (primary, bold), `○` pending — and no heading, count, or time. The panel has one fixed length and scrolls vertically past it, its last row counting the rows still below (`↓ 6 more`); it adds no keys of its own (`↑/↓` or `j/k` scroll, `←/→` or `[/]` switch item, `Esc` returns).

- **History** — completed items are listed only when the `viewHistory` setting is on (off by default).
- **Interrupted runs** — when the latest run failed or was stopped while the list is unsettled, the panel starts with a muted `interrupted`.

`todo_write` calls appear in the transcript only as one-row process members (`✓ Updated the plan · 3/5 done`); this pane is the list's live surface.

## Side conversations (/btw and /agents)

Mayfly keeps the primary conversation and any number of side conversations open at once and shows exactly one of them in the transcript pane. `/btw <question>` creates a temporary side Agent seeded from the current session's complete event stream and inheriting its provider, model, reasoning effort, and agent preset. `/agents` opens the primary session's complete descendant tree:

- every conversation renders in the same transcript pane. Remote selects a live BTW or continuable subagent by HostKey + SessionRef, switching the status, bottom panes, commands, and complete editor to that Session; BTW retains the full parent seed for model context, while the transcript starts at BTW's first question and hides inherited history; images, follow-ups, steer, retraction, and interrupts use the same input pipeline;
- a one-shot child, or a continuable child that is not resident, does not activate an Agent: its transcript loads from native history into the same pane, keeps its own running-turn header (no activity row follows it), and the status marks it `read-only` or `reply to resume`. The editor stays: in a read-only conversation a submitted draft stays in the editor with a notice (and `Esc` on an empty prompt returns to main); in a resumable one a send wakes the child: `Enter` steers/submits and `Tab` queues the message for its next turn. Host writes requiring a live Agent report unavailable until the selected child is explicitly resumed;
- a chip in the status line names the displayed conversation (` main `, ` btw `, ` subagent `) while more than one is open, and the right of the notification pane starts with `/back btw · /close close` (`/back main · /close close`, or `/close detach` for a subagent), which takes the place of the generic key hint. `/back` returns to the previously displayed conversation; `/close` closes the displayed side conversation, or the `/back` counterpart while main is displayed. Closing either view detaches its frontend state and leaves Host work running;
- opening another child keeps the others open; a new BTW replaces the previous BTW. A bare `/btw` closes the current BTW; `/new`, `/resume`, and `/fork` close every side conversation, while `/rewind` and the `/agents` browser show main first;
- only the displayed conversation and its `/back` counterpart keep transcript state; the others hold nothing until you return to them, so many open conversations stay cheap;
- in `/agents`, `Enter` views a child, `Space` or `←` / `→` expand a branch, and `Tab` reaches **Stop selected**, which asks a Yes / No confirmation (No focused) before stopping a live continuable child. For a one-shot or cold/inactive child, or one that still owns live descendants, Stop shows why it cannot run instead of asking. `/agents stop <id>` is the direct path. Harness recursively releases live descendants owned by a destroyed Agent, so Mayfly refuses a target that still owns live descendants and requires leaf-first teardown.

## Agents view

The subagents of the conversation are the **Agents view** of the status row, not a dock pane. The row shows `● agents 1/3 41s` (settled over all, and how long the oldest working one has run), and it stays for the whole conversation: `✓ agents 3/3 41s`, or `✕` when one failed on its own; a subagent you stopped is no failure. Spawn-class calls (`subagent` and any `subagent_*` provider) are the members, so a subagent shows from the moment its call starts. The Harness has no foreground or background mode: it answers a spawn at once and the child runs on. In the transcript the call's line follows its child and `Enter` on it moves to this view: `● Subagent(…)`, then `✓ … 41s`, `✗ … failed`, or `⊘ … stopped`; several spawns read as one line that counts them (`● Subagent · 1/3`).

`↓` on an empty prompt opens the panel under the row: a list of every subagent of the conversation, the working ones first, one aligned line each — the mark (`●` working, `✓` done, `✕` failed, `⊘` stopped), the label from its spawn call, what it does now (`Using bash`, `Thinking…`), tokens (`↑` in, `↓` out), the output rate while it streams, and the time last. A narrow row gives up columns in a set order and keeps the label and the time. `↑/↓` choose a row, `Enter` opens its conversation exactly as `/agents` does (`/close` closes it and returns to the view that opened it; `/agents` opens its own browser, which does not return here), and `x` stops a continuable child behind a Yes / No confirmation (No focused). A side conversation (`/btw` or a subagent) lists only the subagents it spawned itself.

## Workflow view

The workflows of the conversation are the **Workflow view** of the status row, not a dock pane. The row shows `● workflow 2/7` (agents settled over agents started), with `✓` when all settled and `✕` when one failed; it holds for five seconds after the last run settles and then goes. `↓` on an empty prompt opens the panel: one line per run (at most three) above its members, each a mark, a label, and a phase. `x` stops a background run through its job after a confirmation; a foreground run has no native stop, so `Esc` ends it with the turn. A background workflow's job is listed here and not in the Jobs view. In the transcript a run is one line (`✓ Workflow(name) · 20s`), and `Enter` on it moves to this view. Switching the displayed conversation switches this view with every other session-scoped surface.
