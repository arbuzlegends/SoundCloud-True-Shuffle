import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const scriptSource = fs.readFileSync(new URL('../SC Trueshuffle.user.js', import.meta.url), 'utf8');

function createMockEnv(initialUrl = 'https://soundcloud.com/you/likes') {
  const listeners = new Map();
  const addEvt = (map, evt, fn) => {
    if (!map.has(evt)) map.set(evt, new Set());
    map.get(evt).add(fn);
  };
  const remEvt = (map, evt, fn) => map.get(evt)?.delete(fn);
  const emitEvt = (map, evt, ...args) => {
    for (const fn of [...(map.get(evt) || [])]) fn(...args);
  };

  // Build SoundCloud-faithful EventEmitter, SoundModel, QueueItemModel, QueueCollection, PlayManager
  class Emitter {
    constructor() { this._ev = new Map(); }
    on(evt, fn) { addEvt(this._ev, evt, fn); return this; }
    off(evt, fn) { if (fn) remEvt(this._ev, evt, fn); else this._ev.delete(evt); return this; }
    trigger(evt, ...args) { emitEvt(this._ev, evt, ...args); return this; }
  }

  const repeatModes = { all: 'all', none: 'none', one: 'one' };
  const events = {
    QUEUE_RESET: 'queueReset',
    CHANGE_CURRENT_SOUND: 'change:currentSound',
    CHANGE_REPEAT_MODE: 'change:repeatMode',
    ADD_PLAYQUEUE_ADDED_SOUND: 'add:trackAddedToPlayQueue',
    PLAYQUEUE_RESUMED: 'change:playQueueResumed',
  };

  const soundInstances = new Map();
  class SoundModel extends Emitter {
    constructor(attrs = {}) {
      super();
      if (attrs.id && soundInstances.has(attrs.id)) {
        const existing = soundInstances.get(attrs.id);
        existing.hold();
        return existing;
      }
      this.attributes = { ...attrs };
      this.id = attrs.id;
      this.resource_id = attrs.id;
      this._refs = 1;
      this._preloading = false;
      this._playing = false;
      if (attrs.id) soundInstances.set(attrs.id, this);
    }
    static getInstance({ id } = {}) { return soundInstances.get(id) || null; }
    hold() { this._refs++; }
    release() { this._refs--; }
    attrExists(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); }
    get(k) { return this.attributes[k]; }
    set(k, v) {
      if (typeof k === 'object') Object.assign(this.attributes, k);
      else this.attributes[k] = v;
    }
    isPlayable() {
      const p = String(this.attributes.policy || '').toUpperCase();
      const s = String(this.attributes.state || '').toLowerCase();
      return p !== 'BLOCK' && p !== 'SNIP' && s !== 'failed' && s !== 'processing';
    }
    isPlaying() { return this._playing; }
    play() { this._playing = true; }
    pause() { this._playing = false; }
    seek() {}
    currentTime() { return 0; }
    requestPreloading() { this._preloading = true; }
    unrequestPreloading() { this._preloading = false; }
    getQueueMetadataAt() {
      return {
        sourceInfo: { type: 'single', resourceId: this.resource_id, resourceType: 'sound' },
        queryPosition: 0,
        originalModel: this,
      };
    }
  }
  SoundModel.prototype.resource_type = 'sound';
  SoundModel.prototype.urnPrefix = 'soundcloud:tracks';

  class QueueItemModel extends Emitter {
    constructor(_attrs = {}, opts = {}) {
      super();
      this.explicit = Boolean(opts.explicit);
      this.contextSnapshot = opts.contextSnapshot || null;
      this.originalModel = opts.originalModel || null;
      this.queryPosition = opts.queryPosition ?? null;
      this.sound = opts.sound || null;
      this.sourceInfo = opts.sourceInfo || null;
      this.index = opts.index ?? null;
      this.order = opts.order ?? null;
      this._refs = 1;
      this.sound?.hold?.();
    }
    hold() { this._refs++; }
    release() { this._refs--; }
    enablePreloading() { this.sound?.requestPreloading?.(); }
    disablePreloading() { this.sound?.unrequestPreloading?.(); }
    makeExplicit() { this.explicit = true; }
  }
  QueueItemModel.prototype.resource_type = 'queue-item';

  class QueueCollection extends Emitter {
    constructor() {
      super();
      this.models = [];
    }
    get length() { return this.models.length; }
    at(i) { return this.models[i]; }
    slice(a, b) { return this.models.slice(a, b); }
    indexOf(item) { return this.models.indexOf(item); }
    map(fn) { return this.models.map(fn); }
    forEach(fn) { return this.models.forEach(fn); }
    find(fn) { return this.models.find(fn); }
    reduce(fn, init) { return this.models.reduce(fn, init); }
    reset(items, opts = {}) {
      this.models = [...items];
      this.models.forEach(m => m.hold?.());
      if (!opts.silent) this.trigger('reset', this, opts);
    }
    add(items, opts = {}) {
      const arr = Array.isArray(items) ? items : [items];
      arr.forEach((item, idx) => {
        if (opts.at !== undefined) this.models.splice(opts.at + idx, 0, item);
        else this.models.push(item);
        item.hold?.();
        if (!opts.silent) this.trigger('add', item, this, opts);
      });
    }
    remove(items, opts = {}) {
      const arr = Array.isArray(items) ? [...items] : [items];
      for (const item of arr) {
        const idx = this.models.indexOf(item);
        if (idx !== -1) {
          this.models.splice(idx, 1);
          item.release?.();
          if (!opts.silent) this.trigger('remove', item, this, { index: idx });
        }
      }
    }
  }

  const endedSourceReader = {
    stream: Object.assign(new Emitter(), {
      shuffle() {},
      unshuffle() { return []; },
      pause() {},
      peek() {},
      resume() {},
      isEnded: () => true,
    }),
    dispose() {},
  };

  // PlayManager faithful replica
  const queue = new QueueCollection();
  let cursor = -1;
  let repeatMode = repeatModes.none;
  let readerNext = endedSourceReader;
  let readerPrev = endedSourceReader;
  let nativeShuffleCalls = 0;
  let nativePlaySourceCalls = 0;
  let teardownErrors = 0;
  let fallbackTriggered = 0;
  const statesMap = { shuffle: false, fallbackEnabled: true };

  const playManager = Object.assign(new Emitter(), {
    states: {
      shuffle: {
        setup() {
          nativeShuffleCalls++;
          queue.forEach((item, idx) => { item.order = idx; });
          const head = queue.slice(0, cursor + 1);
          const tail = queue.slice(cursor + 1).reverse();
          queue.reset(head.concat(tail));
        },
        teardown() {
          const curItem = playManager.getCurrentQueueItem();
          let t = cursor;
          while (t >= 0 && queue.at(t)?.explicit && queue.at(t)?.order == null) t--;
          const anchor = queue.at(t);
          const groups = queue.reduce((acc, item) => {
            if (item.order != null) acc.ordered.push(item);
            else if (item.explicit) acc.explicit.push(item);
            else if ((item.index ?? 0) < 0) acc.prev.push(item);
            else acc.next.push(item);
            return acc;
          }, { prev: [], ordered: [], explicit: [], next: [] });
          const combined = [
            ...groups.prev.sort((a, b) => a.index - b.index),
            ...groups.ordered.sort((a, b) => a.order - b.order),
            ...groups.next.sort((a, b) => a.index - b.index),
          ];
          const s = combined.indexOf(anchor);
          const exp = groups.explicit.sort((a, b) => a.index - b.index);
          combined.splice(s + 1, 0, ...exp);
          cursor = combined.indexOf(curItem);
          if (cursor === -1) teardownErrors++;
          queue.reset(combined);
        },
      },
      fallbackEnabled: { initial: true },
    },
    getState(name) { return Boolean(statesMap[name]); },
    toggleState(name, val) {
      const next = val !== undefined ? Boolean(val) : !statesMap[name];
      if (statesMap[name] === next) return this;
      statesMap[name] = next;
      if (name === 'shuffle') {
        this.states.shuffle[next ? 'setup' : 'teardown'].call(this);
      }
      this.trigger('state:' + name, next);
      return this;
    },
    toggleShuffle() { this.toggleState('shuffle'); },
    getQueue() { return queue; },
    getCurrentQueueItem() { return queue.at(cursor); },
    getCurrentSound() { return queue.at(cursor)?.sound; },
    getQueueState() { return { currentIndex: cursor, repeatMode }; },
    cycleRepeatMode() {
      const order = [repeatModes.none, repeatModes.one, repeatModes.all];
      repeatMode = order[(order.indexOf(repeatMode) + 1) % order.length];
    },
    setRepeatMode(m) { repeatMode = m; },
    isPlaying() { return Boolean(this.getCurrentSound()?.isPlaying()); },
    pauseCurrent() { this.getCurrentSound()?.pause(); },
    playCurrent(opts = {}) {
      const s = this.getCurrentSound();
      if (s && !opts.pause) s.play(opts);
    },
    setCurrentItem(item, opts = {}) {
      const prev = this.getCurrentQueueItem();
      if (item !== prev) {
        prev?.sound?.pause();
        cursor = queue.indexOf(item);
        this.trigger(events.CHANGE_CURRENT_SOUND, { current: item.sound });
      }
      if (!opts.pause) this.playCurrent(opts);
    },
    replaceQueue(items, idx, opts = {}) {
      readerNext = endedSourceReader;
      readerPrev = endedSourceReader;
      const curSound = this.getCurrentSound();
      if (curSound && items[idx]?.sound !== curSound) curSound.pause();
      this.trigger(events.QUEUE_RESET);
      queue.reset(items, { silent: true });
      cursor = -1;
      if (idx >= 0) this.setCurrentItem(queue.at(idx), opts);
      queue.trigger('reset', queue, {});
    },
    attachSourceReaders({ next, prev }) {
      readerNext = next;
      readerPrev = prev;
    },
    playSource(source, startingSound, _ctx, opts = {}) {
      nativePlaySourceCalls++;
      const s = startingSound || new SoundModel({ id: 1, title: 'Stub 1', permalink_url: 'https://soundcloud.com/u/t1', user: { username: 'u' }, media: { transcodings: [{}] } });
      const item = new QueueItemModel({}, { sound: s, sourceInfo: source.getSourceInfo?.() || {}, index: 0, order: null });
      this.replaceQueue([item], 0, opts);
      if (this.getState('shuffle')) this.states.shuffle.setup.call(this);
    },
    playNext(opts = {}) {
      const cur = this.getCurrentQueueItem();
      if (cur && repeatMode === repeatModes.one && !opts.userInitiated) {
        this.setCurrentItem(cur, opts);
        return;
      }
      if (queue.length && cursor < queue.length - 1) {
        this.setCurrentItem(queue.at(cursor + 1), opts);
        return;
      }
      if (repeatMode === repeatModes.all && queue.length) {
        this.setCurrentItem(queue.at(0), opts);
        return;
      }
      if (statesMap.fallbackEnabled) fallbackTriggered++;
    },
  });

  queue.on('remove', (_item, _col, info) => {
    if (info.index <= cursor) cursor--;
  });
  queue.on('add', item => {
    if (queue.indexOf(item) <= cursor) cursor++;
  });

  // Webpack mock
  const webpackModules = {
    19: { exports: playManager },
    28: { exports: SoundModel },
    93: { exports: repeatModes },
    158: { exports: events },
    189: { exports: QueueItemModel },
    593: { exports: endedSourceReader },
  };
  const webpackRequire = id => webpackModules[id]?.exports;
  webpackRequire.c = webpackModules;

  const webpackJsonp = {
    push(chunk) {
      const factories = chunk[1];
      const entries = chunk[2] || [];
      for (const id of Object.keys(factories)) {
        factories[id]({}, {}, webpackRequire);
      }
      for (const [entry] of entries) {
        if (factories[entry]) factories[entry]({}, {}, webpackRequire);
      }
    },
  };

  // Mock data: 320 likes across 2 pages with duplicate ID at page boundary + 1 blocked + 1 failed
  const likesTracks = [];
  for (let i = 1; i <= 320; i++) {
    likesTracks.push({
      id: 1000 + i,
      kind: 'track',
      urn: `soundcloud:tracks:${1000 + i}`,
      title: `Liked Track ${i}`,
      permalink: `liked-track-${i}`,
      permalink_url: `https://soundcloud.com/artist/liked-track-${i}`,
      artwork_url: null,
      duration: 180000,
      full_duration: 180000,
      policy: i === 50 ? 'BLOCK' : 'ALLOW',
      state: i === 51 ? 'failed' : 'finished',
      media: { transcodings: [{ url: `https://api-v2.soundcloud.com/media/${1000 + i}` }] },
      track_authorization: 'tok',
      user: { id: 9, username: 'artist', permalink: 'artist' },
    });
  }

  // Mock playlist: 12 tracks (first 5 full, next 7 stubs) + 1 blocked
  const playlistFullTracks = [];
  for (let i = 1; i <= 12; i++) {
    playlistFullTracks.push({
      id: 5000 + i,
      kind: 'track',
      urn: `soundcloud:tracks:${5000 + i}`,
      title: `Set Track ${i}`,
      permalink: `set-track-${i}`,
      permalink_url: `https://soundcloud.com/dj/set-track-${i}`,
      artwork_url: null,
      duration: 200000,
      full_duration: 200000,
      policy: i === 11 ? 'BLOCK' : 'ALLOW',
      state: 'finished',
      media: { transcodings: [{ url: `https://api-v2.soundcloud.com/media/${5000 + i}` }] },
      track_authorization: 'tok',
      user: { id: 10, username: 'dj', permalink: 'dj' },
    });
  }

  let fetchCount = 0;
  let forceExpiredClientOnce = true;

  const mockFetch = async url => {
    fetchCount++;
    const u = new URL(String(url));
    if (u.hostname === 'api-v2.soundcloud.com') {
      const cid = u.searchParams.get('client_id');
      if (cid === 'EXPIRED_ID' && forceExpiredClientOnce) {
        forceExpiredClientOnce = false;
        return { ok: false, status: 401, json: async () => ({}) };
      }
      if (u.pathname === '/resolve') {
        const target = u.searchParams.get('url') || '';
        if (target.endsWith('/dj/sets/chill-mix')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: 777,
              kind: 'playlist',
              permalink_url: 'https://soundcloud.com/dj/sets/chill-mix',
              track_count: 12,
              tracks: playlistFullTracks.map((t, idx) => idx < 5 ? t : { id: t.id, kind: 'track' }),
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ id: 4242, kind: 'user', permalink: 'tester' }) };
      }
      if (u.pathname === '/tracks') {
        const ids = (u.searchParams.get('ids') || '').split(',').map(Number);
        return {
          ok: true,
          status: 200,
          json: async () => playlistFullTracks.filter(t => ids.includes(t.id)),
        };
      }
      if (u.pathname === '/users/4242/track_likes') {
        const cursorParam = u.searchParams.get('cursor');
        if (!cursorParam) {
          // Page 1: tracks 0..199
          return {
            ok: true,
            status: 200,
            json: async () => ({
              collection: likesTracks.slice(0, 200).map(t => ({ track: t })),
              next_href: 'https://api-v2.soundcloud.com/users/4242/track_likes?limit=200&cursor=page2',
            }),
          };
        }
        if (cursorParam === 'page2') {
          // Page 2: intentionally repeat last 5 tracks of page 1 to test cross-page dedup!
          return {
            ok: true,
            status: 200,
            json: async () => ({
              collection: likesTracks.slice(195, 320).map(t => ({ track: t })),
              next_href: null,
            }),
          };
        }
      }
    }
    if (u.hostname === 'a-v2.sndcdn.com') {
      return { ok: true, status: 200, text: async () => 'var x={client_id:"VALID_BUNDLE_CLIENT_ID_12345"};' };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };

  const createdElements = [];
  const doc = {
    readyState: 'complete',
    cookie: 'oauth_token=test_oauth_tok',
    scripts: [{ src: 'https://a-v2.sndcdn.com/assets/app.js' }],
    addEventListener(evt, fn) { addEvt(listeners, 'doc:' + evt, fn); },
    querySelectorAll(sel) {
      if (sel.includes('header__userNav')) {
        return [{ getAttribute: () => '/tester' }];
      }
      return [];
    },
    createElement(tag) {
      const el = { tagName: tag };
      createdElements.push(el);
      return el;
    },
  };

  const storageMap = new Map([['tss_last_good_client_id', 'EXPIRED_ID']]);
  const windowObj = {
    location: { href: initialUrl, origin: 'https://soundcloud.com' },
    history: {
      pushState(_s, _t, nextUrl) {
        windowObj.location.href = new URL(nextUrl, 'https://soundcloud.com').href;
      },
      replaceState(_s, _t, nextUrl) {
        windowObj.location.href = new URL(nextUrl, 'https://soundcloud.com').href;
      },
    },
    document: doc,
    localStorage: {
      getItem: k => storageMap.get(k) ?? null,
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: k => storageMap.delete(k),
    },
    webpackJsonp,
    fetch: mockFetch,
    XMLHttpRequest: function () {},
    performance: { getEntriesByType: () => [] },
    addEventListener(evt, fn) { addEvt(listeners, 'win:' + evt, fn); },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    DOMException,
    AbortController,
    Reflect,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakSet,
    Promise,
    Error,
    RegExp,
    JSON,
    decodeURIComponent,
    encodeURIComponent,
  };
  windowObj.window = windowObj;
  windowObj.unsafeWindow = windowObj;

  // Save original prototype check
  const origAudioPlay = function () {};
  windowObj.HTMLMediaElement = { prototype: { play: origAudioPlay } };

  vm.createContext(windowObj);
  vm.runInContext(scriptSource, windowObj);

  return {
    windowObj,
    playManager,
    SoundModel,
    QueueItemModel,
    repeatModes,
    createdElements,
    origAudioPlay,
    stats: () => ({
      nativeShuffleCalls,
      nativePlaySourceCalls,
      teardownErrors,
      fallbackTriggered,
      fetchCount,
    }),
  };
}

