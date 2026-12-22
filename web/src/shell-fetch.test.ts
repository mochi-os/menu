// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { frameShim } from './test/frame-shim'

// The fetch bridge: the shell makes an app frame's requests, from the server's
// own origin, so they need no CORS preflight. Loaded as source, as in
// shell-navigate.test.ts.
const SHELL = readFileSync(resolve(__dirname, '../public/shell.js'), 'utf8')

type Call = { url: string; init: RequestInit & { headers: Headers } }

// boot mounts the shell on /feeds/, or the path given. App requests reach
// `respond`, which a test may hold open; the token mint answers at once.
function boot(respond?: (call: Call) => Promise<unknown>, path = '/feeds/') {
  document.body.innerHTML =
    '<div id="app-container"></div><div id="menu"></div><div id="shell-progress"></div>'
  window.history.replaceState({}, '', path)

  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const target = String(url)
      // The bridge's own requests, whatever their URL: only it fetches with
      // redirects left unfollowed. Recording by URL instead missed exactly
      // the requests the refusal tests are about.
      if (init?.redirect === 'manual') {
        const call = { url: target, init: init as Call['init'] }
        calls.push(call)
        if (respond) return respond(call)
        return Promise.resolve(
          new Response('{"data":1}', {
            status: 201,
            statusText: 'Created',
            headers: { 'Content-Type': 'application/json' },
          })
        )
      }
      if (target.indexOf('/_/token') >= 0) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ app: 'entity', token: 'app-token' }),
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
  const posted: Array<{ message: Record<string, unknown>; transfer: unknown }> =
    []
  const source = iframe.contentWindow as Window
  source.postMessage = ((
    message: Record<string, unknown>,
    _origin: string,
    transfer?: unknown
  ) => {
    posted.push({ message, transfer })
  }) as typeof source.postMessage

  const send = (data: Record<string, unknown>, from: Window = source) => {
    const event = new MessageEvent('message', { data })
    Object.defineProperty(event, 'source', { value: from })
    window.dispatchEvent(event)
  }
  const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve()
  }
  const results = () =>
    posted
      .filter((p) => p.message.type === 'fetch.result')
      .map((p) => p.message)

  return { send, settle, calls, posted, results, iframe }
}

afterEach(() => {
  frameShim.enabled = true
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  window.history.replaceState({}, '', '/')
})

describe('shell fetch: carries the frame’s requests in its own app', () => {
  it('fetches with the frame’s headers, no cookies, and no redirects', async () => {
    const shell = boot()
    shell.send({
      type: 'fetch',
      id: 7,
      url: 'http://localhost:3000/feeds/-/save',
      method: 'post',
      headers: [
        ['Authorization', 'Bearer app-token'],
        ['Content-Type', 'application/json'],
      ],
      body: '{"name":"x"}',
    })
    await shell.settle()

    expect(shell.calls).toHaveLength(1)
    const { url, init } = shell.calls[0]
    expect(url).toBe('http://localhost:3000/feeds/-/save')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('manual')
    expect(init.headers.get('Authorization')).toBe('Bearer app-token')
    expect(init.body).toBe('{"name":"x"}')

    const [result] = shell.results()
    expect(result).toMatchObject({
      type: 'fetch.result',
      id: 7,
      status: 201,
      statusText: 'Created',
    })
    expect(result.headers).toContainEqual(['content-type', 'application/json'])
    expect(new TextDecoder().decode(result.body as ArrayBuffer)).toBe(
      '{"data":1}'
    )
    // The body is handed over, not copied.
    const sent = shell.posted.find((p) => p.message === result)
    expect(sent?.transfer).toEqual([result.body])
  })

  it('tells a frame that asks how much of a download has come, and only one that asks', async () => {
    const chunk = new Uint8Array(1000).fill(7)
    const body = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let k = 0; k < 3; k++) controller.enqueue(chunk)
            controller.close()
          },
        }),
        { status: 200 }
      )
    const shell = boot(() => Promise.resolve(body()))
    shell.send({
      type: 'fetch',
      id: 4,
      url: '/feeds/assets/model.glb',
      method: 'GET',
      headers: [],
      progress: true,
    })
    shell.send({
      type: 'fetch',
      id: 5,
      url: '/feeds/assets/model.glb',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    const progress = shell.posted
      .filter((p) => p.message.type === 'fetch.progress')
      .map((p) => p.message)
    expect(progress.length).toBeGreaterThan(0)
    expect(progress.every((m) => m.id === 4)).toBe(true)
    expect(progress[progress.length - 1].received).toBe(3000)
    const results = shell.results()
    expect(results.map((m) => m.id).sort()).toEqual([4, 5])
    for (const result of results) {
      expect((result.body as ArrayBuffer).byteLength).toBe(3000)
    }
  })

  it('revalidates when the frame asks, and only then', async () => {
    const shell = boot()
    shell.send({
      type: 'fetch',
      id: 1,
      url: '/feeds/-/attachments/x/thumbnail',
      method: 'GET',
      headers: [],
      cache: 'no-cache',
    })
    shell.send({
      type: 'fetch',
      id: 2,
      url: '/feeds/-/list',
      method: 'GET',
      headers: [],
      cache: 'reload',
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(2)
    expect(shell.calls[0].init.cache).toBe('no-cache')
    // Nothing else the frame names reaches the request.
    expect(shell.calls[1].init.cache).toBeUndefined()
  })

  it('rebuilds a form from its entries and lets the browser type it', async () => {
    const shell = boot()
    shell.send({
      type: 'fetch',
      id: 1,
      url: '/feeds/-/upload',
      method: 'POST',
      headers: [['Content-Type', 'multipart/form-data']],
      body: {
        form: [
          ['title', 'Hello'],
          ['file', new File(['bytes'], 'notes.txt')],
        ],
      },
    })
    await shell.settle()

    const { init } = shell.calls[0]
    const form = init.body as FormData
    expect(form).toBeInstanceOf(FormData)
    expect(form.get('title')).toBe('Hello')
    expect((form.get('file') as File).name).toBe('notes.txt')
    expect(init.headers.get('Content-Type')).toBeNull()
  })

  it('sends no body on a read', async () => {
    const shell = boot()
    shell.send({
      type: 'fetch',
      id: 1,
      url: '/feeds/-/list',
      method: 'GET',
      headers: [],
      body: 'stray',
    })
    await shell.settle()
    expect(shell.calls[0].init.body).toBeUndefined()
  })

  it('answers a redirect without following it', async () => {
    const shell = boot(() =>
      Promise.resolve({ type: 'opaqueredirect', status: 0 })
    )
    shell.send({
      type: 'fetch',
      id: 2,
      url: '/feeds/-/go',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 2, redirect: true },
    ])
  })

  it('answers a failed fetch', async () => {
    const shell = boot(() => Promise.reject(new TypeError('Failed to fetch')))
    shell.send({
      type: 'fetch',
      id: 3,
      url: '/feeds/-/list',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 3, failed: true },
    ])
  })
})

