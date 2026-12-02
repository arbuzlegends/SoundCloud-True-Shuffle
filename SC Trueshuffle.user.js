// ==UserScript==
// @name         SoundCloud True Shuffle
// @namespace    soundcloud-true-shuffle
// @version      7.0.0
// @description  Full-collection Fisher-Yates shuffle wired directly into SoundCloud's native player and queue.
// @match        https://soundcloud.com/*
// @license      MIT
// @grant        unsafeWindow
// @sandbox      raw
// @run-at       document-start
// ==/UserScript==

(function () {
'use strict';

const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
const LAST_GOOD_CLIENT_ID_KEY = 'tss_last_good_client_id';
const MAX_USER_COLLECTION_PAGES = 150;
const MAX_TRACK_BATCH_SIZE = 50;

// Accessing localStorage itself can throw in restricted browser contexts.
const safeStorage = {
  getItem(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  },
  setItem(key, value) {
    try { localStorage.setItem(key, value); return true; } catch (_) { return false; }
  },
  removeItem(key) {
    try { localStorage.removeItem(key); return true; } catch (_) { return false; }
  },
};

const state = {
  shuffleActive: false,
  _collectionEpoch: 0,
  _collectionRequest: null,
  _routeEpoch: 0,
  _clientId: '',
  _observedClientId: '',
  _clientIdObserverInstalled: false,
  _liveSyncBundleUrls: [],
  _lastBundleHtmlRefreshAt: 0,
  _liveSyncUserIds: new Map(),
  _jsonHydrationCache: null,
  _webpackRequire: null,
  _scInternals: null,
  _scInternalsCheckedAt: 0,
  _pmHooked: null,
  _pmHookTimer: null,
  _internalPlayManagerDepth: 0,
  _bypassNativeShuffleSetup: 0,
  _navTrackingInstalled: false,
  session: null,
};

const wait = ms => new Promise(r => setTimeout(r, ms));

// Bound the complete operation, including response bodies and browser promises.
// Aborting an old session must settle even if the underlying API ignores abort.
function withDeadline(operation, timeoutMs = 10000, signal = null) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    let timer;
    const finish = (ok, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (ok) resolve(value);
      else reject(value);
    };
    const onAbort = () => {
      const error = signal.reason || new DOMException('Operation cancelled', 'AbortError');
      finish(false, error);
      controller.abort(error);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      const error = new DOMException('Operation timed out', 'TimeoutError');
      finish(false, error);
      controller.abort(error);
    }, timeoutMs);
    try {
      Promise.resolve(operation(controller.signal)).then(
        value => finish(true, value),
        error => finish(false, error),
      );
    } catch (error) {
      finish(false, error);
    }
  });
}

async function fetchSoundCloudResource(url, format = 'json', options = {}) {
  const { signal, timeoutMs = 10000, credentials = 'omit', ...requestOptions } = options;
  return withDeadline(async requestSignal => {
    const response = await fetch(url, { credentials, ...requestOptions, signal: requestSignal });
    const data = response.ok ? await response[format]() : null;
    return { ok: response.ok, status: response.status, data };
  }, timeoutMs, signal);
}

function fisherYates(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function soundCloudInteger(value, minimum = 0) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value.trim()))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= minimum ? number : null;
}

