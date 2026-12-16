// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
import { i18n } from '@lingui/core'
import { I18nProvider } from '@lingui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MochiShellMenu } from './shell-menu'

const unread = vi.hoisted(() => ({ count: 0 }))

vi.mock('./use-menu-notifications', () => ({
  useMenuNotifications: () => ({
    notifications: Array.from({ length: unread.count }, (_, index) => ({
      id: String(index),
      read: 0,
    })),
    isLoading: false,
    isError: false,
    markAsRead: () => {},
    markAllAsRead: () => {},
  }),
}))
vi.mock('./use-push-registration', () => ({ usePushRegistration: () => {} }))
vi.mock('./use-permission-request', () => ({
  usePermissionRequest: () => ({ dialog: null }),
}))
vi.mock('./use-menu-categories', () => ({
  useMenuCategories: () => ({ categories: [], topic: null, saving: false }),
}))
vi.mock('./use-menu-apps', () => ({ useMenuApps: () => ({ data: [] }) }))
vi.mock('./use-recent-apps', () => ({ useRecentApps: () => [] }))
vi.mock('./menu-apps', () => ({ MenuShortcuts: () => null }))

i18n.loadAndActivate({ locale: 'en', messages: {} })

function badge(): string {
  const button = screen.getAllByRole('button', { name: 'Open menu' })[0]
  return button.querySelector('span.bg-notification')?.textContent ?? ''
}

function mount() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider i18n={i18n}>
        <MochiShellMenu />
      </I18nProvider>
    </QueryClientProvider>
  )
}

afterEach(() => {
  vi.restoreAllMocks()
  i18n.loadAndActivate({ locale: 'en', messages: {} })
})

describe('the unread badge', () => {
  it('shows a count up to 99 as it is', () => {
    unread.count = 42
    mount()
    expect(badge()).toBe('42')
  })

  it('shows a count past 99 through the catalogue, not a joined sign', () => {
    unread.count = 150
    const translate = vi.spyOn(i18n, '_')
    const { unmount } = mount()
    expect(badge()).toBe('99+')

    // The message the badge asked the catalogue for...
    // The spy is typed by the last overload of i18n._, which takes an id;
    // the macro calls the one that takes a descriptor.
    const asked = translate.mock.calls
      .map(([descriptor]) => descriptor as unknown)
      .find(
        (descriptor): descriptor is { id: string; message?: string } =>
          typeof descriptor === 'object' &&
          descriptor !== null &&
          (descriptor as { message?: string }).message === '{count}+'
      )
    expect(asked).toBeDefined()
    unmount()

    // ...so a catalogue that puts the sign first is followed.
    i18n.loadAndActivate({
      locale: 'xx',
      messages: { [asked!.id]: '+{count}' },
    })
    mount()
    expect(badge()).toBe('+99')
  })
})
