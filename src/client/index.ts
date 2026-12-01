/**
 * dsh-quota plugin, browser half: one entry in the frame-wide `shell.overlay`
 * slot — the bottom-right membership-quota pill and its panel. Talks to the
 * Host half through the plugin's same-origin HTTP routes.
 * @module dsh-quota/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: the `shell.overlay` slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: `ctx.slots` itself (ui-renderer is the package that provides it).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: the `modelDirectories` service declaration on Context.
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
// Type-only: `ui-session` is what declares the `useSessions` framework standard
// prop (and `SessionListState`, whose shape is what the pill reads). Without
// this import the augmentation never reaches the program and `props.useSessions`
// silently degrades to `any` — how the `current` regression shipped.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { QuotaPanel } from './QuotaPanel.tsx'
import { QuotaDockBar } from './QuotaDockBar.tsx'
import { QuotaPanelController, type ModelDirectoriesLike } from './controller.ts'
import { PANEL_CSS, STYLE_TAG_ID } from './styles.ts'

/** Required services (cordis fiber inject). */
export const inject = ['slots']

/**
 * Mount the quota pill + panel into the frame-wide overlay layer.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => injectStyles(), 'dsh-quota: panel styles')

  const controller = new QuotaPanelController()
  // Per-session model selection lives in ctx.modelDirectories (the
  // model-selection plugin). It is NOT a hard dependency — the pill falls
  // back to the host's default-model summary without it. But a one-shot
  // ctx.get at boot races the service's own registration (both entries are
  // immediately-loaded and unordered), so bind whenever it appears instead:
  // ctx.inject activates this branch once the service registers.
  ctx.inject(['modelDirectories'], (scope) => {
    controller.bindModelDirectories(scope.modelDirectories as ModelDirectoriesLike)
  })

  // Follow the official locale plugin when the build ships it: its active
  // locale drives the panel copy and switches repaint. Structural face only —
  // without the service the panel falls back to the browser language.
  ctx.inject(['locale'], (scope) => {
    const locale = (scope as unknown as {
      locale?: { getSnapshot(): { active?: string }; subscribe(fn: () => void): () => void }
    }).locale
    controller.bindLocale(locale)
  })

  // The host refreshes quotas on its own cadence (default 5min); the client
  // re-reads the snapshot every minute so the pill/panel pick it up. Cheap
  // same-origin GET, skipped while the page is hidden.
  ctx.effect(() => {
    const t = setInterval(() => { controller.pollIfVisible() }, 60 * 1000)
    return () => clearInterval(t)
  }, 'dsh-quota: status poll')

  // Two tabs of the same origin must not each fire the same usage toast: follow the
  // reminder state another tab saved.
  ctx.effect(() => controller.bindStorageSync(), 'dsh-quota: usage-alert state sync')

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'dsh-quota',
    inject: () => controller.inject(),
  }, QuotaPanel))

  try {
    ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
      name: 'conversation.composer.dock',
      id: 'dsh-quota-dock',
      order: 50,
      inject: () => controller.inject(),
    }, QuotaDockBar))
  } catch {
    // Graceful degradation on legacy DSH builds without conversation.composer.dock.
  }
}

/** Inject the panel stylesheet; the returned cleanup removes it on unload. */
function injectStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const existing = document.querySelector(`style[data-plugin-css="${STYLE_TAG_ID}"]`)
  if (existing !== null) return () => undefined
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-quota'
  tag.dataset.pluginCss = STYLE_TAG_ID
  tag.textContent = PANEL_CSS
  document.head.appendChild(tag)
  return () => tag.remove()
}
