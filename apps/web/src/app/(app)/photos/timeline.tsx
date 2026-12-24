'use client';

import { FadeImg } from '../../../components/fade-img';
import { Check, Heart, Play } from 'lucide-react';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api } from '../../../lib/api';
import { justify } from './justify';
import {
  aspect,
  filterQuery,
  formatDuration,
  thumbSrc,
  type MediaAsset,
  type TimelineFilter,
} from './types';

const TARGET_ROW = 220;
const GAP = 4;
const MONTH_HEADER = 56;
const DAY_HEADER = 40;
/** Render this far beyond the viewport, in pixels. */
const OVERSCAN = 1200;

interface Month {
  month: string; // 'YYYY-MM'
  count: number;
}

interface Placed {
  key: string;
  top: number;
  height: number;
  /** A day header, or a photo. */
  node:
    | { kind: 'day'; label: string }
    | { kind: 'item'; item: MediaAsset; left: number; width: number; index: number };
}

interface Section {
  month: string;
  count: number;
  items: MediaAsset[] | null;
  /** Laid-out content (null until loaded and measured). */
  placed: Placed[] | null;
  height: number;
  /** Shown items may be out of date: reloaded when near the viewport (live updates). */
  stale?: boolean;
  /** Items still loading after the shown ones (a big month arrives a page at a time). */
  pending?: number;
}

export interface TimelineHandle {
  /** Every loaded item, in timeline order (for the viewer). */
  items: () => MediaAsset[];
  /** Updates one item in place (favorite, archive…) without reloading. */
  patch: (id: string, change: Partial<MediaAsset>) => void;
  /** Drops items (trashed, deleted, archived away) and re-lays out. */
  remove: (ids: string[]) => void;
  reload: () => void;
  /** Picks up changes made elsewhere without blanking the view or losing the scroll position. */
  refresh: () => void;
}

const monthLabel = (m: string) =>
  new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
const dayKey = (iso: string) => iso.slice(0, 10);
const dayLabel = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

function monthRange(m: string) {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  const from = new Date(Date.UTC(y, mo - 1, 1));
  const to = new Date(Date.UTC(mo === 12 ? y + 1 : y, mo === 12 ? 0 : mo, 1));
  return { from: from.toISOString(), to: to.toISOString() };
}

/** Rough height before a month is loaded: enough rows for its count at an average aspect. */
const estimate = (count: number, width: number) =>
  MONTH_HEADER +
  Math.ceil((count * 1.35 * TARGET_ROW) / Math.max(width, 200)) * (TARGET_ROW + GAP) +
  DAY_HEADER * 2;

/** Lays out a loaded month: day headers, then justified rows of that day's photos. */
function layoutMonth(
  items: MediaAsset[],
  width: number,
  offset: number,
): { placed: Placed[]; height: number } {
  const placed: Placed[] = [];
  let top = MONTH_HEADER;
  let i = 0;
  while (i < items.length) {
    const day = dayKey(items[i]!.sortAt);
    let j = i;
    while (j < items.length && dayKey(items[j]!.sortAt) === day) j++;
    placed.push({
      key: `d-${day}`,
      top,
      height: DAY_HEADER,
      node: { kind: 'day', label: dayLabel(items[i]!.sortAt) },
    });
    top += DAY_HEADER;
    const dayItems = items.slice(i, j);
    const layout = justify(dayItems.map(aspect), width, { targetHeight: TARGET_ROW, gap: GAP });
    for (const box of layout.boxes) {
      const item = dayItems[box.index]!;
      placed.push({
        key: item.id,
        top: top + box.top,
        height: box.height,
        node: {
          kind: 'item',
          item,
          left: box.left,
          width: box.width,
          index: offset + i + box.index,
        },
      });
    }
    top += layout.height + GAP * 4;
    i = j;
  }
  return { placed, height: top };
}

/**
 * The photo timeline (CLOUD-25): month sections, loaded as they come near
 * the viewport and virtualized row by row, so a library of any size scrolls
 * smoothly. A scrubber on the right jumps to any month.
 */
export const Timeline = forwardRef<
  TimelineHandle,
  {
    filter: TimelineFilter;
    selected: Set<string>;
    onToggle: (item: MediaAsset, index: number, range: boolean) => void;
    onOpen: (item: MediaAsset) => void;
    empty: ReactNode;
  }
