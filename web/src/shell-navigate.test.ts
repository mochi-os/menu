// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { askOnChannel, frameShim, offerChannel } from './test/frame-shim'

// Same approach as shell-webauthn.test.ts: public/shell.js runs in the top
// window, outside the React tree and outside the bundler, so it is loaded as
// source and evaluated against a jsdom document shaped like the shell page.
const SHELL = readFileSync(resolve(__dirname, '../public/shell.js'), 'utf8')

// Every listener put on the window from here on, so bootAt can take the
// earlier shells' off it: a shell booted by an earlier test still answers
// popstate, and one left holding a page with unsaved edits walks history.
type Listening = Parameters<typeof window.addEventListener>
const windowListeners: Listening[] = []
const addWindowListener = window.addEventListener.bind(window)
window.addEventListener = ((...args: Listening) => {
  windowListeners.push(args)
  addWindowListener(...args)
}) as typeof window.addEventListener

// The same for the document's visibilitychange, which each shell also hears.
type Shown = Parameters<typeof document.addEventListener>
const shownListeners: Shown[] = []
const addDocumentListener = document.addEventListener.bind(document)
document.addEventListener = ((...args: Shown) => {
  if (args[0] === 'visibilitychange') shownListeners.push(args)
  addDocumentListener(...args)
}) as typeof document.addEventListener

// Take the shells booted so far off the window and the document.
function silenceShells() {
  for (const [type, listener, options] of windowListeners.splice(0)) {
    window.removeEventListener(type, listener, options)
  }
  for (const [type, listener, options] of shownListeners.splice(0)) {
    document.removeEventListener(type, listener, options)
  }
}

const HOME = '/feeds/'

// boot mounts the shell on /feeds/ and returns handles for driving it plus the
// effects worth asserting: what the top URL became, which app the shell
// switched to, and which apps it minted tokens for. The refusals under test
// are silent - no reply is posted - so the effect is the only witness.
function boot(
  options: {
    app?: string | null
    granted?: boolean
    // Given the request's app and its whole body, whose address names the
    // frame the mint is for.
    token?: (
      app: string,
      body: Record<string, unknown>
    ) => Promise<Record<string, unknown>>
    path?: string
    // What /_/shell answers, asked at each request: null fails the request,
    // and a promise holds it until the test settles it.
    shell?: () =>
      Record<string, unknown> | null | Promise<Record<string, unknown> | null>
  } = {}
) {
  const app = options.app === undefined ? null : options.app
  const granted = options.granted ?? false
  document.body.innerHTML =
    '<div id="app-container"></div><div id="menu"></div><div id="shell-progress"></div>'
  window.history.replaceState({}, '', options.path ?? HOME)

  const tokenApps: unknown[] = []
  // Every /_/token request's body, whole.
  const tokenBodies: Record<string, unknown>[] = []
  // Every permission check the shell made. The no-app-id case asserts on this
  // being EMPTY: with no resolved app there is no grant to consult, and asking
  // anyway would risk answering with the previous app's.
  const checks: (string | null)[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: { body?: string }) => {
      if (String(url).indexOf('/menu/-/permissions/check') >= 0) {
        checks.push(new URLSearchParams(init?.body ?? '').get('app'))
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { granted } }),
        })
      }
      if (options.shell && String(url).indexOf('/_/shell') >= 0) {
        return Promise.resolve(options.shell()).then((answer) =>
          answer === null
            ? { ok: false, json: () => Promise.resolve({}) }
            : { ok: true, json: () => Promise.resolve(answer) }
        )
      }
      if (String(url).indexOf('/_/token') >= 0) {
        let bodyApp: string | null = null
        let asked: Record<string, unknown> = {}
        try {
          const body = JSON.parse(init?.body ?? '{}')
          tokenBodies.push(body)
          asked = body
          bodyApp = body.app ?? null
        } catch {
          bodyApp = null
        }
        tokenApps.push(bodyApp)
        // A token handler lets a test hold responses and release them out of
        // order — the ordering IS what the navigation-race tests exercise.
        if (options.token) {
          return options.token(bodyApp ?? '', asked).then((data) => ({
            ok: true,
            json: () => Promise.resolve(data),
          }))
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              app ? { app, token: 'app-token' } : { token: 'app-token' }
            ),
        })
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      })
    })
  )

  new Function(SHELL)()

  const iframe = document.getElementById('app-frame') as HTMLIFrameElement
  if (!iframe) throw new Error('shell did not create its app iframe')

  const posted: Record<string, unknown>[] = []
  const source = iframe.contentWindow as Window
  source.postMessage = ((msg: Record<string, unknown>) => {
    posted.push(msg)
  }) as typeof source.postMessage

  // The shell only listens to its own iframe, so the event must claim to come
  // from there - which is exactly what a hostile app in that iframe can do.
  const send = (data: Record<string, unknown>) => {
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: source })
    window.dispatchEvent(event)
  }

  const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve()
  }

  const path = () =>
    window.location.pathname + window.location.search + window.location.hash

  // 'ready' is what makes the shell fetch the token, which is the only thing
  // that resolves the app id the mic gate later checks a grant against.
  const start = async () => {
    send({ type: 'ready' })
    await settle()
    posted.length = 0
  }

  return {
    send,
    settle,
    path,
    tokenApps,
    tokenBodies,
    iframe,
    posted,
    checks,
    start,
  }
}

afterEach(() => {
  frameShim.enabled = true
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  window.history.replaceState({}, '', '/')
})

// Origin-crossing forms, plus the ones that stay on-origin but land in another
// app. The second group is the point: an origin check alone passes them all.
const OFF_ORIGIN = [
  ['absolute', 'https://evil.example/steal'],
  ['protocol-relative', '//evil.example/steal'],
  ['backslash', '\\\\evil.example/steal'],
  ['javascript', 'javascript:alert(1)'],
]

const OTHER_APP = [
  ['plain', '/settings/'],
  ['traversal', '/feeds/../settings/'],
  ['encoded traversal', '/feeds/%2e%2e/settings/'],
  ['absolute same-origin', 'http://localhost:3000/settings/'],
]

describe('shell navigate: stays inside the current app', () => {
  it('moves the top URL for a path in the SAME app', async () => {
    const shell = boot()
    shell.send({ type: 'navigate', path: '/feeds/subscriptions' })
    await shell.settle()
    // Companion to every refusal below: without this, "the URL did not change"
    // would pass just as well against a handler that never ran at all.
    expect(shell.path()).toBe('/feeds/subscriptions')
  })

  it.each(OTHER_APP)(
    'refuses a %s path that resolves to another app',
    async (_name, url) => {
      const shell = boot()
      shell.send({ type: 'navigate', path: url })
      await shell.settle()
      // Moving the top URL to another app while this iframe stays mounted would
      // let the next 'ready' mint THAT app's token and hand it to the iframe
      // that asked - the cross-app token theft this check exists to stop.
      expect(shell.path()).toBe(HOME)
    }
  )

  it.each(OFF_ORIGIN)('refuses an %s URL', async (_name, url) => {
    const shell = boot()
    shell.send({ type: 'navigate', path: url })
    await shell.settle()
    expect(shell.path()).toBe(HOME)
  })

  it('reads the app from the RESOLVED path, not the raw string', async () => {
    const shell = boot()
    // The trap sameOriginTarget was written for: an absolute URL carries no
    // leading "/<app>" for getAppNameFromPath to match, so reading the app off
    // the raw string yields '' - and every comparison against '' passes.
    shell.send({
      type: 'navigate',
      path: 'http://localhost:3000/settings/danger',
    })
    await shell.settle()
    expect(shell.path()).toBe(HOME)
  })
})

describe('shell navigate-external: crosses apps, but the target must name one', () => {
  it('switches app for a same-origin path naming another app', async () => {
    const shell = boot()
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    // Crossing apps IS the point here, so this is the positive case.
    expect(shell.path()).toBe('/settings/')
    expect(shell.tokenApps).toContain('settings')
  })

  it.each(OFF_ORIGIN)('refuses an %s URL', async (_name, url) => {
    const shell = boot()
    shell.send({ type: 'navigate-external', url })
    await shell.settle()
    expect(shell.path()).toBe(HOME)
    expect(shell.tokenApps).not.toContain('evil.example')
  })

  it('refuses a same-origin URL that names no app', async () => {
    const shell = boot()
    shell.send({ type: 'navigate-external', url: '/' })
    await shell.settle()
    // An empty app name keys storage on a shared 'app::' prefix every app
    // would then read, and asks for a token for no app at all.
    expect(shell.path()).toBe(HOME)
    expect(shell.tokenApps).not.toContain('')
  })
})

describe('the app frame takes the keyboard when its page is up', () => {
  it('on the first page, and again in the frame an app switch makes', async () => {
    const shell = boot()
    expect(document.activeElement).toBe(document.body)
    await shell.start()
    expect(document.activeElement).toBe(shell.iframe)
    vi.useFakeTimers()
    try {
      shell.send({ type: 'navigate-external', url: '/settings/' })
      await shell.settle()
      vi.runOnlyPendingTimers() // the ready timeout shows a page that never answers
    } finally {
      vi.useRealTimers()
    }
    const next = document.getElementById('app-frame')
    expect(next).not.toBe(shell.iframe)
    expect(document.activeElement).toBe(next)
  })

  it('but not from something in the menu that has it', async () => {
    const shell = boot()
    const button = document.createElement('button')
    document.getElementById('menu')!.appendChild(button)
    button.focus()
    await shell.start()
    expect(document.activeElement).toBe(button)
  })
})

describe('shell navigate-top: same-origin only', () => {
  it.each(OFF_ORIGIN)(
    'does not send the top window to an %s URL',
    async (_name, url) => {
      const shell = boot()
      const before = shell.path()
      shell.send({ type: 'navigate-top', url })
      await shell.settle()
      // Navigating the trusted top window is privileged; an app in the sandboxed
      // iframe does not get to choose an off-origin destination. This is the
      // handler market's checkout reaches, which is why a rejected Stripe URL
      // surfaces as a dead button rather than a redirect.
      expect(shell.path()).toBe(before)
    }
  )
})

describe('shell navigate handlers ignore a message with no target', () => {
  it.each([
    ['navigate', 'path'],
    ['navigate-external', 'url'],
    ['navigate-top', 'url'],
  ])('%s with an empty %s', async (type, field) => {
    const shell = boot()
    shell.send({ type, [field]: '' })
    await shell.settle()
    expect(shell.path()).toBe(HOME)
  })
})

// The storage proxy. Apps in the sandbox have an opaque origin and no usable
// localStorage of their own, so the shell holds it for them - which makes the
// prefix the only thing keeping one app out of another's values.
describe('shell storage proxy namespaces by app', () => {
  afterEach(() => localStorage.clear())

  const read = async (
    shell: ReturnType<typeof boot>,
    key: string,
    id: number
  ) => {
    shell.send({ type: 'storage.get', id, key })
    await shell.settle()
    return shell.posted.find((m) => m.type === 'storage.result' && m.id === id)
      ?.value
  }

  it('writes and reads under app:<id>:, the app id core resolved for the frame', async () => {
    const shell = boot({ app: 'feeds-entity' })
    shell.send({ type: 'storage.set', key: 'view', value: 'grid' })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:view')).toBe('grid')
    // Never the bare key: that is the slot a differently-loaded copy of this
    // app, or another app entirely, would collide on.
    expect(localStorage.getItem('view')).toBeNull()
    expect(localStorage.getItem('app:feeds:view')).toBeNull()
  })

  it('keys an app reached by a direct entity URL as at its own path', async () => {
    // The first segment is the entity's fingerprint, not the app's path:
    // keyed on it, the app read a namespace of its own for every entity
    // opened that way, and none of them the one it writes at /feeds/.
    localStorage.setItem('app:feeds-entity:view', 'grid')
    const shell = boot({ app: 'feeds-entity', path: '/abc123def/' })
    expect(await read(shell, 'view', 1)).toBe('grid')
    shell.send({ type: 'storage.set', key: 'filter', value: 'all' })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:filter')).toBe('all')
    expect(localStorage.getItem('app:abc123def:filter')).toBeNull()
  })

  it('answers a request made before the id is known once it is', async () => {
    let mint: (data: Record<string, unknown>) => void = () => {}
    const shell = boot({
      token: () =>
        new Promise((resolve) => {
          mint = resolve
        }),
    })
    shell.send({ type: 'storage.set', key: 'view', value: 'list' })
    shell.send({ type: 'storage.get', id: 7, key: 'view' })
    await shell.settle()
    // Under no namespace yet: not the path's, not a guessed one.
    expect(shell.posted.filter((m) => m.type === 'storage.result')).toEqual([])
    const keys = Array.from(
      { length: localStorage.length },
      (_, i) => localStorage.key(i) ?? ''
    )
    expect(keys.filter((key) => key.startsWith('app:'))).toEqual([])

    mint({ app: 'feeds-entity', token: 'app-token' })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:view')).toBe('list')
    expect(shell.posted).toContainEqual({
      type: 'storage.result',
      id: 7,
      value: 'list',
    })
  })

  // Shells before the id kept an app's values under its path. They move to
  // the id's prefix once the id is known, so a value the app only ever reads
  // (a pinned chat, a hidden calendar) survives, and nothing is left behind
  // under the old prefix for a later shell to lose.
  it('moves the values a shell before the id kept under the path to the id', async () => {
    localStorage.setItem('app:feeds:collapsed', 'true')
    localStorage.setItem('app:feeds:pinned', '["a","b"]')
    const shell = boot({ app: 'feeds-entity' })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:collapsed')).toBe('true')
    expect(localStorage.getItem('app:feeds-entity:pinned')).toBe('["a","b"]')
    expect(localStorage.getItem('app:feeds:collapsed')).toBeNull()
    expect(localStorage.getItem('app:feeds:pinned')).toBeNull()
    expect(await read(shell, 'collapsed', 1)).toBe('true')
  })

  it('keeps a value the id already holds over the one the path kept', async () => {
    localStorage.setItem('app:feeds:collapsed', 'true')
    localStorage.setItem('app:feeds-entity:collapsed', 'false')
    const shell = boot({ app: 'feeds-entity' })
    expect(await read(shell, 'collapsed', 1)).toBe('false')
    // The superseded copy goes too: left there it would never be read.
    expect(localStorage.getItem('app:feeds:collapsed')).toBeNull()
  })

  it("moves only this app's path keys, not another app's or the shell's", async () => {
    localStorage.setItem('app:feedsx:view', 'theirs')
    localStorage.setItem('app:settings:view', 'theirs')
    localStorage.setItem('shell:sidebar', 'open')
    localStorage.setItem('app:feeds:view', 'mine')
    const shell = boot({ app: 'feeds-entity' })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:view')).toBe('mine')
    expect(localStorage.getItem('app:feedsx:view')).toBe('theirs')
    expect(localStorage.getItem('app:settings:view')).toBe('theirs')
    expect(localStorage.getItem('shell:sidebar')).toBe('open')
  })

  it('answers a read made before the id with the value the path kept', async () => {
    localStorage.setItem('app:feeds:collapsed', 'true')
    let mint: (data: Record<string, unknown>) => void = () => {}
    const shell = boot({
      token: () =>
        new Promise((resolve) => {
          mint = resolve
        }),
    })
    shell.send({ type: 'storage.get', id: 9, key: 'collapsed' })
    await shell.settle()
    mint({ app: 'feeds-entity', token: 'app-token' })
    await shell.settle()
    expect(shell.posted).toContainEqual({
      type: 'storage.result',
      id: 9,
      value: 'true',
    })
  })

  it('reads and removes under the id alone once the values have moved', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.settle()
    // Written after the move, as a page that never loaded the moved app
    // might: nothing reads the old prefix any more.
    localStorage.setItem('app:feeds:stale', 'old')
    expect(await read(shell, 'stale', 1)).toBeNull()
    localStorage.setItem('app:feeds-entity:gone', 'x')
    shell.send({ type: 'storage.remove', key: 'gone' })
    shell.send({ type: 'storage.remove', key: 'stale' })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:gone')).toBeNull()
    expect(localStorage.getItem('app:feeds:stale')).toBe('old')
  })

  it('keeps the values of an app whose id is its path where they are', async () => {
    // A development app's id can be its directory name, so the two prefixes
    // are one: a move would read every key as already held and delete it.
    localStorage.setItem('app:feeds:view', 'grid')
    const shell = boot({ app: 'feeds' })
    expect(await read(shell, 'view', 1)).toBe('grid')
    expect(localStorage.getItem('app:feeds:view')).toBe('grid')
  })

  it("does not read another app's value", async () => {
    const shell = boot({ app: 'feeds-entity' })
    localStorage.setItem('app:settings-entity:secret', 'other-app-value')
    localStorage.setItem('app:feeds-entity:secret', 'mine')
    shell.send({ type: 'storage.set', key: 'secret', value: 'mine-again' })
    await shell.settle()
    // The write landed in this app's slot and left the neighbour alone.
    expect(localStorage.getItem('app:feeds-entity:secret')).toBe('mine-again')
    expect(localStorage.getItem('app:settings-entity:secret')).toBe(
      'other-app-value'
    )
  })

  // A page reads its storage as it loads, before its 'ready' is answered. In
  // a cross-app navigation that request comes while the navigation is still
  // in flight, and is answered under the incoming app's id once that is
  // known; the outgoing page, still on screen dimmed, is answered nothing.
  describe('during a cross-app navigation', () => {
    async function crossing() {
      const mints: Record<string, (data: Record<string, unknown>) => void> =
        {}
      const shell = boot({
        token: (app) =>
          app === 'feeds'
            ? Promise.resolve({ app: 'feeds-entity', token: 'token' })
            : new Promise((resolve) => {
                mints[app] = resolve
              }),
      })
      await shell.start()
      localStorage.setItem('app:feeds-entity:view', 'outgoing')
      localStorage.setItem('app:settings-entity:view', 'incoming')
      shell.send({ type: 'navigate-external', url: '/settings/' })
      await shell.settle()
      const frame = document.getElementById('app-frame') as HTMLIFrameElement
      expect(frame).not.toBe(shell.iframe)
      const heard: Record<string, unknown>[] = []
      offerChannel(frame, {
        heard: (message) => heard.push(message as Record<string, unknown>),
      })
      return { shell, frame, heard, mints }
    }

    const results = (messages: Record<string, unknown>[]) =>
      messages.filter((m) => m.type === 'storage.result')

    it("answers the incoming page under its app's id once that is known", async () => {
      const { shell, frame, heard, mints } = await crossing()
      askOnChannel(frame, { type: 'storage.get', id: 1, key: 'view' })
      await shell.settle()
      // Not under the outgoing app's id, and not before the incoming one's.
      expect(results(heard)).toEqual([])

      mints.settings({ app: 'settings-entity', token: 'token' })
      await shell.settle()
      expect(results(heard)).toEqual([
        { type: 'storage.result', id: 1, value: 'incoming' },
      ])
    })

    it('answers the outgoing page nothing, before the id is known or after', async () => {
      const { shell, mints } = await crossing()
      // On the outgoing page's own channel, which the shell took at boot.
      shell.send({ type: 'storage.get', id: 2, key: 'view' })
      await shell.settle()
      mints.settings({ app: 'settings-entity', token: 'token' })
      await shell.settle()
      shell.send({ type: 'storage.get', id: 3, key: 'view' })
      await shell.settle()
      expect(results(shell.posted)).toEqual([])
    })

    it('answers nothing to a page that has gone before the id is known', async () => {
      const { shell, frame, heard, mints } = await crossing()
      askOnChannel(frame, { type: 'storage.get', id: 4, key: 'view' })
      await shell.settle()
      // The incoming page goes (pagehide) before its app's id is known.
      const event = new MessageEvent('message', { data: { type: 'leaving' } })
      Object.defineProperty(event, 'source', { value: frame.contentWindow })
      window.dispatchEvent(event)
      await shell.settle()

      mints.settings({ app: 'settings-entity', token: 'token' })
      await shell.settle()
      expect(results(heard)).toEqual([])
    })
  })
})

