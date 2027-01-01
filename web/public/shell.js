// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.

// Mochi Shell: postMessage relay, URL sync, localStorage proxy
// This runs in the top-level shell page. No UI rendering — that's the menu app's job.

(function() {
    'use strict';

    var staleIframe = null; // old iframe kept visible during transition
    var menuEl = document.getElementById('menu');
    var shellConfig = null; // populated by /_/shell fetch
    var currentAppPath = getAppNameFromPath(framePath(window.location.pathname));
    // Server-resolved entity id of the loaded app, set by fetchToken; null
    // until the first token resolves and during any navigation that replaces
    // the frame (enterApp, swapPage). Permission checks and the app's
    // localStorage namespace key on this.
    var currentAppEntity = null;
    // The id the last mint installed. Unlike currentAppEntity it survives a
    // swap under one first segment, where nested routes can put another app,
    // so the installer can tell when the page now loaded is another app's.
    var lastAppEntity = null;

    // Entries the shell itself pushed. navigate-back may not pop past them.
    var shellHistoryDepth = 0;
    // Each entry the shell pushes records its own depth, so a browser
    // back/forward (popstate) restores the count instead of leaving it at
    // whatever the pushes summed to - which let navigate-back pop past the
    // entry the shell started at.
    function historyPush(path) {
        // A push drops the entries ahead, so a walk back to the page that
        // holds unsaved edits (popstate) has nowhere to go: left set, the flag
        // would swallow the user's next back or forward.
        restoring = false;
        shellHistoryDepth++;
        history.pushState({ depth: shellHistoryDepth }, '', historyPath(path));
        navigated();
    }
    function historyReplace(path) {
        history.replaceState({ depth: shellHistoryDepth }, '', historyPath(path));
        navigated();
    }
    // Neither fires popstate, and the frame's own word that it moved comes on
    // its page's channel, which the menu app does not hear: it is told here, for
    // what it shows by the page on screen (use-menu-notifications.ts).
    function navigated() {
        window.dispatchEvent(new CustomEvent('mochi-shell-navigated'));
    }
    // An address as the address bar shows it: without page-load recovery's
    // _reload, which marks the one load it was made for (lib/web,
    // page-load-recovery.ts), and kept, would skip a later page's recovery.
    function historyPath(path) {
        return String(path).replace(/([?&])_reload=[^&#]*(&?)/g, function(match, before, after) {
            return after ? before : '';
        }).replace(/\?(#|$)/, '$1');
    }
    function historyDepthRestore() {
        var state = history.state;
        shellHistoryDepth = (state && typeof state.depth === 'number' && state.depth > 0) ? state.depth : 0;
    }

    var TITLE_MAXIMUM = 200;
    var STORAGE_MAXIMUM = 64 * 1024;

    // The single writer of window.__mochi_shell.appId, announcing every change.
    // The menu app's push and consent hooks need to know when the loaded app
    // changes, not merely what it currently is: an answer resolved after a
    // navigation belongs to a different app than the one that asked. Polling
    // for the value cannot tell those apart, so the change itself is the event.
    function setShellAppId(app) {
        if (!window.__mochi_shell) window.__mochi_shell = {};
        if (window.__mochi_shell.appId === app) return;
        window.__mochi_shell.appId = app;
        window.dispatchEvent(new CustomEvent('mochi-shell-app-changed', {
            detail: { app: app }
        }));
    }

    // Title = "(N) baseTitle" where baseTitle comes from the current app
    // (via postMessage) and N comes from the menu app (via custom event).
    var baseTitle = 'Mochi';
    var notificationCount = 0;
    function updateTitle() {
        document.title = notificationCount > 0
            ? '(' + notificationCount + ') ' + baseTitle
            : baseTitle;
    }
    window.addEventListener('mochi-notification-count', function(e) {
        var n = parseInt(e.detail, 10);
        notificationCount = isNaN(n) || n < 0 ? 0 : n;
        updateTitle();
    });

    // How many unread notifications each app has, from the menu app, for the
    // home page's icons: { home, counts }, home being the home app's id.
    // Which apps have written to the user is theirs alone, so only the home
    // app is told, by the id the frame's own mint names: the root path would
    // not do, as a domain may serve any app there.
    var unreadApps = null;
    function postUnread() {
        if (!unreadApps || !unreadApps.home || !iframe) return;
        if (currentAppEntity !== unreadApps.home) return;
        // Before its init the page may have nothing listening; the init is
        // followed by a call here.
        if (!frameState(iframe).ready) return;
        postToPage({ type: 'unread-counts', counts: unreadApps.counts });
    }
    window.addEventListener('mochi-unread-apps', function(e) {
        unreadApps = e.detail;
        postUnread();
    });

    // The name of every app frame, which its page reads as window.name: this
    // shell carries the frame's requests for its own app (handleFetch), so
    // the page's loader fetches its code through here, from this window's
    // cache, rather than from the network on every page view. A shell older
    // than the bridge names no frame, and the page loads its code itself.
    var FRAME_NAME = 'mochi:bridge';
    // The secret each frame's address carries (_frame, shellSrc), which the
    // page the shell asked for offers back with its own channel (iframe-shim.js,
    // 'frame'): a page a redirect or the frame's own navigation put there has
    // an address without it. One for each frame, never shared: a page of any
    // app this shell has loaded holds its own frame's, which opens no other.
    var frameSecrets = new WeakMap();
    function frameSecret() {
        var bytes = crypto.getRandomValues(new Uint8Array(16));
        var text = '';
        for (var i = 0; i < bytes.length; i++) text += (bytes[i] + 256).toString(16).slice(1);
        return text;
    }
    // How many frames in a row have been made for pages that came without
    // their frame's secret (frameUnproven), this one included.
    var frameTries = new WeakMap();
    // The value of the root app's frame's second stamp (stampFrame). Set
    // here, before the first frame is made and stamped.
    var ROOT_STAMP = 'true';

    // Create the initial iframe — derive src from current URL. shellSrc also
    // sheds any _shell a polluted bookmark or stale address bar carries.
    var initialPath = framePath(window.location.pathname + window.location.search + window.location.hash);
    var initialSecret = frameSecret();
    var initialSrc = shellSrc(initialPath, initialSecret);
    var container = document.getElementById('app-container');
    var iframe = document.createElement('iframe');
    iframe.id = 'app-frame';
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads');
    iframe.setAttribute('allow', 'gamepad *; fullscreen *; autoplay *');   // both need the explicit * allowlist: a bare feature name defaults to 'src', which an opaque (sandboxed) origin never matches
    // The app this frame was created FOR. 'ready' mints against this, never
    // against the top URL, which a cross-app navigation moves before the old
    // frame is replaced.
    stampFrame(iframe, initialPath);
    iframe.name = FRAME_NAME;
    frameSecrets.set(iframe, initialSecret);
    iframe.src = initialSrc;
    watchFrame(iframe);
    container.appendChild(iframe);
    var tokenRefreshTimer = null;
    // Incremented on every navigation that replaces the frame (enterApp,
    // swapPage); token fetches and refresh timers capture it and bail when it
    // has moved, since a late response names the previous page's app.
    var navigationEpoch = 0;
    var navigating = false; // true during cross-app navigation (completeTransition clears it)
    var progressBar = document.getElementById('shell-progress');
    // The first load's spinner, in the page from its first paint; null once the
    // first app is ready. Later navigations have the progress bar.
    var bootLoader = document.getElementById('shell-loader');

    // --- Locale state ---
    var currentLocale = null;

    // --- Language state ---
    // BCP 47 tag (e.g. "en", "fr", "zh-Hant") for the active i18n catalog.
    // Sourced from /_/shell init data; re-read from /_/shell when an app
    // reports language-set, so all open iframes pick up the change without a
    // reload.
    var currentLanguage = null;
    // The direction core says currentLanguage is written in, "rtl" or "ltr",
    // or null from a core older than the field, when the shell and the apps
    // judge by their own lists.
    var currentDirection = null;
    // Counts the re-reads language-set starts: only the last one's answer is
    // installed, so an earlier read answered late cannot put back the
    // language the user has just changed from.
    var languageReads = 0;

    function direction_valid(value) {
        return value === 'rtl' || value === 'ltr';
    }

    // Lowercase BCP 47, matching core's valid(tag, "locale") so the two agree
    // on what a language is, plus a length bound core's pattern lacks - its
    // subtag repetition is unbounded, and this value reaches localStorage and
    // every open iframe. The longest tag the project ships is "en-x-pseudo-rtl"
    // at 15 characters.
    var LANGUAGE_MAXIMUM = 35;
    function language_valid(value) {
        return typeof value === 'string' &&
            value.length > 0 && value.length <= LANGUAGE_MAXIMUM &&
            /^[a-z]{2,3}(-[a-z0-9]{2,8})*(-x(-[a-z0-9]{1,8})+)?$/.test(value);
    }

    // --- Color theme state ---
    // Read the color theme from the server-injected inline style on <html>.
    // That root is the shell's own, refreshed from /_/shell and never written
    // by an app, so it is the only trustworthy source for a value the shell
    // replays into every app's init.
    var currentColorTheme = null;
    function themeFromRoot() {
        currentColorTheme = null;
        var root = document.documentElement;
        var hue = root.style.getPropertyValue('--hue');
        // Collect any overrides (non-anchor CSS variables like --radius)
        var overrides = {};
        for (var i = 0; i < root.style.length; i++) {
            var prop = root.style[i];
            if (prop.startsWith('--') && prop !== '--hue' && prop !== '--hue-chroma' && prop !== '--hue-bg') {
                overrides[prop] = root.style.getPropertyValue(prop).trim();
            }
        }
        var hasOverrides = Object.keys(overrides).length > 0;
        if (hue) {
            var background = (root.style.getPropertyValue('--hue-bg') || '').trim();
            currentColorTheme = {
                hue: hue.trim(),
                chroma: (root.style.getPropertyValue('--hue-chroma') || '').trim(),
                background: background,
                // Read by app builds older than lib/web 2026-09; drop after one release.
                hueBg: background
            };
            if (hasOverrides) currentColorTheme.overrides = overrides;
        } else if (hasOverrides) {
            // No color theme, but has CSS var overrides (e.g. border_radius pref) — use empty hue
            currentColorTheme = { hue: '', chroma: '', background: '', hueBg: '', overrides: overrides };
        }
    }
    themeFromRoot();

    // Only CSS custom properties (--foo) from an app may land on the shell
    // root; a standard property like display:none would hide the menu and
    // permission dialogs. installedThemeProps records exactly what
    // applyThemeDeclarations installed so cleanup touches nothing else.
    var installedThemeProps = [];
    (function() {
        var root = document.documentElement;
        for (var i = 0; i < root.style.length; i++) {
            if (root.style[i].startsWith('--')) installedThemeProps.push(root.style[i]);
        }
    })();

    // Install the server's resolved theme declarations on the shell root -
    // never values from an app: these properties style the consent dialog, and
    // an app that could write them could hide its text and lure a click onto
    // Allow.
    function applyThemeDeclarations(text) {
        clearThemeVars();
        if (typeof text !== 'string' || !text) return;
        var root = document.documentElement;
        var parts = text.split(';');
        for (var i = 0; i < parts.length; i++) {
            var at = parts[i].indexOf(':');
            if (at < 0) continue;
            var key = parts[i].slice(0, at).trim();
            var value = parts[i].slice(at + 1).trim();
            if (!key || !value) continue;
            root.style.setProperty(key, value);
            installedThemeProps.push(key);
        }
    }

    // Re-read the user's theme from the server and install it.
    function refreshTheme() {
        return fetch('/_/shell', {
            method: 'POST',
            credentials: 'same-origin'
        }).then(function(r) {
            return r.ok ? r.json() : null;
        }).then(function(data) {
            if (data) applyThemeDeclarations(data.theme);
        }).catch(function() {
            // Leave the theme installed at page load in place.
        });
    }
    // Re-reads the server's locale after an app reports a change. Only the
    // server's copy is stored: it validated the values when they were saved,
    // and an app's posted object would otherwise reach every iframe opened
    // afterwards, whichever app that is.
    function refreshLocale() {
        return fetch('/_/shell', {
            method: 'POST',
            credentials: 'same-origin'
        }).then(function(r) {
            return r.ok ? r.json() : null;
        }).then(function(data) {
            if (!data) return;
            currentLocale = data.locale || null;
            postToIframe({ type: 'locale-change', locale: currentLocale });
        }).catch(function() {
            // Keep the locale installed at page load.
        });
    }

    // Re-reads the server's language after an app reports a change, as
    // refreshLocale does the locale: the app has saved the preference, and
    // only the server's copy, with the direction core says it is written in,
    // reaches the shell's own page and every iframe. Taken as the app posted
    // it, any app could put every other app, and the shell's own layout, into
    // a language of its choosing for the rest of the session.
    function refreshLanguage() {
        var read = ++languageReads;
        return fetch('/_/shell', {
            method: 'POST',
            credentials: 'same-origin'
        }).then(function(r) {
            return r.ok ? r.json() : null;
        }).then(function(data) {
            if (read !== languageReads) return;
            if (!data || !language_valid(data.language)) return;
            currentLanguage = data.language;
            currentDirection = direction_valid(data.direction) ? data.direction : null;
            postToIframe({ type: 'language-change', language: currentLanguage, direction: currentDirection });
            try { localStorage.setItem('mochi:language', currentLanguage); } catch (e) {}
            applyShellDirection();
        }).catch(function() {
            // Keep the language installed until now.
        });
    }

    // Turn the shell page's own direction to the language's, so #menu's
    // logical positioning lands on the correct visual side without a reload:
    // as core says it, or by the shell's own list from a core that does not.
    function applyShellDirection() {
        var rtl = { ar:1, he:1, iw:1, fa:1, ur:1, ps:1, sd:1, ckb:1, yi:1, dv:1 };
        var lang = (currentLanguage || 'en').toLowerCase();
        var isRtl = currentDirection ? currentDirection === 'rtl'
            : (lang === 'en-x-pseudo-rtl' || !!rtl[lang.split('-')[0]]);
        document.documentElement.lang = lang;
        document.documentElement.dir = isRtl ? 'rtl' : 'ltr';
    }

    function clearThemeVars() {
        var root = document.documentElement;
        for (var i = 0; i < installedThemeProps.length; i++) {
            root.style.removeProperty(installedThemeProps[i]);
        }
        installedThemeProps = [];
    }

    // --- Sidebar state ---
    // Persisted across app switches so the sidebar stays collapsed/expanded.
    var sidebarOpen = localStorage.getItem('sidebar_state') !== 'false';
    // Whether the currently-loaded app has a sidebar at all: true, false, or
    // null while a newly loaded app has yet to say. The menu keeps its shape
    // while it is null, so moving between two apps that both show it as a row
    // does not flash a column in between. An app that never says is taken to
    // have none once it has had time to render.
    var sidebarPresent = null;
    var sidebarPresentTimer = null;

    // The saved choice, handed to every app.
    function setSidebarState(open) {
        sidebarOpen = open;
        try { localStorage.setItem('sidebar_state', String(open)); } catch(e) {}
        setSidebarShown(open);
    }

    // What is on screen, which the menu follows and nothing saves: a narrow
    // window collapses the sidebar, and a phone opens it as a sheet, without
    // the user having chosen either for a wide one.
    function setSidebarShown(open) {
        if (menuEl) menuEl.setAttribute('data-sidebar', open ? 'expanded' : 'collapsed');
    }

    // The width the user dragged the sidebar to, in CSS pixels, shared by every
    // app the way the open state is. Null leaves each app at its default. The
    // app clamps it to its own limits and to the window; the shell only refuses
    // anything that is not a plausible width, since an app sends it.
    function sidebarWidthFrom(value) {
        if (typeof value === 'string' && value !== '') value = Number(value);
        if (typeof value !== 'number' || !isFinite(value)) return null;
        value = Math.round(value);
        return value >= 100 && value <= 4000 ? value : null;
    }
    var sidebarWidth = null;
    try { sidebarWidth = sidebarWidthFrom(localStorage.getItem('sidebar_width')); } catch(e) {}

    function setSidebarWidth(value) {
        var width = value === null ? null : sidebarWidthFrom(value);
        if (value !== null && width === null) return; // not a width: keep the saved one
        sidebarWidth = width;
        try {
            if (width === null) localStorage.removeItem('sidebar_width');
            else localStorage.setItem('sidebar_width', String(width));
        } catch(e) {}
    }

    function setSidebarPresent(present) {
        if (sidebarPresentTimer) { clearTimeout(sidebarPresentTimer); sidebarPresentTimer = null; }
        sidebarPresent = present === null ? null : !!present;
        if (menuEl) menuEl.setAttribute('data-sidebar-present', sidebarPresent === null ? 'unknown' : String(sidebarPresent));
        if (sidebarPresent === null) {
            sidebarPresentTimer = setTimeout(function() { setSidebarPresent(false); }, 10000);
        }
    }

    // Immersive mode: an app (e.g. a fullscreen game) asks the shell to hide its
    // chrome. Heartbeat-driven — if the app stops sending `immersive: true` (it
    // crashed, froze, was backgrounded, or was closed), the watchdog restores the
    // chrome, so the menu can never be permanently lost. Cleared on navigation too.
    var immersiveTimer = null;
    function setImmersive(on) {
        if (immersiveTimer) { clearTimeout(immersiveTimer); immersiveTimer = null; }
        if (menuEl) menuEl.classList.toggle('shell-immersive', !!on);
        if (on) immersiveTimer = setTimeout(function() { setImmersive(false); }, 6000);
    }
    // Overlay: an app dims the menu behind a panel of its own. Heartbeat-driven
    // like immersive, on a longer fuse: a frame that stops re-asserting it
    // (crashed, frozen, navigated away) releases the menu by itself, and
    // swapIframe clears it outright.
    var overlayTimer = null;
    function setOverlay(on) {
        if (overlayTimer) { clearTimeout(overlayTimer); overlayTimer = null; }
        if (menuEl) menuEl.classList.toggle('shell-overlay-active', !!on);
        if (on) overlayTimer = setTimeout(function() { setOverlay(false); }, 15000);
    }
    // Dropping out of fullscreen (Esc is always permitted) restores the chrome at once.
    document.addEventListener('fullscreenchange', function() {
        if (!document.fullscreenElement) setImmersive(false);
    });

    function setCurrentApp(appPath) {
        // The previous app's answer to whether it has a sidebar says nothing
        // about this one, and the menu reads the two together.
        if (menuEl && menuEl.getAttribute('data-app') !== appPath) setSidebarPresent(null);
        if (menuEl) menuEl.setAttribute('data-app', appPath);
    }

    // Set initial state
    setSidebarState(sidebarOpen);
    setSidebarPresent(null);
    setCurrentApp(currentAppPath);

    var progressInterval = null;
    var progressWidth = 0;
    // Watchdog for transitions: if the new iframe never sends 'ready'
    // (broken bundle, network stall, infinite redirect), we still want
    // to clean up the staleIframe and show whatever did load instead of
    // leaving the user staring at a dimmed old page forever.
    var READY_TIMEOUT_MS = 10000;
    var readyTimeout = null;

    function armReadyTimeout() {
        clearTimeout(readyTimeout);
        // The navigation this timer belongs to. A cross-app navigation raises
        // the epoch when it starts, and a timer armed before it must not
        // complete the transition it did not create: that clears
        // `navigating` and un-dims the outgoing frame under the incoming
        // app's URL.
        var epoch = navigationEpoch;
        readyTimeout = setTimeout(function() {
            readyTimeout = null;
            if (epoch !== navigationEpoch) return;
            // On a slow connection the first app's code alone can take longer
            // than this. While it is still coming there is nothing to show in
            // the spinner's place.
            if (bootLoader && frameFetching(iframe)) {
                armReadyTimeout();
                return;
            }
            // Force the new iframe visible and tear down the stale one;
            // the new iframe may keep loading in the background or it
            // may be broken — either way the user sees what's there now.
            try { console.warn('[shell] iframe ready timeout — forcing transition'); } catch(e) {}
            completeTransition();
        }, READY_TIMEOUT_MS);
    }

    function clearReadyTimeout() {
        if (readyTimeout) {
            clearTimeout(readyTimeout);
            readyTimeout = null;
        }
    }

    // Whether any request the shell carries for this frame is unanswered.
    function frameFetching(frame) {
        return frameState(frame).ports.concat(frame.contentWindow).some(function(requester) {
            return fetchRequests.has(requester);
        });
    }

    // Turn the spinner by the clock, as the app's own does, so that one takes
    // over from the other without a jump.
    function startBootLoader() {
        var icon = bootLoader && bootLoader.querySelector('.animate-spin');
        if (!icon || !icon.getAnimations) return;
        icon.getAnimations().forEach(function(animation) {
            animation.startTime = -(performance.timeOrigin % 1000);
        });
    }

    function hideBootLoader() {
        if (!bootLoader) return;
        bootLoader.remove();
        bootLoader = null;
    }

    function showProgress() {
        if (!progressBar) return;
        clearInterval(progressInterval);
        progressWidth = 0;
        progressBar.style.transition = 'none';
        progressBar.style.width = '0%';
        progressBar.style.opacity = '1';
        void progressBar.offsetHeight;
        progressBar.style.transition = 'width 0.3s ease-out';
        progressInterval = setInterval(function() {
            var remaining = 95 - progressWidth;
            progressWidth = Math.min(95, progressWidth + Math.max(0.5, remaining * 0.1));
            progressBar.style.width = progressWidth + '%';
        }, 100);
        // Note: the ready timeout is armed by callers when the iframe
        // is actually created — not here — so a slow fetchToken doesn't
        // eat into the iframe's load budget.
    }

    function hideProgress() {
        // Not showing: the first load has the spinner instead, and finishing a
        // bar that never ran would flash it across the page.
        if (!progressBar || progressInterval === null) return;
        clearInterval(progressInterval);
        progressInterval = null;
        progressBar.style.transition = 'width 0.2s ease-out, opacity 0.3s ease 0.2s';
        progressBar.style.width = '100%';
        progressBar.style.opacity = '0';
    }

    // Remove every _shell and _frame parameter, including re-serialized forms
    // such as _shell=%5B1%2C1%5D: the markers are shell-private and must not
    // reach the address bar or be tagged twice.
    function stripShell(url) {
        var cut = url.indexOf('#');
        var hash = cut >= 0 ? url.slice(cut) : '';
        var rest = cut >= 0 ? url.slice(0, cut) : url;
        var start = rest.indexOf('?');
        if (start < 0) return url;
        // By name as the server and the page's shim read it, so an encoded
        // spelling (%5Fframe) goes too.
        var kept = rest.slice(start + 1).split('&').filter(function(pair) {
            var name = pair.split('=')[0];
            try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch (e) { return true; }
            return pair !== '' && name !== '_shell' && name !== '_frame';
        });
        return rest.slice(0, start) + (kept.length > 0 ? '?' + kept.join('&') : '') + hash;
    }

    // Tag an iframe URL with _shell=1 so the server can identify it as an
    // iframe load even when the browser doesn't send Sec-Fetch-Dest. The tag
    // goes before any fragment — appended after one it becomes part of the
    // hash and the server never sees it.
    function shellSrc(url, secret) {
        url = stripShell(url);
        var hash = '';
        var cut = url.indexOf('#');
        if (cut >= 0) {
            hash = url.slice(cut);
            url = url.slice(0, cut);
        }
        return url + (url.indexOf('?') >= 0 ? '&' : '?') + '_shell=1&_frame=' + secret + hash;
    }

    // Whether the mounted page holds edits it has not saved, as it last said.
    // The page's own router asks before its links leave; the exits the shell
    // owns - back and forward, a cross-app link, reload and the menu - ask
    // here instead.
    var unsaved = false;
    // The navigation held while the page asks its user, run on its answer.
    var leavePending = null;
    // When the page last answered "stay", and how long after it another
    // attempt to leave is taken as the user insisting.
    var leaveRefused = 0;
    var LEAVE_INSIST_MS = 10000;

    // Whether an attempt to leave now goes through without asking: one is
    // already being asked, or the page refused one moments ago. A page that
    // never answers, or answers every request at once with "stay" without
    // showing its user anything, cannot then hold the user: their second
    // attempt always wins.
    function leaveInsisted() {
        return !!leavePending || (leaveRefused > 0 && Date.now() - leaveRefused < LEAVE_INSIST_MS);
    }

    // Let the page's edits go: nothing is held, asked or remembered.
    function leaveForced() {
        leavePending = null;
        leaveRefused = 0;
        unsaved = false;
    }

    // Run a navigation that replaces the frame, asking the page first while it
    // holds unsaved edits. A second attempt while one is being asked, or soon
    // after the page said stay, goes through (leaveInsisted).
    function guardLeave(go) {
        if (!unsaved) {
            go();
            return;
        }
        if (leaveInsisted()) {
            leaveForced();
            go();
            return;
        }
        leavePending = go;
        postToIframe({ type: 'leave-request' });
    }

    // Replace the iframe with a new one, keeping the old visible until the new
    // one sends its ready message. This avoids both history pollution (creating
    // a new element instead of setting .src) and white flashes during transitions.
    function swapIframe(newSrc) {
        newSrc = framePath(newSrc);
        var container = iframe.parentNode;

        // The page that held unsaved edits is going; nothing is held for the next.
        leaveForced();

        // Forget sidebar presence until the new app announces whether it has
        // a sidebar via postMessage. Kept, the old app's answer would describe
        // the new one; reset to false, the menu would take the shape of an app
        // without one until the new app said otherwise.
        setSidebarPresent(null);
        if (staleIframe && staleIframe.parentNode && iframe.style.visibility === 'hidden') {
            // A navigation is in flight and its frame was never shown (a
            // second navigation, or its page came by a redirect): that frame
            // goes, and the page on screen stays until the next is ready.
            fetchAbortFrame(iframe);
            if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
        } else {
            // Clean up any previous stale iframe
            if (staleIframe && staleIframe.parentNode) {
                fetchAbortFrame(staleIframe);
                staleIframe.parentNode.removeChild(staleIframe);
            }

            // Dim and disable the current iframe while the new one loads
            staleIframe = iframe;
            staleIframe.style.opacity = '0.6';
            staleIframe.style.pointerEvents = 'none';
            staleIframe.removeAttribute('id');
        }

        setImmersive(false);   // never carry immersive chrome-hiding across an app navigation
        setOverlay(false);     // nor the previous app's overlay over the menu
        abortMicSession();     // never leave microphone tracks live across app navigation
        abortCameraSession();  // nor the camera's — the light must follow the app that asked

        // Create the new iframe hidden behind the old one
        var next = document.createElement('iframe');
        next.id = 'app-frame';
        next.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads');
        next.setAttribute('allow', 'gamepad *; fullscreen *; autoplay *');
        next.style.visibility = 'hidden';
        stampFrame(next, newSrc);
        next.name = FRAME_NAME;
        var secret = frameSecret();
        frameSecrets.set(next, secret);
        next.src = shellSrc(newSrc, secret);
        watchFrame(next);
        frameMint(next);
        container.insertBefore(next, staleIframe);

        iframe = next;
        armReadyTimeout();
    }

    // Called when the new iframe sends ready — complete the visual transition.
    // Also called by the ready-timeout watchdog if 'ready' never arrives, but
    // only for the navigation that armed it: see armReadyTimeout's epoch guard.
    function completeTransition() {
        // The flag is cleared here and nowhere else, and only by the
        // transition that owns it. It used to be cleared by the 'ready'
        // message, which any iframe may send at any time - so any app could
        // turn off the guard the handlers below depend on. An app that
        // withheld 'ready' could then reach the same state through the
        // watchdog, which fired against whatever navigation was in flight
        // rather than the one it was armed for.
        navigating = false;
        clearReadyTimeout();
        hideBootLoader();
        hideProgress();
        iframe.style.visibility = '';
        iframe.style.opacity = '';
        iframe.style.pointerEvents = '';
        if (staleIframe && staleIframe.parentNode) {
            fetchAbortFrame(staleIframe);
            staleIframe.parentNode.removeChild(staleIframe);
        }
        staleIframe = null;
        focusFrame();
    }

    // Give the app's frame the keyboard once its page is up, unless something
    // in the menu has it. Left to itself Firefox keeps it on this page, and an
    // app opened from a link hears no key until it is clicked.
    function focusFrame() {
        var active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        iframe.focus({ preventScroll: true });
    }

    // --- Favicon ---
    // Update the tab favicon to match the current app.
    // Each app serves its favicon at /<path>/images/favicon.svg via the images action.
    var faviconLink = document.querySelector('link[rel="icon"]');

    function updateFavicon(appPath) {
        if (!faviconLink) return;
        var base = appPath ? '/' + appPath : '';
        faviconLink.href = base + '/images/favicon.svg';
    }

    // Set initial favicon
    updateFavicon(currentAppPath);

    // --- Appearance (light / dark / follow the system) --- The preference is
    // what is remembered; 'auto' is re-resolved whenever the OS scheme changes.
    // matchMedia is absent in non-browser hosts, so every use is guarded.
    var appearanceQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    var appearanceFollowsSystem = false;

    function applySystemAppearance() {
        if (!appearanceFollowsSystem || !appearanceQuery) return;
        document.documentElement.classList.remove('light', 'dark');
        document.documentElement.classList.add(appearanceQuery.matches ? 'dark' : 'light');
    }

    // An explicit light/dark stops following the system until the preference
    // changes again.
    function setAppearance(preference) {
        if (preference !== 'auto' && preference !== 'system'
            && preference !== 'light' && preference !== 'dark') return;
        appearanceFollowsSystem = (preference === 'auto' || preference === 'system');
        if (appearanceFollowsSystem) {
            applySystemAppearance();
        } else {
            document.documentElement.classList.remove('light', 'dark');
            document.documentElement.classList.add(preference);
        }
    }

    if (appearanceQuery && appearanceQuery.addEventListener) {
        appearanceQuery.addEventListener('change', applySystemAppearance);
    }

    // --- Shell config (menuToken, domain) — fetched once on load ---

    // The device's zone rides on the boot request: the server keeps it as the
    // user's zone while the preference is "auto", so recurrences and reminders
    // follow the device the user last used.
    function deviceTimezone() {
        try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
        } catch (e) {
            return '';
        }
    }

    var shellConfigReady = fetch('/_/shell', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timezone: deviceTimezone() })
    }).then(function(r) {
        if (!r.ok) return {};
        return r.json();
    }).then(function(data) {
        shellConfig = data || {};
        setAppearance(shellConfig.appearance);
        return shellConfig;
    }).catch(function() {
        shellConfig = {};
    });

    // Who is signed in, as the server reports it - /_/shell for the menu, each
    // token mint for the frame it was minted for - reduced to the id and name,
    // or null from a server older than the field.
    function identityFrom(identity) {
        if (!identity || typeof identity.id !== 'string' || !identity.id) return null;
        return { id: identity.id, name: typeof identity.name === 'string' ? identity.name : '' };
    }

    // Expose promise for menu app (runs in shell page, needs menuToken before rendering)
    window.__mochi_shell_ready = shellConfigReady.then(function() {
        return {
            menuToken: (shellConfig && shellConfig.menuToken) || '',
            identity: identityFrom(shellConfig && shellConfig.identity)
        };
    });

    // --- Token management ---

    // The token for appName's page. address, the frame's own address as the
    // browser sends it (frameAddress), names the app core routes it to, and
    // asks for the domain route serving it as well (the answer's domain, null
    // where none does): per frame, as the page the shell first loaded on says
    // nothing of the path the user has moved to since.
    function fetchToken(appName, address) {
        var epoch = navigationEpoch;
        var body = { app: appName };
        if (typeof address === 'string' && address.charAt(0) === '/') body.address = address;
        return fetch('/_/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin'
        ,   body: JSON.stringify(body)
        }).then(function(r) {
            if (!r.ok) {
                var failure = new Error('Token fetch failed');
                failure.status = r.status;
                throw failure;
            }
            return r.json();
        }).then(function(data) {
            // Only a mint for the app the top URL names installs the id. The
            // epoch alone does not settle that: an outgoing frame that posts
            // a second 'ready' after a navigation bumped the epoch mints
            // under the NEW epoch, and its late answer would otherwise become
            // the mounted app's identity for every permission gate.
            if (data.app && epoch === navigationEpoch && appName === currentAppPath) {
                if (currentAppEntity !== data.app) storageUsed = -1;
                // Another app under the same first segment (swapPage): what
                // the page before posted is not this app's, as enterApp
                // drops it when the segment changes. The theme is replayed
                // into this page's init, which waits for this mint; a title
                // this page has already posted stays.
                if (lastAppEntity !== null && lastAppEntity !== data.app) {
                    themeFromRoot();
                    if (iframe && !frameState(iframe).titled) {
                        baseTitle = 'Mochi';
                        updateTitle();
                    }
                }
                lastAppEntity = data.app;
                currentAppEntity = data.app;
                // Expose for menu app (e.g. subscribe-notifications needs entity ID)
                setShellAppId(data.app);
                // The app's storage is keyed on the id: what the path kept
                // moves to it, and what asked before it was known is
                // answered now.
                storageMove();
                storageDrain();
            }
            return data;
        });
    }

    // Whether the server answered a mint with a refusal - no session, no such
    // app - which asking again does not change, rather than failing or not
    // being reached, which it may.
    function tokenRefused(error) {
        var status = (error && error.status) || 0;
        return status >= 400 && status < 500 && status !== 408 && status !== 429;
    }

    // The mint a page saying ready waits on, asked for again soon where it
    // failed: the init without a token leaves the page signed out, so a blip
    // is waited out first. Both waits together stay well inside the 5 seconds
    // the page gives the shell to answer (lib/web, shell-bridge.ts).
    var TOKEN_READY_WAITS = [500, 1500];

    function readyToken(mint, appName, frame) {
        var page = frameState(frame).page;
        var tries = 0;
        function failed(error) {
            if (tokenRefused(error) || tries >= TOKEN_READY_WAITS.length) throw error;
            return new Promise(function(resolve) {
                setTimeout(resolve, TOKEN_READY_WAITS[tries++]);
            }).then(function() {
                // The page has gone, and its token with it.
                if (frame !== iframe || frameState(frame).page !== page) throw error;
                return fetchToken(appName, frameAddress(frame)).catch(failed);
            });
        }
        return mint.catch(failed);
    }

    var TOKEN_REFRESH_MS = 10 * 60 * 1000;
    // A refresh that failed is tried again after this long, twice as long
    // each time after, up to the maximum.
    var TOKEN_RETRY_MS = 5 * 1000;
    var TOKEN_RETRY_MAXIMUM_MS = 60 * 1000;
    // What the refresh timer runs, when it was due by the clock, and whether
    // it waits out a failure.
    var tokenRefresh = null;
    var tokenRefreshDue = 0;
    var tokenRefreshFailed = false;

    // Timers stand still while the computer sleeps and are held back in a
    // hidden tab, but the asset token expires by the clock. So the tab shown
    // again or the network back runs a refresh that is overdue, or one that
    // waits out a failure, at once.
    function tokenRefreshWake() {
        if (!tokenRefreshTimer || document.hidden) return;
        if (!tokenRefreshFailed && Date.now() < tokenRefreshDue) return;
        clearTimeout(tokenRefreshTimer);
        tokenRefresh();
    }
    document.addEventListener('visibilitychange', tokenRefreshWake);
    window.addEventListener('online', tokenRefreshWake);

    // retry, where the last refresh failed, is how long to wait before the
    // next in place of the usual interval.
    function scheduleTokenRefresh(appName, retry) {
        if (tokenRefreshTimer) clearTimeout(tokenRefreshTimer);
        // Refresh 10 minutes before expiry. JWT tokens are long-lived (1 year),
        // but we refresh periodically to handle session invalidation gracefully.
        var epoch = navigationEpoch;
        var wait = retry || TOKEN_REFRESH_MS;
        tokenRefreshDue = Date.now() + wait;
        tokenRefreshFailed = !!retry;
        tokenRefresh = function() {
            tokenRefreshTimer = null;
            if (epoch !== navigationEpoch) return;
            // The page the token goes to: one that leaves its frame while the
            // fetch is in flight takes it nowhere (frameLeft).
            var frame = iframe;
            if (!frame) return;
            var page = frameState(frame).page;
            // Asked for the frame's address, as its first token was: the
            // segment alone can name another app than the route serving it.
            fetchToken(appName, frameAddress(frame)).then(function(data) {
                // Navigated while the fetch was in flight: this token belongs
                // to the previous app, and the current iframe must not see it.
                if (epoch !== navigationEpoch) return;
                if (frameState(frame).page !== page) return;
                // On the page's own channel, which no page the frame loads
                // after it can hear: a page without one is handed nothing,
                // and the next to say ready arms the refresh again.
                var channel = frameState(frame).channel;
                if (!channel) return;
                channel.postMessage({ type: 'token-refresh', token: data.token || '', asset: data.asset || '' });
                // A page whose first mint failed has had no counts: this one
                // says which app it is.
                postUnread();
                scheduleTokenRefresh(appName);
            }).catch(function(error) {
                // Refused, the session has ended: asking again gets the same.
                if (tokenRefused(error)) return;
                if (epoch !== navigationEpoch) return;
                if (frameState(frame).page !== page) return;
                // The asset token held expires in half an hour, and no image
                // or attachment loads after that, so the refresh is tried
                // until it lands.
                scheduleTokenRefresh(appName, Math.min(retry ? retry * 2 : TOKEN_RETRY_MS, TOKEN_RETRY_MAXIMUM_MS));
            });
        };
        tokenRefreshTimer = setTimeout(tokenRefresh, wait);
    }

    // --- postMessage helpers ---

    // '*' is not a lapse: the iframe is sandboxed without allow-same-origin,
    // so its origin is opaque and there is no origin string to target. The
    // token this carries is the frame's own app's, which that app already has.
    function postToIframe(msg) {
        if (iframe && iframe.contentWindow) {
            iframe.contentWindow.postMessage(msg, '*');
        }
    }

    // What only the page that offered the frame's channel may hear: its token,
    // and the answers to what it asks of the app's storage, the clipboard,
    // downloads, passkeys, the microphone and the camera (frameRequest). The
    // frame's window reaches whatever page the frame holds now; the channel
    // goes with the page that offered it.
    function postToPage(msg, transfer) {
        postToChannel(iframe ? frameState(iframe).channel : null, msg, transfer);
    }

    // On the channel a request came on: an answer that comes late - a
    // passkey ceremony, a download, a grant's consent - reaches the page that
    // asked, or nobody once it has gone, never the page the frame holds now.
    function postToChannel(channel, msg, transfer) {
        if (channel) channel.postMessage(msg, transfer || []);
    }

    // What the mounted frame was last told of the appearance and the colour
    // theme, by its init or by a change since; a value it already holds is
    // not sent again.
    var postedAppearance = null;
    var postedColorTheme = null;

    function appearanceNow() {
        return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    }

    function postAppearance() {
        var theme = appearanceNow();
        if (theme === postedAppearance) return;
        postedAppearance = theme;
        postToIframe({ type: 'theme-change', theme: theme });
    }

    function postColorTheme() {
        var text = JSON.stringify(currentColorTheme);
        if (text === postedColorTheme) return;
        postedColorTheme = text;
        postToIframe({ type: 'color-theme-change', colorTheme: currentColorTheme });
    }

    // The frame's init carries both values whole.
    // On the page's own channel: it carries the token and who is signed in.
    function postInit(msg, channel) {
        postedAppearance = msg.theme;
        postedColorTheme = JSON.stringify(msg.colorTheme || null);
        channel.postMessage(msg);
    }

    window.addEventListener('mochi-sidebar-toggle', function() {
        postToIframe({ type: 'sidebar-toggle' });
    });

    // The menu's own links - its app shortcuts and notifications - load in
    // place, as an app's cross-app link does, rather than reloading the whole
    // shell page. Cancelling the event tells the menu the shell took it; a
    // target the shell will not load is left to the menu's own link.
    window.addEventListener('mochi-navigate', function(event) {
        var url = event.detail && event.detail.url;
        if (typeof url !== 'string') return;
        var target = sameOriginTarget(url);
        if (!target || !target.app) return;
        event.preventDefault();
        guardLeave(function() { handleNavigateExternal({ url: url }); });
    });

    // --- localStorage proxy (namespaced by app ID) ---

    // An app's keys are kept under 'app:<id>:', the id /_/token answers for
    // its frame (currentAppEntity): the same for every address the app is
    // reached by, its own path or a direct entity URL, where the URL's first
    // segment is the entity's. An id holds no ':' either, which a segment
    // may. Until it is known a request waits (storageWaiting).
    function storagePrefix() {
        return 'app:' + currentAppEntity + ':';
    }
    // The namespace of shells before the id, 'app:<first path segment>:'. Its
    // keys move to the id's prefix once the id is known (storageMove), so
    // what a user set survives the change and nothing reads the old prefix.
    var storageLegacy = 'app:' + currentAppPath + ':';
    // Characters this app holds under its prefix, summed on first use and
    // kept current by set/remove. STORAGE_MAXIMUM bounds one write; this
    // bounds the app, so the origin's pool cannot be filled with a few
    // hundred writes to fresh keys.
    var STORAGE_APP_MAXIMUM = 256 * 1024;
    var storageUsed = -1;
    // Requests made before the frame's app id was known, each with the
    // channel it came on, answered in order once it is (storageDrain). Bounded:
    // a get left out times out in the page, which reads that as unknown, not
    // as nothing stored.
    var storageWaiting = [];
    var STORAGE_WAITING_MAXIMUM = 100;

    function storageSelect(app) {
        storageLegacy = 'app:' + app + ':';
        storageUsed = -1;
        storageWaiting = [];
    }

    // Moves this app's keys from the path's prefix, where shells before the
    // id kept them, to the id's, once the id is known. A key the id's prefix
    // already holds was written since and is kept; the old copy goes either
    // way. One that cannot be written (the pool is full) stays where it was,
    // to move on a later load. Once a browser's keys have moved there is
    // nothing under the old prefix to find.
    function storageMove() {
        var prefix = storagePrefix();
        if (prefix === storageLegacy) return;
        try {
            var names = [];
            for (var i = 0; i < localStorage.length; i++) {
                var name = localStorage.key(i);
                if (name && name.indexOf(storageLegacy) === 0) names.push(name);
            }
            for (var n = 0; n < names.length; n++) {
                var key = names[n].slice(storageLegacy.length);
                var value = localStorage.getItem(names[n]);
                try {
                    if (value !== null && localStorage.getItem(prefix + key) === null) {
                        localStorage.setItem(prefix + key, value);
                    }
                    localStorage.removeItem(names[n]);
                } catch(e) { /* left for a later load */ }
            }
        } catch(e) { /* ignore */ }
        storageUsed = -1;
    }

    function storageUsage() {
        if (storageUsed >= 0) return storageUsed;
        var total = 0;
        var prefix = storagePrefix();
        try {
            for (var i = 0; i < localStorage.length; i++) {
                var name = localStorage.key(i);
                if (name && name.indexOf(prefix) === 0) {
                    total += name.length - prefix.length + (localStorage.getItem(name) || '').length;
                }
            }
        } catch(e) { /* ignore */ }
        storageUsed = total;
        return total;
    }

    function storageKey(data) {
        return typeof data.key === 'string' && data.key.length <= STORAGE_MAXIMUM;
    }

    // A storage request from the page in the shell's frame, on that page's
    // channel, the only one the channel handler hears: run now, or held
    // until the app's id is known. A cross-app navigation holds it too
    // rather than refusing it: the frame is already the incoming app's, and
    // the id is cleared until that app's own is known, so nothing it asks
    // reaches the outgoing app's values, while a page that reads its storage
    // as it loads is answered instead of waiting out its read.
    function storageRequest(data, channel) {
        if (!currentAppEntity) {
            if (storageWaiting.length < STORAGE_WAITING_MAXIMUM) storageWaiting.push({ data: data, channel: channel });
            return;
        }
        storageRun(data, channel);
    }

    // Only while the page that asked is still the frame's: one that has
    // gone, or whose frame was replaced, is answered nothing.
    function storageDrain() {
        var waiting = storageWaiting;
        storageWaiting = [];
        var current = iframe ? frameState(iframe).channel : null;
        for (var i = 0; i < waiting.length; i++) {
            if (current && waiting[i].channel === current) storageRun(waiting[i].data, waiting[i].channel);
        }
    }

    function storageRun(data, channel) {
        switch (data.type) {
            case 'storage.get': handleStorageGet(data, channel); break;
            case 'storage.set': handleStorageSet(data); break;
            case 'storage.remove': handleStorageRemove(data); break;
        }
    }

    function handleStorageGet(data, channel) {
        var value = null;
        if (storageKey(data)) {
            try {
                value = localStorage.getItem(storagePrefix() + data.key);
            } catch(e) { /* ignore */ }
        }
        postToChannel(channel, {
            type: 'storage.result',
            id: data.id,
            value: value
        });
    }

    function handleStorageSet(data) {
        if (!storageKey(data) || typeof data.value !== 'string') return;
        // localStorage is one pool for the whole origin, shared with every
        // other app's namespace and with the shell's own keys. Uncapped, one
        // app can fill it and every later write anywhere fails silently.
        if (data.key.length + data.value.length > STORAGE_MAXIMUM) return;
        try {
            var name = storagePrefix() + data.key;
            var existing = localStorage.getItem(name);
            var next = storageUsage() - (existing === null ? 0 : data.key.length + existing.length)
                + data.key.length + data.value.length;
            if (next > STORAGE_APP_MAXIMUM) return;
            localStorage.setItem(name, data.value);
            storageUsed = next;
        } catch(e) { /* ignore */ }
    }

    function handleStorageRemove(data) {
        if (!storageKey(data)) return;
        try {
            var name = storagePrefix() + data.key;
            var existing = localStorage.getItem(name);
            localStorage.removeItem(name);
            if (existing !== null && storageUsed >= 0) storageUsed -= data.key.length + existing.length;
        } catch(e) { /* ignore */ }
    }

    // --- Clipboard proxy ---
    // Sandboxed iframes can't access navigator.clipboard (opaque origin).
    // The shell proxies clipboard writes on behalf of the app.

    var CLIPBOARD_MAXIMUM = 256 * 1024;

    function handleClipboardWrite(data, channel) {
        if (navigating) return;
        var id = data.id;
        // The top document may be allowed to write without a gesture where
        // the sandboxed frame never is, so the gesture is checked here: a
        // click inside the frame activates this window too. Without it a
        // hostile app replaces the clipboard whenever it likes.
        var activation = navigator.userActivation;
        var allowed = typeof data.text === 'string' && data.text.length <= CLIPBOARD_MAXIMUM
            && !!(activation && activation.isActive);
        if (allowed && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(data.text).then(function() {
                postToChannel(channel, { type: 'clipboard.result', id: id, ok: true });
            }).catch(function() {
                postToChannel(channel, { type: 'clipboard.result', id: id, ok: false });
            });
        } else {
            postToChannel(channel, { type: 'clipboard.result', id: id, ok: false });
        }
    }

    // Download on the app's behalf: the sandboxed iframe cannot save (<a
    // download> and blob clicks are ignored), so the top window follows a
    // link to the file, which the browser fetches with cookies and saves. A
    // link and not the file's bytes as a blob: a browser embedded in an app
    // (an Android WebView) hands a download to that app by its address, and
    // a blob's address means nothing outside the page.
    function handleDownload(data, channel) {
        if (navigating) return;
        var id = data.id;
        var url;
        try { url = new URL(data.url, window.location.href); } catch (e) { url = null; }
        // Only ever fetch a URL belonging to the current app on this origin —
        // never let an app use the shell as a fetch proxy for anything else.
        // From the frame, not the top URL: a navigation moves the URL before
        // it swaps the frame, so the top URL names the incoming app while the
        // outgoing one is still mounted and still posting.
        var currentApp = iframe && iframe.dataset ? (iframe.dataset.app || '') : '';
        if (!currentApp || !url || url.origin !== window.location.origin ||
                getAppNameFromPath(url.pathname) !== currentApp) {
            postToChannel(channel, { type: 'download.result', id: id, ok: false });
            return;
        }
        // The browser follows a link wherever its answer redirects, with the
        // session cookie, so an app's action answering with a redirect would
        // send the user's credentialed request to another app's action or a
        // core endpoint, silently, as often as the app asked. A link cannot
        // refuse a redirect, so the address carries a marker only this page
        // adds (_download=1), and core answers a marked request with a
        // refusal in place of any redirect, taking the marker out before the
        // app sees the query. A download that legitimately redirects within
        // its app is asked for again by the page at the final address.
        url.search = (url.search.length > 1 ? url.search + '&' : '?') + '_download=1';
        // A link tells this page nothing of its answer, so the address is
        // asked first, marked as the link is, for the page to hear a refusal
        // (a session that ended, a file that is gone, a redirect core
        // refused) as the fetch it replaced did. A redirect is not followed
        // here either, for a core that predates the marker. A probe that
        // fails says nothing of the answer, and the link is not followed.
        fetch(url.href, { method: 'HEAD', redirect: 'manual', credentials: 'same-origin' }).then(function(response) {
            if (!response || response.type === 'opaqueredirect' || !response.ok) {
                postToChannel(channel, { type: 'download.result', id: id, ok: false });
                return;
            }
            var a = document.createElement('a');
            a.href = url.href;
            a.download = data.name || '';
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            postToChannel(channel, { type: 'download.result', id: id, ok: true });
        }).catch(function() {
            postToChannel(channel, { type: 'download.result', id: id, ok: false });
        });
    }

    // Save a Blob the app already holds (e.g. a generated export file) on its
    // behalf. Structured cloning carries the Blob across the sandbox boundary;
    // nothing is fetched, so unlike handleDownload there is no proxy risk —
    // the bytes came from the app itself.
    function handleDownloadContent(data, channel) {
        if (navigating) return;
        var id = data.id;
        if (!(data.blob instanceof Blob)) {
            postToChannel(channel, { type: 'download.result', id: id, ok: false });
            return;
        }
        var objectUrl = URL.createObjectURL(data.blob);
        var a = document.createElement('a');
        a.href = objectUrl;
        a.download = data.name || '';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        // Delay cleanup so the browser resolves the blob URL before it's
        // revoked; revoking immediately races with the download.
        setTimeout(function() {
            document.body.removeChild(a);
            URL.revokeObjectURL(objectUrl);
        }, 1000);
        postToChannel(channel, { type: 'download.result', id: id, ok: true });
    }

    // Fetch bridge: the iframe's opaque origin makes every request it sends to
    // this server cross-origin, the app token's Authorization header makes
    // each one need a CORS preflight, and browsers keep no preflight answer for
    // an opaque origin - so every request paid an extra round trip. This page
    // shares the server's origin, so it makes the request instead, holding
    // nothing the frame does not already have: the frame's own headers (its
    // own app token), no cookies, and only URLs in the frame's own app. A
    // redirect is not followed: an app's action may answer with one, and
    // following it would carry the request wherever the app chose, from this
    // page's same-origin standing. Refusals are answered, so the frame sends
    // the request itself as before.
    var fetchMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
    var fetchRequests = new Map(); // frame window -> Map(request id -> AbortController)

    // The fetch options for a request, or null when the request is not one the
    // bridge carries.
    function fetchInit(method, data) {
        var headers;
        try {
            headers = new Headers(Array.isArray(data.headers) ? data.headers : []);
        } catch (e) {
            return null;
        }
        var body = data.body;
        if (body && typeof body === 'object' && Array.isArray(body.form)) {
            // FormData does not survive postMessage; its entries do.
            var form = new FormData();
            try {
                body.form.forEach(function(entry) { form.append(entry[0], entry[1]); });
            } catch (e) {
                return null;
            }
            body = form;
            headers.delete('Content-Type'); // the browser writes the boundary
        } else if (!(body === undefined || body === null || typeof body === 'string' ||
                body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body))) {
            return null;
        }
        if (body === null || method === 'GET' || method === 'HEAD') body = undefined;
        var init = { method: method, headers: headers, body: body, credentials: 'omit', redirect: 'manual' };
        // An image the frame shows asks to be revalidated: its address no
        // longer carries a token, so a copy this window's cache kept for one
        // account must not be shown to the next without the server asking.
        if (data.cache === 'no-cache') init.cache = 'no-cache';
        return init;
    }

    function handleFetch(data, frame, port) {
        var id = data.id;
        var requester = port || frame.contentWindow;
        var page = frameState(frame).page;
        // To the page that asked and no other: the next page in its frame,
        // perhaps another app's, must not take this answer for one of its own.
        // On the page's own channel (fetchPort) it cannot, as the channel goes
        // with the page. Through the frame's window, which a page navigating
        // the frame itself hands to the next before the shell hears it leave,
        // a page known to have left is answered nothing.
        function send(msg, transfer) {
            if (port) {
                port.postMessage(msg, transfer || []);
                return;
            }
            if (frameState(frame).page !== page) return;
            requester.postMessage(msg, '*', transfer || []);
        }
        function answer(msg, transfer) {
            msg.type = 'fetch.result';
            msg.id = id;
            send(msg, transfer);
        }
        // From the frame that asked, not the top URL, as handleDownload: the
        // app it was created for. The outgoing frame of a cross-app switch
        // asks too, for its own app, not the one replacing it.
        var url;
        try { url = new URL(data.url, window.location.href); } catch (e) { url = null; }
        var method = typeof data.method === 'string' ? data.method.toUpperCase() : '';
        var init = null;
        var shared = false;
        if (frameCarries(frame, url) && fetchMethods.indexOf(method) >= 0) {
            init = fetchInit(method, data);
        } else if (sharedFile(frame, url, method) && !sharedMissing.has(url.pathname)) {
            init = sharedInit();
            shared = true;
        }
        if (!init) {
            answer({ refused: true });
            return;
        }

        var controller = new AbortController();
        init.signal = controller.signal;
        var requests = fetchRequests.get(requester);
        if (!requests) {
            requests = new Map();
            fetchRequests.set(requester, requests);
        }
        requests.set(id, controller);

        fetch(url.href, init).then(function(response) {
            if (shared) sharedAnswered(url.pathname, response.status);
            if (response.type === 'opaqueredirect') {
                answer({ redirect: true });
                return;
            }
            var headers = [];
            response.headers.forEach(function(value, name) { headers.push([name, value]); });
            var maximum = fetchMaximum(data.maximum, response.ok);
            // A frame that asks for a Blob is answered one, its bytes kept by
            // the browser rather than in this page's memory or the frame's, as
            // on the direct path. A failure's body stays bytes: the frame
            // reads it as the server's account of the failure.
            var blob = data.blob === true && response.ok;
            return fetchBody(response, data.progress === true ? function(received) {
                send({ type: 'fetch.progress', id: id, received: received });
            } : null, maximum, blob).then(function(body) {
                if (!body) {
                    answer({ large: maximum });
                    return;
                }
                // A Blob is cloned by reference; an ArrayBuffer is handed over.
                answer({ status: response.status, statusText: response.statusText, headers: headers, body: body }, blob ? [] : [body]);
            });
        }).catch(function() {
            answer({ failed: true });
        }).then(function() {
            if (requests.get(id) === controller) requests.delete(id);
            if (requests.size === 0 && fetchRequests.get(requester) === requests) fetchRequests.delete(requester);
            // The first app has more of its code: it gets the full wait again
            // to run it or ask for the rest.
            if (bootLoader && frame === iframe) armReadyTimeout();
        });
    }

    // The most bytes of an answer the frame reads whole, as its request names
    // them (readable in lib/web's http.ts): a failure's (refusal) or a
    // success's (answer). Undefined where it names none: a page built before
    // the maximum, or a request for a Blob, which the page holds to none.
    function fetchMaximum(maximum, ok) {
        if (!maximum || typeof maximum !== 'object') return undefined;
        var value = ok ? maximum.answer : maximum.refusal;
        // Below nothing is nothing, as the page's own reader holds it.
        return typeof value === 'number' && !isNaN(value) ? Math.max(0, value) : undefined;
    }

    // A response's body, read whole, or null once past maximum bytes where
    // there is one: the rest is never read, so an answer carrying what a peer
    // relayed cannot run this page out of memory before the frame refuses it.
    // A frame that asked for progress hears how many bytes have come so far,
    // at most every tenth of a second: a large download carried here shows no
    // movement in the frame otherwise, and Air calls a load that shows none
    // for 20 s stalled. As a Blob where blob is set, made from the response or
    // the chunks read, never from a joined copy of them.
    function fetchBody(response, progress, maximum, blob) {
        var bounded = typeof maximum === 'number';
        if (!response.body || !response.body.getReader || (!bounded && !progress)) {
            // No stream to read in steps, or nothing to read in steps for:
            // read whole, and still held to any maximum.
            if (blob) {
                return response.blob().then(function(whole) {
                    return bounded && whole.size > maximum ? null : whole;
                });
            }
            return response.arrayBuffer().then(function(buffer) {
                return bounded && buffer.byteLength > maximum ? null : buffer;
            });
        }
        var reader = response.body.getReader();
        var chunks = [];
        var received = 0;
        var told = 0;
        function pump() {
            return reader.read().then(function(step) {
                if (step.done) {
                    if (blob) {
                        if (progress) progress(received);
                        return new Blob(chunks, { type: response.headers.get('Content-Type') || '' });
                    }
                    var buffer = new Uint8Array(received);
                    var at = 0;
                    chunks.forEach(function(chunk) { buffer.set(chunk, at); at += chunk.length; });
                    if (progress) progress(received);
                    return buffer.buffer;
                }
                received += step.value.length;
                if (bounded && received > maximum) {
                    reader.cancel().catch(function() {});
                    return null;
                }
                chunks.push(step.value);
                var now = Date.now();
                if (progress && now - told >= 100) {
                    told = now;
                    progress(received);
                }
                return pump();
            });
        }
        return pump();
    }

    function handleFetchAbort(data, requester) {
        var requests = fetchRequests.get(requester);
        var controller = requests && requests.get(data.id);
        if (controller) controller.abort();
    }

    // A page's own channel for the requests it has carried (fetch.port), for
    // as long as the page is in its frame: what is answered on it reaches that
    // page and no other.
    function fetchPort(port, frame) {
        if (!port || !frame) return;
        frameState(frame).ports.push(port);
        port.onmessage = function(event) {
            var data = event.data;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'fetch') handleFetch(data, frame, port);
            else if (data.type === 'fetch.abort') handleFetchAbort(data, port);
        };
    }

    // What the shell knows of the page each frame holds. A frame can navigate
    // itself - a link the app's interceptor does not route, a form post, a
    // location assignment - and the shell cannot see where, as its origin is
    // opaque. It can see that it did: a page sends 'ready' once and 'leaving'
    // as it goes, and the frame fires 'load' for every page after its first.
    // `answered` is whether this page's 'ready' was answered; `page` counts
    // the pages that have gone, so an answer still being prepared for one
    // never reaches the next; `loads` counts the frame's loads; `channel` is
    // the page's own, offered with the frame's secret ('frame'), the one way
    // its token reaches it.
    var frameStates = new WeakMap();
    function frameState(frame) {
        var state = frameStates.get(frame);
        if (!state) {
            state = { answered: false, ready: false, page: 0, loads: 0, ports: [], channel: null };
            frameStates.set(frame, state);
        }
        return state;
    }

    // Mint the token for the app a frame was made for as the frame is made,
    // not when its page says ready: the page takes a round trip or more to
    // load and the mint another, and neither needs the other. 'ready' posts it
    // only after its own checks, so a frame that never asks never gets it.
    function frameMint(frame) {
        var app = frameApp(frame);
        // An unstamped frame gets no token: 'ready' refuses it too.
        if (app === null) return;
        var state = frameState(frame);
        state.token = fetchToken(app, frameAddress(frame));
        // Settled by 'ready', if it comes; a frame replaced first wastes it.
        state.token.catch(function() {});
    }

    // The address a frame was made for as core routes a request for it: the
    // path alone, escaped as the browser sends it, for the domain route
    // /_/token resolves (fetchToken). Decoded, an encoded slash in a segment
    // would read as a separator, which core's routing never takes it for.
    function frameAddress(frame) {
        try {
            return new URL(stripShell(frame.getAttribute('src') || ''), window.location.href).pathname;
        } catch (e) {
            return '';
        }
    }

    // The page in this frame has gone. Its requests end now, before the next
    // page can listen for their answers, and the token refresh stops: it
    // posts to whatever page the frame holds. At the frame's load (loaded),
    // the page now in it may be the one that asked for some of them: a page
    // asks for its scripts as it parses, before its load, and 'leaving' from
    // the page before is not always heard (Chrome delivers a message posted
    // as a page goes with no source, which the handler cannot take as the
    // frame's). It is told which ended, by their ids alone, and asks again
    // for its own; whatever page it is learns nothing else.
    function frameLeft(frame, loaded) {
        var state = frameState(frame);
        state.page++;
        state.ready = false;
        // Its microphone and camera end with it, told on its own channel
        // while that is open, rather than running for no page.
        if (frame === iframe) {
            abortMicSession();
            abortCameraSession();
        }
        if (state.channel) {
            state.channel.close();
            state.channel = null;
        }
        var ended = fetchAbortFrame(frame);
        if (frame === iframe && tokenRefreshTimer) {
            clearTimeout(tokenRefreshTimer);
            tokenRefreshTimer = null;
        }
        if (loaded && ended.length > 0 && frame.contentWindow) {
            frame.contentWindow.postMessage({ type: 'fetch.ended', ids: ended }, '*');
        }
    }

    // A backstop for app bundles that send no 'leaving': every load after the
    // frame's first is a page the shell did not put there.
    function watchFrame(frame) {
        frame.addEventListener('load', function() {
            var state = frameState(frame);
            state.loads++;
            if (state.loads > 1) frameLeft(frame, true);
        });
    }

    // What a page asks on its own channel and nowhere else: the app's storage,
    // the clipboard, downloads, passkeys, the microphone and the camera, and,
    // answered by the menu app (use-permission-request, use-push-registration),
    // a grant's consent and push. Asked through the frame's window they are
    // refused, so a page the frame holds that is not the one the shell asked
    // for, which cannot reach the channel, uses none of them as the frame's
    // app.
    var MENU_REQUESTS = { 'request-permission': true, 'push-subscribe': true, 'push-status': true, 'push-unsubscribe': true };
    function frameRequest(data, channel) {
        if (CHROME_MESSAGES[data.type]) {
            frameChrome(data, function(msg) { postToChannel(channel, msg); });
            return;
        }
        if (MENU_REQUESTS[data.type]) {
            window.dispatchEvent(new CustomEvent('mochi-frame-request', {
                detail: { data: data, reply: function(msg) { postToChannel(channel, msg); } }
            }));
            return;
        }
        switch (data.type) {
            case 'storage.get':
            case 'storage.set':
            case 'storage.remove':
                storageRequest(data, channel);
                break;

            case 'clipboard.write':
                handleClipboardWrite(data, channel);
                break;

            case 'download':
                handleDownload(data, channel);
                break;

            case 'download.content':
                handleDownloadContent(data, channel);
                break;

            case 'webauthn.create':
                handleWebauthnCeremony(data, true, channel);
                break;

            case 'webauthn.get':
                handleWebauthnCeremony(data, false, channel);
                break;

            case 'mic.start':
                handleMicStart(data);
                break;

            case 'mic.probe':
                postToPage({
                    type: 'mic.probe.result',
                    requestId: data.requestId,
                    supported: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder)
                });
                break;

            case 'mic.stop':
                handleMicStop(data);
                break;

            case 'mic.cancel':
                handleMicCancel(data);
                break;

            case 'camera.start':
                handleCameraStart(data);
                break;

            case 'camera.stop':
                handleCameraStop(data);
                break;

            case 'camera.probe':
                postToPage({
                    type: 'camera.probe.result',
                    requestId: data.requestId,
                    supported: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof createImageBitmap !== 'undefined')
                });
                break;
        }
    }

    // A message that moves the shell's chrome (CHROME_MESSAGES), from the page
    // on screen, on its channel (frameRequest). reply answers on the channel.
    function frameChrome(data, reply) {
        switch (data.type) {
            case 'navigate':
                handleNavigate(data);
                break;

            case 'navigate-external':
                guardLeave(function() { handleNavigateExternal(data); });
                break;

            case 'unsaved':
                unsaved = data.value === true;
                break;

            case 'leave-answer':
                if (!leavePending) break;
                var go = leavePending;
                leavePending = null;
                if (data.proceed === true) {
                    leaveForced();
                    go();
                } else {
                    // Remembered, so the user's next attempt goes through.
                    leaveRefused = Date.now();
                }
                break;

            case 'navigate-top':
                // Only navigate the top window to a same-origin URL; an app
                // must not choose an off-origin destination. External hops
                // (Stripe) go through the app's own action, which issues a
                // server-vetted redirect.
                if (data.url && isSameOriginUrl(data.url)) {
                    window.location.href = data.url;
                }
                break;

            case 'navigate-back':
                // The iframe's own history is frozen (opaque origin), so the
                // top window owns the real history. Pop here; popstate above
                // re-renders the iframe at the previous path. Never below the
                // entry the shell started at, or the app walks the user off
                // the site: there, say so, and the page goes where it would
                // instead - a page closing on nothing to go back to otherwise
                // leaves the user on an empty screen.
                if (navigating) break;
                if (shellHistoryDepth <= 0) {
                    reply({ type: 'navigate-back-refused' });
                    break;
                }
                guardLeave(function() {
                    shellHistoryDepth--;
                    window.history.back();
                });
                break;

            case 'title':
                if (typeof data.title === 'string' && data.title) {
                    baseTitle = data.title.slice(0, TITLE_MAXIMUM);
                    updateTitle();
                    // Kept when the mint later finds another app here.
                    frameState(iframe).titled = true;
                }
                break;

            case 'sidebar-state':
                setSidebarState(!!data.open);
                break;

            case 'sidebar-shown':
                setSidebarShown(!!data.open);
                break;

            case 'sidebar-present':
                setSidebarPresent(!!data.present);
                break;

            case 'sidebar-width':
                setSidebarWidth(data.width);
                break;

            case 'immersive':
                setImmersive(!!data.on);
                break;

            case 'overlay':
                setOverlay(!!data.open);
                break;

            case 'theme-set':
                // Appearance changed in the app; setAppearance keeps the
                // preference so 'auto' goes on following the system.
                setAppearance(data.theme);
                break;

            case 'color-theme-set':
                // Forward the app's values to iframes, but refresh the trusted
                // root from the server, never from the app.
                currentColorTheme = data.colorTheme || null;
                refreshTheme();
                postColorTheme();
                break;

            case 'locale-set':
                // The app's values never enter shared state: the settings app
                // saved them server-side, so re-source from /_/shell (as
                // color-theme-set does for the theme) and broadcast that copy.
                refreshLocale();
                break;

            case 'language-set':
                // App changed the i18n language: re-source it from /_/shell,
                // as locale-set does, and forward the server's copy so every
                // open iframe re-activates its Lingui catalog without a
                // reload. The app's value never enters shared state; a tag
                // that cannot be parsed is no report of a change and asks
                // nothing.
                //
                // No cookie is written here. mochi_language is the server's,
                // set from /_/shell: routing it through the shell made an
                // origin-wide cookie write reachable by any app in the frame.
                if (!language_valid(data.language)) break;
                refreshLanguage();
                break;
        }
    }

    // The answer to one of those asked through the frame's window: a refusal
    // carrying nothing but the asker's own id, so a page built before the
    // channel fails at once rather than waiting out its own timeout, or for
    // ever. Null where it waits for no answer.
    function frameRefusal(data) {
        var refused = { name: 'NotAllowedError' };
        switch (data.type) {
            case 'storage.get': return { type: 'storage.result', id: data.id, value: null };
            case 'clipboard.write': return { type: 'clipboard.result', id: data.id, ok: false };
            case 'download':
            case 'download.content': return { type: 'download.result', id: data.id, ok: false };
            case 'webauthn.create': return { type: 'webauthn.create.result', requestId: data.requestId, error: refused };
            case 'webauthn.get': return { type: 'webauthn.get.result', requestId: data.requestId, error: refused };
            case 'mic.probe': return { type: 'mic.probe.result', requestId: data.requestId, supported: false };
            case 'mic.start':
            case 'mic.stop': return { type: 'mic.result', requestId: data.requestId, ok: false, error: refused };
            case 'mic.cancel': return { type: 'mic.cancelled', requestId: data.requestId || 0 };
            case 'camera.probe': return { type: 'camera.probe.result', requestId: data.requestId, supported: false };
            case 'camera.start': return { type: 'camera.result', requestId: data.requestId, ok: false, error: refused };
            case 'request-permission': return { type: 'permission-result', id: data.id, result: 'denied' };
            case 'push-subscribe': return { type: 'push-result', id: data.id, ok: false, reason: 'forbidden' };
            case 'push-status': return { type: 'push-status-result', id: data.id, ok: false, reason: 'forbidden' };
            case 'push-unsubscribe': return { type: 'push-unsubscribe-result', id: data.id, ok: false, reason: 'forbidden' };
        }
        return null;
    }
    var CHANNEL_REQUESTS = {
        'storage.get': true, 'storage.set': true, 'storage.remove': true, 'clipboard.write': true,
        'download': true, 'download.content': true, 'webauthn.create': true, 'webauthn.get': true,
        'mic.start': true, 'mic.probe': true, 'mic.stop': true, 'mic.cancel': true,
        'camera.start': true, 'camera.stop': true, 'camera.probe': true
    };

    // The messages that move the shell's own chrome - the top URL, the title,
    // the menu, the leave prompt, the theme and language - taken on the
    // page's own channel alone (frameRequest): a page the shell did not ask
    // for, which cannot reach the channel, cannot dress the shell as it likes
    // around itself.
    var CHROME_MESSAGES = {
        'navigate': true, 'navigate-external': true, 'navigate-top': true, 'navigate-back': true,
        'unsaved': true, 'leave-answer': true, 'title': true, 'sidebar-state': true,
        'sidebar-shown': true, 'sidebar-width': true, 'sidebar-present': true, 'immersive': true, 'overlay': true, 'theme-set': true,
        'color-theme-set': true, 'locale-set': true, 'language-set': true
    };

    // A frame's first page that offered no channel with the frame's secret is
    // not the page the shell asked for: a redirect, or the frame navigating
    // before its first page said ready, put another page there, and it may
    // name any path, the frame's own app's included. It is handed nothing. A
    // path other than the one its frame was made for, of its app or, during a
    // navigation, another's, is loaded in a new frame, as an honest page's
    // redirect needs, with the top URL's entry replaced rather than added:
    // back to the address asked for would only redirect again. One naming the
    // frame's own path, or the third frame in a row made this way, is left as
    // it is, since loading it again would arrive at the same page.
    function frameUnproven(frame, data) {
        var reported = typeof data.path === 'string' ? sameOriginTarget(stripShell(data.path)) : null;
        var made = sameOriginTarget(stripShell(frame.getAttribute('src') || ''));
        var tries = frameTries.get(frame) || 0;
        if (!reported || !reported.app || !made || reported.path === made.path || tries >= 2) {
            try { console.warn('[shell] a page the shell did not load said ready'); } catch (e) {}
            return;
        }
        frameLeft(frame);
        var here = sameOriginTarget(framePath(window.location.pathname + window.location.search + window.location.hash));
        if (here && here.path === made.path) {
            historyReplace(reported.path);
            lastNavigatedPath = reported.path;
        }
        if (reported.app !== made.app) {
            // Another app's: entered as a navigation enters it, its storage,
            // entity id and token refresh with it.
            enterApp(reported.app, reported.path);
        } else {
            if (!navigating) showProgress();
            swapPage(reported.path);
        }
        frameTries.set(iframe, tries + 1);
    }

    // A second 'ready' from one frame is a page the shell did not load, and so
    // is a page naming another app's path. It may be another app's, and the
    // shell has only the frame's original app to go on, so it hands it
    // nothing: it loads the path the page names, in a new frame and for
    // whichever app that path is, as any navigation is loaded. A page that
    // names none, or none here, sends the frame back to where the shell had it.
    // Either way it is not answered: a page sends 'ready' once, so a repeat
    // from the same page is treated as a new one.
    function frameStray(data) {
        frameLeft(iframe);
        // A cross-app navigation in flight replaces this frame anyway.
        if (navigating) return;
        var here = window.location.pathname + window.location.search + window.location.hash;
        var claimed = typeof data.path === 'string' ? sameOriginTarget(stripShell(data.path)) : null;
        // Judged as the address bar holds each: a page page-load recovery
        // loaded again in place names the top URL's own page with its
        // _reload, which the top URL never shows, and is no new page to add.
        if (claimed && claimed.app && historyPath(claimed.path) !== historyPath(here)) {
            handleNavigateExternal({ url: claimed.path });
            return;
        }
        // The page the top URL shows, loaded at the path the page named where
        // it named one, so a page reloaded for its recovery keeps its _reload
        // and knows it has had it.
        var path = claimed && claimed.app ? claimed.path : here;
        // The top URL names the app the shell holds, unless something moved
        // it there without a navigation: then that app is entered as a
        // navigation enters it - its storage, entity id and token refresh with
        // it - never mounted under the one the shell held.
        var hereApp = getAppNameFromPath(framePath(here));
        if (hereApp !== currentAppPath) {
            lastNavigatedPath = here;
            enterApp(hereApp, path);
            return;
        }
        showProgress();
        swapPage(path);
    }

    // A frame being removed takes its requests with it, as its own would go,
    // and so does a page leaving its frame, whose channels close with it.
    // Answers the ids of the requests ended that came through the frame's
    // window.
    function fetchAbortFrame(frame) {
        var ended = [];
        if (!frame) return ended;
        var state = frameState(frame);
        var ports = state.ports;
        state.ports = [];
        var requesters = ports.slice();
        if (frame.contentWindow) requesters.push(frame.contentWindow);
        requesters.forEach(function(requester) {
            var requests = fetchRequests.get(requester);
            if (!requests) return;
            fetchRequests.delete(requester);
            requests.forEach(function(controller, id) {
                controller.abort();
                if (requester === frame.contentWindow) ended.push(id);
            });
        });
        ports.forEach(function(port) { port.close(); });
        return ended;
    }

    // WebAuthn bridge: the iframe's opaque origin makes navigator.credentials
    // fail, so the shell hosts the ceremony (native parse*FromJSON/toJSON
    // helpers, Chrome 119+/Safari 17.4+/Firefox 119+). The relying party is the
    // real Mochi origin and the prompt does not name the caller, so this
    // requires the restricted user/authentication/sign grant, resolved against
    // the server-resolved app id and refused while unset.
    function webauthnAllowed() {
        if (!currentAppEntity) return Promise.resolve(false);
        return shellConfigReady.then(function() {
            var headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
            var token = (shellConfig && shellConfig.menuToken) || '';
            if (token) headers['Authorization'] = 'Bearer ' + token;
            return fetch('/menu/-/permissions/check', {
                method: 'POST',
                credentials: 'same-origin',
                headers: headers,
                body: 'app=' + encodeURIComponent(currentAppEntity) +
                      '&permission=' + encodeURIComponent('user/authentication/sign')
            });
        }).then(function(r) {
            return r.ok ? r.json() : null;
        }).then(function(body) {
            return !!(body && body.data && body.data.granted);
        }).catch(function() {
            return false;
        });
    }

    function handleWebauthnCeremony(data, create, channel) {
        webauthnAllowed().then(function(granted) {
            if (!granted) {
                postToChannel(channel, {
                    type: create ? 'webauthn.create.result' : 'webauthn.get.result',
                    requestId: data.requestId,
                    // Bridge errors carry a DOMException-style name and nothing
                    // else: lib/web maps the name to a translated message, and
                    // this file has no catalog to draw one from.
                    error: { name: 'SecurityError' }
                });
                return;
            }
            runWebauthnCeremony(data, create, channel);
        });
    }

    function runWebauthnCeremony(data, create, channel) {
        var requestId = data.requestId;
        var optionsJSON = data.optionsJSON;
        var resultType = create ? 'webauthn.create.result' : 'webauthn.get.result';
        if (typeof PublicKeyCredential === 'undefined') {
            postToChannel(channel, { type: resultType, requestId: requestId,
                error: { name: 'NotSupportedError' } });
            return;
        }
        var publicKey;
        try {
            publicKey = create
                ? PublicKeyCredential.parseCreationOptionsFromJSON(optionsJSON)
                : PublicKeyCredential.parseRequestOptionsFromJSON(optionsJSON);
        } catch (err) {
            postToChannel(channel, { type: resultType, requestId: requestId,
                error: { name: err && err.name || 'TypeError', message: err && err.message || String(err) } });
            return;
        }
        var promise = create
            ? navigator.credentials.create({ publicKey: publicKey })
            : navigator.credentials.get({ publicKey: publicKey });
        promise.then(function(cred) {
            if (!cred || typeof cred.toJSON !== 'function') {
                postToChannel(channel, { type: resultType, requestId: requestId,
                    error: { name: 'NotSupportedError' } });
                return;
            }
            postToChannel(channel, { type: resultType, requestId: requestId, credential: cred.toJSON() });
        }).catch(function(err) {
            postToChannel(channel, { type: resultType, requestId: requestId,
                error: { name: err && err.name || 'Error', message: err && err.message || String(err) } });
        });
    }

    // --- Microphone recording bridge --- getUserMedia is unavailable to the
    // sandboxed iframe, so the shell records here and posts the Blob back. Do
    // not add allow-same-origin. States: idle | requesting | recording |
    // stopping
    var micSession = null; // single active/requesting session
    // Latest mic.start waiting for a cancelled permission wait to settle.
    // Never stack concurrent getUserMedia — that floods permission prompts.
    var micStartQueue = null;

    var MIC_PREFERRED_MIME = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus'
    ];

    function micDurationSecs(elapsedMs) {
        return Math.max(1, Math.round(elapsedMs / 1000));
    }

    function micFilenameForMime(mimeType) {
        var lower = String(mimeType || '').toLowerCase();
        if (lower.indexOf('mp4') >= 0 || lower.indexOf('m4a') >= 0 || lower.indexOf('aac') >= 0) {
            return 'Voice Note.mp4';
        }
        if (lower.indexOf('ogg') >= 0) return 'Voice Note.ogg';
        return 'Voice Note.webm';
    }

    function pickMicMimeType() {
        if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
            return '';
        }
        for (var i = 0; i < MIC_PREFERRED_MIME.length; i++) {
            if (MediaRecorder.isTypeSupported(MIC_PREFERRED_MIME[i])) return MIC_PREFERRED_MIME[i];
        }
        return '';
    }

    function stopMicTracks(stream) {
        if (!stream) return;
        try {
            stream.getTracks().forEach(function(track) {
                try { track.stop(); } catch (e) { /* ignore */ }
            });
        } catch (e) { /* ignore */ }
    }

    function settleMicSession(session, payload) {
        if (!session || session.settled) return;
        session.settled = true;
        session.state = 'idle';

        if (session.recorder) {
            try {
                session.recorder.ondataavailable = null;
                session.recorder.onerror = null;
                session.recorder.onstop = null;
            } catch (e) { /* ignore */ }
        }
        stopMicTracks(session.stream);
        session.stream = null;
        session.recorder = null;
        session.chunks = [];
        if (typeof session.stopLevelMeter === 'function') {
            try { session.stopLevelMeter(); } catch (e) { /* ignore */ }
            session.stopLevelMeter = null;
        }

        if (micSession === session) micSession = null;
        hideMicIndicator();

        postToPage(payload);

        // Flush a single queued retry after the in-flight GUM settles.
        if (!micSession && micStartQueue) {
            var queued = micStartQueue;
            micStartQueue = null;
            handleMicStart(queued);
        }
    }

    function startMicLevelMeter(session, stream) {
        if (typeof AudioContext === 'undefined' && typeof webkitAudioContext === 'undefined') {
            return function() {};
        }
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return function() {};
        var stopped = false;
        var raf = 0;
        var ctx = new Ctx();
        var source = ctx.createMediaStreamSource(stream);
        var analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.7;
        source.connect(analyser);
        var data = new Uint8Array(analyser.frequencyBinCount);

        function tick() {
            if (stopped) return;
            analyser.getByteTimeDomainData(data);
            var sum = 0;
            for (var i = 0; i < data.length; i++) {
                var v = (data[i] - 128) / 128;
                sum += v * v;
            }
            var level = Math.min(1, Math.sqrt(sum / data.length) * 3.2);
            postToPage({
                type: 'mic.level',
                requestId: session.requestId,
                level: level
            });
            raf = requestAnimationFrame(tick);
        }
        raf = requestAnimationFrame(tick);

        return function() {
            stopped = true;
            cancelAnimationFrame(raf);
            try { source.disconnect(); analyser.disconnect(); } catch (e) { /* ignore */ }
            try { ctx.close(); } catch (e) { /* ignore */ }
        };
    }

    function abortMicSession() {
        // A start waiting on its consent dialog must not record after navigation.
        if (micGate) micGate.cancelled = true;
        // Drop any queued retry — navigation/unload must not open a new GUM.
        if (micStartQueue && micStartQueue.requestId != null) {
            postToPage({
                type: 'mic.result',
                requestId: micStartQueue.requestId,
                ok: false,
                cancelled: true,
                error: { name: 'AbortError' }
            });
        }
        micStartQueue = null;

        var session = micSession;
        if (!session || session.settled) return;
        session.cancelled = true;
        if (session.recorder && session.recorder.state !== 'inactive') {
            try { session.recorder.stop(); } catch (e) { /* ignore */ }
        }
        settleMicSession(session, {
            type: 'mic.result',
            requestId: session.requestId,
            ok: false,
            cancelled: true,
            error: { name: 'AbortError' }
        });
    }

    function beginMicRecording(session, stream) {
        if (session.cancelled || session.settled) {
            stopMicTracks(stream);
            settleMicSession(session, {
                type: 'mic.result',
                requestId: session.requestId,
                ok: false,
                cancelled: true
            });
            return;
        }

        if (typeof MediaRecorder === 'undefined') {
            stopMicTracks(stream);
            settleMicSession(session, {
                type: 'mic.result',
                requestId: session.requestId,
                ok: false,
                error: { name: 'NotSupportedError' }
            });
            return;
        }

        var preferred = pickMicMimeType();
        var recorder;
        try {
            recorder = preferred
                ? new MediaRecorder(stream, { mimeType: preferred })
                : new MediaRecorder(stream);
        } catch (err) {
            stopMicTracks(stream);
            settleMicSession(session, {
                type: 'mic.result',
                requestId: session.requestId,
                ok: false,
                error: { name: err && err.name || 'NotSupportedError', message: err && err.message || String(err) }
            });
            return;
        }

        var mimeType = recorder.mimeType || preferred || 'audio/webm';
        session.stream = stream;
        session.recorder = recorder;
        session.mimeType = mimeType;
        session.chunks = [];
        session.startedAt = (typeof performance !== 'undefined' && performance.now)
            ? performance.now()
            : Date.now();
        session.state = 'recording';
        session.stopLevelMeter = startMicLevelMeter(session, stream);

        recorder.ondataavailable = function(e) {
            if (e.data && e.data.size > 0) session.chunks.push(e.data);
        };

        recorder.onerror = function() {
            if (session.settled) return;
            session.pendingError = {
                name: 'MediaRecorderError'
            };
            session.cancelled = true;
            try {
                if (recorder.state !== 'inactive') recorder.stop();
                else {
                    settleMicSession(session, {
                        type: 'mic.result',
                        requestId: session.requestId,
                        ok: false,
                        error: session.pendingError
                    });
                }
            } catch (e) {
                settleMicSession(session, {
                    type: 'mic.result',
                    requestId: session.requestId,
                    ok: false,
                    error: session.pendingError
                });
            }
        };

        recorder.onstop = function() {
            if (session.settled) return;
            if (session.pendingError) {
                settleMicSession(session, {
                    type: 'mic.result',
                    requestId: session.requestId,
                    ok: false,
                    error: session.pendingError
                });
                return;
            }
            if (session.cancelled) {
                settleMicSession(session, {
                    type: 'mic.result',
                    requestId: session.requestId,
                    ok: false,
                    cancelled: true
                });
                return;
            }
            var now = (typeof performance !== 'undefined' && performance.now)
                ? performance.now()
                : Date.now();
            var duration = micDurationSecs(now - session.startedAt);
            var type = session.mimeType || 'audio/webm';
            var blob = new Blob(session.chunks, { type: type });
            if (!blob.size) {
                settleMicSession(session, {
                    type: 'mic.result',
                    requestId: session.requestId,
                    ok: false,
                    error: { name: 'EmptyRecordingError' }
                });
                return;
            }
            settleMicSession(session, {
                type: 'mic.result',
                requestId: session.requestId,
                ok: true,
                blob: blob,
                mimeType: type,
                filename: micFilenameForMime(type),
                duration: duration,
                // Read by app builds older than lib/web 2026-09; drop after one release.
                durationSecs: duration
            });
        };

        try {
            recorder.start(200);
        } catch (err) {
            settleMicSession(session, {
                type: 'mic.result',
                requestId: session.requestId,
                ok: false,
                error: { name: err && err.name || 'NotSupportedError', message: err && err.message || String(err) }
            });
            return;
        }

        showMicIndicator();
        postToPage({ type: 'mic.started', requestId: session.requestId });
    }

    // --- Shell-owned recording indicator --- Lives in the top window where the
    // app cannot touch it, so the user always sees when this tab is recording.
    // Icon-only, so nothing to translate.
    var micIndicatorEl = null;
    function ensureMicIndicatorStyle() {
        if (document.getElementById('mochi-mic-style')) return;
        var s = document.createElement('style');
        s.id = 'mochi-mic-style';
        s.textContent = '@keyframes mochi-mic-pulse{0%{box-shadow:0 0 0 0 rgba(225,29,72,0.7)}70%{box-shadow:0 0 0 10px rgba(225,29,72,0)}100%{box-shadow:0 0 0 0 rgba(225,29,72,0)}}';
        document.head.appendChild(s);
    }
    function showMicIndicator() {
        if (micIndicatorEl) return;
        ensureMicIndicatorStyle();
        var el = document.createElement('div');
        el.setAttribute('aria-hidden', 'true');
        el.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);' +
            'z-index:2147483647;width:14px;height:14px;border-radius:50%;background:#e11d48;' +
            'pointer-events:none;animation:mochi-mic-pulse 1.4s ease-out infinite;';
        micIndicatorEl = el;
        if (document.body) document.body.appendChild(el);
    }
    function hideMicIndicator() {
        if (micIndicatorEl && micIndicatorEl.parentNode) {
            micIndicatorEl.parentNode.removeChild(micIndicatorEl);
        }
        micIndicatorEl = null;
    }

    // --- Camera streaming bridge --- As the microphone bridge, but a
    // continuous stream: one transferable ImageBitmap per frame until the app
    // stops it, navigation aborts it, or the tab hides (the webcam light must
    // never stay lit). Do not add allow-same-origin.
    var cameraSession = null;   // single active/requesting session
    var cameraGate = null;
    var cameraPermissionPending = false;
    var cameraIndicatorEl = null;

    function postCameraFrame(msg, transfer) {
        var channel = iframe ? frameState(iframe).channel : null;
        if (channel) {
            channel.postMessage(msg, transfer);
        } else if (transfer) {
            // No destination: close the bitmap now — an unposted frame would
            // otherwise hold its texture until GC.
            for (var i = 0; i < transfer.length; i++) {
                try { transfer[i].close(); } catch (e) { /* ignore */ }
            }
        }
    }

    function ensureCameraIndicatorStyle() {
        if (document.getElementById('mochi-camera-style')) return;
        var s = document.createElement('style');
        s.id = 'mochi-camera-style';
        s.textContent = '@keyframes mochi-camera-pulse{0%{box-shadow:0 0 0 0 rgba(37,99,235,0.7)}70%{box-shadow:0 0 0 10px rgba(37,99,235,0)}100%{box-shadow:0 0 0 0 rgba(37,99,235,0)}}';
        document.head.appendChild(s);
    }
    function showCameraIndicator() {
        if (cameraIndicatorEl) return;
        ensureCameraIndicatorStyle();
        var el = document.createElement('div');
        el.setAttribute('aria-hidden', 'true');
        // Sits beside the mic dot's centre slot so both can show at once.
        el.style.cssText = 'position:fixed;top:8px;left:calc(50% + 24px);transform:translateX(-50%);' +
            'z-index:2147483647;width:14px;height:14px;border-radius:50%;background:#2563eb;' +
            'pointer-events:none;animation:mochi-camera-pulse 1.4s ease-out infinite;';
        cameraIndicatorEl = el;
        if (document.body) document.body.appendChild(el);
    }
    function hideCameraIndicator() {
        if (cameraIndicatorEl && cameraIndicatorEl.parentNode) {
            cameraIndicatorEl.parentNode.removeChild(cameraIndicatorEl);
        }
        cameraIndicatorEl = null;
    }

    function stopCameraTracks(stream) {
        if (!stream) return;
        try {
            stream.getTracks().forEach(function(track) {
                try { track.stop(); } catch (e) { /* ignore */ }
            });
        } catch (e) { /* ignore */ }
    }

    function settleCameraSession(session, payload) {
        if (!session || session.settled) return;
        session.settled = true;
        if (session.video) {
            try { session.video.srcObject = null; } catch (e) { /* ignore */ }
            session.video = null;
        }
        stopCameraTracks(session.stream);
        session.stream = null;
        if (cameraSession === session) cameraSession = null;
        hideCameraIndicator();
        if (payload) postToPage(payload);
    }

    function abortCameraSession() {
        if (cameraGate) cameraGate.cancelled = true;
        var session = cameraSession;
        if (!session || session.settled) return;
        session.cancelled = true;
        settleCameraSession(session, session.opened
            ? { type: 'camera.end', requestId: session.requestId, reason: 'aborted' }
            : { type: 'camera.result', requestId: session.requestId, ok: false, cancelled: true,
                error: { name: 'AbortError' } });
    }

    // The webcam light must never stay lit behind a hidden tab: streaming
    // stops outright, and the app restarts it on its own visibility return.
    // The MIC deliberately does not do this — a voice note surviving a brief
    // tab switch is intended.
    document.addEventListener('visibilitychange', function() {
        if (document.hidden) abortCameraSession();
    });

    function handleCameraStart(data) {
        if (navigating) return;
        if (cameraPermissionPending) {
            postToPage({
                type: 'camera.result',
                requestId: data.requestId,
                ok: false,
                error: { name: 'InvalidStateError' }
            });
            return;
        }
        cameraPermissionPending = true;
        var gate = { requestId: data.requestId, cancelled: false };
        cameraGate = gate;
        permissionGranted(currentAppEntity, 'camera').then(function(granted) {
            return granted ? true : requestShellConsent('camera', 'camera');
        }).then(function(granted) {
            cameraPermissionPending = false;
            if (cameraGate === gate) cameraGate = null;
            if (gate.cancelled) {
                postToPage({ type: 'camera.result', requestId: data.requestId, ok: false, cancelled: true });
                return;
            }
            if (!granted) {
                postToPage({
                    type: 'camera.result',
                    requestId: data.requestId,
                    ok: false,
                    error: { name: 'NotAllowedError' }
                });
                return;
            }
            beginCameraStart(data);
        }).catch(function() {
            cameraPermissionPending = false;
            if (cameraGate === gate) cameraGate = null;
            postToPage({
                type: 'camera.result',
                requestId: data.requestId,
                ok: false,
                error: { name: 'NotAllowedError' }
            });
        });
    }

    function beginCameraStart(data) {
        if (navigating) return;
        var requestId = data.requestId;
        if (cameraSession && !cameraSession.settled) {
            postToPage({
                type: 'camera.result',
                requestId: requestId,
                ok: false,
                error: { name: 'InvalidStateError' }
            });
            return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof createImageBitmap === 'undefined') {
            postToPage({
                type: 'camera.result',
                requestId: requestId,
                ok: false,
                error: { name: 'NotSupportedError' }
            });
            return;
        }

        var session = {
            requestId: requestId,
            cancelled: false,
            settled: false,
            opened: false,
            stream: null,
            video: null,
            pending: false
        };
        cameraSession = session;

        // A requested device that has since been unplugged must not fail the
        // whole start: retry once unconstrained rather than answer with a
        // puzzling OverconstrainedError.
        function open(constraints, retried) {
            navigator.mediaDevices.getUserMedia(constraints).then(function(stream) {
                if (session.cancelled || session.settled) {
                    stopCameraTracks(stream);
                    settleCameraSession(session, { type: 'camera.result', requestId: requestId, ok: false, cancelled: true });
                    return;
                }
                session.stream = stream;
                var track = stream.getVideoTracks && stream.getVideoTracks()[0];
                if (track) {
                    track.onended = function() {
                        settleCameraSession(session, { type: 'camera.end', requestId: requestId, reason: 'ended' });
                    };
                }
                var answer = function(devices) {
                    if (session.cancelled || session.settled) return;
                    session.opened = true;
                    showCameraIndicator();
                    postToPage({ type: 'camera.result', requestId: requestId, ok: true, devices: devices });
                    pumpCameraFrames(session);
                };
                if (navigator.mediaDevices.enumerateDevices) {
                    navigator.mediaDevices.enumerateDevices().then(function(all) {
                        var cameras = [];
                        for (var i = 0; i < all.length; i++) {
                            if (all[i].kind === 'videoinput') {
                                cameras.push({ id: all[i].deviceId || '', label: all[i].label || '' });
                            }
                        }
                        answer(cameras);
                    }).catch(function() { answer([]); });
                } else {
                    answer([]);
                }
            }).catch(function(err) {
                if (!retried && constraints.video && constraints.video.deviceId) {
                    open({ video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } } }, true);
                    return;
                }
                settleCameraSession(session, {
                    type: 'camera.result',
                    requestId: requestId,
                    ok: false,
                    error: { name: err && err.name || 'Error', message: err && err.message || String(err) }
                });
            });
        }
        var video = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } };
        if (data.device) video.deviceId = { exact: data.device };
        open({ video: video }, false);
    }

    function pumpCameraFrames(session) {
        var video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = session.stream;
        session.video = video;
        var play = video.play();
        if (play && play.catch) play.catch(function() { /* autoplay of a muted local stream cannot fail meaningfully */ });
        function grab() {
            if (session.settled || session.cancelled) return;
            // One in-flight bitmap at a time: if the app (or this thread)
            // lags, frames are dropped at the source instead of queueing.
            if (!session.pending && video.readyState >= 2) {
                session.pending = true;
                createImageBitmap(video).then(function(bitmap) {
                    session.pending = false;
                    if (session.settled || session.cancelled) {
                        try { bitmap.close(); } catch (e) { /* ignore */ }
                        return;
                    }
                    postCameraFrame({ type: 'camera.frame', requestId: session.requestId, frame: bitmap }, [bitmap]);
                }).catch(function() { session.pending = false; });
            }
            schedule();
        }
        function schedule() {
            if (session.settled || session.cancelled) return;
            if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(grab);
            else setTimeout(grab, 33);
        }
        schedule();
    }

    function handleCameraStop(data) {
        if (cameraGate && (data.requestId == null || cameraGate.requestId === data.requestId)) {
            cameraGate.cancelled = true;
        }
        var session = cameraSession;
        if (!session || session.settled) return;
        if (data.requestId != null && session.requestId !== data.requestId) return;
        session.cancelled = true;
        settleCameraSession(session, { type: 'camera.end', requestId: session.requestId, reason: 'stopped' });
    }

    // --- Microphone permission gate --- The shell is the enforcement point:
    // the grant is resolved against the server-resolved current app id, and the
    // menu's consent dialog is driven when it is absent.
    var micPermissionPending = false;
    // Tracks a start whose consent dialog is open, so a cancel/stop/navigation
    // arriving mid-consent prevents the recording from starting afterward.
    var micGate = null;

    function permissionGranted(appId, permission) {
        if (!appId) return Promise.resolve(false);
        return shellConfigReady.then(function() {
            var headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
            var token = (shellConfig && shellConfig.menuToken) || '';
            if (token) headers['Authorization'] = 'Bearer ' + token;
            return fetch('/menu/-/permissions/check', {
                method: 'POST',
                credentials: 'same-origin',
                headers: headers,
                body: 'app=' + encodeURIComponent(appId) + '&permission=' + encodeURIComponent(permission)
            });
        }).then(function(r) {
            return r.ok ? r.json() : null;
        }).then(function(body) {
            return !!(body && body.data && body.data.granted);
        }).catch(function() {
            return false;
        });
    }

    function micHasPermission(appId) {
        return permissionGranted(appId, 'microphone');
    }

    // Ask the menu (same top window) for consent for the current app. The menu
    // grants against its own server-resolved app id, and a same-window
    // CustomEvent is unreachable from the sandboxed iframe.
    var shellConsentSeq = 0;
    function requestShellConsent(permission, prefix) {
        return new Promise(function(resolve) {
            var id = prefix + '-' + (++shellConsentSeq);
            var settled = false;
            function done(result) {
                if (settled) return;
                settled = true;
                window.removeEventListener('mochi-shell-permission-result', onResult);
                resolve(result);
            }
            function onResult(e) {
                if (!e.detail || e.detail.id !== id) return;
                done(e.detail.result === 'granted');
            }
            window.addEventListener('mochi-shell-permission-result', onResult);
            window.dispatchEvent(new CustomEvent('mochi-shell-permission-request', {
                detail: { id: id, permission: permission }
            }));
            // If the menu isn't mounted/listening, fail closed rather than hang.
            setTimeout(function() { done(false); }, 60000);
        });
    }

    function requestMicConsent() {
        return requestShellConsent('microphone', 'mic');
    }

    function handleMicStart(data) {
        if (navigating) return;
        if (micPermissionPending) {
            postToPage({
                type: 'mic.result',
                requestId: data.requestId,
                ok: false,
                error: { name: 'InvalidStateError' }
            });
            return;
        }
        micPermissionPending = true;
        var gate = { requestId: data.requestId, cancelled: false };
        micGate = gate;
        micHasPermission(currentAppEntity).then(function(granted) {
            return granted ? true : requestMicConsent();
        }).then(function(granted) {
            micPermissionPending = false;
            if (micGate === gate) micGate = null;
            if (gate.cancelled) {
                // A stop/cancel/navigation landed while consent was open — honor
                // it and never open the microphone after the fact.
                postToPage({
                    type: 'mic.result',
                    requestId: data.requestId,
                    ok: false,
                    cancelled: true
                });
                return;
            }
            if (!granted) {
                postToPage({
                    type: 'mic.result',
                    requestId: data.requestId,
                    ok: false,
                    error: { name: 'NotAllowedError' }
                });
                return;
            }
            beginMicStart(data);
        }).catch(function() {
            micPermissionPending = false;
            if (micGate === gate) micGate = null;
            postToPage({
                type: 'mic.result',
                requestId: data.requestId,
                ok: false,
                error: { name: 'NotAllowedError' }
            });
        });
    }

    function beginMicStart(data) {
        if (navigating) return;
        var requestId = data.requestId;
        if (micSession && !micSession.settled) {
            // Serialize cancel→retry (e.g. start-timeout retry): keep only the
            // latest queued start and wait for the in-flight getUserMedia to
            // settle before opening another permission request.
            if (micSession.cancelled && micSession.state === 'requesting') {
                if (micStartQueue && micStartQueue.requestId != null) {
                    postToPage({
                        type: 'mic.result',
                        requestId: micStartQueue.requestId,
                        ok: false,
                        cancelled: true,
                        error: { name: 'AbortError' }
                    });
                }
                micStartQueue = data;
                return;
            }
            postToPage({
                type: 'mic.result',
                requestId: requestId,
                ok: false,
                error: { name: 'InvalidStateError' }
            });
            return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            postToPage({
                type: 'mic.result',
                requestId: requestId,
                ok: false,
                error: {
                    name: 'NotSupportedError'
                }
            });
            return;
        }

        var session = {
            requestId: requestId,
            state: 'requesting',
            cancelled: false,
            settled: false,
            stream: null,
            recorder: null,
            chunks: [],
            startedAt: 0,
            mimeType: '',
            pendingError: null,
            stopLevelMeter: null
        };
        micSession = session;

        // No transient-activation requirement for getUserMedia (unlike getDisplayMedia).
        // Call immediately from this validated message handler.
        navigator.mediaDevices.getUserMedia({ audio: true }).then(function(stream) {
            if (session.cancelled || session.settled) {
                stopMicTracks(stream);
                settleMicSession(session, {
                    type: 'mic.result',
                    requestId: session.requestId,
                    ok: false,
                    cancelled: true
                });
                return;
            }
            beginMicRecording(session, stream);
        }).catch(function(err) {
            if (session.settled) return;
            settleMicSession(session, {
                type: 'mic.result',
                requestId: session.requestId,
                ok: false,
                error: { name: err && err.name || 'NotAllowedError', message: err && err.message || String(err) }
            });
        });
    }

    function handleMicStop(data) {
        var session = micSession;
        var requestId = data.requestId;
        if (micGate && micGate.requestId === requestId) {
            // Stop arrived while the consent dialog is still open — cancel the
            // pending start so it doesn't begin recording once consent resolves.
            micGate.cancelled = true;
            return;
        }
        if (!session || session.settled || session.requestId !== requestId) {
            postToPage({
                type: 'mic.result',
                requestId: requestId,
                ok: false,
                error: { name: 'InvalidStateError' }
            });
            return;
        }
        if (session.state === 'requesting') {
            session.cancelled = true;
            // Stream may still arrive — drop it in the getUserMedia then-handler.
            return;
        }
        if (session.state === 'recording' && session.recorder) {
            session.state = 'stopping';
            try {
                if (session.recorder.state !== 'inactive') session.recorder.stop();
                else {
                    settleMicSession(session, {
                        type: 'mic.result',
                        requestId: session.requestId,
                        ok: false,
                        cancelled: true
                    });
                }
            } catch (err) {
                settleMicSession(session, {
                    type: 'mic.result',
                    requestId: session.requestId,
                    ok: false,
                    error: { name: err && err.name || 'Error', message: err && err.message || String(err) }
                });
            }
            return;
        }
        if (session.state === 'stopping') return;
        settleMicSession(session, {
            type: 'mic.result',
            requestId: session.requestId,
            ok: false,
            cancelled: true
        });
    }

    function handleMicCancel(data) {
        var session = micSession;
        var requestId = data.requestId;
        if (micGate && (requestId == null || micGate.requestId === requestId)) {
            // Cancel arrived while the consent dialog is still open (e.g. the
            // app's start-timeout) — prevent the deferred start from recording.
            micGate.cancelled = true;
        }
        if (!session || session.settled) {
            postToPage({ type: 'mic.cancelled', requestId: requestId || 0 });
            return;
        }
        if (requestId != null && requestId !== session.requestId) {
            postToPage({ type: 'mic.cancelled', requestId: requestId || 0 });
            return;
        }

        session.cancelled = true;

        if (session.state === 'requesting') {
            postToPage({ type: 'mic.cancelled', requestId: session.requestId });
            // Keep session until getUserMedia resolves so tracks can be stopped.
            return;
        }

        if (session.recorder && session.recorder.state !== 'inactive') {
            session.state = 'stopping';
            try {
                session.recorder.stop();
            } catch (e) {
                settleMicSession(session, {
                    type: 'mic.result',
                    requestId: session.requestId,
                    ok: false,
                    cancelled: true
                });
            }
            postToPage({ type: 'mic.cancelled', requestId: session.requestId });
            return;
        }

        settleMicSession(session, {
            type: 'mic.result',
            requestId: session.requestId,
            ok: false,
            cancelled: true
        });
        postToPage({ type: 'mic.cancelled', requestId: session.requestId });
    }

    window.addEventListener('pagehide', abortMicSession);
    window.addEventListener('beforeunload', abortMicSession);

    // A menu link, a reload or closing the tab unloads the shell with the page
    // in it, and the sandboxed page cannot prompt for itself. The browser's
    // own prompt is the only one an unload allows.
    window.addEventListener('beforeunload', function(event) {
        if (!unsaved) return;
        event.preventDefault();
        event.returnValue = '';
    });

    // --- URL sync ---

    // The app a path names: its first segment, read from the path alone. A
    // path may carry its query and hash (popstate, a frame's own 'ready', a
    // swap's target), and read whole, '/?x' named the app '?x' and '/feeds#y'
    // the app 'feeds#y'. The string is cut, not resolved as a URL: resolved,
    // '//host/feeds' - a same-origin pathname with an empty first segment -
    // names 'feeds', where core routes it by 'host' (framePath).
    function getAppNameFromPath(path) {
        var match = String(path).split(/[?#]/)[0].match(/^\/([^/]+)/);
        return match ? match[1] : '';
    }

    // The path a frame is made for. A same-origin pathname can begin with an
    // empty segment ('//evil.example/' is the path of http://host//evil.example/),
    // and as a frame's src that is protocol-relative: the frame loaded the
    // other server, under the shell's chrome, and its 'ready' was answered with
    // a token minted for the root app. Core routes such a path by its first
    // non-empty segment (web_path trims the slashes), so the leading run of
    // slashes, and of backslashes, which a URL reads as slashes, is collapsed
    // to one: the frame loads the page core serves there, on this origin. A
    // path that would still leave it is replaced by the root page.
    function framePath(path) {
        var collapsed = String(path).replace(/^[\/\\]+/, '/');
        try {
            if (new URL(collapsed, window.location.href).origin === window.location.origin) return collapsed;
        } catch (e) {}
        return '/';
    }

    // Stamp a frame with the app it is made for, by the path it is made for.
    // The root app, which core serves at /, has the name '', as an unstamped
    // frame reads, and an unstamped frame must get nothing. So the root app's
    // frame is stamped a second time, positively, from the path itself - this
    // origin and nothing past the first slash - never from an empty name.
    function stampFrame(frame, path) {
        frame.dataset.app = getAppNameFromPath(path);
        if (frame.dataset.app !== '') return;
        var resolved;
        try { resolved = new URL(path, window.location.href); } catch (e) { return; }
        if (resolved.origin === window.location.origin && resolved.pathname === '/') {
            frame.dataset.root = ROOT_STAMP;
        }
    }

    // The app a frame was stamped for, or null for a frame that carries no
    // stamp: an empty name is the root app's only with the root stamp beside
    // it. Every grant to a frame - its token, its carried requests - asks
    // here, so an unstamped frame fails rather than becoming the root app's.
    function frameApp(frame) {
        var stamp = (frame && frame.dataset) || {};
        if (stamp.app) return stamp.app;
        if (stamp.app === '' && stamp.root === ROOT_STAMP) return '';
        return null;
    }

    // The paths core sends the root app (web_path, core/server/web.go): a
    // first segment that names no app and no entity falls through to it, and
    // these are the ones its pages use - its assets, its actions and its
    // images. The bridge carries nothing else for its frame, as it carries
    // nothing outside its own app for any other.
    var ROOT_PATHS = ['/assets/', '/-/', '/images/'];

    // Whether path, a URL's resolved pathname, is one of the root app's. The
    // resolving has already removed '.' and '..' segments, their encoded forms
    // included, and read a backslash as a slash; what the server would decode
    // after this check - an encoded slash, backslash or dot - and an empty
    // segment are refused outright, so the match is on the path the server
    // routes.
    function rootPath(path) {
        if (/%(2f|5c|2e)/i.test(path) || path.indexOf('//') >= 0) return false;
        for (var i = 0; i < ROOT_PATHS.length; i++) {
            if (path.indexOf(ROOT_PATHS[i]) === 0) return true;
        }
        return false;
    }

    // Whether the bridge carries a request for url from frame: on this origin,
    // and in the app the frame was made for - its first segment naming the
    // frame's app, or for the root app's frame, which must carry both its
    // stamps, one of the root app's paths.
    function frameCarries(frame, url) {
        if (!url || url.origin !== window.location.origin) return false;
        var app = frameApp(frame);
        if (app === null) return false;
        if (app) return getAppNameFromPath(url.pathname) === app;
        return rootPath(url.pathname);
    }

    // React's shared files (lib/web, shared-react.js), and the stylesheet every
    // framed app shares (shared-style.js): every app's build carries the same
    // fixed files, and the copy in menu's assets is the one the browser keeps
    // for all of them, so any app's frame may have it carried.
    // One folder of menu's, by GET, a name of the shape the build gives the
    // files and nothing else: no query, and no '%', '.' or '/' past the folder
    // that the server could read as another path. They are public static
    // files, so the request sends none of the frame's headers - its app token
    // never reaches menu's path - and, as every carried request, no cookies.
    // The frame runs a file only when its bytes are the ones its own build
    // holds (loader.js).
    var SHARED_FILE = /^\/menu\/assets\/shared\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/;

    // The fonts, by the same rule: every app's stylesheet takes them from
    // lib/web's theme, so menu's own assets folder holds the same files under
    // the same names, and the browser keeps one copy for every app. WOFF2
    // only, directly in that folder, named as the build hashes them.
    var SHARED_FONT = /^\/menu\/assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.woff2$/;

    function sharedFile(frame, url, method) {
        if (!url || url.origin !== window.location.origin || url.search !== '') return false;
        if (method !== 'GET' || frameApp(frame) === null) return false;
        return SHARED_FILE.test(url.pathname) || SHARED_FONT.test(url.pathname);
    }

    function sharedInit() {
        return { method: 'GET', headers: new Headers(), credentials: 'omit', redirect: 'manual' };
    }

    // The shared files menu answered as not there, refused from then on for as
    // long as this page lives. An app built with other React files than this
    // menu's - before or after a React or build tool upgrade, or a third-party
    // app - asks for names menu does not have, on every page view, and the
    // server answers a missing file with nothing the browser keeps. Each of
    // those asks cost a round trip before the app's own copy, and a request
    // against the address's budget. Only a definite absence is kept: an error
    // or a rate limit passes. Bounded, as a frame chooses the names: past the
    // bound it starts again, which costs at most one more ask per name.
    // Kept by path, not href: a '#x' or a bare '?' changes the href but not
    // the file the server answers, and would ask for a kept miss again.
    var sharedMissing = new Set();
    var SHARED_MISSING_MAX = 64;

    function sharedAnswered(path, status) {
        if (status !== 404 && status !== 410) return;
        if (sharedMissing.size >= SHARED_MISSING_MAX) sharedMissing.clear();
        sharedMissing.add(path);
    }

    // True only when url resolves to this same origin. Relative paths resolve
    // against the shell origin and pass; absolute off-origin URLs (and anything
    // unparseable, including javascript:/data:) fail closed. So does a path
    // whose first segment is empty (emptyFirstSegment).
    function isSameOriginUrl(url) {
        try {
            var resolved = new URL(url, window.location.href);
            return resolved.origin === window.location.origin && !emptyFirstSegment(resolved.pathname);
        } catch (e) {
            return false;
        }
    }

    // Whether a resolved pathname begins with an empty segment, as
    // '/a/..//host/chat/' resolves to '//host/chat/'. Given to pushState or a
    // frame's src, that is protocol-relative: pushState moved the top URL to
    // /chat/, another app, while the asking app stayed mounted, and its first
    // segment names the app '' however many apps it reaches. A resolved
    // pathname reads a backslash as a slash, so this covers both.
    function emptyFirstSegment(pathname) {
        return pathname.indexOf('//') === 0;
    }

    // Resolve url against the shell origin; null when unparseable or
    // off-origin. The app name must come from the resolved pathname: read off
    // the raw string, an absolute URL yields '' and every app comparison
    // passes.
    function sameOriginTarget(url) {
        var resolved;
        try {
            resolved = new URL(url, window.location.href);
        } catch (e) {
            return null;
        }
        if (resolved.origin !== window.location.origin) return null;
        if (emptyFirstSegment(resolved.pathname)) return null;
        return {
            path: resolved.pathname + resolved.search + resolved.hash,
            app: getAppNameFromPath(resolved.pathname)
        };
    }

    var lastNavigatedPath = window.location.pathname + window.location.search + window.location.hash;

    function handleNavigate(data) {
        // Same-origin only — don't rely on pushState throwing on foreign URLs.
        // Reject paths outside the current app (anti-spoofing): moving the top
        // URL to another app while this iframe stays mounted would let the next
        // 'ready' mint that app's token and hand it to the iframe that asked.
        if (!data.path) return;
        // While the shell walks back to a page with unsaved edits, or waits
        // for its answer, the top URL is not the page's to move: a push then
        // dropped the entry the walk was heading for, and the user's next
        // back was swallowed.
        if (restoring || leavePending) return;
        // Older app bundles relay their iframe URL verbatim, _shell included;
        // shed it here so the marker never reaches the address bar.
        var target = sameOriginTarget(stripShell(data.path));
        if (!target) return;
        // The app the asking frame was made for, never the top URL's: during
        // a walk back the top already names the app being left for, and a
        // top at //x/feeds/ read raw named ''. An unstamped frame's null
        // matches no path, so it moves nothing.
        var currentApp = frameApp(iframe);
        // Exact match, including the empty name. `target.app &&` skipped the
        // check whenever the name resolved empty — and getAppNameFromPath('/')
        // IS empty — so a request to move the top URL to the root passed the
        // one guard written to stop exactly that.
        if (target.app !== currentApp) return;
        // Only touch history when the path actually changed. Honor the iframe's
        // push-vs-replace intent: a replace (URL canonicalization, filter state,
        // the reload that fires on back) must NOT add a back-stack entry, else
        // it buries the app-home entry and browser-back skips it.
        if (target.path !== lastNavigatedPath) {
            if (data.replace) {
                historyReplace(target.path);
            } else {
                historyPush(target.path);
            }
            lastNavigatedPath = target.path;
        }
    }

    function handleNavigateExternal(data) {
        // Same-origin only — don't rely on pushState throwing on foreign URLs.
        // Crossing apps is the point here, but the destination must name one:
        // an empty name keys storage on a shared 'app::' prefix that every app
        // would then read, and asks for a token for no app at all.
        if (!data.url || typeof data.url !== 'string') return;
        var target = sameOriginTarget(stripShell(data.url));
        if (!target || !target.app) return;
        var newApp = target.app;

        if (newApp !== currentAppPath) {
            // Cross-app navigation: update URL, fetch new token, swap iframe
            historyPush(target.path);
            lastNavigatedPath = target.path;
            enterApp(newApp, target.path);
        } else {
            // Same app: move the top URL and reload the iframe. The iframe
            // cannot navigate itself (pushState is a no-op on its opaque
            // origin), and no app listens for a 'popstate' message.
            historyPush(target.path);
            // Keep the dedup in handleNavigate honest: left stale, the app's
            // own next relay for this path looks like a change and pushes a
            // duplicate entry over the one just made.
            lastNavigatedPath = target.path;
            showProgress();
            swapPage(target.path);
        }
    }

    // Load path, under the first segment the shell holds, in a new frame. The
    // segment does not settle the app: on a routed host nested routes can put
    // another app under it, so the page that loads may be another app's. Its
    // identity is cleared until its own mint names it, as enterApp clears it:
    // storage requests wait, and the permission, microphone and camera gates
    // refuse. The epoch moves so a mint or refresh still out for the page
    // before cannot install that page's id over the new one.
    function swapPage(path) {
        navigationEpoch++;
        currentAppEntity = null;
        setShellAppId(null);
        storageSelect(currentAppPath);
        swapIframe(path);
        scheduleTokenRefresh(currentAppPath);
    }

    // Enter newApp, loading path - which the top URL already shows - in a new
    // frame: every navigation that crosses apps comes here, so none can mount
    // one app under another's storage, entity id or token refresh.
    function enterApp(newApp, path) {
        navigating = true;
        navigationEpoch++;
        // Drop whatever the app we are leaving posted via color-theme-set
        // and re-source from the shell's own root. Without this the old
        // app's custom properties were replayed into every later app's
        // init for the rest of the session.
        themeFromRoot();
        // Fail closed: the previous app's entity id must never survive into
        // the next app's permission requests — the consent dialog and mic
        // gate reject when no id is set. fetchToken repopulates it.
        currentAppEntity = null;
        setShellAppId(null);
        currentAppPath = newApp;
        setCurrentApp(newApp);
        updateFavicon(newApp);
        baseTitle = 'Mochi';
        updateTitle();
        // The new frame mints its own token as it is made (frameMint), so
        // the swap waits for nothing.
        showProgress();
        storageSelect(newApp);
        swapIframe(path);
        // Re-armed here as well as on 'ready': this replaces the previous
        // app's timer, which would otherwise fire and deliver ITS token
        // into this app's iframe.
        scheduleTokenRefresh(newApp);
    }

    // --- popstate (back/forward) ---

    // Set while the shell walks history back to where it was, so that walk is
    // not taken for the user's own.
    var restoring = false;

    window.addEventListener('popstate', function() {
        var path = window.location.pathname + window.location.search + window.location.hash;
        if (restoring) {
            restoring = false;
            lastNavigatedPath = path;
            historyDepthRestore();
            return;
        }
        // A back or forward cannot be cancelled, only undone: with unsaved
        // edits the shell steps back to the page, asks it, and repeats the
        // step if the user leaves. The step is the change in depth, which every
        // entry the shell pushes records.
        if (unsaved && !leaveInsisted()) {
            var state = history.state;
            var after = (state && typeof state.depth === 'number' && state.depth > 0) ? state.depth : 0;
            var step = after - shellHistoryDepth;
            if (step !== 0) {
                restoring = true;
                history.go(-step);
                guardLeave(function() { history.go(step); });
                return;
            }
        }
        if (leaveInsisted()) {
            // Moved again while asked, or soon after the page said stay: the
            // user insists.
            leaveForced();
        }
        lastNavigatedPath = path;
        historyDepthRestore();
        var newApp = getAppNameFromPath(framePath(path));

        if (newApp !== currentAppPath) {
            // Different app — swap iframe and fetch new token
            enterApp(newApp, path);
        } else {
            // Same app — reload iframe at the new path
            // (pushState/replaceState don't work in sandboxed iframes with opaque origins)
            showProgress();
            swapPage(path);
        }
    });

    // --- Message handler ---

    window.addEventListener('message', function(event) {
        // The outgoing frame of a cross-app switch stays on screen until the
        // next is ready, and its page may still be saving or refetching. Its
        // requests are carried as before the switch, for its own app, until
        // the frame is removed, which ends them (fetchAbortFrame); nothing
        // else it sends is heard. Dropped, they were never sent at all, and
        // the page waited on an answer that never came.
        if (staleIframe && event.source === staleIframe.contentWindow && event.data && typeof event.data === 'object') {
            if (event.data.type === 'fetch') handleFetch(event.data, staleIframe);
            else if (event.data.type === 'fetch.abort') handleFetchAbort(event.data, event.source);
            else if (event.data.type === 'fetch.port') fetchPort(event.ports && event.ports[0], staleIframe);
            return;
        }

        // Validate: must come from the sandboxed iframe (opaque origin = "null")
        if (event.source !== iframe.contentWindow) return;

        var data = event.data;
        if (!data || typeof data !== 'object' || !data.type) return;

        if (CHANNEL_REQUESTS[data.type] || MENU_REQUESTS[data.type]) {
            var refusal = frameRefusal(data);
            if (refusal) postToIframe(refusal);
            return;
        }
        if (CHROME_MESSAGES[data.type]) {
            // Through the window it may come from any page the frame holds;
            // the page the shell loaded sends chrome on its channel alone, so
            // what comes this way moves nothing.
            return;
        }

        switch (data.type) {
            case 'frame':
                // The page's own channel (iframe-shim.js), offered with the
                // secret from its address: only the page the shell asked for
                // has it. One that offers none, or another secret, has none.
                // Once the frame's page is answered its channel is the one: a
                // page the frame holds after it is a page the shell did not
                // load, which says ready and is loaded again in a frame of
                // its own (frameStray).
                var offered = frameState(iframe);
                var given = event.ports && event.ports[0];
                var secret = frameSecrets.get(iframe);
                if (offered.answered || !given || !secret || data.secret !== secret) {
                    if (given) given.close();
                    break;
                }
                if (offered.channel) offered.channel.close();
                offered.channel = given;
                var holder = iframe;
                given.onmessage = function(message) {
                    // Only while it is the channel of the frame on screen.
                    if (holder !== iframe || frameState(holder).channel !== given) return;
                    var asked = message.data;
                    if (!asked || typeof asked !== 'object' || typeof asked.type !== 'string') return;
                    frameRequest(asked, given);
                };
                break;

            case 'leaving':
                // The page is going (pagehide): end its requests before the
                // next page in this window can hear their answers.
                frameLeft(iframe);
                break;

            case 'ready':
                // App is ready — fetch token and shell config, then send init.
                // `navigating` is NOT cleared here: completeTransition owns it,
                // and only runs once this frame is confirmed to be the one the
                // navigation created.
                // The app the REQUESTING frame was created for, not whatever
                // the top URL now says. A cross-app navigation moves the top
                // URL (handleNavigateExternal, popstate) and only replaces the
                // frame once its token fetch resolves, so between the two the
                // old app's frame is still mounted under the new app's URL - and
                // a 'ready' sent in that window used to mint the NEW app's token
                // and post it straight back to the OLD app. The dispatcher has
                // already established that `iframe` is the sender.
                // No fallback to the top URL: an unstamped frame must fail to
                // get a token rather than quietly get someone else's.
                var asker = iframe;
                var state = frameState(asker);
                // A page whose own path names another app came by a redirect
                // or a navigation the shell did not make, as surely as a second
                // 'ready' did. Older bundles send no path.
                // The path is read as a navigation's target is: one that is
                // not a path on this origin, or begins with an empty segment
                // ('//feeds/' named the root app's ''), is elsewhere too.
                var appName = frameApp(asker);
                var reported = typeof data.path === 'string' ? sameOriginTarget(stripShell(data.path)) : undefined;
                var elsewhere = reported === null || (reported !== undefined && reported.app !== appName);
                // A second 'ready' is a page that moved; a first naming
                // another app's path came by a redirect, navigation or not,
                // and frameUnproven loads it in place of the address that
                // redirected, rather than over it. Only a first naming no
                // path here goes back to where the shell had it.
                if (state.answered || (reported === null && !navigating)) {
                    frameStray(data);
                    break;
                }
                var channel = state.channel;
                if (elsewhere || !channel) {
                    frameUnproven(asker, data);
                    break;
                }
                state.answered = true;
                // An unstamped frame is answered with nothing.
                if (appName === null) break;
                var page = state.page;
                // Pin the iframe that asked: `iframe` is reassigned by a
                // navigation, and fetchToken also sets currentAppEntity, which
                // a granted permission is recorded against.
                var requester = event.source;
                Promise.all([readyToken(state.token || fetchToken(appName, frameAddress(asker)), appName, asker), shellConfigReady]).then(function(results) {
                    if (!iframe || iframe.contentWindow !== requester) return; // navigated away: this token is not theirs
                    if (frameState(asker).page !== page) return; // the page that asked has gone; the window now holds another
                    var tokenData = results[0];
                    var sc = shellConfig || {};
                    if (!currentLocale && sc.locale) currentLocale = sc.locale;
                    if (!currentLanguage && sc.language) {
                        currentLanguage = sc.language;
                        currentDirection = direction_valid(sc.direction) ? sc.direction : null;
                    }
                    var theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
                    var initMsg = {
                        type: 'init',
                        token: tokenData.token || '',
                        // The short-lived, read-only token the app puts in image
                        // and attachment URLs, where the app token would sit for
                        // a year in anything that keeps a URL. Refreshed on the
                        // same timer as the app token below.
                        asset: tokenData.asset || '',
                        theme: theme,
                        inShell: true,
                        // The fetch bridge: an app frame sends its requests
                        // through this page (handleFetch).
                        fetch: true,
                        // and hears a carried download's bytes as they come
                        // (fetch.progress), when it asks.
                        progress: true,
                        // and may send them on a channel of the page's own
                        // (fetch.port), whose answers no later page hears.
                        port: true,
                        // Takes what moves its chrome on the page's own
                        // channel (frameChrome).
                        chrome: true,
                        sidebarOpen: sidebarOpen,
                        sidebarWidth: sidebarWidth,
                        // The domain route serving this frame's own address,
                        // as its mint answers it; a core that does not
                        // answers no key, and the shell page's own stands.
                        domain: (tokenData && Object.prototype.hasOwnProperty.call(tokenData, 'domain'))
                            ? (tokenData.domain || null) : (sc.domain || null),
                        locale: currentLocale || null,
                        language: currentLanguage || null,
                        // The direction core says the language is written
                        // in; null from an older core, when the page judges.
                        direction: currentLanguage ? currentDirection : null,
                        // Who is signed in, so the page need not ask
                        // /_/identity: the id and name its own token already
                        // reads there, and nothing more. From the frame's own
                        // mint, so a rename or another sign-in since the shell
                        // page loaded is not lost.
                        identity: identityFrom(tokenData.identity)
                        // No restore-banner state here: the re-link list names
                        // e-mail addresses, and only the app that renders the
                        // banner may ask (a.user.restore(), under its grant).
                    };
                    if (currentColorTheme) initMsg.colorTheme = currentColorTheme;
                    postInit(initMsg, channel);
                    state.ready = true;
                    postUnread();
                    scheduleTokenRefresh(appName);
                    completeTransition();
                }).catch(function(error) {
                    if (!iframe || iframe.contentWindow !== requester) return; // same rule on the failure path
                    if (frameState(asker).page !== page) return;
                    var theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
                    var initMsg = {
                        type: 'init',
                        token: '',
                        theme: theme,
                        inShell: true,
                        // The fetch bridge: an app frame sends its requests
                        // through this page (handleFetch).
                        fetch: true,
                        // and hears a carried download's bytes as they come
                        // (fetch.progress), when it asks.
                        progress: true,
                        // and may send them on a channel of the page's own
                        // (fetch.port), whose answers no later page hears.
                        port: true,
                        chrome: true,
                        sidebarOpen: sidebarOpen,
                        sidebarWidth: sidebarWidth,
                        domain: null,
                        locale: currentLocale || null,
                        language: currentLanguage || null,
                        direction: currentLanguage ? currentDirection : null
                    };
                    if (currentColorTheme) initMsg.colorTheme = currentColorTheme;
                    postInit(initMsg, channel);
                    state.ready = true;
                    // Not signed out but not reached: the token follows as a
                    // refresh once the server answers.
                    if (!tokenRefused(error)) scheduleTokenRefresh(appName, TOKEN_RETRY_MS);
                    completeTransition();
                });
                break;

            case 'fetch':
                handleFetch(data, iframe);
                break;

            case 'fetch.abort':
                handleFetchAbort(data, event.source);
                break;

            case 'fetch.port':
                fetchPort(event.ports && event.ports[0], iframe);
                break;
        }
    });

    // --- Theme sync ---
    // Forward the top window's appearance and colour theme to the frame. A
    // theme is applied one property at a time, so one change arrives here as
    // dozens of records, and the frame re-renders the whole app for every
    // message: it is told once per batch, and only of a value it does not
    // already hold.
    var observer = new MutationObserver(function(mutations) {
        var appearance = false;
        var colors = false;
        mutations.forEach(function(mutation) {
            if (mutation.attributeName === 'class') appearance = true;
            if (mutation.attributeName === 'style') colors = true;
        });
        if (appearance) postAppearance();
        if (colors) postColorTheme();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });

    // --- Initial load progress ---
    // The first frame was made before the token and frame state existed.
    frameMint(iframe);
    if (bootLoader) startBootLoader();
    else showProgress();
    armReadyTimeout();

    // --- Service worker registration ---
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').catch(function() {});
    }
})();
