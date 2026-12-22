// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.
// Shell-managed permission request dialog.
// Listens for 'request-permission' postMessage from app iframes,
// shows a dialog for the user to grant or deny the permission.
import { useState, useEffect, useCallback, useRef } from 'react'
import { Trans } from '@lingui/react/macro'
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  Button,
} from '@mochi/web'
import { Shield, ShieldAlert, Check } from 'lucide-react'
import { ChromeBoundary } from './chrome-boundary'
import { menuFetch } from './menu-api'

interface PendingRequest {
  id: number
  app: string
  permission: string
  // Keys the boundary around the dialog so each request gets a fresh one. Not
  // the app's `id`: a repeated value would stop the remount exactly when a
  // hostile app caused the failure.
  sequence: number
  // Set for the normal iframe-driven request: where the result is posted back.
  reply?: (message: unknown) => void
  // Set for a shell-driven request (e.g. the microphone gate in shell.js): the
  // result is returned via a same-window CustomEvent keyed by this id instead.
  shellEventId?: string
}

// A permission code long enough to distort the dialog is refused outright
// rather than truncated: the dialog is a place to be sure of what is being
// asked, not to guess at a clipped string.
const PERMISSION_MAXIMUM = 256

// A denial is an answer, not an invitation to ask again. Without a cooldown an
// app can post request-permission in a loop until a click lands on Allow, and
// every permission the dialog can grant is worth stealing - camera, microphone,
// accounts/read, entity/read, user/sessions/write. The cooldown is the app's,
// whatever it asks for next: a url: or account: code has as many spellings as
// the app cares to invent, so one held per permission let it ask again at once
// under the next. Each further refusal doubles it, up to the maximum; a grant
// starts it over.
const DENIAL_COOLDOWN = 60000
const DENIAL_MAXIMUM = 30 * 60000

// A dialog may not open immediately after one closes. The footers differ by
// level - restricted is a single full-width Close, standard is Deny beside
// Allow - so Allow sits under the right half of where Close was. Without this
// gap the second half of a double-click lands on a button that was not there
// for the first.
const DIALOG_INTERVAL = 750

// How long the dialog is on screen before Allow answers. The app chooses the
// moment it opens, so without this a click the app has the user making - a
// game, a "tap to continue" drawn where Allow will be - lands on Allow.
const ARMING_DELAY = 1000

interface Denial {
  // When the last refusal was, and how many came in a row.
  at: number
  count: number
}

// The server's name for a request's permission, and its level.
interface Named {
  name: string
  restricted: boolean
}

function cooldown(denial: Denial): number {
  return Math.min(DENIAL_COOLDOWN * 2 ** (denial.count - 1), DENIAL_MAXIMUM)
}

// Everything the app sends is untrusted input into the trusted tree: a
// non-string permission code throws during render and unmounts the whole menu
// root.
function parsePermissionRequest(
  data: unknown
): { id: number; permission: string } | null {
  if (!data || typeof data !== 'object') return null
  const message = data as { id?: unknown; permission?: unknown }
  if (typeof message.id !== 'number' || !Number.isFinite(message.id))
    return null
  if (typeof message.permission !== 'string') return null
  const permission = message.permission.trim()
  if (!permission || permission.length > PERMISSION_MAXIMUM) return null
  return { id: message.id, permission }
}