// The microphone bridge. Like WebAuthn, the capability lives in the top window
// and the sandboxed app cannot reach it directly, so the shell brokers it -
// and every path that is not an explicit grant must end with the microphone
// closed rather than open.
describe('shell mic bridge fails closed', () => {
  // The menu component normally answers this; here the test plays that part so
  // the 60s fail-closed timeout never has to run. Registered listeners are
  // removed after each test: left attached they answer the NEXT test's dialog
  // too, which silently turned the cancellation case below into a denial.
  let consentListeners: EventListener[] = []
  afterEach(() => {
    consentListeners.forEach((l) =>
      window.removeEventListener('mochi-shell-permission-request', l)
    )
    consentListeners = []
  })

  function answerConsent(result: 'granted' | 'denied') {
    const listener = ((e: CustomEvent) => {
      window.dispatchEvent(
        new CustomEvent('mochi-shell-permission-result', {
          detail: { id: e.detail.id, result },
        })
      )
    }) as EventListener
    consentListeners.push(listener)
    window.addEventListener('mochi-shell-permission-request', listener)
  }

  const micResult = (posted: Record<string, unknown>[]) =>
    posted.find((m) => m.type === 'mic.result') as
      { ok: boolean; error?: { name: string }; cancelled?: boolean } | undefined

  it('refuses when the user denies consent', async () => {
    const shell = boot()
    answerConsent('denied')
    shell.send({ type: 'mic.start', requestId: 1 })
    await shell.settle()
    const result = micResult(shell.posted)
    expect(result?.ok).toBe(false)
    expect(result?.error?.name).toBe('NotAllowedError')
  })

  it('refuses a second request while one is already open', async () => {
    const shell = boot()
    // No consent answer, so the first request stays open.
    shell.send({ type: 'mic.start', requestId: 1 })
    shell.send({ type: 'mic.start', requestId: 2 })
    await shell.settle()
    const refused = shell.posted.find(
      (m) => m.type === 'mic.result' && m.requestId === 2
    ) as { ok: boolean; error?: { name: string } } | undefined
    expect(refused?.ok).toBe(false)
    expect(refused?.error?.name).toBe('InvalidStateError')
  })
})

describe('shell mic bridge: the remaining fail-closed paths', () => {
  const micResult = (posted: Record<string, unknown>[], requestId: number) =>
    posted.find((m) => m.type === 'mic.result' && m.requestId === requestId) as
      { ok: boolean; cancelled?: boolean; error?: { name: string } } | undefined

  let consentListeners: EventListener[] = []
  afterEach(() => {
    consentListeners.forEach((l) =>
      window.removeEventListener('mochi-shell-permission-request', l)
    )
    consentListeners = []
  })

  function onConsentRequest(handler: (id: unknown) => void) {
    const listener = ((e: CustomEvent) => {
      handler(e.detail.id)
    }) as EventListener
    consentListeners.push(listener)
    window.addEventListener('mochi-shell-permission-request', listener)
  }

  function answer(id: unknown, result: 'granted' | 'denied') {
    window.dispatchEvent(
      new CustomEvent('mochi-shell-permission-result', {
        detail: { id, result },
      })
    )
  }

  it('does not open the microphone when a stop lands while consent is open', async () => {
    const shell = boot()
    let consentId: unknown = null
    onConsentRequest((id) => {
      consentId = id
    })

    shell.send({ type: 'mic.start', requestId: 7 })
    await shell.settle()
    expect(consentId).not.toBeNull()

    // The user is still looking at the dialog when the app gives up.
    shell.send({ type: 'mic.stop', requestId: 7 })
    // Consent then resolves POSITIVELY - the dangerous ordering, because the
    // grant arrives after the request it belongs to was abandoned.
    answer(consentId, 'granted')
    await shell.settle()

    const result = micResult(shell.posted, 7)
    expect(result?.ok).toBe(false)
    expect(result?.cancelled).toBe(true)
  })

  it('consults no grant when no app id has resolved yet', async () => {
    // No 'ready', so /_/token never answered and currentAppEntity is unset -
    // the state a cross-app navigation passes through.
    const shell = boot({ granted: true })
    onConsentRequest((id) => answer(id, 'denied'))

    shell.send({ type: 'mic.start', requestId: 8 })
    await shell.settle()

    // The grant is never consulted: with no resolved app there is nothing to
    // ask about, and asking anyway risks answering with the previous app's.
    expect(shell.checks).toEqual([])
    expect(micResult(shell.posted, 8)?.ok).toBe(false)
  })

  it('consults the resolved app grant once one exists', async () => {
    // Companion: the same code path DOES check when an app id is present, so
    // the empty checks above mean "no app id", not "never checks".
    const shell = boot({ app: 'app-entity-id', granted: true })
    await shell.start()

    shell.send({ type: 'mic.start', requestId: 9 })
    await shell.settle()

    expect(shell.checks).toEqual(['app-entity-id'])
  })
})

// Every iframe the shell creates, with the messages it received: the shell
// swaps iframes mid-flight, so watching only the first cannot see where a stale
// init landed.
function watch_frames() {
  const frames: { messages: Record<string, unknown>[] }[] = []
  const create = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation(
    (tag: string, ...rest: unknown[]) => {
      const element = create(tag, ...(rest as [])) as HTMLElement
      if (tag === 'iframe') {
        const record = { messages: [] as Record<string, unknown>[] }
        frames.push(record)
        queueMicrotask(() => {
          const window_ = (element as HTMLIFrameElement).contentWindow
          if (window_) {
            window_.postMessage = ((msg: Record<string, unknown>) => {
              record.messages.push(msg)
            }) as typeof window_.postMessage
          }
        })
      }
      return element
    }
  )
  return frames
}

describe('shell ready: the init belongs to the iframe that asked', () => {
  // watch_frames spies on document.createElement; unstubAllGlobals does not
  // restore a spy, so without this it survives into the next test and replaces
  // the postMessage stub that test relies on.
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('drops an init whose iframe was replaced while the token was in flight', async () => {
    const frames = watch_frames()
    const shell = boot({ app: 'feeds-entity' })

    // 'ready' starts the token fetch for feeds. Do NOT settle: the race is the
    // window between this and the fetch resolving.
    shell.send({ type: 'ready' })
    // Cross to another app while it is in flight — the shell mounts a new iframe.
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()

    // NOTHING should have received an init. The feeds iframe asked, but was
    // replaced before the token arrived; the settings iframe that replaced it
    // never sent 'ready', so it has asked for nothing. Before the requester
    // was pinned, the settings iframe received the FEEDS token here.
    const inits = frames.flatMap((f) =>
      f.messages.filter((m) => m.type === 'init')
    )
    expect(inits).toEqual([])
  })

  it('still delivers the init when nothing navigated', async () => {
    const shell = boot({ app: 'feeds-entity' })
    shell.send({ type: 'ready' })
    await shell.settle()
    expect(shell.posted.filter((m) => m.type === 'init')).toHaveLength(1)
  })
})

// getAppNameFromPath('/') is '', and the guard read `target.app && ...`, so a
// request to move the top URL to the root skipped the one check written to
// stop an app relocating the URL to another app.
describe('shell navigate: an empty app name is not a free pass', () => {
  it('refuses a navigate to the root from inside an app', async () => {
    const shell = boot()
    await shell.start()
    shell.send({ type: 'navigate', path: '/' })
    await shell.settle()
    expect(shell.path()).toBe(HOME)
  })
})

// navigate-external into the app already loaded (a notification click for the
// current app) must move the iframe too and leave no stale lastNavigatedPath.
describe('shell navigate-external: staying inside the current app', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // After a swap the shell listens only to the NEW iframe.
  const sendFromCurrent = (data: Record<string, unknown>) => {
    const frame = document.getElementById('app-frame') as HTMLIFrameElement
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: frame.contentWindow })
    window.dispatchEvent(event)
  }

  const currentSource = () =>
    (document.getElementById('app-frame') as HTMLIFrameElement).src

  it('reloads the iframe at the new path', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    expect(currentSource()).toContain('/feeds/')

    shell.send({ type: 'navigate-external', url: '/feeds/subscriptions' })
    await shell.settle()

    expect(shell.path()).toBe('/feeds/subscriptions')
    // The URL moving is not the point — the app has to actually go there.
    expect(currentSource()).toContain('/feeds/subscriptions')
  })

  it('does not push a duplicate entry when the app reports the path it was moved to', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'navigate-external', url: '/feeds/subscriptions' })
    await shell.settle()

    // The app's router settles on the new route and relays it back, exactly as
    // installShellNavigationSync does for every client-side navigation.
    const pushes = vi.spyOn(history, 'pushState')
    sendFromCurrent({ type: 'navigate', path: '/feeds/subscriptions' })
    await shell.settle()

    // Already the current path, so there is nothing to record. A second entry
    // here buries the one behind it and makes browser-back appear to do
    // nothing the first time it is pressed.
    expect(pushes).not.toHaveBeenCalled()
    expect(shell.path()).toBe('/feeds/subscriptions')
  })

  it('does not push a duplicate entry after crossing apps either', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()

    const pushes = vi.spyOn(history, 'pushState')
    sendFromCurrent({ type: 'navigate', path: '/settings/' })
    await shell.settle()

    // The cross-app branch survived on luck: a router's first relay is usually
    // a REPLACE, which quietly corrected the stale value. A push exposes it.
    expect(pushes).not.toHaveBeenCalled()
  })

  it('still refuses a navigate-external that names no app', async () => {
    // Companion: the same-app branch now reloads, so prove the guard above it
    // still rejects rather than reloading at a pathless target.
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    const before = currentSource()

    shell.send({ type: 'navigate-external', url: '/' })
    await shell.settle()

    expect(shell.path()).toBe(HOME)
    expect(currentSource()).toBe(before)
  })
})

