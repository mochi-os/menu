// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { FirstLoadSpinner } from '@mochi/web/components/first-load'
import { render } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

const PAGE = readFileSync(resolve(__dirname, '../public/shell.html'), 'utf8')

// Every drawn element in order, with what it is drawn with. Classes are left
// out: the app sizes by Tailwind and the shell page by its own rules.
function drawing(root: ParentNode) {
  return [...root.querySelectorAll('svg, svg *')].map((element) => [
    element.tagName,
    Object.fromEntries(
      [...element.attributes]
        .filter((attribute) => attribute.name !== 'class')
        .map((attribute) => [attribute.name, attribute.value])
        .sort()
    ),
  ])
}

// The app's takes the shell's place in the same spot: a difference would show
// as a jump half way through loading.
it('draws the same logo on the shell page as the apps do', () => {
  const page = new DOMParser().parseFromString(PAGE, 'text/html')
  const shell = drawing(page.getElementById('shell-loader')!)
  const app = drawing(render(<FirstLoadSpinner />).container)
  expect(shell.length).toBeGreaterThan(10)
  expect(shell).toEqual(app)
})

// The theme's density and the text size move rem and Tailwind's spacing, and
// not alike on the two pages: only pixels keep the logo one size throughout.
it('is the same fixed size on the shell page as in the apps', () => {
  const { container } = render(<FirstLoadSpinner />)
  const classes = [...container.querySelectorAll('*')].flatMap(
    (element) => element.getAttribute('class')?.match(/(?<=size-\[)\d+px/) ?? []
  )
  expect(classes).toEqual(['64px', '36px'])
  const [logo, face] = classes
  expect(PAGE).toMatch(
    new RegExp(`#shell-loader > div \\{[^}]*width: ${logo}; height: ${logo};`)
  )
  expect(PAGE).toContain(
    `#shell-loader svg { width: ${face}; height: ${face}; }`
  )
})
