/**
 * Transcript-owned locale catalogs and lifecycle helpers. Each sub-surface
 * owns its namespace so optional bundle rows can load and unload without a
 * hidden dependency on the transcript root.
 *
 * @module @ephemeral-ai/mayfly/transcript/locale
 */

import type { Context } from '@deepseek-ai/cordis'
import { memoizedLocaleTranslator, type MayflyLocaleCatalog, type MayflyLocaleSnapshot, type MayflyTranslate } from '../frontend/locale.ts'
import { PROCESS_ACTIVE_ZH, PROCESS_DONE_ZH } from './process-activity.ts'

const identityCatalog = (zh: Readonly<Record<string, string>>): MayflyLocaleCatalog => Object.freeze({
  en: Object.freeze(Object.fromEntries(Object.keys(zh).map(key => [key, key]))),
  zh: Object.freeze(zh),
})

/** Transcript renderer chrome, work-details rows, and fold hints. */
const TRANSCRIPT_MESSAGES = identityCatalog({
  'Toggle detail expansion (tool output, long messages)': '切换详细内容展开状态（工具输出、长消息）',
  '[image]': '[图片]',
  '[file]': '[文件]',
  '■ interrupted': '■ 已中断',
  '⚠ deletes files': '⚠ 将删除文件',
  'waiting': '等待中',
  'allowed': '已允许',
  'rejected': '已拒绝',
  'interrupted': '已中断',
  'not started': '未开始',
  'outcome unknown': '结果未知',
  'Plan ready for review': '计划待评审',
  'Plan approved': '计划已批准',
  'Answered {count} question': '已回答 {count} 个问题',
  'Answered {count} questions': '已回答 {count} 个问题',
  '— skipped': '— 已跳过',
  'Plan rejected': '计划已拒绝',
  'Plan sent back': '计划已退回',
  '{count} step': '{count} 步',
  '{count} steps': '{count} 步',
  '{index} of {total} waiting': '第 {index} 个，共 {total} 个等待',
  '⏎ queued': '⏎ 排队中',
  '⏎ steering': '⏎ 引导中',
  '↑ history {index}/{total}': '↑ 历史 {index}/{total}',
  ...PROCESS_ACTIVE_ZH,
  ...PROCESS_DONE_ZH,
  'Deep diving...': '深度求索中',
  'Worked for {duration} · done {time}': '工作了 {duration} · 完成于 {time}',
  'Stopped after {duration} · done {time}': '运行 {duration} 后停止 · {time}',
  'Failed after {duration} · done {time}': '运行 {duration} 后失败 · {time}',
  'Stopped': '已停止',
  'Failed': '处理失败',
  'Worked': '已完成工作',
  '{count} tool call': '{count} 次工具调用',
  '{count} tool calls': '{count} 次工具调用',
  '{count} subagent': '{count} 个 subagent',
  '{count} subagents': '{count} 个 subagent',
  '{count} failed': '{count} 个失败',
  '{count} interrupted': '{count} 个已中断',
  'Ctrl+O to expand': '按 Ctrl+O 展开',
  'conversation': '对话',
  'view': '视图',
  'search': '搜索',
  'Copied {count} characters': '已复制 {count} 个字符',
  'Copied {count} characters of JSON': '已复制 {count} 个字符的 JSON',
  'Copied {count} characters of JSON (unverified)': '已通过终端转义序列复制 {count} 个字符的 JSON（未验证）',
  'Copied {count} characters (unverified)': '已通过终端转义序列复制 {count} 个字符（未验证）',
  'Could not copy': '无法复制',
  'no editor configured ($VISUAL/$EDITOR)': '未配置编辑器（$VISUAL/$EDITOR）',
  'The editor could not be opened': '无法打开编辑器',
  'cancelled': '已取消',
  'running': '运行中',
  'truncated': '已截断',
  'failed': '失败',
  'stopped': '已停止',
  'agents': '智能体',
  'stop': '停止',
  'Stop': '停止',
  'Its live Agent shuts down; the stored conversation stays browsable.': '它的运行中智能体会关闭；已保存的对话仍可浏览。',
  'The agent changed; open it again': '智能体已变化；请重新打开',
  'Select a subagent first': '请先选择一个子智能体',
  'Already finished': '已完成',
  '(no output)': '（无输出）',
  'Compacting context': '正在压缩上下文',
  'summarizing': '生成摘要中',
  'applying': '应用摘要中',
  'context {from}% → {to}%': '上下文 {from}% → {to}%',
  'Compacted': '已压缩',
  'Compacted {count} items': '已压缩 {count} 条历史',
  'Compaction failed': '压缩失败',
  'Compaction failed: {reason}': '压缩失败：{reason}',
  'tokens': '词元',
  'auto': '自动',
  'Ctrl+O summary': 'Ctrl+O 查看摘要',
  '… +{count} more': '… 还有 {count} 行',
  // Group headers, error rows, panes, and the subagent panel (issue #63).
  '{count} matches': '{count} 个匹配',
  '{count} match': '{count} 个匹配',
  'Todo': '待办',
  'todo': '待办',
  'goal': '目标',
  'goal round {round}': '目标第 {round} 轮',
  'New messages': '新消息',
  'Goal set': '目标已设定',
  'Goal edited': '目标已修改',
  'Goal paused': '目标已暂停',
  'Goal resumed': '目标已继续',
  'Goal complete': '目标已完成',
  'Goal blocked': '目标受阻',
  'Goal cleared': '目标已清除',
  'main': '主会话',
  'btw': '旁问',
  'subagent': '子代理',
  'close': '关闭',
  'detach': '脱离',
  'Goal blocked · {code}: {message}': '目标受阻 · {code}：{message}',
  '1 round': '1 轮',
  '{count} rounds': '{count} 轮',
  'blocked · {code}': '受阻 · {code}',
  'resume': '继续',
  'pause': '暂停',
  'edit': '修改',
  'clear': '清除',
  'Clear': '清除',
  'Clear the goal?': '清除这个目标？',
  'Its history stays in the session log.': '它的历史仍保留在会话日志中。',
  'The prompt is not available': '输入框不可用',
  'The goal changed; open it again': '目标已变化，请重新打开',
  'Unknown goal action': '未知的目标操作',
  'active': '进行中',
  'paused': '已暂停',
  'blocked': '受阻',
  'complete': '已完成',
  'jobs': '任务',
  'stopping': '停止中',
  'Already stopping': '已在停止中',
  'Stop this job?': '停止此任务？',
  'The job is asked to end; its output stays readable.': '会请求任务结束；它的输出仍可查看。',
  'Select a job first': '请先选择一个任务',
  'Stopping {job}': '正在停止 {job}',
  'arguments': '参数',
  'code': '代码',
  'output': '输出',
  'answer': '摘要',
  'sources': '来源',
  'prompt': '提示词',
  'result': '结果',
  'conflict': '冲突',
  '{count} tool': '{count} 次调用',
  '{count} tools': '{count} 次调用',
  '{count} agent': '{count} 个智能体',
  '{count} agents': '{count} 个智能体',
  '{count} task': '{count} 个任务',
  '{count} tasks': '{count} 个任务',
  'timed out': '已超时',
  'update received': '已收到更新',
})

