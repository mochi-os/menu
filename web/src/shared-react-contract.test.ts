// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// React's shared files are named in four places that no build checks
// against one another: the folder every app's page looks in first
// (MENU_SHARED, lib/web's mochi-plugin.js), the folder menu's own build
// config emits them into (vite.config.ts), the folder the server serves
// menu's /assets/ from (app.json), and the names the shell agrees to carry
// (SHARED_FILE, public/shell.js). If any one of them drifts - menu's config
// dropping shared: true, say - the shell has nothing to carry, every app
// loads its own copy, and nothing fails: the sharing just stops. This holds
// the four to the real files. The fonts follow the same four: MENU_FONTS,
// the fonts menu's build writes from lib/web's theme, the same "assets"
// action, and SHARED_FONT.

const WEB = resolve(__dirname, '..')
const SHELL = readFileSync(resolve(WEB, 'public/shell.js'), 'utf8')
// app.json carries comments, so it is not read as JSON.
const APP_JSON = readFileSync(resolve(WEB, '../app.json'), 'utf8')
// Menu's own path, the first in "paths".
const PATH = /"paths"\s*:\s*\[\s*"([^"]+)"/.exec(APP_JSON)?.[1]
// The folder the "assets" action serves /<path>/assets/<file> from, relative
// to the app's version folder (core/server/web.go, the Files branch).
const ASSETS = /"assets"\s*:\s*\{\s*"files"\s*:\s*"([^"]+)"/.exec(APP_JSON)?.[1]

// The shell's own rule, read from its source: a renamed or reshaped rule
// fails here rather than passing a copy of it.
function sharedRule(name = 'SHARED_FILE'): RegExp {
  const found = new RegExp(`^\\s*var ${name} = \\/(.+)\\/;$`, 'm').exec(SHELL)
  if (!found) throw new Error(`shell.js declares no ${name}`)
  return new RegExp(found[1])
}

// What menu's build hosts: menu's own vite.config.ts, built in memory, so a
// change to its plugins or its output folder shows here. In a Node process of
// its own: Vite's minifier does not run under jsdom, which every test here
// has (src/test/setup.ts). English only, which changes nothing but the
// catalogs and makes it quicker.
const HOSTED = `
import path from 'node:path'
import { build } from 'vite'
import { MENU_FONTS, MENU_SHARED } from '@mochi/web/vite'
let outDir = ''
const result = await build({
  root: process.cwd(),
  configFile: 'vite.config.ts',
  logLevel: 'silent',
  plugins: [
    {
      name: 'out-dir',
      configResolved(config) {
        outDir = path.resolve(config.root, config.build.outDir)
      },
    },
  ],
  build: { write: false },
})
const output = (Array.isArray(result) ? result[0] : result).output
process.stdout.write(JSON.stringify({
  folder: MENU_SHARED,
  fontFolder: MENU_FONTS,
  outDir,
  files: output
    .filter((item) => item.type === 'asset' && /\\/shared\\/[^/]+\\.(js|css)$/.test(item.fileName))
    .map((item) => item.fileName),
  fonts: output
    .filter((item) => item.type === 'asset' && item.fileName.endsWith('.woff2'))
    .map((item) => item.fileName),
}))
`

describe('React’s shared files: apps, menu’s build, the server and the shell agree', () => {
  it('carries every file menu hosts, at the address the apps ask for', () => {
    const hosted = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', HOSTED], {
        cwd: WEB,
        encoding: 'utf8',
        env: { ...process.env, BUILD_LOCALES: 'en' },
        timeout: 120_000,
      })
    ) as {
      folder: string
      fontFolder: string
      outDir: string
      files: string[]
      fonts: string[]
    }
    const rule = sharedRule()
    expect(PATH).toBeDefined()
    expect(ASSETS).toBeDefined()

    // THE POINT, first: menu's real build hosts them at all - the four
    // entries and the chunks they share.
    expect(hosted.files.length).toBeGreaterThanOrEqual(4)
    // ...and the stylesheet every framed app shares.
    expect(
      hosted.files.some((file) => /\/theme-[\w-]{8}\.css$/.test(file))
    ).toBe(true)
    // The address an app asks for lies under menu's "assets" action...
    const action = `/${PATH}/assets/`
    expect(hosted.folder.startsWith(action)).toBe(true)
    for (const file of hosted.files) {
      const name = posix.basename(file)
      // ...which serves it from the very file menu's build wrote...
      expect(resolve(hosted.outDir, file)).toBe(
        resolve(WEB, '..', ASSETS!, hosted.folder.slice(action.length), name)
      )
      // ...and the shell carries it.
      expect(rule.test(hosted.folder + name)).toBe(true)
    }

    // The fonts, the same way: menu's build writes the theme's fonts, which
    // every app asks for at MENU_FONTS before its own copy.
    const fonts = sharedRule('SHARED_FONT')
    expect(hosted.fonts.length).toBeGreaterThanOrEqual(1)
    expect(hosted.fontFolder.startsWith(action)).toBe(true)
    for (const file of hosted.fonts) {
      const name = posix.basename(file)
      expect(resolve(hosted.outDir, file)).toBe(
        resolve(
          WEB,
          '..',
          ASSETS!,
          hosted.fontFolder.slice(action.length),
          name
        )
      )
      expect(fonts.test(hosted.fontFolder + name)).toBe(true)
    }
  }, 150_000)
})