// --- Test 1: Zero custom UI & no HTMLMediaElement.prototype.play hijack ---
{
  const env = createMockEnv('https://soundcloud.com/you/likes');
  assert.equal(env.createdElements.length, 0, 'Should not create any custom UI DOM elements');
  assert.equal(env.windowObj.HTMLMediaElement.prototype.play, env.origAudioPlay, 'Should not override HTMLMediaElement.prototype.play');
  console.log('PASS Test 1: Zero custom UI & native audio untouched');
}

// --- Test 2: Toggle Shuffle ON while playing track #1 of Likes (paginated 320 likes, dupes, blocked/failed, expired client_id) ---
{
  const env = createMockEnv('https://soundcloud.com/you/likes');
  const { playManager, SoundModel, QueueItemModel } = env;

  // Simulate user clicked track #1 of Likes before enabling Shuffle
  const s1 = new SoundModel({ id: 1001, title: 'Liked Track 1', policy: 'ALLOW', state: 'finished' });
  const qi1 = new QueueItemModel({}, {
    sound: s1,
    sourceInfo: { type: 'user-likes', resourceId: 4242, resourceType: 'user' },
    index: 0,
  });
  playManager.replaceQueue([qi1], 0, { pause: false });
  assert.equal(playManager.getCurrentSound().id, 1001);
  assert.equal(playManager.isPlaying(), true);

  // Click native Shuffle button!
  playManager.toggleShuffle();
  await new Promise(r => setTimeout(r, 80));

  const queue = playManager.getQueue();
  // 320 likes minus 2 unplayable (id 1050 BLOCK, id 1051 failed) = 318 playable unique tracks!
  assert.equal(queue.length, 318, `Expected 318 unique playable tracks, got ${queue.length}`);
  assert.equal(playManager.getQueueState().currentIndex, 0, 'Current playing track remains at index 0');
  assert.equal(playManager.getCurrentSound().id, 1001, 'Current playing track 1001 was not interrupted');
  assert.equal(playManager.isPlaying(), true, 'Playback stayed active without glitch');
  assert.equal(playManager.getState('shuffle'), true, 'Native shuffle state is ON');
  assert.equal(env.stats().nativeShuffleCalls, 0, 'SoundCloud partial 20-track shuffle was bypassed');

  // Verify no duplicates in queue
  const ids = queue.map(item => item.sound.id);
  assert.equal(new Set(ids).size, 318, 'All 318 queue tracks are strictly unique (cross-page dedup worked)');

  // Verify Shuffle OFF restores original collection order cleanly
  playManager.playNext({ userInitiated: true }); // advance to #2
  playManager.playNext({ userInitiated: true }); // advance to #3
  const thirdTrackId = playManager.getCurrentSound().id;
  playManager.toggleShuffle(); // turn OFF
  assert.equal(playManager.getState('shuffle'), false);
  assert.equal(env.stats().teardownErrors, 0, 'Teardown had zero cursor errors');
  assert.equal(playManager.getCurrentSound().id, thirdTrackId, 'Current track preserved after turning shuffle off');
  const unshuffledIds = playManager.getQueue().map(it => it.sound.id);
  for (let i = 1; i < unshuffledIds.length; i++) {
    assert.ok(unshuffledIds[i] > unshuffledIds[i - 1], 'Teardown restored original collection order');
  }

  // Turn Shuffle ON again: tracks already played (1001 and the 2 others) must NOT repeat in upcoming queue!
  const alreadyHeard = new Set([1001, ids[1], ids[2]]);
  playManager.toggleShuffle();
  await new Promise(r => setTimeout(r, 80));
  const qAfter = playManager.getQueue();
  const curAfter = playManager.getQueueState().currentIndex;
  assert.equal(qAfter.length, 318, 'Still 318 unique tracks in queue');
  assert.equal(new Set(qAfter.map(it => it.sound.id)).size, 318, 'Zero duplicates after re-shuffle');
  const upcomingAfter = qAfter.slice(curAfter + 1).map(it => it.sound.id);
  for (const hId of alreadyHeard) {
    assert.equal(upcomingAfter.includes(hId), false, `Already heard track ${hId} must not repeat before cycle ends`);
  }
  console.log('PASS Test 2: Full paginated Likes shuffle, dedup, teardown & cycle integrity');
}

