// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { useAuthStore } from '@mochi/web'
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { frameShim } from './test/frame-shim'
import { usePermissionRequest } from './use-permission-request'

// <Trans> needs an active i18n; an empty catalog renders the source message.
i18n.loadAndActivate({ locale: 'en', messages: {} })

// Mock fetch globally
const mockFetch = vi.fn()
globalThis.fetch = mockFetch

// Permission names and levels are owned by core and resolved via
// /menu/-/permissions/name; app display names via /menu/-/permissions/application.
// The dialog fires both lookups as soon as a request arrives, then issues the
// grant request on Allow. Route all three by URL so tests can assert each.
const NAMES: Record<string, { name: string; restricted?: boolean }> = {
  'accounts/read': { name: 'Read connected accounts' },
  'groups/write': { name: 'Change groups' },
  'users/read': { name: 'Read user data', restricted: true },
  'url:api.github.com': { name: 'Access api.github.com' },
  microphone: { name: 'Use the microphone' },
}

const APPS: Record<string, string> = {
  feeds: 'Feeds',
  wikis: 'Wikis',
  chat: 'Chat',
  // A production install is keyed by its entity id, not a readable path.
  '12254aHfG39Lqrizh': 'Repositories',
}

// A code the server does not know is refused, as menu.star refuses one that
// names nothing real.
function nameResponse(opts: { body?: string } | undefined) {
  const code = new URLSearchParams(opts?.body ?? '').get('permission') ?? ''
  const entry = NAMES[code]
  if (!entry) {
    return {
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: 'Not found' }),
    }
  }
  return {
    ok: true,
    json: async () => ({
      data: { name: entry.name, restricted: !!entry.restricted },
    }),
  }
}

function nameResponseData(opts: { body?: string } | undefined) {
  const code = new URLSearchParams(opts?.body ?? '').get('permission') ?? ''
  const entry = NAMES[code]
  return { name: entry?.name ?? code, restricted: !!entry?.restricted }
}

function applicationResponse(opts: { body?: string } | undefined) {
  const id = new URLSearchParams(opts?.body ?? '').get('app') ?? ''
  const name = APPS[id]
  if (!name) return { ok: false, json: async () => ({ error: 'Not found' }) }
  return { ok: true, json: async () => ({ data: { name } }) }
}

// Default routing: name lookups resolve to the catalog name, grant succeeds.
// Individual tests override grant behaviour by re-implementing the router.
function defaultRouter(
  grant: () => unknown = () => ({
    ok: true,
    json: async () => ({ data: { status: 'granted' } }),
  })
) {
  return (url: string, opts?: { body?: string }) => {
    if (typeof url === 'string' && url.endsWith('/permissions/name')) {
      return Promise.resolve(nameResponse(opts))
    }
    if (typeof url === 'string' && url.endsWith('/permissions/application')) {
      return Promise.resolve(applicationResponse(opts))
    }
    return Promise.resolve(grant())
  }
}

// The dialog reads the menu token from useAuthStore (getMenuToken).
// The shell hosts exactly one app iframe (#app-frame) and exposes its
// server-resolved id as window.__mochi_shell.appId — the dialog derives the app
// from those, never the self-asserted data.app, so the tests set both up.
// The dialog spaces consecutive requests apart and remembers denials, both
// against Date.now(). Offsetting the real clock rather than freezing it lets a
// test jump past those windows while waitFor's own timeout accounting still
// advances - a frozen clock would hang a failing waitFor instead of failing it.
let clockOffset = 0
function advance(milliseconds: number) {
  clockOffset += milliseconds
}

let appFrame: HTMLIFrameElement
beforeEach(() => {
  useAuthStore.setState({ token: 'test-token' })
  mockFetch.mockReset()
  mockFetch.mockImplementation(defaultRouter())
  clockOffset = 0
  const realNow = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset)
  appFrame = document.createElement('iframe')
  appFrame.id = 'app-frame'
  document.body.appendChild(appFrame)
})

afterEach(() => {
  vi.mocked(Date.now).mockRestore()
  appFrame.remove()
  delete (window as unknown as { __mochi_shell?: unknown }).__mochi_shell
})

// Test wrapper that renders the hook's dialog
function TestComponent() {
  const { dialog } = usePermissionRequest()
  return (
    <I18nProvider i18n={i18n}>
      <div>{dialog}</div>
    </I18nProvider>
  )
}