>(function Timeline({ filter, selected, onToggle, onOpen, empty }, ref) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [sections, setSections] = useState<Section[] | null>(null);
  const [view, setView] = useState({ top: 0, bottom: 0 });
  const [error, setError] = useState<string | null>(null);
  const loading = useRef(new Set<string>());
  const monthSeq = useRef(new Map<string, number>());
  const generation = useRef(0);
  const key = filterQuery(filter).toString();

  const scroller = () => document.getElementById('main');

  // An empty library shows its empty state instead of the grid, so the grid's
  // element comes and goes: the observers below re-attach whenever it appears.
  const isEmpty = sections !== null && sections.length === 0;

  // Width (re-lays out loaded months when it changes).
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      const w = Math.floor(e!.contentRect.width);
      // A detached element reports zero; keep the last real width.
      if (w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [isEmpty]);

  // Months for this filter.
  const loadMonths = useCallback(() => {
    const gen = ++generation.current;
    loading.current.clear();
    setSections(null);
    api<Month[]>(`/media/months?${key}`)
      .then((months) => {
        if (gen !== generation.current) return;
        setSections(
          months.map((m) => ({
            month: m.month,
            count: m.count,
            items: null,
            placed: null,
            height: 0,
          })),
        );
      })
      .catch((err: Error) => setError(err.message));
  }, [key]);
  useEffect(loadMonths, [loadMonths]);

  const refresh = useCallback(() => {
    const gen = generation.current;
    api<Month[]>(`/media/months?${key}`)
      .then((months) => {
        if (gen !== generation.current) return;
        setSections((all) => {
          const old = new Map(all?.map((x) => [x.month, x]));
          return months.map((m) => {
            const was = old.get(m.month);
            // Loaded months keep showing their items until the reload lands.
            if (was?.items) return { ...was, count: m.count, stale: true };
            return { month: m.month, count: m.count, items: null, placed: null, height: 0 };
          });
        });
        // Months being loaded right now may miss the change: load them again.
        loading.current.clear();
      })
      .catch(() => {
        // Live refresh is best-effort; the next change or reconnect tries again.
      });
  }, [key]);

  // Heights: measured when loaded, estimated otherwise.
  const laidOut = useMemo(() => {
    if (!sections || !width) return null;
    let offset = 0;
    let top = 0;
    return sections.map((s) => {
      let placed = s.placed;
      let height: number;
      if (s.items) {
        const l = layoutMonth(s.items, width, offset);
        placed = l.placed;
        height = l.height + (s.pending ? estimate(s.pending, width) - MONTH_HEADER : 0);
        offset += s.items.length + (s.pending ?? 0);
      } else {
        height = estimate(s.count, width);
        offset += s.count;
      }
      const out = { ...s, placed, height, top };
      top += height;
      return out;
    });
  }, [sections, width]);
  const total = laidOut?.reduce((h, s) => h + s.height, 0) ?? 0;

  // Viewport tracking against the app's scroll container.
  useEffect(() => {
    const main = scroller();
    if (!main) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const offset =
        (wrap.current?.getBoundingClientRect().top ?? 0) - main.getBoundingClientRect().top;
      setView({ top: -offset, bottom: -offset + main.clientHeight });
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    main.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      main.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [laidOut === null, isEmpty]);

  // Load months that come near the viewport (all pages of each month).
  useEffect(() => {
    if (!laidOut) return;
    const gen = generation.current;
    for (const s of laidOut) {
      if ((s.items && !s.stale) || loading.current.has(s.month)) continue;
      if (s.top + s.height < view.top - OVERSCAN || s.top > view.bottom + OVERSCAN) continue;
      loading.current.add(s.month);
      const seq = (monthSeq.current.get(s.month) ?? 0) + 1;
      monthSeq.current.set(s.month, seq);
      void (async () => {
        const { from, to } = monthRange(s.month);
        const items: MediaAsset[] = [];
        let cursor: string | null = null;
        do {
          const qs = filterQuery(filter);
          qs.set('from', from);
          qs.set('to', to);
          qs.set('limit', '500');
          if (cursor) qs.set('cursor', cursor);
          const page: { items: MediaAsset[]; nextCursor: string | null } = await api(
            `/media/timeline?${qs.toString()}`,
          );
          items.push(...page.items);
          cursor = page.nextCursor;
          // A newer load of this month (after a live change) supersedes this one.
          if (gen !== generation.current || monthSeq.current.get(s.month) !== seq) {
            loading.current.delete(s.month);
            return;
          }
          // Show each page as it arrives instead of waiting for the whole month;
          // a reload of a shown month (stale) swaps in only once complete.
          if (cursor && s.items && s.stale) continue;
          const shown = [...items];
          const pending = cursor ? Math.max(s.count - shown.length, 1) : 0;
          setSections(
            (all) =>
              all?.map((x) =>
                x.month === s.month
                  ? {
                      ...x,
                      items: shown,
                      count: cursor ? x.count : shown.length,
                      stale: false,
                      pending,
                    }
                  : x,
              ) ?? all,
          );
        } while (cursor);
        loading.current.delete(s.month);
      })().catch((err: Error) => {
        loading.current.delete(s.month);
        setError(err.message);
      });
    }
  }, [laidOut, view, filter]);

  useImperativeHandle(
    ref,
    () => ({
      items: () => sections?.flatMap((s) => s.items ?? []) ?? [],
      patch: (id, change) =>
        setSections(
          (all) =>
            all?.map((s) =>
              s.items?.some((i) => i.id === id)
                ? { ...s, items: s.items.map((i) => (i.id === id ? { ...i, ...change } : i)) }
                : s,
            ) ?? all,
        ),
      remove: (ids) => {
        const gone = new Set(ids);
        setSections(
          (all) =>
            all
              ?.map((s) => (s.items ? { ...s, items: s.items.filter((i) => !gone.has(i.id)) } : s))
              .map((s) => (s.items ? { ...s, count: s.items.length } : s))
              .filter((s) => s.count > 0) ?? all,
        );
      },
      reload: loadMonths,
      refresh,
    }),
    [sections, loadMonths, refresh],
  );

  const jump = (month: string) => {
    const s = laidOut?.find((x) => x.month === month);
    const main = scroller();
    if (!s || !main || !wrap.current) return;
    const offset =
      wrap.current.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    main.scrollTo({ top: offset + s.top - 8 });
  };

  if (error) return <div className="alert error">{error}</div>;
  if (sections !== null && sections.length === 0) return <>{empty}</>;

  return (
    <div className="timeline-wrap">
      <div
        ref={wrap}
        className="timeline"
        style={{ height: total || undefined }}
        role="grid"
        aria-label="Photos and videos"
        aria-rowcount={-1}
      >
        {laidOut?.map((s) => {
          if (s.top + s.height < view.top - OVERSCAN || s.top > view.bottom + OVERSCAN) return null;
          return (
            <section
              key={s.month}
              className="tl-month"
              style={{ top: s.top, height: s.height }}
              aria-label={monthLabel(s.month)}
            >
              <h2 className="tl-month-label">{monthLabel(s.month)}</h2>
              {(s.placed === null || s.pending) && (
                <div
                  className="tl-placeholder"
                  style={{
                    top: s.placed?.length
                      ? s.placed.at(-1)!.top + s.placed.at(-1)!.height + GAP
                      : MONTH_HEADER,
                    bottom: 0,
                    height: 'auto',
                  }}
                />
              )}
              {s.placed !== null &&
                s.placed.map((p) => {
                  const abs = s.top + p.top;
                  if (abs + p.height < view.top - OVERSCAN / 2 || abs > view.bottom + OVERSCAN / 2)
                    return null;
                  if (p.node.kind === 'day') {
                    return (
                      <h3 key={p.key} className="tl-day" style={{ top: p.top }}>
                        {p.node.label}
                      </h3>
                    );
                  }
                  const { item, left, width: w, index } = p.node;
                  return (
                    <PhotoTile
                      key={p.key}
                      item={item}
                      style={{ top: p.top, left, width: w, height: p.height }}
                      selected={selected.has(item.id)}
                      selecting={selected.size > 0}
                      onOpen={() => onOpen(item)}
                      onToggle={(range) => onToggle(item, index, range)}
                    />
                  );
                })}
            </section>
          );
        })}
      </div>
      {laidOut && laidOut.length > 1 && (
        <Scrubber sections={laidOut} total={total} viewTop={view.top} onJump={jump} />
      )}
    </div>
  );
});

