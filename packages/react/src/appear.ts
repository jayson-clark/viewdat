/** A rectangle in the platform's coordinate space. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Whether `rect` is visible in `viewport` by at least `threshold` of its area
 * (0 = any pixel; zero-area rects count when they are inside). Pure; used by
 * the platform implementations.
 */
export function isInViewport(rect: Rect, viewport: Rect, threshold = 0): boolean {
  const left = Math.max(rect.x, viewport.x);
  const right = Math.min(rect.x + rect.width, viewport.x + viewport.width);
  const top = Math.max(rect.y, viewport.y);
  const bottom = Math.min(rect.y + rect.height, viewport.y + viewport.height);
  if (right < left || bottom < top) return false;
  const area = rect.width * rect.height;
  if (area === 0) return true;
  const visible = (right - left) * (bottom - top);
  return threshold <= 0 ? visible > 0 : visible / area >= threshold;
}

/**
 * Tracks visibility transitions so a platform implementation calls each
 * handler only on a change. Returns the next state.
 */
export function appearTransition(wasVisible: boolean, isVisible: boolean, onAppear?: () => void, onDisappear?: () => void): boolean {
  if (isVisible && !wasVisible) onAppear?.();
  else if (!isVisible && wasVisible) onDisappear?.();
  return isVisible;
}
