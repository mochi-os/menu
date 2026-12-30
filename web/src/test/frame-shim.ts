// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.

// What core's iframe shim (public/iframe-shim.js) and lib/web's shellRequest
// do in a frame's page, for tests that speak as the page through its window.
// The shim offers the page's own channel with the secret from the page's
// address as the page loads; here it is offered as the frame's page first
// posts anything. What the shell sends on it goes to the frame window's
// postMessage, which the tests already record. A request only the channel
// carries - the app's storage, the clipboard, downloads, passkeys, the
// microphone, the camera, a grant, push - is taken off the window and put on
// the channel, as shellRequest sends it; where no shell took the channel, a
// grant's or push's goes to the menu app as the shell hands it on. So is
// what moves the shell's chrome, as shellChrome sends it; where no shell
// took the channel it stays on the window, which the shell does not hear.

export type Channel = {
  postMessage: (message: unknown, transfer?: Transferable[]) => void
  close: () => void
  onmessage?: ((event: { data: unknown }) => void) | null
}

/** Whether frames offer their channel and ask on it, as their pages do. */
export const frameShim = { enabled: true }

// The requests the shell takes on a page's channel alone (shell.js,
// frameRequest), and those of them the menu app answers.
const MENU = new Set([
  'request-permission',
  'push-subscribe',
  'push-status',
  'push-unsubscribe',
])
const REQUESTS = new Set([
  ...MENU,
  'storage.get',
  'storage.set',
  'storage.remove',
  'clipboard.write',
  'download',
  'download.content',
  'webauthn.create',
  'webauthn.get',
  'mic.start',
  'mic.probe',
  'mic.stop',
  'mic.cancel',
  'camera.start',
  'camera.stop',
  'camera.probe',
])
// What moves the shell's chrome (shell.js, CHROME_MESSAGES).
const CHROME = new Set([
  'navigate',
  'navigate-external',
  'navigate-top',
  'navigate-back',
  'unsaved',
  'leave-answer',
  'title',
  'sidebar-state',
  'sidebar-shown',
  'sidebar-width',
  'sidebar-present',
  'immersive',
  'overlay',
  'theme-set',
  'color-theme-set',
  'locale-set',
  'language-set',
])

/** The frame whose window is source, among the page's frames. */
function frameOf(source: unknown): HTMLIFrameElement | undefined {
  if (!source) return undefined
  return [...document.querySelectorAll('iframe')].find(
    (frame) => frame.contentWindow === source
  )
}

/** The secret the shell put in a frame's address. */
export function frameSecret(frame: HTMLIFrameElement): string | null {
  try {
    return new URL(frame.src, window.location.href).searchParams.get('_frame')
  } catch {
    return null
  }
}

/**
 * Offer a frame's channel to the shell, as its page's shim does, with the
 * secret from its address unless another is named. What the shell sends on
 * it goes to heard, by default the frame window's postMessage.
 */
export function offerChannel(
  frame: HTMLIFrameElement,
  options: {
    secret?: string | null
    heard?: (message: unknown, transfer?: Transferable[]) => void
  } = {}
): Channel {
  const window_ = frame.contentWindow as Window
  const heard =
    options.heard ??
    ((message: unknown, transfer?: Transferable[]) =>
      window_.postMessage(message, '*', transfer ?? []))
  const channel: Channel = { postMessage: heard, close: () => {} }
  const secret =
    options.secret === undefined ? frameSecret(frame) : options.secret
  const event = new MessageEvent('message', {
    data: { type: 'frame', secret },
  })
  Object.defineProperty(event, 'source', { value: window_ })
  Object.defineProperty(event, 'ports', { value: [channel] })
  window.dispatchEvent(event)
  channels.set(frame, channel)
  return channel
}

/** Ask on a frame's channel, as shellRequest does. */
export function askOnChannel(frame: HTMLIFrameElement, data: unknown) {
  channels.get(frame)?.onmessage?.({ data })
}

const channels = new WeakMap<HTMLIFrameElement, Channel>()

// Ahead of the shell's own listener, which each test adds as it boots.
window.addEventListener(
  'message',
  (event: MessageEvent) => {
    const data = event.data as Record<string, unknown> | null
    if (!frameShim.enabled || !data || typeof data !== 'object') return
    if (data.type === 'frame') return
    const frame = frameOf(event.source)
    if (!frame) return
    if (!channels.has(frame)) offerChannel(frame)
    if (typeof data.type !== 'string') return
    const channel = channels.get(frame)
    if (CHROME.has(data.type)) {
      if (!channel?.onmessage) return
      event.stopImmediatePropagation()
      channel.onmessage({ data })
      return
    }
    if (!REQUESTS.has(data.type)) return
    event.stopImmediatePropagation()
    if (channel?.onmessage) {
      channel.onmessage({ data })
      return
    }
    if (MENU.has(data.type)) {
      const window_ = frame.contentWindow as Window
      window.dispatchEvent(
        new CustomEvent('mochi-frame-request', {
          detail: {
            data,
            reply: (message: unknown) => window_.postMessage(message, '*'),
          },
        })
      )
    }
  },
  true
)