/** One photo or video in a grid: click opens it, the checkbox selects it. */
export function PhotoTile({
  item,
  style,
  selected,
  selecting,
  onOpen,
  onToggle,
}: {
  item: MediaAsset;
  style: React.CSSProperties;
  selected: boolean;
  selecting: boolean;
  onOpen: () => void;
  onToggle: (range: boolean) => void;
}) {
  const src = thumbSrc(item);
  const label = `${item.title ?? item.originalName ?? (item.kind === 'video' ? 'Video' : 'Photo')}, ${new Date(item.sortAt).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' })}`;
  return (
    <div
      className="ph-tile"
      style={style}
      role="gridcell"
      aria-selected={selected}
      data-selected={selected || undefined}
      data-selecting={selecting || undefined}
    >
      <button
        type="button"
        className="ph-open"
        aria-label={label}
        onClick={(e) => (selecting || e.shiftKey ? onToggle(e.shiftKey) : onOpen())}
        onKeyDown={(e) => {
          if (e.key === ' ') {
            e.preventDefault();
            onToggle(e.shiftKey);
          }
        }}
      >
        {src ? (
          <FadeImg src={src} />
        ) : (
          <span className="ph-missing" aria-hidden="true">
            {item.kind === 'video' ? <Play size={28} /> : null}
          </span>
        )}
        {item.kind === 'video' && (
          <span className="ph-badge">
            <Play size={12} fill="currentColor" /> {formatDuration(item.durationMs)}
          </span>
        )}
        {item.favorite && (
          <span className="ph-fav" aria-label="Favorite">
            <Heart size={16} fill="currentColor" />
          </span>
        )}
      </button>
      <button
        type="button"
        className="ph-check"
        role="checkbox"
        aria-checked={selected}
        aria-label={`Select ${label}`}
        onClick={(e) => onToggle(e.shiftKey)}
      >
        <Check size={14} strokeWidth={3} />
      </button>
    </div>
  );
}