// --- Test 3: Playlist with stub tracks (>5), Repeat All new cycle, Repeat One, Repeat None ---
{
  const env = createMockEnv('https://soundcloud.com/dj/sets/chill-mix');
  const { playManager, repeatModes } = env;

  // Idle on playlist page -> click native Shuffle!
  playManager.toggleShuffle();
  await new Promise(r => setTimeout(r, 80));

  const queue = playManager.getQueue();
  // 12 tracks minus 1 blocked (5011) = 11 playable tracks
  assert.equal(queue.length, 11, `Expected 11 playable playlist tracks, got ${queue.length}`);
  assert.equal(playManager.isPlaying(), true, 'Starts playing first shuffled track');
  const cycle1Order = queue.map(it => it.sound.id);
  assert.equal(new Set(cycle1Order).size, 11);

  // Navigate away to /discover while playing: queue must persist!
  env.windowObj.history.pushState({}, '', '/discover');
  assert.equal(playManager.getQueue().length, 11, 'Queue preserved across SPA navigation');

  // Test Repeat ONE preserves repeating current track on natural end
  playManager.setRepeatMode(repeatModes.one);
  const beforeRepeatOne = playManager.getCurrentSound().id;
  playManager.playNext({ userInitiated: false });
  assert.equal(playManager.getCurrentSound().id, beforeRepeatOne, 'Repeat One repeats current track');

  // Advance to the very last track of cycle 1 with Repeat ALL enabled
  playManager.setRepeatMode(repeatModes.all);
  for (let step = 0; step < 10; step++) {
    playManager.playNext({ userInitiated: true });
  }
  assert.equal(playManager.getQueueState().currentIndex, 10, 'Reached last track of cycle 1');
  const lastOfCycle1 = playManager.getCurrentSound().id;

  // Finishing last track in Repeat ALL must generate a NEW Fisher-Yates cycle!
  playManager.playNext({ userInitiated: false });
  const cycle2Order = playManager.getQueue().map(it => it.sound.id);
  assert.equal(cycle2Order.length, 11, 'Cycle 2 has all 11 tracks');
  assert.equal(new Set(cycle2Order).size, 11, 'Cycle 2 has no duplicates');
  assert.notEqual(cycle2Order[0], lastOfCycle1, 'First track of cycle 2 differs from last track of cycle 1');
  assert.equal(playManager.getQueueState().currentIndex, 0, 'Cycle 2 starts at index 0');

  // Test Repeat NONE stops cleanly at end of cycle without station fallback
  playManager.setRepeatMode(repeatModes.none);
  for (let step = 0; step < 10; step++) {
    playManager.playNext({ userInitiated: true });
  }
  const lastOfCycle2 = playManager.getCurrentSound().id;
  playManager.playNext({ userInitiated: false });
  assert.equal(playManager.getCurrentSound().id, lastOfCycle2, 'Repeat None stops cleanly at end');
  assert.equal(env.stats().fallbackTriggered, 0, 'Unshuffled station fallback did not trigger');

  console.log('PASS Test 3: Playlist stub batching, Repeat One/All/None & new cycle generation');
}

