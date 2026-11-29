// Reads YTM's queue store to know the current and next track.
import type { QueueItem, RepeatMode } from '@/types/datahost-get-state';
import type { QueueElement } from '@/types/queue';

export interface QueueSnapshot {
  nextVideoId: string | null;
  /** queue item length for the next track [s], if shown */
  nextLengthSec: number | null;
  /** the next item also has another version (song ⇄ video); YTM may play either (P21) */
  nextHasCounterpart: boolean;
  repeatMode: RepeatMode;
}

const parseLength = (text: string | undefined) => {
  if (!text) return null;
  const parts = text.split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return null;
  return parts.reduce((acc, p) => {
    const scaled = acc * 60;
    return scaled + p;
  }, 0);
};

const rendererOf = (item: QueueItem | undefined) =>
  item?.playlistPanelVideoRenderer ??
  item?.playlistPanelVideoWrapperRenderer?.primaryRenderer
    .playlistPanelVideoRenderer;

export class QueueWatcher {
  private unsubscribe: (() => void) | null = null;

  private get queue() {
    return document.querySelector<QueueElement>('#queue')?.queue ?? null;
  }

  /** @param currentId the playing videoId; preferred over selectedItemIndex, which lags on track changes */
  snapshot(currentId?: string | null): QueueSnapshot | null {
    const store = this.queue?.store.store;
    if (!store) return null;
    const q = store.getState().queue;
    let index = currentId
      ? q.items.findIndex((it) => rendererOf(it)?.videoId === currentId)
      : -1;
    if (index < 0) index = q.selectedItemIndex;
    if (!(index >= 0))
      index = q.items.findIndex((it) => rendererOf(it)?.selected);
    const next = index >= 0 ? q.items[index + 1] : undefined;
    const r = rendererOf(next);
    return {
      nextVideoId: r?.videoId ?? null,
      nextLengthSec: parseLength(r?.lengthText?.runs?.[0]?.text),
      nextHasCounterpart:
        !!next?.playlistPanelVideoWrapperRenderer?.counterpart?.length,
      repeatMode: q.repeatMode,
    };
  }

  /** Calls `onChange` whenever the queue store changes. */
  watch(onChange: () => void) {
    this.unwatch();
    const store = this.queue?.store.store;
    if (!store) return false;
    const unsub = store.subscribe(onChange);
    this.unsubscribe =
      typeof unsub === 'function' ? (unsub as () => void) : null;
    return true;
  }

  unwatch() {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}