function sendPermissionRequest(opts: {
  id: number
  app: string // the authoritative loaded app — set as __mochi_shell.appId
  permission: string
  // Self-asserted flag still sent by the iframe shim; the dialog must ignore
  // it and use the server-resolved level from the permissions/name lookup.
  restricted: boolean
  spoofApp?: string // an attacker-claimed data.app the dialog must ignore
}) {
  // The shell's server-resolved current app.
  ;(window as unknown as { __mochi_shell?: { appId?: string } }).__mochi_shell =
    {
      appId: opts.app,
    }
  // Requests must arrive from the loaded app iframe; spy on its postMessage so
  // tests can assert the permission-result sent back to it.
  const source = appFrame.contentWindow as WindowProxy
  const postMessage = vi
    .spyOn(source, 'postMessage')
    .mockImplementation(() => {})

  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'request-permission',
          id: opts.id,
          app: opts.spoofApp ?? opts.app, // self-asserted — must be ignored
          permission: opts.permission,
          restricted: opts.restricted,
        },
        source,
      })
    )
  })

  return { postMessage }
}

function grantCall() {
  return mockFetch.mock.calls.find(
    ([url]) => typeof url === 'string' && url.endsWith('/permissions/grant')
  )
}

// The dialog shows nothing until the server has named the permission, so a
// request that was refused and one still being looked up look the same on
// screen. Whether the lookup was made tells them apart.
function nameCall() {
  return mockFetch.mock.calls.find(
    ([url]) => typeof url === 'string' && url.endsWith('/permissions/name')
  )
}

// Holds the permission name lookup until the test answers it; everything else
// is routed as usual.
function holdNameLookup() {
  let settle: ((response: unknown) => void) | undefined
  const route = defaultRouter()
  mockFetch.mockImplementation((url: string, opts?: { body?: string }) => {
    if (typeof url === 'string' && url.endsWith('/permissions/name')) {
      return new Promise((resolve) => {
        settle = resolve
      })
    }
    return route(url, opts)
  })
  async function answer(response: unknown) {
    await waitFor(() => expect(settle).toBeDefined())
    await act(async () => {
      settle!(response)
    })
  }
  return {
    named: (name: string, restricted = false) =>
      answer({ ok: true, json: async () => ({ data: { name, restricted } }) }),
    // What menu.star answers a permission that names nothing real.
    refused: () =>
      answer({
        ok: false,
        status: 404,
        text: async () => JSON.stringify({ error: 'Not found' }),
      }),
  }
}

// Lets the lookups that did resolve render whatever they would.
async function settled() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

// Allow answers only once the dialog has been up for a second, on the real
// clock: the arming is a timer, which the Date.now offset does not move.
async function armedAllow() {
  await waitFor(
    () => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled()
    },
    { timeout: 3000 }
  )
  return screen.getByRole('button', { name: 'Allow' })
}

