/** Native account expiry and sign-in-required notices follow attached Host and mount lifetimes. @module */
import { afterEach, describe, expect, it } from 'vitest'
import { REMOTE_ACCOUNT_NOTICES } from '../../src/app/features/account.ts'
import { accountFixture } from './account-feature-fixture.ts'

const fixtures: Awaited<ReturnType<typeof accountFixture>>[] = []
afterEach(async () => { for (const fixture of fixtures.splice(0).reverse()) await fixture.cleanup() })
async function fixture() {
  const f = await accountFixture()
  fixtures.push(f)
  return f
}

describe('RemoteAccountController native account notices', () => {
  it.each(Object.entries(REMOTE_ACCOUNT_NOTICES))('shows %s as a warning notice', async (event, text) => {
    const f = await fixture()
    f.emitRemote(event)
    expect(f.notice.set).toHaveBeenCalledExactlyOnceWith(text, 'warning')
  })

  it('subscribes each attached Host once across topology changes', async () => {
    const f = await fixture()
    for (const listener of f.topologyListeners) listener()
    expect(f.remote.$on).toHaveBeenCalledTimes(Object.keys(REMOTE_ACCOUNT_NOTICES).length)
    f.emitRemote('deepseek-account/session-expired')
    expect(f.notice.set).toHaveBeenCalledOnce()
  })

  it('unsubscribes a detached Host and ignores a late event it already delivered', async () => {
    const f = await fixture()
    const listeners = [...f.remoteListeners.get('deepseek-account/session-expired')!]
    f.detach()
    for (const event of Object.keys(REMOTE_ACCOUNT_NOTICES)) expect(f.remoteListeners.get(event)?.size).toBe(0)
    for (const listener of listeners) listener()
    expect(f.notice.set).not.toHaveBeenCalled()
  })

  it('stops every listener on dispose, ignores late events, and tolerates a second dispose', async () => {
    const f = await fixture()
    const listeners = [...f.remoteListeners.get('deepseek-account/model-sign-in-required')!]
    f.accounts.dispose()
    for (const event of Object.keys(REMOTE_ACCOUNT_NOTICES)) expect(f.remoteListeners.get(event)?.size).toBe(0)
    for (const listener of listeners) listener()
    for (const listener of f.topologyListeners) listener()
    f.accounts.dispose()
    expect(f.notice.set).not.toHaveBeenCalled()
    expect(f.remote.$on).toHaveBeenCalledTimes(Object.keys(REMOTE_ACCOUNT_NOTICES).length)
  })
})
