// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { type Notification } from '@mochi/web'

/**
 * How many of the notifications each app sent, by the path the app opens at,
 * or by its id where it has none.
 */
export function countByApp(
  notifications: Pick<Notification, 'app' | 'path'>[]
): Record<string, number> {
  const counts = new Map<string, number>()
  for (const { app, path } of notifications) {
    const key = path || app
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return Object.fromEntries(counts)
}
