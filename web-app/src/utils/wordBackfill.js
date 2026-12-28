/**
 * Multi-field vocabulary backfill engine (`meaning`, `partOfSpeech`, `phonetic`, `context`).
 *
 * Strategy:
 * 1. Hybrid AI (`enrichWords`) fills missing fields in batches (when enabled & configured).
 * 2. Zero-cost fallbacks (Free Dictionary API, Datamuse + `fetchPhonetic`, Google GTX,
 *    optional GAS `LOOKUP_WORD`, MyMemory) fill ONLY the remaining missing fields.
 * 3. Strict non-overwrite guarantee: `buildSafePatch()` never emits a field that is already
 *    non-empty on the word object.
 * 4. Persists per-batch via `batchEditWords()` (D1 or GAS `BATCH_SYNC`) and supports AbortController.
 */

import { parsePartOfSpeech } from './partOfSpeech.js';
import { normalizeIpaString, fetchPhonetic } from './phonetics.js';
import { enrichWords, getAiConfig } from './aiClient.js';
import { batchEditWords, lookupWordViaGas } from './api.js';

export const BACKFILL_FIELDS = ['meaning', 'partOfSpeech', 'phonetic', 'context'];

const VALID_FIELD_SET = new Set(BACKFILL_FIELDS);
const VALID_POS_ABBRS = new Set([
  'n',
  'v',
  'adj',
  'adv',
  'prep',
  'conj',
  'pron',
  'interj',
  'det',
]);
const AI_UNAVAILABLE_CODES = new Set([
  'AI_DISABLED',
  'AI_NOT_CONFIGURED',
  'BYOK_KEY_MISSING',
  'QUOTA_EXCEEDED',
]);

const FREE_DICT_URL = 'https://api.dictionaryapi.dev/api/v2/entries/en';
const DATAMUSE_URL = 'https://api.datamuse.com/words';
const GOOGLE_GTX_URL = 'https://translate.googleapis.com/translate_a/single';
const MYMEMORY_URL = 'https://api.mymemory.translated.net/get';
const MYMEMORY_BAD_RE =
  /MYMEMORY WARNING|QUOTA|INVALID|QUERY LENGTH LIMIT|PLEASE SELECT TWO DISTINCT/i;

const ZERO_COST_CONCURRENCY = 4;
const AI_MAX_BATCH = 10;

function cleanWord(raw) {
  return String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u2018\u2019\u02BC\u2032\uFF07]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeWordKey(raw) {
  return cleanWord(raw).toLowerCase();
}

function filterValidFields(targetFields) {
  if (!Array.isArray(targetFields)) return [];
  const seen = new Set();
  const out = [];
  for (const f of targetFields) {
    if (VALID_FIELD_SET.has(f) && !seen.has(f)) {
      seen.add(f);
      out.push(f);
    }
  }
  return out;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isFieldMissing(wordObj, field) {
  if (field === 'partOfSpeech') {
    const raw = wordObj?.partOfSpeech;
    return parsePartOfSpeech(raw).length === 0 && !String(raw || '').trim();
  }
  return !String(wordObj?.[field] || '').trim();
}

function sanitizePartOfSpeech(raw) {
  const parsed = parsePartOfSpeech(raw).filter((abbr) => VALID_POS_ABBRS.has(abbr));
  return parsed.slice(0, 3).join(', ');
}

function sanitizePhonetic(raw) {
  return normalizeIpaString(raw);
}

function sanitizeMeaning(raw, wordText) {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (MYMEMORY_BAD_RE.test(cleaned)) return '';
  const lower = cleaned.toLowerCase();
  const rawWordLower = String(wordText || '').trim().toLowerCase();
  const cleanWordLower = normalizeWordKey(wordText);
  if (lower === rawWordLower || lower === cleanWordLower) return '';
  return cleaned;
}

function sanitizeContext(raw, wordText) {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length < 6) return '';
  const lower = cleaned.toLowerCase();
  const rawWordLower = String(wordText || '').trim().toLowerCase();
  const cleanWordLower = normalizeWordKey(wordText);
  if (lower === rawWordLower || lower === cleanWordLower) return '';
  return cleaned;
}

function sanitizeFieldValue(field, rawValue, wordText) {
  switch (field) {
    case 'partOfSpeech':
      return sanitizePartOfSpeech(rawValue);
    case 'phonetic':
      return sanitizePhonetic(rawValue);
    case 'meaning':
      return sanitizeMeaning(rawValue, wordText);
    case 'context':
      return sanitizeContext(rawValue, wordText);
    default:
      return '';
  }
}