function soundCloudHref(href) {
  if (typeof href !== 'string' || !href.trim()) return null;
  try {
    const url = new URL(href, 'https://soundcloud.com/');
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch (_) { return null; }
}

function normalizeTrackUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const origin = typeof location !== 'undefined' && location?.origin ? location.origin : 'https://soundcloud.com';
    const parsed = new URL(url, origin);
    return /^https?:$/.test(parsed.protocol)
      ? `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '').toLowerCase()
      : '';
  } catch (_) { return ''; }
}

function soundCloudTrackMatches(meta, track) {
  if (!meta || !track) return false;
  if (track === meta) return true;
  const expectedId = soundCloudInteger(meta.soundcloudId ?? meta.id, 1);
  const actualId = soundCloudInteger(track.id ?? track.soundcloudId, 1);
  if (expectedId !== null && actualId !== null) return expectedId === actualId;
  const expectedUrl = normalizeTrackUrl(meta.link || meta.permalink_url || meta.permalinkUrl).replace(/\/s-[a-z0-9_-]+$/i, '');
  const actualUrl = normalizeTrackUrl(track.permalink_url || track.permalinkUrl || track.link).replace(/\/s-[a-z0-9_-]+$/i, '');
  return Boolean(expectedUrl && actualUrl === expectedUrl);
}

function extractSoundCloudSecretToken(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const parsed = new URL(url, 'https://soundcloud.com');
    const fromQuery = String(parsed.searchParams.get('secret_token') || '').trim();
    if (/^s-[A-Za-z0-9_-]+$/i.test(fromQuery)) return fromQuery;
    const parts = parsed.pathname.split('/').filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (/^s-[A-Za-z0-9_-]+$/i.test(parts[i])) return parts[i];
    }
  } catch (_) {}
  const match = url.match(/\/(s-[A-Za-z0-9_-]+)(?:[/?#]|$)/i);
  return match ? match[1] : '';
}

const playlistBase = url => String(url || '').split(/[?#]/)[0].replace(/\/+$/, '');

function soundCloudPathParts(url) {
  try {
    const parsed = new URL(String(url || ''), 'https://soundcloud.com');
    if (!/^(?:www\.|m\.)?soundcloud\.com$/i.test(parsed.hostname)) return null;
    return parsed.pathname.split('/').filter(Boolean);
  } catch (_) {
    return null;
  }
}

function isSoundCloudPage(url) {
  return soundCloudPathParts(url) !== null;
}

function isLikedTracksPage(url = location.href) {
  const parts = soundCloudPathParts(url);
  return Boolean(parts && parts.length === 2 && parts[1].toLowerCase() === 'likes');
}

function isPlaylistPage(url = location.href) {
  const parts = soundCloudPathParts(url);
  return Boolean(parts && parts.length >= 3 && parts[1].toLowerCase() === 'sets' && Boolean(parts[2]));
}

function isCollectionPage(url = location.href) {
  const parts = soundCloudPathParts(url);
  if (!parts) return false;
  if (parts.length >= 3 && parts[1].toLowerCase() === 'sets' && Boolean(parts[2])) return true;
  return parts.length === 2 && ['likes', 'tracks', 'reposts'].includes(parts[1].toLowerCase());
}

function isSoundCloudTrackUrl(url) {
  const parts = soundCloudPathParts(url);
  if (!parts || parts.length < 2) return false;
  const reservedFirst = new Set([
    'you', 'stream', 'feed', 'discover', 'search', 'charts', 'pages',
    'settings', 'messages', 'notifications', 'upload', 'terms-of-use', 'people',
  ]);
  const reservedSecond = new Set([
    'sets', 'likes', 'tracks', 'reposts', 'albums', 'playlists',
    'followers', 'following', 'comments', 'recommended', 'spotlight',
  ]);
  return !reservedFirst.has(parts[0].toLowerCase()) && !reservedSecond.has(parts[1].toLowerCase());
}

function rememberSoundCloudClientId(candidate, fromLiveObserver = false) {
  const id = typeof candidate === 'string' ? candidate.trim() : '';
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return '';
  state._clientId = id;
  if (fromLiveObserver) state._observedClientId = id;
  if (id.length >= 16) safeStorage.setItem(LAST_GOOD_CLIENT_ID_KEY, id);
  return id;
}

function forgetSoundCloudClientId(rejectedId) {
  const id = typeof rejectedId === 'string' ? rejectedId.trim() : '';
  if (!id) return;
  if (state._clientId === id) state._clientId = '';
  if (state._observedClientId === id) state._observedClientId = '';
  if (safeStorage.getItem(LAST_GOOD_CLIENT_ID_KEY) === id) {
    safeStorage.removeItem(LAST_GOOD_CLIENT_ID_KEY);
  }
}

// Passively observe public SoundCloud API client_id tokens across both URL query
// parameters and X-Client-Id headers without ever reading Authorization/OAuth/cookies.
function installSoundCloudClientIdObserver(targetWindow = null) {
  if (!targetWindow && state._clientIdObserverInstalled) return;
  if (!targetWindow) state._clientIdObserverInstalled = true;

  const inspectApiEndpoint = rawUrl => {
    if (!rawUrl) return null;
    try {
      const base = typeof location !== 'undefined' && location?.href ? location.href : 'https://soundcloud.com/';
      const parsed = new URL(String(rawUrl), base);
      if (!/^https?:$/.test(parsed.protocol)) return null;
      if (parsed.hostname !== 'api-v2.soundcloud.com' && parsed.hostname !== 'api.soundcloud.com') return null;
      const queryId = parsed.searchParams.get('client_id');
      if (queryId && /^[A-Za-z0-9_-]{8,64}$/.test(queryId)) {
        rememberSoundCloudClientId(queryId, true);
      }
      return parsed;
    } catch (_) {
      return null;
    }
  };

  const inspectClientIdHeaderBag = headers => {
    if (!headers) return;
    try {
      if (typeof headers.get === 'function') {
        const val = headers.get('X-Client-Id') || headers.get('x-client-id');
        if (val) rememberSoundCloudClientId(val, true);
        return;
      }
      if (Array.isArray(headers)) {
        for (const pair of headers) {
          if (Array.isArray(pair) && String(pair[0] || '').toLowerCase() === 'x-client-id') {
            rememberSoundCloudClientId(pair[1], true);
          }
        }
        return;
      }
      if (typeof headers === 'object') {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === 'x-client-id') {
            rememberSoundCloudClientId(headers[key], true);
          }
        }
      }
    } catch (_) {}
  };

  try {
    const host = targetWindow
      || (typeof pageWindow !== 'undefined' ? pageWindow : (typeof window !== 'undefined' ? window : null));
    const realm = host?.wrappedJSObject || host;
    if (!realm) return;
    const canExport = !targetWindow && typeof exportFunction === 'function';
    const sameRealm = Boolean(targetWindow) || (typeof window !== 'undefined' && (
      realm === window || (
        typeof window.XMLHttpRequest === 'function'
        && realm?.XMLHttpRequest === window.XMLHttpRequest
      )
    ));
    if (!canExport && !sameRealm) return;
    const exportCallback = callback => canExport ? exportFunction(callback, realm) : callback;

    const fetchDesc = Object.getOwnPropertyDescriptor(realm, 'fetch');
    if (typeof fetchDesc?.value === 'function' && !fetchDesc.value._tssClientIdObserved) {
      const originalFetch = fetchDesc.value;
      const wrappedFetch = exportCallback(function (input, init) {
        try {
          const urlStr = typeof input === 'string'
            ? input
            : (input && typeof input === 'object' && 'url' in input ? input.url : String(input || ''));
          const apiUrl = inspectApiEndpoint(urlStr);
          if (apiUrl) {
            if (init && typeof init === 'object' && init.headers) inspectClientIdHeaderBag(init.headers);
            if (input && typeof input === 'object' && input.headers) inspectClientIdHeaderBag(input.headers);
          }
        } catch (_) {}
        return Reflect.apply(originalFetch, this, arguments);
      });
      try { wrappedFetch._tssClientIdObserved = true; } catch (_) {}
      Object.defineProperty(realm, 'fetch', { ...fetchDesc, value: wrappedFetch });
    }

    const xhrProto = realm.XMLHttpRequest?.prototype;
    const openDesc = xhrProto && Object.getOwnPropertyDescriptor(xhrProto, 'open');
    const setHeaderDesc = xhrProto && Object.getOwnPropertyDescriptor(xhrProto, 'setRequestHeader');
    if (typeof openDesc?.value === 'function' && typeof setHeaderDesc?.value === 'function'
        && !openDesc.value._tssClientIdObserved) {
      const originalOpen = openDesc.value;
      const originalSetHeader = setHeaderDesc.value;
      const apiXhrs = typeof WeakSet === 'function' ? new WeakSet() : null;
      const wrappedOpen = exportCallback(function (_method, url) {
        try {
          const apiUrl = inspectApiEndpoint(url);
          if (apiXhrs && this && typeof this === 'object') {
            if (apiUrl) apiXhrs.add(this);
            else apiXhrs.delete(this);
          }
        } catch (_) {}
        return Reflect.apply(originalOpen, this, arguments);
      });
      const wrappedSetHeader = exportCallback(function (name, value) {
        try {
          if (apiXhrs?.has(this) && String(name || '').toLowerCase() === 'x-client-id') {
            rememberSoundCloudClientId(value, true);
          }
        } catch (_) {}
        return Reflect.apply(originalSetHeader, this, arguments);
      });
      try { wrappedOpen._tssClientIdObserved = true; } catch (_) {}
      Object.defineProperty(xhrProto, 'open', { ...openDesc, value: wrappedOpen });
      Object.defineProperty(xhrProto, 'setRequestHeader', { ...setHeaderDesc, value: wrappedSetHeader });
    }
  } catch (_) {}
}

function discoverSoundCloudClientId(excluded = new Set()) {
  const usable = id => id && !excluded.has(id);
  if (usable(state._clientId)) return state._clientId;
  if (usable(state._observedClientId)) {
    state._clientId = state._observedClientId;
    return state._clientId;
  }
  try {
    const entries = typeof performance?.getEntriesByType === 'function'
      ? performance.getEntriesByType('resource')
      : [];
    for (let i = entries.length - 1; i >= 0; i--) {
      try {
        const url = new URL(entries[i].name);
        if (!/^https?:$/.test(url.protocol) || !['api-v2.soundcloud.com', 'api.soundcloud.com'].includes(url.hostname)) continue;
        const id = url.searchParams.get('client_id');
        if (id && /^[A-Za-z0-9_-]+$/.test(id) && usable(id)) {
          rememberSoundCloudClientId(id, false);
          return id;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return '';
}

function rememberLiveSoundCloudBundleUrlsFromHtml(html) {
  if (typeof html !== 'string' || !html) return;
  const freshUrls = [];
  const scriptSrcRe = /<script\b[^>]*\bsrc=[\x22\x27](https?:\/\/(?:[a-z0-9-]+\.)?sndcdn\.com\/[^\x22\x27\s>]+\.js(?:\?[^\x22\x27\s>]*)?)[\x22\x27]/gi;
  let match;
  while ((match = scriptSrcRe.exec(html)) && freshUrls.length < 24) {
    if (!freshUrls.includes(match[1])) freshUrls.push(match[1]);
  }
  if (!freshUrls.length) return;
  const combined = [...freshUrls];
  for (const prev of Array.isArray(state._liveSyncBundleUrls) ? state._liveSyncBundleUrls : []) {
    if (combined.length >= 24) break;
    if (prev && !combined.includes(prev)) combined.push(prev);
  }
  state._liveSyncBundleUrls = combined;
}

async function discoverSoundCloudClientIdFromBundle(excluded = new Set(), options = {}) {
  if (options.signal?.aborted) throw new DOMException('Operation cancelled', 'AbortError');
  const existing = options.bundleOnly ? '' : discoverSoundCloudClientId(excluded);
  if (existing) return existing;

  const liveBundleUrls = [];
  const domBundleUrls = [];
  const seenSrc = new Set();
  const validBundleUrl = src => /^https?:\/\/(?:[a-z0-9-]+\.)?sndcdn\.com\/.+\.js(?:\?|#|$)/i.test(src);

  for (const raw of Array.isArray(state._liveSyncBundleUrls) ? state._liveSyncBundleUrls : []) {
    const src = String(raw || '');
    if (!src || seenSrc.has(src) || !validBundleUrl(src)) continue;
    seenSrc.add(src);
    liveBundleUrls.push(src);
  }
  for (const script of [...(typeof document !== 'undefined' && document?.scripts ? document.scripts : [])]) {
    const src = String(script?.src || '');
    if (!src || seenSrc.has(src) || !validBundleUrl(src)) continue;
    seenSrc.add(src);
    domBundleUrls.push(src);
  }

  const highSignalRe = /(?:^|[\/._-])(?:config|env|app|main|index|client|bootstrap|vendor|runtime)(?:[\/._-]|$)/i;
  const orderBundleUrls = urls => [
    ...urls.filter(src => highSignalRe.test(src)),
    ...urls.filter(src => !highSignalRe.test(src)),
  ];
  const prioritized = [
    ...orderBundleUrls(liveBundleUrls),
    ...orderBundleUrls([...domBundleUrls].reverse()),
  ].slice(0, 24);

  const bundlePatterns = [
    /(?:client_id|clientId)[\x22\x27]?\s*[:=]\s*[\x22\x27]([A-Za-z0-9_-]{20,64})[\x22\x27]/g,
    /[\x22\x27]x-client-id[\x22\x27]\s*[,:]\s*[\x22\x27]([A-Za-z0-9_-]{20,64})[\x22\x27]/gi,
    /[?&]client_id=([A-Za-z0-9_-]{20,64})(?:[&\x22\x27\x60\s]|$)/g,
  ];

  const scanBundleUrls = async urls => {
    for (const src of urls) {
      try {
        const response = await fetchSoundCloudResource(src, 'text', { signal: options.signal });
        if (options.signal?.aborted) throw new DOMException('Operation cancelled', 'AbortError');
        const text = String(response.data || '');
        for (const pattern of bundlePatterns) {
          const matches = text.matchAll(pattern);
          const match = [...matches].find(candidate => !excluded.has(candidate[1]));
          if (match) {
            return rememberSoundCloudClientId(match[1], false);
          }
        }
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
      }
    }
    return '';
  };

  const discovered = await scanBundleUrls(prioritized);
  if (discovered) return discovered;

  if (options.allowHtmlRefresh && excluded.size > 0 && (domBundleUrls.length > 0 || liveBundleUrls.length > 0)) {
    const refreshNow = Date.now();
    if (refreshNow - (Number(state._lastBundleHtmlRefreshAt) || 0) >= 60_000) {
      state._lastBundleHtmlRefreshAt = refreshNow;
      try {
        const refreshUrl = new URL('https://soundcloud.com/discover');
        refreshUrl.searchParams.set('_tss_bundle_sync', String(refreshNow));
        const htmlRes = await fetchSoundCloudResource(refreshUrl, 'text', {
          signal: options.signal,
          cache: 'no-store',
          credentials: 'omit',
          headers: { Accept: 'text/html' },
        });
        if (options.signal?.aborted) throw new DOMException('Operation cancelled', 'AbortError');
        if (htmlRes?.ok && typeof htmlRes.data === 'string') {
          rememberLiveSoundCloudBundleUrlsFromHtml(htmlRes.data);
          const unseenFresh = orderBundleUrls(
            (state._liveSyncBundleUrls || []).filter(src => !seenSrc.has(src)),
          ).slice(0, 12);
          const refreshedId = await scanBundleUrls(unseenFresh);
          if (refreshedId) return refreshedId;
        }
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
      }
    }
  }

  const persisted = String(safeStorage.getItem(LAST_GOOD_CLIENT_ID_KEY) || '').trim();
  if (/^[A-Za-z0-9_-]{16,64}$/.test(persisted) && !excluded.has(persisted)) {
    state._clientId = persisted;
    return persisted;
  }
  return '';
}

function readSoundCloudOAuthToken() {
  try {
    const rawCookie = typeof document?.cookie === 'string' ? document.cookie : '';
    const match = rawCookie.match(/(?:^|;\s*)oauth_token=([^;]+)/);
    return match ? decodeURIComponent(match[1].trim()) : '';
  } catch (_) {
    return '';
  }
}

// Sign-out-safe SoundCloud API v2 JSON helper: uses optional OAuth token with
// credentials: 'omit' when signed in, and transparently retries unauthenticated
// if an expired/signed-out oauth_token cookie returns 401/403.
async function fetchSoundCloudApiJson(url, options = {}) {
  const signal = options.signal || null;
  const oauthToken = options.allowOAuth !== false ? readSoundCloudOAuthToken() : '';
  if (oauthToken) {
    const authed = await fetchSoundCloudResource(url, 'json', {
      signal,
      credentials: 'omit',
      headers: { Authorization: `OAuth ${oauthToken}` },
    });
    if (signal?.aborted) return authed;
    if (authed.status !== 401 && authed.status !== 403) return authed;
  }
  return fetchSoundCloudResource(url, 'json', { signal, credentials: 'omit' });
}

function soundCloudHydrationRoots() {
  const direct = pageWindow?.__sc_hydration;
  if (Array.isArray(direct)) return direct;
  if (typeof document === 'undefined' || typeof document?.querySelectorAll !== 'function') return null;
  const pageKey = typeof location !== 'undefined' ? String(location?.href || '').split(/[?#]/)[0] : '';
  if (state._jsonHydrationCache?.pageKey === pageKey) {
    return state._jsonHydrationCache.roots;
  }
  const roots = [];
  try {
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      const text = String(script.textContent || '').trim();
      if (!text || text.length > 8_000_000) continue;
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) roots.push(...parsed);
        else if (parsed && typeof parsed === 'object') roots.push(parsed);
      } catch (_) {}
    }
  } catch (_) {}
  const resolved = roots.length ? roots : null;
  state._jsonHydrationCache = { pageKey, roots: resolved };
  return resolved;
}

function hydrationUserIdForSlug(slug) {
  const roots = soundCloudHydrationRoots();
  if (!Array.isArray(roots) || !slug) return null;
  const wantedUrl = normalizeTrackUrl(`https://soundcloud.com/${slug}`);
  for (const entry of roots) {
    const data = entry?.data || entry;
    if (!data || typeof data !== 'object') continue;
    if (entry?.hydratable !== 'user' && data.kind !== 'user') continue;
    const candidateUrl = normalizeTrackUrl(
      data.permalink_url || data.permalinkUrl || (data.permalink ? `https://soundcloud.com/${data.permalink}` : ''),
    );
    const id = soundCloudInteger(data.id, 1);
    if (id !== null && candidateUrl === wantedUrl) return id;
  }
  return null;
}

