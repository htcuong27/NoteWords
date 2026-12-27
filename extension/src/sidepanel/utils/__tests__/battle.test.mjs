import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  MAX_UNDO_DEPTH,
  createUndoState,
  pushHistory,
  stepUndo,
  stepRedo,
} from '../undoStack.js';
import { detectContextPhrase } from '../../../background/battleAnalyzer.js';
import {
  cleanSelectedPhrase,
  computeHoverTooltipPosition,
  computeTranscriptRenderWindow,
  mergeTranscriptChunk,
  shouldEnableHoverLookup,
} from '../transcriptStream.js';
import { extractPhraseAroundWord } from '../../../content/contextExtractor.js';
import {
  buildWordIndex,
  findMatchesInText,
  shouldSkipHighlightWord,
} from '../../../content/webHighlighter.js';
import {
  createYouTubeBridge,
  findMatchingLiveTimedtextUrl,
  getYouTubeVideoId,
  parseDomTranscriptSegments,
  parseInnerTubeTranscriptCues,
  parseJson3Cues,
  parseTimestampToSeconds,
  parseWebVttCues,
} from '../../../content/youtubeBridge.js';

test('undoStack enforces MAX_UNDO_DEPTH of 3 and supports undo/redo cleanly', () => {
  assert.equal(MAX_UNDO_DEPTH, 3);

  let state = createUndoState();
  for (let i = 1; i <= 5; i += 1) {
    state = pushHistory(state, { id: i });
  }
  assert.equal(state.undoStack.length, 3);
  assert.deepEqual(
    state.undoStack.map((x) => x.id),
    [3, 4, 5]
  );
  assert.equal(state.redoStack.length, 0);

  const u1 = stepUndo(state);
  assert.deepEqual(u1.action, { id: 5 });
  const u2 = stepUndo(u1.nextState);
  assert.deepEqual(u2.action, { id: 4 });
  const u3 = stepUndo(u2.nextState);
  assert.deepEqual(u3.action, { id: 3 });
  const u4 = stepUndo(u3.nextState);
  assert.equal(u4.action, null);
  assert.equal(u3.nextState.redoStack.length, 3);

  const r1 = stepRedo(u3.nextState);
  assert.deepEqual(r1.action, { id: 3 });
  const r2 = stepRedo(r1.nextState);
  assert.deepEqual(r2.action, { id: 4 });

  // New push clears redoStack
  const afterPush = pushHistory(r2.nextState, { id: 99 });
  assert.equal(afterPush.redoStack.length, 0);
  assert.deepEqual(
    afterPush.undoStack.map((x) => x.id),
    [3, 4, 99]
  );
});

test('detectContextPhrase detects idioms, phrasal verbs, and rejects plain words', () => {
  const idiom = detectContextPhrase(
    'toll',
    'The crisis could take a heavy toll on local businesses.'
  );
  assert.ok(idiom);
  assert.equal(idiom.kind, 'idiom');
  assert.equal(idiom.phrase.toLowerCase(), 'take a heavy toll on');

  const phrasal = detectContextPhrase(
    'shore',
    'Central banks acted quickly to shore up investor confidence.'
  );
  assert.ok(phrasal);
  assert.equal(phrasal.kind, 'phrasal');
  assert.equal(phrasal.phrase.toLowerCase(), 'shore up');

  const sepPhrasal = detectContextPhrase(
    'figure',
    'We need to figure it out before Friday.'
  );
  assert.ok(sepPhrasal);
  assert.equal(sepPhrasal.kind, 'phrasal');
  assert.equal(sepPhrasal.phrase.toLowerCase(), 'figure it out');

  const reverseParticle = detectContextPhrase(
    'up',
    'They plan to shore up reserves.'
  );
  assert.ok(reverseParticle);
  assert.equal(reverseParticle.phrase.toLowerCase(), 'shore up');

  const none = detectContextPhrase(
    'resilient',
    'The economy proved remarkably resilient last quarter.'
  );
  assert.equal(none, null);
});

