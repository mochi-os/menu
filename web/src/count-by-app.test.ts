// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { describe, expect, it } from 'vitest'
import { countByApp } from './count-by-app'

describe('countByApp', () => {
  it('counts by path, and by id for an app that opens at none', () => {
    expect(
      countByApp([
        { app: 'w', path: 'wikis' },
        { app: 'c', path: 'chat' },
        { app: 'w', path: 'wikis' },
        { app: 'x', path: '' },
        { app: 'x' },
      ])
    ).toEqual({ wikis: 2, chat: 1, x: 2 })
  })
})
