import { useCallback, useEffect, useRef } from 'react';

// How close the pointer is to one element, as a CSS variable — what lets the
// danger zone grow redder the nearer you get to its button. The value is set on
// the style directly, never through React state: it changes on every pointer
// move, and re-rendering a page that often would be work for no visible gain.

interface Point {
  x: number;
  y: number;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * 0 (at `reach` pixels or further from `box`) → 1 (on or inside it). Pure.
 *
 * Distance is to the nearest edge, not the centre, so the whole of a wide
 * button counts as "there". Eased with smoothstep, so the change is gentle far
 * away and quickens as the pointer closes in.
 */
export function proximity(pointer: Point, box: Box, reach: number): number {
  const dx = Math.max(box.left - pointer.x, 0, pointer.x - box.right);
  const dy = Math.max(box.top - pointer.y, 0, pointer.y - box.bottom);
  const linear = Math.min(Math.max(1 - Math.hypot(dx, dy) / reach, 0), 1);
  return linear * linear * (3 - 2 * linear);
}

/**
 * How far the effect reaches by default: from the target to the zone's farthest
 * corner, so it builds across the whole zone — 0 at its far side, 1 at the target.
 */
export function zoneReach(zone: Box, box: Box): number {
  const corners = [
    { x: zone.left, y: zone.top },
    { x: zone.right, y: zone.top },
    { x: zone.left, y: zone.bottom },
    { x: zone.right, y: zone.bottom },
  ];
  return Math.max(
    1,
    ...corners.map((c) => Math.hypot(Math.max(box.left - c.x, 0, c.x - box.right), Math.max(box.top - c.y, 0, c.y - box.bottom))),
  );
}

/** Track the pointer over `el`; returns what undoes it. Exported for tests. */
export function trackProximity(el: HTMLElement, target: string, property: string, reach?: number): () => void {
  let frame = 0;
  const onMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    const { clientX, clientY } = e;
    cancelAnimationFrame(frame);
    // At most one update per frame, however fast the pointer reports.
    frame = requestAnimationFrame(() => {
      const button = el.querySelector(target);
      if (!button) return;
      const box = button.getBoundingClientRect();
      const value = proximity({ x: clientX, y: clientY }, box, reach ?? zoneReach(el.getBoundingClientRect(), box));
      el.style.setProperty(property, value.toFixed(3));
    });
  };
  const onLeave = () => {
    cancelAnimationFrame(frame);
    el.style.removeProperty(property);
  };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerleave', onLeave);
  return () => {
    cancelAnimationFrame(frame);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerleave', onLeave);
  };
}

/**
 * A ref that keeps `--<name>` on its element at how close a mouse or pen is to
 * the first element inside it matching `target`. Removed again when the pointer
 * leaves, so the stylesheet's own value (for keyboard focus, say) applies. Touch
 * has no hover, so it is ignored. Without `reach`, the effect spans the element.
 *
 * A callback ref rather than an effect on a ref object: the element may appear
 * only after data loads, and an effect that ran before it existed would never
 * attach.
 */
export function usePointerProximity(target: string, name = 'proximity', reach?: number) {
  const detach = useRef<(() => void) | null>(null);
  useEffect(() => () => detach.current?.(), []);
  return useCallback(
    (el: HTMLElement | null) => {
      detach.current?.();
      detach.current = el ? trackProximity(el, target, `--${name}`, reach) : null;
    },
    [target, name, reach],
  );
}
