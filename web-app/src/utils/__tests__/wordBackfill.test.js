import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKFILL_FIELDS,
  buildSafePatch,
  computeMissingStats,
  enrichWordsBatch,
  getMissingFields,
  runBackfillWords,
} from '../wordBackfill.js';
import { enrichWords } from '../aiClient.js';
import {
  batchEditWords,
  backfillPartOfSpeech,
  clearWordsCache,
  lookupWordViaGas,
} from '../api.js';
import {
  D1_STORAGE_KEYS,
  clearD1Cursor,
  pushD1EditsBatch,
  setSyncBackend,
} from '../d1Sync.js';

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      store.set(key, String(value));
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
  };
}

function seedSession({
  email = 'tester@example.com',
  profileToken = 'nwp1.fake.token',
  sessionToken = 'gas-session-token',
} = {}) {
  localStorage.setItem(
    'NOTE_WORD_AUTH_SESSION_V1',
    JSON.stringify({
      email,
      profileToken,
      sessionToken,
      idToken: '',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  );
}

function seedD1Cache({
  email = 'tester@example.com',
  lang = 'English',
  since = 1000,
  words = [],
} = {}) {
  localStorage.setItem(
    D1_STORAGE_KEYS.CURSOR_MAP,
    JSON.stringify({
      [`${email}::${lang}`]: { words, since },
    })
  );
}

describe('wordBackfill helpers', () => {
  it('getMissingFields identifies empty fields and respects targetFields subset', () => {
    const word = {
      id: 'w1',
      word: 'resilient',
      meaning: '   ',
      partOfSpeech: 'unknown-pos',
      phonetic: '/rɪˈzɪl.jənt/',
      context: '',
    };
    expect(getMissingFields(word)).toEqual(['meaning', 'context']);
    expect(getMissingFields({ id: 'w2', word: 'run', partOfSpeech: '   ' }, ['partOfSpeech'])).toEqual([
      'partOfSpeech',
    ]);
    expect(getMissingFields(word, ['phonetic', 'context'])).toEqual(['context']);
  });

  it('computeMissingStats counts unique incomplete words and per-field gaps', () => {
    const words = [
      { id: '1', word: 'a', meaning: '', partOfSpeech: '', phonetic: '/a/', context: 'Example sentence A.' },
      { id: '2', word: 'b', meaning: 'nghĩa b', partOfSpeech: 'n', phonetic: '/b/', context: 'Example sentence B.' },
      { id: '3', word: 'c', meaning: 'nghĩa c', partOfSpeech: '', phonetic: '', context: '' },
    ];
    expect(computeMissingStats(words, BACKFILL_FIELDS)).toEqual({
      totalIncomplete: 2,
      meaning: 1,
      partOfSpeech: 2,
      phonetic: 1,
      context: 1,
    });
    expect(computeMissingStats(words, ['meaning', 'phonetic'])).toEqual({
      totalIncomplete: 2,
      meaning: 1,
      partOfSpeech: 0,
      phonetic: 1,
      context: 0,
    });
  });

  it('buildSafePatch never overwrites non-empty fields and sanitizes values', () => {
    const word = {
      id: 'w1',
      word: 'Resilient',
      meaning: 'existing meaning',
      partOfSpeech: '',
      phonetic: '',
      context: '',
    };
    const res = buildSafePatch(word, {
      meaning: 'should NOT overwrite',
      partOfSpeech: 'adjective, noun, verb, adverb',
      phonetic: 'rɪˈzɪl.jənt',
      context: 'She stayed resilient through tough times.',
    });
    expect(res).toEqual({
      patch: {
        partOfSpeech: 'adj, n, v',
        phonetic: '/rɪˈzɪl.jənt/',
        context: 'She stayed resilient through tough times.',
      },
      filledFields: ['partOfSpeech', 'phonetic', 'context'],
    });
  });

  it('buildSafePatch rejects English echo meaning, short/echo context, and invalid POS', () => {
    const word = {
      id: 'w1',
      word: 'resilient',
      meaning: '',
      partOfSpeech: '',
      phonetic: '',
      context: '',
    };
    expect(
      buildSafePatch(word, {
        meaning: 'RESILIENT',
        partOfSpeech: 'invalid-tag',
        phonetic: '   ',
        context: 'Hi!',
      })
    ).toBeNull();

    expect(
      buildSafePatch(word, {
        meaning: 'kiên cường',
        context: 'resilient',
      })
    ).toEqual({
      patch: { meaning: 'kiên cường' },
      filledFields: ['meaning'],
    });

    expect(
      buildSafePatch(
        word,
        {
          meaning: 'kiên cường',
          partOfSpeech: 'adj',
          phonetic: '/rɪˈzɪl.jənt/',
          context: 'A resilient team adapts fast.',
        },
        ['phonetic']
      )
    ).toEqual({
      patch: { phonetic: '/rɪˈzɪl.jənt/' },
      filledFields: ['phonetic'],
    });
  });
});

describe('enrichWordsBatch', () => {
  it('fills all missing fields from AI without calling zero-cost fetchers', async () => {
    const fetchMock = vi.fn();
    const zeroCostMock = vi.fn();
    const res = await enrichWordsBatch(
      [{ id: 'w1', word: 'resilient', meaning: '', partOfSpeech: '', phonetic: '', context: '' }],
      {
        deps: {
          getAiConfig: () => ({ mode: 'auto' }),
          enrichWords: vi.fn().mockResolvedValue({
            ok: true,
            source: 'server',
            cached: false,
            data: {
              items: [
                {
                  word: 'Resilient',
                  meaning: 'kiên cường',
                  partOfSpeech: 'adjective',
                  phonetic: 'rɪˈzɪl.jənt',
                  context: 'She remained resilient after the setback.',
                },
              ],
            },
          }),
          fetch: fetchMock,
          fetchZeroCostCandidate: zeroCostMock,
        },
      }
    );

    expect(res.aiUsed).toBe(true);
    expect(res.aiUnavailableReason).toBeNull();
    expect(res.skippedIds).toEqual([]);
    expect(res.patches).toEqual([
      {
        id: 'w1',
        patch: {
          meaning: 'kiên cường',
          partOfSpeech: 'adj',
          phonetic: '/rɪˈzɪl.jənt/',
          context: 'She remained resilient after the setback.',
        },
        filledFields: ['meaning', 'partOfSpeech', 'phonetic', 'context'],
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(zeroCostMock).not.toHaveBeenCalled();
  });

  it('fills remaining gaps with zero-cost fetchers when AI returns partial output', async () => {
    const zeroCostMock = vi.fn().mockResolvedValue({
      meaning: 'không dùng',
      phonetic: '/rɪˈzɪl.jənt/',
      context: 'Plants are remarkably resilient in dry weather.',
    });

    const res = await enrichWordsBatch(
      [{ id: 'w1', word: 'resilient', meaning: '', partOfSpeech: '', phonetic: '', context: '' }],
      {
        deps: {
          getAiConfig: () => ({ mode: 'auto' }),
          enrichWords: vi.fn().mockResolvedValue({
            ok: true,
            data: {
              items: [
                {
                  word: 'resilient',
                  meaning: 'kiên cường',
                  partOfSpeech: 'adj',
                  phonetic: '',
                  context: '',
                },
              ],
            },
          }),
          fetchZeroCostCandidate: zeroCostMock,
        },
      }
    );

    expect(res.aiUsed).toBe(true);
    expect(zeroCostMock).toHaveBeenCalledTimes(1);
    expect(zeroCostMock.mock.calls[0][0].missingFields).toEqual(['phonetic', 'context']);
    expect(res.patches[0]).toEqual({
      id: 'w1',
      patch: {
        meaning: 'kiên cường',
        partOfSpeech: 'adj',
        phonetic: '/rɪˈzɪl.jənt/',
        context: 'Plants are remarkably resilient in dry weather.',
      },
      filledFields: ['meaning', 'partOfSpeech', 'phonetic', 'context'],
    });
  });

  it('falls back to full zero-cost fetchers (Free Dict, Datamuse, GTX, GAS, MyMemory) when AI is unavailable', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.includes('api.dictionaryapi.dev')) {
        return {
          ok: true,
          json: async () => [
            {
              phonetic: '',
              meanings: [
                {
                  partOfSpeech: 'adjective',
                  definitions: [
                    { example: 'Kids are often more resilient than adults expect.' },
                  ],
                },
              ],
            },
          ],
        };
      }
      if (url.includes('api.datamuse.com')) {
        return {
          ok: true,
          json: async () => [
            { word: 'resilient', tags: ['adj', 'ipa_pron:rɪˈzɪljənt'] },
          ],
        };
      }
      if (url.includes('translate.googleapis.com')) {
        return { ok: false, status: 503 };
      }
      if (url.includes('api.mymemory.translated.net')) {
        return {
          ok: true,
          json: async () => ({
            responseStatus: 200,
            responseData: { translatedText: 'kiên cường' },
          }),
        };
      }
      return { ok: false, status: 404 };
    });

    const lookupMock = vi.fn().mockResolvedValue(null);

    const res = await enrichWordsBatch(
      [{ id: 'w1', word: 'resilient', meaning: '', partOfSpeech: '', phonetic: '', context: '' }],
      {
        hasGasUrl: true,
        deps: {
          getAiConfig: () => ({ mode: 'auto' }),
          enrichWords: vi.fn().mockResolvedValue({
            ok: false,
            code: 'AI_NOT_CONFIGURED',
            fallback: true,
          }),
          fetch: fetchMock,
          lookupWordViaGas: lookupMock,
          fetchPhonetic: vi.fn().mockResolvedValue(''),
        },
      }
    );

    expect(res.aiUsed).toBe(false);
    expect(res.aiUnavailableReason).toBe('AI_NOT_CONFIGURED');
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(res.patches[0]).toEqual({
      id: 'w1',
      patch: {
        meaning: 'kiên cường',
        partOfSpeech: 'adj',
        phonetic: '/rɪˈzɪljənt/',
        context: 'Kids are often more resilient than adults expect.',
      },
      filledFields: ['meaning', 'partOfSpeech', 'phonetic', 'context'],
    });
  });

  it('filters out MYMEMORY WARNING text and echoed meaning', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.includes('translate.googleapis.com')) return { ok: false };
      if (url.includes('api.mymemory.translated.net')) {
        return {
          ok: true,
          json: async () => ({
            responseStatus: 200,
            responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS' },
          }),
        };
      }
      return { ok: false };
    });

    const res = await enrichWordsBatch(
      [{ id: 'w1', word: 'obscure', meaning: '', partOfSpeech: 'adj', phonetic: '/əbˈskjʊr/', context: 'An obscure rule confused everyone.' }],
      {
        fields: ['meaning'],
        deps: {
          getAiConfig: () => ({ mode: 'off' }),
          fetch: fetchMock,
        },
      }
    );

    expect(res.patches).toEqual([]);
    expect(res.skippedIds).toEqual(['w1']);
  });
});