describe('usePermissionRequest', () => {
  it('shows no dialog initially', () => {
    render(<TestComponent />)
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
  })

  it('shows dialog with the resolved permission name on request-permission message', async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })

    await waitFor(() => {
      expect(screen.getByText('Permission request')).toBeInTheDocument()
    })
    expect(screen.getByText(/Feeds/)).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByText('Read connected accounts')).toBeInTheDocument()
    })
  })

  it('shows Allow and Deny buttons for standard permissions', async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })
  })

  it('shows Close button (no Allow) for restricted permissions', async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'users/read',
      restricted: true,
    })

    await waitFor(() => {
      // The dialog footer has our Close button; the dialog also has an X close button
      const closeButtons = screen.getAllByRole('button', { name: 'Close' })
      expect(closeButtons.length).toBeGreaterThanOrEqual(1)
      expect(
        screen.queryByRole('button', { name: 'Allow' })
      ).not.toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Deny' })
      ).not.toBeInTheDocument()
    })
    expect(screen.getByText(/must be enabled/)).toBeInTheDocument()
  })

  it('sends denied on Deny click and closes dialog', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    const mockSource = sendPermissionRequest({
      id: 42,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: 'Deny' }))

    expect(mockSource.postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 42, result: 'denied' },
      '*'
    )

    await waitFor(() => {
      expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    })
  })

  it('sends denied on Close click for restricted permissions', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    const mockSource = sendPermissionRequest({
      id: 7,
      app: 'feeds',
      permission: 'users/read',
      restricted: true,
    })

    await waitFor(() => {
      expect(
        screen.getAllByRole('button', { name: 'Close' }).length
      ).toBeGreaterThanOrEqual(1)
    })

    // Click the footer Close button (the one with data-slot="button", not the X close)
    const closeButtons = screen.getAllByRole('button', { name: 'Close' })
    const footerClose = closeButtons.find(
      (btn) => btn.getAttribute('data-slot') === 'button'
    )!
    await user.click(footerClose)

    expect(mockSource.postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 7, result: 'denied' },
      '*'
    )
  })

  it('calls grant API and sends granted on Allow click', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    const mockSource = sendPermissionRequest({
      id: 10,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })

    await user.click(await armedAllow())

    // Verify the grant API was called
    await waitFor(() => {
      expect(grantCall()).toBeTruthy()
    })

    const [url, opts] = grantCall()!
    expect(url).toBe('/menu/-/permissions/grant')
    expect(opts.method).toBe('POST')
    expect(opts.headers.Authorization).toBe('Bearer test-token')

    // Verify the body contains the right parameters
    const body = new URLSearchParams(opts.body)
    expect(body.get('app')).toBe('feeds')
    expect(body.get('permission')).toBe('accounts/read')

    // Verify it responded with granted
    expect(mockSource.postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 10, result: 'granted' },
      '*'
    )
  })

  it('sends denied when grant API fails', async () => {
    const user = userEvent.setup()
    mockFetch.mockImplementation(
      defaultRouter(() => ({
        ok: false,
        json: async () => ({
          error: 'Restricted permissions must be enabled in app settings',
        }),
      }))
    )

    render(<TestComponent />)

    const mockSource = sendPermissionRequest({
      id: 11,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })

    await user.click(await armedAllow())

    await waitFor(() => {
      expect(mockSource.postMessage).toHaveBeenCalledWith(
        { type: 'permission-result', id: 11, result: 'denied' },
        '*'
      )
    })
  })

  it('displays the resolved name for url: permissions', async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'wikis',
      permission: 'url:api.github.com',
      restricted: false,
    })

    await waitFor(() => {
      expect(screen.getByText('Access api.github.com')).toBeInTheDocument()
    })
  })

  it('shows the server-resolved display name, never the raw app id', async () => {
    render(<TestComponent />)

    // A production install: the shell's app id is an entity id.
    sendPermissionRequest({
      id: 1,
      app: '12254aHfG39Lqrizh',
      permission: 'groups/write',
      restricted: false,
    })

    await waitFor(() => {
      expect(screen.getByText(/Repositories/)).toBeInTheDocument()
    })
    expect(screen.queryByText(/12254aHfG39Lqrizh/)).not.toBeInTheDocument()
  })

  it('falls back to the raw app id when the name lookup fails', async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'unresolvable',
      permission: 'groups/write',
      restricted: false,
    })

    await waitFor(() => {
      expect(screen.getByText(/unresolvable/)).toBeInTheDocument()
    })
  })

  it('uses the server-resolved level, ignoring the message restricted flag', async () => {
    render(<TestComponent />)

    // The app claims its restricted permission is standard — once the server
    // answers, the dialog must still render the restricted variant.
    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'users/read',
      restricted: false,
    })

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: 'Allow' })
      ).not.toBeInTheDocument()
      expect(
        screen.getAllByRole('button', { name: 'Close' }).length
      ).toBeGreaterThanOrEqual(1)
    })
    expect(screen.getByText(/must be enabled/)).toBeInTheDocument()
  })

  it('ignores a spoofed data.app and uses the shell-verified app', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    // The loaded app is "feeds" but the message claims to be "wikis".
    sendPermissionRequest({
      id: 20,
      app: 'feeds',
      spoofApp: 'wikis',
      permission: 'accounts/read',
      restricted: false,
    })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
    // Dialog names the real loaded app, not the spoofed one.
    expect(screen.getByText(/Feeds/)).toBeInTheDocument()
    expect(screen.queryByText(/Wikis/)).not.toBeInTheDocument()

    await user.click(await armedAllow())
    await waitFor(() => {
      expect(grantCall()).toBeTruthy()
    })
    // Grant targets the shell-verified app, never the spoofed data.app.
    expect(new URLSearchParams(grantCall()![1].body).get('app')).toBe('feeds')
  })

  // Only the shell hands a request on (shell.js, frameRequest), and only one
  // asked on the channel of the page it loaded; one it hands on without a
  // way to answer is no request.
  it('ignores a request handed on without a way to answer', () => {
    render(<TestComponent />)
    ;(
      window as unknown as { __mochi_shell?: { appId?: string } }
    ).__mochi_shell = {
      appId: 'feeds',
    }
    act(() => {
      window.dispatchEvent(
        new CustomEvent('mochi-frame-request', {
          detail: {
            data: {
              type: 'request-permission',
              id: 99,
              permission: 'accounts/read',
            },
          },
        })
      )
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(nameCall()).toBeUndefined()
  })

  it('does not show a dialog when the shell app id is unavailable', () => {
    render(<TestComponent />)
    // No __mochi_shell.appId set — the dialog cannot identify the app.
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'request-permission',
            id: 100,
            app: 'feeds',
            permission: 'accounts/read',
            restricted: false,
          },
          source: appFrame.contentWindow as WindowProxy,
        })
      )
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(nameCall()).toBeUndefined()
  })

  // Asked on the frame's channel, a refusal answers at once, so the app's
  // promise settles rather than waiting out its own timeout.
  function sendOnChannel(data: Record<string, unknown>) {
    const reply = vi.fn()
    act(() => {
      window.dispatchEvent(
        new CustomEvent('mochi-frame-request', {
          detail: { data: { type: 'request-permission', ...data }, reply },
        })
      )
    })
    return reply
  }

  it('answers denied on the channel when the shell app id is unavailable', () => {
    render(<TestComponent />)
    const reply = sendOnChannel({ id: 101, permission: 'accounts/read' })
    expect(reply).toHaveBeenCalledWith({
      type: 'permission-result',
      id: 101,
      result: 'denied',
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(nameCall()).toBeUndefined()
  })

  it('answers denied on the channel for an over-long permission', () => {
    render(<TestComponent />)
    ;(
      window as unknown as { __mochi_shell?: { appId?: string } }
    ).__mochi_shell = { appId: 'feeds' }
    const reply = sendOnChannel({ id: 102, permission: 'x'.repeat(257) })
    expect(reply).toHaveBeenCalledWith({
      type: 'permission-result',
      id: 102,
      result: 'denied',
    })
    expect(nameCall()).toBeUndefined()
  })

  it('cannot answer a refused request that carries no id', () => {
    render(<TestComponent />)
    const reply = sendOnChannel({ permission: 'accounts/read' })
    expect(reply).not.toHaveBeenCalled()
  })
})

