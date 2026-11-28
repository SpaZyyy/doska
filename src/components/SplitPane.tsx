import React, { useCallback, useEffect, useRef, useState } from 'react';
import { clampSplitPercent } from '../utils/splitMath';

interface SplitPaneProps {
  direction: 'horizontal' | 'vertical';
  sizePercent: number;
  onChangeSize: (nextPercent: number) => void;
  minPercent?: number;
  maxPercent?: number;
  first: React.ReactNode;
  second: React.ReactNode;
  dividerLabel: string;
  className?: string;
}

export function SplitPane({
  direction,
  sizePercent,
  onChangeSize,
  minPercent = 22,
  maxPercent = 78,
  first,
  second,
  dividerLabel,
  className = '',
}: SplitPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const isHorizontal = direction === 'horizontal';

  const updateFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (isHorizontal) {
        if (rect.width <= 0) return;
        const pct = ((clientX - rect.left) / rect.width) * 100;
        onChangeSize(clampSplitPercent(pct, minPercent, maxPercent));
      } else {
        if (rect.height <= 0) return;
        const pct = ((clientY - rect.top) / rect.height) * 100;
        onChangeSize(clampSplitPercent(pct, minPercent, maxPercent));
      }
    },
    [isHorizontal, minPercent, maxPercent, onChangeSize]
  );

  useEffect(() => {
    if (!isDragging) return;

    const handlePointerMove = (event: PointerEvent) => {
      updateFromPointer(event.clientX, event.clientY);
    };

    const handlePointerUp = () => {
      setIsDragging(false);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [isDragging, updateFromPointer]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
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
        onPointerDown={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onKeyDown={handleKeyDown}
        onDoubleClick={() => onChangeSize(isHorizontal ? 50 : 66)}
        className={`group relative z-20 flex shrink-0 items-center justify-center bg-slate-200 dark:bg-[#1C212B] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 ${
          isHorizontal
            ? 'w-[5px] cursor-col-resize hover:bg-sky-500/70'
            : 'h-[5px] cursor-row-resize hover:bg-sky-500/70'
        } ${isDragging ? 'bg-sky-500' : ''}`}
      >
        <div
          className={`rounded-full bg-slate-400 dark:bg-[#4B5565] transition-colors group-hover:bg-white/90 ${
            isHorizontal ? 'h-8 w-[2px]' : 'h-[2px] w-8'
          } ${isDragging ? 'bg-white' : ''}`}
        />
      </div>

      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">{second}</div>

      {/* Shield prevents tldraw canvas or Monaco editor from hijacking mouse events while dragging */}
      {isDragging && (
        <div
          className={`fixed inset-0 z-50 ${
            isHorizontal ? 'cursor-col-resize' : 'cursor-row-resize'
          }`}
        />
      )}
    </div>
  );
}