describe('runBackfillWords', () => {
  it('batches words, persists patches, reports cumulative progress, and stops calling AI after QUOTA_EXCEEDED', async () => {
    const words = [
      { id: 'w1', word: 'alpha', meaning: '', partOfSpeech: '', phonetic: '/ˈælfə/', context: 'Alpha is first.' },
      { id: 'w2', word: 'beta', meaning: '', partOfSpeech: 'n', phonetic: '', context: 'Beta is second.' },
      { id: 'w3', word: 'gamma', meaning: 'gamma nghia', partOfSpeech: 'n', phonetic: '/ˈɡæmə/', context: 'Gamma is third.' }, // complete
      { id: 'w4', word: 'delta', meaning: '', partOfSpeech: 'n', phonetic: '/ˈdeltə/', context: 'Delta is fourth.' },
    ];

    const enrichMock = vi.fn().mockResolvedValue({
      ok: false,
      code: 'QUOTA_EXCEEDED',
      fallback: true,
    });
    const persistMock = vi.fn(async ({ edits }) => ({
      updatedItems: edits.map((e) => ({ ...e })),
      failedIds: [],
    }));
    const progressEvents = [];

    const summary = await runBackfillWords({
      words,
      batchSize: 2,
      onBatchComplete: (evt) => progressEvents.push(evt),
      deps: {
        getAiConfig: () => ({ mode: 'auto' }),
        enrichWords: enrichMock,
        batchEditWords: persistMock,
        fetchZeroCostCandidate: vi.fn(async ({ word, missingFields }) => {
          const out = {};
          if (missingFields.includes('meaning')) out.meaning = `nghĩa ${word.word}`;
          if (missingFields.includes('partOfSpeech')) out.partOfSpeech = 'n';
          if (missingFields.includes('phonetic')) out.phonetic = `/${word.word}/`;
          return out;
        }),
      },
    });

    // AI called only on batch 1, disabled on batch 2 due to QUOTA_EXCEEDED
    expect(enrichMock).toHaveBeenCalledTimes(1);
    expect(persistMock).toHaveBeenCalledTimes(2);
    expect(persistMock.mock.calls[0][0].edits).toEqual([
      { id: 'w1', meaning: 'nghĩa alpha', partOfSpeech: 'n' },
      { id: 'w2', meaning: 'nghĩa beta', phonetic: '/beta/' },
    ]);
    expect(persistMock.mock.calls[1][0].edits).toEqual([
      { id: 'w4', meaning: 'nghĩa delta' },
    ]);

    expect(progressEvents).toHaveLength(2);
    expect(progressEvents[0]).toMatchObject({
      done: 2,
      total: 3,
      checkedCount: 2,
      updatedCount: 2,
      fieldCounts: { meaning: 2, partOfSpeech: 1, phonetic: 1, context: 0 },
      usedAi: false,
    });
    expect(progressEvents[1]).toMatchObject({
      done: 3,
      total: 3,
      checkedCount: 3,
      updatedCount: 3,
      fieldCounts: { meaning: 3, partOfSpeech: 1, phonetic: 1, context: 0 },
      usedAi: false,
    });

    expect(summary).toEqual({
      checkedCount: 3,
      updatedCount: 3,
      skippedCount: 0,
      aborted: false,
      fieldCounts: { meaning: 3, partOfSpeech: 1, phonetic: 1, context: 0 },
      usedAi: false,
      aiFallbackReason: 'QUOTA_EXCEEDED',
    });
  });

  it('aborts cleanly mid-run via AbortController while preserving already-committed batches', async () => {
    const controller = new AbortController();
    const words = [
      { id: 'w1', word: 'one', meaning: '', partOfSpeech: 'n', phonetic: '/wʌn/', context: 'One example here.' },
      { id: 'w2', word: 'two', meaning: '', partOfSpeech: 'n', phonetic: '/tuː/', context: 'Two examples here.' },
      { id: 'w3', word: 'three', meaning: '', partOfSpeech: 'n', phonetic: '/θriː/', context: 'Three examples here.' },
    ];

    const persistMock = vi.fn(async ({ edits }) => ({
      updatedItems: edits.map((e) => ({ ...e })),
      failedIds: [],
    }));

    const summary = await runBackfillWords({
      words,
      batchSize: 1,
      signal: controller.signal,
      onBatchComplete: ({ done }) => {
        if (done === 1) controller.abort();
      },
      deps: {
        getAiConfig: () => ({ mode: 'off' }),
        batchEditWords: persistMock,
        fetchZeroCostCandidate: vi.fn(async ({ word }) => ({
          meaning: `nghĩa ${word.word}`,
        })),
      },
    });

    expect(persistMock).toHaveBeenCalledTimes(1);
    expect(summary.aborted).toBe(true);
    expect(summary.checkedCount).toBe(1);
    expect(summary.updatedCount).toBe(1);
    expect(summary.fieldCounts.meaning).toBe(1);
  });
});