// Shell-driven consent: shell.js (same top window) asks for the user's grant
// before running a capability it hosts on an app's behalf — the microphone
// bridge. It fires a same-window CustomEvent and gets the result back the same
// way, and the granted app is always the shell's server-resolved current app.
describe('usePermissionRequest — shell-driven consent', () => {
  function collectShellResults() {
    const results: Array<{ id: string; result: string }> = []
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail
      results.push({ id: detail.id, result: detail.result })
    }
    window.addEventListener('mochi-shell-permission-result', handler)
    return {
      results,
      cleanup: () =>
        window.removeEventListener('mochi-shell-permission-result', handler),
    }
  }

  function dispatchShellRequest(id: string, permission: string) {
    act(() => {
      window.dispatchEvent(
        new CustomEvent('mochi-shell-permission-request', {
          detail: { id, permission },
        })
      )
    })
  }

  function setShellApp(appId: string) {
    ;(
      window as unknown as { __mochi_shell?: { appId?: string } }
    ).__mochi_shell = { appId }
  }

  it('shows the dialog for the shell-resolved app on a shell request', async () => {
    setShellApp('chat')
    render(<TestComponent />)

    dispatchShellRequest('mic-1', 'microphone')

    await waitFor(() => {
      expect(screen.getByText('Permission request')).toBeInTheDocument()
    })
    expect(screen.getByText(/Chat/)).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByText('Use the microphone')).toBeInTheDocument()
    })
  })

  it('grants the shell-resolved app and answers via CustomEvent on Allow', async () => {
    const user = userEvent.setup()
    setShellApp('chat')
    const sink = collectShellResults()
    render(<TestComponent />)

    dispatchShellRequest('mic-2', 'microphone')

    await user.click(await armedAllow())

    await waitFor(() => {
      expect(grantCall()).toBeTruthy()
    })
    const body = new URLSearchParams(grantCall()![1].body)
    expect(body.get('app')).toBe('chat')
    expect(body.get('permission')).toBe('microphone')

    await waitFor(() => {
      expect(sink.results).toContainEqual({ id: 'mic-2', result: 'granted' })
    })
    sink.cleanup()
  })

  it('answers denied via CustomEvent on Deny and never grants', async () => {
    const user = userEvent.setup()
    setShellApp('chat')
    const sink = collectShellResults()
    render(<TestComponent />)

    dispatchShellRequest('mic-3', 'microphone')

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Deny' }))

    await waitFor(() => {
      expect(sink.results).toContainEqual({ id: 'mic-3', result: 'denied' })
    })
    expect(grantCall()).toBeFalsy()
    sink.cleanup()
  })

  it('answers denied immediately when no shell app id is set', async () => {
    const sink = collectShellResults()
    render(<TestComponent />)

    dispatchShellRequest('mic-4', 'microphone')

    await waitFor(() => {
      expect(sink.results).toContainEqual({ id: 'mic-4', result: 'denied' })
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    sink.cleanup()
  })
})