/** Year/month scrubber: proportional to the timeline, drag or click to jump. */
function Scrubber({
  sections,
  total,
  viewTop,
  onJump,
}: {
  sections: (Section & { top: number })[];
  total: number;
  viewTop: number;
  onJump: (month: string) => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ y: number; month: string } | null>(null);
  const years = useMemo(() => {
    const seen = new Map<string, number>();
    for (const s of sections)
      if (!seen.has(s.month.slice(0, 4))) seen.set(s.month.slice(0, 4), s.top);
    return [...seen];
  }, [sections]);
  const at = (clientY: number) => {
    const r = bar.current!.getBoundingClientRect();
    const y = Math.min(Math.max(clientY - r.top, 0), r.height);
    const target = (y / r.height) * total;
    const s = [...sections].reverse().find((x) => x.top <= target) ?? sections[0]!;
    return { y, month: s.month };
  };
  const current = [...sections].reverse().find((s) => s.top <= viewTop + 1) ?? sections[0]!;

  return (
    <div
      ref={bar}
      className="scrubber"
      role="slider"
      tabIndex={0}
      aria-label="Jump to a date"
      aria-valuemin={0}
      aria-valuemax={sections.length - 1}
      aria-valuenow={sections.indexOf(current)}
      aria-valuetext={monthLabel(current.month)}
      onPointerMove={(e) => setHover(at(e.clientY))}
      onPointerLeave={() => setHover(null)}
      onPointerDown={(e) => {
        bar.current!.setPointerCapture(e.pointerId);
        onJump(at(e.clientY).month);
      }}
      onPointerUp={(e) => bar.current!.releasePointerCapture(e.pointerId)}
      onPointerMoveCapture={(e) => {
        if (e.buttons === 1) onJump(at(e.clientY).month);
      }}
      onKeyDown={(e) => {
        const i = sections.indexOf(current);
        if (e.key === 'ArrowDown' || e.key === 'PageDown')
          onJump(sections[Math.min(i + 1, sections.length - 1)]!.month);
        if (e.key === 'ArrowUp' || e.key === 'PageUp') onJump(sections[Math.max(i - 1, 0)]!.month);
      }}
    >
      {years.map(([year, top]) => (
        <span key={year} className="scrubber-year" style={{ top: `${(top / total) * 100}%` }}>
          {year}
        </span>
      ))}
      <span className="scrubber-now" style={{ top: `${(current.top / total) * 100}%` }} />
      {hover && (
        <span className="scrubber-tip" style={{ top: hover.y }}>
          {monthLabel(hover.month)}
        </span>
      )}
    </div>
  );
}
