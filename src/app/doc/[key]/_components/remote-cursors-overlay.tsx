'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SelectionDirection } from '@/lib/text-sync';

export interface RemoteCursorDescriptor {
  clientID: string;
  name: string;
  color: string;
  start: number;
  end: number;
  direction: SelectionDirection;
}

interface HighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface MeasuredRemoteCursor {
  clientID: string;
  name: string;
  color: string;
  caret: { left: number; top: number; height: number } | null;
  highlights: HighlightRect[];
}

interface RemoteCursorsOverlayProps {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  text: string;
  cursors: RemoteCursorDescriptor[];
  scrollVersion: number;
}

const MIRROR_STYLE_PROPS = [
  'boxSizing',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariant',
  'letterSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'wordSpacing',
  'tabSize',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
] as const;

export default function RemoteCursorsOverlay({
  textareaRef,
  text,
  cursors,
  scrollVersion,
}: RemoteCursorsOverlayProps) {
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState<MeasuredRemoteCursor[]>([]);
  const [resizeTick, setResizeTick] = useState(0);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      setResizeTick((t) => t + 1);
    });
    ro.observe(ta);
    return () => ro.disconnect();
  }, [textareaRef]);

  useLayoutEffect(() => {
    const ta = textareaRef.current;
    const mirror = mirrorRef.current;
    if (!ta || !mirror || cursors.length === 0) {
      setMeasured((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    const frameId = window.requestAnimationFrame(() => {
      const activeTa = textareaRef.current;
      const activeMirror = mirrorRef.current;
      if (!activeTa || !activeMirror) return;

      const computed = window.getComputedStyle(activeTa);
      for (const prop of MIRROR_STYLE_PROPS) {
        activeMirror.style[prop] = computed[prop];
      }
      const borderX =
        (parseFloat(computed.borderLeftWidth) || 0) + (parseFloat(computed.borderRightWidth) || 0);
      activeMirror.style.width = `${activeTa.clientWidth + borderX}px`;
      activeMirror.style.whiteSpace = 'pre-wrap';
      activeMirror.style.overflowWrap = 'break-word';
      activeMirror.style.wordBreak = 'normal';

      const scrollLeft = activeTa.scrollLeft;
      const scrollTop = activeTa.scrollTop;
      const viewportHeight = activeTa.clientHeight;
      const viewportWidth = activeTa.clientWidth;
      const fallbackLineHeight = parseFloat(computed.lineHeight) || 24;

      // Measure selection highlights first with a single text node
      const selectionMap = new Map<string, HighlightRect[]>();
      const hasRangeSelection = cursors.some((c) => c.end > c.start);
      if (hasRangeSelection) {
        const textNode = document.createTextNode(text || '\u2060');
        activeMirror.replaceChildren(textNode);
        const mirrorRect = activeMirror.getBoundingClientRect();
        const range = document.createRange();

        for (const cursor of cursors) {
          if (cursor.end <= cursor.start || text.length === 0) continue;
          const start = Math.max(0, Math.min(cursor.start, text.length));
          const end = Math.max(start, Math.min(cursor.end, text.length));
          if (start >= end) continue;
          try {
            range.setStart(textNode, start);
            range.setEnd(textNode, end);
            const rects: HighlightRect[] = [];
            for (const r of Array.from(range.getClientRects())) {
              const left = r.left - mirrorRect.left - scrollLeft;
              const top = r.top - mirrorRect.top - scrollTop;
              if (top + r.height < 0 || top > viewportHeight) continue;
              if (left + r.width < 0 || left > viewportWidth) continue;
              rects.push({
                left,
                top,
                width: Math.max(r.width, 2),
                height: Math.max(r.height, fallbackLineHeight * 0.8),
              });
            }
            selectionMap.set(cursor.clientID, rects);
          } catch {
            // Ignore transient range bounds error
          }
        }
      }

      // Measure each remote caret using a zero-width non-breaking WORD JOINER (\u2060)
      const nextMeasured: MeasuredRemoteCursor[] = [];
      for (const cursor of cursors) {
        const caretIndex = Math.max(
          0,
          Math.min(cursor.direction === 'backward' ? cursor.start : cursor.end, text.length),
        );
        const before = document.createTextNode(text.slice(0, caretIndex));
        const marker = document.createElement('span');
        marker.textContent = '\u2060';
        const after = document.createTextNode(text.slice(caretIndex) || '\u2060');
        activeMirror.replaceChildren(before, marker, after);

        const mirrorRect = activeMirror.getBoundingClientRect();
        const markerRect = marker.getBoundingClientRect();

        const left = markerRect.left - mirrorRect.left - scrollLeft;
        const top = markerRect.top - mirrorRect.top - scrollTop;
        const height = markerRect.height > 0 ? markerRect.height : fallbackLineHeight;

        const isVisible =
          top + height >= 0 && top <= viewportHeight && left >= -2 && left <= viewportWidth + 2;

        nextMeasured.push({
          clientID: cursor.clientID,
          name: cursor.name,
          color: cursor.color,
          caret: isVisible ? { left, top, height } : null,
          highlights: selectionMap.get(cursor.clientID) ?? [],
        });
      }

      setMeasured(nextMeasured);
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [textareaRef, text, cursors, scrollVersion, resizeTick]);

  return (
    <>
      {/* Hidden mirror used purely for computing exact remote caret/selection coordinates */}
      <div
        ref={mirrorRef}
        aria-hidden="true"
        className="pointer-events-none invisible fixed top-0 left-0 -z-50 overflow-hidden"
      />

      {/* Selection highlights behind textarea so text stays crisp */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0 overflow-hidden rounded-lg select-none"
      >
        {measured.map((item) =>
          item.highlights.map((rect, idx) => (
            <div
              key={`${item.clientID}-hl-${idx}`}
              style={{
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                backgroundColor: item.color,
              }}
              className="absolute rounded-[2px] opacity-20"
            />
          )),
        )}
      </div>

      {/* Carets and name tags above textarea (pointer-events-none so typing/clicking is never blocked) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-20 overflow-hidden rounded-lg select-none"
      >
        {measured.map((item) =>
          item.caret ? (
            <div
              key={`${item.clientID}-caret`}
              style={{
                left: item.caret.left,
                top: item.caret.top,
                height: item.caret.height,
                backgroundColor: item.color,
              }}
              className="absolute w-[2px] transition-[left,top] duration-75"
            >
              <span
                style={{ backgroundColor: item.color }}
                className={`absolute left-0 rounded px-1.5 py-0.5 text-[10px] leading-tight font-medium whitespace-nowrap text-white shadow-xs ${
                  item.caret.top < 22 ? 'top-full mt-0.5' : 'bottom-full mb-0.5'
                }`}
              >
                {item.name}
              </span>
            </div>
          ) : null,
        )}
      </div>
    </>
  );
}