// A non-string permission code would throw while rendering in the trusted tree
// and unmount the whole menu root; a postMessage must not reach that.
describe('usePermissionRequest rejects a malformed request', () => {
  // Bypasses sendPermissionRequest's typed signature: the point is the shapes
  // a hostile app can actually put on the wire.
  function sendRaw(data: Record<string, unknown>) {
    ;(
      window as unknown as { __mochi_shell?: { appId?: string } }
    ).__mochi_shell = {
      appId: 'feeds',
    }
    const source = appFrame.contentWindow as WindowProxy
    vi.spyOn(source, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'request-permission', app: 'feeds', ...data },
          source,
        })
      )
    })
  }

  const MALFORMED: [string, Record<string, unknown>][] = [
    ['an object permission', { id: 1, permission: {} }],
    ['an array permission', { id: 1, permission: ['accounts/read'] }],
    ['a null permission', { id: 1, permission: null }],
    ['a numeric permission', { id: 1, permission: 42 }],
    ['a missing permission', { id: 1 }],
    ['an empty permission', { id: 1, permission: '   ' }],
    ['an over-long permission', { id: 1, permission: 'x'.repeat(257) }],
    ['a string id', { id: 'one', permission: 'accounts/read' }],
    ['a missing id', { permission: 'accounts/read' }],
  ]

  it.each(MALFORMED)(
    'ignores %s and keeps the chrome mounted',
    async (_name, data) => {
      render(
        <div>
          <span data-testid='chrome'>chrome</span>
          <TestComponent />
        </div>
      )

      sendRaw(data)
      await waitFor(() => {
        expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
      })
      expect(nameCall()).toBeUndefined()

      // The real damage was never the missing dialog — it was everything ELSE
      // disappearing with it. Unfixed, the object cases threw during render and
      // this node went with the root.
      expect(screen.getByTestId('chrome')).toBeInTheDocument()
    }
  )

  it('still accepts a well-formed request', async () => {
    // Companion to the refusals: the guard rejects malformed shapes, not every
    // request, so the empty-dialog assertions above mean something.
    render(<TestComponent />)
    sendRaw({ id: 1, permission: 'accounts/read' })
    await waitFor(() => {
      expect(screen.getByText('Permission request')).toBeInTheDocument()
    })
  })

  it('trims a padded permission rather than looking it up with the padding', async () => {
    render(<TestComponent />)
    sendRaw({ id: 1, permission: '  accounts/read  ' })
    await waitFor(() => {
      expect(screen.getByText('Read connected accounts')).toBeInTheDocument()
    })
  })
})

// The boundary around the dialog never clears its own failed state — that is
// what keeps a render error from unmounting the whole menu root. So it has to
// be a FRESH boundary per request, or the first failure silently swallows every
// later consent request and the user's only way back is a reload.
describe('usePermissionRequest survives a dialog that fails to render', () => {
  // A non-string name from the server reaches {permissionName} and throws
  // during render — a real path to the failure rather than a stubbed component.
  let breakName: boolean
  beforeEach(() => {
    breakName = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockFetch.mockImplementation((url: string, opts?: { body?: string }) => {
      if (typeof url === 'string' && url.endsWith('/permissions/name')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: breakName
              ? { name: {}, restricted: false }
              : nameResponseData(opts),
          }),
        })
      }
      if (typeof url === 'string' && url.endsWith('/permissions/application')) {
        return Promise.resolve(applicationResponse(opts))
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ data: { status: 'granted' } }),
      })
    })
  })

  it('renders a later request after an earlier one threw', async () => {
    render(
      <div>
        <span data-testid='chrome'>chrome</span>
        <TestComponent />
      </div>
    )

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })

    // The dialog fails and disappears, but the chrome around it lives.
    await waitFor(() => {
      expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('chrome')).toBeInTheDocument()

    // A well-formed request afterwards must still be answerable. With a single
    // boundary shared across requests, this rendered nothing at all.
    breakName = false
    advance(1000)
    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })

    await waitFor(() => {
      expect(screen.getByText('Permission request')).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
  })

  it("replaces the previous request's permission name", async () => {
    // A guard, not a reproduction: the effect keyed on `pending` already clears
    // the name. It is here so that dropping that reset — leaving one request's
    // permission named in the dialog that grants the next — fails loudly.
    // The second request has to be one the dialog will admit, so it comes after
    // the first is answered and the inter-dialog gap has passed, from an app
    // the refusal did not cool down.
    breakName = false
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByText('Read connected accounts')).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: 'Deny' }))
    advance(1000)

    sendPermissionRequest({
      id: 2,
      app: 'wikis',
      permission: 'groups/write',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByText('Change groups')).toBeInTheDocument()
    })
    expect(
      screen.queryByText('Read connected accounts')
    ).not.toBeInTheDocument()
  })
})