// A token response or refresh timer from before a cross-app navigation names
// the previous app; the navigation epoch must make it a no-op.
describe('shell token: a response from before a navigation is dead on arrival', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  type Deferred = {
    app: string
    resolve: (data: Record<string, unknown>) => void
    reject: (reason?: unknown) => void
  }

  // Holds every /_/token response for the test to release by hand — resolving
  // them out of arrival order is the point.
  function deferredTokens() {
    const pending: Deferred[] = []
    const token = (app: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.push({ app, resolve, reject })
      })
    const take = (app: string): Deferred => {
      const index = pending.findIndex((p) => p.app === app)
      if (index < 0) throw new Error('no pending token fetch for ' + app)
      return pending.splice(index, 1)[0]
    }
    return { token, take }
  }

  // After a swap the shell only listens to the NEW iframe, so post-navigation
  // messages must claim to come from whatever #app-frame is now.
  const sendFromCurrent = (data: Record<string, unknown>) => {
    const frame = document.getElementById('app-frame') as HTMLIFrameElement
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: frame.contentWindow })
    window.dispatchEvent(event)
  }

  it('ignores a stale token response that resolves after crossing apps', async () => {
    const tokens = deferredTokens()
    const shell = boot({ granted: true, token: tokens.token })

    // The feeds frame's mint started as the frame was made. Do not resolve
    // it yet.
    shell.send({ type: 'ready' })
    await shell.settle()
    // Cross to settings while feeds' mint is in flight.
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()

    // The settings frame's own mint lands and it completes its handshake
    // (mic.start is dropped while a navigation is still in flight).
    tokens
      .take('settings')
      .resolve({ app: 'settings-entity', token: 'settings-token' })
    await shell.settle()
    sendFromCurrent({ type: 'ready' })
    await shell.settle()

    // Only now does the STALE feeds response arrive, out of order.
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'feeds-token' })
    await shell.settle()

    // The mic gate consults the grant for the app on screen. Ungated, the
    // stale response overwrote the entity id and this check ran against
    // feeds' grants — the same id a NEW grant would be recorded under.
    sendFromCurrent({ type: 'mic.start', requestId: 1 })
    await shell.settle()
    expect(shell.checks).toEqual(['settings-entity'])
  })

  it('does not deliver a refresh token minted before the navigation', async () => {
    vi.useFakeTimers()
    const frames = watch_frames()
    const tokens = deferredTokens()
    const shell = boot({ token: tokens.token })

    shell.send({ type: 'ready' })
    await shell.settle()
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'feeds-token' })
    await shell.settle() // init delivered; feeds' 10-minute refresh armed

    // The refresh fires and its mint goes in flight...
    vi.advanceTimersByTime(10 * 60 * 1000)
    await shell.settle()
    // ...and the user crosses to settings before it resolves.
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    tokens
      .take('settings')
      .resolve({ app: 'settings-entity', token: 'settings-token' })
    await shell.settle() // settings iframe mounted

    // The stale refresh resolves after the swap. Ungated, this posted feeds'
    // JWT into the settings iframe, which would adopt it for every request.
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'feeds-token' })
    await shell.settle()

    const refreshes = frames.flatMap((f) =>
      f.messages.filter((m) => m.type === 'token-refresh')
    )
    expect(refreshes).toEqual([])
  })

  it('re-arms the refresh for the NEW app when its token fetch fails', async () => {
    vi.useFakeTimers()
    const frames = watch_frames()
    const tokens = deferredTokens()
    const shell = boot({ token: tokens.token })

    shell.send({ type: 'ready' })
    await shell.settle()
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'feeds-token' })
    await shell.settle() // feeds' refresh timer armed

    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    tokens.take('settings').reject(new Error('session expired'))
    await shell.settle() // iframe swapped anyway; the refresh must now belong to settings
    // The settings page loads, and its shim offers its channel.
    offerChannel(document.getElementById('app-frame') as HTMLIFrameElement)

    // Ten minutes later the surviving timer fires. Unfixed, this was still
    // feeds' timer: it minted a FEEDS token for the settings iframe.
    vi.advanceTimersByTime(10 * 60 * 1000)
    await shell.settle()
    expect(shell.tokenApps[shell.tokenApps.length - 1]).toBe('settings')

    tokens
      .take('settings')
      .resolve({ app: 'settings-entity', token: 'settings-token' })
    await shell.settle()
    const refreshes = frames.flatMap((f) =>
      f.messages.filter((m) => m.type === 'token-refresh')
    )
    // The asset token rides with every refresh: it expires in half an hour, so
    // an iframe that never navigates depends on this timer to keep its image
    // URLs working. This mint answered without one, hence the empty string.
    expect(refreshes).toEqual([
      { type: 'token-refresh', token: 'settings-token', asset: '' },
    ])
  })

  it('drops a refresh in flight when the page leaves its frame', async () => {
    vi.useFakeTimers()
    const frames = watch_frames()
    const tokens = deferredTokens()
    const shell = boot({ token: tokens.token })

    shell.send({ type: 'ready' })
    await shell.settle()
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'feeds-token' })
    await shell.settle() // feeds' refresh timer armed

    // The refresh fires and its mint goes in flight...
    vi.advanceTimersByTime(10 * 60 * 1000)
    await shell.settle()
    // ...and the page leaves its frame before it resolves.
    shell.send({ type: 'leaving' })
    await shell.settle()
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'feeds-token' })
    await shell.settle()

    const refreshes = frames.flatMap((f) =>
      f.messages.filter((m) => m.type === 'token-refresh')
    )
    // THE POINT: the token goes to no page; it went to whichever page the
    // frame had loaded next.
    expect(refreshes).toEqual([])
  })

  it('keeps refreshing a frame replaced in its app whose own mint failed, on the timer its swap armed', async () => {
    vi.useFakeTimers()
    const frames = watch_frames()
    const tokens = deferredTokens()
    const shell = boot({ token: tokens.token })

    shell.send({ type: 'ready' })
    await shell.settle()
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'feeds-token' })
    await shell.settle() // feeds' refresh timer armed

    // The refresh fires and its mint goes in flight...
    vi.advanceTimersByTime(10 * 60 * 1000)
    await shell.settle()
    const refresh = tokens.take('feeds')
    // ...the page reloads in its frame, which the shell loads again in a new
    // frame of the same app...
    shell.send({ type: 'ready', path: '/feeds/' })
    await shell.settle()
    sendFromCurrent({ type: 'ready' })
    await shell.settle()
    // ...whose own mint fails, and both the quick tries after it.
    tokens.take('feeds').reject(new Error('mint failed'))
    await shell.settle()
    for (const wait of [500, 1500]) {
      vi.advanceTimersByTime(wait)
      await shell.settle()
      tokens.take('feeds').reject(new Error('mint failed'))
      await shell.settle()
    }

    // The swap moved the navigation epoch, so the refresh in flight lands
    // for the frame it is no longer for and is dropped; the swap armed a
    // refresh of its own, so ten minutes on, the next is the new frame's.
    refresh.resolve({ app: 'feeds-entity', token: 'feeds-token' })
    await shell.settle()
    vi.advanceTimersByTime(10 * 60 * 1000)
    await shell.settle()
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'later-token' })
    await shell.settle()

    expect(frames).toHaveLength(2)
    const refreshes = (index: number) =>
      frames[index].messages.filter((m) => m.type === 'token-refresh')
    expect(refreshes(0)).toEqual([])
    // THE POINT: the new frame is not left without a token for good.
    expect(refreshes(1)).toEqual([
      { type: 'token-refresh', token: 'later-token', asset: '' },
    ])
  })

  // One failed refresh used to be the last: the asset token ran out within
  // half an hour and no image or attachment loaded after it.
  describe('a mint that fails', () => {
    // An earlier test's shell would run its own refresh as the tab is shown
    // or the network returns.
    beforeEach(silenceShells)

    const minted = { app: 'feeds-entity', token: 'later', asset: 'later-asset' }
    const refreshed = {
      type: 'token-refresh',
      token: 'later',
      asset: 'later-asset',
    }
    const sentTo = (frames: ReturnType<typeof watch_frames>, type: string) =>
      frames.flatMap((f) => f.messages.filter((m) => m.type === type))

    // Boot with a token held and the ten-minute refresh in flight.
    async function refreshing() {
      vi.useFakeTimers()
      const frames = watch_frames()
      const tokens = deferredTokens()
      const shell = boot({ token: tokens.token })
      shell.send({ type: 'ready' })
      await shell.settle()
      tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'first' })
      await shell.settle()
      vi.advanceTimersByTime(10 * 60 * 1000)
      await shell.settle()
      return { frames, tokens, shell }
    }

    it('is tried again until it lands, waiting longer each time up to a minute', async () => {
      const { frames, tokens, shell } = await refreshing()
      for (const wait of [5, 10, 20, 40, 60, 60]) {
        tokens.take('feeds').reject(new TypeError('Failed to fetch'))
        await shell.settle()
        vi.advanceTimersByTime(wait * 1000 - 1)
        await shell.settle()
        expect(() => tokens.take('feeds')).toThrow()
        vi.advanceTimersByTime(1)
        await shell.settle()
      }
      tokens.take('feeds').resolve(minted)
      await shell.settle()
      expect(sentTo(frames, 'token-refresh')).toEqual([refreshed])
      // Back to the usual ten minutes once it has landed.
      vi.advanceTimersByTime(9 * 60 * 1000)
      await shell.settle()
      expect(() => tokens.take('feeds')).toThrow()
    })

    it('is tried at once when the network is back', async () => {
      const { frames, tokens, shell } = await refreshing()
      tokens.take('feeds').reject(new TypeError('Failed to fetch'))
      await shell.settle()
      window.dispatchEvent(new Event('online'))
      await shell.settle()
      tokens.take('feeds').resolve(minted)
      await shell.settle()
      expect(sentTo(frames, 'token-refresh')).toEqual([refreshed])
    })

    it('is not asked for again once the session is refused', async () => {
      const { tokens, shell } = await refreshing()
      tokens
        .take('feeds')
        .reject(Object.assign(new Error('refused'), { status: 401 }))
      await shell.settle()
      vi.advanceTimersByTime(60 * 60 * 1000)
      await shell.settle()
      expect(() => tokens.take('feeds')).toThrow()
    })

    it('belongs to the page before once the user has moved on', async () => {
      const { tokens, shell } = await refreshing()
      const stale = tokens.take('feeds')
      shell.send({ type: 'navigate-external', url: '/settings/' })
      await shell.settle()
      stale.reject(new TypeError('Failed to fetch'))
      await shell.settle()
      vi.advanceTimersByTime(60 * 1000)
      await shell.settle()
      expect(() => tokens.take('feeds')).toThrow()
    })

    // A computer asleep stops its timers and not its tokens' clocks.
    it('runs an overdue refresh as the tab is shown, and none before it is due', async () => {
      vi.useFakeTimers()
      const tokens = deferredTokens()
      const shell = boot({ token: tokens.token })
      shell.send({ type: 'ready' })
      await shell.settle()
      tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'first' })
      await shell.settle()

      document.dispatchEvent(new Event('visibilitychange'))
      await shell.settle()
      expect(() => tokens.take('feeds')).toThrow()

      vi.setSystemTime(Date.now() + 60 * 60 * 1000)
      document.dispatchEvent(new Event('visibilitychange'))
      await shell.settle()
      expect(tokens.take('feeds').app).toBe('feeds')
    })

    it('is waited out before the first init, so the page opens signed in', async () => {
      vi.useFakeTimers()
      const frames = watch_frames()
      const tokens = deferredTokens()
      const shell = boot({ token: tokens.token })
      shell.send({ type: 'ready' })
      await shell.settle()
      tokens.take('feeds').reject(new TypeError('Failed to fetch'))
      await shell.settle()
      expect(sentTo(frames, 'init')).toEqual([])
      vi.advanceTimersByTime(500)
      await shell.settle()
      tokens.take('feeds').resolve(minted)
      await shell.settle()
      expect(sentTo(frames, 'init')).toMatchObject([
        { token: 'later', asset: 'later-asset' },
      ])
    })

    it('opens the page without a token when it goes on failing, and sends the token once it lands', async () => {
      vi.useFakeTimers()
      const frames = watch_frames()
      const tokens = deferredTokens()
      const shell = boot({ token: tokens.token })
      shell.send({ type: 'ready' })
      await shell.settle()
      for (const wait of [500, 1500, 5000]) {
        tokens.take('feeds').reject(new TypeError('Failed to fetch'))
        await shell.settle()
        vi.advanceTimersByTime(wait)
        await shell.settle()
      }
      expect(sentTo(frames, 'init')).toMatchObject([{ token: '' }])
      tokens.take('feeds').resolve(minted)
      await shell.settle()
      expect(sentTo(frames, 'token-refresh')).toEqual([refreshed])
    })

    it('opens the page at once for a visitor who is not signed in', async () => {
      vi.useFakeTimers()
      const frames = watch_frames()
      const tokens = deferredTokens()
      const shell = boot({ token: tokens.token })
      shell.send({ type: 'ready' })
      await shell.settle()
      tokens
        .take('feeds')
        .reject(Object.assign(new Error('refused'), { status: 401 }))
      await shell.settle()
      expect(sentTo(frames, 'init')).toMatchObject([{ token: '' }])
      vi.advanceTimersByTime(60 * 60 * 1000)
      await shell.settle()
      expect(() => tokens.take('feeds')).toThrow()
    })
  })

  it('relays the asset token to the iframe on init and on every refresh', async () => {
    vi.useFakeTimers()
    const frames = watch_frames()
    const tokens = deferredTokens()
    const shell = boot({ token: tokens.token })

    shell.send({ type: 'ready' })
    await shell.settle()
    tokens.take('feeds').resolve({
      app: 'feeds-entity',
      token: 'feeds-token',
      asset: 'feeds-asset',
    })
    await shell.settle()

    const init = frames
      .flatMap((f) => f.messages.filter((m) => m.type === 'init'))
      .pop()
    expect(init?.asset).toBe('feeds-asset')

    vi.advanceTimersByTime(10 * 60 * 1000)
    await shell.settle()
    tokens.take('feeds').resolve({
      app: 'feeds-entity',
      token: 'feeds-token',
      asset: 'fresher-asset',
    })
    await shell.settle()

    const refreshes = frames.flatMap((f) =>
      f.messages.filter((m) => m.type === 'token-refresh')
    )
    expect(refreshes).toEqual([
      {
        type: 'token-refresh',
        token: 'feeds-token',
        asset: 'fresher-asset',
      },
    ])
  })

  it('mints for the frame that asked, not the app the top URL has moved to', async () => {
    const tokens = deferredTokens()
    const shell = boot({ granted: true, token: tokens.token })
    shell.posted.length = 0

    // Feeds asks the shell to cross to settings before its own handshake.
    // The top URL moves and the frame is replaced at once: the settings
    // frame mints its own token as it is made.
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    expect(shell.path()).toBe('/settings/')
    const settings = document.getElementById('app-frame') as HTMLIFrameElement
    expect(settings).not.toBe(shell.iframe)
    expect(settings.dataset.app).toBe('settings')

    // THE POINT: each mint names the app its frame was made for - feeds for
    // the first, settings for the second - never what the address bar says.
    expect(shell.tokenApps).toEqual(['feeds', 'settings'])

    // THE ATTACK: feeds, still on screen while settings loads, sends its
    // 'ready'. The outgoing frame is heard only for its own requests.
    shell.send({ type: 'ready' })
    tokens.take('feeds').resolve({ app: 'feeds-entity', token: 'feeds-token' })
    tokens
      .take('settings')
      .resolve({ app: 'settings-entity', token: 'settings-token' })
    await shell.settle()
    expect(shell.tokenApps).toEqual(['feeds', 'settings'])
    expect(shell.posted.find((m) => m.type === 'init')).toBeUndefined()
  })
})

// The watchdog exists so a frame that never sends 'ready' cannot strand the
// user on a dimmed page. It must not also rescue a transition it did not
// create: completeTransition clears `navigating`, and an app that simply
// withholds 'ready' can time a cross-app navigation so the load-time timer
// fires while the token fetch is still in flight and its own frame is still
// the mounted one.
describe('shell ready watchdog: only the navigation that armed it may complete it', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // A /_/token that never answers, so the navigation stays parked in the
  // window between `navigating = true` and swapIframe.
  function heldToken() {
    return { token: () => new Promise<Record<string, unknown>>(() => {}) }
  }

  // The load-time timer's time passes with a cross-app navigation in
  // flight: the first frame withholds 'ready' (which would clear the timer),
  // the navigation starts a second before the timer is due, and the
  // incoming frame does not say ready either. Answers the shell and the
  // incoming frame.
  async function watchdogFiresMidNavigation(
    token: (app: string) => Promise<Record<string, unknown>> = heldToken()
      .token
  ) {
    vi.useFakeTimers()
    const shell = boot({ app: 'feeds-entity', token })
    await shell.settle()
    vi.advanceTimersByTime(READY_TIMEOUT_MS - 1000)
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    vi.advanceTimersByTime(1000)
    await shell.settle()
    const frame = document.getElementById('app-frame') as HTMLIFrameElement
    expect(frame).not.toBe(shell.iframe)
    return { shell, frame }
  }

  const READY_TIMEOUT_MS = 10000

  it('leaves the cross-app guard up, so a guarded request stays refused', async () => {
    // Every mint answers, so the incoming frame's 'ready' below can complete
    // the navigation.
    const { shell, frame } = await watchdogFiresMidNavigation((app) =>
      Promise.resolve({ app: app + '-entity', token: 'token' })
    )

    // Asked on the incoming frame's own channel, the one the shell answers.
    const heard: Record<string, unknown>[] = []
    offerChannel(frame, {
      heard: (message) => heard.push(message as Record<string, unknown>),
    })
    askOnChannel(frame, { type: 'clipboard.write', id: 1, text: 'x' })
    await shell.settle()

    // handleClipboardWrite answers nothing while `navigating` holds. A reply
    // here means the guard the other handlers share is down.
    expect(heard.filter((m) => m.type === 'clipboard.result')).toEqual([])

    // The same request is answered (refused: no gesture) once the navigation
    // completes, so the silence above was the guard's.
    const event = new MessageEvent('message', { data: { type: 'ready' } })
    Object.defineProperty(event, 'source', { value: frame.contentWindow })
    window.dispatchEvent(event)
    await shell.settle()
    askOnChannel(frame, { type: 'clipboard.write', id: 2, text: 'x' })
    await shell.settle()
    expect(heard.filter((m) => m.type === 'clipboard.result')).toEqual([
      { type: 'clipboard.result', id: 2, ok: false },
    ])
  })

  it('leaves the outgoing frame dimmed and non-interactive', async () => {
    const { shell, frame } = await watchdogFiresMidNavigation()

    // swapIframe dims the outgoing frame and keeps the incoming one hidden
    // behind it until the incoming one is ready. Completing a transition it
    // does not own tears the outgoing frame down and shows the incoming one
    // before its page has said it is ready.
    expect(shell.iframe.isConnected).toBe(true)
    expect(shell.iframe.style.pointerEvents).toBe('none')
    expect(shell.iframe.style.opacity).toBe('0.6')
    expect(frame.style.visibility).toBe('hidden')
  })

  it('still completes the transition it DOES own', async () => {
    vi.useFakeTimers()
    const shell = boot()
    const progress = document.getElementById('shell-progress') as HTMLElement
    expect(progress.style.opacity).toBe('1')

    // No navigation, so the epoch has not moved and this timer owns the
    // transition: a frame that never sends 'ready' must still be rescued.
    vi.advanceTimersByTime(READY_TIMEOUT_MS)
    await shell.settle()

    expect(progress.style.opacity).toBe('0')
  })
})

