import { useEffect } from 'react';
import type { RefObject } from 'react';

// How near the top or bottom of the list the scrolling starts, and its greatest speed in pixels a second.
const EDGE = 48;
const SPEED = 900;
// The browser repeats dragover while the pointer rests; without one for this long, it has left the window.
const GONE = 400;

// While something is dragged, scrolls the list when the pointer nears its top or bottom, the faster the nearer, and
// on past them above or below the list.
export function useDragScroll(list: RefObject<HTMLElement | null>, dragging: boolean) {
  useEffect(() => {
    if (!dragging) return;
    let pointer: { x: number; y: number; at: number } | undefined;
    let last = performance.now();
    // The part of a pixel not scrolled yet: on a fast display a frame's step is less than one.
    let rest = 0;
    let frame = requestAnimationFrame(function step(now) {
      frame = requestAnimationFrame(step);
      const elapsed = Math.min(now - last, 50);
      last = now;
      if (!list.current || !pointer || now - pointer.at > GONE) return;
      const box = list.current.getBoundingClientRect();
      if (pointer.x < box.left || pointer.x > box.right) return;
      const up = Math.min(1, (box.top + EDGE - pointer.y) / EDGE);
      const down = Math.min(1, (pointer.y - box.bottom + EDGE) / EDGE);
      const pull = up > 0 ? -up : Math.max(0, down);
      if (!pull) {
        rest = 0;
        return;
      }
      rest += (pull * SPEED * elapsed) / 1000;
      const whole = Math.trunc(rest);
      rest -= whole;
      list.current.scrollTop += whole;
    });
    const over = (event: DragEvent) => {
      pointer = { x: event.clientX, y: event.clientY, at: performance.now() };
    };
    document.addEventListener('dragover', over);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('dragover', over);
    };
  }, [list, dragging]);
}