// An app can post request-permission in a loop. Each message used to replace
// the dialog, and because the boundary is keyed on `sequence` every one was a
// fresh mount - so the footer geometry could change under a cursor already
// moving toward a button. The restricted footer is a single full-width Close;
// the standard one is Deny beside Allow, putting Allow under the right half of
// where Close was.
describe('usePermissionRequest refuses a request it should not show', () => {
  afterEach(() => {
    frameShim.enabled = true
  })

  it('shows no dialog for a request the app iframe posts to the window, off its channel', () => {
    frameShim.enabled = false
    render(<TestComponent />)
    sendPermissionRequest({
      id: 5,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    // THE POINT: a page the frame holds that the shell did not ask for has
    // no channel, and the window carries no grant request.
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(nameCall()).toBeUndefined()
  })

  it('ignores a second request while one is on screen, and answers it denied', async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'users/read',
      restricted: false,
    })
    await waitFor(() => {
      // Two match: the footer's Close and the dialog's own X.
      expect(
        screen.getAllByRole('button', { name: 'Close' }).length
      ).toBeGreaterThan(0)
    })

    // The swap: a standard permission arriving while the restricted dialog is
    // up would remount the footer as Deny/Allow under the same cursor.
    const { postMessage } = sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })

    expect(
      screen.queryByRole('button', { name: 'Allow' })
    ).not.toBeInTheDocument()
    expect(
      screen.getAllByRole('button', { name: 'Close' }).length
    ).toBeGreaterThan(0)
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 2, result: 'denied' },
      '*'
    )
  })

  it('will not open a new dialog in the instant after one closes', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Deny' }))

    // The second half of a double-click must not land on a button that was not
    // there for the first, so a different permission still waits out the gap.
    const { postMessage } = sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'groups/write',
      restricted: false,
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 2, result: 'denied' },
      '*'
    )
  })

  it('refuses the same app the same permission for a while after a denial', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Deny' }))

    // Past the inter-dialog gap, so the cooldown is the only thing refusing it.
    advance(1000)
    const { postMessage } = sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 2, result: 'denied' },
      '*'
    )
    expect(grantCall()).toBeUndefined()
  })

  it('lets the app ask again once the cooldown expires', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Deny' }))

    advance(61_000)
    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
  })

  // A url: code has as many spellings as the app cares to invent, so a
  // cooldown held per permission let a refused app ask again at once.
  it.each([
    ['another permission', 'groups/write'],
    ['another spelling of the same host', 'url:API.github.com'],
    ['another host', 'url:a1.github.com'],
  ])(
    'refuses the denied app %s during the cooldown',
    async (_name, permission) => {
      const user = userEvent.setup()
      render(<TestComponent />)

      sendPermissionRequest({
        id: 1,
        app: 'feeds',
        permission: 'url:api.github.com',
        restricted: false,
      })
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
      })
      await user.click(screen.getByRole('button', { name: 'Deny' }))
      advance(1000)

      const { postMessage } = sendPermissionRequest({
        id: 2,
        app: 'feeds',
        permission,
        restricted: false,
      })
      expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
      expect(postMessage).toHaveBeenCalledWith(
        { type: 'permission-result', id: 2, result: 'denied' },
        '*'
      )
    }
  )

  it('starts the cooldown on a Close of a restricted request', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'users/read',
      restricted: true,
    })
    await waitFor(() => {
      expect(screen.getByText(/must be enabled/)).toBeInTheDocument()
    })
    const footerClose = screen
      .getAllByRole('button', { name: 'Close' })
      .find((button) => button.getAttribute('data-slot') === 'button')!
    await user.click(footerClose)
    advance(1000)

    // A restricted code opens the Close-only dialog, so without this an app
    // could hold the shell behind one such modal after another.
    const { postMessage } = sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 2, result: 'denied' },
      '*'
    )
  })

  it('confines the cooldown to the app that was denied', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    advance(1000)

    // Another app is asking its own question.
    sendPermissionRequest({
      id: 2,
      app: 'wikis',
      permission: 'groups/write',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByText('Change groups')).toBeInTheDocument()
    })
  })

  it('doubles the cooldown on each further refusal', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    async function deny(id: number) {
      sendPermissionRequest({
        id,
        app: 'feeds',
        permission: 'accounts/read',
        restricted: false,
      })
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
      })
      await user.click(screen.getByRole('button', { name: 'Deny' }))
    }

    await deny(1)
    advance(61_000)
    await deny(2)

    // A minute after the second refusal is inside the two it now holds.
    advance(61_000)
    const { postMessage } = sendPermissionRequest({
      id: 3,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 3, result: 'denied' },
      '*'
    )

    advance(60_000)
    sendPermissionRequest({
      id: 4,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
  })

  it('starts the cooldown over once the app is granted something', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    advance(61_000)

    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'groups/write',
      restricted: false,
    })
    await user.click(await armedAllow())
    await waitFor(() => {
      expect(grantCall()).toBeTruthy()
    })
    await waitFor(() => {
      expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    })
    advance(1000)

    sendPermissionRequest({
      id: 3,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: 'Deny' }))

    // One refusal since the grant holds the first minute, not two.
    advance(61_000)
    sendPermissionRequest({
      id: 4,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
  })

  it('does not lock out a retry when the grant itself failed', async () => {
    const user = userEvent.setup()
    mockFetch.mockImplementation(
      defaultRouter(() => Promise.reject(new Error('network')))
    )
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    // The user said yes; the request died on the way to the server. That is our
    // failure, not their answer, so it must not spend the cooldown.
    await user.click(await armedAllow())
    await waitFor(() => {
      expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    })

    advance(1000)
    mockFetch.mockImplementation(defaultRouter())
    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
  })

  it('frees the slot when the dialog dies in render', async () => {
    // Without this the failed dialog holds the slot forever: it renders nothing,
    // so the user cannot dismiss it, and every later request is refused for the
    // rest of the session.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let breakName = true
    mockFetch.mockImplementation((url: string, opts?: { body?: string }) => {
      if (typeof url === 'string' && url.endsWith('/permissions/name')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: {
              name: breakName ? {} : 'Read connected accounts',
              restricted: false,
            },
          }),
        })
      }
      if (typeof url === 'string' && url.endsWith('/permissions/application')) {
        return Promise.resolve(applicationResponse(opts))
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ data: { status: 'granted' } }),
      })
    })
    render(<TestComponent />)

    const { postMessage } = sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    })
    // The app is told, rather than left waiting out its own timeout.
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        { type: 'permission-result', id: 1, result: 'denied' },
        '*'
      )
    })

    breakName = false
    advance(1000)
    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'groups/write',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
  })
})