/** The transcript catalog. */
export const TRANSCRIPT_LOCALE: MayflyLocaleCatalog = TRANSCRIPT_MESSAGES

/** Activity-pane copy: phase labels plus the running and preparing process labels. */
export const ACTIVITY_LOCALE = identityCatalog({
  'Ctrl+X conversation · ↓ views': 'Ctrl+X 对话流 · ↓ 状态视图',
  'Enter steer · Tab queue · Esc interrupt': 'Enter 引导 · Tab 排队 · Esc 中断',
  'Ctrl+C clear · Ctrl+G editor': 'Ctrl+C 清空 · Ctrl+G 编辑器',
  'Shift+Tab plan · Ctrl+N model · ? help': 'Shift+Tab 计划 · Ctrl+N 切模型 · ? 帮助',
  '↑/↓ select': '↑/↓ 选择',
  '[/] turn': '[/] 轮次',
  '↑/↓ or n/N match': '↑/↓ 或 n/N 切换匹配',
  'e edit': 'e 编辑',
  'f feedback': 'f 反馈',
  's send now': 's 立即发送',
  'x cancel': 'x 取消',
  'Enter expand': 'Enter 展开',
  'c copy': 'c 复制',
  '/ ? search': '/ ? 搜索',
  '/ ? new search': '/ ? 新搜索',
  'Ctrl+G editor': 'Ctrl+G 编辑器',
  'Shift+C JSON': 'Shift+C 复制 JSON',
  'Esc/q back': 'Esc/q 返回',
  'Esc end search': 'Esc 结束搜索',
  'Invalid regular expression · Esc to cancel': '正则表达式无效 · Esc 取消',
  'Type a regular expression · Enter to select · Esc to cancel': '输入正则表达式 · Enter 选择 · Esc 取消',
  'No matches · Esc to cancel': '无匹配 · Esc 取消',
  '{total} matches · Enter to select · Esc to cancel': '{total} 个匹配 · Enter 选择 · Esc 取消',
  '{index}/{total} matches': '{index}/{total} 个匹配',
  '{index}/{total} match': '{index}/{total} 个匹配',
  '{total} match · Enter to select · Esc to cancel': '{total} 个匹配 · Enter 选择 · Esc 取消',
  'Tip: ': '提示：',
  'Deep diving': '深度求索中',
  'Pondering': '思索中',
  'Mulling': '琢磨中',
  'DeepThinking': '深度思考中',
  'Fathoming': '沉思中',
  'Writing': '输出中',
  'Waiting for your approval': '等待你的批准',
  'Waiting for your answer': '等待你的回答',
  'Running {count} tools': '正在运行 {count} 个工具',
  'Calling {server}': '正在调用 {server}',
  'Preparing to call {server}': '准备调用 {server}',
  '{count} in flight': '{count} 个进行中',
  'oldest {elapsed}': '最久 {elapsed}',
  'Esc to interrupt the turn': '按 Esc 中断本轮',
  'Ctrl+O to expand tool details': '按 Ctrl+O 展开工具详情',
  'Enter on a spawn line moves to its view': '在子智能体行按 Enter 跳到它的视图',
  'Press Down on an empty prompt to open status views': '空提示符按 ↓ 打开正在运行内容的视图',
  'Ctrl+X selects a call; Enter opens it': '按 Ctrl+X 选择调用，按 Enter 打开',
  '/help: show commands': '/help：显示命令',
  '/sessions to browse and resume earlier sessions': '/sessions 浏览并恢复之前的会话',
  '/fork to branch the conversation and explore safely': '/fork 分出对话，放心尝试',
  '/btw <question>: ask a side question without disturbing the run': '/btw <问题>：提一个旁支问题，不打扰当前运行',
  '/theme to switch the terminal UI theme': '/theme 切换终端界面主题',
  '/plugin to browse and install plugins': '/plugin 浏览并安装插件',
  '! to run a shell command': '! 运行 shell 命令',
  '@: mention files': '@：提及文件',
  'type / to browse commands; matching is fuzzy': '输入 / 浏览命令；支持模糊匹配',
  'retrying in {seconds}s · {attempt}': '{seconds} 秒后重试 · {attempt}',
  'Context {percent}% full · /compact now': '上下文已用 {percent}% · 可立即 /compact',
  'Resumed session': '已恢复会话',
  '1 turn': '1 轮',
  '{count} turns': '{count} 轮',
  'last active {age}': '上次活动 {age}',
  'just now': '刚刚',
  '{count}m ago': '{count} 分钟前',
  '{count}h ago': '{count} 小时前',
  '{count}d ago': '{count} 天前',
  '+{count} more': '另有 {count} 项',
  '(+{count} more)': '（另有 {count} 项）',
  '{count} files': '{count} 个文件',
  'Preparing {count} tool calls': '准备 {count} 个工具调用',
  ...PROCESS_ACTIVE_ZH,
})

