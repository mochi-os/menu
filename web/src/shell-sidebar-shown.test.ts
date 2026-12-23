// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
// Frames offer their page's channel as they first post, as their pages do.
import './test/frame-shim'

// public/shell.js is loaded as source and evaluated against a jsdom document
// shaped like the shell page, as in the other shell-*.test.ts files.
const SHELL = readFileSync(resolve(__dirname, '../public/shell.js'), 'utf8')

function boot() {
  document.body.innerHTML =
    '<div id="app-container"></div><div id="menu"></div><div id="shell-progress"></div>'
  window.history.replaceState({}, '', '/feeds/')
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ app: 'feeds-entity', token: 'token' }),
      })
    )
  )
  new Function(SHELL)()

  const iframe = document.getElementById('app-frame') as HTMLIFrameElement
  const source = iframe.contentWindow as Window
  source.postMessage = (() => {}) as typeof source.postMessage

  return async (data: Record<string, unknown>) => {
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: source })
    window.dispatchEvent(event)
    for (let i = 0; i < 50; i++) await Promise.resolve()
  }
}

const menu = () => document.getElementById('menu')!.getAttribute('data-sidebar')

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  localStorage.clear()
  window.history.replaceState({}, '', '/')
})

describe('shell sidebar state', () => {
  it('follows what is on screen without saving it', async () => {
    localStorage.setItem('sidebar_state', 'true')
    const send = boot()
    expect(menu()).toBe('expanded')
    await send({ type: 'sidebar-shown', open: false })
    expect(menu()).toBe('collapsed')
    expect(localStorage.getItem('sidebar_state')).toBe('true')
  })

  it('saves the choice the user makes', async () => {
    const send = boot()
    await send({ type: 'sidebar-state', open: false })
    expect(menu()).toBe('collapsed')
    expect(localStorage.getItem('sidebar_state')).toBe('false')
  })
})