// An answer is held whole in this page before the frame has it, and a JSON
// answer can carry what a peer relayed: the shell reads no further than the
// maximum the frame's request names, a failure's or a success's.
describe('shell fetch: holds an answer to the frame’s maximum', () => {
  const maximum = { answer: 2500, refusal: 1500 }

  // A body of count 1000-byte chunks, each made only when read, and what
  // became of it.
  function chunked(count: number, status = 200) {
    const record = { pulled: 0, cancelled: false }
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (record.pulled === count) {
            controller.close()
            return
          }
          record.pulled++
          controller.enqueue(new Uint8Array(1000).fill(7))
        },
        cancel() {
          record.cancelled = true
        },
      },
      { highWaterMark: 0 }
    )
    return { response: new Response(stream, { status }), record }
  }

  function ask(
    shell: ReturnType<typeof boot>,
    id: number,
    extra: Record<string, unknown> = {}
  ) {
    shell.send({
      type: 'fetch',
      id,
      url: '/feeds/-/list',
      method: 'GET',
      headers: [],
      ...extra,
    })
  }

  it('answers one past it as too large, and reads no further', async () => {
    const { response, record } = chunked(10)
    const shell = boot(() => Promise.resolve(response))
    ask(shell, 60, { maximum })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 60, large: 2500 },
    ])
    // THE POINT: the rest of the body is never read into this page.
    expect(record.cancelled).toBe(true)
    expect(record.pulled).toBeLessThan(10)
  })

  it('answers one within it whole, reporting its progress', async () => {
    const { response, record } = chunked(2)
    const shell = boot(() => Promise.resolve(response))
    ask(shell, 61, { maximum, progress: true })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    const [result] = shell.results()
    expect(result).toMatchObject({ id: 61, status: 200 })
    expect((result.body as ArrayBuffer).byteLength).toBe(2000)
    expect(record.cancelled).toBe(false)
    const progress = shell.posted
      .filter((p) => p.message.type === 'fetch.progress')
      .map((p) => p.message)
    expect(progress[progress.length - 1]).toMatchObject({
      id: 61,
      received: 2000,
    })
  })

  it('holds a failure to the refusal’s maximum', async () => {
    const long = chunked(2, 500)
    const short = chunked(1, 500)
    const responses = [long.response, short.response]
    const shell = boot(() => Promise.resolve(responses.shift()))
    ask(shell, 62, { maximum })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    ask(shell, 63, { maximum })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(2))
    const [first, second] = shell.results()
    expect(first).toEqual({ type: 'fetch.result', id: 62, large: 1500 })
    expect(long.record.cancelled).toBe(true)
    expect(second).toMatchObject({ id: 63, status: 500 })
    expect((second.body as ArrayBuffer).byteLength).toBe(1000)
  })

  it('holds a body it cannot read in steps to it too', async () => {
    const shell = boot(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        body: null,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(3000)),
      })
    )
    ask(shell, 64, { maximum })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 64, large: 2500 },
    ])
  })

  it('holds a body to nothing for a maximum below nothing', async () => {
    const { response, record } = chunked(1)
    const shell = boot(() => Promise.resolve(response))
    ask(shell, 68, { maximum: { answer: -5, refusal: -5 } })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 68, large: 0 },
    ])
    expect(record.cancelled).toBe(true)
  })

  // A download's success is held to none, its failure to the refusal's.
  it('holds only a failure for a request that names a refusal alone', async () => {
    const whole = chunked(10)
    const refused = chunked(2, 500)
    const responses = [whole.response, refused.response]
    const shell = boot(() => Promise.resolve(responses.shift()))
    ask(shell, 66, { maximum: { refusal: 1500 } })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    ask(shell, 67, { maximum: { refusal: 1500 } })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(2))
    const [first, second] = shell.results()
    expect(first).toMatchObject({ id: 66, status: 200 })
    expect((first.body as ArrayBuffer).byteLength).toBe(10000)
    expect(second).toEqual({ type: 'fetch.result', id: 67, large: 1500 })
  })

  it('reads one whole for a request that names none', async () => {
    const { response, record } = chunked(10)
    const shell = boot(() => Promise.resolve(response))
    ask(shell, 65)
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    const [result] = shell.results()
    expect(result).toMatchObject({ id: 65, status: 200 })
    expect((result.body as ArrayBuffer).byteLength).toBe(10000)
    expect(record.cancelled).toBe(false)
  })
})

