import { useEffect, useEffectEvent } from 'react';
import type { RefObject } from 'react';

// How near the top or bottom of the list the scrolling starts, and its greatest speed in pixels a second.
const EDGE = 48;
const SPEED = 900;

// While something is dragged, scrolls the list when the pointer nears its top or bottom, the faster the nearer, and
// on past them above or below the list.
export function useDragScroll(
  list: RefObject<HTMLElement | null>,
  dragging: boolean,
  preview: (x: number, y: number) => void,
) {
  const moved = useEffectEvent(preview);
  useEffect(() => {
    const node = list.current;
    if (!dragging || !node) return;
    let pointer: { x: number; y: number } | undefined;
    let last = performance.now();
    // The part of a pixel not scrolled yet: on a fast display a frame's step is less than one.
    let rest = 0;
    let frame = requestAnimationFrame(function step(now) {
      frame = requestAnimationFrame(step);
      const elapsed = Math.min(now - last, 50);
      last = now;
      if (!pointer) return;
      const box = node.getBoundingClientRect();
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
      if (whole) node.scrollTop += whole;
    });
    const over = (event: DragEvent) => {
      pointer = { x: event.clientX, y: event.clientY };
    };
    const scrolled = () => {
      if (pointer) moved(pointer.x, pointer.y);
    };
    const stop = () => {
      pointer = undefined;
      rest = 0;
    };
    // A stationary pointer may send no dragovers. A dragleave to another
    // element inside the window is not an exit.
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) stop();
    };
    node.addEventListener('scroll', scrolled);
    document.addEventListener('dragenter', over);
    document.addEventListener('dragover', over);
    document.addEventListener('dragleave', leave);
    window.addEventListener('blur', stop);
    return () => {
      cancelAnimationFrame(frame);
      node.removeEventListener('scroll', scrolled);
      document.removeEventListener('dragenter', over);
      document.removeEventListener('dragover', over);
      document.removeEventListener('dragleave', leave);
      window.removeEventListener('blur', stop);
    };
  }, [list, dragging]);
}
