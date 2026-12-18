/**
 * Geometry for the draggable quota floater.
 *
 * `shell.overlay` covers the whole frame, but on desktop the top strip belongs
 * to the native window chrome (the Windows caption buttons / macOS traffic
 * lights). DSH publishes the top inset it gives its own floating surfaces as
 * the inherited `--dsh-frame-overlay-top` variable. Clamping the pill only to
 * the viewport's y=4 lets a saved position land in that strip, where it cannot
 * be seen or grabbed again. Keep the whole pill below the host's overlay inset.
 */

/** Viewport margin kept around the pill while dragging/clamping. */
export const POS_MARGIN = 4

/**
 * Pill top-left plus its measured size. The size lets both anchor modes
 * (left/top when the panel drops below, right/bottom when it rises above)
 * keep the pill pinned at the exact same spot while dragging.
 */
export interface PillPos { x: number; y: number; w: number; h: number }

/** Viewport dimensions and the host's safe top inset, all in CSS pixels. */
export interface PillViewport { width: number; height: number; topInset: number }

/**
 * Read the viewport and the host's portalled-overlay safe top.
 *
 * `--dsh-frame-overlay-top` is a `calc(...)` custom property, so reading its
 * computed value returns the expression rather than pixels. A zero-size fixed
 * probe lets the browser resolve it; when the host is absent (plain browser,
 * standalone page) the variable falls back to POS_MARGIN.
 */
export function readPillViewport(): PillViewport {
  let top = POS_MARGIN
  if (typeof document !== 'undefined' && document.body !== null) {
    const probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;top:var(--dsh-frame-overlay-top,4px);left:0;width:0;height:0;visibility:hidden;pointer-events:none'
    document.body.appendChild(probe)
    try {
      const measured = probe.getBoundingClientRect().top
      if (Number.isFinite(measured)) top = Math.max(POS_MARGIN, measured)
    } finally {
      probe.remove()
    }
  }
  return { width: window.innerWidth, height: window.innerHeight, topInset: top }
}

/**
 * Keep the pill fully inside the viewport, below its safe top.
 *
 * Positions are rounded to whole pixels: drag coordinates and
 * `getBoundingClientRect()` are fractional, and a floating widget parked on a
 * half pixel gets composited with subpixel offsets, which makes the small ring
 * look blurry. Rounding is the only size change here — the widget's size and
 * shape stay exactly as designed.
 *
 * If the viewport is so short that the safe top would push the pill past the
 * bottom edge, the bottom edge wins (the pill stays fully visible).
 */
export function clampPillPos(p: PillPos, viewport: PillViewport): PillPos {
  const w = Math.round(p.w)
  const h = Math.round(p.h)
  const maxY = Math.max(POS_MARGIN, viewport.height - h - POS_MARGIN)
  const safeTop = Number.isFinite(viewport.topInset) ? Math.max(POS_MARGIN, viewport.topInset) : POS_MARGIN
  const minY = Math.min(maxY, safeTop)
  const maxX = Math.max(POS_MARGIN, viewport.width - w - POS_MARGIN)
  return {
    w,
    h,
    x: Math.round(Math.min(Math.max(p.x, POS_MARGIN), maxX)),
    y: Math.round(Math.min(Math.max(p.y, minY), maxY)),
  }
}
