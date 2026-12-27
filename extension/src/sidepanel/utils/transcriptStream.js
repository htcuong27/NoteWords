/**
 * Pure progressive transcript merge & render-windowing helpers for VideoTranscriptView.
 */

export function mergeTranscriptChunk(existingCues = [], incomingCues = []) {
  const byKey = new Map();

  for (let i = 0; i < existingCues.length; i += 1) {
    const cue = existingCues[i];
    if (!cue) continue;
    const key = cue.id || `${Math.round((Number(cue.startSec) || 0) * 100)}:${cue.text || ''}`;
    byKey.set(key, cue);
  }

  for (let i = 0; i < incomingCues.length; i += 1) {
    const cue = incomingCues[i];
    if (!cue) continue;
    const key = cue.id || `${Math.round((Number(cue.startSec) || 0) * 100)}:${cue.text || ''}`;
    byKey.set(key, cue);
  }

  return Array.from(byKey.values()).sort(
    (a, b) => (Number(a.startSec) || 0) - (Number(b.startSec) || 0)
  );
}

export function computeTranscriptRenderWindow(
  totalCues,
  activeCueIndex,
  { before = 55, after = 75, extraBefore = 0, extraAfter = 0 } = {}
) {
  const total = Math.max(0, Math.floor(Number(totalCues) || 0));
  if (total === 0) {
    return { startIdx: 0, endIdx: 0, hasEarlier: false, hasLater: false };
  }
  const maxInitial = before + after + 1;
  if (total <= maxInitial && extraBefore === 0 && extraAfter === 0) {
    return { startIdx: 0, endIdx: total, hasEarlier: false, hasLater: false };
  }
  const center =
    activeCueIndex >= 0 && activeCueIndex < total ? activeCueIndex : 0;
  const startIdx = Math.max(0, center - before - Math.max(0, extraBefore));
  const endIdx = Math.min(total, center + after + 1 + Math.max(0, extraAfter));
  return {
    startIdx,
    endIdx,
    hasEarlier: startIdx > 0,
    hasLater: endIdx < total,
  };
}

export function cleanSelectedPhrase(raw, { maxLength = 180 } = {}) {
  const cleaned = String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u2018\u2019\u02BC\u2032\uFF07]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .trim();
  if (cleaned.length < 2 || cleaned.length > maxLength) return '';
  if (!/\p{L}/u.test(cleaned)) return '';
  return cleaned;
}

export function shouldEnableHoverLookup({
  isVideoPaused = false,
  battlePaused = false,
} = {}) {
  return !isVideoPaused && !battlePaused;
}

export function computeHoverTooltipPosition(
  anchorRect,
  viewport,
  { width = 236, estimatedHeight = 76, margin = 8, topClearance = 88 } = {}
) {
  const vw = Math.max(width + margin * 2, Number(viewport?.width) || 360);
  const vh = Number(viewport?.height) || 0;
  const aLeft = Number(anchorRect?.left) || 0;
  const aWidth = Number(anchorRect?.width) || 0;
  const aTop = Number(anchorRect?.top) || 0;
  const aBottom = Number(anchorRect?.bottom) || aTop;

  const centeredLeft = aLeft + aWidth / 2 - width / 2;
  const maxLeft = Math.max(margin, vw - width - margin);
  const left = Math.round(Math.min(maxLeft, Math.max(margin, centeredLeft)));

  const canPlaceTop = aTop >= topClearance + estimatedHeight;
  const placement = canPlaceTop ? 'top' : 'bottom';
  let top = placement === 'top' ? aTop - 8 : aBottom + 8;
  if (placement === 'bottom' && vh > estimatedHeight + margin * 2) {
    top = Math.min(vh - estimatedHeight - margin, top);
  }
  top = Math.round(top);

  return { left, top, placement };
}
