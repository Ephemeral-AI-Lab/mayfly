/** Environment-authenticated independent terminal entry and redacted CLI diagnostics. @module */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from '@deepseek-ai/cordis'
import { mayflyVersion } from './app/features/version.ts'

type HeadlessOutputFormat = 'text' | 'jsonl'
type HeadlessQuestionsMode = 'recommended' | 'fail'

const HELP = `Mayfly independent terminal UI

Usage: mayfly [options] [task ...]

Options:
  --host <url>                  Use a non-secret HTTP(S) Host URL; its token still comes from MAYFLY_DSH_STARTUP_URL
  --resume <id>                 Resume a Host Session (alias: --session <id>)
  --cwd <path>                  Working directory for a newly created Host Session
  -p, --print, --headless       Run one prompt in non-TTY headless mode and exit
  --preset <id>                 Select an agent preset for headless execution
  --output-format <text|jsonl>  Headless output format (default: text)
  --permission-mode <preset>    Apply a native permission preset before prompting in headless mode
  --auto-approve                Automatically approve tool approval requests in headless mode
  --team                        Enable Agent Teams multi-agent mode for the headless session
  --swarm                       Enable Cloud Swarm shared-board multi-agent mode for the headless session
  --questions <mode>            Handle ask_user_question in headless mode: recommended or fail (default: fail)
  --timeout <ms>                Positive integer turn timeout in milliseconds (default: 300000)
  -V, --version                 Print the Mayfly version
  -h, --help                    Show this help

Environment:
  MAYFLY_DSH_STARTUP_URL  Authenticated dsh Host startup URL (required)
  MAYFLY_SESSION_ID       Session to resume when --resume/--session is absent
  MAYFLY_CWD              Working directory when --cwd is absent
  MAYFLY_TASK             Task to submit when no positional task is supplied

Start dsh separately with the mayfly-host profile. Mayfly neither starts nor stops the Host.
Tokens and cookies are accepted only through the environment, never through arguments.
`

interface CliOptions {
  readonly action: 'help' | 'run' | 'version'
  readonly host?: string
  readonly sessionId?: string
  readonly cwd?: string
  readonly task?: string
  readonly headless?: boolean
  readonly preset?: string
  readonly outputFormat?: HeadlessOutputFormat
  readonly permissionMode?: string
  readonly autoApprove?: boolean
  readonly team?: boolean
  readonly swarm?: boolean
  readonly questions?: HeadlessQuestionsMode
  readonly timeoutMs?: number
}

function credentialArgument(value: string): boolean {
  return /^--(?:token|cookie)(?:=|$)/iu.test(value)
    || /[?&](?:token|cookie)=/iu.test(value)
    || /(?:^|\s)(?:token|cookie)=/iu.test(value)
    || /(?:cookie|authorization)\s*:/iu.test(value)
    || /:\/\/[^/\s:@]+:[^/\s@]+@/u.test(value)
}

function optionValue(argv: readonly string[], index: number, name: string): { readonly value: string, readonly next: number } {
  const argument = argv[index]!
  if (argument.startsWith(`${name}=`)) {
    const value = argument.slice(name.length + 1)
    if (value.trim() === '') throw new Error(`${name} requires a value`)
    return { value, next: index }
  }
  const value = argv[index + 1]
  if (value === undefined || value.trim() === '' || value.startsWith('-')) throw new Error(`${name} requires a value`)
  return { value, next: index + 1 }
}