export function usePermissionRequest() {
  const [pending, setPending] = useState<PendingRequest | null>(null)
  const sequence = useRef(0)
  const [submitting, setSubmitting] = useState(false)
  // The dialog opens only once the server has named the permission, and takes
  // its level from there too, never the app's own restricted flag. The app's
  // code is never shown: it is whatever text the app chose, inside a dialog
  // that reads as the shell's.
  const [named, setNamed] = useState<Named | null>(null)
  const [appName, setAppName] = useState('')
  // The message handlers are registered once and never see `pending` through
  // their closure, so admission is decided against refs rather than state.
  const active = useRef(false)
  const closed = useRef(0)
  // Keyed by app, so bounded by the apps the user has refused.
  const denials = useRef(new Map<string, Denial>())
  // Allow answers once the dialog has been up for ARMING_DELAY, and a pointer
  // click on it only when the press began on it once it was armed.
  const [armed, setArmed] = useState(false)
  const pressed = useRef(false)

  const open = pending !== null && named !== null

  // Whether a request may open a dialog now. Refusing is not silence: every
  // caller answers 'denied' so the app's promise settles rather than waiting
  // out its own timeout.
  const admit = useCallback((app: string): boolean => {
    if (active.current) return false
    const now = Date.now()
    if (now - closed.current < DIALOG_INTERVAL) return false
    const denied = denials.current.get(app)
    return denied === undefined || now - denied.at >= cooldown(denied)
  }, [])

  useEffect(() => {
    // Asked on the channel of the page the shell loaded in the app frame, and
    // nowhere else (shell.js, frameRequest): a page the frame holds that the
    // shell did not ask for cannot reach it, so cannot put a consent dialog
    // in front of the user as the frame's app.
    function handleMessage(event: Event) {
      const detail = (event as CustomEvent).detail as
        { data?: unknown; reply?: (message: unknown) => void } | undefined
      const data = detail?.data as Record<string, unknown> | undefined
      const reply = detail?.reply
      if (
        !data ||
        typeof data !== 'object' ||
        data.type !== 'request-permission' ||
        typeof reply !== 'function'
      )
        return

      // The app being granted comes from the shell's own server-resolved app id,
      // never the self-asserted data.app: an app must not be able to name a
      // different app in the dialog or grant a permission to one. The shell loads
      // exactly one app at a time and sets __mochi_shell.appId from /_/token.
      const appId = (
        window as unknown as { __mochi_shell?: { appId?: string } }
      ).__mochi_shell?.appId
      // A refusal below answers 'denied' wherever the message carries an id
      // to answer, as the admission refusal does.
      const id =
        typeof data.id === 'number' && Number.isFinite(data.id) ? data.id : null
      if (!appId) {
        if (id !== null)
          reply({ type: 'permission-result', id, result: 'denied' })
        return
      }

      const request = parsePermissionRequest(data)
      if (!request) {
        if (id !== null)
          reply({ type: 'permission-result', id, result: 'denied' })
        return
      }

      if (!admit(appId)) {
        reply({ type: 'permission-result', id: request.id, result: 'denied' })
        return
      }

      active.current = true
      sequence.current += 1
      setPending({
        id: request.id,
        app: appId,
        permission: request.permission,
        reply,
        sequence: sequence.current,
      })
    }

    window.addEventListener('mochi-frame-request', handleMessage)
    return () =>
      window.removeEventListener('mochi-frame-request', handleMessage)
  }, [admit])

  // Shell-driven consent (microphone bridge): only trusted shell code can fire
  // a same-window CustomEvent, and the app granted is the shell's
  // server-resolved current app id.
  useEffect(() => {
    function handleShellRequest(event: Event) {
      const detail = (event as CustomEvent).detail
      if (
        !detail ||
        typeof detail.id !== 'string' ||
        typeof detail.permission !== 'string'
      )
        return
      const appId = (
        window as unknown as { __mochi_shell?: { appId?: string } }
      ).__mochi_shell?.appId
      if (!appId) {
        window.dispatchEvent(
          new CustomEvent('mochi-shell-permission-result', {
            detail: { id: detail.id, result: 'denied' },
          })
        )
        return
      }
      // The shell raises this on the app's behalf (mic.open, camera.open), so
      // it is app-triggerable too and takes the same admission gate.
      if (!admit(appId)) {
        window.dispatchEvent(
          new CustomEvent('mochi-shell-permission-result', {
            detail: { id: detail.id, result: 'denied' },
          })
        )
        return
      }
      active.current = true
      sequence.current += 1
      setPending({
        id: 0,
        app: appId,
        permission: detail.permission,
        shellEventId: detail.id,
        sequence: sequence.current,
      })
    }
    window.addEventListener(
      'mochi-shell-permission-request',
      handleShellRequest
    )
    return () =>
      window.removeEventListener(
        'mochi-shell-permission-request',
        handleShellRequest
      )
  }, [admit])

  const respond = useCallback(
    (result: string) => {
      if (!pending) return
      if (pending.shellEventId) {
        window.dispatchEvent(
          new CustomEvent('mochi-shell-permission-result', {
            detail: { id: pending.shellEventId, result },
          })
        )
      } else if (pending.reply) {
        pending.reply({ type: 'permission-result', id: pending.id, result })
      }
      active.current = false
      closed.current = Date.now()
      setPending(null)
    },
    [pending]
  )

  // The user said no. Recorded so the same app cannot ask again, for anything,
  // until the cooldown expires. A grant that fails on the way to the server
  // answers 'denied' through respond() instead: that is our failure, not the
  // user's answer, and must not lock out a retry.
  const refuse = useCallback(() => {
    if (pending) {
      const previous = denials.current.get(pending.app)
      denials.current.set(pending.app, {
        at: Date.now(),
        count: (previous?.count ?? 0) + 1,
      })
    }
    respond('denied')
  }, [pending, respond])

  // A fresh dialog starts disarmed, with no press on Allow, and the delay runs
  // from when it appears: counted from the request, a slow name lookup would
  // open it already armed.
  useEffect(() => {
    setArmed(false)
    pressed.current = false
    if (!named) return
    const timer = setTimeout(() => setArmed(true), ARMING_DELAY)
    return () => clearTimeout(timer)
  }, [named])

  // The loaded app changed under the dialog. A modal reads as belonging to what
  // is on screen, so app A's prompt sitting over app B invites an answer to a
  // question the user is no longer being asked — and a user who navigated away
  // rather than grant it is asked again over unrelated content. Denied is the
  // honest answer: they did not say yes.
  //
  // Recorded as a refusal, the cooldown's first step: the app's own
  // navigation can close its dialog, and left unrecorded it could open a
  // fresh one as often as it chose, each with Allow arming when it chose. A
  // user who really did move away loses only the app's next ask for a while.
  useEffect(() => {
    function handleAppChange() {
      if (active.current) refuse()
    }
    window.addEventListener('mochi-shell-app-changed', handleAppChange)
    return () =>
      window.removeEventListener('mochi-shell-app-changed', handleAppChange)
  }, [refuse])

  // The dialog died in render, so the user was never asked. Answer denied and
  // free the slot: the request cannot be granted, and leaving it occupying the
  // slot would wedge consent for the rest of the session. No cooldown recorded
  // - a render failure is not the user's answer.
  const handleFailure = useCallback(() => {
    respond('denied')
  }, [respond])

  const handleAllow = useCallback(
    async (event: React.MouseEvent) => {
      if (!pending || !armed) return
      // A click from a pointer (detail counts its presses; a key's is 0)
      // whose press began anywhere but on the armed Allow.
      if (event.detail > 0 && !pressed.current) return
      setSubmitting(true)

      try {
        await menuFetch('-/permissions/grant', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            app: pending.app,
            permission: pending.permission,
          }).toString(),
        })
        denials.current.delete(pending.app)
        respond('granted')
      } catch {
        respond('denied')
      } finally {
        setSubmitting(false)
      }
    },
    [pending, armed, respond]
  )

  const handleDeny = refuse

  // Resolve the code to its translated name and level from core
  // (permissions/name), which refuses a code that names nothing real. Without
  // a name the request is answered denied and nothing is shown. No cooldown is
  // recorded: the user never answered. The name is cleared first so that the
  // next request's dialog neither opens on this one's name nor inherits its
  // arming.
  useEffect(() => {
    setNamed(null)
    if (!pending) return
    let cancelled = false
    menuFetch<{ data?: { name?: string; restricted?: boolean } }>(
      '-/permissions/name',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          permission: pending.permission,
        }).toString(),
      }
    )
      .then((body) => {
        if (cancelled) return
        const name = body?.data?.name
        if (!name) {
          respond('denied')
          return
        }
        setNamed({ name, restricted: !!body.data?.restricted })
      })
      .catch(() => {
        if (!cancelled) respond('denied')
      })
    return () => {
      cancelled = true
    }
  }, [pending, respond])

  // Resolve the app id to its display name. The id is the shell's server-
  // resolved current app id — on production installs it's an entity id, so the
  // dialog must not show it raw. The raw id shows only briefly while the
  // lookup is in flight, or if it fails.
  useEffect(() => {
    if (!pending) {
      setAppName('')
      return
    }
    setAppName(pending.app)
    let cancelled = false
    menuFetch<{ data?: { name?: string } }>('-/permissions/application', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ app: pending.app }).toString(),
    })
      .then((body) => {
        if (!cancelled && body?.data?.name) setAppName(body.data.name)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [pending])

  // Keyed per request: the boundary never clears its failed state, so without a
  // fresh instance one throw would blank every later consent dialog until
  // reload.
  const dialog = open ? (
    <ChromeBoundary key={pending.sequence} onFailure={handleFailure}>
      <ResponsiveDialog
        open={open}
        onOpenChange={(v) => {
          if (!v) refuse()
        }}
      >
        <ResponsiveDialogContent className='permission-dialog max-w-sm'>
          <ResponsiveDialogHeader>
            <div className='bg-muted mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full'>
              {named.restricted ? (
                <ShieldAlert className='h-6 w-6 text-amber-500' />
              ) : (
                <Shield className='text-primary h-6 w-6' />
              )}
            </div>
            <ResponsiveDialogTitle className='text-center'>
              <Trans>Permission request</Trans>
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription className='text-center'>
              <Trans>
                <span className='font-medium'>{appName}</span> is requesting the
                following permission:
              </Trans>
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>

          <div className='rounded-lg border px-4 py-3 text-center text-sm font-medium'>
            {named.name}
          </div>

          {named.restricted && (
            <p className='text-center text-sm text-amber-600'>
              <Trans>
                This permission must be enabled by you in the app settings.
              </Trans>
            </p>
          )}

          <ResponsiveDialogFooter className='flex-row gap-2 sm:justify-end'>
            {named.restricted ? (
              <Button variant='outline' className='flex-1' onClick={handleDeny}>
                <Trans>Close</Trans>
              </Button>
            ) : (
              <>
                <Button
                  variant='outline'
                  className='flex-1'
                  onClick={handleDeny}
                  disabled={submitting}
                >
                  <Trans>Deny</Trans>
                </Button>
                <Button
                  className='flex-1'
                  onPointerDown={() => {
                    if (armed) pressed.current = true
                  }}
                  onClick={handleAllow}
                  disabled={!armed}
                  loading={submitting}
                  icon={<Check className='size-4' />}
                >
                  <Trans>Allow</Trans>
                </Button>
              </>
            )}
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </ChromeBoundary>
  ) : null

  return { dialog }
}
