/**
 * Self-contained `mayfly.plugins` locale catalog and shared diagnostic formatters
 * for the unified `/plugin` overlay.
 *
 * @module @ephemeral-ai/mayfly/app/operations/plugin-messages
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  memoizedLocaleTranslator,
  type MayflyLocaleCatalog,
  type MayflyTranslate,
} from '../../frontend/locale.ts'
import { interactionTranslator, mountInteractionLocale } from '../../interaction/locale.ts'
import type { ChangeResult, ManagementError } from '../../client/remote-face.ts'

/** Retained `interaction` catalog literals superseded by `Discover` so `INTERACTION_LOCALE` stays dead-key-free. */
export type RetainedInteractionPluginKeys =
  | 'Browse'
  | 'Switch to Browse with ] to add one.'

/** Simplified Chinese messages for the `mayfly.plugins` namespace. */
export const PLUGINS_ZH: Readonly<Record<string, string>> = Object.freeze({
  'Discover': '发现',
  'Loaded': '已加载',
  'Mayfly': 'Mayfly',
  'Mayfly Market': 'Mayfly 市场',
  'Native DSH Markets': '原生 DSH 市场',
  'Switch to Discover with [ to add one.': '按 [ 切换到“发现”添加插件。',
  'This bundle cannot be toggled': '此插件包不支持启用或禁用切换',
  'No child plugins declared by this bundle': '此插件包未声明子插件条目',
  'No version incompatibility or exemption on this plugin': '此插件没有版本不兼容或豁免记录',
  'Disabled': '已禁用',
  'Enabled': '已启用',
  'Active': '运行中',
  'Failed': '失败',
  'Conditional': '条件启用',
  'Idle': '空闲',
  'active': '运行中',
  'disabled': '已禁用',
  'enabled': '已启用',
  'failed': '失败',
  'conditional': '条件启用',
  'loading': '加载中',
  'idle': '空闲',
  'ready': '就绪',
  'cached': '缓存',
  'cached · {count}': '缓存 · {count}',
  'default': '默认',
  'custom': '自定义',
  'host': '宿主',
  'preset': '预设',
  'Child plugins': '子插件',
  'Exemption': '版本豁免',
  'Incompatible with DSH {runtime} ({requirements}); press v to grant a version exemption': '与当前 DSH {runtime} 不兼容（{requirements}）；按 v 授予版本豁免',
  'Exempted on DSH {runtime} (press v to revoke)': '已在 DSH {runtime} 豁免版本检查（按 v 撤销）',
  'Loading documentation...': '正在加载文档…',
  'Plugin': '插件',
  'Labels': '标签',
  'Runtime entries': '运行时条目',
  'no runtime plugins reported': '未报告任何运行时插件',
  'Host composition is read-only': '宿主插件编排为只读',
  'Host runtime': '宿主运行时',
  'Agent preset': '代理预设',
  'Module': '模块',
  'Entry ID': '条目 ID',
  'Condition': '启用条件',
  'Already using the default Mayfly Market URL': '当前已使用默认 Mayfly 市场地址',
  'Mayfly Market cannot be deleted; press d to reset to default': '不能删除 Mayfly 市场；按 d 可恢复默认地址',
  'Select Mayfly Market to reset its URL': '请选中 Mayfly 市场以重置地址',
  'Native plugin market service is not mounted on this Host': '当前宿主未挂载原生插件市场服务',
  'Native plugin market service is not mounted on this Host; showing Mayfly Market only.': '当前宿主未挂载原生插件市场服务；仅显示 Mayfly 市场。',
  'Mayfly schemaVersion 1': 'Mayfly schemaVersion 1',
  'DSH format 1': 'DSH format 1',
  'Official Mayfly plugin index with automatic jsDelivr mirror fallback when set to default.': '官方 Mayfly 插件索引，默认地址自动启用 jsDelivr 镜像回退。',
  'Configured native DSH plugin market index source.': '已配置的原生 DSH 插件市场索引源。',
  'Plugins': '插件数',
  'This child plugin is read-only': '此子插件为只读状态',
  'Manage market sources': '管理市场源',
  'sources': '市场源',
  'install spec': '按规格安装',
  'enable/disable': '启用/禁用',
  'child plugins': '子插件',
  'version exemption': '版本豁免',
  'Grant version exemption for this incompatible plugin?': '是否为此不兼容插件授予版本豁免？',
  'Running an incompatible plugin on this DSH version may cause runtime errors or data loss.': '在当前 DSH 版本强制运行不兼容插件可能导致报错或数据损坏。',
  'Exempt': '豁免',
  'edit Mayfly URL': '编辑 Mayfly 地址',
  'reset default': '恢复默认',
  'add native index': '添加原生源',
  'remove source': '移除市场源',
  'Remove this native market index source?': '确定移除此原生插件市场索引源？',
  'Edit Mayfly Market URL': '编辑 Mayfly 市场地址',
  'Leave empty to use the official index with jsDelivr fallback.': '留空以使用带 jsDelivr 镜像回退的官方默认索引。',
  'Mayfly Market index URL': 'Mayfly 市场索引地址',
  'Save': '保存',
  'Add native DSH market index': '添加原生 DSH 市场索引',
  'Enter an http(s) URL serving a DSH format-1 plugin market index.': '输入提供 DSH format-1 格式索引的 http(s) 地址。',
  'Native index URL': '原生索引地址',
  'Add': '添加',
  'Install plugin from spec': '按包规格安装插件',
  'Enter an npm package spec or github:owner/repo#ref target.': '输入 npm 包规格（如 @scope/pkg@1.0.0）或 github:owner/repo#ref。',
  'Package spec': '包规格',
  'Install': '安装',
  'Child plugins · {name}': '子插件 · {name}',
  'toggle enabled': '切换启用',
  'No child plugins': '无子插件',
  'No market sources': '无市场源',
  'No source selected': '未选中市场源',
  'No child plugin selected': '未选中子插件',
  'Cancel': '取消',
  'Installing {name}...': '正在安装 {name}…',
  'Applying {name}...': '正在应用 {name}…',
  'Cancelling installation of {name}...': '正在取消安装 {name}…',
  'Registry attempt {index}/{total}': '仓库尝试 {index}/{total}',
  'Runtime plugin inventory is not mounted on this Host': '当前宿主未挂载运行时插件清单服务',
  'Enter a valid http:// or https:// index URL': '请输入有效的 http:// 或 https:// 索引地址',
  'Mayfly Market uses schemaVersion 1 and is already active; edit it with e instead': 'Mayfly 市场使用 schemaVersion 1 且已启用；请按 e 编辑其地址',
  'Settings service is unavailable or read-only on this Host': '当前宿主的设置服务不可用或为只读',
  'Mayfly Market URL updated': '已更新 Mayfly 市场地址',
  'Mayfly Market URL reset to default': '已恢复默认 Mayfly 市场地址',
  'Market source already configured: {url}': '市场源已存在：{url}',
  'Added market source: {url}': '已添加市场源：{url}',
  'Removed market source: {url}': '已移除市场源：{url}',
  'Enter a package spec to install': '请输入要安装的包规格',
  'installation status unknown after reconnect; refreshed installed plugins': '重连后安装状态未知；已刷新已安装插件列表',
  'cancelling installation...': '正在取消安装…',
  'installation already finished before cancellation': '取消前安装已结束',
  'enabled "{name}"': '已启用“{name}”',
  'disabled "{name}"': '已禁用“{name}”',
  'updated "{name}"; restart Mayfly and start a new session to apply': '已更新“{name}”；重启 Mayfly 并新建会话后生效',
  'version exemption granted; restart Mayfly and start a new session to apply': '已授予版本豁免；重启 Mayfly 并新建会话后生效',
  'version exemption granted': '已授予版本豁免',
  'version exemption revoked; restart Mayfly and start a new session to apply': '已撤销版本豁免；重启 Mayfly 并新建会话后生效',
  'version exemption revoked': '已撤销版本豁免',
  'no installable version is listed in the marketplace index': '插件市场索引中未列出可安装版本',
  '{mayfly} Mayfly · {native} native': '{mayfly} 个 Mayfly · {native} 个原生',
})

