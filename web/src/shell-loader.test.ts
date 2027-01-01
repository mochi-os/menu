// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import './test/frame-shim'

// The first load's spinner. Loaded as source, as in shell-navigate.test.ts,
// over the body the shell page itself has.
const SHELL = readFileSync(resolve(__dirname, '../public/shell.js'), 'utf8')
const PAGE = readFileSync(resolve(__dirname, '../public/shell.html'), 'utf8')
const READY_TIMEOUT_MS = 10000

const loader = () => document.getElementById('shell-loader')
const progress = () => document.getElementById('shell-progress') as HTMLElement

function boot() {
  const page = new DOMParser().parseFromString(PAGE, 'text/html')
  page.querySelectorAll('script').forEach((script) => script.remove())
  document.body.innerHTML = page.body.innerHTML
  window.history.replaceState({}, '', '/feeds/')

  // The frame's own downloads, each held until the test answers it.
  const downloads: Array<() => void> = []
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.redirect === 'manual') {
        return new Promise((answer) =>
          downloads.push(() => answer(new Response('code')))
        )
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ app: 'entity', token: 'app-token' }),
      })
    })
  )
  new Function(SHELL)()

  const send = (data: Record<string, unknown>) => {
    const frame = document.getElementById('app-frame') as HTMLIFrameElement
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: frame.contentWindow })
    window.dispatchEvent(event)
  }
  const download = (id: number) =>
    send({
      type: 'fetch',
      id,
      url: 'http://localhost:3000/feeds/assets/index.js',
      method: 'GET',
      headers: [],
    })
  const settle = () => vi.advanceTimersByTimeAsync(0)
  return { send, settle, download, downloads }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  window.history.replaceState({}, '', '/')
})

describe('the first load’s spinner', () => {
  it('stands alone, without the progress bar, until the app is ready', async () => {
    const shell = boot()
    await shell.settle()
    await vi.advanceTimersByTimeAsync(1000)
    expect(loader()).not.toBeNull()
    expect(progress().style.width).toBe('')

    shell.send({ type: 'ready' })
    await shell.settle()
    expect(loader()).toBeNull()
    // Nor does the bar flash full as the spinner goes.
    expect(progress().style.width).toBe('')
  })

  it('stays past the ready timeout while the app is still downloading', async () => {
    const shell = boot()
    shell.download(1)
    await vi.advanceTimersByTimeAsync(3 * READY_TIMEOUT_MS)
    expect(loader()).not.toBeNull()

    // The code that came gets the whole wait to run or ask for more.
    shell.downloads[0]()
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS - 1000)
    expect(loader()).not.toBeNull()
    shell.download(2)
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS)
    expect(loader()).not.toBeNull()
  })

  it('goes at the ready timeout when nothing is coming', async () => {
    const shell = boot()
    shell.download(1)
    await shell.settle()
    shell.downloads[0]()
    await vi.advanceTimersByTimeAsync(READY_TIMEOUT_MS + 100)
    expect(loader()).toBeNull()
  })

  it('leaves later navigations to the progress bar', async () => {
    const shell = boot()
    shell.send({ type: 'ready' })
    await shell.settle()

    shell.send({ type: 'navigate-external', url: '/settings/' })
    await vi.advanceTimersByTimeAsync(500)
    expect(loader()).toBeNull()
    expect(parseFloat(progress().style.width)).toBeGreaterThan(0)
  })
})