// --- Test 4: Clicking Play on a Playlist while Shuffle is ALREADY ON ---
{
  const env = createMockEnv('https://soundcloud.com/dj/sets/chill-mix');
  const { playManager } = env;

  // Turn Shuffle ON first on /discover (native state), then go to playlist and click Play!
  env.windowObj.history.pushState({}, '', '/discover');
  playManager.toggleShuffle();
  assert.equal(playManager.getState('shuffle'), true);

  env.windowObj.history.pushState({}, '', '/dj/sets/chill-mix');
  const playlistSource = {
    resource_type: 'playlist',
    id: 777,
    get: k => (k === 'permalink_url' ? 'https://soundcloud.com/dj/sets/chill-mix' : ''),
    getSourceInfo: () => ({ type: 'playlist', resourceId: 777, resourceType: 'playlist' }),
  };
  playManager.playSource(playlistSource, null, { restoreUrl: '/dj/sets/chill-mix' }, {});
  await new Promise(r => setTimeout(r, 80));

  assert.equal(env.stats().nativePlaySourceCalls, 0, 'Intercepted playSource before playing unshuffled track 1');
  assert.equal(playManager.getQueue().length, 11, 'Loaded all 11 shuffled tracks via playSource hook');
  assert.equal(playManager.isPlaying(), true);
  console.log('PASS Test 4: playSource interception when Shuffle is already ON');
}

