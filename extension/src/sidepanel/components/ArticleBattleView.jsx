import { Info, RefreshCw, Zap } from 'lucide-react';
import LootCard from './LootCard';

export default function ArticleBattleView({
  loot,
  lootWordSet,
  sheetLang,
  pageIndexStats,
  rescanning = false,
  hasUnsupportedVideo = false,
  t,
  onRescan,
  onSaveToDb,
  onDeleteItem,
  onExpandPhrase,
  onQuickSaveRelated,
  onScrollToEcho,
}) {
  const hasStats =
    pageIndexStats &&
    (pageIndexStats.paragraphCount > 0 || pageIndexStats.tokenCount > 0);

  const nonYtNotice = hasUnsupportedVideo ? (
    <div
      role="status"
      className="flex w-full items-start gap-2.5 rounded-xl border border-sky-200/90 bg-sky-50/75 px-3 py-2.5 text-left"
    >
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-700" aria-hidden="true" />
      <div className="min-w-0">
        <p className="text-[12px] font-semibold tracking-[-0.01em] text-sky-950">
          {t.nonYtVideoNoticeTitle}
        </p>
        <p className="mt-0.5 text-[11px] leading-relaxed text-sky-900/90">
          {t.nonYtVideoNoticeDesc}
        </p>
      </div>
    </div>
  ) : null;

  if (!Array.isArray(loot) || loot.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        {nonYtNotice}

        <div className="flex flex-col items-center justify-center px-3 py-10 text-center">
          <div className="mb-3 flex h-9 w-9 items-center justify-center rounded-xl border border-zinc-200/80 bg-white text-blue-700">
            <Zap className="h-3.5 w-3.5" aria-hidden="true" />
          </div>
          <h2 className="text-[15px] font-semibold tracking-[-0.015em] text-zinc-900">
            {t.articleEmptyTitle}
          </h2>
          <p className="mt-1.5 max-w-[290px] text-[12px] leading-relaxed text-zinc-600">
            {t.articleEmptyDesc}
          </p>
          <p className="mt-3 rounded-lg bg-zinc-200/55 px-2.5 py-1.5 text-[11px] font-medium text-zinc-700">
            {t.articleHintAlt}
          </p>

          {hasStats && (
            <p className="nw-tabular mt-3 inline-flex items-center gap-1.5 rounded-full border border-emerald-200/80 bg-emerald-50/80 px-2.5 py-0.5 text-[10.5px] font-medium text-emerald-800">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
              {t.pageIndexedStats(pageIndexStats.paragraphCount, pageIndexStats.tokenCount)}
            </p>
          )}

          {typeof onRescan === 'function' && (
            <button
              type="button"
              onClick={onRescan}
              disabled={rescanning}
              className="mt-3 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-white px-3 text-[11px] font-semibold text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:cursor-wait disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-700"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${rescanning ? 'animate-spin text-blue-700' : ''}`}
                aria-hidden="true"
              />
              {rescanning ? t.rescanning : t.rescanPage}
            </button>
          )}

          <p className="mt-5 max-w-[290px] text-[11px] leading-relaxed text-zinc-600">
            {t.videoSupportFootnote}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      {nonYtNotice}

      <div className="flex items-center justify-between gap-2 px-0.5 py-0.5 text-[11px]">
        <span className="nw-tabular truncate font-medium text-zinc-600">
          {hasStats
            ? t.pageIndexedStats(pageIndexStats.paragraphCount, pageIndexStats.tokenCount)
            : rescanning
              ? t.rescanning
              : t.modeArticle}
        </span>
        {typeof onRescan === 'function' && (
          <button
            type="button"
            onClick={onRescan}
            disabled={rescanning}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200/80 bg-white px-2 text-[11px] font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:cursor-wait disabled:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-700"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${rescanning ? 'animate-spin text-blue-700' : ''}`}
              aria-hidden="true"
            />
            {rescanning ? t.rescanning : t.rescanPage}
          </button>
        )}
      </div>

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
          onScrollToEcho={onScrollToEcho}
        />
      ))}
    </div>
  );
}
