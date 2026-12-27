/**
 * Lightweight MAIN-world YouTube Player & Timedtext Bridge (MV3 content script)
 *
 * Runs strictly on youtube.com / www.youtube.com / m.youtube.com with ZERO imports and ZERO eval().
 * Layer 1: Read-only capture of YouTube player's own `/api/timedtext` and
 *          `/youtubei/v1/get_transcript` responses (fetch + XHR) which already
 *          include the valid BotGuard `pot` token / auth context.
 * Layer 2: Safe player caption-module trigger (supports CC already ON and OFF,
 *          async loadModule retry, and automatic CC state restore) + track switching.
 * Layer 3: InnerTube `/youtubei/v1/get_transcript` (using ytcfg + SAPISIDHASH)
 *          with native YouTube Transcript Panel DOM fallback.
 */
(function initNoteWordsYtMainWorld() {
  if (window.__NOTEWORDS_YT_MAIN_LOADED__) return;
  window.__NOTEWORDS_YT_MAIN_LOADED__ = true;

  const BRIDGE_SOURCE = 'notewords-yt-bridge';
  const MAIN_SOURCE = 'notewords-yt-main';
  const MAX_CAPTURED_ENTRIES = 12;
  const MAX_CAPTURED_TRANSCRIPTS = 8;

  const capturedByKey = new Map();
  const capturedTranscriptByVideoId = new Map();
  const activeAbortControllers = new Set();
  let battleEnabled = false;
  let battleGen = 0;
  let origFetch = null;
  let wrappedFetch = null;
  let origXhrOpen = null;
  let origXhrSend = null;
  let wrappedXhrOpen = null;
  let wrappedXhrSend = null;
  let temporarilyEnabledVideoId = '';
  let triggerTimers = [];

  function clearTriggerTimers() {
    for (let i = 0; i < triggerTimers.length; i += 1) {
      clearTimeout(triggerTimers[i]);
    }
    triggerTimers = [];
  }

  function scheduleTriggerTimer(fn, delayMs) {
    const id = setTimeout(() => {
      triggerTimers = triggerTimers.filter((t) => t !== id);
      if (!battleEnabled) return;
      fn();
    }, delayMs);
    triggerTimers.push(id);
    return id;
  }

  function extractRequestUrl(input) {
    if (typeof input === 'string') return input;
    if (input) {
      if (typeof URL !== 'undefined' && input instanceof URL && typeof input.href === 'string') {
        return input.href;
      }
      if (typeof input.url === 'string') return input.url;
      if (typeof input.href === 'string') return input.href;
    }
    try {
      return String(input || '');
    } catch {
      return '';
    }
  }

  function getCurrentPageVideoId() {
    try {
      const u = new URL(window.location.href);
      const path = u.pathname || '';
      if (path === '/watch') {
        const v = u.searchParams.get('v') || '';
        return /^[A-Za-z0-9_-]{6,20}$/.test(v) ? v : '';
      }
      const liveMatch = /^\/live\/([A-Za-z0-9_-]{6,20})/.exec(path);
      if (liveMatch) return liveMatch[1];
      const shortsMatch = /^\/shorts\/([A-Za-z0-9_-]{6,20})/.exec(path);
      if (shortsMatch) return shortsMatch[1];
    } catch {
      // Ignore
    }
    return '';
  }

  function parseTimedtextMeta(urlStr) {
    try {
      const u = new URL(urlStr, window.location.origin);
      if (!u.pathname.includes('/api/timedtext')) return null;
      if (u.searchParams.get('type') === 'list') return null;
      return {
        url: u.toString(),
        videoId: String(u.searchParams.get('v') || '').trim(),
        lang: String(u.searchParams.get('lang') || '').trim(),
        kind: String(u.searchParams.get('kind') || '').trim(),
      };
    } catch {
      return null;
    }
  }

  function looksLikeValidCaptionBody(body) {
    const trimmed = String(body || '').trim();
    if (trimmed.length < 10) return false;
    if (trimmed.startsWith('{')) {
      return (
        trimmed.includes('"events"') &&
        (trimmed.includes('"segs"') || trimmed.includes('"utf8"'))
      );
    }
    if (trimmed.startsWith('<')) {
      if (trimmed.includes('<transcript_list')) return false;
      return /<(?:text|p)(?:\s|>)/i.test(trimmed);
    }
    if (trimmed.startsWith('WEBVTT')) return true;
    return false;
  }

  function looksLikeValidTranscriptBody(body) {
    const trimmed = String(body || '').trim();
    if (trimmed.length < 10) return false;
    return (
      trimmed.includes('transcriptSegmentRenderer') ||
      trimmed.includes('transcriptSegmentViewModel') ||
      trimmed.includes('initialSegments')
    );
  }

  function storeCapturedPayload(meta, body) {
    if (!battleEnabled) return;
    const trimmed = String(body || '').trim();
    if (!meta?.videoId || !looksLikeValidCaptionBody(trimmed)) return;

    const trackKey = `${meta.lang}${meta.kind === 'asr' ? ':asr' : ''}`;
    const entry = {
      videoId: meta.videoId,
      lang: meta.lang,
      kind: meta.kind,
      trackKey,
      url: meta.url,
      body: trimmed,
      capturedAt: Date.now(),
    };

    const specificKey = `${meta.videoId}::${trackKey}`;
    const latestKey = `${meta.videoId}::__latest__`;

    for (const k of [specificKey, latestKey]) {
      if (capturedByKey.has(k)) capturedByKey.delete(k);
      capturedByKey.set(k, entry);
    }
    while (capturedByKey.size > MAX_CAPTURED_ENTRIES) {
      const oldest = capturedByKey.keys().next().value;
      if (oldest === undefined) break;
      capturedByKey.delete(oldest);
    }

    clearTriggerTimers();

    window.postMessage(
      {
        source: MAIN_SOURCE,
        type: 'TIMEDTEXT_CAPTURED',
        ...entry,
      },
      '*'
    );
  }

  function storeCapturedTranscript(videoId, body) {
    if (!battleEnabled) return false;
    const vid = String(videoId || getCurrentPageVideoId() || '').trim();
    const trimmed = String(body || '').trim();
    if (!vid || !looksLikeValidTranscriptBody(trimmed)) return false;

    if (capturedTranscriptByVideoId.has(vid)) {
      capturedTranscriptByVideoId.delete(vid);
    }
    capturedTranscriptByVideoId.set(vid, trimmed);
    while (capturedTranscriptByVideoId.size > MAX_CAPTURED_TRANSCRIPTS) {
      const oldest = capturedTranscriptByVideoId.keys().next().value;
      if (oldest === undefined) break;
      capturedTranscriptByVideoId.delete(oldest);
    }

    clearTriggerTimers();

    window.postMessage(
      {
        source: MAIN_SOURCE,
        type: 'GET_TRANSCRIPT_CAPTURED',
        videoId: vid,
        body: trimmed,
        capturedAt: Date.now(),
      },
      '*'
    );
    return true;
  }

  function extractXhrBodyText(xhr, onText) {
    try {
      const rt = xhr.responseType;
      if (rt === '' || rt === 'text') {
        if (typeof xhr.responseText === 'string' && xhr.responseText) {
          onText(xhr.responseText);
        }
        return;
      }
      if (rt === 'arraybuffer' && xhr.response) {
        const text = new TextDecoder('utf-8').decode(new Uint8Array(xhr.response));
        if (text) onText(text);
        return;
      }
      if (rt === 'json' && xhr.response && typeof xhr.response === 'object') {
        onText(JSON.stringify(xhr.response));
        return;
      }
      if (rt === 'document' && xhr.response?.documentElement) {
        const text = new XMLSerializer().serializeToString(xhr.response.documentElement);
        if (text) onText(text);
        return;
      }
      if (rt === 'blob' && xhr.response && typeof xhr.response.text === 'function') {
        xhr.response
          .text()
          .then((text) => {
            if (text) onText(text);
          })
          .catch(() => {});
      }
    } catch {
      // Ignore unreadable XHR response
    }
  }

  // Layer 1 (lazy): Only hook fetch/XHR while Battle Mode is explicitly active
  function installNetworkHooks() {
    if (!wrappedFetch && typeof window.fetch === 'function') {
      origFetch = window.fetch;
      wrappedFetch = function noteWordsFetchHook(input, init) {
        if (!battleEnabled) {
          return origFetch.apply(this, arguments);
        }
        const urlStr = extractRequestUrl(input);
        const meta = urlStr.includes('/api/timedtext') ? parseTimedtextMeta(urlStr) : null;
        const isGetTranscript = urlStr.includes('/youtubei/v1/get_transcript');
        const reqVideoId = isGetTranscript ? getCurrentPageVideoId() : '';
        const promise = origFetch.apply(this, arguments);
        if (meta) {
          promise
            .then((res) => {
              if (!battleEnabled || !res || !res.ok || typeof res.clone !== 'function') return;
              res
                .clone()
                .text()
                .then((text) => {
                  if (!battleEnabled) return;
                  storeCapturedPayload(meta, text);
                })
                .catch(() => {});
            })
            .catch(() => {});
        } else if (isGetTranscript) {
          promise
            .then((res) => {
              if (!battleEnabled || !res || !res.ok || typeof res.clone !== 'function') return;
              res
                .clone()
                .text()
                .then((text) => {
                  if (!battleEnabled) return;
                  storeCapturedTranscript(reqVideoId, text);
                })
                .catch(() => {});
            })
            .catch(() => {});
        }
        return promise;
      };
      window.fetch = wrappedFetch;
    }

    if (
      !wrappedXhrOpen &&
      !wrappedXhrSend &&
      typeof XMLHttpRequest.prototype.open === 'function' &&
      typeof XMLHttpRequest.prototype.send === 'function'
    ) {
      origXhrOpen = XMLHttpRequest.prototype.open;
      origXhrSend = XMLHttpRequest.prototype.send;
      wrappedXhrOpen = function noteWordsXhrOpen(method, url) {
        if (!battleEnabled) {
          return origXhrOpen.apply(this, arguments);
        }
        try {
          const urlStr = extractRequestUrl(url);
          this.__nwTimedtextMeta = urlStr.includes('/api/timedtext')
            ? parseTimedtextMeta(urlStr)
            : null;
          this.__nwGetTranscriptVideoId = urlStr.includes('/youtubei/v1/get_transcript')
            ? getCurrentPageVideoId()
            : '';
        } catch {
          this.__nwTimedtextMeta = null;
          this.__nwGetTranscriptVideoId = '';
        }
        return origXhrOpen.apply(this, arguments);
      };
      wrappedXhrSend = function noteWordsXhrSend() {
        if (!battleEnabled) {
          return origXhrSend.apply(this, arguments);
        }
        const meta = this.__nwTimedtextMeta;
        const transcriptVid = this.__nwGetTranscriptVideoId;
        if (meta) {
          this.addEventListener(
            'load',
            function onLoad() {
              if (!battleEnabled) return;
              if (this.status >= 200 && this.status < 300) {
                extractXhrBodyText(this, (text) => storeCapturedPayload(meta, text));
              }
            },
            { once: true }
          );
        } else if (transcriptVid) {
          this.addEventListener(
            'load',
            function onTranscriptLoad() {
              if (!battleEnabled) return;
              if (this.status >= 200 && this.status < 300) {
                extractXhrBodyText(this, (text) =>
                  storeCapturedTranscript(transcriptVid, text)
                );
              }
            },
            { once: true }
          );
        }
        return origXhrSend.apply(this, arguments);
      };
      XMLHttpRequest.prototype.open = wrappedXhrOpen;
      XMLHttpRequest.prototype.send = wrappedXhrSend;
    }
  }

  function uninstallNetworkHooks() {
    if (wrappedFetch && window.fetch === wrappedFetch) {
      window.fetch = origFetch;
      wrappedFetch = null;
      origFetch = null;
    }
    if (wrappedXhrOpen && XMLHttpRequest.prototype.open === wrappedXhrOpen) {
      XMLHttpRequest.prototype.open = origXhrOpen;
      wrappedXhrOpen = null;
      origXhrOpen = null;
    }
    if (wrappedXhrSend && XMLHttpRequest.prototype.send === wrappedXhrSend) {
      XMLHttpRequest.prototype.send = origXhrSend;
      wrappedXhrSend = null;
      origXhrSend = null;
    }
  }

  function setBattleEnabled(nextActive) {
    if (Boolean(nextActive)) {
      battleEnabled = true;
      battleGen += 1;
      installNetworkHooks();
      return;
    }
    battleEnabled = false;
    battleGen += 1;
    clearTriggerTimers();
    if (temporarilyEnabledVideoId) {
      restoreCaptionsState(temporarilyEnabledVideoId);
    }
    for (const ctrl of activeAbortControllers) {
      try {
        ctrl.abort();
      } catch {
        // Ignore abort errors
      }
    }
    activeAbortControllers.clear();
    capturedByKey.clear();
    capturedTranscriptByVideoId.clear();
    uninstallNetworkHooks();
  }

  function getCapturedPayloadsForVideo(videoId) {
    if (!videoId) return [];
    const out = [];
    const seen = new Set();
    for (const entry of capturedByKey.values()) {
      if (entry.videoId !== videoId) continue;
      if (seen.has(entry.trackKey)) continue;
      seen.add(entry.trackKey);
      out.push(entry);
    }
    return out;
  }

  function getLiveTimedtextUrls(videoId) {
    const urls = [];
    try {
      const entries = performance.getEntriesByType('resource') || [];
      for (let i = entries.length - 1; i >= 0 && urls.length < 10; i -= 1) {
        const name = String(entries[i]?.name || '');
        if (!name.includes('/api/timedtext')) continue;
        if (name.includes('type=list')) continue;
        if (videoId && !name.includes(`v=${videoId}`)) continue;
        if (!urls.includes(name)) urls.push(name);
      }
    } catch {
      // Ignore performance API errors
    }
    return urls;
  }

  function readPlayerData(requestedVideoId) {
    let playerResponse = null;

    // 1. Live YouTube player API (always reflects SPA navigations in 0ms)
    try {
      const playerEl = document.querySelector('#movie_player');
      if (playerEl && typeof playerEl.getPlayerResponse === 'function') {
        const live = playerEl.getPlayerResponse();
        if (
          live &&
          (!requestedVideoId || live?.videoDetails?.videoId === requestedVideoId)
        ) {
          playerResponse = live;
        }
      }
    } catch {
      // Ignore player API errors
    }

    // 2. Fallback to initial player response global if videoId matches
    if (!playerResponse) {
      try {
        const init = window.ytInitialPlayerResponse;
        if (
          init &&
          (!requestedVideoId || init?.videoDetails?.videoId === requestedVideoId)
        ) {
          playerResponse = init;
        }
      } catch {
        // Ignore
      }
    }

    const rawTracks =
      playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    const captionTracks = Array.isArray(rawTracks)
      ? rawTracks.map((tr) => ({
          baseUrl: String(tr?.baseUrl || ''),
          languageCode: String(tr?.languageCode || ''),
          kind: String(tr?.kind || ''),
          name: {
            simpleText: String(
              tr?.name?.simpleText ||
                (Array.isArray(tr?.name?.runs)
                  ? tr.name.runs.map((r) => r?.text || '').join('')
                  : '') ||
                ''
            ),
          },
        }))
      : [];

    const resolvedVideoId = String(
      playerResponse?.videoDetails?.videoId || requestedVideoId || ''
    );

    return {
      videoId: resolvedVideoId,
      title: String(playerResponse?.videoDetails?.title || '').slice(0, 140),
      captionTracks,
      liveTimedtextUrls: getLiveTimedtextUrls(resolvedVideoId),
      capturedPayloads: getCapturedPayloadsForVideo(resolvedVideoId),
      capturedTranscript: capturedTranscriptByVideoId.get(resolvedVideoId) || '',
    };
  }

  function findPlayerTrackOption(playerEl, languageCode = '', kind = '') {
    const wantsKind = String(kind || '').trim();
    const wantsLang = String(languageCode || '').trim();
    const wantsBase = wantsLang.split('-')[0].toLowerCase();
    try {
      if (playerEl && typeof playerEl.getOption === 'function') {
        const tracklist = playerEl.getOption('captions', 'tracklist');
        if (Array.isArray(tracklist) && tracklist.length > 0) {
          if (wantsLang) {
            const exact = tracklist.find((t) => {
              if (!t || t.languageCode !== wantsLang) return false;
              const tKind = String(t.kind || '').trim();
              if (wantsKind) return tKind === wantsKind;
              return tKind !== 'asr';
            });
            if (exact) return exact;

            const exactLang = tracklist.find((t) => t && t.languageCode === wantsLang);
            if (exactLang) return exactLang;

            const prefixMatch = tracklist.find((t) => {
              if (!t || typeof t.languageCode !== 'string') return false;
              return t.languageCode.split('-')[0].toLowerCase() === wantsBase;
            });
            if (prefixMatch) return prefixMatch;
          }
          return tracklist[0];
        }
      }
    } catch {
      // Ignore getOption failures
    }
    if (!wantsLang) return null;
    const fallback = { languageCode: wantsLang };
    if (wantsKind) fallback.kind = wantsKind;
    return fallback;
  }

  function applyTrackOption(playerEl, languageCode = '', kind = '') {
    if (!playerEl) return;
    try {
      if (typeof playerEl.loadModule === 'function') {
        playerEl.loadModule('captions');
      }
      const targetTrack = findPlayerTrackOption(playerEl, languageCode, kind);
      if (targetTrack && typeof playerEl.setOption === 'function') {
        playerEl.setOption('captions', 'track', targetTrack);
      }
    } catch {
      // Ignore
    }
  }

  function getMainPlayerEl() {
    return document.querySelector('#movie_player');
  }

  function getMainCcButton() {
    const playerEl = getMainPlayerEl();
    return (
      (playerEl && playerEl.querySelector('.ytp-subtitles-button')) ||
      document.querySelector('.ytp-subtitles-button')
    );
  }

  function triggerPlayerCaptions(videoId, languageCode = '', kind = '') {
    if (!battleEnabled) return;
    clearTriggerTimers();

    const beforeCount = getCapturedPayloadsForVideo(videoId).length;
    const playerEl = getMainPlayerEl();
    const ccBtn = getMainCcButton();
    const wasOn = Boolean(ccBtn && ccBtn.getAttribute('aria-pressed') === 'true');
    const wasOff = Boolean(ccBtn && ccBtn.getAttribute('aria-pressed') === 'false');

    const hasNewCapture = () => getCapturedPayloadsForVideo(videoId).length > beforeCount;

    if (playerEl) {
      try {
        if (typeof playerEl.loadModule === 'function') {
          playerEl.loadModule('captions');
        }
      } catch {
        // Ignore
      }
    }

    if (wasOn) {
      // CC is already ON — player caches active track in RAM, so force a clean reload
      try {
        if (playerEl && typeof playerEl.setOption === 'function') {
          playerEl.setOption('captions', 'track', {});
        }
      } catch {
        // Ignore
      }
      scheduleTriggerTimer(() => {
        applyTrackOption(getMainPlayerEl(), languageCode, kind);
      }, 140);
      scheduleTriggerTimer(() => {
        if (hasNewCapture()) return;
        applyTrackOption(getMainPlayerEl(), languageCode, kind);
      }, 350);
      scheduleTriggerTimer(() => {
        if (hasNewCapture()) return;
        const btn = getMainCcButton();
        if (!btn) return;
        // Toggle OFF then immediately back ON (do NOT set temporarilyEnabledVideoId since user had CC on)
        if (btn.getAttribute('aria-pressed') === 'true') {
          btn.click();
          scheduleTriggerTimer(() => {
            const btnAgain = getMainCcButton();
            if (btnAgain && btnAgain.getAttribute('aria-pressed') === 'false') {
              btnAgain.click();
            }
          }, 200);
        }
      }, 700);
      return;
    }

    // CC is OFF (or CC button missing)
    applyTrackOption(playerEl, languageCode, kind);
    scheduleTriggerTimer(() => {
      if (hasNewCapture()) return;
      applyTrackOption(getMainPlayerEl(), languageCode, kind);
    }, 260);

    if (wasOff) {
      scheduleTriggerTimer(() => {
        if (hasNewCapture()) return;
        const btn = getMainCcButton();
        if (btn && btn.getAttribute('aria-pressed') === 'false') {
          temporarilyEnabledVideoId = videoId;
          btn.click();
        }
      }, 650);
    }
  }

  function restoreCaptionsState(videoId) {
    clearTriggerTimers();
    if (!videoId || temporarilyEnabledVideoId !== videoId) return;
    temporarilyEnabledVideoId = '';
    const ccBtn = getMainCcButton();
    if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'true') {
      ccBtn.click();
    }
  }

  function switchPlayerTrack(languageCode, kind = '') {
    if (!battleEnabled || !languageCode) return;
    const playerEl = document.querySelector('#movie_player');
    if (!playerEl) return;
    applyTrackOption(playerEl, languageCode, kind);
    scheduleTriggerTimer(() => {
      applyTrackOption(document.querySelector('#movie_player'), languageCode, kind);
    }, 220);
  }

  function extractJsonObjectAfterMarker(source, markerRegex) {
    const match = markerRegex.exec(source);
    if (!match) return null;
    const startIdx = source.indexOf('{', match.index + match[0].length - 1);
    if (startIdx < 0) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < source.length; i += 1) {
      const ch = source[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(source.slice(startIdx, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  function findTranscriptParamsInObject(root, maxDepth = 25) {
    if (!root || typeof root !== 'object') return '';
    const seen = new WeakSet();
    const stack = [{ node: root, depth: 0 }];
    while (stack.length > 0) {
      const { node, depth } = stack.pop();
      if (!node || typeof node !== 'object' || depth > maxDepth) continue;
      if (seen.has(node)) continue;
      seen.add(node);

      if (
        node.getTranscriptEndpoint &&
        typeof node.getTranscriptEndpoint.params === 'string' &&
        node.getTranscriptEndpoint.params
      ) {
        return node.getTranscriptEndpoint.params;
      }

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i -= 1) {
          const item = node[i];
          if (item && typeof item === 'object') {
            stack.push({ node: item, depth: depth + 1 });
          }
        }
      } else {
        const keys = Object.keys(node);
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const k = keys[i];
          const val = node[k];
          if (val && typeof val === 'object') {
            stack.push({ node: val, depth: depth + 1 });
          }
        }
      }
    }
    return '';
  }

  function initialDataMatchesVideoId(data, videoId) {
    if (!data || !videoId) return Boolean(data);
    try {
      const endpointVid =
        data?.currentVideoEndpoint?.watchEndpoint?.videoId ||
        data?.playerOverlays?.playerOverlayRenderer?.videoDetails?.playerOverlayVideoDetailsRenderer?.title?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId ||
        '';
      if (endpointVid) return endpointVid === videoId;
      const onPageVid = getCurrentPageVideoId();
      if (onPageVid && onPageVid === videoId) return true;
    } catch {
      // Ignore
    }
    return false;
  }

  function findTranscriptParams(videoId) {
    try {
      const flexy = document.querySelector('ytd-watch-flexy');
      if (flexy?.data && initialDataMatchesVideoId(flexy.data, videoId)) {
        const found = findTranscriptParamsInObject(flexy.data);
        if (found) return found;
      }
    } catch {
      // Ignore
    }

    try {
      if (window.ytInitialData && initialDataMatchesVideoId(window.ytInitialData, videoId)) {
        const found = findTranscriptParamsInObject(window.ytInitialData);
        if (found) return found;
      }
    } catch {
      // Ignore
    }

    try {
      const scripts = document.scripts || [];
      for (let i = 0; i < scripts.length; i += 1) {
        const txt = scripts[i].textContent || '';
        if (!txt.includes('getTranscriptEndpoint') || !txt.includes('ytInitialData')) {
          continue;
        }
        const parsed = extractJsonObjectAfterMarker(txt, /ytInitialData\s*=\s*\{/);
        if (parsed && initialDataMatchesVideoId(parsed, videoId)) {
          const found = findTranscriptParamsInObject(parsed);
          if (found) return found;
        }
      }
    } catch {
      // Ignore
    }
    return '';
  }

  function getCookieValue(name) {
    try {
      const parts = String(document.cookie || '').split(';');
      const prefix = `${name}=`;
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i].trim();
        if (p.startsWith(prefix)) return p.slice(prefix.length);
      }
    } catch {
      // Ignore
    }
    return '';
  }

  async function buildSapisidHashHeader() {
    const sapisid = getCookieValue('SAPISID') || getCookieValue('__Secure-3PAPISID');
    if (!sapisid || !window.crypto?.subtle?.digest) return '';
    try {
      const origin = window.location.origin;
      const ts = Math.floor(Date.now() / 1000);
      const raw = `${ts} ${sapisid} ${origin}`;
      const buf = await window.crypto.subtle.digest(
        'SHA-1',
        new TextEncoder().encode(raw)
      );
      const hex = Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `SAPISIDHASH ${ts}_${hex}`;
    } catch {
      return '';
    }
  }

  async function fetchInnerTubeTranscript(videoId) {
    if (!battleEnabled) return '';
    const existing = capturedTranscriptByVideoId.get(videoId);
    if (existing) return existing;

    const params = findTranscriptParams(videoId);
    if (!params) return '';

    const ytcfg = window.ytcfg;
    const apiKey = String(ytcfg?.get?.('INNERTUBE_API_KEY') || '').trim();
    const context = ytcfg?.get?.('INNERTUBE_CONTEXT') || null;
    const fetchFn = origFetch || window.fetch;
    if (!apiKey || !context || typeof fetchFn !== 'function') return '';

    const clientName = ytcfg?.get?.('INNERTUBE_CLIENT_NAME');
    const clientVer = ytcfg?.get?.('INNERTUBE_CLIENT_VERSION');
    const sessionIndex = ytcfg?.get?.('SESSION_INDEX');
    const delegatedSessionId = ytcfg?.get?.('DELEGATED_SESSION_ID');

    const headers = {
      'Content-Type': 'application/json',
      'X-Origin': window.location.origin,
    };
    if (clientName !== undefined && clientName !== null && clientName !== '') {
      headers['X-Youtube-Client-Name'] = String(clientName);
    }
    if (clientVer) {
      headers['X-Youtube-Client-Version'] = String(clientVer);
    }
    if (sessionIndex !== undefined && sessionIndex !== null && sessionIndex !== '') {
      headers['X-Goog-AuthUser'] = String(sessionIndex);
    }
    if (delegatedSessionId) {
      headers['X-Goog-PageId'] = String(delegatedSessionId);
    }
    const authHeader = await buildSapisidHashHeader();
    if (!battleEnabled) return '';
    if (authHeader) {
      headers.Authorization = authHeader;
    }

    const ctrl = new AbortController();
    activeAbortControllers.add(ctrl);
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetchFn(
        `/youtubei/v1/get_transcript?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({ context, params }),
          signal: ctrl.signal,
        }
      );
      if (!battleEnabled || !res || !res.ok) return '';
      const text = await res.text();
      if (!battleEnabled) return '';
      if (looksLikeValidTranscriptBody(text)) {
        storeCapturedTranscript(videoId, text);
        return text;
      }
      return '';
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
      activeAbortControllers.delete(ctrl);
    }
  }

  function readTranscriptDomSegments() {
    const segments = [];
    try {
      const modernRows = document.querySelectorAll('transcript-segment-view-model');
      if (modernRows && modernRows.length > 0) {
        modernRows.forEach((row) => {
          const ts = String(
            row.querySelector('.ytwTranscriptSegmentViewModelTimestamp')?.textContent || ''
          ).trim();
          const text = String(
            row.querySelector('span[role="text"], .yt-core-attributed-string')?.textContent || ''
          )
            .replace(/\s+/g, ' ')
            .trim();
          if (text) segments.push({ timestamp: ts, text });
        });
        if (segments.length > 0) return segments;
      }

      const legacyRows = document.querySelectorAll('ytd-transcript-segment-renderer');
      if (legacyRows && legacyRows.length > 0) {
        legacyRows.forEach((row) => {
          const ts = String(row.querySelector('.segment-timestamp')?.textContent || '').trim();
          const text = String(row.querySelector('.segment-text')?.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
          if (text) segments.push({ timestamp: ts, text });
        });
      }
    } catch {
      // Ignore DOM read errors
    }
    return segments;
  }

  function findOpenTranscriptButton() {
    try {
      return document.querySelector(
        'ytd-video-description-transcript-section-renderer button, button[aria-label*="transcript" i], button[aria-label*="bản chép lời" i]'
      );
    } catch {
      return null;
    }
  }

  function closeTranscriptPanelIfOpen() {
    try {
      const closeBtn = document.querySelector(
        'ytd-engagement-panel-section-list-renderer[target-id*="transcript"] #visibility-button button'
      );
      if (closeBtn && typeof closeBtn.click === 'function') {
        closeBtn.click();
      }
    } catch {
      // Ignore
    }
  }

  async function runTranscriptFallback(videoId, gen) {
    if (!battleEnabled || gen !== battleGen) {
      return { ok: false, kind: '', body: '', segments: [] };
    }

    // Step 3a: InnerTube get_transcript
    const innerTubeBody = await fetchInnerTubeTranscript(videoId);
    if (!battleEnabled || gen !== battleGen) {
      return { ok: false, kind: '', body: '', segments: [] };
    }
    if (innerTubeBody) {
      return { ok: true, kind: 'innertube', body: innerTubeBody, segments: [] };
    }

    // Step 3b: Existing DOM transcript panel segments
    const existingDom = readTranscriptDomSegments();
    if (existingDom.length > 0) {
      return { ok: true, kind: 'dom', body: '', segments: existingDom };
    }

    // Step 3c: Briefly open YouTube's transcript panel to trigger get_transcript / DOM render
    // Skip in fullscreen because YouTube hides the description transcript section there
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      return { ok: false, kind: '', body: '', segments: [] };
    }
    const btn = findOpenTranscriptButton();
    if (!btn || typeof btn.click !== 'function') {
      return { ok: false, kind: '', body: '', segments: [] };
    }

    let openedByUs = false;
    try {
      btn.click();
      openedByUs = true;
    } catch {
      return { ok: false, kind: '', body: '', segments: [] };
    }

    const deadline = Date.now() + 2400;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      if (!battleEnabled || gen !== battleGen) {
        if (openedByUs) closeTranscriptPanelIfOpen();
        return { ok: false, kind: '', body: '', segments: [] };
      }
      const captured = capturedTranscriptByVideoId.get(videoId);
      if (captured) {
        if (openedByUs) closeTranscriptPanelIfOpen();
        return { ok: true, kind: 'innertube', body: captured, segments: [] };
      }
      const domSegs = readTranscriptDomSegments();
      if (domSegs.length > 0) {
        if (openedByUs) closeTranscriptPanelIfOpen();
        return { ok: true, kind: 'dom', body: '', segments: domSegs };
      }
    }

    if (openedByUs) closeTranscriptPanelIfOpen();
    return { ok: false, kind: '', body: '', segments: [] };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== BRIDGE_SOURCE) return;

    if (data.type === 'SET_BATTLE_ACTIVE') {
      setBattleEnabled(Boolean(data.active));
      return;
    }

    if (data.type === 'RESTORE_CAPTIONS_STATE') {
      restoreCaptionsState(String(data.videoId || '').trim());
      return;
    }

    if (data.type === 'REQUEST_PLAYER_DATA') {
      const reqId = data.reqId;
      if (!battleEnabled) {
        window.postMessage(
          {
            source: MAIN_SOURCE,
            type: 'PLAYER_DATA',
            reqId,
            videoId: '',
            title: '',
            captionTracks: [],
            liveTimedtextUrls: [],
            capturedPayloads: [],
            capturedTranscript: '',
          },
          '*'
        );
        return;
      }
      const videoId = String(data.videoId || '').trim();
      const payload = readPlayerData(videoId);
      window.postMessage(
        {
          source: MAIN_SOURCE,
          type: 'PLAYER_DATA',
          reqId,
          ...payload,
        },
        '*'
      );
      return;
    }

    if (!battleEnabled) {
      if (data.type === 'FETCH_TIMEDTEXT_IN_MAIN') {
        window.postMessage(
          { source: MAIN_SOURCE, type: 'MAIN_FETCH_RESULT', reqId: data.reqId, ok: false, body: '' },
          '*'
        );
      } else if (data.type === 'REQUEST_YT_TRANSCRIPT_FALLBACK') {
        window.postMessage(
          {
            source: MAIN_SOURCE,
            type: 'YT_TRANSCRIPT_FALLBACK_RESULT',
            reqId: data.reqId,
            ok: false,
            kind: '',
            body: '',
            segments: [],
          },
          '*'
        );
      }
      return;
    }

    if (data.type === 'REQUEST_TRIGGER_CAPTIONS') {
      triggerPlayerCaptions(
        String(data.videoId || '').trim(),
        String(data.languageCode || '').trim(),
        String(data.kind || '').trim()
      );
      return;
    }

    if (data.type === 'REQUEST_SWITCH_TRACK') {
      switchPlayerTrack(
        String(data.languageCode || '').trim(),
        String(data.kind || '').trim()
      );
      return;
    }

    if (data.type === 'FETCH_TIMEDTEXT_IN_MAIN') {
      const reqId = data.reqId;
      const url = String(data.url || '').trim();
      const fetchFn = origFetch || window.fetch;
      if (!url || typeof fetchFn !== 'function') {
        window.postMessage(
          { source: MAIN_SOURCE, type: 'MAIN_FETCH_RESULT', reqId, ok: false, body: '' },
          '*'
        );
        return;
      }
      const ctrl = new AbortController();
      activeAbortControllers.add(ctrl);
      const timer = setTimeout(() => ctrl.abort(), 5000);
      fetchFn(url, { credentials: 'include', signal: ctrl.signal })
        .then(async (res) => {
          const ok = Boolean(battleEnabled && res && res.ok);
          const body = ok ? await res.text() : '';
          window.postMessage(
            {
              source: MAIN_SOURCE,
              type: 'MAIN_FETCH_RESULT',
              reqId,
              ok: Boolean(battleEnabled && ok),
              body: battleEnabled ? body : '',
            },
            '*'
          );
        })
        .catch(() => {
          window.postMessage(
            { source: MAIN_SOURCE, type: 'MAIN_FETCH_RESULT', reqId, ok: false, body: '' },
            '*'
          );
        })
        .finally(() => {
          clearTimeout(timer);
          activeAbortControllers.delete(ctrl);
        });
      return;
    }

    if (data.type === 'REQUEST_YT_TRANSCRIPT_FALLBACK') {
      const reqId = data.reqId;
      const videoId = String(data.videoId || getCurrentPageVideoId() || '').trim();
      runTranscriptFallback(videoId, battleGen)
        .then((res) => {
          window.postMessage(
            {
              source: MAIN_SOURCE,
              type: 'YT_TRANSCRIPT_FALLBACK_RESULT',
              reqId,
              ...res,
            },
            '*'
          );
        })
        .catch(() => {
          window.postMessage(
            {
              source: MAIN_SOURCE,
              type: 'YT_TRANSCRIPT_FALLBACK_RESULT',
              reqId,
              ok: false,
              kind: '',
              body: '',
              segments: [],
            },
            '*'
          );
        });
    }
  });
})();
