import assert from 'node:assert/strict'
import test from 'node:test'
import { clampPillPos, POS_MARGIN, readPillViewport, type PillPos, type PillViewport } from '../src/client/floater-geometry.ts'

/** 1280x800 with the Windows desktop inset (40px caption + 20px host clearance). */
const WINDOWS: PillViewport = { width: 1280, height: 800, topInset: 60 }
const PILL: PillPos = { x: 100, y: 4, w: 160, h: 36 }

test('a saved top-edge pill is lifted below the host overlay inset', () => {
  const clamped = clampPillPos(PILL, WINDOWS)
  assert.equal(clamped.y, 60)
  assert.equal(clamped.x, 100)
  assert.deepEqual({ w: clamped.w, h: clamped.h }, { w: 160, h: 36 })
})

test('the top inset applies while dragging but does not move an already-safe pill', () => {
  assert.equal(clampPillPos({ ...PILL, y: 0 }, WINDOWS).y, 60)
  assert.equal(clampPillPos({ ...PILL, y: 59.6 }, WINDOWS).y, 60)
  assert.equal(clampPillPos({ ...PILL, y: 80 }, WINDOWS).y, 80)
})

test('left/right/bottom viewport bounds still apply', () => {
  assert.equal(clampPillPos({ ...PILL, x: -20 }, WINDOWS).x, POS_MARGIN)
  assert.equal(clampPillPos({ ...PILL, x: 5000 }, WINDOWS).x, WINDOWS.width - 160 - POS_MARGIN)
  assert.equal(clampPillPos({ ...PILL, y: 5000 }, WINDOWS).y, WINDOWS.height - 36 - POS_MARGIN)
})

test('a missing/invalid inset falls back to the viewport margin', () => {
  assert.equal(clampPillPos(PILL, { ...WINDOWS, topInset: 0 }).y, POS_MARGIN)
  assert.equal(clampPillPos(PILL, { ...WINDOWS, topInset: Number.NaN }).y, POS_MARGIN)
})

test('a short viewport keeps the pill fully visible instead of pushing it past the bottom', () => {
  const short: PillViewport = { width: 1280, height: 80, topInset: 60 }
  const clamped = clampPillPos(PILL, short)
  assert.equal(clamped.y, 40)
  assert.equal(clamped.y + clamped.h, short.height - POS_MARGIN)
})

test('fractional sizes and positions round to whole pixels and clamping is idempotent', () => {
  const clamped = clampPillPos({ x: 100.49, y: 60.49, w: 160.4, h: 36.6 }, WINDOWS)
  assert.deepEqual(clamped, { x: 100, y: 60, w: 160, h: 37 })
  assert.deepEqual(clampPillPos(clamped, WINDOWS), clamped)
})

test('readPillViewport resolves the host safe inset with a fixed probe and removes it', () => {
  const g = globalThis as { document?: unknown; window?: unknown }
  const prevDocument = g.document
  const prevWindow = g.window
  let probe: { style: { cssText: string }; getBoundingClientRect: () => { top: number }; remove: () => void } | undefined
  let removed = false
  g.document = {
    body: { appendChild(el: typeof probe) { probe = el } },
    createElement() {
      return {
        style: { cssText: '' },
        getBoundingClientRect() { return { top: 60 } },
        remove() { removed = true },
      }
    },
  }
  g.window = { innerWidth: 1280, innerHeight: 800 }
  try {
    assert.deepEqual(readPillViewport(), { width: 1280, height: 800, topInset: 60 })
    assert.match(probe?.style.cssText ?? '', /--dsh-frame-overlay-top/)
    assert.equal(removed, true)
  } finally {
    g.document = prevDocument
    g.window = prevWindow
  }
})

test('readPillViewport keeps the viewport-margin fallback when the host variable is absent', () => {
  const g = globalThis as { document?: unknown; window?: unknown }
  const prevDocument = g.document
  const prevWindow = g.window
  g.document = {
    body: { appendChild() {} },
    createElement() {
      return { style: { cssText: '' }, getBoundingClientRect() { return { top: POS_MARGIN } }, remove() {} }
    },
  }
  g.window = { innerWidth: 1280, innerHeight: 800 }
  try {
    assert.equal(readPillViewport().topInset, POS_MARGIN)
  } finally {
    g.document = prevDocument
    g.window = prevWindow
  }
})