function playlistSnapshotFromHtml(html, sourcePage = '') {
  const rawHtml = String(html || '');
  const match = rawHtml.match(/window\.__sc_hydration\s*=\s*(\[[\s\S]*?\])\s*;\s*<\/script\s*>/);
  let entries = null;
  try {
    if (match) {
      const hydration = JSON.parse(match[1]);
      if (!Array.isArray(hydration)) return null;
      entries = hydration.filter(item => item?.hydratable === 'playlist' && item?.data?.kind === 'playlist');
    } else {
      const jsonScripts = rawHtml.matchAll(/<script\b[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script\s*>/gi);
      const found = [];
      for (const scriptMatch of jsonScripts) {
        const body = String(scriptMatch[1] || '').trim();
        if (!body || body.length > 8_000_000) continue;
        let root;
        try { root = JSON.parse(body); } catch (_) { continue; }
        const seen = typeof WeakSet === 'function' ? new WeakSet() : null;
        const stack = [root];
        let visited = 0;
        while (stack.length && visited < 20000) {
          const node = stack.pop();
          if (!node || typeof node !== 'object') continue;
          if (seen) {
            if (seen.has(node)) continue;
            seen.add(node);
          }
          visited++;
          if (node.hydratable === 'playlist' && node.data?.kind === 'playlist' && Array.isArray(node.data?.tracks)) {
            found.push(node);
            continue;
          }
          if (node.kind === 'playlist' && Array.isArray(node.tracks)) {
            found.push({ hydratable: 'playlist', data: node });
            continue;
          }
          const values = Array.isArray(node) ? node : Object.values(node);
          for (let i = values.length - 1; i >= 0; i--) {
            if (values[i] && typeof values[i] === 'object') stack.push(values[i]);
          }
        }
      }
      if (!found.length) return null;
      entries = found;
    }

    const wanted = normalizeTrackUrl(sourcePage);
    const wantedBase = wanted.replace(/\/s-[a-z0-9_-]+$/i, '');
    const matching = wanted ? entries.filter(item => {
      const candidate = normalizeTrackUrl(item.data.permalink_url || item.data.permalinkUrl);
      const candidateBase = candidate.replace(/\/s-[a-z0-9_-]+$/i, '');
      return Boolean(candidate && (candidate === wanted || candidateBase === wantedBase));
    }) : [];
    const entry = matching.length === 1 ? matching[0]
      : matching.length ? null
        : entries.length === 1 && (!wanted || !normalizeTrackUrl(entries[0].data.permalink_url || entries[0].data.permalinkUrl))
          ? entries[0]
          : null;
    if (!Array.isArray(entry?.data?.tracks)) return null;
    const rawTracks = entry.data.tracks;
    const tracks = rawTracks.filter(track => soundCloudInteger(track?.id, 1) !== null);
    const trackCount = soundCloudInteger(entry.data.track_count ?? entry.data.trackCount);
    if (!tracks.length && !(trackCount === 0 && rawTracks.length === 0)) return null;
    return {
      id: soundCloudInteger(entry.data.id, 1),
      permalinkUrl: entry.data.permalink_url || entry.data.permalinkUrl || sourcePage,
      secretToken: entry.data.secret_token || extractSoundCloudSecretToken(sourcePage) || '',
      trackCount,
      complete: trackCount !== null && rawTracks.length === tracks.length && tracks.length === trackCount,
      tracks,
    };
  } catch (_) {
    return null;
  }
}

async function fetchPlaylistByIdFromApi(playlistId, sourcePage = '', signal = null, secretTokenOverride = '') {
  const numericId = soundCloudInteger(playlistId, 1);
  if (numericId === null) return null;
  const secretToken = secretTokenOverride || extractSoundCloudSecretToken(sourcePage);
  const rejectedClients = new Set();
  let clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, { signal });
  for (let attempt = 0; attempt < 3 && clientId && !signal?.aborted; attempt++) {
    try {
      const endpoint = new URL(`https://api-v2.soundcloud.com/playlists/${numericId}`);
      endpoint.searchParams.set('representation', 'full');
      endpoint.searchParams.set('client_id', clientId);
      if (secretToken) endpoint.searchParams.set('secret_token', secretToken);
      const response = await fetchSoundCloudApiJson(endpoint, { signal });
      if (signal?.aborted) return null;
      if ((response.status === 401 || response.status === 403) && attempt < 2) {
        rejectedClients.add(clientId);
        forgetSoundCloudClientId(clientId);
        clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, {
          signal, bundleOnly: true, allowHtmlRefresh: true,
        });
        continue;
      }
      const data = response?.data;
      if (!response?.ok || !Array.isArray(data?.tracks)) return null;
      const tracks = data.tracks.filter(track => soundCloudInteger(track?.id, 1) !== null);
      const trackCount = soundCloudInteger(data.track_count ?? data.trackCount);
      return {
        id: numericId,
        permalinkUrl: data.permalink_url || sourcePage,
        secretToken: data.secret_token || secretToken || '',
        trackCount,
        complete: trackCount !== null ? tracks.length === trackCount : true,
        tracks,
      };
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      return null;
    }
  }
  return null;
}

async function fetchLivePlaylistSnapshotViaApi(sourcePage, signal = null) {
  if (!isPlaylistPage(sourcePage)) return null;
  const secretToken = extractSoundCloudSecretToken(sourcePage);
  const rejectedClients = new Set();
  let clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, { signal });
  if (!clientId || signal?.aborted) return null;
  const cleanUrl = playlistBase(sourcePage);
  for (let attempt = 0; attempt < 3 && clientId && !signal?.aborted; attempt++) {
    try {
      const endpoint = new URL('https://api-v2.soundcloud.com/resolve');
      endpoint.searchParams.set('url', cleanUrl);
      endpoint.searchParams.set('client_id', clientId);
      if (secretToken) endpoint.searchParams.set('secret_token', secretToken);
      const response = await fetchSoundCloudApiJson(endpoint, { signal });
      if (signal?.aborted) return null;
      if ((response.status === 401 || response.status === 403) && attempt < 2) {
        rejectedClients.add(clientId);
        forgetSoundCloudClientId(clientId);
        clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, {
          signal, bundleOnly: true, allowHtmlRefresh: true,
        });
        continue;
      }
      const data = response?.data;
      if (!response?.ok || data?.kind !== 'playlist' || !Array.isArray(data?.tracks)) return null;
      const rawTracks = data.tracks;
      const tracks = rawTracks.filter(track => soundCloudInteger(track?.id, 1) !== null);
      const trackCount = soundCloudInteger(data.track_count ?? data.trackCount);
      if (!tracks.length && !(trackCount === 0 && rawTracks.length === 0)) return null;
      return {
        id: soundCloudInteger(data.id, 1),
        permalinkUrl: data.permalink_url || sourcePage,
        secretToken: data.secret_token || secretToken || '',
        trackCount,
        complete: trackCount !== null && rawTracks.length === tracks.length && tracks.length === trackCount,
        tracks,
      };
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      return null;
    }
  }
  return null;
}

