// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
// Frames offer their page's channel as they first post, as their pages do.
import { offerChannel } from './test/frame-shim'

// public/shell.js is loaded as source and evaluated against a jsdom document
// shaped like the shell page, as in the other shell-*.test.ts files.
const SHELL = readFileSync(resolve(__dirname, '../public/shell.js'), 'utf8')

/** The shell on a path, whose frame's token is minted for app. */
function boot(path: string, app: string, status = 200) {
  document.body.innerHTML =
    '<div id="app-container"></div><div id="menu"></div><div id="shell-progress"></div>'
  window.history.replaceState({}, '', path)
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve({
        ok: status === 200,
        status,
        json: () => Promise.resolve({ app, token: 'token' }),
      })
    )
  )
  new Function(SHELL)()

  const iframe = document.getElementById('app-frame') as HTMLIFrameElement
  const source = iframe.contentWindow as Window
  const posted: Record<string, unknown>[] = []
  source.postMessage = ((message: Record<string, unknown>) => {
    posted.push(message)
  }) as typeof source.postMessage

  const ready = async () => {
    const event = new MessageEvent('message', { data: { type: 'ready' } })
    Object.defineProperty(event, 'source', { value: source })
    window.dispatchEvent(event)
    for (let i = 0; i < 50; i++) await Promise.resolve()
  }
  const types = () => posted.map((message) => message.type)
  const sent = () =>
    posted
      .filter((message) => message.type === 'unread-counts')
      .map((message) => message.counts)
  const answer = (next: number) => {
    status = next
  }
  // The page's shim offers its channel as the page starts to load.
  const load = async () => {
    offerChannel(iframe)
    for (let i = 0; i < 50; i++) await Promise.resolve()
  }
  return { load, ready, sent, types, answer }
}

function count(counts: Record<string, number>, home: string | undefined) {
  window.dispatchEvent(
    new CustomEvent('mochi-unread-apps', { detail: { home, counts } })
  )
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  window.history.replaceState({}, '', '/')
})

describe('unread counts for the home page', () => {
  it('sends them after the init, and again as they change', async () => {
    const shell = boot('/', 'home-id')
    count({ wikis: 3 }, 'home-id')
    expect(shell.sent()).toEqual([])
    await shell.ready()
    expect(shell.sent()).toEqual([{ wikis: 3 }])
    expect(shell.types().indexOf('init')).toBeLessThan(
      shell.types().indexOf('unread-counts')
    )
    count({}, 'home-id')
    expect(shell.sent()).toEqual([{ wikis: 3 }, {}])
  })

  it('waits for the page to say it is ready', async () => {
    const shell = boot('/', 'home-id')
    await shell.load()
    count({ wikis: 3 }, 'home-id')
    expect(shell.sent()).toEqual([])
    await shell.ready()
    expect(shell.sent()).toEqual([{ wikis: 3 }])
  })

  it('sends them once a token refresh follows a failed first one', async () => {
    vi.useFakeTimers()
    const shell = boot('/', 'home-id', 500)
    count({ wikis: 3 }, 'home-id')
    await shell.ready()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(shell.types()).toContain('init')
    expect(shell.sent()).toEqual([])
    shell.answer(200)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(shell.types()).toContain('token-refresh')
    expect(shell.sent()).toContainEqual({ wikis: 3 })
  })

  it('tells no other app', async () => {
    const shell = boot('/feeds/', 'feeds-id')
    await shell.ready()
    count({ wikis: 3 }, 'home-id')
    expect(shell.types()).toContain('init')
    expect(shell.sent()).toEqual([])
  })

  it('tells no other app that a domain serves at the root', async () => {
    const shell = boot('/', 'feeds-id')
    await shell.ready()
    count({ wikis: 3 }, 'home-id')
    count({ wikis: 3 }, undefined)
    expect(shell.types()).toContain('init')
    expect(shell.sent()).toEqual([])
  })
})
