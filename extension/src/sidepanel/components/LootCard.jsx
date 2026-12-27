import { useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  Database,
  Link2,
  Loader2,
  Play,
  Plus,
  Sparkles,
  Star,
  Trash2,
  Volume2,
} from 'lucide-react';
import { formatTimestamp } from '../i18n';
import { speakWord } from '../../utils/speech';

export default function LootCard({
  item,
  sheetLang,
  lootWordSet,
  t,
  onSaveToDb,
  onDeleteItem,
  onExpandPhrase,
  onQuickSaveRelated,
  onScrollToEcho,
  onJumpToVideoTime,
}) {
  const [expanding, setExpanding] = useState(false);
  const [savingDb, setSavingDb] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [addingTermKey, setAddingTermKey] = useState('');

  const handleSpeak = () => {
    if (item?.word) {
      speakWord(item.word, sheetLang || 'English');
    }
  };

  const handleExpandClick = async () => {
    if (!item?.phraseSuggestion?.phrase || expanding) return;
    setExpanding(true);
    try {
      await onExpandPhrase?.(item, item.phraseSuggestion.phrase);
    } finally {
      setExpanding(false);
    }
  };

  const handleSaveClick = async () => {
    if (savingDb || !onSaveToDb) return;
    setSavingDb(true);
    try {
      await onSaveToDb(item);
    } finally {
      setSavingDb(false);
    }
  };

  const handleDeleteClick = async () => {
    if (deleting || !onDeleteItem) return;
    setDeleting(true);
    try {
      await onDeleteItem(item);
    } finally {
      setDeleting(false);
    }
  };

  const handleEchoQuickSave = async (payload, key) => {
    if (!onQuickSaveRelated || addingTermKey) return;
    setAddingTermKey(key);
    try {
      await onQuickSaveRelated(payload);
    } finally {
      setAddingTermKey('');
    }
  };

  const isVideoItem =
    item.sourceType === 'video' &&
    item.timestampSec !== null &&
    item.timestampSec !== undefined;
  const echoes = Array.isArray(item.inArticleEchoes) ? item.inArticleEchoes : [];
  const similar = Array.isArray(item.similarExpressions) ? item.similarExpressions : [];

  const isSaved = item.status === 'saved' && !item.duplicate;
  const isDuplicate = item.status === 'duplicate' || Boolean(item.duplicate);
  const isError = item.status === 'error';
  const isUnsaved = !isSaved && !isDuplicate && !isError;
  const isLoadingMeta = item.status === 'loading' || item.status === 'saving';
  const canSaveToDb = !isSaved && !isDuplicate && !savingDb && item.status !== 'saving';

  const cardSurfaceClass = isError
    ? 'border-rose-300 bg-rose-50/70'
    : isUnsaved
      ? 'border-amber-300/90 bg-amber-50/75 hover:border-amber-400/90'
      : 'border-zinc-200/80 bg-white hover:border-zinc-300';

  const dividerClass = isError
    ? 'border-rose-200/80'
    : isUnsaved
      ? 'border-amber-200/75'
      : 'border-zinc-100';

  const mutedTextClass = isError
    ? 'text-rose-800/80'
    : isUnsaved
      ? 'text-amber-950/65'
      : 'text-zinc-500';

  const contextTextClass = isError
    ? 'text-rose-900/80'
    : isUnsaved
      ? 'text-amber-950/75'
      : 'text-zinc-600';

  const iconBtnClass = isUnsaved
    ? 'border-amber-200/90 bg-white/90 text-amber-900 hover:border-amber-300 hover:bg-white'
    : isError
      ? 'border-rose-200/90 bg-white/90 text-rose-800 hover:border-rose-300 hover:bg-white'
      : 'border-zinc-200/90 bg-zinc-50 text-zinc-600 hover:border-zinc-300 hover:bg-zinc-100';

  return (
    <article
      className={`nw-loot-in rounded-xl border p-3 transition-colors duration-150 ${cardSurfaceClass}`}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="break-words text-[15px] font-semibold leading-snug tracking-[-0.015em] text-zinc-900">
              {item.word}
            </h3>
            {item.partOfSpeech && (
              <span
                className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                  isUnsaved
                    ? 'bg-white/80 text-amber-900 ring-1 ring-amber-200/90'
                    : 'bg-zinc-100 text-zinc-600'
                }`}
              >
                {item.partOfSpeech.split(/[,;/|]+/)[0].trim()}
              </span>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {item.phonetic && (
              <span className={`font-mono text-[11px] ${mutedTextClass}`}>
                {item.phonetic}
              </span>
            )}
            {isVideoItem && (
              <button
                type="button"
                onClick={() => onJumpToVideoTime?.(item.timestampSec)}
                title={t.jumpToTime(formatTimestamp(item.timestampSec))}
                className="nw-tabular inline-flex cursor-pointer items-center gap-1 rounded-full bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 ring-1 ring-rose-200/80 transition-colors hover:bg-rose-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-rose-600"
              >
                <Play className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                {formatTimestamp(item.timestampSec)}
              </button>
            )}

            {/* Status badges */}
            {isLoadingMeta && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100/90 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden="true" />
                {item.status === 'saving' ? t.savingDbBtn : t.loadingBadge}
              </span>
            )}
            {isSaved && item.queued && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900">
                {t.queuedBadge}
              </span>
            )}
            {isSaved && !item.queued && (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-200/80">
                <Check className="h-2.5 w-2.5" aria-hidden="true" />
                {t.savedDbBadge}
              </span>
            )}
            {isDuplicate && !item.queued && (
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[10px] font-medium text-zinc-600 ring-1 ring-zinc-200/80">
                {t.duplicateDbBadge}
              </span>
            )}
            {!isLoadingMeta && isUnsaved && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-200/75 px-2 py-0.5 text-[10px] font-semibold text-amber-950">
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-600"
                  aria-hidden="true"
                />
                {t.unsavedWordBadge}
              </span>
            )}
          </div>
        </div>

        {/* Action buttons: Save to DB + Speak + Delete */}
        <div className="flex shrink-0 items-center gap-1">
          {(canSaveToDb || savingDb) && (
            <button
              type="button"
              onClick={handleSaveClick}
              disabled={savingDb}
              className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-[11px] font-semibold text-white transition-colors duration-150 disabled:cursor-wait disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-1 ${
                isError
                  ? 'bg-rose-600 hover:bg-rose-700 focus-visible:outline-rose-600'
                  : 'bg-blue-700 hover:bg-blue-800 focus-visible:outline-blue-700'
              }`}
            >
              {savingDb ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Database className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>
                {savingDb
                  ? t.savingDbBtn
                  : isError
                    ? t.retrySaveBtn
                    : t.saveToDbBtn}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={handleSpeak}
            title={t.pronounceTooltip(item.word)}
            aria-label={t.pronounceTooltip(item.word)}
            className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg border transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-700 ${iconBtnClass} ${
              isUnsaved || isError ? '' : 'text-blue-700 hover:border-blue-200 hover:bg-blue-50'
            }`}
          >
            <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={handleDeleteClick}
            disabled={deleting}
            title={t.deleteWordTooltip(item.word)}
            aria-label={t.deleteWordTooltip(item.word)}
            className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg border transition-colors duration-150 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 disabled:cursor-wait disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-rose-600 ${iconBtnClass}`}
          >
            {deleting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {item.meaning ? (
        <p className="mt-2 text-[13px] font-medium leading-snug text-blue-800">
          {item.meaning}
        </p>
      ) : isLoadingMeta ? (
        <div className="mt-2 flex flex-col gap-1.5" aria-hidden="true">
          <div
            className={`h-3.5 w-4/5 animate-pulse rounded-md ${
              isUnsaved ? 'bg-amber-200/70' : 'bg-zinc-200/80'
            }`}
          />
          <div
            className={`h-3 w-1/2 animate-pulse rounded-md ${
              isUnsaved ? 'bg-amber-200/50' : 'bg-zinc-100'
            }`}
          />
        </div>
      ) : null}

      {isError && item.error && (
        <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-rose-100/80 px-2.5 py-1.5 text-[11px] font-medium text-rose-900">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-700" aria-hidden="true" />
          <span className="break-words">{item.error}</span>
        </div>
      )}

      {item.context && item.context.toLowerCase() !== item.word.toLowerCase() && (
        <p className={`mt-1.5 line-clamp-2 text-[11.5px] leading-relaxed ${contextTextClass}`}>
          “{item.context}”
        </p>
      )}

      {item.phraseSuggestion?.phrase &&
        item.phraseSuggestion.phrase.toLowerCase() !== item.word.toLowerCase() && (
          <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-blue-200/80 bg-blue-50/75 px-2.5 py-1.5">
            <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-blue-950">
              <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-blue-700" aria-hidden="true" />
              <span className="truncate">
                <span className="text-blue-800/80">{t.expandPhraseLabel} </span>
                <strong className="font-semibold">“{item.phraseSuggestion.phrase}”</strong>
              </span>
            </div>
            <button
              type="button"
              onClick={handleExpandClick}
              disabled={expanding}
              className="shrink-0 cursor-pointer rounded-lg bg-blue-700 px-2 py-0.5 text-[10.5px] font-semibold text-white transition-colors duration-150 hover:bg-blue-800 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-700"
            >
              {expanding ? t.expanding : t.expandPhraseBtn}
            </button>
          </div>
        )}

      {echoes.length > 0 && (
        <div className={`mt-2.5 border-t pt-2 ${dividerClass}`}>
          <div className={`mb-1.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide ${mutedTextClass}`}>
            <Link2 className="h-3 w-3" aria-hidden="true" />
            <span>{t.inArticleTitle}</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {echoes.map((echo) => {
              const key = `echo:${echo.term.toLowerCase()}`;
              const inLoot = lootWordSet?.has(echo.term.toLowerCase());
              const isBusy = addingTermKey === key;
              return (
                <span
                  key={`${echo.term}-${echo.paragraphIdx}`}
                  className="inline-flex items-center overflow-hidden rounded-full border border-emerald-200/90 bg-emerald-50/80 text-[11px] text-emerald-900"
                >
                  <button
                    type="button"
                    onClick={() => onScrollToEcho?.(echo)}
                    title={echo.snippet || t.scrollToEchoTooltip(echo.surfaceForm)}
                    className="cursor-pointer px-2 py-0.5 font-medium transition-colors duration-150 hover:bg-emerald-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-emerald-700"
                  >
                    {echo.surfaceForm}
                  </button>
                  <span className="h-3 w-px bg-emerald-200" aria-hidden="true" />
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() =>
                      handleEchoQuickSave(
                        {
                          word: echo.term,
                          context: echo.snippet || item.context,
                          sourceUrl: item.sourceUrl,
                          sourceType: item.sourceType,
                          inNotebook: false,
                        },
                        key
                      )
                    }
                    title={inLoot ? t.notifyAlreadyInLoot(echo.term) : t.quickSaveTooltip(echo.term)}
                    aria-label={t.quickSaveTooltip(echo.term)}
                    className="cursor-pointer px-1.5 py-0.5 text-emerald-700 transition-colors duration-150 hover:bg-emerald-200/70 disabled:cursor-wait focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-emerald-700"
                  >
                    {isBusy ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden="true" />
                    ) : inLoot ? (
                      <Check className="h-2.5 w-2.5" aria-hidden="true" />
                    ) : (
                      <Plus className="h-2.5 w-2.5" aria-hidden="true" />
                    )}
                  </button>
                </span>
              );
            })}
          </div>
        </div>
      )}

      {similar.length > 0 && (
        <div className={`mt-2.5 border-t pt-2 ${dividerClass}`}>
          <div className={`mb-1.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide ${mutedTextClass}`}>
            <Sparkles className="h-3 w-3" aria-hidden="true" />
            <span>{t.similarTitle}</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {similar.map((sim) => (
              <span
                key={sim.term}
                title={
                  sim.inNotebook
                    ? `${t.savedInNotebook}${sim.savedMeaning ? `: ${sim.savedMeaning}` : ''}`
                    : t.similarReadOnlyHint
                }
                className={`inline-flex select-none items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                  sim.inNotebook
                    ? 'border-amber-200/90 bg-amber-100/60 text-amber-900'
                    : isUnsaved
                      ? 'border-amber-200/70 bg-white/70 text-amber-950/80'
                      : 'border-zinc-200/80 bg-zinc-50 text-zinc-700'
                }`}
              >
                {sim.inNotebook && (
                  <Star
                    className="h-2.5 w-2.5 shrink-0 fill-amber-500 text-amber-500"
                    aria-hidden="true"
                  />
                )}
                <span>{sim.term}</span>
              </span>
            ))}
          </div>
        </div>
      )}
    </article>
  );
}