async function fetchLivePlaylistSnapshot(sourcePage, signal = null) {
  if (!isPlaylistPage(sourcePage)) return null;
  const apiSnapshot = await fetchLivePlaylistSnapshotViaApi(sourcePage, signal);
  if (signal?.aborted) return null;
  if (apiSnapshot?.tracks?.length) return apiSnapshot;

  try {
    const requestUrl = new URL(sourcePage);
    requestUrl.searchParams.set('_tss_sync', String(Date.now()));
    const response = await fetchSoundCloudResource(requestUrl, 'text', {
      signal,
      cache: 'no-store',
      credentials: 'omit',
      headers: { Accept: 'text/html' },
    });
    if (response.ok && typeof response.data === 'string') {
      rememberLiveSoundCloudBundleUrlsFromHtml(response.data);
      const htmlSnapshot = playlistSnapshotFromHtml(response.data, sourcePage);
      if (htmlSnapshot?.tracks?.length) return htmlSnapshot;
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
  }
  return apiSnapshot;
}

function rawTrackHasFullMetadata(track) {
  return Boolean(
    track
    && soundCloudInteger(track.id, 1) !== null
    && typeof track.title === 'string' && track.title.trim()
    && typeof track.permalink_url === 'string' && track.permalink_url.trim()
    && track.user && typeof track.user.username === 'string'
    && Array.isArray(track.media?.transcodings)
  );
}

function isRawTrackPlayable(track) {
  if (!track || typeof track !== 'object') return false;
  if (soundCloudInteger(track.id, 1) === null) return false;
  if (track.kind && track.kind !== 'track') return false;
  if (typeof track.permalink_url !== 'string' || !track.permalink_url.trim()) return false;
  if (typeof track.title !== 'string' || !track.title.trim()) return false;
  const access = String(track.access || '').toLowerCase();
  const policy = String(track.policy || '').toUpperCase();
  const stateStr = String(track.state || '').toLowerCase();
  if (access === 'blocked' || policy === 'BLOCK') return false;
  if (stateStr === 'processing' || stateStr === 'failed' || stateStr === 'unknown') return false;
  return true;
}

async function resolvePlaylistRawTracks(snapshot, sourcePage, signal = null) {
  if (!snapshot?.tracks?.length) return [];
  const orderedIds = [];
  const seenIds = new Set();
  const tracksById = new Map();
  const unresolvedIds = [];

  for (const track of snapshot.tracks) {
    const id = soundCloudInteger(track?.id, 1);
    if (id === null || seenIds.has(id)) continue;
    seenIds.add(id);
    orderedIds.push(id);
    tracksById.set(id, track);
    if (!rawTrackHasFullMetadata(track)) unresolvedIds.push(id);
  }

  if (unresolvedIds.length) {
    const secretToken = snapshot.secretToken || extractSoundCloudSecretToken(sourcePage);
    const playlistId = soundCloudInteger(snapshot.id, 1);
    const rejectedClients = new Set();
    let clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, { signal });

    for (let start = 0; start < unresolvedIds.length && clientId && !signal?.aborted; start += MAX_TRACK_BATCH_SIZE) {
      const ids = unresolvedIds.slice(start, start + MAX_TRACK_BATCH_SIZE);
      try {
        const endpoint = new URL('https://api-v2.soundcloud.com/tracks');
        endpoint.searchParams.set('ids', ids.join(','));
        endpoint.searchParams.set('client_id', clientId);
        if (playlistId !== null && secretToken) {
          endpoint.searchParams.set('playlistId', String(playlistId));
          endpoint.searchParams.set('playlistSecretToken', secretToken);
        }
        const response = await fetchSoundCloudApiJson(endpoint, { signal });
        if (signal?.aborted) break;
        if ((response.status === 401 || response.status === 403) && rejectedClients.size < 3) {
          rejectedClients.add(clientId);
          forgetSoundCloudClientId(clientId);
          clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, {
            signal, bundleOnly: true, allowHtmlRefresh: true,
          });
          start -= MAX_TRACK_BATCH_SIZE;
          continue;
        }
        if (response.ok && Array.isArray(response.data)) {
          for (const track of response.data) {
            const id = soundCloudInteger(track?.id, 1);
            if (id !== null && seenIds.has(id)) tracksById.set(id, track);
          }
        }
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
      }
    }

    const stillUnresolved = unresolvedIds.filter(id => !rawTrackHasFullMetadata(tracksById.get(id)));
    if (stillUnresolved.length && !signal?.aborted && playlistId !== null) {
      const fullPlaylist = await fetchPlaylistByIdFromApi(playlistId, sourcePage, signal, secretToken);
      if (fullPlaylist?.tracks?.length) {
        for (const track of fullPlaylist.tracks) {
          const id = soundCloudInteger(track?.id, 1);
          if (id !== null && seenIds.has(id) && rawTrackHasFullMetadata(track)) {
            tracksById.set(id, track);
          }
        }
      }
    }
  }

  const result = [];
  for (let i = 0; i < orderedIds.length; i++) {
    const track = tracksById.get(orderedIds[i]);
    if (track && isRawTrackPlayable(track)) {
      result.push({ ...track, _tssOriginalIndex: result.length });
    }
  }
  return result;
}

async function resolveCurrentSoundCloudUserSlug(sourcePage, signal = null) {
  const parts = soundCloudPathParts(sourcePage);
  if (!parts || parts.length !== 2) return null;
  const kind = parts[1].toLowerCase();
  if (!['likes', 'tracks', 'reposts'].includes(kind)) return null;
  let slug = parts[0];
  if (slug.toLowerCase() === 'you') {
    const reserved = new Set([
      'you', 'stream', 'discover', 'library', 'messages', 'notifications',
      'settings', 'upload', 'search', 'charts', 'pages', 'terms-of-use', 'feed',
    ]);
    const findSlugInDom = () => {
      if (typeof document?.querySelectorAll !== 'function') return '';
      const navLinks = [
        ...document.querySelectorAll('.header__userNav a[href], a.header__userNavItem[href], a.header__userNavUsernameButton[href], .userNav a[href], a.userNav__Button[href]'),
      ];
      for (const link of navLinks) {
        const linkParts = soundCloudPathParts(link.getAttribute?.('href') || link.href || '');
        if (linkParts?.length >= 1 && !reserved.has(linkParts[0].toLowerCase())) {
          return linkParts[0];
        }
      }
      return '';
    };
    slug = findSlugInDom();
    for (let retry = 0; !slug && retry < 10 && !signal?.aborted; retry++) {
      await withDeadline(() => wait(100), 400, signal).catch(() => {});
      slug = findSlugInDom();
    }
  }
  return slug && slug.toLowerCase() !== 'you' ? { slug, kind } : null;
}

async function resolveAuthenticatedUserViaApi(signal = null) {
  const oauthToken = readSoundCloudOAuthToken();
  if (!oauthToken) return null;
  const rejectedClients = new Set();
  let clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, { signal });
  for (let attempt = 0; attempt < 3 && clientId && !signal?.aborted; attempt++) {
    try {
      const endpoint = new URL('https://api-v2.soundcloud.com/me');
      endpoint.searchParams.set('client_id', clientId);
      const response = await fetchSoundCloudResource(endpoint, 'json', {
        signal,
        credentials: 'omit',
        headers: { Authorization: `OAuth ${oauthToken}` },
      });
      if (signal?.aborted) return null;
      if ((response.status === 401 || response.status === 403) && attempt < 2) {
        rejectedClients.add(clientId);
        forgetSoundCloudClientId(clientId);
        clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, {
          signal, bundleOnly: true, allowHtmlRefresh: true,
        });
        continue;
      }
      if (!response.ok) return null;
      const id = soundCloudInteger(response.data?.id, 1);
      if (id !== null) {
        return {
          id,
          slug: typeof response.data?.permalink === 'string' ? response.data.permalink : '',
        };
      }
      return null;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      return null;
    }
  }
  return null;
}

