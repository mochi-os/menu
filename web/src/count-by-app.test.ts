// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { describe, expect, it } from 'vitest'
import { countByApp } from './count-by-app'

describe('countByApp', () => {
  it('counts rows for the same app together regardless of their paths', () => {
    expect(
      countByApp([
        { app: 'w', path: 'wikis' },
        { app: 'w' },
        { app: 'w', path: 'wiki-old' },
        { app: 'other', path: 'wikis' },
      ])
    ).toEqual({ w: 3, other: 1 })
  })

  it('includes apps without a path and excludes server notifications', () => {
    expect(
      countByApp([
        { app: 'w', path: 'wikis' },
        { app: 'c', path: 'chat' },
        { app: 'w', path: 'wikis' },
        { app: 'x', path: '' },
        { app: 'x' },
        { app: '' },
      ])
    ).toEqual({ w: 2, c: 1, x: 2 })
  })
})
