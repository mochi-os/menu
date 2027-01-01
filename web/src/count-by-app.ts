// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { type Notification } from '@mochi/web'

/** Count by the app's ID, which stays the same when its path changes. */
export function countByApp(
  notifications: Pick<Notification, 'app' | 'path'>[]
): Record<string, number> {
  const counts = new Map<string, number>()
  for (const { app } of notifications) {
    if (app) counts.set(app, (counts.get(app) ?? 0) + 1)
  }
  return Object.fromEntries(counts)
}