/**
 * Register one catalog whenever a locale provider is active.
 * @param ctx - frontend-tree context.
 * @param namespace - package-owned namespace.
 * @param catalog - localized messages.
 */
export function mountTranscriptLocale(ctx: Context, namespace: string, catalog: MayflyLocaleCatalog): void {
  ctx.inject(['mayflyLocale'], (localeCtx) => {
    localeCtx.effect(() => localeCtx.mayflyLocale.register(namespace, catalog))
  })
}

/**
 * Resolve the current locale service for every translation call.
 * @param ctx - frontend-tree context.
 * @param namespace - package-owned namespace.
 * @returns dynamic translator with interpolated English fallback.
 */
export function transcriptTranslator(ctx: Context, namespace: string): MayflyTranslate {
  return memoizedLocaleTranslator(ctx, namespace).translate
}

/**
 * Observe locale revisions across provider activation, unload, and reload.
 * An undefined snapshot marks the provider gap where translators fall back
 * to English.
 * @param ctx - owner context.
 * @param listener - presentation invalidation callback.
 * @returns synchronous subscription disposer.
 */
export function observeTranscriptLocale(
  ctx: Context,
  listener: (snapshot: MayflyLocaleSnapshot | undefined) => void,
): () => void {
  let disposed = false
  let offCurrent: () => void = () => {}
  const current = ctx.get('mayflyLocale')
  if (current !== undefined) offCurrent = current.subscribe(listener)
  const fiber = ctx.inject(['mayflyLocale'], (localeCtx) => {
    offCurrent()
    const off = localeCtx.mayflyLocale.subscribe(listener)
    offCurrent = off
    localeCtx.effect(() => () => {
      off()
      /* Cordis forbids overlapping providers and serializes unload before replacement activation. */
      offCurrent = () => {}
      if (!disposed) listener(undefined)
    })
  })
  return () => {
    if (disposed) return
    disposed = true
    offCurrent()
    void fiber.dispose()
  }
}
