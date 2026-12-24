/*!
 * Keepbox extension SDK, version 1 (CLOUD-55, ADR-0039). AGPL-3.0-or-later.
 *
 *   <script src="https://YOUR-Keepbox/extensions/sdk/v1.js"></script>
 *   (A bundled copy: <script src="sdk.js" data-host="https://YOUR-Keepbox">.)
 *   const ctx = await cloud.ready();          // items, user, theme…
 *   const res = await cloud.api('/files/' + ctx.items[0].id + '/content');
 *
 * Version 1 is stable: methods and context fields are only ever added.
 */
/* global window, document, console, Headers, fetch, URL */
(function () {
  'use strict';
  if (window.cloud) return;
  if (window.parent === window) {
    console.warn('[cloud] This page runs inside Keepbox; open it from Keepbox instead.');
  }

  // Keepbox's origin, fixed before any message arrives: `data-host` on the script
  // tag, else where this script was loaded from (Keepbox's own copy). A copy
  // bundled with the extension takes the parent's origin from the browser
  // (location.ancestorOrigins), or, where that's missing (Firefox), from the
  // first message from the parent. Messages from any other origin, such as a
  // site that frames the extension, are ignored, and nothing is posted to it.
  var hostOrigin = null;
  var pinned = false;
  try {
    var script = document.currentScript;
    var host = script && script.getAttribute('data-host');
    var src = script && script.src ? new URL(script.src, window.location.href).origin : null;
    if (host) hostOrigin = new URL(host, window.location.href).origin;
    else if (src && src !== window.location.origin) hostOrigin = src;
    else if (window.location.ancestorOrigins && window.location.ancestorOrigins.length)
      hostOrigin = window.location.ancestorOrigins[0];
    // Browsers report "null" for an origin they hide (Firefox does under a
    // no-referrer policy); that can't be posted to, so learn it from the first message.
    if (hostOrigin !== null && !/^https?:\/\/[^/]+$/.test(hostOrigin)) hostOrigin = null;
    pinned = hostOrigin !== null;
  } catch {
    /* leave it to the first message */
  }
  var nextId = 1;
  var pending = {};
  var context = null;
  var waiting = [];
  var token = null;

  function post(message) {
    // The first "ready" may go out before the origin is known; it carries nothing
    // secret. After that, only Keepbox's origin may read them.
    window.parent.postMessage(Object.assign({ cloud: 1 }, message), hostOrigin || '*');
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var m = event.data;
    if (!m || m.cloud !== 1) return;
    if (!pinned) {
      hostOrigin = event.origin;
      pinned = true;
    } else if (event.origin !== hostOrigin) return;
    if (m.type === 'context') {
      context = m.context;
      document.documentElement.dataset.cloudTheme = context.theme;
      waiting.splice(0).forEach(function (resolve) {
        resolve(context);
      });
    } else if (m.type === 'response' && pending[m.id]) {
      var p = pending[m.id];
      delete pending[m.id];
      if (m.error) p.reject(new Error(m.error));
      else p.resolve(m.result);
    }
  });

  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      post({ type: 'request', id: id, method: method, params: params });
    });
  }

  var cloud = {
    version: 1,
    /** Resolves with the context once Keepbox has sent it. */
    ready: function () {
      if (context) return Promise.resolve(context);
      return new Promise(function (resolve) {
        waiting.push(resolve);
      });
    },
    /**
     * An access token for the person (shown their approval the first time).
     * Cached until a minute before it expires.
     */
    getToken: function (force) {
      if (!force && token && Date.parse(token.expiresAt) - Date.now() > 60000) {
        return Promise.resolve(token.accessToken);
      }
      return request('getToken').then(function (t) {
        token = t;
        return t.accessToken;
      });
    },
    /** fetch() against the Keepbox API (`path` like "/files/…"), with the token. Retries once on 401. */
    api: function (path, init) {
      init = init || {};
      return cloud.ready().then(function (ctx) {
        var call = function (force) {
          return cloud.getToken(force).then(function (accessToken) {
            var headers = new Headers(init.headers || {});
            headers.set('authorization', 'Bearer ' + accessToken);
            return fetch(
              ctx.apiBaseUrl + path,
              Object.assign({}, init, { headers: headers, credentials: 'omit' }),
            );
          });
        };
        return call(false).then(function (res) {
          return res.status === 401 ? call(true) : res;
        });
      });
    },
    /** Closes this view (file handlers and item actions). */
    close: function () {
      return request('close');
    },
    /** Shows a short message in Keepbox. */
    toast: function (message) {
      return request('toast', { message: String(message) });
    },
    /** Asks Keepbox to reload the folder (after you changed files). */
    refresh: function () {
      return request('refresh');
    },
  };
  window.cloud = cloud;
  post({ type: 'ready' });
})();
