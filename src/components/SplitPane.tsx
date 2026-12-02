import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { clampSplitPercent } from '../utils/splitMath';

interface SplitPaneProps {
  direction: 'horizontal' | 'vertical';
  sizePercent: number;
  onChangeSize: (nextPercent: number) => void;
  minPercent?: number;
  resetPercent?: number;
  maxPercent?: number;
  first: ReactNode;
  second: ReactNode;
  dividerLabel: string;
  className?: string;
}

export function SplitPane({
  direction,
  sizePercent,
  onChangeSize,
  minPercent = 22,
  resetPercent,
  maxPercent = 78,
  first,
  second,
  dividerLabel,
  className = '',
}: SplitPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ pointerId: number; offset: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const isHorizontal = direction === 'horizontal';

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    const divider = event.currentTarget;
    const rect = divider.getBoundingClientRect();
    const offset = isHorizontal ? event.clientX - rect.left : event.clientY - rect.top;
    drag.current = { pointerId: event.pointerId, offset };
    divider.setPointerCapture(event.pointerId);
    divider.focus({ preventScroll: true });
    setIsDragging(true);
  };

  const moveDivider = (event: PointerEvent<HTMLDivElement>) => {
    const active = drag.current;
    const container = containerRef.current;
    if (!active || active.pointerId !== event.pointerId || !container) return;
    const rect = container.getBoundingClientRect();
    const size = isHorizontal ? rect.width : rect.height;
    const position = isHorizontal ? event.clientX - rect.left : event.clientY - rect.top;
    if (size > 0) onChangeSize(clampSplitPercent((position - active.offset) / size * 100, minPercent, maxPercent));
  };

  const stopDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setIsDragging(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 8 : 2;
    if (isHorizontal) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        onChangeSize(clampSplitPercent(sizePercent - step, minPercent, maxPercent));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        onChangeSize(clampSplitPercent(sizePercent + step, minPercent, maxPercent));
      }
    } else {
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        onChangeSize(clampSplitPercent(sizePercent - step, minPercent, maxPercent));
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        onChangeSize(clampSplitPercent(sizePercent + step, minPercent, maxPercent));
      }
    }
  };

  return (
    <div
      ref={containerRef}
      className={`relative flex min-h-0 min-w-0 h-full w-full ${
        isHorizontal ? 'flex-row' : 'flex-col'
      } ${className}`}
    >
      <div
        className="relative min-h-0 min-w-0 overflow-hidden"
        style={
          isHorizontal
            ? { width: `${sizePercent}%`, flexShrink: 0 }
            : { height: `${sizePercent}%`, flexShrink: 0 }
        }
      >
        {first}
      </div>

      <div
        role="separator"
        tabIndex={0}
        aria-label={dividerLabel}
        aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
        aria-valuemin={minPercent}
        aria-valuemax={maxPercent}
        aria-valuenow={Math.round(sizePercent)}
        onPointerDown={startDrag}
        onPointerMove={moveDivider}
        onPointerUp={stopDrag}
        onPointerCancel={stopDrag}
        onLostPointerCapture={stopDrag}
        onKeyDown={handleKeyDown}
        onDoubleClick={() => onChangeSize(resetPercent ?? (isHorizontal ? 50 : 66))}
        className={`group relative z-20 flex shrink-0 items-center justify-center touch-none bg-slate-200 dark:bg-[#1C212B] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 ${
          isHorizontal
            ? 'split-divider-x w-[5px] cursor-col-resize hover:bg-sky-500/70'
            : 'split-divider-y h-[5px] cursor-row-resize hover:bg-sky-500/70'
        } ${isDragging ? 'bg-sky-500' : ''}`}
      >
        <div
          className={`rounded-full bg-slate-400 dark:bg-[#4B5565] transition-colors group-hover:bg-white/90 ${
            isHorizontal ? 'h-8 w-[2px]' : 'h-[2px] w-8'
          } ${isDragging ? 'bg-white' : ''}`}
        />
      </div>

      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">{second}</div>
    </div>
  );
}
