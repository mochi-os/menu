// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// React's shared files are named in three places that no build checks
// against one another: the folder every app's page looks in first
// (MENU_SHARED, lib/web's mochi-plugin.js), the folder menu's build emits
// them into, under menu's path, and the names the shell agrees to carry
// (SHARED_FILE, public/shell.js). If any one of them drifts, the shell
// refuses every file, every app loads its own copy, and nothing fails: the
// sharing just stops. This holds the three to the real files.

const WEB = resolve(__dirname, '..')
const SHELL = readFileSync(resolve(WEB, 'public/shell.js'), 'utf8')
// Menu's own path, the first in app.json's "paths". The file carries
// comments, so it is not read as JSON.
const PATH = /"paths"\s*:\s*\[\s*"([^"]+)"/.exec(
  readFileSync(resolve(WEB, '../app.json'), 'utf8')
)?.[1]

// The shell's own rule, read from its source: a renamed or reshaped rule
// fails here rather than passing a copy of it.
function sharedRule(): RegExp {
  const found = /^\s*var SHARED_FILE = \/(.+)\/;$/m.exec(SHELL)
  if (!found) throw new Error('shell.js declares no SHARED_FILE')
  return new RegExp(found[1])
}

// What menu's build hosts, built as vite.config.ts builds it. In a Node
// process of its own: Vite's minifier does not run under jsdom, which every
// test here has (src/test/setup.ts).
const HOSTED = `
import { build } from 'vite'
import { MENU_SHARED, mochiPlugin } from '@mochi/web/vite'
const result = await build({
  root: process.cwd(),
  configFile: false,
  logLevel: 'silent',
  publicDir: false,
  plugins: [
    mochiPlugin({ frame: false, shared: true }),
    {
      name: 'entry',
      resolveId: (id) => (id === 'entry' ? '\\0entry' : null),
      load: (id) => (id === '\\0entry' ? 'export {}' : null),
    },
  ],
  build: { write: false, rollupOptions: { input: 'entry' } },
})
const output = (Array.isArray(result) ? result[0] : result).output
process.stdout.write(JSON.stringify({
  folder: MENU_SHARED,
  files: output
    .filter((item) => item.type === 'asset' && item.fileName.includes('/shared/'))
    .map((item) => item.fileName),
}))
`

describe('React’s shared files: menu’s folder, its build and the shell agree', () => {
  it('carries every file menu hosts, at the address the apps ask for', () => {
    const hosted = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', HOSTED], {
        cwd: WEB,
        encoding: 'utf8',
        timeout: 60_000,
      })
    ) as { folder: string; files: string[] }
    const rule = sharedRule()
    expect(PATH).toBeDefined()

    // The four entries and the chunks they share.
    expect(hosted.files.length).toBeGreaterThanOrEqual(4)
    for (const file of hosted.files) {
      // THE POINT: the address an app asks for is where menu's build put
      // the file, under menu's own path...
      expect(hosted.folder).toBe(`/${PATH}/${posix.dirname(file)}/`)
      // ...and the shell carries it.
      expect(rule.test(hosted.folder + posix.basename(file))).toBe(true)
    }
  }, 90_000)
})
