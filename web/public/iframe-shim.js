// Copyright © 2026 Mochisoft OÜ
// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of Mochi, licensed under the GNU AGPL v3 with the
// Mochi Application Interface Exception - see license.txt and license-exception.md.

// Mochi iframe shim, injected into app HTML in sandboxed iframes: in-memory
// stand-ins for cookies, localStorage and sessionStorage so libraries do not
// throw. Runs before any app code; keep it compact.

// The page's own channel to the shell, offered with the secret the shell put
// in the address it asked for (_frame): the shell sends this page its token
// on it alone (shell.js, 'frame'), and a page the frame holds after it has no
// way into it. What comes on it is heard as the shell's own messages.
(function () {
  try {
    var address = new URL(location.href);
    // The last: the shell puts its own after whatever the address held.
    var secret = address.searchParams.getAll('_frame').pop();
    if (!secret || window.parent === window) return;
    var origin = address.origin;
    var channel = new MessageChannel();
    channel.port1.onmessage = function (event) {
      var data = event.data;
      if (!data || typeof data !== 'object') return;
      // The shell as its source, set on the event rather than given to the
      // constructor: Firefox refuses a cross-origin window there, and the
      // page, of any build, takes a shell message by its source.
      var relayed = new MessageEvent('message', { data: data, origin: origin });
      Object.defineProperty(relayed, 'source', { value: window.parent });
      window.dispatchEvent(relayed);
    };
    // The page asks on it what it may ask nowhere else: the app's storage,
    // the clipboard, downloads, passkeys, the microphone, the camera, grants
    // and push (lib/web's shellRequest).
    Object.defineProperty(window, '__mochi_send', {
      configurable: true,
      value: function (message, transfer) {
        channel.port1.postMessage(message, transfer || []);
      }
    });
    window.parent.postMessage({ type: 'frame', secret: secret }, origin, [channel.port2]);
  } catch (e) {}
})();

(function () {
  var p = function () { this._d = {}; };
  p.prototype = {
    getItem: function (k) { return this._d.hasOwnProperty(k) ? this._d[k] : null; },
    setItem: function (k, v) { this._d[k] = String(v); },
    removeItem: function (k) { delete this._d[k]; },
    clear: function () { this._d = {}; },
    key: function (i) { return Object.keys(this._d)[i] || null; },
    get length() { return Object.keys(this._d).length; }
  };
  try { window.localStorage; } catch (e) {
    Object.defineProperty(window, 'localStorage', { value: new p(), configurable: true });
  }
  try { window.sessionStorage; } catch (e) {
    Object.defineProperty(window, 'sessionStorage', { value: new p(), configurable: true });
  }
  try { document.cookie; } catch (e) {
    var c = '';
    Object.defineProperty(document, 'cookie', {
      get: function () { return c; },
      set: function (v) {
        var parts = String(v).split(';');
        var kv = parts[0].split('=');
        if (kv.length >= 2) {
          var key = kv[0].trim();
          var val = kv.slice(1).join('=').trim();
          var pairs = c ? c.split('; ') : [];
          var found = false;
          for (var i = 0; i < pairs.length; i++) {
            if (pairs[i].split('=')[0] === key) {
              pairs[i] = key + '=' + val;
              found = true;
              break;
            }
          }
          if (!found) pairs.push(key + '=' + val);
          c = pairs.join('; ');
        }
      },
      configurable: true
    });
  }
})();