describe('aiClient.enrichWords, d1Sync.pushD1EditsBatch & api batch/lookup helpers', () => {
  let originalFetch;

  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    clearWordsCache();
    clearD1Cursor();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('enrichWords returns EMPTY_WORDS when given empty input and caps payload at 10 words', async () => {
    expect(await enrichWords({ words: [] })).toEqual({
      ok: false,
      code: 'EMPTY_WORDS',
      fallback: true,
    });

    seedSession();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        cached: false,
        source: 'server',
        data: { items: [{ word: 'w0', meaning: 'm0' }] },
      }),
    });
    globalThis.fetch = fetchMock;

    const input = Array.from({ length: 12 }, (_, i) => ({
      word: ` w${i} `,
      meaning: ` m${i} `,
      partOfSpeech: ' n ',
      phonetic: '',
      context: '',
    }));
    const res = await enrichWords({ words: input, lang: 'English', targetLang: 'vi', uiLang: 'vi' });
    expect(res.ok).toBe(true);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.action).toBe('ENRICH_WORDS');
    expect(body.words).toHaveLength(10);
    expect(body.words[0]).toEqual({
      word: 'w0',
      meaning: 'm0',
      partOfSpeech: 'n',
      phonetic: '',
      context: '',
    });
  });

  it('pushD1EditsBatch sends only defined fields and chunks by 50', async () => {
    seedSession();
    setSyncBackend('d1');
    seedD1Cache({ words: [] });

    const fetchMock = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          success: true,
          results: body.ops.map((op) => ({
            clientOpId: op.clientOpId,
            ok: true,
            item: { id: op.payload.id, meaning: op.payload.meaning },
          })),
          upserted: [],
          deletedIds: [],
          serverTime: 2000,
          fullSync: false,
        }),
      };
    });
    globalThis.fetch = fetchMock;

    const edits = Array.from({ length: 55 }, (_, i) => ({
      id: `id-${i}`,
      meaning: `nghĩa ${i}`,
      context: undefined,
    }));
    const res = await pushD1EditsBatch({ edits, lang: 'English' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(firstBody.ops).toHaveLength(50);
    expect(firstBody.ops[0].type).toBe('EDIT');
    expect(Object.keys(firstBody.ops[0].payload)).toEqual(['id', 'meaning']);
    expect(res.items).toHaveLength(55);
    expect(res.failedOps).toEqual([]);
  });

  it('batchEditWords delegates to D1 when active and falls back sequentially in GAS mode', async () => {
    seedSession();
    setSyncBackend('d1');
    seedD1Cache({ words: [] });

    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          success: true,
          results: [
            { clientOpId: body.ops[0].clientOpId, ok: true, item: { id: 'w1', phonetic: '/w1/' } },
            { clientOpId: body.ops[1].clientOpId, ok: false, code: 'NOT_FOUND', error: 'Missing' },
          ],
          upserted: [],
          deletedIds: [],
          serverTime: 3000,
          fullSync: false,
        }),
      };
    });

    const d1Res = await batchEditWords({
      edits: [
        { id: 'w1', phonetic: '/w1/' },
        { id: 'w2', meaning: 'hai' },
      ],
      lang: 'English',
    });
    expect(d1Res.updatedItems).toEqual([{ id: 'w1', phonetic: '/w1/' }]);
    expect(d1Res.failedIds).toEqual(['w2']);

    // GAS fallback test
    setSyncBackend('gas');
    const gasUrl = 'https://script.google.com/macros/s/test/exec';
    localStorage.setItem('GAS_WEB_APP_URL', gasUrl);

    const actions = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      actions.push(body.action);
      if (body.action === 'BATCH_SYNC') {
        return {
          ok: true,
          json: async () => ({ success: false, code: 'BAD_REQUEST', error: 'Unsupported' }),
        };
      }
      return {
        ok: true,
        json: async () => ({ success: true, data: { id: body.id, meaning: body.meaning } }),
      };
    });

    const gasRes = await batchEditWords({
      edits: [{ id: 'g1', meaning: 'một' }],
      lang: 'English',
      url: gasUrl,
    });
    expect(actions).toEqual(['BATCH_SYNC', 'EDIT_WORD']);
    expect(gasRes.updatedItems).toEqual([{ id: 'g1', meaning: 'một' }]);
    expect(gasRes.failedIds).toEqual([]);
  });

  it('lookupWordViaGas returns null on non-auth failure and passes fields in backfillPartOfSpeech', async () => {
    seedSession();
    setSyncBackend('gas');
    const gasUrl = 'https://script.google.com/macros/s/test/exec';
    localStorage.setItem('GAS_WEB_APP_URL', gasUrl);

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: false, code: 'BAD_REQUEST', error: 'Unsupported' }),
    });
    expect(await lookupWordViaGas({ word: 'test', url: gasUrl })).toBeNull();

    globalThis.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: { word: 'test', meaning: 'kiểm tra', partOfSpeech: 'n, v' },
      }),
    });
    expect(await lookupWordViaGas({ word: 'test', url: gasUrl })).toEqual({
      word: 'test',
      meaning: 'kiểm tra',
      partOfSpeech: 'n, v',
    });

    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          updatedCount: 1,
          checkedCount: 1,
          remainingCount: 0,
          skippedIds: [],
          updatedItems: [{ id: 'w1', meaning: 'mới', partOfSpeech: 'n' }],
        },
      }),
    });
    globalThis.fetch = fetchMock;

    await backfillPartOfSpeech({ lang: 'English', limit: 10, fields: ['meaning', 'partOfSpeech'] });
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.fields).toEqual(['meaning', 'partOfSpeech']);
  });
});