// --- Test 5: playSource WITH startingSound when Shuffle is already ON ---
{
  const env = createMockEnv('https://soundcloud.com/dj/sets/chill-mix');
  const { playManager, SoundModel } = env;

  playManager.toggleShuffle();
  assert.equal(playManager.getState('shuffle'), true);

  const clickedTrack = new SoundModel({
    id: 5005,
    title: 'Set Track 5',
    permalink_url: 'https://soundcloud.com/dj/set-track-5',
    policy: 'ALLOW',
    state: 'finished',
  });
  const playlistSource = {
    resource_type: 'playlist',
    id: 777,
    get: k => (k === 'permalink_url' ? 'https://soundcloud.com/dj/sets/chill-mix' : ''),
    getSourceInfo: () => ({ type: 'playlist', resourceId: 777, resourceType: 'playlist' }),
  };
  playManager.playSource(playlistSource, clickedTrack, { restoreUrl: '/dj/sets/chill-mix' }, {});
  assert.equal(playManager.getCurrentSound().id, 5005, 'Clicked track starts immediately');
  await new Promise(r => setTimeout(r, 80));

  const queue = playManager.getQueue();
  assert.equal(queue.length, 11, 'All 11 playable tracks loaded after startingSound');
  assert.equal(playManager.getCurrentSound().id, 5005, 'Clicked track stays playing without interruption');
  assert.equal(new Set(queue.map(it => it.sound.id)).size, 11, 'Zero duplicates in queue');
  console.log('PASS Test 5: playSource with startingSound while Shuffle is ON');
}

// --- Test 6: Infinite next_href pagination loop guard ---
{
  const env = createMockEnv('https://soundcloud.com/you/likes');
  const origFetch = env.windowObj.fetch;
  let likesCalls = 0;
  env.windowObj.fetch = async url => {
    const u = new URL(String(url));
    if (u.pathname === '/users/4242/track_likes') {
      likesCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          collection: [{
            track: {
              id: 2001, kind: 'track', title: 'Loop Track',
              permalink_url: 'https://soundcloud.com/a/loop',
              policy: 'ALLOW', state: 'finished',
              media: { transcodings: [{}] }, user: { username: 'a' },
            },
          }],
          // Repeated identical next_href cursor!
          next_href: 'https://api-v2.soundcloud.com/users/4242/track_likes?limit=200&cursor=same',
        }),
      };
    }
    return origFetch(url);
  };
  env.playManager.toggleShuffle();
  await new Promise(r => setTimeout(r, 80));
  assert.ok(likesCalls <= 2, `Loop guard stopped repeated next_href after ${likesCalls} calls`);
  assert.equal(env.playManager.getQueue().length, 1);
  console.log('PASS Test 6: Pagination loop guard prevents infinite loading');
}