// `language-set` is sent by lib/web's shellSetLanguage, which ships in every
// app's bundle. It used to make the shell write an origin-wide mochi_language
// cookie — the capability a.cookie.* was removed to close. The server now
// writes that cookie from /_/shell; the shell only broadcasts.
describe('shell language-set: broadcasts, never writes a cookie', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // What /_/shell answers: the language the user saved, which the app that
  // posts language-set has written before it posts.
  let server: Record<string, unknown> | null = { language: 'fr' }
  beforeEach(() => {
    server = { language: 'fr' }
  })
  const answered = () => server

  const shellReads = () =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).indexOf('/_/shell') >= 0).length

  const changes = (shell: ReturnType<typeof boot>) =>
    shell.posted.filter((m) => m.type === 'language-change')

  it('does not write mochi_language', async () => {
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()

    shell.send({ type: 'language-set', language: 'fr' })
    await shell.settle()

    expect(document.cookie).not.toContain('mochi_language')
  })

  it('broadcasts the language the server answers, not the one the app posted', async () => {
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()
    server = { language: 'de', direction: 'ltr' }

    // Any app may post this: its value must reach no other app.
    shell.send({ type: 'language-set', language: 'fr' })
    await shell.settle()

    expect(changes(shell)).toEqual([
      { type: 'language-change', language: 'de', direction: 'ltr' },
    ])
    expect(localStorage.getItem('mochi:language')).toBe('de')
  })

  it("hands the next app the server's language and its direction in the init", async () => {
    const frames = watch_frames()
    server = { language: 'en', direction: 'ltr' }
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()
    server = { language: 'ar', direction: 'rtl' }
    shell.send({ type: 'language-set', language: 'fr' })
    await shell.settle()

    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    const next = document.getElementById('app-frame') as HTMLIFrameElement
    const ready = new MessageEvent('message', {
      data: { type: 'ready', path: '/settings/' },
    })
    Object.defineProperty(ready, 'source', { value: next.contentWindow })
    window.dispatchEvent(ready)
    await shell.settle()

    const init = frames
      .flatMap((f) => f.messages.filter((m) => m.type === 'init'))
      .pop()
    expect(init?.language).toBe('ar')
    expect(init?.direction).toBe('rtl')
  })

  it('gives the first init the direction /_/shell answered with the language', async () => {
    const frames = watch_frames()
    server = { language: 'ckb', direction: 'rtl' }
    const shell = boot({ app: 'feeds-entity', shell: answered })
    shell.send({ type: 'ready' })
    await shell.settle()
    const init = frames
      .flatMap((f) => f.messages.filter((m) => m.type === 'init'))
      .pop()
    expect(init?.language).toBe('ckb')
    expect(init?.direction).toBe('rtl')
  })

  it('keeps the language it has when the server cannot answer', async () => {
    server = { language: 'en' }
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()
    localStorage.setItem('mochi:language', 'en')
    server = null

    shell.send({ type: 'language-set', language: 'fr' })
    await shell.settle()

    expect(changes(shell)).toEqual([])
    expect(localStorage.getItem('mochi:language')).toBe('en')
  })

  it('installs the answer to the last change, whichever answer lands last', async () => {
    const held: Array<(answer: Record<string, unknown>) => void> = []
    let holding = false
    const shell = boot({
      app: 'feeds-entity',
      shell: () =>
        holding
          ? new Promise((resolve) => {
              held.push(resolve)
            })
          : { language: 'en' },
    })
    await shell.start()
    holding = true

    shell.send({ type: 'language-set', language: 'de' })
    shell.send({ type: 'language-set', language: 'fr' })
    await shell.settle()
    expect(held.length).toBe(2)
    // The second read answers first; the first, read before the user's
    // second change was saved, lands after it.
    held[1]({ language: 'fr' })
    await shell.settle()
    held[0]({ language: 'de' })
    await shell.settle()

    expect(changes(shell).map((m) => m.language)).toEqual(['fr'])
    expect(localStorage.getItem('mochi:language')).toBe('fr')
  })

  it('refuses a tag it cannot parse, rather than storing it', async () => {
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()
    localStorage.setItem('mochi:language', 'en')
    const before = shellReads()

    // Each of these reaches localStorage and every open iframe if accepted.
    for (const bad of [
      'hello world',
      'EN-GB',
      'a'.repeat(1024),
      '',
      'en' + '-aa'.repeat(1000),
    ]) {
      shell.send({ type: 'language-set', language: bad })
    }
    // A non-string would previously be stored and re-broadcast as-is.
    shell.send({ type: 'language-set', language: { toString: () => 'en' } })
    await shell.settle()

    expect(changes(shell)).toEqual([])
    expect(localStorage.getItem('mochi:language')).toBe('en')
    // Not a report of a change: nothing is asked of the server.
    expect(shellReads()).toBe(before)
  })

  it('refuses a tag the server answers that it cannot parse', async () => {
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()
    localStorage.setItem('mochi:language', 'en')
    server = { language: 'EN GB' }

    shell.send({ type: 'language-set', language: 'fr' })
    await shell.settle()

    expect(changes(shell)).toEqual([])
    expect(localStorage.getItem('mochi:language')).toBe('en')
  })

  it('accepts the tags the project actually ships', async () => {
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()

    for (const good of [
      'en',
      'pt-br',
      'zh-hant',
      'es-419',
      'en-x-pseudo-rtl',
    ]) {
      server = { language: good }
      shell.send({ type: 'language-set', language: good })
      await shell.settle()
    }

    expect(changes(shell).map((m) => m.language)).toEqual([
      'en',
      'pt-br',
      'zh-hant',
      'es-419',
      'en-x-pseudo-rtl',
    ])
    expect(localStorage.getItem('mochi:language')).toBe('en-x-pseudo-rtl')
  })

  it("turns the shell's own page to the language's direction", async () => {
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()
    // A core older than the direction field: the shell's own list decides.
    const direction = async (language: string) => {
      server = { language }
      shell.send({ type: 'language-set', language })
      await shell.settle()
      return document.documentElement.dir
    }
    expect(await direction('ckb')).toBe('rtl')
    // Kurmanji is written in Latin script; Sorani is ckb.
    expect(await direction('ku')).toBe('ltr')
    expect(await direction('ar')).toBe('rtl')
    expect(await direction('en')).toBe('ltr')
  })

  it('takes the direction core gives with the language over its own list', async () => {
    const shell = boot({ app: 'feeds-entity', shell: answered })
    await shell.start()
    server = { language: 'ku', direction: 'rtl' }

    shell.send({ type: 'language-set', language: 'ku' })
    await shell.settle()

    expect(document.documentElement.dir).toBe('rtl')
    expect(changes(shell)).toEqual([
      { type: 'language-change', language: 'ku', direction: 'rtl' },
    ])
  })
})

// The menu app's push and consent hooks need to know when the loaded app
// CHANGES, not merely what it currently is. Reading the global cannot tell an
// answer resolved for this app from one resolved after a navigation replaced
// it, so shell.js announces every write.
describe('shell app id: every change is announced', () => {
  // shell.js runs on the top window, which is jsdom's global here.
  function record() {
    const seen: Array<string | null> = []
    const listener = (event: Event) => {
      seen.push((event as CustomEvent).detail?.app ?? null)
    }
    window.addEventListener('mochi-shell-app-changed', listener)
    listeners.push(listener)
    return seen
  }
  let listeners: Array<(event: Event) => void> = []
  beforeEach(() => {
    listeners = []
    delete (window as unknown as { __mochi_shell?: unknown }).__mochi_shell
  })
  afterEach(() => {
    listeners.forEach((l) =>
      window.removeEventListener('mochi-shell-app-changed', l)
    )
  })

  // The default boot resolves no app id at all, so each of these names one.
  const perApp = {
    token: async (app: string) => ({
      app: `${app}-entity`,
      token: 'app-token',
    }),
  }

  it('announces the id when the first token resolves', async () => {
    const seen = record()
    const shell = boot(perApp)
    await shell.start()

    expect(seen).toEqual(['feeds-entity'])
  })

  it('announces the null and then the next app across a navigation', async () => {
    const shell = boot(perApp)
    await shell.start()
    const seen = record()

    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()

    // Null first: the outgoing app's id must not survive into the incoming
    // app's checks, and a consumer waiting on the change needs to see the gap.
    expect(seen).toEqual([null, 'settings-entity'])
  })

  it('says nothing for a navigation within the same app', async () => {
    const shell = boot(perApp)
    await shell.start()
    const seen = record()

    shell.send({ type: 'navigate', path: '/feeds/subscriptions' })
    await shell.settle()

    // The app did not change, so no consumer should be told that it did.
    expect(seen).toEqual([])
  })
})

describe('shell download: the app comes from the frame, not the top URL', () => {
  // The links the shell followed: what the browser was asked to save.
  let links: { href: string; download: string }[]

  beforeEach(() => {
    links = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
      function (this: HTMLAnchorElement) {
        links.push({ href: this.href, download: this.download })
      }
    )
  })

  afterEach(() => {
    vi.mocked(HTMLAnchorElement.prototype.click).mockRestore()
  })

  function followed(url: string) {
    return links.some((link) => link.href.includes(url))
  }

  it('follows a link to a URL in the frame stamped app', async () => {
    const shell = boot()
    await shell.start()

    shell.send({ type: 'download', id: 1, url: '/feeds/report.csv', name: 'report.csv' })
    await shell.settle()

    // THE POINT: the browser is handed the file's own address, which a
    // browser embedded in an app passes on to that app; a blob's it cannot.
    // It carries the marker core answers a redirect to with a refusal.
    expect(links).toEqual([
      {
        href: window.location.origin + '/feeds/report.csv?_download=1',
        download: 'report.csv',
      },
    ])
    // The bytes are not fetched here: the one request for the address is the
    // probe, a HEAD that follows no redirect, marked as the link is.
    const asked = vi
      .mocked(fetch)
      .mock.calls.filter(([u]) => String(u).includes('/feeds/report.csv'))
    expect(asked).toEqual([
      [
        window.location.origin + '/feeds/report.csv?_download=1',
        { method: 'HEAD', redirect: 'manual', credentials: 'same-origin' },
      ],
    ])
    expect(shell.posted).toContainEqual({
      type: 'download.result',
      id: 1,
      ok: true,
    })
  })

  // Answer the probe for url with response, or, given null, fail it as a
  // network error does.
  function probe(url: string, response: Record<string, unknown> | null) {
    const original = vi.mocked(fetch).getMockImplementation()
    vi.mocked(fetch).mockImplementation(((u: string, init?: RequestInit) =>
      String(u).includes(url)
        ? response === null
          ? Promise.reject(new TypeError('network'))
          : Promise.resolve(response)
        : original?.(u, init)) as typeof fetch)
  }

  it('follows no link for an address its app answers with a redirect', async () => {
    const shell = boot()
    await shell.start()
    // A redirect the browser was not let follow, as fetch answers it with
    // redirect: 'manual': followed by a link, it carried the user's cookie
    // to wherever the app chose.
    probe('/feeds/export', { type: 'opaqueredirect', ok: false, status: 0 })

    shell.send({ type: 'download', id: 4, url: '/feeds/export', name: 'x.zip' })
    await shell.settle()

    expect(followed('/feeds/export')).toBe(false)
    expect(shell.posted).toContainEqual({
      type: 'download.result',
      id: 4,
      ok: false,
    })
  })

  // The page hears a download the server refused, as it did when the shell
  // fetched the file itself, rather than being told it started.
  it.each([401, 403, 404, 500])(
    'follows no link for an address answered %i',
    async (status) => {
      const shell = boot()
      await shell.start()
      probe('/feeds/export', { type: 'basic', ok: false, status })

      shell.send({ type: 'download', id: 6, url: '/feeds/export', name: 'x.zip' })
      await shell.settle()

      expect(followed('/feeds/export')).toBe(false)
      expect(shell.posted).toContainEqual({
        type: 'download.result',
        id: 6,
        ok: false,
      })
    }
  )

  // The app's own query goes as it wrote it; core marks a request by any
  // _download=1 it carries, so one the app wrote itself does not unmark it.
  it("keeps the app's query and adds the marker after it", async () => {
    const shell = boot()
    await shell.start()

    shell.send({
      type: 'download',
      id: 7,
      url: '/feeds/export?format=csv&_download=0#top',
      name: 'x.csv',
    })
    await shell.settle()

    expect(links).toEqual([
      {
        href:
          window.location.origin +
          '/feeds/export?format=csv&_download=0&_download=1#top',
        download: 'x.csv',
      },
    ])
  })

  it('follows no link when the probe fails', async () => {
    const shell = boot()
    await shell.start()
    probe('/feeds/export', null)

    shell.send({ type: 'download', id: 5, url: '/feeds/export', name: 'x.zip' })
    await shell.settle()

    expect(followed('/feeds/export')).toBe(false)
    expect(shell.posted).toContainEqual({
      type: 'download.result',
      id: 5,
      ok: false,
    })
  })

  it('refuses a URL naming another app', async () => {
    const shell = boot()
    await shell.start()

    shell.send({ type: 'download', id: 2, url: '/settings/secrets.csv' })
    await shell.settle()

    expect(followed('/settings/secrets.csv')).toBe(false)
    expect(shell.posted).toContainEqual({
      type: 'download.result',
      id: 2,
      ok: false,
    })
  })

  it('refuses when the frame carries no app stamp', async () => {
    const shell = boot()
    await shell.start()
    // An unstamped frame must get nothing rather than whatever the top URL says.
    delete shell.iframe.dataset.app

    shell.send({ type: 'download', id: 3, url: '/feeds/report.csv' })
    await shell.settle()

    expect(followed('/feeds/report.csv')).toBe(false)
    expect(shell.posted).toContainEqual({
      type: 'download.result',
      id: 3,
      ok: false,
    })
  })
})

describe('shell title: typed and bounded', () => {
  it('takes a string', async () => {
    const shell = boot()
    await shell.start()
    shell.send({ type: 'title', title: 'Feeds' })
    await shell.settle()
    expect(document.title).toContain('Feeds')
  })

  it('ignores a non-string, rather than rendering [object Object]', async () => {
    const shell = boot()
    await shell.start()
    shell.send({ type: 'title', title: 'Feeds' })
    await shell.settle()

    shell.send({ type: 'title', title: { toString: () => 'evil' } })
    await shell.settle()
    expect(document.title).not.toContain('[object Object]')
    expect(document.title).toContain('Feeds')
  })

  it('caps an over-long title', async () => {
    const shell = boot()
    await shell.start()
    shell.send({ type: 'title', title: 'x'.repeat(5000) })
    await shell.settle()
    expect(document.title.length).toBeLessThanOrEqual(300)
  })
})

describe('shell navigate-back: never past the entry the shell started at', () => {
  it('refuses when the shell has pushed nothing', async () => {
    const shell = boot()
    await shell.start()
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})

    shell.send({ type: 'navigate-back' })
    await shell.settle()

    expect(back).not.toHaveBeenCalled()
    // THE POINT: the page is told, so it can go where it would instead; a
    // page closing on a silent refusal left the user on an empty screen.
    expect(shell.posted).toContainEqual({ type: 'navigate-back-refused' })
    back.mockRestore()
  })

  it('pops an entry the shell pushed, then refuses again', async () => {
    const shell = boot()
    await shell.start()
    shell.send({ type: 'navigate', path: '/feeds/subscriptions' })
    await shell.settle()

    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    shell.send({ type: 'navigate-back' })
    await shell.settle()
    expect(back).toHaveBeenCalledTimes(1)
    // A back the shell makes is no refusal.
    expect(shell.posted).not.toContainEqual({ type: 'navigate-back-refused' })

    // A loop must not walk the user off the site.
    for (let i = 0; i < 5; i++) shell.send({ type: 'navigate-back' })
    await shell.settle()
    expect(back).toHaveBeenCalledTimes(1)
    back.mockRestore()
  })
})

describe('shell storage.set: bounded so one app cannot fill the origin pool', () => {
  it('stores an ordinary value', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'storage.set', key: 'view', value: 'grid' })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:view')).toBe('grid')
  })

  it('refuses a value beyond the cap', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({
      type: 'storage.set',
      key: 'bulk',
      value: 'x'.repeat(200 * 1024),
    })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:bulk')).toBeNull()
  })

  it('refuses a non-string value', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'storage.set', key: 'n', value: 42 })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:n')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Token mints held until the test releases them, per app and in request
// order: the order in which late answers land is what the identity race
// exercises.
function deferredTokens() {
  const pending = new Map<
    string,
    Array<(data: Record<string, unknown>) => void>
  >()
  const token = (app: string) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const queue = pending.get(app) ?? []
      queue.push(resolve)
      pending.set(app, queue)
    })
  const release = (app: string) => {
    const resolve = pending.get(app)?.shift()
    if (!resolve) throw new Error('no pending mint for ' + app)
    resolve({ app: app + '-entity', token: app + '-token' })
  }
  const waiting = (app: string) => pending.get(app)?.length ?? 0
  return { token, release, waiting }
}

const shellAppId = () =>
  (window as { __mochi_shell?: { appId?: string | null } }).__mochi_shell
    ?.appId ?? null

// The app id every permission gate reads (mic, camera, passkeys, the consent
// dialog) is whatever the last token mint installed. An outgoing frame that
// posts 'ready' again during a navigation mints under the NEW epoch, so the
// epoch guard alone let its late answer overwrite the mounted app's id.
describe('shell ready: a late ready from the outgoing frame cannot re-install its app id', () => {
  afterEach(() => vi.restoreAllMocks())

  it("keeps the mounted app's id when the previous app's mint lands last", async () => {
    const mints = deferredTokens()
    const shell = boot({ token: mints.token })

    // Cross to settings. The shell mints for settings and swaps the frame
    // only once that resolves, so until then the feeds frame is still the
    // mounted one - and still the one the shell listens to.
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    expect(mints.waiting('settings')).toBe(1)
    // The outgoing frame posts its ready inside that window (a hostile app
    // picking its moment): a feeds mint, under the new epoch. (A repeated
    // 'ready' mints nothing at all, so the window needs its first.)
    shell.send({ type: 'ready' })
    await shell.settle()
    expect(mints.waiting('feeds')).toBe(1)

    mints.release('settings')
    await shell.settle()
    expect(shellAppId()).toBe('settings-entity')

    // The late feeds answer lands after settings is mounted.
    mints.release('feeds')
    await shell.settle()
    expect(shellAppId()).toBe('settings-entity')
  })
})