function parseArgv(argv: readonly string[]): CliOptions {
  if (argv.some(credentialArgument)) {
    throw new Error('Credentials are not accepted as arguments; put the authenticated Host URL in MAYFLY_DSH_STARTUP_URL')
  }
  let host: string | undefined
  let sessionId: string | undefined
  let cwd: string | undefined
  let headless = false
  let preset: string | undefined
  let outputFormat: HeadlessOutputFormat | undefined
  let permissionMode: string | undefined
  let autoApprove = false
  let team = false
  let swarm = false
  let questions: HeadlessQuestionsMode | undefined
  let timeoutMs: number | undefined
  const task: string[] = []
  let positional = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!
    if (positional) {
      task.push(argument)
      continue
    }
    if (argument === '--') {
      positional = true
      continue
    }
    if (argument === '-V' || argument === '--version') return { action: 'version' }
    if (argument === '-h' || argument === '--help') return { action: 'help' }
    if (argument === '--headless' || argument === '-p' || argument === '--print') {
      headless = true
      continue
    }
    if (argument === '--auto-approve') {
      autoApprove = true
      continue
    }
    if (argument === '--team') {
      team = true
      continue
    }
    if (argument === '--swarm') {
      swarm = true
      continue
    }
    if (argument === '--host' || argument.startsWith('--host=')) {
      const option = optionValue(argv, index, '--host')
      host = option.value
      index = option.next
      continue
    }
    if (argument === '--resume' || argument.startsWith('--resume=') || argument === '--session' || argument.startsWith('--session=')) {
      const name = argument.startsWith('--session') ? '--session' : '--resume'
      const option = optionValue(argv, index, name)
      sessionId = option.value
      index = option.next
      continue
    }
    if (argument === '--cwd' || argument.startsWith('--cwd=')) {
      const option = optionValue(argv, index, '--cwd')
      cwd = option.value
      index = option.next
      continue
    }
    if (argument === '--preset' || argument.startsWith('--preset=')) {
      const option = optionValue(argv, index, '--preset')
      preset = option.value
      index = option.next
      continue
    }
    if (argument === '--output-format' || argument.startsWith('--output-format=')) {
      const option = optionValue(argv, index, '--output-format')
      if (option.value !== 'text' && option.value !== 'jsonl') {
        throw new Error('--output-format must be "text" or "jsonl"')
      }
      outputFormat = option.value
      index = option.next
      continue
    }
    if (argument === '--permission-mode' || argument.startsWith('--permission-mode=')) {
      const option = optionValue(argv, index, '--permission-mode')
      permissionMode = option.value
      index = option.next
      continue
    }
    if (argument === '--questions' || argument.startsWith('--questions=')) {
      const option = optionValue(argv, index, '--questions')
      if (option.value !== 'recommended' && option.value !== 'fail') {
        throw new Error('--questions must be "recommended" or "fail"')
      }
      questions = option.value
      index = option.next
      continue
    }
    if (argument === '--timeout' || argument.startsWith('--timeout=')) {
      const option = optionValue(argv, index, '--timeout')
      const parsed = Number(option.value)
      if (!/^\d+$/u.test(option.value) || !Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error('--timeout must be a positive integer in milliseconds')
      }
      timeoutMs = parsed
      index = option.next
      continue
    }
    if (argument.startsWith('-')) throw new Error('Unknown option; run mayfly --help')
    task.push(argument)
  }
  if (team && swarm) {
    throw new Error('--team and --swarm cannot be combined')
  }
  return {
    action: 'run',
    ...(host === undefined ? {} : { host }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(task.length === 0 ? {} : { task: task.join(' ') }),
    ...(headless ? { headless } : {}),
    ...(preset === undefined ? {} : { preset }),
    ...(outputFormat === undefined ? {} : { outputFormat }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(autoApprove ? { autoApprove } : {}),
    ...(team ? { team } : {}),
    ...(swarm ? { swarm } : {}),
    ...(questions === undefined ? {} : { questions }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
}

/** Refuse invalid or credential-bearing terminal arguments before local server startup. */
export function validateArguments(argv: readonly string[]): void { parseArgv(argv) }

function hostOrigin(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('--host must be a non-secret HTTP(S) URL without credentials, query, or fragment')
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('--host must be a non-secret HTTP(S) URL without credentials, query, or fragment')
  }
  return url
}

function startupUrl(host: string | undefined): string {
  const raw = process.env.MAYFLY_DSH_STARTUP_URL
  if (raw === undefined || raw === '') {
    throw new Error('MAYFLY_DSH_STARTUP_URL is required; start dsh with the mayfly-host profile and set its authenticated startup URL')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('MAYFLY_DSH_STARTUP_URL must be an HTTP(S) URL with exactly one non-empty token')
  }
  const tokens = url.searchParams.getAll('token')
  const token = tokens[0] ?? ''
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || tokens.length !== 1 || token === '') {
    throw new Error('MAYFLY_DSH_STARTUP_URL must be an HTTP(S) URL with exactly one non-empty token')
  }
  if (host === undefined) return url.href
  const selected = hostOrigin(host)
  selected.searchParams.set('token', token)
  return selected.href
}

function version(): string {
  const value = mayflyVersion()
  if (value === '') throw new Error('The Mayfly package has no version; reinstall @ephemeral-ai/mayfly-cli')
  return value
}

/** Redact startup credentials and credential-shaped fields from ordinary-terminal diagnostics. */
export function sanitized(error: unknown, localStartupUrl?: string): string {
  let message = error instanceof Error ? error.message : String(error)
  const secrets = new Set<string>()
  const startup = localStartupUrl ?? process.env.MAYFLY_DSH_STARTUP_URL
  if (startup !== undefined && startup !== '') {
    secrets.add(startup)
    try {
      const url = new URL(startup)
      secrets.add(url.href)
      const token = url.searchParams.get('token')
      if (token !== null && token !== '') {
        secrets.add(token)
        secrets.add(encodeURIComponent(token))
      }
    } catch {
      // The parser reports an invalid startup URL without echoing it.
    }
  }
  for (const secret of [...secrets].filter(value => value !== '').sort((left, right) => right.length - left.length)) {
    message = message.replaceAll(secret, '<redacted>')
  }
  return message
    .replaceAll(/([?&](?:token|cookie)=)[^&\s]+/giu, '$1<redacted>')
    .replaceAll(/((?:cookie|authorization)\s*:\s*)[^\r\n]+/giu, '$1<redacted>')
}

/** Input stream abstraction for reading piped headless tasks without requiring a TTY. */
export type HeadlessInputStream = AsyncIterable<Uint8Array | string> & { readonly isTTY?: boolean }

async function readPipedStdin(stream: HeadlessInputStream): Promise<string | undefined> {
  if (stream.isTTY === true) return undefined
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text === '' ? undefined : text
}

/** How a caller of the bin starts the TUI or headless mode beyond its command line. */
export interface MayflyRunOptions {
  /** An authenticated startup URL of a Host this process launched; it replaces `MAYFLY_DSH_STARTUP_URL`. */
  readonly localStartupUrl?: string
  /** Cordis entries a source composition adds to the TUI's tree. */
  readonly plugins?: readonly Plugin[]
  /** Optional stdin override used by headless tests or embeddings. */
  readonly stdin?: HeadlessInputStream
  /** Optional stdout writer override used by headless tests or embeddings. */
  readonly stdout?: (chunk: string) => void
}

/** Execute the independent Frontend using environment credentials and Remote-only command-line options. */
export async function main(argv = process.argv.slice(2), { localStartupUrl, plugins, stdin, stdout }: MayflyRunOptions = {}): Promise<void> {
  const options = parseArgv(argv)
  if (options.action === 'help') {
    process.stdout.write(HELP)
    return
  }
  if (options.action === 'version') {
    process.stdout.write(`mayfly ${version()}\n`)
    return
  }
  if (options.headless !== true && (options.preset !== undefined || options.outputFormat !== undefined
    || options.permissionMode !== undefined || options.autoApprove === true || options.team === true
    || options.swarm === true || options.questions !== undefined || options.timeoutMs !== undefined)) {
    throw new Error('Headless flags (--preset, --output-format, --permission-mode, --auto-approve, --team, --swarm, --questions, --timeout) require --headless, -p, or --print')
  }
  const sessionId = options.sessionId ?? process.env.MAYFLY_SESSION_ID
  const cwd = options.cwd ?? process.env.MAYFLY_CWD
  const authenticatedUrl = localStartupUrl ?? startupUrl(options.host)
  if (options.headless !== true) {
    const task = options.task ?? process.env.MAYFLY_TASK
    const { runRemoteFrontend } = await import('./app/runtime.ts')
    await runRemoteFrontend({
      startupUrl: authenticatedUrl,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(task === undefined ? {} : { task }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(plugins === undefined ? {} : { plugins }),
    })
    return
  }
  const positionalTask = options.task !== undefined && options.task.trim() !== '' ? options.task : undefined
  const envTask = process.env.MAYFLY_TASK !== undefined && process.env.MAYFLY_TASK.trim() !== '' ? process.env.MAYFLY_TASK : undefined
  const headlessTask = positionalTask ?? envTask ?? await readPipedStdin(stdin ?? process.stdin)
  if (headlessTask === undefined) {
    throw new Error('Headless mode requires a task from arguments, MAYFLY_TASK, or piped stdin')
  }
  const { runHeadless } = await import('./headless/runner.ts')
  await runHeadless({
    startupUrl: authenticatedUrl,
    task: headlessTask,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(options.preset === undefined ? {} : { preset: options.preset }),
    ...(options.outputFormat === undefined ? {} : { outputFormat: options.outputFormat }),
    ...(options.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
    ...(options.autoApprove === true ? { autoApprove: true } : {}),
    ...(options.team === true ? { team: true } : {}),
    ...(options.swarm === true ? { swarm: true } : {}),
    ...(options.questions === undefined ? {} : { questions: options.questions }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(stdout === undefined ? {} : { stdout }),
  })
}

/** Run the bin and report a sanitized ordinary-terminal failure without terminating the Host. */
export async function run(argv = process.argv.slice(2), options: MayflyRunOptions = {}): Promise<void> {
  try {
    await main(argv, options)
  } catch (error: unknown) {
    process.stderr.write(`mayfly: ${sanitized(error, options.localStartupUrl)}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  await run()
}