function createEmptyFieldCounts() {
  return {
    meaning: 0,
    partOfSpeech: 0,
    phonetic: 0,
    context: 0,
  };
}

/**
 * Returns subset of valid `targetFields` that are currently empty/missing on `wordObj`.
 */
export function getMissingFields(wordObj, targetFields = BACKFILL_FIELDS) {
  if (!wordObj || typeof wordObj !== 'object') return [];
  return filterValidFields(targetFields).filter((field) => isFieldMissing(wordObj, field));
}

/**
 * Computes per-field missing counts and unique incomplete word count.
 */
export function computeMissingStats(words = [], targetFields = BACKFILL_FIELDS) {
  const stats = {
    totalIncomplete: 0,
    ...createEmptyFieldCounts(),
  };
  if (!Array.isArray(words)) return stats;

  const validFields = filterValidFields(targetFields);
  if (validFields.length === 0) return stats;

  for (const w of words) {
    if (!w || typeof w !== 'object') continue;
    const missing = getMissingFields(w, validFields);
    if (missing.length > 0) {
      stats.totalIncomplete += 1;
      for (const f of missing) {
        stats[f] += 1;
      }
    }
  }
  return stats;
}

/**
 * Builds a strict non-overwrite patch containing ONLY requested fields that are currently
 * empty on `wordObj` and have valid sanitized values on `candidate`.
 * Returns `null` if no fields can be filled.
 */
export function buildSafePatch(wordObj, candidate, targetFields = BACKFILL_FIELDS) {
  if (!wordObj || typeof wordObj !== 'object' || !candidate || typeof candidate !== 'object') {
    return null;
  }

  const missing = getMissingFields(wordObj, targetFields);
  if (missing.length === 0) return null;

  const patch = {};
  const filledFields = [];
  const wordText = wordObj.word || '';

  for (const field of missing) {
    const sanitized = sanitizeFieldValue(field, candidate[field], wordText);
    if (sanitized) {
      patch[field] = sanitized;
      filledFields.push(field);
    }
  }

  if (filledFields.length === 0) return null;
  return { patch, filledFields };
}

async function runWithConcurrency(items, limit, worker, signal) {
  const results = new Array(items.length);
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      if (signal?.aborted) return;
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  };

  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