// The shell counts only its own pushes, but the browser's Back button pops
// entries too. Left uncounted, a navigate-back after the user already went
// back pops past the entry the shell started at - off the site.
describe('shell navigate-back: never below the entry the shell started at', () => {
  const popped = () =>
    new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => resolve(), { once: true })
    })

  // A popstate may re-create the iframe; post from whichever frame is mounted.
  const sendFromMounted = (data: Record<string, unknown>) => {
    const frame = document.getElementById('app-frame') as HTMLIFrameElement
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: frame.contentWindow })
    window.dispatchEvent(event)
  }

  it('does not pop again after the user already went back to the start', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'navigate', path: '/feeds/deeper' })
    await shell.settle()
    expect(shell.path()).toBe('/feeds/deeper')

    // The user presses Back: the top window pops on its own, and the shell
    // only learns of it through popstate.
    const back = popped()
    window.history.back()
    await back
    await shell.settle()
    expect(shell.path()).toBe(HOME)

    const backs = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    sendFromMounted({ type: 'navigate-back' })
    await shell.settle()
    expect(backs).not.toHaveBeenCalled()
    backs.mockRestore()
  })

  it('still pops an entry the app itself pushed', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'navigate', path: '/feeds/deeper' })
    await shell.settle()

    const backs = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    shell.send({ type: 'navigate-back' })
    await shell.settle()
    expect(backs).toHaveBeenCalledTimes(1)
    backs.mockRestore()
  })
})

// The clipboard proxy writes from the trusted top document, which some
// engines allow without a gesture where the sandboxed frame never is. The
// frame's own click activates this window too, so the gesture is checkable.
describe('shell clipboard proxy', () => {
  function stubClipboard(activation: boolean | undefined) {
    const writes: unknown[] = []
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (text: unknown) => {
          writes.push(text)
          return Promise.resolve()
        },
      },
      configurable: true,
    })
    if (activation === undefined) {
      delete (navigator as { userActivation?: unknown }).userActivation
    } else {
      Object.defineProperty(navigator, 'userActivation', {
        value: { isActive: activation },
        configurable: true,
      })
    }
    return writes
  }

  afterEach(() => {
    delete (navigator as { clipboard?: unknown }).clipboard
    delete (navigator as { userActivation?: unknown }).userActivation
  })

  const answer = (posted: Record<string, unknown>[], id: number) =>
    posted.find((m) => m.type === 'clipboard.result' && m.id === id) as
      { ok: boolean } | undefined

  it('writes when the request rides on a user gesture', async () => {
    const writes = stubClipboard(true)
    const shell = boot()
    shell.send({ type: 'clipboard.write', id: 1, text: 'copied' })
    await shell.settle()
    expect(writes).toEqual(['copied'])
    expect(answer(shell.posted, 1)?.ok).toBe(true)
  })

  it('refuses without a gesture, and still answers so the app does not hang', async () => {
    const writes = stubClipboard(false)
    const shell = boot()
    shell.send({ type: 'clipboard.write', id: 2, text: 'planted' })
    await shell.settle()
    expect(writes).toEqual([])
    expect(answer(shell.posted, 2)?.ok).toBe(false)
  })

  it('refuses where the browser cannot vouch for a gesture at all', async () => {
    const writes = stubClipboard(undefined)
    const shell = boot()
    shell.send({ type: 'clipboard.write', id: 3, text: 'planted' })
    await shell.settle()
    expect(writes).toEqual([])
    expect(answer(shell.posted, 3)?.ok).toBe(false)
  })

  it('refuses a payload that is not a string, or is oversized', async () => {
    const writes = stubClipboard(true)
    const shell = boot()
    shell.send({ type: 'clipboard.write', id: 4 })
    shell.send({
      type: 'clipboard.write',
      id: 5,
      text: 'x'.repeat(256 * 1024 + 1),
    })
    await shell.settle()
    // Before the type check, a missing text reached writeText as undefined
    // and landed on the clipboard as the string "undefined".
    expect(writes).toEqual([])
    expect(answer(shell.posted, 4)?.ok).toBe(false)
    expect(answer(shell.posted, 5)?.ok).toBe(false)
  })
})

// The per-write cap bounds one message; the per-app quota bounds what an app
// holds in total, so a loop over fresh keys cannot fill the origin's pool
// and fail every later write - the shell's own included.
describe('shell storage proxy bounds each app', () => {
  afterEach(() => localStorage.clear())
  // Four of these fit under the 256 KB quota; a fifth does not.
  const big = 'v'.repeat(60 * 1024)

  it('refuses a write past the quota and admits it again after a remove', async () => {
    const shell = boot({ app: 'feeds-entity' })
    for (let i = 0; i < 4; i++)
      shell.send({ type: 'storage.set', key: 'k' + i, value: big })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:k3')).toBe(big)

    shell.send({ type: 'storage.set', key: 'k4', value: big })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:k4')).toBeNull()

    shell.send({ type: 'storage.remove', key: 'k0' })
    shell.send({ type: 'storage.set', key: 'k4', value: big })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:k4')).toBe(big)
  })

  it('counts what the app already held before this shell loaded', async () => {
    for (let i = 0; i < 4; i++)
      localStorage.setItem('app:feeds-entity:old' + i, big)
    const shell = boot({ app: 'feeds-entity' })
    shell.send({ type: 'storage.set', key: 'more', value: big })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:more')).toBeNull()
  })

  it('counts what moved to the id from under the path', async () => {
    for (let i = 0; i < 4; i++) localStorage.setItem('app:feeds:old' + i, big)
    const shell = boot({ app: 'feeds-entity' })
    shell.send({ type: 'storage.set', key: 'more', value: big })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:old3')).toBe(big)
    expect(localStorage.getItem('app:feeds-entity:more')).toBeNull()
  })

  it('counts what a later refresh moves to the id', async () => {
    vi.useFakeTimers()
    try {
      const shell = boot({ app: 'feeds-entity' })
      shell.send({ type: 'ready' })
      await shell.settle() // the 10-minute refresh armed
      for (let i = 0; i < 3; i++)
        shell.send({ type: 'storage.set', key: 'k' + i, value: big })
      await shell.settle()
      // A shell from before the id, still open in another tab, writes under
      // the path; the refresh's mint moves it after this shell has counted.
      localStorage.setItem('app:feeds:late', big)
      vi.advanceTimersByTime(10 * 60 * 1000)
      await shell.settle()
      expect(localStorage.getItem('app:feeds-entity:late')).toBe(big)
      shell.send({ type: 'storage.set', key: 'more', value: big })
      await shell.settle()
      expect(localStorage.getItem('app:feeds-entity:more')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not charge one app for another's keys", async () => {
    for (let i = 0; i < 4; i++)
      localStorage.setItem('app:settings-entity:old' + i, big)
    const shell = boot({ app: 'feeds-entity' })
    shell.send({ type: 'storage.set', key: 'mine', value: big })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:mine')).toBe(big)
  })

  it('charges an overwrite for the difference, not the sum', async () => {
    const shell = boot({ app: 'feeds-entity' })
    for (let i = 0; i < 4; i++)
      shell.send({ type: 'storage.set', key: 'k' + i, value: big })
    // Same size, different bytes: a refused overwrite leaves the old value,
    // which the assertion must be able to tell from the new one.
    const replacement = 'w'.repeat(big.length)
    shell.send({ type: 'storage.set', key: 'k3', value: replacement })
    await shell.settle()
    expect(localStorage.getItem('app:feeds-entity:k3')).toBe(replacement)
  })
})

// A page with unsaved edits says so, and the shell asks it before back,
// forward or a cross-app link replaces the frame. An unload, which the
// sandboxed page cannot prompt for, gets the browser's own prompt.
describe('shell leave guard: a page with unsaved edits is asked first', () => {
  const popped = () =>
    new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => resolve(), { once: true })
    })

  const frame = () => document.getElementById('app-frame') as HTMLIFrameElement

  const sendFromMounted = (data: Record<string, unknown>) => {
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: frame().contentWindow })
    window.dispatchEvent(event)
  }

  // Every test boots a fresh shell into the same window, and earlier shells'
  // listeners stay on it, so an unload is put only to this shell's own.
  let unloads: EventListener[] = []
  const unloadPrevented = () => {
    const event = new Event('beforeunload', { cancelable: true })
    for (const listener of unloads) listener(event)
    return event.defaultPrevented
  }
  beforeEach(() => {
    unloads = []
    const add = window.addEventListener.bind(window)
    vi.spyOn(window, 'addEventListener').mockImplementation(((
      type: string,
      listener: EventListener,
      options?: boolean | AddEventListenerOptions
    ) => {
      if (type === 'beforeunload') unloads.push(listener)
      add(type, listener, options)
    }) as typeof window.addEventListener)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // The shell pushes an entry, the page reports edits, then Back is pressed.
  // The shell walks forward again to the page, so two popstates arrive.
  async function backWithEdits() {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'navigate', path: '/feeds/deeper' })
    await shell.settle()
    shell.send({ type: 'unsaved', value: true })
    const mounted = frame()
    const back = popped()
    window.history.back()
    await back
    const restored = popped()
    await restored
    await shell.settle()
    return { shell, mounted }
  }

  it('steps back to the page and asks it instead of leaving', async () => {
    const { shell, mounted } = await backWithEdits()
    expect(shell.path()).toBe('/feeds/deeper')
    expect(frame()).toBe(mounted)
    expect(shell.posted).toContainEqual({ type: 'leave-request' })
  })

  it('takes the step once the page says leave', async () => {
    const { shell, mounted } = await backWithEdits()
    const again = popped()
    sendFromMounted({ type: 'leave-answer', proceed: true })
    await again
    await shell.settle()
    expect(shell.path()).toBe(HOME)
    expect(frame()).not.toBe(mounted)
  })

  it('stays when the page says stay', async () => {
    const { shell, mounted } = await backWithEdits()
    const go = vi.spyOn(window.history, 'go')
    sendFromMounted({ type: 'leave-answer', proceed: false })
    await shell.settle()
    expect(go).not.toHaveBeenCalled()
    expect(shell.path()).toBe('/feeds/deeper')
    expect(frame()).toBe(mounted)
    go.mockRestore()
  })

  it('holds a cross-app link until the page answers', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'unsaved', value: true })
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    expect(shell.path()).toBe(HOME)
    expect(shell.tokenApps).not.toContain('settings')
    expect(shell.posted).toContainEqual({ type: 'leave-request' })

    shell.send({ type: 'leave-answer', proceed: true })
    await shell.settle()
    expect(shell.path()).toBe('/settings/')
  })

  it('lets a second attempt through, so a silent page cannot trap the user', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'unsaved', value: true })
    shell.send({ type: 'navigate-external', url: '/settings/' })
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    expect(shell.path()).toBe('/settings/')
  })

  it('lets the next attempt through soon after the page says stay, so a page that always says stay cannot trap the user', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'unsaved', value: true })
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    // Answered at once, with nothing shown to the user.
    shell.send({ type: 'leave-answer', proceed: false })
    await shell.settle()
    expect(shell.path()).toBe(HOME)

    shell.posted.length = 0
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    expect(shell.path()).toBe('/settings/')
    expect(shell.posted).not.toContainEqual({ type: 'leave-request' })
  })

  it('lets a back through soon after the page says stay, without walking back to it', async () => {
    const { shell, mounted } = await backWithEdits()
    sendFromMounted({ type: 'leave-answer', proceed: false })
    await shell.settle()
    expect(shell.path()).toBe('/feeds/deeper')

    const go = vi.spyOn(window.history, 'go')
    shell.posted.length = 0
    const back = popped()
    window.history.back()
    await back
    await shell.settle()
    expect(go).not.toHaveBeenCalled()
    expect(shell.path()).toBe(HOME)
    expect(frame()).not.toBe(mounted)
    go.mockRestore()
  })

  it('asks again once the moment has passed', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(1_000_000)
    shell.send({ type: 'unsaved', value: true })
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    shell.send({ type: 'leave-answer', proceed: false })
    await shell.settle()

    // Long after: the user's next attempt is a new one, and the page is
    // asked again.
    now.mockReturnValue(1_000_000 + 60_000)
    shell.posted.length = 0
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    expect(shell.path()).toBe(HOME)
    expect(shell.posted).toContainEqual({ type: 'leave-request' })
  })

  it('prompts on an unload only while the page holds edits, and forgets them with the frame', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    expect(unloadPrevented()).toBe(false)
    shell.send({ type: 'unsaved', value: true })
    expect(unloadPrevented()).toBe(true)
    shell.send({ type: 'unsaved', value: false })
    expect(unloadPrevented()).toBe(false)

    shell.send({ type: 'unsaved', value: true })
    shell.send({ type: 'navigate-external', url: '/feeds/other' })
    shell.send({ type: 'leave-answer', proceed: true })
    await shell.settle()
    expect(shell.path()).toBe('/feeds/other')
    expect(unloadPrevented()).toBe(false)
  })

  it("does not carry a page's edits into the next one when a step cannot be undone", async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    // An entry the shell did not push records no depth, so a step between it
    // and the start is no change of depth, and cannot be walked back.
    window.history.pushState(null, '', '/feeds/elsewhere')
    shell.send({ type: 'unsaved', value: true })
    const back = popped()
    window.history.back()
    await back
    await shell.settle()
    expect(shell.path()).toBe(HOME)
    expect(unloadPrevented()).toBe(false)
  })

  it('leaves without asking when nothing is unsaved', async () => {
    const shell = boot({ app: 'feeds-entity' })
    await shell.start()
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    expect(shell.path()).toBe('/settings/')
    expect(shell.posted).not.toContainEqual({ type: 'leave-request' })
  })
})

// A frame can navigate itself - a protocol-relative link, a form post, a
// location assignment - and stays the same window, so the shell, which cannot
// see where an opaque-origin frame went, used to hand the next page the first
// app's year-long token on its 'ready', and keep refreshing it. A page sends
// 'ready' once; a second, or one naming another app's path, is a page the
// shell did not load, and it gets nothing: the shell loads the path it names
// in a new frame, for whichever app that is.
describe('shell: a frame that navigates itself gets nothing', () => {
  afterEach(() => vi.useRealTimers())

  const current = () =>
    document.getElementById('app-frame') as HTMLIFrameElement
  const inits = (posted: Record<string, unknown>[]) =>
    posted.filter((m) => m.type === 'init' || m.type === 'token-refresh')

  it('answers a second ready with no token, and loads the page it names in a new frame', async () => {
    const shell = boot()
    await shell.start()
    expect(shell.tokenApps).toEqual(['feeds'])

    // The feeds frame now holds another app's page, which says where it is.
    shell.send({ type: 'ready', path: '/settings/profile' })
    await shell.settle()

    expect(inits(shell.posted)).toEqual([])
    expect(current()).not.toBe(shell.iframe)
    expect(current().dataset.app).toBe('settings')
    expect(shell.path()).toBe('/settings/profile')
    // The only new mint is the shell's own, for the frame it made.
    expect(shell.tokenApps).toEqual(['feeds', 'settings'])
  })

  it('reloads where the shell had it when the page names no path', async () => {
    const shell = boot()
    await shell.start()

    // An older bundle sends no path.
    shell.send({ type: 'ready' })
    await shell.settle()

    expect(inits(shell.posted)).toEqual([])
    expect(current()).not.toBe(shell.iframe)
    expect(current().dataset.app).toBe('feeds')
    expect(shell.path()).toBe(HOME)
  })

  it('reloads where the shell had it when the path names another origin', async () => {
    const shell = boot()
    await shell.start()

    shell.send({ type: 'ready', path: '//evil.example/settings/' })
    await shell.settle()

    expect(inits(shell.posted)).toEqual([])
    expect(current().dataset.app).toBe('feeds')
    expect(shell.path()).toBe(HOME)
  })

  it('answers a first ready naming another app with no token either', async () => {
    const shell = boot()

    // The page the feeds frame loaded is another app's - a redirect took it
    // there - and it says so.
    shell.send({ type: 'ready', path: '/settings/' })
    await shell.settle()

    expect(inits(shell.posted)).toEqual([])
    // The feeds mint was the frame's own, made with it, and never reaches the
    // page; the settings one is the new frame's.
    expect(shell.tokenApps).toEqual(['feeds', 'settings'])
    expect(current().dataset.app).toBe('settings')
  })

  // With no navigation in flight, as on the page the shell first loaded: the
  // address that redirected stayed under the page it led to, and Back went
  // to it, only to be redirected again.
  it('puts a first page a redirect moved in place of the address that redirected', async () => {
    const shell = boot()
    const depth = history.length

    shell.send({ type: 'ready', path: '/settings/' })
    await shell.settle()

    expect(shell.path()).toBe('/settings/')
    expect(history.length).toBe(depth)
    expect(current().dataset.app).toBe('settings')
  })

  it('still answers a first ready naming its own app', async () => {
    const shell = boot()
    shell.send({ type: 'ready', path: '/feeds/?_shell=1' })
    await shell.settle()

    expect(shell.posted.filter((m) => m.type === 'init')).toHaveLength(1)
    expect(current()).toBe(shell.iframe)
  })

  it('drops the answer for a page that left while its token was minted', async () => {
    const mints = deferredTokens()
    const shell = boot({ token: mints.token })
    shell.send({ type: 'ready', path: HOME })
    await shell.settle()

    // The page goes before its token arrives; the window will hold the next.
    shell.send({ type: 'leaving' })
    mints.release('feeds')
    await shell.settle()

    expect(inits(shell.posted)).toEqual([])
  })

  it('drops it too when only the frame loading again says so', async () => {
    const mints = deferredTokens()
    const shell = boot({ token: mints.token })
    shell.send({ type: 'ready', path: HOME })
    await shell.settle()

    // An older bundle sends no 'leaving'. The first load is the frame's own
    // page; a second is a page the shell did not load.
    shell.iframe.dispatchEvent(new Event('load'))
    shell.iframe.dispatchEvent(new Event('load'))
    mints.release('feeds')
    await shell.settle()

    expect(inits(shell.posted)).toEqual([])
  })

  it('leaves a cross-app navigation in flight to replace the frame', async () => {
    const mints = deferredTokens()
    const shell = boot({ token: mints.token })
    shell.send({ type: 'ready', path: HOME })
    mints.release('feeds')
    await shell.settle()

    // Crossing to settings replaces the frame at once.
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    const settings = current()
    expect(settings).not.toBe(shell.iframe)
    expect(settings.dataset.app).toBe('settings')

    // The feeds frame's page reloads while it is still on screen: it gets
    // nothing, and starts no navigation of its own.
    shell.send({ type: 'ready', path: HOME })
    mints.release('settings')
    await shell.settle()
    expect(current()).toBe(settings)
    expect(
      inits(shell.posted).filter((m) => m.token === 'feeds-token')
    ).toHaveLength(1)
    expect(mints.waiting('feeds')).toBe(0)
  })

  it('stops refreshing the token once the page has gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const shell = boot()
    await shell.start()

    shell.send({ type: 'leaving' })
    await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
    await shell.settle()

    expect(inits(shell.posted)).toEqual([])
  })

  it('keeps refreshing the token while the page stays', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const shell = boot()
    await shell.start()

    // Its own first load is not a new page.
    shell.iframe.dispatchEvent(new Event('load'))
    await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
    await shell.settle()

    expect(shell.posted.filter((m) => m.type === 'token-refresh')).toHaveLength(
      1
    )
  })
})