/** Full `mayfly.plugins` dictionary with identical `en` and `zh` key sets. */
export const PLUGINS_LOCALE: MayflyLocaleCatalog = Object.freeze({
  en: Object.freeze(Object.fromEntries(Object.keys(PLUGINS_ZH).map(key => [key, key]))),
  zh: PLUGINS_ZH,
})

/** Mount both the shared interaction catalog and the self-contained `mayfly.plugins` catalog. */
export function mountPluginLocale(ctx: Context): void {
  mountInteractionLocale(ctx)
  const existing = ctx.get('mayflyLocale')
  if (existing !== undefined) {
    ctx.effect(() => existing.register('mayfly.plugins', PLUGINS_LOCALE))
  }
  ctx.inject(['mayflyLocale'], (localeCtx) => {
    localeCtx.effect(() => localeCtx.mayflyLocale.register('mayfly.plugins', PLUGINS_LOCALE))
  })
}

/** Resolve keys registered in `mayfly.plugins`, falling back to `interaction` for shared catalog entries. */
export function pluginTranslator(ctx: Context): MayflyTranslate {
  const plugins = memoizedLocaleTranslator(ctx, 'mayfly.plugins').translate
  const interaction = interactionTranslator(ctx)
  return (key, values) => (Object.hasOwn(PLUGINS_ZH, key) ? plugins(key, values) : interaction(key, values))
}