test('mergeTranscriptChunk deduplicates and sorts priority-first chunks chronologically', () => {
  const priority = [
    { id: 'c3', startSec: 100, endSec: 105, text: 'middle one' },
    { id: 'c4', startSec: 120, endSec: 125, text: 'middle two' },
  ];
  const later = [
    { id: 'c4', startSec: 120, endSec: 125, text: 'middle two' },
    { id: 'c5', startSec: 160, endSec: 165, text: 'later one' },
  ];
  const earlier = [
    { id: 'c1', startSec: 0, endSec: 5, text: 'start one' },
    { id: 'c2', startSec: 40, endSec: 45, text: 'start two' },
  ];

  const step1 = mergeTranscriptChunk(priority, later);
  const step2 = mergeTranscriptChunk(step1, earlier);
  assert.deepEqual(
    step2.map((c) => c.id),
    ['c1', 'c2', 'c3', 'c4', 'c5']
  );
});

test('computeTranscriptRenderWindow shows all for short lists and windows long videos', () => {
  const shortWin = computeTranscriptRenderWindow(40, 10);
  assert.deepEqual(shortWin, {
    startIdx: 0,
    endIdx: 40,
    hasEarlier: false,
    hasLater: false,
  });

  const longWin = computeTranscriptRenderWindow(500, 200, { before: 55, after: 75 });
  assert.equal(longWin.startIdx, 145);
  assert.equal(longWin.endIdx, 276);
  assert.equal(longWin.hasEarlier, true);
  assert.equal(longWin.hasLater, true);

  const expanded = computeTranscriptRenderWindow(500, 200, {
    before: 55,
    after: 75,
    extraBefore: 150,
    extraAfter: 250,
  });
  assert.equal(expanded.startIdx, 0);
  assert.equal(expanded.endIdx, 500);
  assert.equal(expanded.hasEarlier, false);
  assert.equal(expanded.hasLater, false);
});

test('extractPhraseAroundWord returns concise local phrases for Battle Mode articles', () => {
  const commaClause = extractPhraseAroundWord(
    'Although the global market remained volatile, central banks acted quickly to shore up investor confidence, and analysts welcomed the move.',
    'shore'
  );
  assert.equal(commaClause, 'quickly to shore up investor confidence');

  const idiomClause = extractPhraseAroundWord(
    'The prolonged downturn could take a heavy toll on local businesses across the region.',
    'toll'
  );
  assert.equal(idiomClause, 'a heavy toll on local businesses');

  const trimmedEdges = extractPhraseAroundWord(
    'Because the system was resilient, engineers kept it running.',
    'resilient'
  );
  assert.equal(trimmedEdges, 'system was resilient');

  const shortSentence = extractPhraseAroundWord(
    'Prices surged overnight.',
    'surged'
  );
  assert.equal(shortSentence, 'Prices surged overnight');

  const trailingArticle = extractPhraseAroundWord(
    'Analysts praised resilient growth across the sector.',
    'resilient'
  );
  assert.equal(trailingArticle, 'Analysts praised resilient growth across');
});

test('shouldSkipHighlightWord and buildWordIndex hide remembered and reviewed-today words', () => {
  const today = '2026-12-25';
  const remembered = { id: '1', word: 'resilient', nextReviewDate: '2026-12-28', lastReviewedAt: '2026-12-20T10:00:00Z' };
  const reviewedTodayLeech = { id: '2', word: 'ubiquitous', isLeech: true, nextReviewDate: '2026-12-25', lastReviewedAt: '2026-12-25T08:00:00' };
  const dismissed = { id: '3', word: 'bolster', nextReviewDate: '2026-12-25' };
  const activeDue = { id: '4', word: 'mitigate', nextReviewDate: '2026-12-25', lastReviewedAt: '2026-12-20T10:00:00Z' };

  assert.equal(shouldSkipHighlightWord(remembered, { todayStr: today }), true);
  assert.equal(shouldSkipHighlightWord(reviewedTodayLeech, { todayStr: today }), true);
  assert.equal(shouldSkipHighlightWord(dismissed, { todayStr: today, dismissedIds: new Set(['3']) }), true);
  assert.equal(shouldSkipHighlightWord(activeDue, { todayStr: today }), false);

  const indexAll = buildWordIndex(
    [remembered, reviewedTodayLeech, dismissed, activeDue],
    'all',
    new Set(['3']),
    new Set(),
    today
  );
  assert.equal(indexAll.singleMap.has('resilient'), false);
  assert.equal(indexAll.singleMap.has('ubiquitous'), false);
  assert.equal(indexAll.singleMap.has('bolster'), false);
  assert.equal(indexAll.singleMap.has('mitigate'), true);
});