// The token used to be minted only once the frame's page said ready, and a
// cross-app switch waited for a first mint before it even made the new frame,
// whose page then minted again: two round trips in series. Each frame now
// mints for the app it was made for as it is made, and its 'ready' is
// answered with that mint.
// A frame's first page is handed its app's token only as the page the shell
// asked for: one whose address carries the shell's secret, which its shim
// offers back with the page's own channel (iframe-shim.js). A redirect, or the
// frame navigating before its first page said ready, can put another page of
// this server there, and that page may name any path.
describe('shell token: only to the page the shell asked for', () => {
  afterEach(() => vi.useRealTimers())
  const current = () =>
    document.getElementById('app-frame') as HTMLIFrameElement
  const sendFrom = (
    frame: HTMLIFrameElement,
    data: Record<string, unknown>
  ) => {
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: frame.contentWindow })
    window.dispatchEvent(event)
  }
  const ofType = (messages: unknown[], type: string) =>
    (messages as Record<string, unknown>[]).filter((m) => m.type === type)

  it('puts the secret in the frame’s address, and keeps it from the address bar', async () => {
    const shell = boot()
    const address = new URL(shell.iframe.src)
    expect(address.searchParams.get('_shell')).toBe('1')
    expect(address.searchParams.get('_frame')).toMatch(/^[0-9a-f]{32}$/)

    shell.send({
      type: 'navigate',
      path: '/feeds/x?_shell=1&_frame=' + address.searchParams.get('_frame'),
    })
    await shell.settle()
    expect(shell.path()).toBe('/feeds/x')
  })

  it('answers the first ready on the page’s own channel, not the frame’s window', async () => {
    frameShim.enabled = false
    const shell = boot()
    const heard: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => heard.push(message) })
    shell.send({ type: 'ready' })
    await shell.settle()

    // THE POINT: the token goes where only this page hears it.
    expect(ofType(heard, 'init')).toMatchObject([{ token: 'app-token' }])
    expect(ofType(shell.posted, 'init')).toEqual([])
  })

  it.each([
    ['offers no channel', undefined],
    ['offers another secret', 'not-the-secret'],
    ['offers no secret', null],
  ] as const)(
    'hands nothing to a first page that %s',
    async (_name, secret) => {
      frameShim.enabled = false
      const shell = boot()
      const heard: unknown[] = []
      if (secret !== undefined) {
        offerChannel(shell.iframe, {
          secret,
          heard: (message) => heard.push(message),
        })
      }
      shell.send({ type: 'ready', path: HOME })
      await shell.settle()

      expect(ofType(heard, 'init')).toEqual([])
      expect(ofType(shell.posted, 'init')).toEqual([])
      // Naming the very path its frame was made for, it is left as it is:
      // loading that again arrives at the same page.
      expect(current()).toBe(shell.iframe)
    }
  )

  it('loads the path a redirected page names in a new frame, at most twice', async () => {
    frameShim.enabled = false
    const shell = boot()
    // A redirect put another page in the frame; it names its own path.
    shell.send({ type: 'ready', path: '/feeds/other' })
    await shell.settle()
    const second = current()
    expect(second).not.toBe(shell.iframe)
    expect(new URL(second.src).pathname).toBe('/feeds/other')

    // That one redirects too, and so does the next.
    sendFrom(second, { type: 'ready', path: '/feeds/third' })
    await shell.settle()
    const third = current()
    expect(third).not.toBe(second)
    sendFrom(third, { type: 'ready', path: '/feeds/fourth' })
    await shell.settle()
    // THE POINT: a page that keeps arriving is not loaded again for ever.
    expect(current()).toBe(third)
  })

  it('gives each frame a secret of its own, which opens no other frame', async () => {
    frameShim.enabled = false
    const shell = boot()
    const first = new URL(shell.iframe.src).searchParams.get('_frame')
    offerChannel(shell.iframe)
    askOnChannel(shell.iframe, { type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    const settings = current()
    expect(settings).not.toBe(shell.iframe)
    expect(new URL(settings.src).searchParams.get('_frame')).not.toBe(first)

    // A page in the settings frame offers the feeds frame's secret, as a page
    // of an app opened earlier in this shell could.
    const heard: unknown[] = []
    offerChannel(settings, {
      secret: first,
      heard: (message) => heard.push(message),
    })
    sendFrom(settings, { type: 'ready', path: '/settings/' })
    await shell.settle()
    // THE POINT: a secret is good for its own frame and no other.
    expect(ofType(heard, 'init')).toEqual([])
  })

  it('takes no other channel once the frame’s page is answered', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    frameShim.enabled = false
    const shell = boot()
    const answered: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => answered.push(message) })
    shell.send({ type: 'ready' })
    await shell.settle()
    expect(ofType(answered, 'init')).toHaveLength(1)

    // A page the frame holds after it offers a channel with the secret.
    const later: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => later.push(message) })
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    await shell.settle()
    // THE POINT: the refresh goes on the channel of the page it answered.
    expect(ofType(later, 'token-refresh')).toEqual([])
    expect(ofType(answered, 'token-refresh')).toHaveLength(1)
  })

  it('loads a redirected first page where it says it is during a cross-app navigation, replacing the top entry', async () => {
    frameShim.enabled = false
    const shell = boot()
    offerChannel(shell.iframe)
    askOnChannel(shell.iframe, { type: 'navigate-external', url: '/settings' })
    await shell.settle()
    const settings = current()
    const depth = history.length
    // The server answered /settings with a redirect to /settings/, which
    // lost the frame's secret.
    sendFrom(settings, { type: 'ready', path: '/settings/' })
    await shell.settle()

    const again = current()
    expect(again).not.toBe(settings)
    expect(new URL(again.src).pathname).toBe('/settings/')
    // The page on screen stays until the reloaded one is ready; the frame
    // never shown goes.
    expect(shell.iframe.isConnected).toBe(true)
    expect(settings.isConnected).toBe(false)
    expect(shell.path()).toBe('/settings/')
    // THE POINT: back from here does not return to the address that
    // redirects, which would only redirect again.
    expect(history.length).toBe(depth)

    // The page asked for there is answered.
    const heard: unknown[] = []
    offerChannel(again, { heard: (message) => heard.push(message) })
    sendFrom(again, { type: 'ready', path: '/settings/' })
    await shell.settle()
    expect(ofType(heard, 'init')).toHaveLength(1)
  })

  it('counts such frames by navigation, not for the whole shell page', async () => {
    frameShim.enabled = false
    const shell = boot()
    // Two in a row, charging a count a later page should not inherit.
    shell.send({ type: 'ready', path: '/feeds/a' })
    await shell.settle()
    sendFrom(current(), { type: 'ready', path: '/feeds/b' })
    await shell.settle()

    // A fresh navigation, whose page is redirected once. The frame's page
    // offers its channel, without which the navigation is refused.
    const feeds = current()
    offerChannel(feeds)
    askOnChannel(feeds, { type: 'navigate-external', url: '/settings' })
    await shell.settle()
    const settings = current()
    // The frame the navigation made, not the feeds frame: its 'ready'
    // naming /settings/ is then a redirect judged with a fresh count.
    expect(new URL(settings.src).pathname).toBe('/settings')
    sendFrom(settings, { type: 'ready', path: '/settings/' })
    await shell.settle()
    // THE POINT: it is loaded where it says it is all the same.
    expect(current()).not.toBe(settings)
    expect(new URL(current().src).pathname).toBe('/settings/')
  })

  it('keeps an encoded spelling of the markers from the address bar', async () => {
    const shell = boot()
    shell.send({ type: 'navigate', path: '/feeds/x?a=1&%5Fframe=1&_sh%65ll=1' })
    await shell.settle()
    expect(shell.path()).toBe('/feeds/x?a=1')
  })

  it.each([
    [
      'the app’s storage',
      { type: 'storage.get', id: 1, key: 'k' },
      'storage.result',
      { id: 1, value: null },
    ],
    [
      'the microphone',
      { type: 'mic.probe', requestId: 2 },
      'mic.probe.result',
      { requestId: 2, supported: false },
    ],
    [
      'the camera',
      { type: 'camera.probe', requestId: 3 },
      'camera.probe.result',
      { requestId: 3, supported: false },
    ],
  ] as const)(
    'answers a request for %s on the page’s channel and refuses it through the window',
    async (_name, request, answer, refusal) => {
      frameShim.enabled = false
      // The app's id resolved, which its storage is keyed on.
      const shell = boot({ app: 'feeds-entity' })
      const heard: unknown[] = []
      offerChannel(shell.iframe, { heard: (message) => heard.push(message) })
      shell.send({ type: 'ready' })
      await shell.settle()

      // THE POINT: through the frame's window, which whatever page the frame
      // holds can post to, it is refused, and the refusal carries nothing but
      // the asker's own id.
      shell.send({ ...request })
      await shell.settle()
      expect(ofType(heard, answer)).toEqual([])
      expect(ofType(shell.posted, answer)).toEqual([
        { type: answer, ...refusal },
      ])

      askOnChannel(shell.iframe, { ...request })
      await shell.settle()
      expect(ofType(heard, answer)).toHaveLength(1)
      expect(ofType(shell.posted, answer)).toHaveLength(1)
    }
  )

  it('hands a grant’s or push’s request on the channel to the menu app, and none through the window', async () => {
    frameShim.enabled = false
    const shell = boot()
    const heard: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => heard.push(message) })
    const handed: Array<{ data: unknown; reply: (message: unknown) => void }> =
      []
    const listen = (event: Event) => handed.push((event as CustomEvent).detail)
    window.addEventListener('mochi-frame-request', listen)
    try {
      const request = { type: 'request-permission', id: 7, permission: 'x' }
      shell.send(request)
      expect(handed).toEqual([])
      // Refused at once, so a page built before the channel is not left
      // waiting for a dialog that never comes.
      expect(ofType(shell.posted, 'permission-result')).toEqual([
        { type: 'permission-result', id: 7, result: 'denied' },
      ])

      askOnChannel(shell.iframe, request)
      expect(handed).toHaveLength(1)
      expect(handed[0].data).toEqual(request)
      // Its answer goes back on the channel.
      handed[0].reply({ type: 'permission-result', id: 7, result: 'granted' })
      expect(ofType(heard, 'permission-result')).toEqual([
        { type: 'permission-result', id: 7, result: 'granted' },
      ])
      expect(ofType(shell.posted, 'permission-result')).toHaveLength(1)
    } finally {
      window.removeEventListener('mochi-frame-request', listen)
    }
  })

  it('refuses a passkey, the clipboard, a download and the microphone through the window, touching none', async () => {
    frameShim.enabled = false
    const credentials = { get: vi.fn(), create: vi.fn() }
    const clipboard = { writeText: vi.fn(() => Promise.resolve()) }
    const getUserMedia = vi.fn()
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: credentials,
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: clipboard,
    })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    })
    // The links the shell followed, which is how it saves a file.
    const links: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
      function (this: HTMLAnchorElement) {
        links.push(this.href)
      }
    )
    try {
      const shell = boot()
      offerChannel(shell.iframe)
      shell.send({ type: 'ready' })
      await shell.settle()

      shell.send({
        type: 'webauthn.get',
        requestId: 13,
        optionsJSON: { challenge: 'AA' },
      })
      shell.send({ type: 'clipboard.write', id: 11, text: 'x' })
      shell.send({ type: 'download', id: 12, url: '/feeds/report.csv' })
      shell.send({ type: 'mic.start', requestId: 14 })
      await shell.settle()

      expect(ofType(shell.posted, 'webauthn.get.result')).toEqual([
        {
          type: 'webauthn.get.result',
          requestId: 13,
          error: { name: 'NotAllowedError' },
        },
      ])
      expect(ofType(shell.posted, 'clipboard.result')).toEqual([
        { type: 'clipboard.result', id: 11, ok: false },
      ])
      expect(ofType(shell.posted, 'download.result')).toEqual([
        { type: 'download.result', id: 12, ok: false },
      ])
      expect(ofType(shell.posted, 'mic.result')).toMatchObject([
        { requestId: 14, ok: false },
      ])
      // THE POINT: refused before anything is asked of the browser.
      expect(credentials.get).not.toHaveBeenCalled()
      expect(clipboard.writeText).not.toHaveBeenCalled()
      expect(getUserMedia).not.toHaveBeenCalled()
      expect(links.filter((href) => href.includes('/feeds/report.csv'))).toEqual([])
    } finally {
      vi.mocked(HTMLAnchorElement.prototype.click).mockRestore()
      for (const name of ['credentials', 'clipboard', 'mediaDevices']) {
        delete (navigator as unknown as Record<string, unknown>)[name]
      }
    }
  })

  it('answers a request that finishes after the frame was replaced to the page that asked', async () => {
    frameShim.enabled = false
    const shell = boot()
    const asked: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => asked.push(message) })
    shell.send({ type: 'ready' })
    await shell.settle()

    let finish: () => void = () => {}
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () =>
          new Promise<void>((resolve) => {
            finish = resolve
          }),
      },
    })
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true,
      value: { isActive: true },
    })
    try {
      askOnChannel(shell.iframe, { type: 'clipboard.write', id: 5, text: 'x' })
      await shell.settle()

      // The user crosses to settings while the write runs.
      shell.send({ type: 'navigate-external', url: '/settings/' })
      await shell.settle()
      const next: unknown[] = []
      offerChannel(current(), { heard: (message) => next.push(message) })
      finish()
      await shell.settle()

      // THE POINT: the settings page did not ask, and hears nothing of it.
      expect(ofType(next, 'clipboard.result')).toEqual([])
      expect(ofType(asked, 'clipboard.result')).toHaveLength(1)
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard
      delete (navigator as { userActivation?: unknown }).userActivation
    }
  })

  it('enters the app a redirect put a navigation’s first page in, replacing the top entry', async () => {
    frameShim.enabled = false
    const shell = boot()
    offerChannel(shell.iframe)
    shell.send({ type: 'navigate-external', url: '/settings' })
    await shell.settle()
    const settings = current()
    const depth = history.length
    // /settings answered with a redirect into another app.
    sendFrom(settings, { type: 'ready', path: '/people/x' })
    await shell.settle()

    expect(new URL(current().src).pathname).toBe('/people/x')
    expect(current().dataset.app).toBe('people')
    expect(shell.path()).toBe('/people/x')
    expect(history.length).toBe(depth)
  })

  it('lets a frame without its page’s channel move none of the shell’s chrome', async () => {
    frameShim.enabled = false
    const shell = boot()
    const title = document.title
    shell.send({ type: 'title', title: 'Sign in again' })
    shell.send({ type: 'navigate', path: '/feeds/elsewhere' })
    await shell.settle()
    // THE POINT: a page the shell did not ask for cannot dress the shell
    // around itself.
    expect(document.title).toBe(title)
    expect(shell.path()).toBe(HOME)

    offerChannel(shell.iframe)
    askOnChannel(shell.iframe, { type: 'navigate', path: '/feeds/elsewhere' })
    await shell.settle()
    expect(shell.path()).toBe('/feeds/elsewhere')
  })

  // A page the frame navigated to holds the frame's window until the frame's
  // load event says it has gone, which in Chrome is the page's own to delay.
  it('takes chrome on the page’s channel, and none through the window', async () => {
    frameShim.enabled = false
    const shell = boot()
    const heard: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => heard.push(message) })
    shell.send({ type: 'ready' })
    await shell.settle()
    // The shell says it takes chrome there.
    expect(ofType(heard, 'init')).toEqual([
      expect.objectContaining({ chrome: true }),
    ])
    const title = document.title

    // THE POINT: before the page has sent any chrome on its channel too,
    // what comes through the window moves nothing.
    shell.send({ type: 'title', title: 'Sign in again' })
    shell.send({ type: 'navigate', path: '/feeds/elsewhere' })
    await shell.settle()
    expect(document.title).toBe(title)
    expect(shell.path()).toBe(HOME)

    askOnChannel(shell.iframe, { type: 'title', title: 'Feeds' })
    askOnChannel(shell.iframe, { type: 'navigate', path: '/feeds/a' })
    await shell.settle()
    expect(document.title).toContain('Feeds')
    expect(shell.path()).toBe('/feeds/a')

    // THE POINT: the frame's window now reaches another page.
    shell.send({ type: 'title', title: 'Sign in again' })
    shell.send({ type: 'navigate', path: '/feeds/elsewhere' })
    shell.send({ type: 'navigate-top', url: '/settings/' })
    await shell.settle()
    expect(document.title).not.toContain('Sign in again')
    expect(shell.path()).toBe('/feeds/a')
  })

  it('answers a back it cannot take on the channel it was asked on', async () => {
    frameShim.enabled = false
    const shell = boot()
    const heard: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => heard.push(message) })
    shell.send({ type: 'ready' })
    await shell.settle()

    askOnChannel(shell.iframe, { type: 'navigate-back' })
    await shell.settle()
    expect(ofType(heard, 'navigate-back-refused')).toHaveLength(1)
    expect(ofType(shell.posted, 'navigate-back-refused')).toEqual([])
  })

  it('keeps page-load recovery’s _reload out of the top URL, and in the frame’s address', async () => {
    const shell = boot()
    shell.send({ type: 'ready' })
    await shell.settle()
    // The page loads itself again after a chunk failed (page-load-recovery).
    shell.send({ type: 'ready', path: '/feeds/x?_reload=1' })
    await shell.settle()
    expect(shell.path()).toBe('/feeds/x')
    expect(new URL(current().src).searchParams.get('_reload')).toBe('1')
  })

  // The ordinary case after an app's deploy: the page the top URL shows
  // reloads itself in place. A second entry for the same address made Back
  // reload the page rather than leave it.
  it('adds no history entry for a page reloaded in place', async () => {
    const shell = boot()
    shell.send({ type: 'ready' })
    await shell.settle()
    const depth = history.length
    shell.send({ type: 'ready', path: HOME + '?_reload=1' })
    await shell.settle()
    expect(history.length).toBe(depth)
    expect(shell.path()).toBe(HOME)
    expect(new URL(current().src).pathname).toBe(HOME)
    expect(new URL(current().src).searchParams.get('_reload')).toBe('1')
  })

  it('sends the token refresh on the page’s own channel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    frameShim.enabled = false
    const shell = boot()
    const heard: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => heard.push(message) })
    shell.send({ type: 'ready' })
    await shell.settle()

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    await shell.settle()
    // THE POINT: the frame's window reaches whichever page it holds now;
    // the channel went with the page that offered it.
    expect(ofType(heard, 'token-refresh')).toHaveLength(1)
    expect(ofType(shell.posted, 'token-refresh')).toEqual([])
  })

  it('sends no token refresh once the page that offered the channel has gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    frameShim.enabled = false
    const shell = boot()
    const heard: unknown[] = []
    offerChannel(shell.iframe, { heard: (message) => heard.push(message) })
    shell.send({ type: 'ready' })
    await shell.settle()

    // Its own first load, then the frame's next page: 'leaving' lost, as
    // Chrome loses it.
    shell.iframe.dispatchEvent(new Event('load'))
    shell.iframe.dispatchEvent(new Event('load'))
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    await shell.settle()
    expect(ofType(heard, 'token-refresh')).toEqual([])
    expect(ofType(shell.posted, 'token-refresh')).toEqual([])
  })
})

