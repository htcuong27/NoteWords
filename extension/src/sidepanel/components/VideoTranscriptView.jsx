import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Gauge,
  Loader2,
  Plus,
  RefreshCw,
  Repeat,
  RotateCcw,
  Subtitles,
  Volume2,
  X,
  Zap,
} from 'lucide-react';
import { formatTimestamp } from '../i18n';
import { speakWord } from '../../utils/speech';
import {
  cleanSelectedPhrase,
  computeHoverTooltipPosition,
  computeTranscriptRenderWindow,
  shouldEnableHoverLookup,
} from '../utils/transcriptStream';
import LootCard from './LootCard';

const REACTION_WINDOW_SEC = 2.5;
const SKELETON_ROWS = [
  { line1: 'w-11/12', line2: 'w-2/3' },
  { line1: 'w-full', line2: 'w-1/2' },
  { line1: 'w-10/12', line2: 'w-3/4' },
  { line1: 'w-9/12', line2: 'w-2/5' },
];

function splitCueTokens(text) {
  return String(text || '').split(/(\s+)/);
}

function cleanClickedToken(raw) {
  return String(raw || '')
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
    .trim();
}

export default function VideoTranscriptView({
  ytState,
  loot,
  lootWordSet,
  sheetLang,
  battlePaused = false,
  t,
  onControl,
  onCaptureFromCue,
  onSaveToDb,
  onDeleteItem,
  onExpandPhrase,
  onQuickSaveRelated,
  onJumpToVideoTime,
  onLookupWord,
}) {
  const [subTab, setSubTab] = useState('transcript'); // 'transcript' | 'loot'
  const [extraBefore, setExtraBefore] = useState(0);
  const [extraAfter, setExtraAfter] = useState(0);
  const [hoverTip, setHoverTip] = useState(null);
  const [pinnedTip, setPinnedTip] = useState(null);
  const activeCueRef = useRef(null);
  const popoverRef = useRef(null);
  const hoverCacheRef = useRef(new Map());
  const hoverInflightRef = useRef(new Map());
  const hoverTimerRef = useRef(null);
  const hoverSeqRef = useRef(0);
  const pinnedSeqRef = useRef(0);
  const justDraggedSelectionRef = useRef(false);

  const cues = Array.isArray(ytState?.cues) ? ytState.cues : [];
  const tracks = Array.isArray(ytState?.tracks) ? ytState.tracks : [];
  const currentTime = Number(ytState?.currentTime) || 0;
  const isVideoPaused = Boolean(ytState?.paused);
  const prevVideoPausedRef = useRef(isVideoPaused);
  const hoverEnabled = shouldEnableHoverLookup({ isVideoPaused, battlePaused });
  const isPausedMode = !hoverEnabled;
  const loop = ytState?.loop || null;
  const isPartial = Boolean(ytState?.isPartial);
  const totalCount = Math.max(cues.length, Number(ytState?.totalCount) || 0);
  const livePreview = ytState?.livePreview || null;

  const cueById = useMemo(() => {
    const map = new Map();
    for (let i = 0; i < cues.length; i += 1) {
      const cue = cues[i];
      if (cue?.id !== undefined && cue?.id !== null) {
        map.set(String(cue.id), cue);
      }
    }
    return map;
  }, [cues]);

  const clearHoverTip = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    hoverSeqRef.current += 1;
    setHoverTip(null);
  }, []);

  const clearPinnedTip = useCallback(() => {
    pinnedSeqRef.current += 1;
    setPinnedTip(null);
  }, []);

  // Toggle between hover mode (playing) and click/drag-translate mode (paused)
  useEffect(() => {
    if (isPausedMode) {
      clearHoverTip();
    } else {
      clearPinnedTip();
    }
  }, [isPausedMode, clearHoverTip, clearPinnedTip]);

  // Reset expanded window & tips whenever video/tab changes
  useEffect(() => {
    setExtraBefore(0);
    setExtraAfter(0);
    clearHoverTip();
    clearPinnedTip();
  }, [ytState?.videoId, clearHoverTip, clearPinnedTip]);

  useEffect(() => {
    clearHoverTip();
    clearPinnedTip();
  }, [subTab, clearHoverTip, clearPinnedTip]);

  useEffect(() => {
    const onScroll = () => {
      clearHoverTip();
      clearPinnedTip();
    };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
      clearHoverTip();
      clearPinnedTip();
    };
  }, [clearHoverTip, clearPinnedTip]);

  useEffect(() => {
    if (!pinnedTip) return undefined;
    const onDocMouseDown = (event) => {
      if (popoverRef.current?.contains(event.target)) return;
      clearPinnedTip();
    };
    const onDocKeyDown = (event) => {
      if (event.key === 'Escape') {
        clearPinnedTip();
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onDocKeyDown);
    };
  }, [pinnedTip, clearPinnedTip]);

  const lootByWord = useMemo(() => {
    const map = new Map();
    for (const item of loot || []) {
      const k = String(item?.word || '').trim().toLowerCase();
      if (k && item?.meaning && !map.has(k)) {
        map.set(k, item);
      }
    }
    return map;
  }, [loot]);

  const getInstantLookup = useCallback(
    (term) => {
      const lower = String(term || '').trim().toLowerCase();
      if (!lower) return null;
      const lootHit = lootByWord.get(lower);
      if (lootHit) {
        return {
          word: lootHit.word || term,
          meaning: lootHit.meaning || '',
          phonetic: lootHit.phonetic || '',
          partOfSpeech: lootHit.partOfSpeech || '',
          inNotebook: Boolean(lootHit.inDb || lootHit.status === 'saved'),
        };
      }
      return hoverCacheRef.current.get(lower) || null;
    },
    [lootByWord]
  );

  const resolveTermLookup = useCallback(
    (term) => {
      const clean = String(term || '').trim();
      const lower = clean.toLowerCase();
      if (!lower || typeof onLookupWord !== 'function') {
        return Promise.resolve({
          word: clean,
          meaning: '',
          phonetic: '',
          partOfSpeech: '',
          inNotebook: false,
        });
      }
      const instant = getInstantLookup(clean);
      if (instant) return Promise.resolve(instant);

      let req = hoverInflightRef.current.get(lower);
      if (!req) {
        req = Promise.resolve(onLookupWord(clean))
          .then((res) => {
            const data = {
              word: res?.word || clean,
              meaning: String(res?.meaning || '').trim(),
              phonetic: String(res?.phonetic || '').trim(),
              partOfSpeech: String(res?.partOfSpeech || '').trim(),
              inNotebook: Boolean(res?.inNotebook),
            };
            const cache = hoverCacheRef.current;
            if (cache.has(lower)) cache.delete(lower);
            cache.set(lower, data);
            while (cache.size > 200) {
              const oldest = cache.keys().next().value;
              if (oldest === undefined) break;
              cache.delete(oldest);
            }
            return data;
          })
          .catch(() => ({
            word: clean,
            meaning: '',
            phonetic: '',
            partOfSpeech: '',
            inNotebook: false,
          }))
          .finally(() => {
            if (hoverInflightRef.current.get(lower) === req) {
              hoverInflightRef.current.delete(lower);
            }
          });
        hoverInflightRef.current.set(lower, req);
      }
      return req;
    },
    [getInstantLookup, onLookupWord]
  );

  const openPinnedTranslation = useCallback(
    ({ word, rect, context, timestampSec }) => {
      const clean = String(word || '').trim();
      if (!clean) return;
      clearHoverTip();

      const seq = ++pinnedSeqRef.current;
      const isPhrase = /\s/.test(clean);
      const pos = computeHoverTooltipPosition(
        rect,
        { width: window.innerWidth, height: window.innerHeight },
        { width: 256, estimatedHeight: 124, margin: 8, topClearance: 80 }
      );
      const instant = getInstantLookup(clean);

      if (instant) {
        setPinnedTip({
          word: instant.word || clean,
          isPhrase,
          ...pos,
          loading: false,
          meaning: instant.meaning || '',
          phonetic: instant.phonetic || '',
          partOfSpeech: instant.partOfSpeech || '',
          inNotebook: Boolean(instant.inNotebook),
          context: context || clean,
          timestampSec,
        });
        return;
      }

      setPinnedTip({
        word: clean,
        isPhrase,
        ...pos,
        loading: typeof onLookupWord === 'function',
        meaning: '',
        phonetic: '',
        partOfSpeech: '',
        inNotebook: false,
        context: context || clean,
        timestampSec,
      });

      if (typeof onLookupWord !== 'function') return;

      resolveTermLookup(clean).then((data) => {
        if (seq !== pinnedSeqRef.current) return;
        setPinnedTip((prev) =>
          prev
            ? {
                ...prev,
                word: data.word || clean,
                loading: false,
                meaning: data.meaning,
                phonetic: data.phonetic,
                partOfSpeech: data.partOfSpeech,
                inNotebook: data.inNotebook,
              }
            : null
        );
      });
    },
    [clearHoverTip, getInstantLookup, onLookupWord, resolveTermLookup]
  );

  const scheduleHoverLookup = useCallback(
    (cleanedWord, anchorEl) => {
      if (!hoverEnabled || !cleanedWord || !anchorEl) return;
      const instant = getInstantLookup(cleanedWord);

      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }

      const seq = ++hoverSeqRef.current;
      const dwellMs = instant ? 80 : 220;

      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = null;
        if (seq !== hoverSeqRef.current || !anchorEl.isConnected) return;

        const rect = anchorEl.getBoundingClientRect();
        const pos = computeHoverTooltipPosition(rect, {
          width: window.innerWidth,
          height: window.innerHeight,
        });

        if (instant) {
          setHoverTip({
            word: instant.word || cleanedWord,
            ...pos,
            loading: false,
            meaning: instant.meaning || '',
            phonetic: instant.phonetic || '',
            partOfSpeech: instant.partOfSpeech || '',
            inNotebook: Boolean(instant.inNotebook),
          });
          return;
        }

        if (typeof onLookupWord !== 'function') return;

        setHoverTip({
          word: cleanedWord,
          ...pos,
          loading: true,
          meaning: '',
          phonetic: '',
          partOfSpeech: '',
          inNotebook: false,
        });

        resolveTermLookup(cleanedWord).then((data) => {
          if (seq !== hoverSeqRef.current) return;
          setHoverTip((prev) =>
            prev
              ? {
                  ...prev,
                  word: data.word || cleanedWord,
                  loading: false,
                  meaning: data.meaning,
                  phonetic: data.phonetic,
                  partOfSpeech: data.partOfSpeech,
                  inNotebook: data.inNotebook,
                }
              : null
          );
        });
      }, dwellMs);
    },
    [getInstantLookup, hoverEnabled, onLookupWord, resolveTermLookup]
  );

  const capturedWordSet = useMemo(() => {
    const set = new Set();
    for (const item of loot || []) {
      const k = String(item?.word || '').trim().toLowerCase();
      if (k) set.add(k);
    }
    return set;
  }, [loot]);

  const activeCueIndex = useMemo(() => {
    if (!cues.length) return -1;
    let found = -1;
    for (let i = 0; i < cues.length; i += 1) {
      if (cues[i].startSec <= currentTime + 0.15) {
        found = i;
      } else {
        break;
      }
    }
    return found;
  }, [cues, currentTime]);

  const activeCue = activeCueIndex >= 0 ? cues[activeCueIndex] : null;

  const renderWindow = useMemo(
    () =>
      computeTranscriptRenderWindow(cues.length, activeCueIndex, {
        before: 55,
        after: 75,
        extraBefore,
        extraAfter,
      }),
    [cues.length, activeCueIndex, extraBefore, extraAfter]
  );

  const visibleCues = useMemo(
    () => cues.slice(renderWindow.startIdx, renderWindow.endIdx),
    [cues, renderWindow.startIdx, renderWindow.endIdx]
  );

  // Auto-scroll smoothly while playing; on false -> true pause transition, center active cue ONCE then lock scroll
  useEffect(() => {
    const wasPaused = prevVideoPausedRef.current;
    prevVideoPausedRef.current = isVideoPaused;

    if (subTab !== 'transcript' || activeCueIndex < 0) return;

    const justPaused = !wasPaused && isVideoPaused;
    if (!isVideoPaused || justPaused) {
      activeCueRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }
  }, [activeCueIndex, isVideoPaused, subTab]);

  const handleLocateActiveCue = useCallback(() => {
    activeCueRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  }, []);

  const isInReactionWindow = (cue) => {
    if (!isVideoPaused) return false;
    const windowStart = Math.max(0, currentTime - REACTION_WINDOW_SEC);
    return cue.endSec >= windowStart && cue.startSec <= currentTime + 0.2;
  };

  const handleTranscriptMouseUp = (event) => {
    if (popoverRef.current?.contains(event.target)) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const phrase = cleanSelectedPhrase(sel.toString());
    if (!phrase) return;

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const startNode = range.startContainer;
    const startEl =
      startNode?.nodeType === Node.ELEMENT_NODE
        ? startNode
        : startNode?.parentElement || null;
    const cueEl = startEl?.closest?.('[data-cue-id]');
    const cueId = cueEl?.getAttribute('data-cue-id');
    const matchedCue = cueId ? cueById.get(String(cueId)) : null;
    const inLivePreview = Boolean(startEl?.closest?.('[data-live-preview="true"]'));

    const context = matchedCue
      ? matchedCue.text
      : inLivePreview && livePreview?.text
        ? livePreview.text
        : phrase;
    const timestampSec = matchedCue
      ? matchedCue.startSec
      : inLivePreview && livePreview
        ? livePreview.startSec
        : currentTime;

    justDraggedSelectionRef.current = true;
    setTimeout(() => {
      justDraggedSelectionRef.current = false;
    }, 0);

    if (isPausedMode) {
      openPinnedTranslation({ word: phrase, rect, context, timestampSec });
      return;
    }

    sel.removeAllRanges();
    onCaptureFromCue({
      word: phrase,
      context,
      timestampSec,
      videoId: ytState?.videoId || '',
      pageTitle: ytState?.title || '',
    });
  };

  const handleWordActivate = (cleaned, text, cueStartSec, targetEl) => {
    if (justDraggedSelectionRef.current) return;
    if (window.getSelection()?.toString()?.trim()) return;
    if (isPausedMode) {
      openPinnedTranslation({
        word: cleaned,
        rect: targetEl.getBoundingClientRect(),
        context: text,
        timestampSec: cueStartSec,
      });
      return;
    }
    clearHoverTip();
    onCaptureFromCue({
      word: cleaned,
      context: text,
      timestampSec: cueStartSec,
      videoId: ytState?.videoId || '',
      pageTitle: ytState?.title || '',
    });
  };

  const renderClickableCueText = (text, cueStartSec) =>
    splitCueTokens(text).map((part, tokIdx) => {
      if (/^\s+$/.test(part)) return part;
      const cleaned = cleanClickedToken(part);
      if (!cleaned || cleaned.length < 2 || !/[a-zA-Z]/.test(cleaned)) {
        return <span key={tokIdx}>{part}</span>;
      }
      const lower = cleaned.toLowerCase();
      const captured = capturedWordSet.has(lower);
      const isPinnedActive =
        Boolean(pinnedTip) &&
        !pinnedTip.isPhrase &&
        pinnedTip.word.toLowerCase() === lower;
      return (
        <span
          key={tokIdx}
          role="button"
          tabIndex={0}
          onMouseEnter={(e) => {
            if (hoverEnabled) {
              scheduleHoverLookup(cleaned, e.currentTarget);
            }
          }}
          onMouseLeave={clearHoverTip}
          onFocus={(e) => {
            if (hoverEnabled) {
              scheduleHoverLookup(cleaned, e.currentTarget);
            }
          }}
          onBlur={clearHoverTip}
          onClick={(e) =>
            handleWordActivate(cleaned, text, cueStartSec, e.currentTarget)
          }
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleWordActivate(cleaned, text, cueStartSec, e.currentTarget);
            }
          }}
          className={`inline cursor-pointer select-text rounded px-0.5 transition-colors duration-150 hover:bg-blue-100/90 hover:text-blue-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ${
            isPinnedActive
              ? 'bg-blue-100 font-semibold text-blue-950 ring-1 ring-blue-300'
              : captured
                ? 'bg-emerald-50 font-semibold text-emerald-800 underline decoration-emerald-400 underline-offset-2'
                : ''
          }`}
        >
          {part}
          {captured && (
            <Check
              className="ml-0.5 inline h-2.5 w-2.5 text-emerald-600"
              aria-hidden="true"
            />
          )}
        </span>
      );
    });

  return (
    <div className="flex flex-col gap-2.5">
      {/* Sub-tabs: Transcript | Loot (N) */}
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex rounded-lg bg-zinc-200/60 p-0.5">
          <button
            type="button"
            onClick={() => setSubTab('transcript')}
            className={`cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ${
              subTab === 'transcript'
                ? 'bg-white text-zinc-900 shadow-2xs'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            {t.tabTranscript}
          </button>
          <button
            type="button"
            onClick={() => setSubTab('loot')}
            className={`nw-tabular cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ${
              subTab === 'loot'
                ? 'bg-white text-zinc-900 shadow-2xs'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            {t.tabLoot(loot.length)}
          </button>
        </div>

        {tracks.length > 0 && subTab === 'transcript' && (
          <select
            aria-label={t.videoTrackLabel}
            value={ytState?.activeTrackKey || ''}
            onChange={(e) =>
              onControl({ action: 'switch_track', trackKey: e.target.value })
            }
            className="nw-select max-w-[144px] py-1 text-[11px]"
          >
            {tracks.map((tr) => (
              <option key={tr.key} value={tr.key}>
                {tr.label}
              </option>
            ))}
          </select>
        )}
      </div>

      {subTab === 'loot' ? (
        loot.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-300 bg-white/80 px-4 py-8 text-center text-xs text-zinc-600">
            {t.videoEmptyLoot}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {loot.map((item) => (
              <LootCard
                key={item.captureId}
                item={item}
                sheetLang={sheetLang}
                lootWordSet={lootWordSet}
                t={t}
                onSaveToDb={onSaveToDb}
                onDeleteItem={onDeleteItem}
                onExpandPhrase={onExpandPhrase}
                onQuickSaveRelated={onQuickSaveRelated}
                onJumpToVideoTime={onJumpToVideoTime}
              />
            ))}
          </div>
        )
      ) : cues.length === 0 && livePreview?.text ? (
        <div className="flex flex-col gap-2">
          <div
            data-live-preview="true"
            onMouseUp={handleTranscriptMouseUp}
            className="nw-loot-in rounded-xl border border-blue-400/80 bg-blue-50/75 px-3 py-2.5"
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 rounded-full bg-blue-700 px-2 py-0.5 text-[10px] font-semibold text-white">
                <Zap className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                {t.videoLivePreviewLabel}
              </span>
              <span className="nw-tabular font-mono text-[10px] font-semibold text-blue-800">
                {formatTimestamp(livePreview.startSec)}
              </span>
            </div>
            <p className="text-[13.5px] leading-[1.6] text-zinc-900">
              {renderClickableCueText(livePreview.text, livePreview.startSec)}
            </p>
          </div>
          {ytState?.loading && (
            <div className="flex items-center justify-center gap-2 py-2 text-[11px] text-zinc-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" aria-hidden="true" />
              <span>{t.videoLoadingCaptions}</span>
            </div>
          )}
        </div>
      ) : ytState?.loading && cues.length === 0 ? (
        <div
          className="flex flex-col gap-2 py-1"
          role="status"
          aria-live="polite"
          aria-label={t.videoLoadingCaptions}
        >
          {SKELETON_ROWS.map((row, i) => (
            <div
              key={i}
              className="rounded-xl border border-zinc-200/75 bg-white px-3 py-2.5"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="h-3 w-10 animate-pulse rounded bg-zinc-200/80" />
                <div className="h-3 w-12 animate-pulse rounded-full bg-zinc-100" />
              </div>
              <div className="flex flex-col gap-1.5">
                <div className={`h-3.5 animate-pulse rounded-md bg-zinc-200/75 ${row.line1}`} />
                <div className={`h-3.5 animate-pulse rounded-md bg-zinc-100 ${row.line2}`} />
              </div>
            </div>
          ))}
        </div>
      ) : cues.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-zinc-300 bg-white/80 px-4 py-8 text-center">
          <Subtitles className="h-5 w-5 text-zinc-400" aria-hidden="true" />
          <h3 className="text-[13px] font-semibold text-zinc-800">
            {ytState?.error === 'FETCH_FAILED'
              ? t.videoFetchError
              : t.videoNoCaptionsTitle}
          </h3>
          <p className="max-w-[260px] text-[11.5px] leading-relaxed text-zinc-500">
            {t.videoNoCaptionsDesc}
          </p>
          <button
            type="button"
            onClick={() => onControl({ action: 'reload_captions' })}
            className="mt-1 inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-zinc-700 transition-colors duration-150 hover:border-zinc-300 hover:bg-zinc-50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {t.videoReload}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {/* Sticky Paused Panel showing exact active dialogue */}
          {isVideoPaused && (
            <div className="sticky top-[72px] z-10 rounded-xl border border-amber-300/90 bg-amber-50/95 px-3 py-2.5 backdrop-blur-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
                    aria-hidden="true"
                  />
                  <span className="nw-tabular truncate text-[11px] font-semibold text-amber-950">
                    {t.videoPausedAt(formatTimestamp(currentTime))}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onControl({ action: 'rewind', seconds: 3 })}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-amber-300/90 bg-white px-2 py-0.5 text-[10.5px] font-semibold text-amber-950 transition-colors duration-150 hover:bg-amber-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-amber-700"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    {t.videoRewind3s}
                  </button>

                  {activeCue && (
                    <button
                      type="button"
                      onClick={handleLocateActiveCue}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-blue-200 bg-white px-2 py-0.5 text-[10.5px] font-semibold text-blue-800 transition-colors duration-150 hover:bg-blue-50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600"
                    >
                      <Crosshair className="h-3 w-3" aria-hidden="true" />
                      {t.videoJumpToActiveLine}
                    </button>
                  )}
                </div>
              </div>

              <div className="mt-2 border-t border-amber-200/80 pt-2">
                {activeCue ? (
                  <>
                    <div className="flex items-center gap-1.5 text-[10px]">
                      <span className="font-semibold text-amber-900/75">
                        {t.videoActiveLineLabel}
                      </span>
                      <span className="nw-tabular font-mono font-semibold text-amber-800">
                        {formatTimestamp(activeCue.startSec)}
                      </span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[12px] font-medium leading-snug text-amber-950">
                      {activeCue.text}
                    </p>
                  </>
                ) : (
                  <p className="text-[11px] italic text-amber-900/75">
                    {t.videoNoActiveLine}
                  </p>
                )}
              </div>
            </div>
          )}

          {isPausedMode ? (
            <p className="rounded-lg border border-blue-200/80 bg-blue-50/75 px-2.5 py-1.5 text-[10.5px] font-medium text-blue-900">
              {t.videoPausedHint}
            </p>
          ) : (
            <p className="rounded-lg bg-zinc-200/50 px-2.5 py-1.5 text-[10.5px] text-zinc-600">
              {t.videoHint}
            </p>
          )}

          {renderWindow.hasEarlier && (
            <button
              type="button"
              onClick={() => setExtraBefore((prev) => prev + 80)}
              className="flex w-full cursor-pointer items-center justify-center gap-1 rounded-lg border border-zinc-200/80 bg-white py-1.5 text-[11px] font-semibold text-zinc-600 transition-colors duration-150 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600"
            >
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
              {t.videoShowEarlier(renderWindow.startIdx)}
            </button>
          )}

          <div
            className="flex flex-col gap-1.5 pb-4"
            onMouseUp={handleTranscriptMouseUp}
          >
            {visibleCues.map((cue, localIdx) => {
              const idx = renderWindow.startIdx + localIdx;
              const isActive = idx === activeCueIndex;
              const inReaction = isInReactionWindow(cue);
              const isLoopingThisCue =
                Boolean(loop) &&
                Math.abs(loop.startSec - cue.startSec) < 0.25;

              const cueCardClass = isActive
                ? 'border-blue-500/80 bg-blue-50/70'
                : inReaction
                  ? 'border-amber-200/80 bg-amber-50/40'
                  : 'border-zinc-200/75 bg-white hover:border-zinc-300';

              return (
                <div
                  key={cue.id}
                  data-cue-id={cue.id}
                  ref={isActive ? activeCueRef : null}
                  className={`rounded-xl border px-3 py-2.5 transition-colors duration-150 ${cueCardClass}`}
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          onControl({ action: 'seek', time: cue.startSec, play: true })
                        }
                        className={`nw-tabular cursor-pointer font-mono text-[10.5px] font-semibold transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ${
                          isActive
                            ? 'text-blue-700 hover:text-blue-900'
                            : 'text-zinc-500 hover:text-blue-700'
                        }`}
                      >
                        {formatTimestamp(cue.startSec)}
                      </button>

                      {isActive && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-blue-600 px-1.5 py-0.5 text-[9.5px] font-semibold text-white">
                          <span
                            className="h-1 w-1 rounded-full bg-blue-100"
                            aria-hidden="true"
                          />
                          {t.videoActiveCueBadge}
                        </span>
                      )}

                      {!isActive && inReaction && (
                        <span className="rounded-full bg-amber-200/75 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-950">
                          {t.videoReactionZone}
                        </span>
                      )}
                    </div>

                    {(inReaction || isActive) && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            onControl({
                              action: 'slow_replay',
                              startSec: Math.max(0, cue.startSec - 0.15),
                              endSec: cue.endSec + 0.2,
                              rate: 0.75,
                            })
                          }
                          className="inline-flex cursor-pointer items-center gap-0.5 rounded-lg border border-zinc-200/90 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-zinc-700 transition-colors duration-150 hover:border-blue-300 hover:text-blue-700 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600"
                        >
                          <Gauge className="h-2.5 w-2.5" aria-hidden="true" />
                          {t.videoSlowReplay}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onControl({
                              action: 'set_loop',
                              enabled: !isLoopingThisCue,
                              startSec: cue.startSec,
                              endSec: cue.endSec,
                            })
                          }
                          className={`inline-flex cursor-pointer items-center gap-0.5 rounded-lg border px-1.5 py-0.5 text-[10px] font-semibold transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600 ${
                            isLoopingThisCue
                              ? 'border-blue-700 bg-blue-700 text-white'
                              : 'border-zinc-200/90 bg-white text-zinc-700 hover:border-blue-300 hover:text-blue-700'
                          }`}
                        >
                          <Repeat className="h-2.5 w-2.5" aria-hidden="true" />
                          {isLoopingThisCue ? t.videoLoopActive : t.videoLoop}
                        </button>
                      </div>
                    )}
                  </div>

                  <p className="text-[13.5px] leading-[1.6] text-zinc-800">
                    {renderClickableCueText(cue.text, cue.startSec)}
                  </p>
                </div>
              );
            })}

            {renderWindow.hasLater && (
              <button
                type="button"
                onClick={() => setExtraAfter((prev) => prev + 80)}
                className="flex w-full cursor-pointer items-center justify-center gap-1 rounded-lg border border-zinc-200/80 bg-white py-1.5 text-[11px] font-semibold text-zinc-600 transition-colors duration-150 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600"
              >
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                {t.videoShowLater(cues.length - renderWindow.endIdx)}
              </button>
            )}

            {isPartial && (
              <div className="flex items-center justify-center gap-2 rounded-full border border-blue-200/80 bg-blue-50/90 px-3 py-1 text-[11px] font-medium text-blue-800">
                <Loader2 className="h-3 w-3 animate-spin text-blue-600" aria-hidden="true" />
                <span className="nw-tabular">
                  {t.videoStreamingMore(cues.length, totalCount)}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {pinnedTip && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={pinnedTip.word}
          style={{
            left: `${pinnedTip.left}px`,
            top: `${pinnedTip.top}px`,
            transform: pinnedTip.placement === 'top' ? 'translateY(-100%)' : 'none',
          }}
          className="fixed z-40 w-[256px] rounded-xl bg-white p-3 text-left shadow-[0_12px_32px_-8px_rgba(24,24,27,0.18),0_2px_6px_rgba(24,24,27,0.06)]"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <span className="break-words text-[13px] font-semibold tracking-[-0.01em] text-zinc-900">
                {pinnedTip.word}
              </span>
              {pinnedTip.isPhrase && (
                <span className="rounded-full bg-blue-50 px-1.5 py-0.5 text-[9.5px] font-semibold text-blue-800">
                  {t.translatePhraseBadge}
                </span>
              )}
              {!pinnedTip.isPhrase && pinnedTip.phonetic && (
                <span className="font-mono text-[10px] text-zinc-500">
                  {pinnedTip.phonetic}
                </span>
              )}
              {!pinnedTip.isPhrase && pinnedTip.partOfSpeech && (
                <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 font-mono text-[9.5px] font-medium text-zinc-600">
                  {pinnedTip.partOfSpeech}
                </span>
              )}
              {pinnedTip.inNotebook && (
                <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-700">
                  {t.hoverInNotebook}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => speakWord(pinnedTip.word, sheetLang || 'English')}
                title={t.pronounceTooltip(pinnedTip.word)}
                aria-label={t.pronounceTooltip(pinnedTip.word)}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-lg text-blue-700 transition-colors duration-150 hover:bg-blue-50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600"
              >
                <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={clearPinnedTip}
                title={t.translateCloseAria}
                aria-label={t.translateCloseAria}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors duration-150 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-600"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {pinnedTip.loading ? (
            <div className="mt-2 flex items-center gap-1.5 text-[11px] text-zinc-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" aria-hidden="true" />
              <span>{t.hoverLookupLoading}</span>
            </div>
          ) : pinnedTip.meaning ? (
            <p className="mt-1.5 break-words text-[12.5px] font-medium leading-snug text-zinc-800">
              {pinnedTip.meaning}
            </p>
          ) : (
            <p className="mt-1.5 text-[11px] text-zinc-500">
              {t.hoverLookupEmpty}
            </p>
          )}

          <div className="mt-2.5 flex items-center justify-end border-t border-zinc-100 pt-2">
            {capturedWordSet.has(pinnedTip.word.toLowerCase()) ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700">
                <Check className="h-3 w-3" aria-hidden="true" />
                {t.translateCapturedBadge}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => {
                  onCaptureFromCue({
                    word: pinnedTip.word,
                    context: pinnedTip.context,
                    timestampSec: pinnedTip.timestampSec,
                    videoId: ytState?.videoId || '',
                    pageTitle: ytState?.title || '',
                  });
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-blue-700 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors duration-150 hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-700"
              >
                <Plus className="h-3 w-3" aria-hidden="true" />
                {t.translateCaptureBtn}
              </button>
            )}
          </div>
        </div>
      )}

      {hoverEnabled && hoverTip && !pinnedTip && (
        <div
          role="tooltip"
          style={{
            left: `${hoverTip.left}px`,
            top: `${hoverTip.top}px`,
            transform: hoverTip.placement === 'top' ? 'translateY(-100%)' : 'none',
          }}
          className="pointer-events-none fixed z-40 w-[238px] rounded-xl bg-white px-3 py-2 text-left shadow-[0_10px_28px_-8px_rgba(24,24,27,0.16),0_2px_6px_rgba(24,24,27,0.05)]"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[12.5px] font-semibold text-zinc-900">
              {hoverTip.word}
            </span>
            {hoverTip.phonetic && (
              <span className="font-mono text-[10px] text-zinc-500">
                {hoverTip.phonetic}
              </span>
            )}
            {hoverTip.partOfSpeech && (
              <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 font-mono text-[9.5px] font-medium text-zinc-600">
                {hoverTip.partOfSpeech}
              </span>
            )}
            {hoverTip.inNotebook && (
              <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-700">
                {t.hoverInNotebook}
              </span>
            )}
          </div>
          {hoverTip.loading ? (
            <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
              <Loader2 className="h-3 w-3 animate-spin text-blue-600" aria-hidden="true" />
              <span>{t.hoverLookupLoading}</span>
            </div>
          ) : hoverTip.meaning ? (
            <p className="mt-1 text-[11.5px] leading-snug text-zinc-800">
              {hoverTip.meaning}
            </p>
          ) : (
            <p className="mt-1 text-[11px] text-zinc-500">
              {t.hoverLookupEmpty}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
