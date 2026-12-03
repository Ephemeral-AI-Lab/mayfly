# `@ephemeral-ai/mayfly`

English | [中文](README.zh.md)

The independent Mayfly TUI. It attaches to a native DeepSeek Harness Host
carrying `@ephemeral-ai/mayfly-host` through the official HTTP/WebSocket Client
and detaches on exit; Host Sessions and running work stay owned by Harness. The
global `@ephemeral-ai/mayfly-cli` launcher starts it. The package has no
installable dsh bundle, Host plugin entry, composition patch, or preset payload.

Its public surface is the root (the application and `runRemoteFrontend`),
`./client` (the official Client layer), and `./bin` (the `mayfly` entry).

For this development branch, use the checkout's verified build:

```sh
DSH_BIN=/path/to/dsh PROFILE=mayfly-split-accept script/install-dev.sh
/path/to/dsh --profile mayfly-split-accept
# In another terminal, copy the authenticated URL printed by the Host:
MAYFLY_DSH_STARTUP_URL='<Host URL>' script/mayfly-tui.sh
```

The Host needs official Harness `0.2.3-alpha.3`. Install model credentials on
the Host. Rebuild the checkout after source changes.

Harness `0.2.3-alpha.3` has declaration errors when TypeScript checks installed
libraries with `skipLibCheck: false`. TypeScript consumers of `./client` can
set `skipLibCheck: true` while using this pinned Harness release.

TUI plugins contribute renderer-neutral nodes through `mayflyPanes`,
`mayflyStatus`, `mayflyOverlays`, and `mayflyEditorExtensions` in the TUI's own
Cordis tree. A source composition adds them to the ordinary startup:

```ts
import { run } from '@ephemeral-ai/mayfly/bin'
import * as myPlugin from './my-plugin.ts'

await run(process.argv.slice(2), { plugins: [myPlugin] })
```

Host plugins use native dsh services in the Host process. TUI plugins accept
readonly facts and structured actions; they never retain a native Agent or
Session.

End-to-end validation drives the built Host and independent TUI over real
HTTP/WebSocket transport and PTY scenarios; see
[split E2E validation](../../docs/split-e2e-validation.md).