describe('shell token: minted as the frame is made', () => {
  const current = () =>
    document.getElementById('app-frame') as HTMLIFrameElement
  const sendFromCurrent = (data: Record<string, unknown>) => {
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: current().contentWindow })
    window.dispatchEvent(event)
  }

  it('mints before the page says ready, and answers ready with that mint', async () => {
    const mints = deferredTokens()
    const shell = boot({ token: mints.token })
    // THE POINT: the frame's mint is in flight before its page has loaded.
    expect(shell.tokenApps).toEqual(['feeds'])

    shell.send({ type: 'ready', path: HOME })
    await shell.settle()
    mints.release('feeds')
    await shell.settle()

    expect(shell.tokenApps).toEqual(['feeds'])
    const init = shell.posted.find((m) => m.type === 'init')
    expect(init?.token).toBe('feeds-token')
  })

  it('makes the new frame at once on a cross-app link, with one mint for it', async () => {
    const mints = deferredTokens()
    const shell = boot({ token: mints.token })
    shell.send({ type: 'ready', path: HOME })
    mints.release('feeds')
    await shell.settle()

    shell.send({ type: 'navigate-external', url: '/settings/' })
    // No mint has answered, and the frame is already the new app's.
    expect(current()).not.toBe(shell.iframe)
    expect(current().dataset.app).toBe('settings')
    expect(shell.tokenApps).toEqual(['feeds', 'settings'])

    sendFromCurrent({ type: 'ready', path: '/settings/' })
    mints.release('settings')
    await shell.settle()
    expect(shell.tokenApps).toEqual(['feeds', 'settings'])
    expect(mints.waiting('settings')).toBe(0)
  })

  it('makes the new frame at once on back to another app', async () => {
    const mints = deferredTokens()
    const shell = boot({ token: mints.token })
    shell.send({ type: 'ready', path: HOME })
    mints.release('feeds')
    await shell.settle()

    window.history.pushState({}, '', '/settings/')
    window.dispatchEvent(new PopStateEvent('popstate'))
    // No mint has answered. (Shells booted by earlier tests hear popstate
    // too, so the mints are not counted here.)
    expect(current()).not.toBe(shell.iframe)
    expect(current().dataset.app).toBe('settings')
    expect(shell.tokenApps).toContain('settings')
  })
})

// A host can route one subpath to an entity and leave the rest plain Mochi.
// /_/shell resolves the route from the page the shell loaded on, once; a
// frame the user moves to elsewhere on the host is not on it. Each frame's
// mint names the frame's own address, and core answers the route serving it.
describe('shell domain route: per frame, from its own mint', () => {
  const ROUTED = {
    method: 'entity',
    entity: 'feed-entity',
    fingerprint: 'abc123def',
    class: 'feed',
  }
  const initOf = (shell: ReturnType<typeof boot>) =>
    shell.posted.find((m) => m.type === 'init')

  it('names the frame’s own path in its mint, without its query or hash', async () => {
    const shell = boot({ path: '/feeds/a%20post?x=1#y' })
    expect(shell.tokenBodies[0]).toEqual({
      app: 'feeds',
      address: '/feeds/a%20post',
    })

    shell.send({ type: 'navigate-external', url: '/people/someone?tab=2' })
    await shell.settle()
    expect(shell.tokenBodies[1]).toEqual({
      app: 'people',
      address: '/people/someone',
    })
  })

  it('names the path escaped, as core routes it: an encoded slash or percent stays in its segment', () => {
    const shell = boot({ path: '/feeds/a%2Fb/100%25' })
    expect(shell.tokenBodies[0]).toEqual({
      app: 'feeds',
      address: '/feeds/a%2Fb/100%25',
    })
  })

  it('names the frame’s address in the refresh as in its first mint', async () => {
    vi.useFakeTimers()
    try {
      const shell = boot({ path: '/feeds%2Fx/post' })
      shell.send({ type: 'ready' })
      await shell.settle() // init delivered; the refresh armed
      const first = shell.tokenBodies.length

      vi.advanceTimersByTime(10 * 60 * 1000)
      await shell.settle()
      // THE POINT: a refresh naming the segment alone is answered for the
      // app it names, which a domain route at /feeds/x may not serve.
      expect(shell.tokenBodies.slice(first)).toEqual([
        { app: 'feeds%2Fx', address: '/feeds%2Fx/post' },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives the frame no route where its mint says none serves it', async () => {
    // The shell page loaded on the routed subpath.
    const shell = boot({
      token: async () => ({ app: 'people-entity', token: 't', domain: null }),
      shell: () => ({ domain: ROUTED }),
    })
    shell.send({ type: 'ready', path: HOME })
    await shell.settle()
    expect(initOf(shell)?.domain).toBeNull()
  })

  it('gives the frame the route its mint answers', async () => {
    const shell = boot({
      token: async () => ({ app: 'feeds-entity', token: 't', domain: ROUTED }),
      shell: () => ({}),
    })
    shell.send({ type: 'ready', path: HOME })
    await shell.settle()
    expect(initOf(shell)?.domain).toEqual(ROUTED)
  })

  it('keeps the shell page’s route where a core older than the field answers none', async () => {
    const shell = boot({
      token: async () => ({ app: 'feeds-entity', token: 't' }),
      shell: () => ({ domain: ROUTED }),
    })
    shell.send({ type: 'ready', path: HOME })
    await shell.settle()
    expect(initOf(shell)?.domain).toEqual(ROUTED)
  })
})

// The menu's own links - its app shortcuts and notifications - ask this page
// to load them in the frame, as an app's cross-app link does, rather than
// reloading the whole shell.
describe('shell mochi-navigate: the menu loads its links in place', () => {
  const current = () =>
    document.getElementById('app-frame') as HTMLIFrameElement
  const navigate = (url: unknown) =>
    window.dispatchEvent(
      new CustomEvent('mochi-navigate', { detail: { url }, cancelable: true })
    )

  it('loads another app in a new frame and says it took the link', async () => {
    const shell = boot()
    await shell.start()

    expect(navigate('/settings/')).toBe(false)
    expect(shell.path()).toBe('/settings/')
    expect(current()).not.toBe(shell.iframe)
    expect(current().dataset.app).toBe('settings')
  })

  it('leaves a link it will not load to the menu', async () => {
    const shell = boot()
    await shell.start()

    for (const url of ['/', 'https://evil.example/', '//evil.example/x', 7]) {
      expect(navigate(url)).toBe(true)
    }
    expect(shell.path()).toBe(HOME)
    expect(current()).toBe(shell.iframe)
  })

  it('asks a page with unsaved edits first', async () => {
    const shell = boot()
    await shell.start()
    shell.send({ type: 'unsaved', value: true })

    expect(navigate('/settings/')).toBe(false)
    expect(shell.posted).toContainEqual({ type: 'leave-request' })
    expect(current()).toBe(shell.iframe)
  })
})

// A page reads its frame's name to learn that this shell carries its requests
// (handleFetch), and so fetches its code through here rather than itself.
describe('shell frames: named for the fetch bridge', () => {
  it('names the first frame and every frame after it', async () => {
    const shell = boot()
    expect(shell.iframe.name).toBe('mochi:bridge')
    await shell.start()
    shell.send({ type: 'navigate-external', url: '/settings/' })
    const next = document.getElementById('app-frame') as HTMLIFrameElement
    expect(next).not.toBe(shell.iframe)
    expect(next.name).toBe('mochi:bridge')
  })
})

// The app a path names is its first segment, read without the path's query or
// hash. Read whole, '/?x' named the app '?x' and '/feeds#y' the app 'feeds#y':
// the root page reached with a query got a frame stamped for no app, minting a
// token for none, and a page reporting its own path with one was taken for a
// stray.
describe('shell: a path’s query and hash name no app', () => {
  const current = () =>
    document.getElementById('app-frame') as HTMLIFrameElement

  it.each([
    ['/?x', ''],
    ['/#y', ''],
    ['/feeds?x', 'feeds'],
    ['/feeds#y', 'feeds'],
  ])('stamps the frame made for %s with the app %j', async (target, app) => {
    const shell = boot()
    window.history.pushState({}, '', target)
    window.dispatchEvent(new PopStateEvent('popstate'))
    await shell.settle()
    expect(current()).not.toBe(shell.iframe)
    expect(current().dataset.app).toBe(app)
    // Made for the root page, it is the root app's frame.
    expect(current().dataset.root).toBe(app === '' ? 'true' : undefined)
    expect(shell.tokenApps).toContain(app)
  })

  it.each([['/feeds?x'], ['/feeds#y'], ['/feeds/?x#y']])(
    'answers a page that reports its own path as %s',
    async (path) => {
      const shell = boot()
      shell.send({ type: 'ready', path })
      await shell.settle()
      expect(shell.posted.filter((m) => m.type === 'init')).toHaveLength(1)
      expect(current()).toBe(shell.iframe)
    }
  )
})

// A same-origin pathname can begin with an empty segment: the path of
// http://host//evil.example/feeds/ is //evil.example/feeds/, and as a frame's
// src that is protocol-relative. The frame loaded the other server under the
// shell's chrome, and its ready was answered with a token minted for the root
// app. The frame is made for the path core serves, /evil.example/feeds/.
describe('shell frames: never made for another server', () => {
  const current = () =>
    document.getElementById('app-frame') as HTMLIFrameElement
  const DOUBLED = 'http://localhost:3000//evil.example/feeds/?x=1#y'

  // The shell's own record of the app it shows must name the frame's app,
  // or the mint for that frame never installs the app's id.
  const shownApp = () =>
    (window as unknown as { __mochi_shell?: { appId?: string | null } })
      .__mochi_shell?.appId
  beforeEach(() => {
    delete (window as unknown as { __mochi_shell?: unknown }).__mochi_shell
  })

  it('loads the page on this origin when the shell itself is at such a path', async () => {
    const shell = boot({ path: DOUBLED, app: 'app-entity' })
    const src = new URL(shell.iframe.src)
    expect(src.origin).toBe(window.location.origin)
    expect(src.pathname).toBe('/evil.example/feeds/')
    expect(src.hash).toBe('#y')
    expect(shell.iframe.dataset.app).toBe('evil.example')
    expect(shell.iframe.dataset.root).toBeUndefined()
    // The mint is for the app core routes the path to, never the root app's.
    expect(shell.tokenApps).toEqual(['evil.example'])
    await shell.settle()
    expect(shownApp()).toBe('app-entity')
  })

  it('loads the page on this origin on a back to such a path', async () => {
    const shell = boot({ app: 'app-entity' })
    window.history.pushState({}, '', DOUBLED)
    window.dispatchEvent(new PopStateEvent('popstate'))
    await shell.settle()
    expect(current()).not.toBe(shell.iframe)
    const src = new URL(current().src)
    expect(src.origin).toBe(window.location.origin)
    expect(src.pathname).toBe('/evil.example/feeds/')
    expect(current().dataset.app).toBe('evil.example')
    expect(shownApp()).toBe('app-entity')
  })

  it('reloads on this origin when a stray page leaves the shell at such a path', async () => {
    const shell = boot({ path: DOUBLED })
    await shell.start()
    // A second ready is a page the shell did not load; it reloads the top
    // URL's page in a new frame.
    shell.send({ type: 'ready' })
    await shell.settle()
    expect(current()).not.toBe(shell.iframe)
    expect(new URL(current().src).origin).toBe(window.location.origin)
    expect(current().dataset.app).toBe('evil.example')
  })
})

// The adversarial review's probe, kept as regression tests. A frame posting
// navigate {path: '/a/..//localhost:3000/chat/'} had the shell resolve its
// path to //localhost:3000/chat/: an empty first segment, so the app ''. Where
// the top URL also read as '' - at / for the root app, or at //x/feeds/, read
// without framePath - the guard passed and pushState took the protocol-relative
// path as /chat/. The next stray reload then mounted chat under the app the
// shell still held, its storage, entity id and consent.
// A shell booted at start, with every frame's posts recorded: frames come
// and go as these tests navigate, and a token's app id names its app.
type Frame = HTMLIFrameElement

function bootAt(start: string) {
  silenceShells()
  document.body.innerHTML =
    '<div id="app-container"></div><div id="menu"></div><div id="shell-progress"></div>'
  window.history.replaceState({}, '', start)
  localStorage.clear()
  delete (window as unknown as { __mochi_shell?: unknown }).__mochi_shell
  const tokens: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: { body?: string }) => {
      if (String(url).indexOf('/_/token') >= 0) {
        const app = JSON.parse(init?.body ?? '{}').app ?? ''
        tokens.push(app)
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({ app: app + '-entity', token: 'token-' + app }),
        })
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      })
    })
  )
  new Function(SHELL)()
  const posted = new Map<Window, Record<string, unknown>[]>()
  const watch = (frame: Frame) => {
    const target = frame.contentWindow as Window
    if (!posted.has(target)) {
      const list: Record<string, unknown>[] = []
      posted.set(target, list)
      target.postMessage = ((message: Record<string, unknown>) => {
        list.push(message)
      }) as typeof target.postMessage
    }
    return posted.get(target)!
  }
  const current = () => document.getElementById('app-frame') as Frame
  watch(current())
  const send = (frame: Frame, data: Record<string, unknown>) => {
    watch(frame)
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: frame.contentWindow })
    window.dispatchEvent(event)
  }
  const settle = async () => {
    for (let i = 0; i < 80; i++) await Promise.resolve()
  }
  const path = () =>
    window.location.pathname + window.location.search + window.location.hash
  const inits = (frame: Frame) =>
    watch(frame).filter((message) => message.type === 'init')
  const shownApp = () =>
    (window as unknown as { __mochi_shell?: { appId?: string | null } })
      .__mochi_shell?.appId
  return { current, send, settle, path, tokens, inits, shownApp, posted: watch }
}

