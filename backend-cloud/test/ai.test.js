import { afterEach, describe, expect, it, vi } from 'vitest';
import { issueProfileToken } from '../src/lib/auth.js';
import { onRequestPost } from '../src/routes/ai.js';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function makeMockDb() {
  const cache = new Map();
  const usage = new Map();
  const calls = [];

  return {
    cache,
    usage,
    calls,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              calls.push({ op: 'first', sql, args });
              if (sql.includes('FROM ai_cache')) {
                const row = cache.get(args[0]);
                return row ? { payload_json: row.payload_json, expires_at: row.expires_at } : null;
              }
              if (sql.includes('FROM ai_usage_daily')) {
                const count = usage.get(`${args[0]}::${args[1]}`) ?? null;
                return count === null ? null : { request_count: count };
              }
              return null;
            },
            async run() {
              calls.push({ op: 'run', sql, args });
              if (sql.includes('INSERT INTO ai_cache')) {
                const [cacheKey, action, payloadJson, createdAt, expiresAt] = args;
                cache.set(cacheKey, {
                  cache_key: cacheKey,
                  action,
                  payload_json: payloadJson,
                  created_at: createdAt,
                  expires_at: expiresAt,
                });
              } else if (sql.includes('INSERT INTO ai_usage_daily')) {
                const [userEmail, usageDate] = args;
                const key = `${userEmail}::${usageDate}`;
                usage.set(key, (usage.get(key) || 0) + 1);
              }
              return { success: true };
            },
          };
        },
      };
    },
  };
}

function makeGeminiResponse(data) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ text: JSON.stringify(data) }],
          },
        },
      ],
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