function pickBestExample(entries, cleanedWord, preferredPos) {
  const wordLower = cleanedWord.toLowerCase();
  const preferredPosSet = new Set(parsePartOfSpeech(preferredPos));
  const isSingleWord = /^[a-z'-]+$/i.test(wordLower);
  const wordRe = isSingleWord ? new RegExp(`\\b${escapeRegExp(wordLower)}\\b`, 'i') : null;

  let bestExample = '';
  let bestScore = -1;

  for (const entry of entries) {
    const meanings = Array.isArray(entry?.meanings) ? entry.meanings : [];
    for (const m of meanings) {
      const mPos = sanitizePartOfSpeech(m?.partOfSpeech);
      const posMatch = mPos && mPos.split(',').some((p) => preferredPosSet.has(p.trim()));
      const definitions = Array.isArray(m?.definitions) ? m.definitions : [];
      for (const d of definitions) {
        const example = String(d?.example || '').replace(/\s+/g, ' ').trim();
        if (example.length < 12 || example.length > 280) continue;
        if (example.toLowerCase() === wordLower) continue;

        let score = 0;
        if (wordRe ? wordRe.test(example) : example.toLowerCase().includes(wordLower)) {
          score += 2;
        }
        if (posMatch) {
          score += 1;
        }

        if (score > bestScore) {
          bestScore = score;
          bestExample = example;
        }
      }
    }
  }

  return bestExample;
}

async function fetchFreeDictionaryEntry(word, { fetchFn, preferredPos, signal }) {
  const cleaned = cleanWord(word);
  if (!cleaned || signal?.aborted || typeof fetchFn !== 'function') {
    return { phonetic: '', partOfSpeech: '', context: '' };
  }

  try {
    const res = await fetchFn(
      `${FREE_DICT_URL}/${encodeURIComponent(cleaned.toLowerCase())}`,
      signal ? { signal } : undefined
    );
    if (!res?.ok) {
      return { phonetic: '', partOfSpeech: '', context: '' };
    }
    const json = await res.json();
    const entries = Array.isArray(json) ? json : [];
    if (entries.length === 0) {
      return { phonetic: '', partOfSpeech: '', context: '' };
    }

    let phonetic = '';
    const posTokens = [];

    for (const entry of entries) {
      if (!phonetic) {
        const rawIpa =
          String(entry?.phonetic || '').trim() ||
          String(entry?.phonetics?.find((p) => p?.text)?.text || '').trim();
        phonetic = sanitizePhonetic(rawIpa);
      }
      const meanings = Array.isArray(entry?.meanings) ? entry.meanings : [];
      for (const m of meanings) {
        const pos = sanitizePartOfSpeech(m?.partOfSpeech);
        if (pos) {
          for (const abbr of pos.split(',').map((s) => s.trim())) {
            if (abbr && !posTokens.includes(abbr)) posTokens.push(abbr);
          }
        }
      }
    }

    const context = pickBestExample(entries, cleaned, preferredPos);

    return {
      phonetic,
      partOfSpeech: posTokens.slice(0, 3).join(', '),
      context,
    };
  } catch {
    return { phonetic: '', partOfSpeech: '', context: '' };
  }
}

async function fetchDatamuseEntry(word, { fetchFn, lang, fetchPhoneticFn, signal }) {
  const cleaned = cleanWord(word);
  const key = cleaned.toLowerCase();
  if (!key || signal?.aborted) {
    return { phonetic: '', partOfSpeech: '' };
  }

  let phonetic = '';
  let partOfSpeech = '';

  if (/^[a-z'-]+$/.test(key) && typeof fetchFn === 'function') {
    try {
      const res = await fetchFn(
        `${DATAMUSE_URL}?sp=${encodeURIComponent(key)}&md=rp&ipa=1&max=1`,
        signal ? { signal } : undefined
      );
      if (res?.ok) {
        const entries = await res.json();
        const exact = Array.isArray(entries)
          ? entries.find(
              (item) => typeof item?.word === 'string' && item.word.toLowerCase() === key
            )
          : null;
        if (exact && Array.isArray(exact.tags)) {
          const ipaTag = exact.tags.find(
            (t) => typeof t === 'string' && t.startsWith('ipa_pron:')
          );
          if (ipaTag) {
            phonetic = sanitizePhonetic(ipaTag.slice('ipa_pron:'.length));
          }
          const posTags = exact.tags.filter(
            (t) => typeof t === 'string' && VALID_POS_ABBRS.has(t.toLowerCase())
          );
          partOfSpeech = sanitizePartOfSpeech(posTags.join(', '));
        }
      }
    } catch {
      // Ignore network/parse errors and allow fetchPhonetic fallback
    }
  }

  if (!phonetic && !signal?.aborted && typeof fetchPhoneticFn === 'function') {
    try {
      phonetic = sanitizePhonetic(await fetchPhoneticFn(cleaned, lang));
    } catch {
      // Ignore
    }
  }

  return { phonetic, partOfSpeech };
}

async function fetchGoogleGtxTranslation(word, targetLang, { fetchFn, signal }) {
  const cleaned = cleanWord(word);
  if (!cleaned || signal?.aborted || typeof fetchFn !== 'function') return '';
  try {
    const url = `${GOOGLE_GTX_URL}?client=gtx&sl=en&tl=${encodeURIComponent(
      targetLang
    )}&dt=t&q=${encodeURIComponent(cleaned)}`;
    const res = await fetchFn(url, signal ? { signal } : undefined);
    if (!res?.ok) return '';
    const json = await res.json();
    const raw = Array.isArray(json?.[0])
      ? json[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('')
      : '';
    return sanitizeMeaning(raw, cleaned);
  } catch {
    return '';
  }
}

async function fetchMyMemoryTranslation(word, targetLang, { fetchFn, signal }) {
  const cleaned = cleanWord(word);
  if (!cleaned || signal?.aborted || typeof fetchFn !== 'function') return '';
  try {
    const url = `${MYMEMORY_URL}?q=${encodeURIComponent(
      cleaned
    )}&langpair=en|${encodeURIComponent(targetLang)}`;
    const res = await fetchFn(url, signal ? { signal } : undefined);
    if (!res?.ok) return '';
    const json = await res.json();
    if (json?.responseStatus !== undefined && Number(json.responseStatus) !== 200) {
      return '';
    }
    const raw = String(json?.responseData?.translatedText || '').trim();
    if (!raw || MYMEMORY_BAD_RE.test(raw)) return '';
    return sanitizeMeaning(raw, cleaned);
  } catch {
    return '';
  }
}

async function fetchZeroCostMeaningAndExtras(
  word,
  { lang, targetLang, hasGasUrl, fetchFn, lookupWordViaGasFn, signal }
) {
  const cleaned = cleanWord(word);
  const out = { meaning: '', phonetic: '', partOfSpeech: '' };
  if (!cleaned || signal?.aborted) return out;

  const gtx = await fetchGoogleGtxTranslation(cleaned, targetLang, { fetchFn, signal });
  if (gtx) {
    out.meaning = gtx;
    return out;
  }

  if (hasGasUrl && !signal?.aborted && typeof lookupWordViaGasFn === 'function') {
    try {
      const gasRes = await lookupWordViaGasFn({ word: cleaned, lang, targetLang });
      if (gasRes && typeof gasRes === 'object') {
        out.meaning = sanitizeMeaning(gasRes.meaning, cleaned);
        out.phonetic = sanitizePhonetic(gasRes.phonetic);
        out.partOfSpeech = sanitizePartOfSpeech(gasRes.partOfSpeech);
        if (out.meaning) return out;
      }
    } catch {
      // Ignore GAS lookup failure and continue to MyMemory
    }
  }

  if (!signal?.aborted) {
    out.meaning = await fetchMyMemoryTranslation(cleaned, targetLang, { fetchFn, signal });
  }

  return out;
}

async function fetchZeroCostForWord(
  wordObj,
  missingFields,
  { lang, targetLang, hasGasUrl, fetchFn, fetchPhoneticFn, lookupWordViaGasFn, signal, existingCandidate }
) {
  const candidate = {};
  const needSet = new Set(missingFields);
  const wordText = wordObj?.word || '';
  const preferredPos = existingCandidate?.partOfSpeech || wordObj?.partOfSpeech || '';

  const needsDict =
    needSet.has('context') || needSet.has('phonetic') || needSet.has('partOfSpeech');
  const needsMeaning = needSet.has('meaning');

  if (needsDict && !signal?.aborted) {
    const dict = await fetchFreeDictionaryEntry(wordText, {
      fetchFn,
      preferredPos,
      signal,
    });
    if (needSet.has('phonetic') && dict.phonetic) candidate.phonetic = dict.phonetic;
    if (needSet.has('partOfSpeech') && dict.partOfSpeech) {
      candidate.partOfSpeech = dict.partOfSpeech;
    }
    if (needSet.has('context') && dict.context) candidate.context = dict.context;

    const stillNeedPhonetic = needSet.has('phonetic') && !candidate.phonetic;
    const stillNeedPos = needSet.has('partOfSpeech') && !candidate.partOfSpeech;
    if ((stillNeedPhonetic || stillNeedPos) && !signal?.aborted) {
      const dm = await fetchDatamuseEntry(wordText, {
        fetchFn,
        lang,
        fetchPhoneticFn,
        signal,
      });
      if (stillNeedPhonetic && dm.phonetic) candidate.phonetic = dm.phonetic;
      if (stillNeedPos && dm.partOfSpeech) candidate.partOfSpeech = dm.partOfSpeech;
    }
  }

  if (needsMeaning && !signal?.aborted) {
    const mRes = await fetchZeroCostMeaningAndExtras(wordText, {
      lang,
      targetLang,
      hasGasUrl,
      fetchFn,
      lookupWordViaGasFn,
      signal,
    });
    if (mRes.meaning) candidate.meaning = mRes.meaning;
    if (needSet.has('phonetic') && !candidate.phonetic && mRes.phonetic) {
      candidate.phonetic = mRes.phonetic;
    }
    if (needSet.has('partOfSpeech') && !candidate.partOfSpeech && mRes.partOfSpeech) {
      candidate.partOfSpeech = mRes.partOfSpeech;
    }
  }

  return candidate;
}

/**
 * Enriches a batch of words using Hybrid AI first, then zero-cost fetchers ONLY for remaining gaps.
 */
export async function enrichWordsBatch(batchWords, options = {}) {
  const {
    fields = BACKFILL_FIELDS,
    lang = 'English',
    targetLang = 'vi',
    uiLang = 'vi',
    useAi = true,
    hasGasUrl = false,
    signal,
    deps = {},
  } = options;

  const targetFields = filterValidFields(fields);
  const words = Array.isArray(batchWords)
    ? batchWords.filter((w) => w && typeof w === 'object' && w.id)
    : [];

  if (words.length === 0 || targetFields.length === 0) {
    return {
      patches: [],
      skippedIds: words.map((w) => w.id),
      aiUsed: false,
      aiUnavailableReason: null,
    };
  }

  const enrichWordsFn = deps.enrichWords || enrichWords;
  const getAiConfigFn = deps.getAiConfig || getAiConfig;
  const fetchFn = deps.fetch || globalThis.fetch;
  const fetchPhoneticFn = deps.fetchPhonetic || fetchPhonetic;
  const lookupWordViaGasFn = deps.lookupWordViaGas || lookupWordViaGas;

  const candidatesById = new Map();
  let aiUsed = false;
  let aiUnavailableReason = null;

  const wordsMissingAny = words.filter((w) => getMissingFields(w, targetFields).length > 0);

  let aiMode = 'auto';
  try {
    aiMode = getAiConfigFn()?.mode ?? 'auto';
  } catch {
    aiMode = 'auto';
  }

  const shouldTryAi =
    Boolean(useAi) && aiMode !== 'off' && wordsMissingAny.length > 0 && !signal?.aborted;

  if (shouldTryAi) {
    for (let i = 0; i < wordsMissingAny.length; i += AI_MAX_BATCH) {
      if (signal?.aborted) break;
      const aiChunk = wordsMissingAny.slice(i, i + AI_MAX_BATCH);
      let res = null;
      try {
        res = await enrichWordsFn({
          words: aiChunk.map((w) => ({
            word: cleanWord(w.word),
            meaning: String(w.meaning || '').trim(),
            partOfSpeech: String(w.partOfSpeech || '').trim(),
            phonetic: String(w.phonetic || '').trim(),
            context: String(w.context || '').trim(),
          })),
          lang,
          targetLang,
          uiLang,
        });
      } catch {
        res = { ok: false, code: 'NETWORK_ERROR', fallback: true };
      }

      if (res?.ok) {
        aiUsed = true;
        const aiItems = Array.isArray(res?.data?.items)
          ? res.data.items
          : Array.isArray(res?.items)
            ? res.items
            : [];
        const byWordKey = new Map();
        for (const item of aiItems) {
          const key = normalizeWordKey(item?.word);
          if (key && !byWordKey.has(key)) {
            byWordKey.set(key, item);
          }
        }
        for (const w of aiChunk) {
          const match = byWordKey.get(normalizeWordKey(w.word));
          if (match) {
            candidatesById.set(w.id, {
              meaning: match.meaning,
              partOfSpeech: match.partOfSpeech,
              phonetic: match.phonetic,
              context: match.context,
            });
          }
        }
      } else if (res?.code && AI_UNAVAILABLE_CODES.has(res.code)) {
        aiUnavailableReason = res.code;
        break;
      }
    }
  }

  // Determine which words still have missing fields after the AI pass
  const gapTasks = [];
  for (const w of wordsMissingAny) {
    const existingCandidate = candidatesById.get(w.id) || {};
    const aiSafe = buildSafePatch(w, existingCandidate, targetFields);
    const aiFilledSet = new Set(aiSafe?.filledFields || []);
    const remainingMissing = getMissingFields(w, targetFields).filter(
      (f) => !aiFilledSet.has(f)
    );
    if (remainingMissing.length > 0) {
      gapTasks.push({ wordObj: w, remainingMissing, existingCandidate: aiSafe?.patch || {} });
    }
  }

  if (gapTasks.length > 0 && !signal?.aborted) {
    const zeroCostResults = await runWithConcurrency(
      gapTasks,
      ZERO_COST_CONCURRENCY,
      async (task) => {
        if (typeof deps.fetchZeroCostCandidate === 'function') {
          try {
            return await deps.fetchZeroCostCandidate({
              word: task.wordObj,
              missingFields: task.remainingMissing,
              lang,
              targetLang,
              hasGasUrl,
              signal,
            });
          } catch {
            return null;
          }
        }
        return fetchZeroCostForWord(task.wordObj, task.remainingMissing, {
          lang,
          targetLang,
          hasGasUrl,
          fetchFn,
          fetchPhoneticFn,
          lookupWordViaGasFn,
          signal,
          existingCandidate: task.existingCandidate,
        });
      },
      signal
    );

    for (let i = 0; i < gapTasks.length; i += 1) {
      const zc = zeroCostResults[i];
      if (!zc || typeof zc !== 'object') continue;
      const { wordObj, remainingMissing } = gapTasks[i];
      const merged = { ...(candidatesById.get(wordObj.id) || {}) };
      for (const f of remainingMissing) {
        if (zc[f] !== undefined && zc[f] !== null && String(zc[f]).trim() !== '') {
          merged[f] = zc[f];
        }
      }
      candidatesById.set(wordObj.id, merged);
    }
  }

  const patches = [];
  const skippedIds = [];

  for (const w of words) {
    const built = buildSafePatch(w, candidatesById.get(w.id), targetFields);
    if (built) {
      patches.push({
        id: w.id,
        patch: built.patch,
        filledFields: built.filledFields,
      });
    } else {
      skippedIds.push(w.id);
    }
  }

  return {
    patches,
    skippedIds,
    aiUsed,
    aiUnavailableReason,
  };
}

/**
 * Runs multi-field backfill across all incomplete words in batches, persisting each batch
 * immediately and reporting progress through `onBatchComplete`.
 */
export async function runBackfillWords({
  words = [],
  fields = BACKFILL_FIELDS,
  lang = 'English',
  targetLang = 'vi',
  uiLang = 'vi',
  batchSize = 8,
  hasGasUrl = false,
  signal,
  onBatchComplete,
  deps = {},
} = {}) {
  const targetFields = filterValidFields(fields);
  const fieldCounts = createEmptyFieldCounts();
  const incompleteWords = (Array.isArray(words) ? words : []).filter(
    (w) => w && typeof w === 'object' && w.id && getMissingFields(w, targetFields).length > 0
  );

  const total = incompleteWords.length;
  if (total === 0 || targetFields.length === 0) {
    return {
      checkedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      aborted: Boolean(signal?.aborted),
      fieldCounts,
      usedAi: false,
      aiFallbackReason: null,
    };
  }

  const persistBatch = deps.batchEditWords || batchEditWords;
  const step = Math.max(1, Number(batchSize) || 8);

  let checkedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let aborted = false;
  let usedAi = false;
  let aiFallbackReason = null;
  let useAi = true;

  for (let i = 0; i < total; i += step) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }

    const chunk = incompleteWords.slice(i, i + step);
    const batchRes = await enrichWordsBatch(chunk, {
      fields: targetFields,
      lang,
      targetLang,
      uiLang,
      useAi,
      hasGasUrl,
      signal,
      deps,
    });

    if (batchRes.aiUsed) {
      usedAi = true;
    }
    if (batchRes.aiUnavailableReason) {
      useAi = false;
      if (!aiFallbackReason) {
        aiFallbackReason = batchRes.aiUnavailableReason;
      }
    }

    if (signal?.aborted) {
      aborted = true;
      break;
    }

    const updatedItems = [];
    let batchSkipped = batchRes.skippedIds.length;

    if (batchRes.patches.length > 0) {
      const edits = batchRes.patches.map((p) => ({ id: p.id, ...p.patch }));
      const persistRes = await persistBatch({ edits, lang });
      const failedSet = new Set(
        Array.isArray(persistRes?.failedIds) ? persistRes.failedIds : []
      );
      const serverById = new Map();
      for (const item of Array.isArray(persistRes?.updatedItems)
        ? persistRes.updatedItems
        : []) {
        if (item?.id) serverById.set(item.id, item);
      }

      for (const p of batchRes.patches) {
        if (failedSet.has(p.id)) {
          batchSkipped += 1;
          continue;
        }
        const serverItem = serverById.get(p.id);
        const merged = { id: p.id, ...p.patch };
        if (serverItem && typeof serverItem === 'object') {
          for (const f of p.filledFields) {
            if (
              serverItem[f] !== undefined &&
              serverItem[f] !== null &&
              String(serverItem[f]).trim() !== ''
            ) {
              merged[f] = serverItem[f];
            }
          }
        }
        updatedItems.push(merged);
        for (const f of p.filledFields) {
          if (f in fieldCounts) fieldCounts[f] += 1;
        }
      }
    }

    checkedCount += chunk.length;
    updatedCount += updatedItems.length;
    skippedCount += batchSkipped;
    const done = Math.min(i + chunk.length, total);

    if (typeof onBatchComplete === 'function') {
      try {
        onBatchComplete({
          updatedItems,
          done,
          total,
          checkedCount,
          updatedCount,
          fieldCounts: { ...fieldCounts },
          usedAi,
        });
      } catch {
        // Ignore UI callback errors
      }
    }
  }

  return {
    checkedCount,
    updatedCount,
    skippedCount,
    aborted,
    fieldCounts,
    usedAi,
    aiFallbackReason,
  };
}