test('findMatchesInText always prioritizes multi-word phrases over contained single words', () => {
  const today = '2026-12-25';
  const words = [
    { id: '1', word: 'shore', nextReviewDate: today },
    { id: '2', word: 'shore up', nextReviewDate: today },
    { id: '3', word: 'take', nextReviewDate: today },
    { id: '4', word: 'toll', nextReviewDate: today },
    { id: '5', word: 'take a toll on', nextReviewDate: today },
  ];

  const index = buildWordIndex(words, 'due_only', new Set(), new Set(), today);

  const m1 = findMatchesInText('They shored   up confidence near the shore.', index);
  assert.deepEqual(
    m1.map((m) => ({ text: m.text, word: m.entry.item.word })),
    [
      { text: 'shored   up', word: 'shore up' },
      { text: 'shore', word: 'shore' },
    ]
  );

  const m2 = findMatchesInText('The crisis took a toll on families and forced them to take action.', index);
  assert.deepEqual(
    m2.map((m) => ({ text: m.text, word: m.entry.item.word })),
    [
      { text: 'took a toll on', word: 'take a toll on' },
      { text: 'take', word: 'take' },
    ]
  );
});

test('getYouTubeVideoId supports /watch, /live, /shorts, m.youtube.com, and rejects invalid URLs', () => {
  assert.equal(getYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12s'), 'dQw4w9WgXcQ');
  assert.equal(getYouTubeVideoId('https://m.youtube.com/watch?v=abcDEF_1234'), 'abcDEF_1234');
  assert.equal(getYouTubeVideoId('https://youtube.com/live/LiveId12345?feature=share'), 'LiveId12345');
  assert.equal(getYouTubeVideoId('https://www.youtube.com/shorts/ShortID-99'), 'ShortID-99');
  assert.equal(getYouTubeVideoId('https://www.youtube.com/results?search_query=test'), '');
  assert.equal(getYouTubeVideoId('https://example.com/watch?v=dQw4w9WgXcQ'), '');
  assert.equal(getYouTubeVideoId('not-a-url'), '');
});

test('parseTimestampToSeconds parses MM:SS and HH:MM:SS cleanly', () => {
  assert.equal(parseTimestampToSeconds('0:05'), 5);
  assert.equal(parseTimestampToSeconds('02:30'), 150);
  assert.equal(parseTimestampToSeconds('1:02:03.500'), 3723.5);
  assert.equal(parseTimestampToSeconds('00:01:02,250'), 62.25);
  assert.ok(Number.isNaN(parseTimestampToSeconds('')));
  assert.ok(Number.isNaN(parseTimestampToSeconds('invalid')));
});

test('parseJson3Cues and parseWebVttCues extract normalized cues and clamp overlaps', () => {
  const json3Cues = parseJson3Cues({
    events: [
      { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'Hello ' }, { utf8: 'world\n' }] },
      { tStartMs: 2500, dDurationMs: 2000, segs: [{ utf8: 'Second line' }] },
    ],
  });
  assert.equal(json3Cues.length, 2);
  assert.equal(json3Cues[0].text, 'Hello world');
  assert.equal(json3Cues[0].endSec, 2.5);
  assert.equal(json3Cues[1].startSec, 2.5);

  const vttCues = parseWebVttCues(`WEBVTT

1
00:00:01.000 --> 00:00:03.500
<c>First</c> cue line

00:04.000 --> 00:06.200
Second cue
continued
`);
  assert.equal(vttCues.length, 2);
  assert.equal(vttCues[0].startSec, 1);
  assert.equal(vttCues[0].text, 'First cue line');
  assert.equal(vttCues[1].startSec, 4);
  assert.equal(vttCues[1].text, 'Second cue continued');
});