// A pending dialog used to survive a cross-app navigation: shell.js tore down
// app A's frame and loaded app B, but nothing dismissed A's prompt. The grant
// was correctly attributed to A, yet the user saw a modal over app B's page —
// and a user who navigated away rather than grant it was asked again.
describe('usePermissionRequest dismisses on a cross-app navigation', () => {
  function navigated(app: string | null) {
    act(() => {
      window.dispatchEvent(
        new CustomEvent('mochi-shell-app-changed', { detail: { app } })
      )
    })
  }

  it('closes the dialog and answers denied when the loaded app changes', async () => {
    render(<TestComponent />)

    const { postMessage } = sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByText('Permission request')).toBeInTheDocument()
    })

    navigated(null) // shell.js nulls the id first, then loads the next app
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 1, result: 'denied' },
      '*'
    )
    expect(grantCall()).toBeUndefined()
  })

  // The app's own navigation closes its dialog: unrecorded, it opened a fresh
  // one as often as it liked, choosing each time when Allow armed.
  it('spends the denial cooldown, whoever closed the dialog', async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByText('Permission request')).toBeInTheDocument()
    })
    navigated(null)
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()

    // Past the inter-dialog gap, so the cooldown is the only thing refusing it.
    advance(1000)
    const { postMessage } = sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'permission-result', id: 2, result: 'denied' },
      '*'
    )

    // Its first step only: once it has passed, the app may ask again.
    advance(61_000)
    sendPermissionRequest({
      id: 3,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
  })

  it('is inert when no dialog is open', () => {
    render(<TestComponent />)
    navigated('wikis')
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
  })
})

// The app chooses the moment the dialog opens, centred where Allow will be, so
// a click it has the user making - a game, a "tap to continue" - must not land
// on Allow. Deny and Close answer at once.
describe('usePermissionRequest arms Allow only once the dialog is up', () => {
  it('holds Allow disabled at first while Deny answers', async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()

    await armedAllow()
  })

  it('grants nothing on a click that lands before Allow is armed', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    const { postMessage } = sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    const allow = await screen.findByRole('button', { name: 'Allow' })
    // The click the app timed to follow the dialog's opening.
    fireEvent.pointerDown(allow)
    fireEvent.click(allow, { detail: 1 })
    await user.click(allow)

    expect(grantCall()).toBeUndefined()
    expect(postMessage).not.toHaveBeenCalledWith(
      { type: 'permission-result', id: 1, result: 'granted' },
      '*'
    )
    expect(screen.getByText('Permission request')).toBeInTheDocument()

    // Nor does the press made while it was disarmed count once it is armed.
    await armedAllow()
    fireEvent.click(allow, { detail: 1 })
    expect(grantCall()).toBeUndefined()
  })

  it('ignores a pointer click whose press did not begin on Allow', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    const allow = await armedAllow()

    // Pressed elsewhere - before the dialog opened - and released on Allow.
    fireEvent.click(allow, { detail: 1 })
    expect(grantCall()).toBeUndefined()

    // A press that begins on Allow is the user's own.
    await user.click(allow)
    await waitFor(() => {
      expect(grantCall()).toBeTruthy()
    })
  })

  it('answers a key press on Allow once it is armed', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    const { postMessage } = sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    const allow = await armedAllow()
    allow.focus()
    await user.keyboard('{Enter}')

    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        { type: 'permission-result', id: 1, result: 'granted' },
        '*'
      )
    })
  })

  it('disarms Allow again for the next dialog', async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await user.click(await armedAllow())
    await waitFor(() => {
      expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    })

    advance(1000)
    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'groups/write',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()
  })
})