async function resolveUserIdForSlug(slug, signal = null) {
  if (!slug) return null;
  const cached = state._liveSyncUserIds.get(slug.toLowerCase());
  if (cached != null) return cached;
  const hydrated = hydrationUserIdForSlug(slug);
  if (hydrated !== null) {
    state._liveSyncUserIds.set(slug.toLowerCase(), hydrated);
    return hydrated;
  }
  const rejectedClients = new Set();
  let clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, { signal });
  for (let attempt = 0; attempt < 3 && clientId && !signal?.aborted; attempt++) {
    try {
      const profileUrl = `https://soundcloud.com/${encodeURIComponent(slug)}`;
      const endpoint = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(profileUrl)}&client_id=${encodeURIComponent(clientId)}`;
      const res = await fetchSoundCloudApiJson(endpoint, { signal });
      if (signal?.aborted) return null;
      if ((res.status === 401 || res.status === 403) && attempt < 2) {
        rejectedClients.add(clientId);
        forgetSoundCloudClientId(clientId);
        clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, {
          signal, bundleOnly: attempt >= 1, allowHtmlRefresh: true,
        });
        continue;
      }
      const userId = soundCloudInteger(res.data?.id, 1);
      if (userId !== null) {
        if (state._liveSyncUserIds.size >= 32) {
          state._liveSyncUserIds.delete(state._liveSyncUserIds.keys().next().value);
        }
        state._liveSyncUserIds.set(slug.toLowerCase(), userId);
      }
      return userId;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      return null;
    }
  }
  return null;
}

async function fetchUserCollectionRawTracks({ userId = null, slug = '', kind = 'likes', sourcePage = '', signal = null }) {
  let resolvedUserId = soundCloudInteger(userId, 1);
  let resolvedSlug = slug;
  let resolvedKind = kind;

  if (resolvedUserId === null && sourcePage) {
    const fromPage = await resolveCurrentSoundCloudUserSlug(sourcePage, signal);
    if (fromPage) {
      resolvedSlug = fromPage.slug;
      resolvedKind = fromPage.kind;
    } else if (/^\/you\/(likes|tracks|reposts)(?:\/|$)/i.test(new URL(sourcePage, 'https://soundcloud.com').pathname)) {
      const me = await resolveAuthenticatedUserViaApi(signal);
      if (me) {
        resolvedUserId = me.id;
        resolvedSlug = me.slug || 'you';
      }
    }
  }
  if (resolvedUserId === null && resolvedSlug) {
    resolvedUserId = await resolveUserIdForSlug(resolvedSlug, signal);
  }
  if (resolvedUserId === null || signal?.aborted) return null;

  const rejectedClients = new Set();
  let clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, { signal });
  if (!clientId || signal?.aborted) return null;

  let nextUrl = resolvedKind === 'likes'
    ? `https://api-v2.soundcloud.com/users/${resolvedUserId}/track_likes?limit=200&linked_partitioning=1`
    : resolvedKind === 'tracks'
      ? `https://api-v2.soundcloud.com/users/${resolvedUserId}/tracks?representation=&limit=200&linked_partitioning=1`
      : `https://api-v2.soundcloud.com/stream/users/${resolvedUserId}/reposts?limit=200&linked_partitioning=1`;

  const tracks = [];
  const seenIds = new Set();
  const seenNextUrls = new Set();

  for (let page = 0; page < MAX_USER_COLLECTION_PAGES && nextUrl; page++) {
    if (signal?.aborted) return null;
    let endpoint;
    try {
      endpoint = new URL(nextUrl);
      if (endpoint.protocol !== 'https:' || endpoint.hostname !== 'api-v2.soundcloud.com'
          || endpoint.username || endpoint.password || endpoint.port) {
        if (page === 0) return null;
        break;
      }
    } catch (_) {
      if (page === 0) return null;
      break;
    }

    const cursorKey = endpoint.pathname + endpoint.search;
    if (seenNextUrls.has(cursorKey)) break;
    seenNextUrls.add(cursorKey);

    endpoint.searchParams.set('client_id', clientId);
    let response;
    try {
      response = await fetchSoundCloudApiJson(endpoint, { signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (page === 0) return null;
      break;
    }
    if (signal?.aborted) return null;

    if ((response?.status === 401 || response?.status === 403) && page === 0 && rejectedClients.size < 3) {
      rejectedClients.add(clientId);
      forgetSoundCloudClientId(clientId);
      clientId = await discoverSoundCloudClientIdFromBundle(rejectedClients, {
        signal, bundleOnly: true, allowHtmlRefresh: true,
      });
      if (clientId) {
        seenNextUrls.delete(cursorKey);
        page--;
        continue;
      }
      return null;
    }

    if (!response?.ok || !Array.isArray(response.data?.collection)) {
      if (page === 0) return null;
      break;
    }

    for (const item of response.data.collection) {
      const track = item?.kind === 'track'
        ? item
        : (item?.track && (item.track.kind === 'track' || soundCloudInteger(item.track.id, 1) !== null) ? item.track : null);
      if (!track || !isRawTrackPlayable(track)) continue;
      const id = soundCloudInteger(track.id, 1);
      if (id === null || seenIds.has(id)) continue;
      seenIds.add(id);
      tracks.push({ ...track, _tssOriginalIndex: tracks.length });
    }

    nextUrl = typeof response.data?.next_href === 'string' && response.data.next_href.trim()
      ? response.data.next_href.trim()
      : null;
  }

  return { userId: resolvedUserId, kind: resolvedKind, tracks };
}

// --- SoundCloud Webpack Internal Bridge ---

function getSoundCloudWebpackRequire() {
  if (state._webpackRequire?.c) return state._webpackRequire;
  const registry = pageWindow.webpackJsonp;
  if (!registry || typeof registry.push !== 'function') return null;

  let webpackRequire = null;
  try {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const moduleId = `tss-bridge-${stamp}`;
    registry.push([
      [`tss-bridge-chunk-${stamp}`],
      { [moduleId]: (_module, _exports, requireFn) => { webpackRequire = requireFn; } },
      [[moduleId]],
    ]);
    if (webpackRequire?.c) state._webpackRequire = webpackRequire;
  } catch (_) {
    return null;
  }
  return state._webpackRequire?.c ? state._webpackRequire : null;
}

function getSoundCloudInternals() {
  const cached = state._scInternals;
  if (cached?.playManager && cached?.QueueItemModel && cached?.SoundModel && cached?.repeatModes && cached?.events) {
    return cached;
  }
  const now = Date.now();
  if (state._scInternalsCheckedAt && now - state._scInternalsCheckedAt < 250) {
    return null;
  }
  state._scInternalsCheckedAt = now;

  const webpackRequire = getSoundCloudWebpackRequire();
  if (!webpackRequire?.c) return null;

  const found = {
    playManager: cached?.playManager || null,
    QueueItemModel: cached?.QueueItemModel || null,
    SoundModel: cached?.SoundModel || null,
    repeatModes: cached?.repeatModes || null,
    events: cached?.events || null,
    endedSourceReader: cached?.endedSourceReader || null,
    BackboneEvents: cached?.BackboneEvents || null,
  };

  for (const mod of Object.values(webpackRequire.c)) {
    const exported = mod?.exports;
    if (!exported) continue;
    const candidates = [exported, exported.default];
    if (typeof exported === 'object') {
      try { candidates.push(...Object.values(exported)); } catch (_) {}
    }

    for (const c of candidates) {
      if (!c) continue;
      if (!found.playManager && typeof c === 'object'
          && typeof c.playSource === 'function'
          && typeof c.replaceQueue === 'function'
          && typeof c.getQueue === 'function'
          && typeof c.getCurrentQueueItem === 'function'
          && typeof c.setCurrentItem === 'function'
          && typeof c.toggleShuffle === 'function'
          && typeof c.cycleRepeatMode === 'function'
          && typeof c.getQueueState === 'function') {
        found.playManager = c;
      }
      if (!found.QueueItemModel && typeof c === 'function'
          && c.prototype?.resource_type === 'queue-item'
          && typeof c.prototype?.enablePreloading === 'function'
          && typeof c.prototype?.makeExplicit === 'function') {
        found.QueueItemModel = c;
      }
      if (!found.SoundModel && typeof c === 'function'
          && c.prototype?.resource_type === 'sound'
          && c.prototype?.urnPrefix === 'soundcloud:tracks'
          && typeof c.prototype?.isPlayable === 'function'
          && typeof c.prototype?.getQueueMetadataAt === 'function'
          && typeof c.getInstance === 'function') {
        found.SoundModel = c;
      }
      if (!found.repeatModes && typeof c === 'object'
          && c.all === 'all' && c.none === 'none' && c.one === 'one'
          && Object.keys(c).length === 3) {
        found.repeatModes = c;
      }
      if (!found.events && typeof c === 'object'
          && c.QUEUE_RESET === 'queueReset'
          && c.CHANGE_CURRENT_SOUND === 'change:currentSound') {
        found.events = c;
      }
      if (!found.endedSourceReader && typeof c === 'object'
          && c.stream && typeof c.stream.isEnded === 'function'
          && typeof c.stream.shuffle === 'function'
          && typeof c.stream.unshuffle === 'function'
          && typeof c.dispose === 'function'
          && c.stream.isEnded() === true) {
        found.endedSourceReader = c;
      }
      if (!found.BackboneEvents && typeof c === 'object'
          && typeof c.Events?.on === 'function'
          && typeof c.Events?.off === 'function'
          && typeof c.Model === 'function'
          && typeof c.Collection === 'function') {
        found.BackboneEvents = c.Events;
      }
    }
  }

  if (found.playManager && found.QueueItemModel && found.SoundModel && found.repeatModes && found.events) {
    state._scInternals = found;
    state._scInternalsCheckedAt = 0;
    return found;
  }
  return null;
}

function resolveEndedSourceReader(internals) {
  if (internals.endedSourceReader) return internals.endedSourceReader;
  if (!internals.BackboneEvents) return null;
  const noop = () => {};
  internals.endedSourceReader = {
    stream: Object.assign({
      shuffle: noop,
      unshuffle: () => [],
      pause: noop,
      peek: noop,
      resume: noop,
      isEnded: () => true,
    }, internals.BackboneEvents),
    dispose: noop,
  };
  return internals.endedSourceReader;
}

function normalizeTrackForSoundModel(track) {
  const id = soundCloudInteger(track?.id, 1);
  if (id === null) return null;
  return {
    ...track,
    id,
    urn: track.urn || `soundcloud:tracks:${id}`,
    artwork_url: track.artwork_url ?? null,
    secret_token: track.secret_token ?? null,
  };
}

function buildNativeQueueItems(tracks, { internals, sourceInfo = null, restoreUrl = '', excludeIds = null } = {}) {
  const { SoundModel, QueueItemModel } = internals;
  const items = [];
  const retainedPairs = [];
  const playableTracks = [];

  for (const track of tracks) {
    if (!isRawTrackPlayable(track)) continue;
    const id = soundCloudInteger(track.id, 1);
    if (id === null || excludeIds?.has(id)) continue;

    const normalized = normalizeTrackForSoundModel(track);
    if (!normalized) continue;

    let sound;
    try {
      sound = new SoundModel(normalized);
      if (normalized.media && typeof sound.attrExists === 'function' && !sound.attrExists('media')) {
        sound.set({
          media: normalized.media,
          track_authorization: normalized.track_authorization,
          policy: normalized.policy,
          duration: normalized.duration,
          full_duration: normalized.full_duration,
        });
      }
      if (normalized.secret_token && typeof sound.attrExists === 'function' && !sound.attrExists('secret_token')) {
        sound.set('secret_token', normalized.secret_token);
      }
      if (typeof sound.isPlayable === 'function' && !sound.isPlayable()) {
        sound.release?.();
        continue;
      }

      const defaultMeta = sound.getQueueMetadataAt(0);
      const effectiveSourceInfo = sourceInfo || defaultMeta.sourceInfo;
      const pos = Number.isInteger(track._tssOriginalIndex) ? track._tssOriginalIndex : playableTracks.length;
      const queueItem = new QueueItemModel({}, {
        sound,
        sourceInfo: effectiveSourceInfo,
        queryPosition: pos,
        originalModel: defaultMeta.originalModel || sound,
        contextSnapshot: restoreUrl ? { restoreUrl, sourceInfo: effectiveSourceInfo } : null,
        explicit: false,
        index: pos,
        order: pos,
      });
      items.push(queueItem);
      retainedPairs.push({ queueItem, sound });
      playableTracks.push(track);
    } catch (_) {
      try { sound?.release?.(); } catch (_) {}
    }
  }

  return { items, retainedPairs, playableTracks };
}

function releaseTemporaryModelRefs(retainedPairs) {
  for (const pair of retainedPairs) {
    try { pair.queueItem?.release?.(); } catch (_) {}
    try { pair.sound?.release?.(); } catch (_) {}
  }
}

function runWithInternalPlayManager(fn) {
  state._internalPlayManagerDepth++;
  try {
    return fn();
  } finally {
    state._internalPlayManagerDepth--;
  }
}

function setShuffleStateWithoutNativeShuffle(playManager, enabled) {
  state._bypassNativeShuffleSetup++;
  try {
    playManager.toggleState('shuffle', Boolean(enabled));
  } finally {
    state._bypassNativeShuffleSetup--;
  }
}

function hasPlayableAheadInQueue(queue, currentIndex) {
  if (!queue || !Number.isInteger(currentIndex)) return false;
  for (let i = currentIndex + 1; i < queue.length; i++) {
    const item = queue.at(i);
    if (item?.sound && (typeof item.sound.isPlayable !== 'function' || item.sound.isPlayable())) {
      return true;
    }
  }
  return false;
}

// --- Collection Request Lifecycle ---

function cancelCollectionRequest() {
  const req = state._collectionRequest;
  if (!req) return;
  state._collectionRequest = null;
  try { req.controller.abort(); } catch (_) {}
}

function beginCollectionRequest(sourceKey) {
  cancelCollectionRequest();
  const controller = new AbortController();
  const request = {
    sourceKey,
    epoch: ++state._collectionEpoch,
    routeEpoch: state._routeEpoch,
    signal: controller.signal,
    controller,
  };
  state._collectionRequest = request;
  return request;
}

function isCollectionRequestCurrent(request) {
  return Boolean(
    request
    && !request.signal.aborted
    && state._collectionRequest === request
    && request.epoch === state._collectionEpoch
  );
}

function finishCollectionRequest(request) {
  if (state._collectionRequest === request) {
    state._collectionRequest = null;
  }
}

// --- Target Resolution & Collection Fetching ---

function sourceInfoKind(sourceInfo) {
  const type = String(sourceInfo?.type || '').toLowerCase();
  const resourceType = String(sourceInfo?.resourceType || '').toLowerCase();
  if (resourceType === 'playlist' && soundCloudInteger(sourceInfo?.resourceId, 1) !== null) {
    return { kind: 'playlist', playlistId: soundCloudInteger(sourceInfo.resourceId, 1) };
  }
  if (resourceType === 'user' && soundCloudInteger(sourceInfo?.resourceId, 1) !== null) {
    const userId = soundCloudInteger(sourceInfo.resourceId, 1);
    if (type === 'user-likes' || type === 'user-track_likes') return { kind: 'likes', userId };
    if (type === 'user-tracks' || type === 'user-sounds') return { kind: 'tracks', userId };
    if (type === 'user-reposts') return { kind: 'reposts', userId };
  }
  return null;
}

function currentPageTarget(url = location.href) {
  const cleanUrl = playlistBase(url);
  if (isPlaylistPage(url)) {
    return {
      sourceKey: `playlist-url:${cleanUrl}`,
      kind: 'playlist',
      sourcePage: url,
      restoreUrl: new URL(cleanUrl).pathname,
    };
  }
  const parts = soundCloudPathParts(url);
  if (parts && parts.length === 2) {
    const kind = parts[1].toLowerCase();
    if (['likes', 'tracks', 'reposts'].includes(kind)) {
      return {
        sourceKey: `user-${kind}:${parts[0].toLowerCase()}`,
        kind,
        slug: parts[0],
        sourcePage: url,
        restoreUrl: `/${parts[0]}/${kind}`,
      };
    }
  }
  return null;
}

function resolveShuffleTarget(playManager) {
  const pageTarget = currentPageTarget(location.href);
  const curItem = playManager.getCurrentQueueItem();
  const curSound = curItem?.sound || null;
  const isPlaying = typeof playManager.isPlaying === 'function' ? playManager.isPlaying() : Boolean(curSound?.isPlaying?.());
  const queueInfo = sourceInfoKind(curItem?.sourceInfo);

  // If actively playing a tracked True Shuffle session, reshuffle that session unless
  // user is explicitly on the same page.
  if (state.session && isPlaying && (!pageTarget || pageTarget.sourceKey === state.session.sourceKey)) {
    return {
      mode: 'session',
      ...state.session.target,
      cachedSession: state.session,
      preferKeepCurrent: true,
    };
  }

  // If currently playing from a collection source (even after browsing away from the page),
  // resolve that collection directly from sourceInfo when not idle on a different collection page.
  if (queueInfo && (isPlaying || !pageTarget)) {
    return {
      mode: 'queue-source',
      sourceKey: queueInfo.kind === 'playlist'
        ? `playlist-id:${queueInfo.playlistId}`
        : `user-${queueInfo.kind}:${queueInfo.userId}`,
      ...queueInfo,
      sourcePage: pageTarget?.kind === queueInfo.kind ? pageTarget.sourcePage : '',
      restoreUrl: curItem?.contextSnapshot?.restoreUrl || pageTarget?.restoreUrl || '',
      preferKeepCurrent: Boolean(curSound),
    };
  }

  if (pageTarget) {
    return {
      mode: 'page',
      ...pageTarget,
      preferKeepCurrent: Boolean(curSound && isPlaying),
    };
  }

  if (state.session) {
    return {
      mode: 'session',
      ...state.session.target,
      cachedSession: state.session,
      preferKeepCurrent: Boolean(curSound && isPlaying),
    };
  }

  return null;
}

function resolvePlaySourceTarget(source, contextSnapshot) {
  if (!source || typeof source !== 'object') return null;

  if (source.resource_type === 'playlist') {
    const playlistId = soundCloudInteger(source.id, 1);
    const permalinkUrl = typeof source.get === 'function' ? source.get('permalink_url') : '';
    const secretToken = typeof source.get === 'function' ? source.get('secret_token') : '';
    const sourcePage = permalinkUrl || (isPlaylistPage(location.href) ? location.href : '');
    if (playlistId !== null || sourcePage) {
      return {
        mode: 'play-source',
        kind: 'playlist',
        playlistId,
        secretToken: secretToken || '',
        sourcePage,
        sourceKey: playlistId !== null ? `playlist-id:${playlistId}` : `playlist-url:${playlistBase(sourcePage)}`,
        restoreUrl: contextSnapshot?.restoreUrl || (sourcePage ? new URL(playlistBase(sourcePage)).pathname : ''),
      };
    }
  }

  const info = typeof source.getSourceInfo === 'function' ? source.getSourceInfo() : null;
  const infoTarget = sourceInfoKind(info);
  if (infoTarget) {
    const pageTarget = currentPageTarget(location.href);
    return {
      mode: 'play-source',
      ...infoTarget,
      sourcePage: pageTarget?.kind === infoTarget.kind ? pageTarget.sourcePage : '',
      sourceKey: infoTarget.kind === 'playlist'
        ? `playlist-id:${infoTarget.playlistId}`
        : `user-${infoTarget.kind}:${infoTarget.userId}`,
      restoreUrl: contextSnapshot?.restoreUrl || pageTarget?.restoreUrl || '',
    };
  }

  // Fallback for SoundCloud track-list or card plays directly on a Likes or Playlist page
  const pageTarget = currentPageTarget(location.href);
  if (pageTarget && (pageTarget.kind === 'likes' || pageTarget.kind === 'playlist')) {
    const infoType = String(info?.type || '').toLowerCase();
    if (!infoType || infoType === 'single' || infoType === 'collection') {
      return {
        mode: 'play-source',
        ...pageTarget,
      };
    }
  }

  return null;
}

async function fetchFullTargetCollection(target, signal) {
  if (target.kind === 'playlist') {
    let snapshot = null;
    if (soundCloudInteger(target.playlistId, 1) !== null) {
      snapshot = await fetchPlaylistByIdFromApi(
        target.playlistId,
        target.sourcePage || '',
        signal,
        target.secretToken || '',
      );
    }
    if (!snapshot && target.sourcePage) {
      snapshot = await fetchLivePlaylistSnapshot(target.sourcePage, signal);
    }
    if (!snapshot || signal?.aborted) return null;
    const tracks = await resolvePlaylistRawTracks(snapshot, target.sourcePage || snapshot.permalinkUrl || '', signal);
    if (!tracks.length || signal?.aborted) return null;
    const playlistId = soundCloudInteger(snapshot.id ?? target.playlistId, 1);
    const sourceInfo = playlistId !== null
      ? { type: 'playlist', resourceId: playlistId, resourceType: 'playlist' }
      : null;
    const restoreUrl = target.restoreUrl
      || (snapshot.permalinkUrl ? new URL(playlistBase(snapshot.permalinkUrl)).pathname : '');
    return {
      sourceKey: playlistId !== null ? `playlist-id:${playlistId}` : target.sourceKey,
      target: { ...target, playlistId },
      sourceInfo,
      restoreUrl,
      tracks,
    };
  }

  if (['likes', 'tracks', 'reposts'].includes(target.kind)) {
    const collection = await fetchUserCollectionRawTracks({
      userId: target.userId,
      slug: target.slug,
      kind: target.kind,
      sourcePage: target.sourcePage,
      signal,
    });
    if (!collection?.tracks?.length || signal?.aborted) return null;
    const infoType = collection.kind === 'likes'
      ? 'user-track_likes'
      : collection.kind === 'tracks'
        ? 'user-tracks'
        : 'user-reposts';
    const sourceInfo = {
      type: infoType,
      resourceId: collection.userId,
      resourceType: 'user',
    };
    return {
      sourceKey: `user-${collection.kind}:${collection.userId}`,
      target: { ...target, userId: collection.userId, kind: collection.kind },
      sourceInfo,
      restoreUrl: target.restoreUrl || '',
      tracks: collection.tracks,
    };
  }

  return null;
}

// --- Native Queue Synchronization ---

function applyShuffledCollectionToPlayManager(playManager, internals, resolved, options = {}) {
  const { keepCurrentIfPresent = true, autoplay = true } = options;
  const queue = playManager.getQueue();
  const qState = playManager.getQueueState();
  const curIdx = qState?.currentIndex ?? -1;
  const curItem = playManager.getCurrentQueueItem();
  const curSound = curItem?.sound || null;
  const curSoundId = soundCloudInteger(curSound?.id, 1);

  const trackById = new Map();
  for (const track of resolved.tracks) {
    const id = soundCloudInteger(track.id, 1);
    if (id !== null && !trackById.has(id)) trackById.set(id, track);
  }

  const canKeepCurrent = Boolean(
    keepCurrentIfPresent
    && curItem
    && curSound
    && curIdx >= 0
    && curSoundId !== null
    && trackById.has(curSoundId)
  );

  state.session = {
    sourceKey: resolved.sourceKey,
    target: resolved.target,
    sourceInfo: resolved.sourceInfo,
    restoreUrl: resolved.restoreUrl,
    tracks: resolved.tracks,
    trackById,
    playedIds: state.session?.sourceKey === resolved.sourceKey && state.session?.playedIds instanceof Set
      ? state.session.playedIds
      : new Set(),
    cycleCount: state.session?.sourceKey === resolved.sourceKey ? (state.session.cycleCount || 1) : 1,
  };
  state.shuffleActive = true;

  if (canKeepCurrent) {
    state.session.playedIds.add(curSoundId);

    // Keep only items before curIdx that were actually played in this cycle so Previous works
    // and unplayed tracks sorted before curIdx (e.g. after unshuffling) return to the shuffle pool.
    // Also preserve any already-played tracks that teardown moved after curIdx.
    const unplayedBefore = [];
    for (let i = 0; i < curIdx; i++) {
      const item = queue.at(i);
      const id = soundCloudInteger(item?.sound?.id, 1);
      if (id === null || !state.session.playedIds.has(id)) {
        if (item) unplayedBefore.push(item);
      } else {
        const raw = trackById.get(id);
        if (raw && Number.isInteger(raw._tssOriginalIndex)) {
          item.order = raw._tssOriginalIndex;
          item.index = raw._tssOriginalIndex;
        }
      }
    }

    const oldUpcoming = queue.slice(curIdx + 1);
    const playedAfter = [];
    for (const item of oldUpcoming) {
      const id = soundCloudInteger(item?.sound?.id, 1);
      if (id !== null && state.session.playedIds.has(id)) {
        const raw = trackById.get(id);
        if (raw && Number.isInteger(raw._tssOriginalIndex)) {
          item.order = raw._tssOriginalIndex;
          item.index = raw._tssOriginalIndex;
        }
        playedAfter.push(item);
      }
    }

    const curRaw = trackById.get(curSoundId);
    if (curRaw && Number.isInteger(curRaw._tssOriginalIndex)) {
      curItem.order = curRaw._tssOriginalIndex;
      curItem.index = curRaw._tssOriginalIndex;
    }

    let remainingTracks = resolved.tracks.filter(t => !state.session.playedIds.has(soundCloudInteger(t.id, 1)));
    if (!remainingTracks.length && resolved.tracks.length > 1) {
      state.session.playedIds = new Set([curSoundId]);
      remainingTracks = resolved.tracks.filter(t => soundCloudInteger(t.id, 1) !== curSoundId);
    }

    const shuffled = fisherYates(remainingTracks);
    const { items, retainedPairs } = buildNativeQueueItems(shuffled, {
      internals,
      sourceInfo: resolved.sourceInfo,
      restoreUrl: resolved.restoreUrl,
    });

    runWithInternalPlayManager(() => {
      const endedReader = resolveEndedSourceReader(internals);
      if (endedReader) {
        playManager.attachSourceReaders({ next: endedReader, prev: endedReader });
      }
      playManager.toggleState('fallbackEnabled', false);

      for (const playedItem of playedAfter) {
        playedItem.hold?.();
      }
      if (oldUpcoming.length) {
        queue.remove(oldUpcoming);
      }
      if (unplayedBefore.length) {
        queue.remove(unplayedBefore);
      }
      for (const playedItem of playedAfter) {
        queue.add(playedItem, { at: 0 });
        playedItem.release?.();
      }
      if (items.length > 1) {
        queue.add(items.slice(0, -1), { silent: true });
      }
      if (items.length > 0) {
        queue.add(items[items.length - 1]);
      }
      queue.trigger('reset', queue, {});
      setShuffleStateWithoutNativeShuffle(playManager, true);
    });

    releaseTemporaryModelRefs(retainedPairs);
    const updatedIdx = playManager.getQueueState()?.currentIndex ?? 0;
    queue.at(updatedIdx + 1)?.enablePreloading?.();
    return true;
  }

  // Starting fresh (idle, or starting collection via Play with Shuffle ON):
  const shuffled = fisherYates(resolved.tracks);
  const { items, retainedPairs } = buildNativeQueueItems(shuffled, {
    internals,
    sourceInfo: resolved.sourceInfo,
    restoreUrl: resolved.restoreUrl,
  });
  if (!items.length) return false;

  const firstId = soundCloudInteger(items[0]?.sound?.id, 1);
  state.session.playedIds = new Set(firstId !== null ? [firstId] : []);

  runWithInternalPlayManager(() => {
    playManager.replaceQueue(items, 0, { pause: !autoplay });
    playManager.toggleState('fallbackEnabled', false);
    setShuffleStateWithoutNativeShuffle(playManager, true);
  });

  releaseTemporaryModelRefs(retainedPairs);
  return true;
}

async function startTrueShuffleFromToggle(playManager, target) {
  const internals = getSoundCloudInternals();
  if (!internals) return;

  const request = beginCollectionRequest(target.sourceKey);
  // Optimistic native shuffle button highlight while loading
  runWithInternalPlayManager(() => setShuffleStateWithoutNativeShuffle(playManager, true));

  try {
    const resolved = await fetchFullTargetCollection(target, request.signal);
    if (!isCollectionRequestCurrent(request)) return;
    if (!resolved || !resolved.tracks.length) {
      // Fallback to native shuffle if queue already has items; otherwise reset state
      const queue = playManager.getQueue();
      runWithInternalPlayManager(() => {
        playManager.toggleState('shuffle', false);
        if (queue && queue.length > 0) playManager.toggleShuffle();
      });
      state.shuffleActive = false;
      return;
    }

    const curSound = playManager.getCurrentSound();
    const isPlaying = typeof playManager.isPlaying === 'function' ? playManager.isPlaying() : Boolean(curSound?.isPlaying?.());
    const keepCurrent = Boolean(
      target.preferKeepCurrent
      && curSound
      && (isPlaying || target.mode === 'queue-source')
    );

    applyShuffledCollectionToPlayManager(playManager, internals, resolved, {
      keepCurrentIfPresent: keepCurrent,
      autoplay: true,
    });
  } catch (error) {
    if (error?.name !== 'AbortError' && isCollectionRequestCurrent(request)) {
      runWithInternalPlayManager(() => setShuffleStateWithoutNativeShuffle(playManager, false));
      state.shuffleActive = false;
    }
  } finally {
    finishCollectionRequest(request);
  }
}

async function populateShuffledCollectionAfterStart(playManager, target, startingSound, contextSnapshot) {
  const internals = getSoundCloudInternals();
  if (!internals) return;

  const request = beginCollectionRequest(target.sourceKey);
  try {
    const resolved = await fetchFullTargetCollection(target, request.signal);
    if (!isCollectionRequestCurrent(request) || !resolved?.tracks?.length) return;
    if (!playManager.getState('shuffle')) return;

    const current = playManager.getCurrentSound();
    const expectedId = soundCloudInteger(startingSound?.id, 1);
    const currentId = soundCloudInteger(current?.id, 1);
    if (expectedId !== null && currentId !== expectedId) return;

    if (contextSnapshot?.restoreUrl && !resolved.restoreUrl) {
      resolved.restoreUrl = contextSnapshot.restoreUrl;
    }
    applyShuffledCollectionToPlayManager(playManager, internals, resolved, {
      keepCurrentIfPresent: true,
      autoplay: true,
    });
  } catch (_) {
    // Aborted or failed; native playback of startingSound continues uninterrupted.
  } finally {
    finishCollectionRequest(request);
  }
}

async function startTrueShuffleFromPlaySource(playManager, target, source, contextSnapshot, options, origPlaySource) {
  const internals = getSoundCloudInternals();
  if (!internals) return;

  const request = beginCollectionRequest(target.sourceKey);
  try {
    const resolved = await fetchFullTargetCollection(target, request.signal);
    if (!isCollectionRequestCurrent(request)) return;
    if (!resolved || !resolved.tracks.length) {
      runWithInternalPlayManager(() => origPlaySource.call(playManager, source, null, contextSnapshot, options));
      return;
    }
    if (contextSnapshot?.restoreUrl && !resolved.restoreUrl) {
      resolved.restoreUrl = contextSnapshot.restoreUrl;
    }
    const applied = applyShuffledCollectionToPlayManager(playManager, internals, resolved, {
      keepCurrentIfPresent: false,
      autoplay: options?.pause !== true,
    });
    if (!applied) {
      runWithInternalPlayManager(() => origPlaySource.call(playManager, source, null, contextSnapshot, options));
    }
  } catch (error) {
    if (error?.name !== 'AbortError' && isCollectionRequestCurrent(request)) {
      runWithInternalPlayManager(() => origPlaySource.call(playManager, source, null, contextSnapshot, options));
    }
  } finally {
    finishCollectionRequest(request);
  }
}

function startNextShuffledCycle(playManager, options = {}) {
  const internals = getSoundCloudInternals();
  const session = state.session;
  if (!internals || !session?.tracks?.length) return false;

  const curSoundId = soundCloudInteger(playManager.getCurrentSound()?.id, 1);
  const available = session.tracks.filter(isRawTrackPlayable);
  if (!available.length) return false;

  let shuffled = fisherYates(available);
  if (shuffled.length > 1 && curSoundId !== null && soundCloudInteger(shuffled[0]?.id, 1) === curSoundId) {
    // Avoid playing the last track of the previous cycle again as the first track of the new cycle.
    const swapIdx = 1 + Math.floor(Math.random() * (shuffled.length - 1));
    [shuffled[0], shuffled[swapIdx]] = [shuffled[swapIdx], shuffled[0]];
  }

  const { items, retainedPairs, playableTracks } = buildNativeQueueItems(shuffled, {
    internals,
    sourceInfo: session.sourceInfo,
    restoreUrl: session.restoreUrl,
  });
  if (!items.length) return false;

  const firstId = soundCloudInteger(items[0]?.sound?.id, 1);
  session.tracks = playableTracks;
  session.playedIds = new Set(firstId !== null ? [firstId] : []);
  session.cycleCount = (session.cycleCount || 1) + 1;

  runWithInternalPlayManager(() => {
    playManager.replaceQueue(items, 0, {
      pause: options?.pause === true,
      userInitiated: Boolean(options?.userInitiated),
    });
    playManager.toggleState('fallbackEnabled', false);
    setShuffleStateWithoutNativeShuffle(playManager, true);
  });

  releaseTemporaryModelRefs(retainedPairs);
  return true;
}

// --- Hook Installation & Lifecycle ---

function installPlayManagerHooks() {
  const internals = getSoundCloudInternals();
  if (!internals?.playManager) return false;
  const playManager = internals.playManager;

  if (state._pmHooked === playManager) return true;

  if (playManager.states?.shuffle && typeof playManager.states.shuffle.setup === 'function'
      && !playManager.states.shuffle.setup._tssWrapped) {
    const origSetup = playManager.states.shuffle.setup;
    const wrappedSetup = function (...args) {
      if (state._bypassNativeShuffleSetup > 0) return;
      return origSetup.apply(this, args);
    };
    wrappedSetup._tssWrapped = true;
    playManager.states.shuffle.setup = wrappedSetup;
  }

  if (playManager.states?.shuffle && typeof playManager.states.shuffle.teardown === 'function'
      && !playManager.states.shuffle.teardown._tssWrapped) {
    const origTeardown = playManager.states.shuffle.teardown;
    const wrappedTeardown = function (...args) {
      const queue = playManager.getQueue();
      if (!queue || queue.length === 0) return;
      return origTeardown.apply(this, args);
    };
    wrappedTeardown._tssWrapped = true;
    playManager.states.shuffle.teardown = wrappedTeardown;
  }

  if (!playManager.toggleShuffle._tssWrapped) {
    const origToggleShuffle = playManager.toggleShuffle;
    const wrappedToggleShuffle = function (...args) {
      if (state._internalPlayManagerDepth > 0) {
        return origToggleShuffle.apply(this, args);
      }
      const currentlyShuffled = Boolean(playManager.getState('shuffle'));
      if (currentlyShuffled) {
        cancelCollectionRequest();
        state.shuffleActive = false;
        return origToggleShuffle.apply(this, args);
      }
      const target = resolveShuffleTarget(playManager);
      if (!target) {
        return origToggleShuffle.apply(this, args);
      }
      void startTrueShuffleFromToggle(playManager, target);
    };
    wrappedToggleShuffle._tssWrapped = true;
    playManager.toggleShuffle = wrappedToggleShuffle;
  }

  if (!playManager.playSource._tssWrapped) {
    const origPlaySource = playManager.playSource;
    const wrappedPlaySource = function (source, startingSound, contextSnapshot, options) {
      if (state._internalPlayManagerDepth > 0) {
        return origPlaySource.apply(this, arguments);
      }
      const isShuffled = Boolean(playManager.getState('shuffle'));
      const target = resolvePlaySourceTarget(source, contextSnapshot);
      if (!isShuffled || !target) {
        if (!target) {
          cancelCollectionRequest();
          state.session = null;
          state.shuffleActive = false;
        }
        return origPlaySource.apply(this, arguments);
      }
      if (startingSound && typeof startingSound.id !== 'undefined') {
        const res = origPlaySource.apply(this, arguments);
        void populateShuffledCollectionAfterStart(playManager, target, startingSound, contextSnapshot);
        return res;
      }
      void startTrueShuffleFromPlaySource(playManager, target, source, contextSnapshot, options, origPlaySource);
    };
    wrappedPlaySource._tssWrapped = true;
    playManager.playSource = wrappedPlaySource;
  }

  if (typeof playManager.on === 'function' && internals.events?.CHANGE_CURRENT_SOUND && !state._changeSoundSubscribed) {
    state._changeSoundSubscribed = true;
    playManager.on(internals.events.CHANGE_CURRENT_SOUND, payload => {
      const soundId = soundCloudInteger(payload?.current?.id, 1);
      if (state.session && soundId !== null) {
        if (!(state.session.playedIds instanceof Set)) state.session.playedIds = new Set();
        state.session.playedIds.add(soundId);
      }
    });
  }

  if (!playManager.playNext._tssWrapped) {
    const origPlayNext = playManager.playNext;
    const wrappedPlayNext = function (options = {}) {
      if (state._internalPlayManagerDepth > 0) {
        return origPlayNext.apply(this, arguments);
      }
      if (state.shuffleActive && state.session && playManager.getState('shuffle')) {
        const qState = playManager.getQueueState();
        const queue = playManager.getQueue();
        const repeatMode = qState?.repeatMode;
        const curIdx = qState?.currentIndex ?? -1;
        const repeatingOne = repeatMode === internals.repeatModes.one && !options?.userInitiated;
        if (!repeatingOne && repeatMode === internals.repeatModes.all && !hasPlayableAheadInQueue(queue, curIdx)) {
          if (startNextShuffledCycle(playManager, options)) return;
        }
      }
      return origPlayNext.apply(this, arguments);
    };
    wrappedPlayNext._tssWrapped = true;
    playManager.playNext = wrappedPlayNext;
  }

  state._pmHooked = playManager;
  if (state._pmHookTimer) {
    clearInterval(state._pmHookTimer);
    state._pmHookTimer = null;
  }
  return true;
}

let lastUrl = typeof location !== 'undefined' ? location.href : '';

function checkForNavigation() {
  if (typeof location === 'undefined') return false;
  if (location.href === lastUrl) return false;
  const previousUrl = lastUrl;
  lastUrl = location.href;
  if (location.href.split('#')[0] === previousUrl.split('#')[0]) return false;
  state._routeEpoch++;
  state._jsonHydrationCache = null;
  installPlayManagerHooks();
  return true;
}

function installNavigationTracking() {
  if (state._navTrackingInstalled) return;
  state._navTrackingInstalled = true;

  const historyObj = pageWindow?.history;
  if (historyObj) {
    for (const method of ['pushState', 'replaceState']) {
      try {
        const original = historyObj[method];
        if (typeof original !== 'function' || original._tssTracked) continue;
        const wrapped = function (...args) {
          const result = Reflect.apply(original, this, args);
          checkForNavigation();
          return result;
        };
        wrapped._tssTracked = true;
        historyObj[method] = wrapped;
      } catch (_) {}
    }
  }
  window.addEventListener('popstate', checkForNavigation);
}

function installEarlyInteractionHooks() {
  // Ensure SoundCloud's PlayManager is hooked before user clicks Shuffle or uses Shift+S
  // even if they interact immediately after page load.
  document.addEventListener('click', event => {
    const target = typeof event.target?.closest === 'function' ? event.target : event.target?.parentElement;
    if (target?.closest?.('.shuffleControl, .playControls__shuffle, .playButton, .sc-button-play, .playControls__play, .playControls__next')) {
      installPlayManagerHooks();
    }
  }, true);

  document.addEventListener('keydown', event => {
    if (event.shiftKey && (event.code === 'KeyS' || String(event.key || '').toLowerCase() === 's')) {
      installPlayManagerHooks();
    }
  }, true);
}

function initializePage() {
  installNavigationTracking();
  installEarlyInteractionHooks();

  if (!installPlayManagerHooks()) {
    let attempts = 0;
    state._pmHookTimer = setInterval(() => {
      attempts++;
      if (installPlayManagerHooks() || attempts >= 100) {
        clearInterval(state._pmHookTimer);
        state._pmHookTimer = null;
      }
    }, 300);
  }
}

installSoundCloudClientIdObserver();
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializePage, { once: true });
} else {
  initializePage();
}

})();