test('parseInnerTubeTranscriptCues supports legacy and modern segment renderers', () => {
  const payload = {
    actions: [
      {
        updateEngagementPanelAction: {
          content: {
            transcriptRenderer: {
              content: {
                transcriptSearchPanelRenderer: {
                  body: {
                    transcriptSegmentListRenderer: {
                      initialSegments: [
                        {
                          transcriptSegmentRenderer: {
                            startMs: '1000',
                            endMs: '4500',
                            snippet: { runs: [{ text: 'Legacy ' }, { text: 'segment' }] },
                          },
                        },
                        {
                          transcriptSegmentViewModel: {
                            timestamp: { content: '0:04' },
                            snippet: { content: 'Modern view model' },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    ],
  };

  const cues = parseInnerTubeTranscriptCues(payload);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, 'Legacy segment');
  assert.equal(cues[0].startSec, 1);
  assert.equal(cues[0].endSec, 4);
  assert.equal(cues[1].text, 'Modern view model');
  assert.equal(cues[1].startSec, 4);
});

test('parseDomTranscriptSegments converts raw DOM rows into chronological cues', () => {
  const cues = parseDomTranscriptSegments([
    { timestamp: '0:00', text: 'Intro line' },
    { timestamp: '0:02', text: 'Next line' },
    { timestamp: '', text: '' },
  ]);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].startSec, 0);
  assert.equal(cues[0].endSec, 2);
  assert.equal(cues[1].startSec, 2);
  assert.equal(cues[1].text, 'Next line');
});

test('findMatchingLiveTimedtextUrl applies exact, prefix, and allowAnyFallback matching', () => {
  const urls = [
    'https://www.youtube.com/api/timedtext?v=VID1234&type=list&lang=en',
    'https://www.youtube.com/api/timedtext?v=OTHER99&lang=en&pot=wrong',
    'https://www.youtube.com/api/timedtext?v=VID1234&lang=en-US&kind=asr&pot=us_asr',
    'https://www.youtube.com/api/timedtext?v=VID1234&lang=vi&pot=vi_ok',
  ];

  // Exact match
  const exact = findMatchingLiveTimedtextUrl(
    urls,
    { languageCode: 'en-US', isAuto: true },
    'VID1234'
  );
  assert.ok(exact.includes('pot=us_asr'));
  assert.ok(!exact.includes('fmt=json3'));

  // Base language prefix fallback (en -> en-US:asr)
  const prefix = findMatchingLiveTimedtextUrl(
    urls,
    { languageCode: 'en', isAuto: false },
    'VID1234'
  );
  assert.ok(prefix.includes('pot=us_asr'));

  // Non-matching lang without fallback returns empty
  const noMatch = findMatchingLiveTimedtextUrl(
    urls,
    { languageCode: 'fr', isAuto: false },
    'VID1234',
    { allowAnyFallback: false }
  );
  assert.equal(noMatch, '');

  // allowAnyFallback picks valid live URL for matching videoId (skipping type=list and wrong videoId)
  const fallback = findMatchingLiveTimedtextUrl(
    urls,
    { languageCode: 'fr', isAuto: false },
    'VID1234',
    { allowAnyFallback: true }
  );
  assert.ok(fallback.includes('v=VID1234'));
  assert.ok(!fallback.includes('type=list'));
});

test('computeHoverTooltipPosition places above word, flips near top, and clamps horizontally', () => {
  const topPos = computeHoverTooltipPosition(
    { left: 100, width: 60, top: 260, bottom: 280 },
    { width: 380, height: 700 }
  );
  assert.equal(topPos.placement, 'top');
  assert.equal(topPos.top, 252);
  assert.equal(topPos.left, 12);

  const flipBottom = computeHoverTooltipPosition(
    { left: 10, width: 40, top: 40, bottom: 60 },
    { width: 380, height: 700 }
  );
  assert.equal(flipBottom.placement, 'bottom');
  assert.equal(flipBottom.top, 68);
  assert.equal(flipBottom.left, 8);

  const clampRight = computeHoverTooltipPosition(
    { left: 340, width: 30, top: 300, bottom: 320 },
    { width: 380, height: 700 }
  );
  assert.equal(clampRight.placement, 'top');
  assert.equal(clampRight.left, 136);

  // Flip to bottom when aTop is above topClearance + estimatedHeight
  const flipForTallPopover = computeHoverTooltipPosition(
    { left: 100, width: 40, top: 120, bottom: 140 },
    { width: 380, height: 700 },
    { width: 252, estimatedHeight: 120, margin: 8, topClearance: 88 }
  );
  assert.equal(flipForTallPopover.placement, 'bottom');
  assert.equal(flipForTallPopover.top, 148);

  // Clamp bottom when anchor is too close to viewport bottom edge
  const clampBottom = computeHoverTooltipPosition(
    { left: 100, width: 40, top: 100, bottom: 190 },
    { width: 380, height: 220 },
    { width: 252, estimatedHeight: 120, margin: 8, topClearance: 88 }
  );
  assert.equal(clampBottom.placement, 'bottom');
  assert.equal(clampBottom.top, 92);
});

test('cleanSelectedPhrase trims punctuation, normalizes quotes/whitespace, and validates bounds', () => {
  assert.equal(cleanSelectedPhrase('  “don’t   give up!”  '), "don't give up");
  assert.equal(cleanSelectedPhrase('\u200Bresilient\uFEFF,'), 'resilient');
  assert.equal(cleanSelectedPhrase('take a\nheavy\ttoll.'), 'take a heavy toll');
  assert.equal(cleanSelectedPhrase('a'), '');
  assert.equal(cleanSelectedPhrase('12345'), '');
  assert.equal(cleanSelectedPhrase('... --- ...'), '');
  assert.equal(cleanSelectedPhrase('x'.repeat(181)), '');
  assert.equal(cleanSelectedPhrase('x'.repeat(180)).length, 180);
});

test('shouldEnableHoverLookup enables hover only when neither video nor Battle Mode is paused', () => {
  assert.equal(shouldEnableHoverLookup({ isVideoPaused: false, battlePaused: false }), true);
  assert.equal(shouldEnableHoverLookup({ isVideoPaused: true, battlePaused: false }), false);
  assert.equal(shouldEnableHoverLookup({ isVideoPaused: false, battlePaused: true }), false);
  assert.equal(shouldEnableHoverLookup({ isVideoPaused: true, battlePaused: true }), false);
});

function createYtMainWorldSandbox({ fetchImpl } = {}) {
  const postedMessages = [];
  const windowListeners = new Map();
  const origFetchFn =
    fetchImpl ||
    (async () => ({
      ok: true,
      clone() {
        return {
          text: async () =>
            JSON.stringify({
              events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Hello caption' }] }],
            }),
        };
      },
      text: async () =>
        JSON.stringify({
          events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Hello caption' }] }],
        }),
    }));

  class MockXHR {
    open() {}
    send() {}
    addEventListener() {}
  }
  const origXhrOpen = MockXHR.prototype.open;
  const origXhrSend = MockXHR.prototype.send;

  const mockWindow = {
    location: {
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
    },
    fetch: origFetchFn,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    postMessage(data) {
      postedMessages.push(data);
    },
    crypto: { subtle: null },
  };

  let playerQueried = false;
  let domQueried = false;

  const mockDocument = {
    cookie: '',
    scripts: [],
    fullscreenElement: null,
    webkitFullscreenElement: null,
    querySelector() {
      playerQueried = true;
      return null;
    },
    querySelectorAll() {
      domQueried = true;
      return [];
    },
  };

  const sandbox = {
    window: mockWindow,
    document: mockDocument,
    XMLHttpRequest: MockXHR,
    URL,
    TextDecoder,
    TextEncoder,
    XMLSerializer: class {},
    AbortController,
    performance: { getEntriesByType: () => [] },
    setTimeout,
    clearTimeout,
    console,
  };

  const __dirname = dirname(fileURLToPath(import.meta.url));
  const scriptPath = resolve(__dirname, '../../../content/ytMainWorld.js');
  const source = readFileSync(scriptPath, 'utf8');
  vm.runInNewContext(source, sandbox, { filename: 'ytMainWorld.js' });

  function dispatchFromBridge(payload) {
    const fns = windowListeners.get('message');
    if (!fns) return;
    for (const fn of fns) {
      fn({
        source: mockWindow,
        data: { source: 'notewords-yt-bridge', ...payload },
      });
    }
  }

  return {
    mockWindow,
    MockXHR,
    origFetchFn,
    origXhrOpen,
    origXhrSend,
    postedMessages,
    dispatchFromBridge,
    wasPlayerQueried: () => playerQueried,
    wasDomQueried: () => domQueried,
  };
}

test('ytMainWorld does not patch fetch/XHR or capture transcripts before SET_BATTLE_ACTIVE', async () => {
  let fetchCalls = 0;
  const env = createYtMainWorldSandbox({
    fetchImpl: async (url) => {
      fetchCalls += 1;
      const isTranscript = String(url).includes('get_transcript');
      const body = isTranscript
        ? JSON.stringify({
            transcriptSegmentRenderer: {
              startMs: '0',
              endMs: '1500',
              snippet: { runs: [{ text: 'Transcript line' }] },
            },
          })
        : JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Caption line' }] }],
          });
      return {
        ok: true,
        clone: () => ({ text: async () => body }),
        text: async () => body,
      };
    },
  });

  // 1. Strictly untouched on initial document_start load
  assert.equal(env.mockWindow.fetch, env.origFetchFn);
  assert.equal(env.MockXHR.prototype.open, env.origXhrOpen);
  assert.equal(env.MockXHR.prototype.send, env.origXhrSend);

  // 2. Network calls while inactive emit zero captures
  await env.mockWindow.fetch('https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en');
  await env.mockWindow.fetch('https://www.youtube.com/youtubei/v1/get_transcript');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    env.postedMessages.filter(
      (m) => m.type === 'TIMEDTEXT_CAPTURED' || m.type === 'GET_TRANSCRIPT_CAPTURED'
    ).length,
    0
  );

  // 3. Bridge requests while inactive reply empty / ok: false without touching fetch/player/DOM
  const callsBeforeReq = fetchCalls;
  env.dispatchFromBridge({ type: 'REQUEST_PLAYER_DATA', reqId: 'p1', videoId: 'dQw4w9WgXcQ' });
  env.dispatchFromBridge({
    type: 'FETCH_TIMEDTEXT_IN_MAIN',
    reqId: 'f1',
    url: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en',
  });
  env.dispatchFromBridge({
    type: 'REQUEST_YT_TRANSCRIPT_FALLBACK',
    reqId: 'b1',
    videoId: 'dQw4w9WgXcQ',
  });

  assert.equal(fetchCalls, callsBeforeReq);
  assert.equal(env.wasPlayerQueried(), false);
  assert.equal(env.wasDomQueried(), false);

  const playerReply = env.postedMessages.find((m) => m.type === 'PLAYER_DATA' && m.reqId === 'p1');
  assert.ok(playerReply);
  assert.equal(playerReply.captionTracks.length, 0);
  assert.equal(playerReply.capturedPayloads.length, 0);

  const fetchReply = env.postedMessages.find(
    (m) => m.type === 'MAIN_FETCH_RESULT' && m.reqId === 'f1'
  );
  assert.ok(fetchReply);
  assert.equal(fetchReply.ok, false);
  assert.equal(fetchReply.body, '');

  const fallbackReply = env.postedMessages.find(
    (m) => m.type === 'YT_TRANSCRIPT_FALLBACK_RESULT' && m.reqId === 'b1'
  );
  assert.ok(fallbackReply);
  assert.equal(fallbackReply.ok, false);

  // 4. Activating installs hooks and captures /api/timedtext
  env.dispatchFromBridge({ type: 'SET_BATTLE_ACTIVE', active: true });
  assert.notEqual(env.mockWindow.fetch, env.origFetchFn);
  assert.notEqual(env.MockXHR.prototype.open, env.origXhrOpen);
  assert.notEqual(env.MockXHR.prototype.send, env.origXhrSend);

  await env.mockWindow.fetch('https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    env.postedMessages.filter((m) => m.type === 'TIMEDTEXT_CAPTURED').length,
    1
  );

  // 5. Deactivating restores original fetch/XHR and stops subsequent capture
  env.dispatchFromBridge({ type: 'SET_BATTLE_ACTIVE', active: false });
  assert.equal(env.mockWindow.fetch, env.origFetchFn);
  assert.equal(env.MockXHR.prototype.open, env.origXhrOpen);
  assert.equal(env.MockXHR.prototype.send, env.origXhrSend);

  await env.mockWindow.fetch('https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    env.postedMessages.filter((m) => m.type === 'TIMEDTEXT_CAPTURED').length,
    1
  );
});

test('createYouTubeBridge attaches no listeners when inactive and cleans up on cancel', () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevPerformance = globalThis.performance;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;

  const winListeners = new Map();
  const docListeners = new Map();
  const pendingTimers = new Set();
  const posted = [];
  const sent = [];

  const trackedSetTimeout = (fn, ms) => {
    const id = prevSetTimeout(() => {
      pendingTimers.delete(id);
      fn();
    }, ms);
    pendingTimers.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    pendingTimers.delete(id);
    return prevClearTimeout(id);
  };

  const mockWindow = {
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    postMessage(msg) {
      posted.push(msg);
    },
  };

  const mockDocument = {
    title: 'Sample Video - YouTube',
    scripts: [],
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    contains() {
      return false;
    },
  };

  globalThis.window = mockWindow;
  globalThis.document = mockDocument;
  globalThis.performance = { getEntriesByType: () => [], now: () => 0 };
  globalThis.setTimeout = trackedSetTimeout;
  globalThis.clearTimeout = trackedClearTimeout;

  const countListeners = (map) => {
    let total = 0;
    for (const set of map.values()) total += set.size;
    return total;
  };

  try {
    let active = false;
    const bridge = createYouTubeBridge({
      isActiveAndUnpaused: () => active,
      sendMessage: (msg) => sent.push(msg),
    });

    // 1. Creation attaches zero listeners
    assert.equal(countListeners(winListeners), 0);
    assert.equal(countListeners(docListeners), 0);

    // 2. start() while inactive does nothing
    bridge.start();
    assert.equal(countListeners(winListeners), 0);
    assert.equal(countListeners(docListeners), 0);
    assert.equal(posted.length, 0);
    assert.equal(sent.length, 0);

    // 3. handleControl() while inactive refuses
    assert.deepEqual(bridge.handleControl({ action: 'reload_captions' }), {
      ok: false,
      error: 'BATTLE_INACTIVE',
    });

    // 4. Activating attaches listeners and posts SET_BATTLE_ACTIVE { active: true }
    active = true;
    bridge.start();
    assert.equal(winListeners.get('yt-navigate-finish')?.size ?? 0, 1);
    assert.equal(winListeners.get('popstate')?.size ?? 0, 1);
    assert.ok((winListeners.get('message')?.size ?? 0) >= 1);
    assert.equal(countListeners(docListeners), 3); // play, fullscreenchange, webkitfullscreenchange
    assert.deepEqual(posted[0], {
      source: 'notewords-yt-bridge',
      type: 'SET_BATTLE_ACTIVE',
      active: true,
    });

    // 5. cancel() posts SET_BATTLE_ACTIVE { active: false } and removes all bridge listeners
    active = false;
    bridge.cancel();
    assert.equal(winListeners.get('yt-navigate-finish')?.size ?? 0, 0);
    assert.equal(winListeners.get('popstate')?.size ?? 0, 0);
    assert.equal(countListeners(docListeners), 0);
    assert.deepEqual(
      posted.filter((m) => m.type === 'SET_BATTLE_ACTIVE').at(-1),
      {
        source: 'notewords-yt-bridge',
        type: 'SET_BATTLE_ACTIVE',
        active: false,
      }
    );

    // 6. Firing events after cancel() does nothing
    const sentBefore = sent.length;
    const postedBefore = posted.length;
    const remainingMsgListeners = Array.from(winListeners.get('message') || []);
    for (const fn of remainingMsgListeners) {
      fn({
        source: mockWindow,
        data: {
          source: 'notewords-yt-main',
          type: 'TIMEDTEXT_CAPTURED',
          videoId: 'dQw4w9WgXcQ',
          body: JSON.stringify({
            events: [{ tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Ignored caption' }] }],
          }),
        },
      });
    }
    assert.equal(sent.length, sentBefore);
    assert.equal(posted.length, postedBefore);
  } finally {
    for (const id of pendingTimers) prevClearTimeout(id);
    pendingTimers.clear();
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.performance = prevPerformance;
  }
});