function makeRequest(body, headers = {}) {
  return new Request('https://notewords.example/api/ai', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe('/api/ai ENRICH_WORDS', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns enriched items on BYOK success path without calling D1', async () => {
    const expectedData = {
      items: [
        {
          word: 'resilient',
          meaning: 'kiên cường; nhanh hồi phục',
          partOfSpeech: 'adj',
          phonetic: '/rɪˈzɪl.jənt/',
          context: 'She remained resilient despite facing unexpected setbacks.',
        },
      ],
    };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(makeGeminiResponse(expectedData));

    const db = makeMockDb();
    const request = makeRequest(
      {
        action: 'ENRICH_WORDS',
        lang: 'English',
        targetLang: 'vi',
        uiLang: 'vi',
        words: [
          {
            word: 'resilient',
            meaning: 'kiên cường',
            partOfSpeech: '',
            phonetic: '/rɪˈzɪl.jənt/',
            context: '',
          },
        ],
      },
      { 'X-Gemini-Key': 'byok-test-key' }
    );

    const response = await onRequestPost({ request, env: { DB: db } });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json).toEqual({
      ok: true,
      action: 'ENRICH_WORDS',
      source: 'byok',
      cached: false,
      data: expectedData,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.calls).toHaveLength(0);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('key=byok-test-key');
    const sentBody = JSON.parse(init.body);
    const promptText = sentBody.contents[0].parts[0].text;
    expect(promptText).toContain('Vietnamese');
    expect(promptText).toContain('meaning="kiên cường"');
    expect(promptText).toContain('phonetic="/rɪˈzɪl.jənt/"');
    expect(promptText).toContain('[n, v, adj, adv, prep, conj, pron, interj, det]');
  });

  it('returns HTTP 400 BAD_REQUEST when words is empty', async () => {
    const db = makeMockDb();
    const request = makeRequest(
      {
        action: 'ENRICH_WORDS',
        lang: 'English',
        targetLang: 'vi',
        uiLang: 'vi',
        words: [],
      },
      { 'X-Gemini-Key': 'byok-test-key' }
    );

    const response = await onRequestPost({ request, env: { DB: db } });
    const json = await response.json();

    expect(response.status).toBe(400);
    expect(json.ok).toBe(false);
    expect(json.code).toBe('BAD_REQUEST');
  });

  it('mentions ENRICH_WORDS in unsupported action error', async () => {
    const request = makeRequest(
      { action: 'UNKNOWN_ACTION' },
      { 'X-Gemini-Key': 'byok-test-key' }
    );

    const response = await onRequestPost({ request, env: {} });
    const json = await response.json();

    expect(response.status).toBe(400);
    expect(json.code).toBe('BAD_REQUEST');
    expect(json.error).toContain('ENRICH_WORDS');
  });

  it('returns AI_NOT_CONFIGURED when both BYOK header and server key are missing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const request = makeRequest({
      action: 'ENRICH_WORDS',
      lang: 'English',
      targetLang: 'vi',
      uiLang: 'vi',
      words: [{ word: 'resilient', meaning: '', partOfSpeech: '', phonetic: '', context: '' }],
    });

    const response = await onRequestPost({ request, env: {} });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.ok).toBe(false);
    expect(json.code).toBe('AI_NOT_CONFIGURED');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caches server key responses in D1 ai_cache for 30 days and increments ai_usage_daily once', async () => {
    const expectedData = {
      items: [
        {
          word: 'lucid',
          meaning: 'rõ ràng; minh bạch',
          partOfSpeech: 'adj',
          phonetic: '/ˈluː.sɪd/',
          context: 'She gave a lucid explanation of the complex algorithm.',
        },
        {
          word: 'resilient',
          meaning: 'kiên cường; nhanh hồi phục',
          partOfSpeech: 'adj',
          phonetic: '/rɪˈzɪl.jənt/',
          context: 'She remained resilient despite facing unexpected setbacks.',
        },
      ],
    };

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(makeGeminiResponse(expectedData));

    const db = makeMockDb();
    const env = {
      DB: db,
      GEMINI_API_KEY: 'server-test-key',
      PROFILE_TOKEN_SECRET: 'test-profile-secret-123456',
    };
    const { token } = await issueProfileToken('learner@example.com', env);

    const firstRes = await onRequestPost({
      request: makeRequest(
        {
          action: 'ENRICH_WORDS',
          lang: 'English',
          targetLang: 'vi',
          uiLang: 'vi',
          words: [
            { word: 'resilient', meaning: '', partOfSpeech: '', phonetic: '', context: '' },
            { word: 'lucid', meaning: '', partOfSpeech: '', phonetic: '', context: '' },
          ],
        },
        { Authorization: `Bearer ${token}` }
      ),
      env,
    });
    const firstJson = await firstRes.json();

    expect(firstRes.status).toBe(200);
    expect(firstJson).toEqual({
      ok: true,
      action: 'ENRICH_WORDS',
      source: 'server',
      cached: false,
      data: expectedData,
      quotaRemaining: 29,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.cache.size).toBe(1);

    const [cachedRow] = db.cache.values();
    expect(cachedRow.action).toBe('ENRICH_WORDS');
    expect(cachedRow.expires_at - cachedRow.created_at).toBe(THIRTY_DAYS_MS);
    expect([...db.usage.values()]).toEqual([1]);

    // Second request with reordered/uppercased words hits D1 cache
    const secondRes = await onRequestPost({
      request: makeRequest(
        {
          action: 'ENRICH_WORDS',
          lang: 'english',
          targetLang: 'VI',
          uiLang: 'en',
          words: [
            { word: 'LUCID', meaning: '', partOfSpeech: '', phonetic: '', context: '' },
            { word: 'Resilient', meaning: '', partOfSpeech: '', phonetic: '', context: '' },
          ],
        },
        { Authorization: `Bearer ${token}` }
      ),
      env,
    });
    const secondJson = await secondRes.json();

    expect(secondRes.status).toBe(200);
    expect(secondJson).toEqual({
      ok: true,
      action: 'ENRICH_WORDS',
      source: 'server',
      cached: true,
      data: expectedData,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...db.usage.values()]).toEqual([1]);
  });

  it('caps batch size at 10 words per request', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(makeGeminiResponse({ items: [] }));

    const words = Array.from({ length: 12 }, (_, i) => ({
      word: `word${i + 1}`,
      meaning: '',
      partOfSpeech: '',
      phonetic: '',
      context: '',
    }));

    const response = await onRequestPost({
      request: makeRequest(
        { action: 'ENRICH_WORDS', lang: 'English', targetLang: 'en', uiLang: 'en', words },
        { 'X-Gemini-Key': 'byok-test-key' }
      ),
      env: {},
    });

    expect(response.status).toBe(200);
    const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    const promptText = sentBody.contents[0].parts[0].text;
    expect(promptText).toContain('"word10"');
    expect(promptText).not.toContain('"word11"');
    expect(promptText).toContain('English');
  });
});
