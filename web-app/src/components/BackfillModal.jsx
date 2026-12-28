import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  FileText,
  Languages,
  Loader2,
  RotateCcw,
  Sparkles,
  Square,
  Tag,
  Volume2,
  X,
} from 'lucide-react';
import { BACKFILL_FIELDS, getMissingFields } from '../utils/wordBackfill';

const DEFAULT_MISSING_STATS = {
  totalIncomplete: 0,
  meaning: 0,
  partOfSpeech: 0,
  phonetic: 0,
  context: 0,
};

const FIELD_META = {
  meaning: {
    Icon: Languages,
    labelKey: 'backfillFieldMeaning',
    descKey: 'backfillFieldMeaningDesc',
  },
  partOfSpeech: {
    Icon: Tag,
    labelKey: 'backfillFieldPos',
    descKey: 'backfillFieldPosDesc',
  },
  phonetic: {
    Icon: Volume2,
    labelKey: 'backfillFieldPhonetic',
    descKey: 'backfillFieldPhoneticDesc',
  },
  context: {
    Icon: FileText,
    labelKey: 'backfillFieldContext',
    descKey: 'backfillFieldContextDesc',
  },
};

export default function BackfillModal({
  open,
  onClose,
  words = [],
  missingStats,
  aiMode = 'auto',
  backfillState,
  onStart,
  onStop,
  t,
}) {
  const stats = missingStats || DEFAULT_MISSING_STATS;
  const isRunning = Boolean(backfillState?.running);
  const isStopping = Boolean(backfillState?.stopping);
  const isDoneRun = Boolean(!isRunning && backfillState?.doneRun);
  const [selectedFields, setSelectedFields] = useState([]);

  useEffect(() => {
    if (!open) return;
    if (!isRunning) {
      setSelectedFields(
        BACKFILL_FIELDS.filter((field) => (Number(stats[field]) || 0) > 0)
      );
    }
    // Initialize selections only when the modal opens (not on every live stat update)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !isRunning) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, isRunning, onClose]);

  const selectedWordCount = useMemo(() => {
    if (selectedFields.length === 0) return 0;
    return words.filter((w) => getMissingFields(w, selectedFields).length > 0)
      .length;
  }, [words, selectedFields]);

  if (!open) return null;

  const handleClose = () => {
    if (isRunning) return;
    onClose();
  };

  const toggleField = (field) => {
    if (isRunning) return;
    const count = Number(stats[field]) || 0;
    if (count === 0) return;
    setSelectedFields((prev) =>
      prev.includes(field) ? prev.filter((f) => f !== field) : [...prev, field]
    );
  };

  const handleStart = () => {
    if (isRunning || selectedFields.length === 0 || selectedWordCount === 0) {
      return;
    }
    onStart?.(selectedFields);
  };

  const done = Number(backfillState?.done) || 0;
  const total = Number(backfillState?.total) || 0;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const fieldCounts = backfillState?.fieldCounts || {};
  const filledChips = BACKFILL_FIELDS.filter(
    (field) => (Number(fieldCounts[field]) || 0) > 0
  );
  const useAiSource = aiMode !== 'off';
  const showAllComplete =
    !isRunning && !isDoneRun && (Number(stats.totalIncomplete) || 0) === 0;
  const canRerun =
    isDoneRun && selectedFields.length > 0 && selectedWordCount > 0;
  const showFallbackFreeNote = isDoneRun && backfillState?.usedAi === false;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="backfill-modal-title"
        className="w-full max-w-lg rounded-2xl border border-stone-200 bg-white p-6 shadow-xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="backfill-modal-title"
              className="nw-headword text-lg font-bold text-stone-900"
            >
              {t.backfillModalTitle}
            </h2>
            <p className="mt-0.5 text-xs text-stone-600">
              {t.backfillModalSubtitle}
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1 ring-inset ${
                  useAiSource
                    ? 'bg-blue-50 text-blue-800 ring-blue-200'
                    : 'bg-stone-100 text-stone-700 ring-stone-200'
                }`}
              >
                {useAiSource ? (
                  <Sparkles className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <BookOpen className="h-3 w-3" aria-hidden="true" />
                )}
                <span>{useAiSource ? t.backfillSourceAi : t.backfillSourceFree}</span>
              </span>
            </div>
          </div>
          <button
            type="button"
            disabled={isRunning}
            onClick={handleClose}
            aria-label={t.backfillCloseAria}
            className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-900 focus-visible:outline-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {backfillState?.error && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{backfillState.error}</span>
          </div>
        )}

        {/* Field checklist */}
        <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {BACKFILL_FIELDS.map((field) => {
            const meta = FIELD_META[field];
            const Icon = meta.Icon;
            const missingCount = Number(stats[field]) || 0;
            const disabled = missingCount === 0 || isRunning;
            const checked = selectedFields.includes(field) && missingCount > 0;

            return (
              <label
                key={field}
                className={`relative flex items-start gap-2.5 rounded-xl border p-3 transition-colors ${
                  missingCount === 0
                    ? 'cursor-not-allowed border-stone-200 bg-stone-50 opacity-60'
                    : isRunning
                      ? 'cursor-not-allowed border-stone-200 bg-stone-50 opacity-80'
                      : checked
                        ? 'cursor-pointer border-blue-300 bg-blue-50/70 ring-1 ring-blue-200'
                        : 'cursor-pointer border-stone-200 bg-white hover:border-stone-300 hover:bg-stone-50'
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => toggleField(field)}
                  className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-stone-300 text-blue-700 accent-blue-700 focus-visible:outline-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-stone-900">
                      <Icon className="h-3.5 w-3.5 text-stone-600" aria-hidden="true" />
                      <span>{t[meta.labelKey]}</span>
                    </span>
                    <span
                      className={`nw-tabular inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ring-1 ring-inset ${
                        missingCount > 0
                          ? 'bg-amber-50 text-amber-800 ring-amber-200'
                          : 'bg-emerald-50 text-emerald-700 ring-emerald-200'
                      }`}
                    >
                      {t.backfillMissingCount(missingCount)}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] leading-snug text-stone-600">
                    {t[meta.descKey]}
                  </p>
                </div>
              </label>
            );
          })}
        </div>

        {/* All complete state */}
        {showAllComplete && (
          <div className="mt-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-xs font-medium text-emerald-900">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
            <span>{t.backfillAllComplete}</span>
          </div>
        )}

        {/* Selection hint when idle */}
        {!isRunning && !isDoneRun && !showAllComplete && (
          <p className="mt-3 text-xs text-stone-600">
            {selectedFields.length === 0 ? (
              <span className="font-medium text-amber-800">
                {t.backfillSelectAtLeastOne}
              </span>
            ) : (
              <span className="nw-tabular">
                {t.backfillSelectedWordsHint(selectedWordCount)}
              </span>
            )}
          </p>
        )}

        {/* Running progress */}
        {isRunning && (
          <div className="mt-4 space-y-2.5 rounded-xl border border-blue-200 bg-blue-50/70 p-3.5">
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-blue-900">
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                <span className="nw-tabular">
                  {t.backfillProgressLabel(done, total)}
                </span>
              </span>
              <span className="nw-tabular">{pct}%</span>
            </div>
            <div
              role="progressbar"
              aria-valuenow={done}
              aria-valuemin={0}
              aria-valuemax={total}
              className="h-2 w-full overflow-hidden rounded-full bg-blue-100"
            >
              <div
                className="h-full rounded-full bg-blue-700 transition-all duration-300"
                style={{ width: `${pct}%` }}
              />
            </div>
            {filledChips.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {filledChips.map((field) => (
                  <span
                    key={field}
                    className="nw-tabular inline-flex items-center rounded-full bg-white px-2.5 py-0.5 text-[11px] font-semibold text-blue-800 ring-1 ring-blue-200 ring-inset"
                  >
                    {t.backfillFieldChip(field, fieldCounts[field])}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Done / Stopped summary */}
        {isDoneRun && (
          <div
            role="status"
            aria-live="polite"
            className={`mt-4 space-y-2 rounded-xl border p-3.5 ${
              backfillState.aborted
                ? 'border-amber-200 bg-amber-50/90 text-amber-900'
                : (Number(backfillState.updated) || 0) > 0
                  ? 'border-emerald-200 bg-emerald-50/80 text-emerald-900'
                  : 'border-stone-200 bg-stone-50 text-stone-800'
            }`}
          >
            <div className="flex items-start gap-2 text-xs font-semibold">
              {backfillState.aborted ? (
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              ) : (
                <CheckCircle2
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    (Number(backfillState.updated) || 0) > 0
                      ? 'text-emerald-700'
                      : 'text-stone-600'
                  }`}
                  aria-hidden="true"
                />
              )}
              <span>
                {backfillState.aborted
                  ? t.backfillSummaryStopped(
                      Number(backfillState.updated) || 0,
                      Number(backfillState.checked) || 0
                    )
                  : (Number(backfillState.updated) || 0) > 0
                    ? t.backfillSummaryDone(
                        Number(backfillState.updated) || 0,
                        Number(backfillState.checked) || 0
                      )
                    : t.backfillSummaryNone(Number(backfillState.checked) || 0)}
              </span>
            </div>

            {filledChips.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {filledChips.map((field) => (
                  <span
                    key={field}
                    className="nw-tabular inline-flex items-center rounded-full bg-white px-2.5 py-0.5 text-[11px] font-semibold text-stone-800 ring-1 ring-stone-200 ring-inset"
                  >
                    {t.backfillFieldChip(field, fieldCounts[field])}
                  </span>
                ))}
              </div>
            )}

            {showFallbackFreeNote && (
              <p className="text-[11px] font-medium text-stone-600">
                {t.backfillUsedFreeNote}
              </p>
            )}
          </div>
        )}

        {/* Footer actions */}
        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          {isRunning ? (
            <button
              type="button"
              disabled={isStopping}
              onClick={onStop}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-rose-300 bg-rose-50 px-4 py-2 text-xs font-semibold text-rose-800 transition-colors hover:bg-rose-100 focus-visible:outline-2 focus-visible:outline-rose-600 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isStopping ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              )}
              <span>{isStopping ? t.backfillStopping : t.backfillStopBtn}</span>
            </button>
          ) : isDoneRun ? (
            <>
              <button
                type="button"
                onClick={handleClose}
                className="cursor-pointer rounded-xl border border-stone-300 bg-white px-4 py-2 text-xs font-semibold text-stone-700 transition-colors hover:bg-stone-50 focus-visible:outline-2 focus-visible:outline-blue-700"
              >
                {t.backfillCloseBtn}
              </button>
              {canRerun && (
                <button
                  type="button"
                  onClick={handleStart}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-blue-700 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t.backfillRerunBtn}</span>
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={handleClose}
                className="cursor-pointer rounded-xl border border-stone-300 bg-white px-4 py-2 text-xs font-semibold text-stone-700 transition-colors hover:bg-stone-50 focus-visible:outline-2 focus-visible:outline-blue-700"
              >
                {t.backfillCloseBtn}
              </button>
              {!showAllComplete && (
                <button
                  type="button"
                  disabled={selectedFields.length === 0 || selectedWordCount === 0}
                  onClick={handleStart}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-blue-700 px-4 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t.backfillStartBtn(selectedWordCount)}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
