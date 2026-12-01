/**
 * Stylesheet for the quota pill + panel. Consumes the shell's alias tokens
 * with local fallbacks, scoped under .dq- to avoid collisions.
 * @module dsh-quota/client/styles
 */

export const STYLE_TAG_ID = 'dsh-quota/panel'

export const PANEL_CSS = `
.dq-root { position: fixed; right: 16px; bottom: 16px; z-index: 9999; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; font-family: inherit; }
.dq-pill {
  display: inline-flex; align-items: center; gap: 8px; cursor: grab; user-select: none;
  touch-action: none;
  padding: 8px 14px; border-radius: 999px; font-size: 13px; font-weight: 500;
  background: var(--dsw-alias-bg-layer-2, rgba(20, 20, 28, 0.92)); color: var(--dsw-alias-label-primary, #eee);
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35));
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
  transition: transform 0.12s ease, border-color 0.12s ease;
}
.dq-pill:hover { transform: translateY(-1px); border-color: var(--dsw-alias-brand-primary, #5b6cff); }
.dq-pill--dragging { cursor: grabbing; transition: none; }
.dq-pill--dragging:hover { transform: none; }
.dq-pill .dq-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.dq-dot--ok { background: #3ddc84; box-shadow: 0 0 6px rgba(61, 220, 132, 0.7); }
.dq-dot--warn { background: #f5a623; box-shadow: 0 0 6px rgba(245, 166, 35, 0.7); }
.dq-dot--err { background: #e74c3c; box-shadow: 0 0 6px rgba(231, 76, 60, 0.7); }
.dq-dot--idle { background: #888; }
.dq-pill .dq-pill-name { max-width: 140px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dq-pill { position: relative; }

/* 红点告警 Badge：失败平台 + 越阈值条目 + 登录失效提醒的合计数量。
   悬浮球上的红点不拦截点击（点球先展开面板看清内容），已读入口在面板头部。 */
/* 头部告警角标：与标题并列，可点击标为已读。 */
.dq-panel-alert {
  font-size: 11px; font-weight: 600; color: #e74c3c; cursor: pointer;
  border: none; background: none; padding: 0; font-family: inherit;
}

.dq-alert {
  position: absolute; top: -6px; right: -6px; min-width: 16px; height: 16px;
  padding: 0 4px; border-radius: 999px; box-sizing: border-box;
  display: inline-flex; align-items: center; justify-content: center;
  background: #e74c3c; color: #fff; font-size: 10px; font-weight: 700; line-height: 1;
  box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-2, rgba(20, 20, 28, 0.92));
  animation: dq-alert-pulse 2s ease-in-out infinite; pointer-events: none;
}
@keyframes dq-alert-pulse {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.12); }
}

/* HUD 悬浮环：SVG 环形进度（剩余额度），中心为剩余百分比。 */
.dq-ring {
  position: relative; width: 52px; height: 52px; padding: 0; cursor: grab; user-select: none;
  touch-action: none; border-radius: 50%; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35));
  background: var(--dsw-alias-bg-layer-2, rgba(20, 20, 28, 0.92));
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
  display: inline-flex; align-items: center; justify-content: center;
  transition: transform 0.12s ease, border-color 0.12s ease, opacity 0.2s ease;
}
.dq-ring:hover { transform: translateY(-1px); border-color: var(--dsw-alias-brand-primary, #5b6cff); }
.dq-ring-svg { width: 46px; height: 46px; display: block; }
.dq-ring-track { fill: none; stroke: rgba(128, 128, 128, 0.25); stroke-width: 4.5; }
.dq-ring-arc {
  fill: none; stroke-width: 4.5; stroke-linecap: round;
  transition: stroke-dashoffset 0.6s ease, stroke 0.3s ease;
}
.dq-ring-arc--ok { stroke: #3ddc84; }
.dq-ring-arc--warn { stroke: #f5a623; }
.dq-ring-arc--danger { stroke: #e74c3c; }
.dq-ring-text {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, #eee); pointer-events: none;
  transition: opacity 0.3s ease;
}

/* 贴边微缩：拖到左右边缘时半隐，悬停恢复。 */
.dq-floater--edge-l { transform: translateX(-55%); opacity: 0.45; }
.dq-floater--edge-r { transform: translateX(55%); opacity: 0.45; }
.dq-floater--edge-l:hover, .dq-floater--edge-r:hover { transform: translateX(0); opacity: 1; }
.dq-pill .dq-pill-model {
  font-size: 11px; font-weight: 600; max-width: 210px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  padding: 1px 8px; border-radius: 999px;
  background: rgba(91, 108, 255, 0.14); color: var(--dsw-alias-brand-primary, #5b6cff);
}

.dq-panel {
  /* 面板宽度随视口收缩：窄窗口 / 分屏下不再比窗口还宽。 */
  width: min(340px, calc(100vw - 24px)); max-height: min(64vh, 600px); overflow-y: auto; border-radius: 14px;
  background: var(--dsw-alias-bg-layer-2, rgba(22, 22, 30, 0.97)); color: var(--dsw-alias-label-primary, #eee);
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35));
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.4);
  display: flex; flex-direction: column;
}
/* 头部：标题/告警一组、操作按钮一组；放不下时操作组整体换到第二行并
   右对齐，按钮再多也不会把内容挤出面板。 */
.dq-panel-head {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px; row-gap: 6px;
  padding: 12px 14px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2));
  position: sticky; top: 0; background: inherit; border-radius: 14px 14px 0 0;
}
.dq-panel-headline { display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; }
.dq-panel-actions { display: flex; align-items: center; gap: 6px; flex: none; margin-left: auto; }
.dq-panel-title { font-weight: 600; font-size: 14px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dq-panel-alert { white-space: nowrap; flex: none; }
.dq-panel-head .dq-btn { flex: none; white-space: nowrap; padding: 5px 8px; }
.dq-panel-close { padding: 5px 7px; }
.dq-btn {
  padding: 5px 12px; border-radius: 8px; font-size: 12px; font-weight: 500; border: none; cursor: pointer;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.15)); color: var(--dsw-alias-label-primary, #eee);
}
.dq-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.25)); }
.dq-btn:disabled { opacity: 0.55; cursor: not-allowed; }
/* Do NOT use --dsw-alias-button-primary-fill here: it is a NEUTRAL token
   (near-black in light mode, near-white in dark mode), so with white text the
   button becomes unreadable in dark mode. A real blue works in both themes. */
.dq-btn--primary { background: var(--dsw-static-blue-500, #3b82f6); color: #fff; }
.dq-btn--primary:hover:not(:disabled) { background: var(--dsw-static-blue-600, #2563eb); }
.dq-btn--ghost { background: transparent; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3)); }
.dq-btn--ghost:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1)); }

.dq-panel-body { padding: 10px 14px 14px; display: flex; flex-direction: column; gap: 10px; }
.dq-provider {
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22)); border-radius: 10px;
  padding: 10px 12px; display: flex; flex-direction: column; gap: 6px;
  transition: border-color 0.15s ease, opacity 0.15s ease, box-shadow 0.15s ease;
}
/* 当前在用模型所属卡片：原位柔和品牌描边高亮，不跳位。 */
.dq-provider--active {
  border-color: rgba(91, 108, 255, 0.5);
  background: rgba(91, 108, 255, 0.04);
}
/* 有告警的平台：左侧红条 + 淡红底，优先级高于在用描边。 */
.dq-provider--alert {
  border-left: 3px solid #e74c3c; padding-left: 10px;
  background: rgba(231, 76, 60, 0.05);
}
/* 正在被拖拽的卡片：半透明 + 浮起投影，其余卡片实时让位。 */
.dq-provider--dragging {
  opacity: 0.62;
  border-color: var(--dsw-alias-brand-primary, #5b6cff);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
}
.dq-alert-chip {
  flex: none; padding: 0 6px; border-radius: 999px; font-size: 10px; font-weight: 700; line-height: 16px;
  background: rgba(231, 76, 60, 0.16); color: #e74c3c; cursor: help;
}
.dq-active-chip {
  flex: none; padding: 0 6px; border-radius: 999px; font-size: 10px; font-weight: 600; line-height: 16px;
  background: rgba(91, 108, 255, 0.18); color: var(--dsw-alias-brand-primary, #5b6cff);
}
.dq-provider-head { display: flex; align-items: center; gap: 6px; }
/* 左侧常驻轻量拖拽手柄：仅手柄捕获指针拖拽，不干扰卡片文字选择与右侧按钮。 */
.dq-drag-handle {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 14px; margin-left: -3px; font-size: 12px; line-height: 1; letter-spacing: -2px;
  color: var(--dsw-alias-label-tertiary, #777); opacity: 0.55;
  cursor: grab; user-select: none; touch-action: none;
}
.dq-drag-handle:hover { opacity: 1; color: var(--dsw-alias-label-primary, #eee); }
.dq-provider--dragging .dq-drag-handle { cursor: grabbing; opacity: 1; color: var(--dsw-alias-brand-primary, #5b6cff); }
.dq-drag-handle--disabled { opacity: 0.2; cursor: default; pointer-events: none; }
/* 本会话卡片：整行头部就是折叠开关（默认收起），收起时右侧显示花费预览。 */
.dq-session-toggle {
  width: 100%; padding: 0; background: transparent; border: none; cursor: pointer;
  text-align: left; color: inherit; font: inherit;
}
.dq-session-toggle:hover .dq-provider-name { color: var(--dsw-alias-brand-primary, #5b6cff); }
/* 折叠成单行：标题保持自身宽度（不参与收缩，否则会被挤到 0 宽、文字叠到
   徽标上），徽标吸收剩余空间并省略，花费预览保持完整。 */
.dq-session-toggle .dq-provider-name { flex: 0 0 auto; white-space: nowrap; }
.dq-session-peek {
  flex: 0 1 auto; min-width: 0; max-width: 132px;
  font-size: 10px; color: var(--dsw-alias-label-tertiary, #777);
  font-variant-numeric: tabular-nums; white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis;
}
/* 没有用量数据时的占位行（读取中 / 还没产生用量）：与计费行同一条样式基线。 */
.dq-provider-key.dq-session-empty { white-space: normal; overflow: visible; text-overflow: clip; line-height: 1.5; }
/* 会话徽标是长 provider/model 串：不换行、超长省略，别把折叠行撑成多行。 */
.dq-session-toggle .dq-badge {
  flex: 1 1 auto; min-width: 0; max-width: 150px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
/* 计费周期句子比 key 引用长：允许折行，不要被 nowrap 裁掉后半句
   （双类选择器压过 .dq-provider-key 的 nowrap，与书写顺序无关）。 */
.dq-provider-key.dq-session-billing { white-space: normal; overflow: visible; text-overflow: clip; line-height: 1.5; }
.dq-provider-name { font-weight: 600; font-size: 13px; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 头部右侧的测速徽标（收起/展开都在）：只有数字是亮的。 */
.dq-speed-chip {
  flex: none; display: flex; align-items: baseline; gap: 2px;
  padding: 1px 6px; border-radius: 6px; background: rgba(128,128,128,0.12);
}
.dq-speed-chip-num { font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary, #eee); }
.dq-speed-chip-unit { font-size: 9px; color: var(--dsw-alias-label-tertiary, #777); }
.dq-badge { padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
.dq-badge--ok { background: rgba(61, 220, 132, 0.16); color: #3ddc84; }
.dq-badge--error { background: rgba(231, 76, 60, 0.14); color: #e74c3c; }
.dq-badge--missing-key { background: rgba(245, 166, 35, 0.14); color: #f5a623; }
.dq-badge--missing-mcp { background: rgba(155, 89, 255, 0.14); color: #9b59ff; }
.dq-badge--api { background: rgba(91, 108, 255, 0.14); color: #5b6cff; }
.dq-badge--mcp { background: rgba(0, 180, 216, 0.14); color: #00b4d8; }
.dq-probe { padding: 2px 8px; font-size: 11px; flex: none; }
.dq-probe-result { font-size: 10px; font-variant-numeric: tabular-nums; word-break: break-all; }
.dq-probe-result--ok { color: #3ddc84; }
.dq-probe-result--err { color: #e74c3c; }
.dq-provider-msg { font-size: 11px; color: var(--dsw-alias-label-secondary, #999); word-break: break-all; }
.dq-provider-key {
  font-size: 10px; color: var(--dsw-alias-label-tertiary, #777);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dq-items { display: flex; flex-direction: column; gap: 5px; }
.dq-item { display: flex; align-items: center; gap: 8px; font-size: 12px; flex-wrap: wrap; }
.dq-item-label { width: 96px; flex: none; color: var(--dsw-alias-label-secondary, #999); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dq-item-bar { flex: 1; min-width: 40px; height: 6px; border-radius: 3px; overflow: hidden; background: rgba(128, 128, 128, 0.22); }
/* display: block is required — the fill is an empty <span>, so as an inline
   box it collapses to zero width/height and the bar never paints. */
.dq-item-fill { display: block; height: 100%; border-radius: 3px; transition: width 0.3s ease; }
.dq-item-fill--ok { background: linear-gradient(90deg, #3ddc84, #00b4d8); }
.dq-item-fill--warn { background: linear-gradient(90deg, #f5a623, #f7ce46); }
.dq-item-fill--danger { background: linear-gradient(90deg, #e74c3c, #ff7b54); }
/* 关键数字：条目值是整张卡里唯一需要「一眼读出量级」的东西，所以它不是
   注释色 11px，而是主文字色 + 加粗 + 13px + 等宽数字。标签仍走次级色，
   序号靠数值本身——一列卡片扫下来，眼睛自然落在数字列上。 */
.dq-item-value {
  flex: none; text-align: right;
  color: var(--dsw-alias-label-primary, #eee);
  font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1;
  font-size: 13px; font-weight: 650; letter-spacing: -0.2px;
}
/* 剩余量是辅助信息：跟在主数字后面，小一号、次级色，别和主数字抢。 */
.dq-item-sub { font-size: 10px; font-weight: 400; color: var(--dsw-alias-label-tertiary, #777); margin-left: 2px; letter-spacing: 0; }
/* 趋势 sparkline：默认次级色，越阈值条目随告警变红。 */
.dq-item-spark { flex: none; color: var(--dsw-alias-label-tertiary, #777); }
.dq-item--alert .dq-item-spark { color: #e74c3c; }
/* 越阈值条目：数值标红加粗 + ⚠ 标记（阈值可配，故不依赖 60/85 的固定色档）。 */
.dq-item--alert .dq-item-value { color: #e74c3c; font-weight: 700; }
/* 主数字的三档速度色（正常/偏慢/极慢）：只给数字上色，不铺底色。 */
.dq-speed-num--fast { color: #3ddc84; }
.dq-speed-num--mid { color: #f5a623; }
.dq-speed-num--slow { color: #e74c3c; }
.dq-item--alert .dq-item-label { color: #e74c3c; }
.dq-item-alert { flex: none; font-size: 10px; color: #e74c3c; cursor: help; }
.dq-item-reset { width: 100%; font-size: 10px; color: var(--dsw-alias-label-tertiary, #777); text-align: right; margin-top: -3px; }
.dq-item-eta { width: 100%; font-size: 10px; color: var(--dsw-alias-label-tertiary, #777); text-align: right; margin-top: -3px; font-variant-numeric: tabular-nums; }
.dq-item-pace { width: 100%; font-size: 10px; font-weight: 600; color: #f5a623; text-align: right; margin-top: -3px; cursor: help; }

/* ── 卡片测速行（被动采样）─────────────────────────────────────────────────
   样式上刻意比额度条目更收敛：它是一行结论 + 一个主数字，不是另一张表。
   批式档不画数字，只给一句结论——那种情况根本没有可信的 tok/s。 */
.dq-speed {
  display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap;
  padding-top: 5px; border-top: 1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.22));
}
.dq-speed-label { flex: none; font-size: 10px; color: var(--dsw-alias-label-tertiary, #777); letter-spacing: 0.3px; }
.dq-speed-main { flex: none; display: flex; align-items: baseline; gap: 3px; }
/* 主数字：比额度条目值再大一档（16px/700），这是卡片里的视觉重心。 */
.dq-speed-value {
  font-size: 16px; font-weight: 700; line-height: 1.1;
  color: var(--dsw-alias-label-primary, #eee);
  font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1;
  letter-spacing: -0.4px;
}
.dq-speed-unit { font-size: 10px; color: var(--dsw-alias-label-tertiary, #777); }
.dq-speed-meta { flex: 1 1 auto; min-width: 0; font-size: 10px; color: var(--dsw-alias-label-tertiary, #777); font-variant-numeric: tabular-nums; word-break: break-word; }
/* 批式档：一句话，暖色，不给数字。 */
.dq-speed--batched .dq-speed-batched { font-size: 11px; font-weight: 600; color: #f5a623; }
.dq-speed--batched .dq-speed-meta { flex: 1 1 100%; }

.dq-keys { border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2)); padding-top: 8px; display: flex; flex-direction: column; gap: 8px; }
.dq-keys-toggle {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 2px 0;
  background: transparent; border: none; cursor: pointer; text-align: left;
  font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary, #999);
}
.dq-keys-toggle:hover { color: var(--dsw-alias-label-primary, #eee); }
.dq-keys-caret { width: 10px; flex: none; }
.dq-keys-hint { flex: 1; font-size: 10px; font-weight: 400; color: var(--dsw-alias-label-tertiary, #777); text-align: right; }
.dq-keys-note { font-size: 10px; color: var(--dsw-alias-label-tertiary, #777); }
.dq-key-row { display: flex; align-items: center; gap: 6px; }
.dq-key-row label { width: 76px; flex: none; font-size: 12px; color: var(--dsw-alias-label-secondary, #999); }
.dq-input {
  flex: 1; padding: 6px 8px; border-radius: 8px; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3));
  background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary, inherit); outline: none;
}
.dq-input:focus { border-color: var(--dsw-alias-brand-primary, #5b6cff); }
.dq-foot {
  display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap;
  font-size: 11px; color: var(--dsw-alias-label-tertiary, #777); padding: 2px 14px 10px;
}
.dq-foot--split { justify-content: space-between; }
/* 头部放不下的「N/M 平台正常」挪到 footer，用中点分隔。 */
.dq-foot-count { white-space: nowrap; }
.dq-foot-count::before { content: ' · '; opacity: 0.7; }
.dq-foot-reset {
  border: none; background: none; padding: 0; font: inherit; font-size: 11px;
  color: var(--dsw-alias-brand-primary, #5b6cff); cursor: pointer; white-space: nowrap;
}
.dq-foot-reset:hover { text-decoration: underline; }

/* Custom-platform section extras (select + ref label). */
.dq-custom-ref { flex: 1; font-size: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--dsw-alias-label-tertiary, #777); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
select.dq-input { appearance: auto; cursor: pointer; }
.dq-login-btn { align-self: flex-start; margin-top: 2px; }
.dq-empty { font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary, #999); padding: 8px 4px; }
.dq-diag-hint { font-size: 10px; line-height: 1.45; color: #f5a623; word-break: break-word; }
.dq-diag-verdict { font-size: 11px; font-weight: 600; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--dsw-alias-label-primary, #eee); }
.dq-diag-list { display: flex; flex-direction: column; gap: 4px; font-size: 10px; line-height: 1.45; color: var(--dsw-alias-label-secondary, #999); }
.dq-diag-check { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--dsw-alias-label-secondary, #999); cursor: pointer; user-select: none; }
.dq-onboard {
  border: 1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.35)); border-radius: 10px;
  padding: 10px 12px; display: flex; flex-direction: column; gap: 8px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.06));
}
.dq-onboard-cand { display: flex; align-items: center; gap: 6px; font-size: 11px; flex-wrap: wrap; }
.dq-onboard-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dq-verify-ok { color: #3ddc84; font-size: 10px; margin-left: 3px; cursor: help; }
.dq-verify-comm { font-size: 9px; padding: 0 4px; border-radius: 4px; margin-left: 4px; background: rgba(245, 166, 35, 0.14); color: #f5a623; cursor: help; }

/* Login-expiry reminder toast above the pill. */
.dq-toast {
  display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, rgba(22, 22, 30, 0.97)); color: var(--dsw-alias-label-primary, #eee);
  border: 1px solid rgba(245, 166, 35, 0.45);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
  font-size: 12px; pointer-events: auto;
}
.dq-toast-text { white-space: nowrap; }
/* 用量提醒（见底 / 用完）toast：琥珀色左边条与登录 toast 区分。 */
.dq-toast--warn { border-left: 3px solid #f5a623; }
/* 「额度已刷新」toast 是好消息：绿色边条，不是警告。 */
.dq-toast--ok { border-color: rgba(61, 220, 132, 0.4); border-left: 3px solid #3ddc84; }

/* ── Composer 下方常驻单行窄条（conversation.composer.dock）────────────── */
.dq-dock {
  display: inline-flex; align-items: center; gap: 5px; max-width: 320px;
  height: 20px; padding: 1px 8px; border-radius: 999px; box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-secondary, #888);
  font-family: inherit; font-size: 11px; font-weight: 500; line-height: 18px;
  font-variant-numeric: tabular-nums; cursor: pointer; user-select: none;
  transition: border-color 0.12s ease, color 0.12s ease, background 0.12s ease;
}
.dq-dock:hover, .dq-dock--open {
  color: var(--dsw-alias-label-primary, #eee);
  border-color: var(--dsw-alias-brand-primary, #5b6cff);
}
.dq-dock--busy { opacity: 0.72; }
.dq-dock-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; }
.dq-dock-primary { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dq-dock-pace { flex: none; color: #f5a623; font-size: 10px; }
.dq-dock-sep { flex: none; opacity: 0.55; }
.dq-dock-cost { flex: none; color: var(--dsw-alias-label-primary, inherit); font-weight: 600; white-space: nowrap; }
.dq-dock-alert {
  flex: none; min-width: 14px; height: 14px; padding: 0 3px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  background: #e74c3c; color: #fff; font-size: 9px; font-weight: 700; line-height: 1;
}
`
