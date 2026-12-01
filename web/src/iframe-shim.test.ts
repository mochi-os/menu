// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The shim core puts first in every page it serves a frame (core's
// web_serve_html), run here as a page in the shell's frame.
const SHIM = readFileSync(
  resolve(__dirname, '../public/iframe-shim.js'),
  'utf8'
)

type Offer = {
  message: Record<string, unknown>
  origin: string
  ports: MessagePort[]
}

// A parent window for the page, a real one so a message event may name it as
// its source, recording what the page posts to it.
function framed(address: string) {
  window.history.replaceState({}, '', address)
  const holder = document.createElement('iframe')
  document.body.appendChild(holder)
  const parent = holder.contentWindow as Window
  const offers: Offer[] = []
  parent.postMessage = ((
    message: Record<string, unknown>,
    origin: string,
    ports?: MessagePort[]
  ) => {
    offers.push({ message, origin, ports: ports ?? [] })
  }) as typeof parent.postMessage
  Object.defineProperty(window, 'parent', {
    configurable: true,
    get: () => parent,
  })
  new Function(SHIM)()
  return { parent, offers }
}

const opened: MessagePort[] = []
afterEach(() => {
  opened.splice(0).forEach((port) => port.close())
  Object.defineProperty(window, 'parent', {
    configurable: true,
    get: () => window,
  })
  document.body.innerHTML = ''
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})

describe('iframe shim: the page’s own channel to the shell', () => {
  it('offers it with the secret from the address, to the shell’s origin', () => {
    const { offers } = framed('/feeds/?_shell=1&_frame=abc123')
    expect(offers).toHaveLength(1)
    expect(offers[0].message).toEqual({ type: 'frame', secret: 'abc123' })
    expect(offers[0].origin).toBe(window.location.origin)
    expect(offers[0].ports).toHaveLength(1)
    opened.push(...offers[0].ports)
  })

  it('offers the shell’s own secret where the address held another before it', () => {
    const { offers } = framed('/feeds/?%5Fframe=1&_shell=1&_frame=abc123')
    expect(offers[0].message).toEqual({ type: 'frame', secret: 'abc123' })
    opened.push(...offers[0].ports)
  })

  it('hears what the shell sends on it as the shell’s own message', async () => {
    const { parent, offers } = framed('/feeds/?_shell=1&_frame=abc123')
    const port = offers[0].ports[0]
    opened.push(port)
    const heard: MessageEvent[] = []
    const listen = (event: MessageEvent) => heard.push(event)
    window.addEventListener('message', listen)
    try {
      port.postMessage({ type: 'init', token: 'app-token' })
      await vi.waitFor(() => expect(heard).toHaveLength(1))
      // THE POINT: as the shell posted it, so every bundle's own check of the
      // sender (lib/web's fromShell) takes it.
      expect(heard[0].data).toEqual({ type: 'init', token: 'app-token' })
      expect(heard[0].source).toBe(parent)
      expect(heard[0].origin).toBe(window.location.origin)
    } finally {
      window.removeEventListener('message', listen)
    }
  })

  it('lets the page ask on it, and nowhere else', async () => {
    framed('/feeds/?_shell=1&_frame=abc123')
    const offer = (window as unknown as { __mochi_send?: unknown })
      .__mochi_send as (message: unknown) => void
    expect(typeof offer).toBe('function')
  })

  it('carries what the page asks to the shell’s end of its channel', async () => {
    const { offers } = framed('/feeds/?_shell=1&_frame=abc123')
    const shellEnd = offers[0].ports[0]
    opened.push(shellEnd)
    const asked: unknown[] = []
    shellEnd.onmessage = (event) => asked.push(event.data)
    const send = (window as unknown as { __mochi_send: (m: unknown) => void })
      .__mochi_send
    send({ type: 'storage.get', id: 1, key: 'k' })
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(asked[0]).toEqual({ type: 'storage.get', id: 1, key: 'k' })
  })

  // Firefox will not take a cross-origin window as a MessageEvent's source,
  // which the shell is to a sandboxed frame's page.
  it('hears the shell’s messages where the browser refuses the shell as a constructed source', async () => {
    // One construct signature: @types/node declares a global MessageEvent
    // too, and a class cannot extend the two merged.
    const Original: new (type: string, init?: MessageEventInit) => MessageEvent =
      window.MessageEvent
    class Strict extends Original {
      constructor(type: string, init?: MessageEventInit) {
        if (init && 'source' in init) {
          throw new TypeError(
            "MessageEvent constructor: 'source' member of MessageEventInit could not be converted"
          )
        }
        super(type, init)
      }
    }
    vi.stubGlobal('MessageEvent', Strict)
    try {
      const { parent, offers } = framed('/feeds/?_shell=1&_frame=abc123')
      const port = offers[0].ports[0]
      opened.push(port)
      const heard: MessageEvent[] = []
      const listen = (event: MessageEvent) => heard.push(event)
      window.addEventListener('message', listen)
      try {
        port.postMessage({ type: 'init', token: 'app-token' })
        await vi.waitFor(() => expect(heard).toHaveLength(1))
        // THE POINT: the page's init arrives, from the shell, as in Chrome.
        expect(heard[0].data).toEqual({ type: 'init', token: 'app-token' })
        expect(heard[0].source).toBe(parent)
      } finally {
        window.removeEventListener('message', listen)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    ['a page whose address has no secret', '/feeds/?_shell=1'],
    ['a page reached by a redirect', '/other/page'],
  ])('offers nothing from %s', (_name, address) => {
    const { offers } = framed(address)
    expect(offers).toEqual([])
  })
})
