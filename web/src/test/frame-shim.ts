// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.

// What core's iframe shim (public/iframe-shim.js) does in a frame's page: it
// offers the page's own channel with the secret from the page's address, and
// the shell sends the page its token on that channel alone. Here the channel
// hands what the shell sends to the frame window's postMessage, which the
// shell tests already record, and is offered as a frame's page first says
// ready.

export type Channel = {
  postMessage: (message: unknown) => void
  close: () => void
}

/** Whether frames offer their channel as they first say ready. */
export const frameShim = { enabled: true }

/** The frame whose window is source, among the page's frames. */
function frameOf(source: unknown): HTMLIFrameElement | undefined {
  return [...document.querySelectorAll('iframe')].find(
    (frame) => frame.contentWindow === source
  )
}

/** The secret the shell put in a frame's address. */
export function frameSecret(frame: HTMLIFrameElement): string | null {
  return new URL(frame.src, window.location.href).searchParams.get('_frame')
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
    heard?: (message: unknown) => void
  } = {}
): Channel {
  const window_ = frame.contentWindow as Window
  const heard =
    options.heard ?? ((message: unknown) => window_.postMessage(message, '*'))
  const channel: Channel = { postMessage: heard, close: () => {} }
  const secret =
    options.secret === undefined ? frameSecret(frame) : options.secret
  const event = new MessageEvent('message', {
    data: { type: 'frame', secret },
  })
  Object.defineProperty(event, 'source', { value: window_ })
  Object.defineProperty(event, 'ports', { value: [channel] })
  window.dispatchEvent(event)
  return channel
}

const offered = new WeakSet<HTMLIFrameElement>()

// Ahead of the shell's own listener, which each test adds as it boots.
window.addEventListener(
  'message',
  (event: MessageEvent) => {
    const data = event.data as Record<string, unknown> | null
    if (!frameShim.enabled || !data || data.type !== 'ready') return
    const frame = frameOf(event.source)
    if (!frame || offered.has(frame)) return
    offered.add(frame)
    offerChannel(frame)
  },
  true
)