// A Blob's bytes are the browser's to keep, as on the direct path: the shell
// answers a frame asking for one with a Blob, never a copy of its bytes held
// in this page, and the frame receives it without one either.
describe('shell fetch: answers a Blob request with a Blob', () => {
  // A body of the given 1000-byte chunks, the kth filled with fill[k], each
  // made only when read.
  function chunked(fill: number[], status = 200) {
    const record = { pulled: 0, cancelled: false }
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (record.pulled === fill.length) {
            controller.close()
            return
          }
          controller.enqueue(new Uint8Array(1000).fill(fill[record.pulled++]))
        },
        cancel() {
          record.cancelled = true
        },
      },
      { highWaterMark: 0 }
    )
    const response = new Response(stream, {
      status,
      headers: { 'Content-Type': 'image/png' },
    })
    return { response, record }
  }

  function ask(
    shell: ReturnType<typeof boot>,
    id: number,
    extra: Record<string, unknown> = {}
  ) {
    shell.send({
      type: 'fetch',
      id,
      url: '/feeds/-/attachments/x',
      method: 'GET',
      headers: [],
      blob: true,
      maximum: { refusal: 1500 },
      ...extra,
    })
  }

  function bytes(blob: Blob): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () =>
        resolve(new Uint8Array(reader.result as ArrayBuffer))
      reader.onerror = () => reject(reader.error)
      reader.readAsArrayBuffer(blob)
    })
  }

  function sent(shell: ReturnType<typeof boot>, message: unknown) {
    return shell.posted.find((p) => p.message === message)?.transfer
  }

  it('answers with the response’s own Blob, reading none of it here', async () => {
    const stream = chunked([7, 7, 7])
    const whole = new Blob([new Uint8Array(3000).fill(7)], {
      type: 'image/png',
    })
    const response = {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'image/png' }),
      body: stream.response.body,
      blob: vi.fn(() => Promise.resolve(whole)),
      arrayBuffer: vi.fn(() => Promise.resolve(new ArrayBuffer(3000))),
    }
    const shell = boot(() => Promise.resolve(response))
    ask(shell, 80)
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    const [result] = shell.results()
    expect(result).toMatchObject({ id: 80, status: 200 })
    expect(result.body).toBe(whole)
    // THE POINT: no byte of it is read into this page.
    expect(response.arrayBuffer).not.toHaveBeenCalled()
    expect(stream.record.pulled).toBe(0)
    // A Blob is cloned by reference, not handed over.
    expect(sent(shell, result)).toEqual([])
  })

  it('builds it from the chunks read for one it reports progress for, joining none', async () => {
    const { response } = chunked([1, 2, 3])
    const shell = boot(() => Promise.resolve(response))
    const join = vi.spyOn(Uint8Array.prototype, 'set')
    let joined = -1
    ask(shell, 81, { progress: true })
    await vi
      .waitFor(() => expect(shell.results()).toHaveLength(1))
      .finally(() => {
        // Counted before restoring, which clears the calls.
        joined = join.mock.calls.length
        join.mockRestore()
      })
    expect(joined).toBe(0)
    const [result] = shell.results()
    expect(result).toMatchObject({ id: 81, status: 200 })
    expect(result.body).toBeInstanceOf(Blob)
    const body = result.body as Blob
    expect(body.size).toBe(3000)
    expect(body.type).toBe('image/png')
    const read = await bytes(body)
    expect([read[0], read[1000], read[2000], read[2999]]).toEqual([1, 2, 3, 3])
    expect(sent(shell, result)).toEqual([])
    const progress = shell.posted
      .filter((p) => p.message.type === 'fetch.progress')
      .map((p) => p.message)
    expect(progress[progress.length - 1]).toMatchObject({
      id: 81,
      received: 3000,
    })
  })

  it('still stops at a maximum the request names for its success', async () => {
    const { response, record } = chunked([7, 7, 7, 7, 7, 7, 7, 7, 7, 7])
    const shell = boot(() => Promise.resolve(response))
    ask(shell, 82, { maximum: { answer: 2500, refusal: 1500 } })
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 82, large: 2500 },
    ])
    expect(record.cancelled).toBe(true)
  })

  // The frame reads a failure's body as the server's account of it.
  it('answers its failure as bytes, held to the refusal’s maximum', async () => {
    const long = chunked([7, 7], 500)
    const short = chunked([7], 500)
    const responses = [long.response, short.response]
    const shell = boot(() => Promise.resolve(responses.shift()))
    ask(shell, 83)
    await vi.waitFor(() => expect(shell.results()).toHaveLength(1))
    ask(shell, 84)
    await vi.waitFor(() => expect(shell.results()).toHaveLength(2))
    const [first, second] = shell.results()
    expect(first).toEqual({ type: 'fetch.result', id: 83, large: 1500 })
    expect(long.record.cancelled).toBe(true)
    expect(second).toMatchObject({ id: 84, status: 500 })
    expect((second.body as ArrayBuffer).byteLength).toBe(1000)
    expect(sent(shell, second)).toEqual([second.body])
  })
})