// The permission is whatever text the app sends, and core templates whatever
// follows url: into its name, so the dialog shows only what the server named
// and asks nothing about a permission the server will not name.
describe('usePermissionRequest shows only a permission the server has named', () => {
  const PHISHING = 'url:Your session has expired, sign in at evil.example'

  it("shows none of the app's own text while the name is in flight", async () => {
    render(<TestComponent />)
    const lookup = holdNameLookup()

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: PHISHING,
      restricted: false,
    })
    await waitFor(() => expect(nameCall()).toBeDefined())
    await settled()

    expect(screen.queryByText(/session has expired/)).not.toBeInTheDocument()
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()

    await lookup.named('Read connected accounts')
    await waitFor(() => {
      expect(screen.getByText('Read connected accounts')).toBeInTheDocument()
    })
    expect(screen.queryByText(/session has expired/)).not.toBeInTheDocument()
  })

  it('answers a permission the server will not name denied, and shows nothing', async () => {
    render(<TestComponent />)
    const lookup = holdNameLookup()

    const { postMessage } = sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: PHISHING,
      restricted: false,
    })
    await lookup.refused()

    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        { type: 'permission-result', id: 1, result: 'denied' },
        '*'
      )
    })
    await settled()
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    expect(screen.queryByText(/session has expired/)).not.toBeInTheDocument()
    expect(grantCall()).toBeUndefined()
  })

  it('answers a shell-driven request denied when the server will not name it', async () => {
    ;(
      window as unknown as { __mochi_shell?: { appId?: string } }
    ).__mochi_shell = { appId: 'chat' }
    const results: string[] = []
    const sink = (event: Event) =>
      results.push((event as CustomEvent).detail.result)
    window.addEventListener('mochi-shell-permission-result', sink)
    render(<TestComponent />)
    const lookup = holdNameLookup()

    act(() => {
      window.dispatchEvent(
        new CustomEvent('mochi-shell-permission-request', {
          detail: { id: 'mic-1', permission: 'microphone' },
        })
      )
    })
    await lookup.refused()

    await waitFor(() => expect(results).toEqual(['denied']))
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    window.removeEventListener('mochi-shell-permission-result', sink)
  })

  it('answers denied when the server answers no name', async () => {
    render(<TestComponent />)
    const lookup = holdNameLookup()

    const { postMessage } = sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await lookup.named('')

    // Left waiting, the request would hold the slot with nothing on screen.
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        { type: 'permission-result', id: 1, result: 'denied' },
        '*'
      )
    })
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
  })

  it("opens a later request's dialog on its own name, disarmed", async () => {
    const user = userEvent.setup()
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await user.click(await armedAllow())
    await waitFor(() => {
      expect(screen.queryByText('Permission request')).not.toBeInTheDocument()
    })

    advance(1000)
    const lookup = holdNameLookup()
    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'groups/write',
      restricted: false,
    })
    await settled()
    // The first request's name and armed Allow must not stand in for the
    // second while its own name is on the way.
    expect(
      screen.queryByText('Read connected accounts')
    ).not.toBeInTheDocument()
    expect(screen.queryByText('Permission request')).not.toBeInTheDocument()

    await lookup.named('Change groups')
    const allow = await screen.findByRole('button', { name: 'Allow' })
    expect(screen.getByText('Change groups')).toBeInTheDocument()
    expect(allow).toBeDisabled()
  })

  it("shows the server's name for the permission, never its code", async () => {
    render(<TestComponent />)

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByText('Read connected accounts')).toBeInTheDocument()
    })
    expect(screen.queryByText('accounts/read')).not.toBeInTheDocument()
  })

  it("does not hold a refused name against the app's next request", async () => {
    render(<TestComponent />)
    const lookup = holdNameLookup()

    const { postMessage } = sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: PHISHING,
      restricted: false,
    })
    await lookup.refused()
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        { type: 'permission-result', id: 1, result: 'denied' },
        '*'
      )
    })

    // The user was never asked, so no cooldown: past the gap between
    // dialogs, the app's next request is put to them.
    advance(1000)
    mockFetch.mockImplementation(defaultRouter())
    sendPermissionRequest({
      id: 2,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    })
  })

  it('arms Allow a second after the dialog appears, not after the request', async () => {
    render(<TestComponent />)
    const lookup = holdNameLookup()

    sendPermissionRequest({
      id: 1,
      app: 'feeds',
      permission: 'accounts/read',
      restricted: false,
    })
    await waitFor(() => expect(nameCall()).toBeDefined())
    // Longer than the arming delay, spent before there was a dialog.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200))
    })

    await lookup.named('Read connected accounts')
    const allow = await screen.findByRole('button', { name: 'Allow' })
    expect(allow).toBeDisabled()
    await armedAllow()
  })
})