/** A failure kept to one short line: the head says what failed, the tail how the profile was left. */
export function shortenDiagnostic(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length > 150 ? `${flat.slice(0, 110)}… ${flat.slice(-30)}` : flat
}

/** The manager's refusal in words. Its diagnostic is shown verbatim when it has one. */
export function managementText(error: ManagementError | undefined): string {
  if (error === undefined) return 'the native plugin manager refused the change'
  switch (error.code) {
    case 'incompatible-version':
      return `incompatible with this DSH: ${(error.incompatible ?? []).map(item => `${item.name}@${item.version}`).join(', ')}`
    case 'management-required': return 'the plugin manager protects this bundle'
    case 'unaddressable': return 'the plugin manager cannot address this bundle'
    case 'not-removable': return 'this bundle is not removable'
    case 'not-bundle': return 'this package declares no bundle patch'
    case 'already-installed': return 'this package is already installed'
    case 'stop-profile': return 'restart Mayfly before removing this running bundle'
    case 'bundle-in-use': return 'this bundle is still in use'
    case 'stale-approval': return 'a saved build approval is out of date'
    case 'invalid-spec': return 'the package spec is invalid'
    case 'ambiguous-install': return 'the installation added more than one package'
    case 'unknown-plugin': return 'the plugin is no longer installed'
    case 'unsupported-platform': return 'this bundle does not support the Host platform'
    case 'unexpected-package': return 'the installation produced an unexpected package'
    case 'operation-error': return error.diagnostic === undefined || error.diagnostic === '' ? 'the package operation failed' : error.diagnostic
  }
}

/** A failed native change as one short line, including any build scripts the manager is waiting on. */
export function failureText(result: ChangeResult): string {
  const pending = result.pendingBuilds === undefined || result.pendingBuilds.length === 0
    ? ''
    : ` — pending builds: ${result.pendingBuilds.join(', ')}`
  const diagnostic = managementText(result.error)
  const output = result.packageResult?.output.trim()
  const detail = result.error?.code === 'operation-error' && output !== undefined && output !== '' ? output : diagnostic
  return `${detail}${pending}`
}