// Off-origin forms, and on-origin ones in another app: an origin check alone
// passes the second group.
const REFUSED_URLS = [
  ['absolute', 'https://evil.example/feeds/-/list'],
  ['protocol-relative', '//evil.example/feeds/-/list'],
  ['core route', '/_/token'],
  ['another app', '/settings/-/list'],
  ['traversal', '/feeds/../settings/-/list'],
  ['encoded traversal', '/feeds/%2e%2e/settings/-/list'],
  ['absolute same-origin', 'http://localhost:3000/settings/-/list'],
  ['root', '/'],
]

describe('shell fetch: refuses anything else, so the frame goes direct', () => {
  it.each(REFUSED_URLS)('refuses %s', async (_name, url) => {
    const shell = boot()
    shell.send({ type: 'fetch', id: 4, url, method: 'GET', headers: [] })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 4, refused: true },
    ])
  })

  it.each([['OPTIONS'], ['CONNECT'], ['TRACE'], ['']])(
    'refuses the method %s',
    async (method) => {
      const shell = boot()
      shell.send({
        type: 'fetch',
        id: 5,
        url: '/feeds/-/list',
        method,
        headers: [],
      })
      await shell.settle()
      expect(shell.calls).toHaveLength(0)
      expect(shell.results()).toEqual([
        { type: 'fetch.result', id: 5, refused: true },
      ])
    }
  )

  it('refuses headers or a body it cannot carry', async () => {
    const shell = boot()
    shell.send({
      type: 'fetch',
      id: 6,
      url: '/feeds/-/list',
      method: 'POST',
      headers: [['only-a-name']],
    })
    shell.send({
      type: 'fetch',
      id: 8,
      url: '/feeds/-/list',
      method: 'POST',
      headers: [],
      body: { unknown: true },
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 6, refused: true },
      { type: 'fetch.result', id: 8, refused: true },
    ])
  })

  it('ignores a request from any window but its frame', async () => {
    const shell = boot()
    shell.send(
      {
        type: 'fetch',
        id: 9,
        url: '/feeds/-/list',
        method: 'GET',
        headers: [],
      },
      window
    )
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([])
  })
})

// The root app's frame, made for /: its app's name is '', the name an
// unstamped frame reads as, so it was refused everything and its page
// downloaded its whole bundle on every view. It is stamped as the root app's
// from the path it was made for, and carried the paths core sends the root
// app - its assets, its actions and its images - and nothing else.
const ROOT_CARRIED = [
  ['an asset', '/assets/index-abc.js'],
  ['an action', '/-/icons'],
  ['an image', '/images/icon.svg'],
  ['an absolute same-origin asset', 'http://localhost:3000/assets/style.css'],
]

const ROOT_REFUSED = [
  ['another app', '/feeds/-/list'],
  ['another app’s assets', '/feeds/assets/index.js'],
  ['an entity', '/1sfEACmTn/-/list'],
  ['a core route', '/_/token'],
  ['the page itself', '/'],
  ['a root path without its slash', '/assets'],
  ['a path that only begins like one', '/assetsx/index.js'],
  ['traversal', '/assets/../feeds/-/list'],
  ['encoded traversal', '/assets/%2e%2e/feeds/-/list'],
  ['half-encoded traversal', '/-/.%2E/settings/-/list'],
  ['an encoded slash', '/assets/x%2F..%2F..%2Ffeeds/-/list'],
  ['an encoded slash in the first segment', '/assets%2F..%2Ffeeds/-/list'],
  ['an encoded backslash', '/assets/x%5C..%5Cfeeds'],
  ['a backslash', '/assets\\..\\feeds/-/list'],
  ['a double slash', '/-//feeds/-/list'],
  ['another origin', 'https://evil.example/assets/index.js'],
  ['protocol-relative', '//evil.example/assets/index.js'],
]

describe('shell fetch: the root app’s frame', () => {
  it('is stamped as the root app’s from the path it was made for', () => {
    const shell = boot(undefined, '/')
    expect(shell.iframe.dataset.app).toBe('')
    expect(shell.iframe.dataset.root).toBe('true')
  })

  it('leaves another app’s frame without the stamp', () => {
    const shell = boot()
    expect(shell.iframe.dataset.app).toBe('feeds')
    expect(shell.iframe.dataset.root).toBeUndefined()
  })

  it.each(ROOT_CARRIED)('carries %s', async (_name, url) => {
    const shell = boot(undefined, '/')
    shell.send({
      type: 'fetch',
      id: 30,
      url,
      method: 'GET',
      headers: [['Authorization', 'Bearer root-token']],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(1)
    const { init } = shell.calls[0]
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('manual')
    expect(init.headers.get('Authorization')).toBe('Bearer root-token')
    expect(shell.results()).toMatchObject([{ id: 30, status: 201 }])
  })

  it.each(ROOT_REFUSED)('refuses %s', async (_name, url) => {
    const shell = boot(undefined, '/')
    shell.send({ type: 'fetch', id: 31, url, method: 'GET', headers: [] })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 31, refused: true },
    ])
  })

  // An empty name is not the stamp: a frame whose name went missing, or came
  // out empty for a path other than /, is refused everything.
  it('refuses the root app’s frame once its name is gone', async () => {
    const shell = boot(undefined, '/')
    delete shell.iframe.dataset.app
    shell.send({
      type: 'fetch',
      id: 32,
      url: '/assets/index-abc.js',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 32, refused: true },
    ])
  })

  it('refuses a frame whose name came out empty without the stamp', async () => {
    const shell = boot()
    shell.iframe.dataset.app = ''
    shell.send({
      type: 'fetch',
      id: 33,
      url: '/assets/index-abc.js',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 33, refused: true },
    ])
  })

  it('refuses a frame stamped with anything but the root stamp', async () => {
    const shell = boot(undefined, '/')
    shell.iframe.dataset.root = ''
    shell.send({
      type: 'fetch',
      id: 35,
      url: '/assets/index-abc.js',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 35, refused: true },
    ])
  })

  it('refuses the root app’s paths to another app’s frame', async () => {
    const shell = boot()
    shell.send({
      type: 'fetch',
      id: 34,
      url: '/assets/index-abc.js',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 34, refused: true },
    ])
  })

  it('stamps a frame it makes for / on a navigation, and only that one', async () => {
    const shell = boot()
    window.history.pushState({}, '', '/')
    window.dispatchEvent(new PopStateEvent('popstate'))
    await shell.settle()
    const root = document.getElementById('app-frame') as HTMLIFrameElement
    expect(root).not.toBe(shell.iframe)
    expect(root.dataset.app).toBe('')
    expect(root.dataset.root).toBe('true')
    expect(shell.iframe.dataset.root).toBeUndefined()
  })
})