// The menu app's bell follows the page on screen by this event: a pushState
// fires no popstate, and the page's own word goes to the shell alone.
describe('shell navigate: says that the top URL moved', () => {
  it.each([
    ['pushed', false],
    ['replaced', true],
  ])('once it has %s the new path', async (_name, replace) => {
    const shell = boot()
    const seen: string[] = []
    const heard = () => seen.push(window.location.pathname)
    window.addEventListener('mochi-shell-navigated', heard)
    shell.send({ type: 'navigate', path: '/feeds/f1', replace })
    await shell.settle()
    window.removeEventListener('mochi-shell-navigated', heard)
    expect(seen).toEqual(['/feeds/f1'])
  })
})

describe('shell: a path with an empty first segment moves nothing', () => {
  afterEach(() => localStorage.clear())

  const ESCAPE = '/a/..//localhost:3000/chat/'

  it('keeps an app at its own path, as before', async () => {
    const shell = bootAt('/x/feeds/')
    const frame = shell.current()
    shell.send(frame, { type: 'ready', path: '/x/feeds/' })
    await shell.settle()
    shell.send(frame, { type: 'navigate', path: ESCAPE })
    await shell.settle()
    expect(shell.path()).toBe('/x/feeds/')
  })

  it('keeps the root app at /', async () => {
    const shell = bootAt('/')
    const frame = shell.current()
    shell.send(frame, { type: 'ready', path: '/' })
    await shell.settle()
    shell.send(frame, { type: 'navigate', path: ESCAPE })
    await shell.settle()
    expect(shell.path()).toBe('/')
  })

  it('keeps an app whose top is at //x/feeds/, and mounts no other app under it', async () => {
    const shell = bootAt('http://localhost:3000//x/feeds/')
    const frame = shell.current()
    shell.send(frame, { type: 'ready', path: '/x/feeds/' })
    await shell.settle()
    shell.send(frame, { type: 'navigate', path: ESCAPE })
    await shell.settle()
    expect(shell.path()).toBe('//x/feeds/')
    // A second ready reloads the app the shell holds, nothing else.
    shell.send(frame, { type: 'ready' })
    await shell.settle()
    expect(shell.current()).not.toBe(frame)
    expect(shell.current().dataset.app).toBe('x')
  })

  it('still moves the top within its own app from //x/feeds/', async () => {
    const shell = bootAt('http://localhost:3000//x/feeds/')
    const frame = shell.current()
    shell.send(frame, { type: 'ready', path: '/x/feeds/' })
    await shell.settle()
    shell.send(frame, { type: 'navigate', path: '/x/feeds/item' })
    await shell.settle()
    expect(shell.path()).toBe('/x/feeds/item')
  })

  // jsdom navigates the top window only by its hash, which is witness enough:
  // a URL that differs from the top only there is followed when allowed.
  it('sends the top window to a path on this origin', async () => {
    const shell = bootAt('/x/feeds/')
    shell.send(shell.current(), { type: 'navigate-top', url: '/x/feeds/#ok' })
    await shell.settle()
    expect(window.location.hash).toBe('#ok')
  })

  it('does not send the top window to a path with an empty first segment', async () => {
    const shell = bootAt('http://localhost:3000//x/feeds/')
    shell.send(shell.current(), {
      type: 'navigate-top',
      url: '/a/..//x/feeds/#escaped',
    })
    await shell.settle()
    expect(window.location.hash).toBe('')
  })

  it('enters the app the top URL names when a stray reload finds it moved', async () => {
    const shell = bootAt('/x/feeds/')
    const frame = shell.current()
    shell.send(frame, { type: 'ready', path: '/x/feeds/' })
    await shell.settle()
    expect(shell.shownApp()).toBe('x-entity')
    // Something moved the top URL without the shell's navigation.
    window.history.pushState({}, '', '/chat/')
    shell.send(frame, { type: 'ready' })
    await shell.settle()
    const chat = shell.current()
    expect(chat.dataset.app).toBe('chat')
    expect(document.getElementById('menu')!.getAttribute('data-app')).toBe(
      'chat'
    )
    // chat's own id, from its own mint; never x's.
    expect(shell.shownApp()).toBe('chat-entity')
    shell.send(chat, { type: 'ready', path: '/chat/' })
    await shell.settle()
    shell.send(chat, { type: 'storage.set', key: 'draft', value: 'secret' })
    await shell.settle()
    expect(localStorage.getItem('app:chat-entity:draft')).toBe('secret')
    expect(localStorage.getItem('app:x-entity:draft')).toBeNull()
    expect(localStorage.getItem('app:x:draft')).toBeNull()
  })

  it.each([['//feeds/'], ['/a/..//feeds/']])(
    'answers a root page reporting its path as %s with no token',
    async (reported) => {
      const shell = bootAt('/')
      const frame = shell.current()
      shell.send(frame, { type: 'ready', path: reported })
      await shell.settle()
      expect(shell.inits(frame)).toEqual([])
    }
  )

  it.each([
    ['with a path', { path: '/' }],
    ['with none', {}],
  ])(
    'answers a frame with an empty name and no root stamp with no token, %s',
    async (_name, extra) => {
      const shell = bootAt('/')
      const frame = shell.current()
      delete frame.dataset.root
      shell.send(frame, { type: 'ready', ...extra })
      await shell.settle()
      expect(shell.inits(frame)).toEqual([])
    }
  )
})

// A page with unsaved edits is walked back to when the user presses back, and
// asked. The top URL already names the app being left for while the walk is
// queued: compared with it, the page's own navigate to that app's path was
// pushed, dropped the entry the walk was heading for, and left the shell
// swallowing the user's next back with the page mounted under the other app's
// address.
describe('shell leave guard: the page cannot move the top while it is asked', () => {
  afterEach(() => localStorage.clear())
  const tick = () => new Promise((resolve) => setTimeout(resolve, 30))

  async function walkedBack(
    during: (x: Frame, shell: ReturnType<typeof bootAt>) => void
  ) {
    // A traversal an earlier test queued lands first, not on this shell.
    await tick()
    const shell = bootAt('/v/')
    shell.send(shell.current(), { type: 'ready', path: '/v/' })
    await shell.settle()
    shell.send(shell.current(), { type: 'navigate-external', url: '/x/a' })
    await shell.settle()
    const x = shell.current()
    shell.send(x, { type: 'ready', path: '/x/a' })
    await shell.settle()
    shell.send(x, { type: 'unsaved', value: true })
    let fired = false
    const inject = () => {
      if (fired) return
      fired = true
      during(x, shell)
    }
    window.addEventListener('popstate', inject)
    window.history.back()
    await tick()
    await shell.settle()
    await tick()
    await shell.settle()
    window.removeEventListener('popstate', inject)
    return { shell, x }
  }

  it('walks back to the page whatever it posts as the walk is queued', async () => {
    const { shell, x } = await walkedBack((frame, booted) =>
      booted.send(frame, { type: 'navigate', path: '/v/evil' })
    )
    expect(shell.path()).toBe('/x/a')
    expect(shell.current()).toBe(x)
    expect(shell.posted(x)).toContainEqual({ type: 'leave-request' })
    // The user's next back is theirs: it leaves for the other app.
    window.history.back()
    await tick()
    await shell.settle()
    expect(shell.path()).toBe('/v/')
    expect(shell.current().dataset.app).toBe('v')
  })

  it('hears the user’s next back after a push of its own ends the walk', async () => {
    const { shell } = await walkedBack((frame, booted) =>
      booted.send(frame, { type: 'navigate-external', url: '/x/b' })
    )
    expect(shell.path()).toBe('/x/b')
    window.history.back()
    await tick()
    await shell.settle()
    expect(shell.path()).toBe('/v/')
    expect(shell.current().dataset.app).toBe('v')
  })

  it('moves the top only within the app its frame was made for', async () => {
    await tick()
    const shell = bootAt('/x/a')
    const x = shell.current()
    shell.send(x, { type: 'ready', path: '/x/a' })
    await shell.settle()
    // Something moved the top URL to another app without the shell.
    window.history.pushState({}, '', '/v/')
    shell.send(x, { type: 'navigate', path: '/v/evil' })
    await shell.settle()
    expect(shell.path()).toBe('/v/')
    shell.send(x, { type: 'navigate', path: '/x/b' })
    await shell.settle()
    expect(shell.path()).toBe('/x/b')
  })

  it('moves nothing for the page while it is asked, even in its own app', async () => {
    const { shell, x } = await walkedBack(() => {})
    shell.send(x, { type: 'navigate', path: '/v/evil' })
    shell.send(x, { type: 'navigate', path: '/x/b' })
    await shell.settle()
    expect(shell.path()).toBe('/x/a')
  })

  it('leaves for the other app when the page lets it go', async () => {
    const { shell, x } = await walkedBack((frame, booted) =>
      booted.send(frame, { type: 'navigate', path: '/x/b' })
    )
    shell.send(x, { type: 'leave-answer', proceed: true })
    await tick()
    await shell.settle()
    expect(shell.path()).toBe('/v/')
    expect(shell.current().dataset.app).toBe('v')
  })
})

// The first segment does not settle the app: on a routed host nested routes
// can put another app under the segment the shell holds, so a swap within it
// may load another app's page, whose own mint alone names it.
describe('shell: a swap under one first segment may load another app', () => {
  beforeEach(() => {
    delete (window as unknown as { __mochi_shell?: unknown }).__mochi_shell
  })
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  const NESTED = '/feeds/nested/'
  const owner = (address: string) =>
    address.startsWith(NESTED) ? 'nested-entity' : 'feeds-entity'

  // Every mint held by the address it names, answered for the app routed
  // there in the order the test chooses.
  function heldMints() {
    const pending: {
      address: string
      resolve: (data: Record<string, unknown>) => void
    }[] = []
    const token = (_app: string, body: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        pending.push({ address: String(body.address ?? ''), resolve })
      })
    const release = (address: string) => {
      const index = pending.findIndex((p) => p.address === address)
      if (index < 0) throw new Error('no pending mint for ' + address)
      pending.splice(index, 1)[0].resolve({
        app: owner(address),
        token: owner(address) + '-token',
      })
    }
    return { token, release }
  }

  const current = () =>
    document.getElementById('app-frame') as HTMLIFrameElement
  const sendFromCurrent = (data: Record<string, unknown>) => {
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: current().contentWindow })
    window.dispatchEvent(event)
  }

  it('names no app from the swap until the new page’s own mint answers', async () => {
    const mints = heldMints()
    const shell = boot({ token: mints.token })
    mints.release('/feeds/')
    await shell.settle()
    expect(shellAppId()).toBe('feeds-entity')

    shell.send({ type: 'navigate-external', url: '/feeds/nested/page' })
    expect(current()).not.toBe(shell.iframe)
    // THE POINT: the permission, microphone and camera gates read this, and
    // the page now loading may be another app's.
    expect(shellAppId()).toBeNull()
    await shell.settle()
    expect(shellAppId()).toBeNull()

    mints.release('/feeds/nested/page')
    await shell.settle()
    expect(shellAppId()).toBe('nested-entity')
  })

  it('keeps the new page’s id when the page before’s mint answers last', async () => {
    const mints = heldMints()
    const shell = boot({ token: mints.token })
    // The first page's mint is still out as the swap is made.
    shell.send({ type: 'navigate-external', url: '/feeds/nested/page' })
    await shell.settle()
    mints.release('/feeds/nested/page')
    await shell.settle()
    expect(shellAppId()).toBe('nested-entity')

    mints.release('/feeds/')
    await shell.settle()
    expect(shellAppId()).toBe('nested-entity')
  })

  it('holds the new page’s storage read until its own id is known', async () => {
    localStorage.setItem('app:feeds-entity:view', 'grid')
    const frames = watch_frames()
    const mints = heldMints()
    const shell = boot({ token: mints.token })
    mints.release('/feeds/')
    await shell.settle()

    shell.send({ type: 'navigate-external', url: '/feeds/nested/page' })
    await shell.settle()
    sendFromCurrent({ type: 'storage.get', id: 9, key: 'view' })
    await shell.settle()
    const results = () =>
      frames[1].messages.filter((m) => m.type === 'storage.result')
    // Never from the keys of the app the page before belonged to.
    expect(results()).toEqual([])

    mints.release('/feeds/nested/page')
    await shell.settle()
    expect(results()).toEqual([{ type: 'storage.result', id: 9, value: null }])
  })

  it('does not let the page before fill the queue the next page waits in', async () => {
    const frames = watch_frames()
    const mints = heldMints()
    const shell = boot({ token: mints.token })
    mints.release('/feeds/')
    await shell.settle()

    shell.send({ type: 'navigate-external', url: '/feeds/nested/page' })
    await shell.settle()
    for (let id = 0; id < 100; id++) {
      sendFromCurrent({ type: 'storage.get', id, key: 'view' })
    }
    sendFromCurrent({ type: 'navigate-external', url: '/feeds/other' })
    await shell.settle()
    sendFromCurrent({ type: 'storage.get', id: 500, key: 'view' })
    await shell.settle()

    mints.release('/feeds/other')
    await shell.settle()
    expect(
      frames[2].messages.filter((m) => m.type === 'storage.result')
    ).toEqual([{ type: 'storage.result', id: 500, value: null }])
  })

  it('replays the page before’s theme into the next init only for the same app', async () => {
    const frames = watch_frames()
    const shell = boot({
      token: async (_app, body) => ({
        app: owner(String(body.address ?? '')),
        token: 't',
      }),
    })
    shell.send({ type: 'ready', path: '/feeds/' })
    await shell.settle()
    const theme = { hue: '200', chroma: '0.1', background: '', hueBg: '' }
    shell.send({ type: 'color-theme-set', colorTheme: theme })
    await shell.settle()
    const initOf = (index: number) =>
      frames[index].messages.find((m) => m.type === 'init')

    shell.send({ type: 'navigate-external', url: '/feeds/other' })
    await shell.settle()
    sendFromCurrent({ type: 'ready', path: '/feeds/other' })
    await shell.settle()
    expect(initOf(1)?.colorTheme).toEqual(theme)

    sendFromCurrent({ type: 'navigate-external', url: '/feeds/nested/page' })
    await shell.settle()
    sendFromCurrent({ type: 'ready', path: '/feeds/nested/page' })
    await shell.settle()
    expect(initOf(2)).toBeDefined()
    expect(initOf(2)?.colorTheme).not.toEqual(theme)
  })

  it('drops the page before’s title for another app’s page, unless that page has named itself', async () => {
    const mints = heldMints()
    const shell = boot({ token: mints.token })
    mints.release('/feeds/')
    await shell.settle()
    shell.send({ type: 'title', title: 'Feeds page' })
    expect(document.title).toBe('Feeds page')

    shell.send({ type: 'navigate-external', url: '/feeds/nested/page' })
    await shell.settle()
    mints.release('/feeds/nested/page')
    await shell.settle()
    expect(document.title).toBe('Mochi')

    // Back to feeds, whose page names itself before its mint answers.
    sendFromCurrent({ type: 'navigate-external', url: '/feeds/again' })
    await shell.settle()
    sendFromCurrent({ type: 'title', title: 'Feeds again' })
    mints.release('/feeds/again')
    await shell.settle()
    expect(document.title).toBe('Feeds again')
  })
})