describe('shell fetch: ends with the frame’s say-so', () => {
  it('aborts a request the frame abandons', async () => {
    const shell = boot(() => new Promise(() => {}))
    shell.send({
      type: 'fetch',
      id: 10,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    const signal = shell.calls[0].init.signal as AbortSignal
    expect(signal.aborted).toBe(false)

    shell.send({ type: 'fetch.abort', id: 11 })
    expect(signal.aborted).toBe(false)
    shell.send({ type: 'fetch.abort', id: 10 })
    expect(signal.aborted).toBe(true)
  })

  it('aborts a frame’s requests when the frame is removed', async () => {
    const shell = boot(() => new Promise(() => {}))
    shell.send({
      type: 'fetch',
      id: 12,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    const signal = shell.calls[0].init.signal as AbortSignal

    // Crossing apps mounts a new frame; the old one stays on screen until the
    // new one is ready, and so do its requests, as its own would.
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    const next = document.getElementById('app-frame') as HTMLIFrameElement
    expect(next).not.toBe(shell.iframe)
    expect(signal.aborted).toBe(false)

    const fresh = next.contentWindow as Window
    fresh.postMessage = (() => {}) as typeof fresh.postMessage
    shell.send({ type: 'ready' }, fresh)
    await shell.settle()
    expect(signal.aborted).toBe(true)
  })

  it('answers only the frame that asked', async () => {
    let release: (value: unknown) => void = () => {}
    const shell = boot(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    shell.send({
      type: 'fetch',
      id: 13,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()

    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    const next = document.getElementById('app-frame') as HTMLIFrameElement
    const answered: Array<Record<string, unknown>> = []
    const fresh = next.contentWindow as Window
    fresh.postMessage = ((message: Record<string, unknown>) => {
      answered.push(message)
    }) as typeof fresh.postMessage

    // The feeds frame's answer lands after the settings frame replaced it:
    // it goes to the feeds frame, never the one now on screen.
    release(new Response('{"data":"feeds"}', { status: 200 }))
    await shell.settle()
    expect(answered.filter((m) => m.type === 'fetch.result')).toEqual([])
    expect(shell.results()).toMatchObject([{ id: 13, status: 200 }])
  })

  // Crossing apps keeps the outgoing frame on screen until the next is ready,
  // and its page may still be saving as it goes. Its requests used to be
  // dropped unsent - only the new frame was heard - and the page waited for
  // ever on the answer.
  async function crossed(respond?: (call: Call) => Promise<unknown>) {
    const shell = boot(respond)
    shell.send({ type: 'navigate-external', url: '/settings/' })
    await shell.settle()
    const next = document.getElementById('app-frame') as HTMLIFrameElement
    expect(next).not.toBe(shell.iframe)
    return { shell, next }
  }

  it('carries the outgoing frame’s requests during a switch', async () => {
    const { shell } = await crossed()
    shell.send({
      type: 'fetch',
      id: 16,
      url: '/feeds/-/save',
      method: 'POST',
      headers: [],
      body: 'unsaved',
    })
    await shell.settle()

    expect(shell.calls.map((call) => call.url)).toEqual([
      'http://localhost:3000/feeds/-/save',
    ])
    expect(shell.results()).toMatchObject([{ id: 16, status: 201 }])
  })

  it('holds the outgoing frame to its own app, not the one replacing it', async () => {
    const { shell } = await crossed()
    shell.send({
      type: 'fetch',
      id: 17,
      url: '/settings/-/list',
      method: 'GET',
      headers: [],
    })
    await shell.settle()

    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 17, refused: true },
    ])
  })

  it('ends the outgoing frame’s requests when it is removed', async () => {
    const { shell, next } = await crossed(() => new Promise(() => {}))
    shell.send({
      type: 'fetch',
      id: 18,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    const signal = shell.calls[0].init.signal as AbortSignal

    shell.send({ type: 'fetch.abort', id: 99 })
    expect(signal.aborted).toBe(false)

    const fresh = next.contentWindow as Window
    fresh.postMessage = (() => {}) as typeof fresh.postMessage
    shell.send({ type: 'ready' }, fresh)
    await shell.settle()
    expect(signal.aborted).toBe(true)
  })

  it('lets the outgoing frame cancel its own request', async () => {
    const { shell } = await crossed(() => new Promise(() => {}))
    shell.send({
      type: 'fetch',
      id: 19,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    const signal = shell.calls[0].init.signal as AbortSignal

    shell.send({ type: 'fetch.abort', id: 19 })
    expect(signal.aborted).toBe(true)
  })

  // The outgoing page may still be loading a lazy chunk that imports React
  // when the switch starts.
  it('carries a shared file for the outgoing frame, without its headers', async () => {
    const { shell } = await crossed()
    shell.send({
      type: 'fetch',
      id: 20,
      url: SHARED,
      method: 'GET',
      headers: [['Authorization', 'Bearer app-token']],
    })
    await shell.settle()

    expect(shell.calls).toHaveLength(1)
    // THE POINT: the outgoing frame's token goes nowhere near menu's path.
    expect([...shell.calls[0].init.headers.keys()]).toEqual([])
    expect(shell.results()).toMatchObject([{ id: 20, status: 201 }])
  })

  // A frame that navigates itself stays the same window, so answers to the
  // page that left would reach whatever page it loaded next. They end as the
  // page goes: 'leaving' from the page, or, for bundles that send none, the
  // frame loading again.
  it('aborts the requests of a page that leaves', async () => {
    const shell = boot(() => new Promise(() => {}))
    shell.send({
      type: 'fetch',
      id: 14,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    const signal = shell.calls[0].init.signal as AbortSignal

    shell.send({ type: 'leaving' })
    expect(signal.aborted).toBe(true)
  })

  it('aborts them when the frame loads another page', async () => {
    const shell = boot(() => new Promise(() => {}))
    // The frame's own first page.
    shell.iframe.dispatchEvent(new Event('load'))
    shell.send({
      type: 'fetch',
      id: 15,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    const signal = shell.calls[0].init.signal as AbortSignal
    expect(signal.aborted).toBe(false)

    shell.iframe.dispatchEvent(new Event('load'))
    expect(signal.aborted).toBe(true)
  })

  // A page reloading itself in its frame (page-load recovery, a granted
  // permission) asks for its scripts as it parses, before the frame's load,
  // and Chrome delivers the 'leaving' of the page before with no source.
  it('tells the page now in the frame which requests the load ended, and answers one asked again', async () => {
    let asked = 0
    const shell = boot(() =>
      asked++ === 0
        ? new Promise(() => {})
        : Promise.resolve(new Response('', { status: 200 }))
    )
    shell.iframe.dispatchEvent(new Event('load'))
    const ask = {
      type: 'fetch',
      id: 'a1',
      url: '/feeds/assets/index-a.js',
      method: 'GET',
      headers: [],
    }
    shell.send(ask)
    await shell.settle()
    const signal = shell.calls[0].init.signal as AbortSignal

    shell.iframe.dispatchEvent(new Event('load'))
    expect(signal.aborted).toBe(true)
    // THE POINT: told at once, the page asks again rather than waiting out
    // its loader's minute.
    expect(shell.posted.map((p) => p.message)).toContainEqual({
      type: 'fetch.ended',
      ids: ['a1'],
    })

    shell.send(ask)
    await shell.settle()
    expect(shell.results()).toMatchObject([{ id: 'a1', status: 200 }])
  })

  it('tells nothing of requests ended as a page says it is leaving', async () => {
    const shell = boot(() => new Promise(() => {}))
    shell.send({
      type: 'fetch',
      id: 'a2',
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    shell.send({ type: 'leaving' })
    expect((shell.calls[0].init.signal as AbortSignal).aborted).toBe(true)
    expect(
      shell.posted.filter((p) => p.message.type === 'fetch.ended')
    ).toEqual([])
  })

  it('tells the frame the bridge is there', async () => {
    const shell = boot()
    shell.send({ type: 'ready' })
    await shell.settle()
    const init = shell.posted.find((p) => p.message.type === 'init')
    expect(init?.message.fetch).toBe(true)
    // and that it reports a carried download's progress, without which a
    // frame that needs to see one moving loads it itself.
    expect(init?.message.progress).toBe(true)
  })
})

// A page's own channel (fetch.port): the shell answers the page's requests on
// it, and no later page in the frame can hear them there, as the channel goes
// with the page. Through the frame's window, which a page navigating its frame
// itself hands to the next page before the shell hears it leave, an answer
// that settled late reached whichever page held the frame.
describe('shell fetch: a page’s own channel', () => {
  const opened: MessagePort[] = []
  afterEach(() => {
    opened.splice(0).forEach((port) => port.close())
  })

  // A channel offered to the shell as the frame's page offers it, and what
  // the shell has said on it.
  function offer(shell: ReturnType<typeof boot>) {
    const channel = new MessageChannel()
    opened.push(channel.port1, channel.port2)
    const heard: Array<Record<string, unknown>> = []
    channel.port1.onmessage = (event) => heard.push(event.data)
    const event = new MessageEvent('message', { data: { type: 'fetch.port' } })
    Object.defineProperty(event, 'source', {
      value: shell.iframe.contentWindow,
    })
    Object.defineProperty(event, 'ports', { value: [channel.port2] })
    window.dispatchEvent(event)
    return { port: channel.port1, heard }
  }

  it('tells the frame it takes one', async () => {
    const shell = boot()
    shell.send({ type: 'ready' })
    await shell.settle()
    const init = shell.posted.find((p) => p.message.type === 'init')
    expect(init?.message.port).toBe(true)
  })

  it('answers a request on the channel it came on, and not the frame’s window', async () => {
    const shell = boot()
    const { port, heard } = offer(shell)
    port.postMessage({
      type: 'fetch',
      id: 21,
      url: '/feeds/-/list',
      method: 'GET',
      headers: [],
    })
    await vi.waitFor(() => expect(heard).toHaveLength(1))
    expect(heard[0]).toMatchObject({
      type: 'fetch.result',
      id: 21,
      status: 201,
    })
    expect(shell.calls[0].url).toBe('http://localhost:3000/feeds/-/list')
    expect(shell.results()).toEqual([])
  })

  it('ends a request the page abandons on its channel', async () => {
    const shell = boot(() => new Promise(() => {}))
    const { port } = offer(shell)
    port.postMessage({
      type: 'fetch',
      id: 22,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await vi.waitFor(() => expect(shell.calls).toHaveLength(1))
    const signal = shell.calls[0].init.signal as AbortSignal
    port.postMessage({ type: 'fetch.abort', id: 22 })
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
  })

  it('ends the requests of a page that leaves, and closes its channel', async () => {
    const shell = boot(() => new Promise(() => {}))
    const { port, heard } = offer(shell)
    port.postMessage({
      type: 'fetch',
      id: 23,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await vi.waitFor(() => expect(shell.calls).toHaveLength(1))
    const signal = shell.calls[0].init.signal as AbortSignal
    shell.send({ type: 'leaving' })
    expect(signal.aborted).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(heard).toEqual([])
    expect(shell.results()).toEqual([])
  })

  it('names no request the load ended on a page’s channel', async () => {
    const shell = boot(() => new Promise(() => {}))
    shell.iframe.dispatchEvent(new Event('load'))
    const { port } = offer(shell)
    port.postMessage({
      type: 'fetch',
      id: 28,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await vi.waitFor(() => expect(shell.calls).toHaveLength(1))
    shell.iframe.dispatchEvent(new Event('load'))
    expect((shell.calls[0].init.signal as AbortSignal).aborted).toBe(true)
    // The channel went with its page: the page now in the frame asked
    // nothing on it.
    expect(
      shell.posted.filter((p) => p.message.type === 'fetch.ended')
    ).toEqual([])
  })

  it('answers nothing to the frame’s window for a page that has left', async () => {
    let finish: (response: Response) => void = () => {}
    const shell = boot(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve
        })
    )
    shell.send({
      type: 'fetch',
      id: 24,
      url: '/feeds/-/slow',
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    shell.send({ type: 'leaving' })
    finish(
      new Response('{"data":"meant for the page that left"}', { status: 200 })
    )
    await shell.settle()
    expect(shell.results()).toEqual([])
  })
})

// React's shared files: any app's frame may have menu's copy carried, and
// nothing beside them, with none of the frame's own headers.
const SHARED = '/menu/assets/shared/react-dom-client-B4cgimk2.js'

describe('shell fetch: React’s shared files in menu’s assets', () => {
  it('carries one for another app’s frame, without the frame’s headers', async () => {
    const shell = boot()
    shell.send({
      type: 'fetch',
      id: 40,
      url: SHARED,
      method: 'GET',
      headers: [
        ['Authorization', 'Bearer app-token'],
        ['X-Other', 'value'],
      ],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(1)
    const { url, init } = shell.calls[0]
    expect(url).toBe('http://localhost:3000' + SHARED)
    expect(init.method).toBe('GET')
    // THE POINT: the frame's app token never reaches menu's path.
    expect([...init.headers.keys()]).toEqual([])
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('manual')
    expect(shell.results()[0]).toMatchObject({ id: 40, status: 201 })
  })

  it('carries the shared stylesheet, without the frame’s headers', async () => {
    const shell = boot()
    const sheet = '/menu/assets/shared/theme-YM96Qtn-.css'
    shell.send({
      type: 'fetch',
      id: 44,
      url: sheet,
      method: 'GET',
      headers: [['Authorization', 'Bearer app-token']],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(1)
    const { url, init } = shell.calls[0]
    expect(url).toBe('http://localhost:3000' + sheet)
    // THE POINT: carried, and the frame's app token never reaches menu's path.
    expect([...init.headers.keys()]).toEqual([])
    expect(init.credentials).toBe('omit')
  })

  it('carries one for the root app’s frame', async () => {
    const shell = boot(undefined, '/')
    shell.send({
      type: 'fetch',
      id: 41,
      url: SHARED,
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(1)
  })

  it.each([
    ['POST', 'POST', SHARED],
    ['HEAD', 'HEAD', SHARED],
    ['a query', 'GET', SHARED + '?x=1'],
    ['a source map', 'GET', '/menu/assets/shared/react-B4cgimk2.js.map'],
    ['a font', 'GET', '/menu/assets/shared/react-B4cgimk2.woff2'],
    ['a name with no hash', 'GET', '/menu/assets/shared/react.js'],
    ['a hash too short', 'GET', '/menu/assets/shared/react-B4cgimk.js'],
    ['a folder below', 'GET', '/menu/assets/shared/x/react-B4cgimk2.js'],
    ['menu’s other assets', 'GET', '/menu/assets/index-B4cgimk2.js'],
    ['a climb out', 'GET', '/menu/assets/shared/../index-B4cgimk2.js'],
    ['an encoded climb', 'GET', '/menu/assets/shared/%2e%2e/index-B4cgimk2.js'],
    ['an encoded slash', 'GET', '/menu/assets/shared/x%2freact-B4cgimk2.js'],
    ['an empty segment', 'GET', '/menu//assets/shared/react-B4cgimk2.js'],
    ['menu’s actions', 'GET', '/menu/-/apps'],
    ['another server', 'GET', 'https://evil.example' + SHARED],
    ['protocol-relative', 'GET', '//evil.example' + SHARED],
  ])('refuses %s', async (_name, method, url) => {
    const shell = boot()
    shell.send({ type: 'fetch', id: 42, url, method, headers: [] })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 42, refused: true },
    ])
  })

  it('refuses a frame with no stamp', async () => {
    const shell = boot()
    delete shell.iframe.dataset.app
    shell.send({
      type: 'fetch',
      id: 43,
      url: SHARED,
      method: 'GET',
      headers: [],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 43, refused: true },
    ])
  })
})

// The fonts: menu's own copy of each, in its assets folder, which every app's
// stylesheet names under the same file name.
const FONT =
  '/menu/assets/atkinson-hyperlegible-latin-400-normal-BrHNak5F.woff2'

describe('shell fetch: the fonts in menu’s assets', () => {
  it('carries one for another app’s frame, without the frame’s headers', async () => {
    const shell = boot()
    shell.send({
      type: 'fetch',
      id: 60,
      url: FONT,
      method: 'GET',
      headers: [['Authorization', 'Bearer app-token']],
    })
    await shell.settle()
    expect(shell.calls).toHaveLength(1)
    const { url, init } = shell.calls[0]
    expect(url).toBe('http://localhost:3000' + FONT)
    // THE POINT: the frame's app token never reaches menu's path.
    expect([...init.headers.keys()]).toEqual([])
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('manual')
  })

  it.each([
    ['POST', 'POST', FONT],
    ['a query', 'GET', FONT + '?x=1'],
    ['a WOFF', 'GET', FONT.replace(/2$/, '')],
    ['a TTF', 'GET', FONT.replace(/woff2$/, 'ttf')],
    ['a name with no hash', 'GET', '/menu/assets/atkinson.woff2'],
    ['a folder below', 'GET', '/menu/assets/files/face-B4cgimk2.woff2'],
    ['the shared folder', 'GET', '/menu/assets/shared/face-B4cgimk2.woff2'],
    ['another app’s folder', 'GET', '/chat/assets/face-B4cgimk2.woff2'],
    ['a climb out', 'GET', '/menu/assets/../face-B4cgimk2.woff2'],
    ['an encoded climb', 'GET', '/menu/assets/%2e%2e/face-B4cgimk2.woff2'],
    ['an encoded slash', 'GET', '/menu/assets/x%2fface-B4cgimk2.woff2'],
    ['another server', 'GET', 'https://evil.example' + FONT],
  ])('refuses %s', async (_name, method, url) => {
    const shell = boot()
    shell.send({ type: 'fetch', id: 61, url, method, headers: [] })
    await shell.settle()
    expect(shell.calls).toHaveLength(0)
    expect(shell.results()).toEqual([
      { type: 'fetch.result', id: 61, refused: true },
    ])
  })
})

// A shared file menu does not have: an app built with other React files than
// this menu's asks for it on every page view, so the shell asks the server
// once and refuses it from then on.
describe('shell fetch: a shared file menu does not have', () => {
  const status = (code: number) => () =>
    Promise.resolve(new Response('', { status: code }))
  const ask = (
    shell: ReturnType<typeof boot>,
    id: number,
    url: string = SHARED
  ) => shell.send({ type: 'fetch', id, url, method: 'GET', headers: [] })

  it.each([404, 410])(
    'asks the server once after a %i, and refuses it after',
    async (code) => {
      const shell = boot(status(code))
      ask(shell, 50)
      await shell.settle()
      ask(shell, 51)
      await shell.settle()
      // THE POINT: the second ask costs no request, and the frame takes its
      // own copy at once.
      expect(shell.calls).toHaveLength(1)
      expect(shell.results()).toEqual([
        expect.objectContaining({ id: 50, status: code }),
        { type: 'fetch.result', id: 51, refused: true },
      ])
    }
  )

  it.each([
    ['a fragment', SHARED + '#x'],
    ['a bare ?', SHARED + '?'],
  ])('refuses it again when asked with %s', async (_name, url) => {
    const shell = boot(status(404))
    ask(shell, 57)
    await shell.settle()
    ask(shell, 58, url)
    await shell.settle()
    // THE POINT: the same file under another href is still the same miss.
    expect(shell.calls).toHaveLength(1)
    expect(shell.results()[1]).toEqual({
      type: 'fetch.result',
      id: 58,
      refused: true,
    })
  })

  it.each([500, 503, 429])('asks again after a %i', async (code) => {
    const shell = boot(status(code))
    ask(shell, 52)
    await shell.settle()
    ask(shell, 53)
    await shell.settle()
    expect(shell.calls).toHaveLength(2)
  })

  it('still carries the other shared files, and the app’s own', async () => {
    const shell = boot((call) =>
      call.url.endsWith(SHARED)
        ? status(404)()
        : Promise.resolve(new Response('x', { status: 200 }))
    )
    ask(shell, 54)
    await shell.settle()
    ask(shell, 55, '/menu/assets/shared/react-B1g3_Xmn.js')
    ask(shell, 56, '/feeds/assets/shared/react-dom-client-B4cgimk2.js')
    await shell.settle()
    expect(shell.calls).toHaveLength(3)
  })

  it('forgets them all past 64, and asks for the first again', async () => {
    const shell = boot(status(404))
    const name = (i: number) =>
      `/menu/assets/shared/react-${String(i).padStart(8, '0')}.js`
    for (let i = 0; i <= 64; i++) {
      ask(shell, 100 + i, name(i))
      await shell.settle()
    }
    expect(shell.calls).toHaveLength(65)
    ask(shell, 200, name(0))
    await shell.settle()
    // THE POINT: a frame naming file after file cannot grow the list
    // without bound.
    expect(shell.calls).toHaveLength(66)
  })
})
