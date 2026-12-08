export const DASHBOARD_CSS = `
.gtfa-settings.gtfa-dashboard{
  width:100%;height:100%;min-height:0;max-width:none;overflow:auto;
  background:color-mix(in srgb,var(--gtfa-ink) 2%,var(--gtfa-surface));
  color:var(--gtfa-ink);
  font:13px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif;
  -webkit-font-smoothing:antialiased;
  container:gd / inline-size;
}
.gtfa-dashboard *{box-sizing:border-box}
.gtfa-dashboard [hidden]{display:none!important}
.gtfa-dashboard h1,.gtfa-dashboard h2,.gtfa-dashboard h3,.gtfa-dashboard h4,.gtfa-dashboard p{margin:0}
.gtfa-dashboard button,.gtfa-dashboard input{font:inherit}
.gtfa-dashboard button{cursor:pointer;color:inherit}
.gtfa-dashboard button:disabled{cursor:default;opacity:.45}
.gtfa-dashboard button:focus-visible,.gtfa-dashboard input:focus-visible{outline:2px solid var(--gtfa-accent);outline-offset:2px}

/* Sticky Compact Single-Row Topbar */
.gd-topbar{
  position:sticky;top:0;z-index:25;height:56px;padding:0 24px;
  display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:14px;
  background:color-mix(in srgb,var(--gtfa-surface) 90%,transparent);
  backdrop-filter:blur(12px);
  border-bottom:1px solid var(--gtfa-line);
}
.gd-brand{display:inline-flex;align-items:center;gap:10px;min-width:0}
.gd-brand>svg{flex-shrink:0;border-radius:8px;box-shadow:0 2px 6px rgba(37,99,235,.2)}
.gd-brand h1{font-size:14.5px;font-weight:650;letter-spacing:-.02em;white-space:nowrap}

.gd-tabs{
  display:inline-flex;align-items:center;padding:3px;gap:2px;
  background:var(--gtfa-soft);border-radius:10px;border:0;margin:0;
}
.gd-tabs>button{
  border:0;background:transparent;height:30px;padding:0 16px;border-radius:7px;
  font-size:12.5px;font-weight:500;color:var(--gtfa-muted);
  display:inline-flex;align-items:center;gap:6px;
  transition:color .14s,background .14s,box-shadow .14s;
}
.gd-tabs>button:hover{color:var(--gtfa-ink)}
.gd-tabs>button[aria-selected=true]{
  background:var(--gtfa-surface);color:var(--gtfa-ink);font-weight:600;
  box-shadow:0 1px 2px rgba(15,23,42,.08);
}
.gd-tabs small{font-size:11px;font-weight:500;color:var(--gtfa-quiet);font-variant-numeric:tabular-nums}

.gd-topbar-right{display:inline-flex;align-items:center;justify-content:flex-end;gap:8px}
.gd-route-pill{
  display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 11px;
  border:1px solid var(--gtfa-line);border-radius:999px;background:var(--gtfa-surface);
  font-size:12px;font-weight:500;color:var(--gtfa-muted);white-space:nowrap;
  transition:border-color .14s,color .14s,background .14s;
}
.gd-route-pill:not(:disabled):hover{border-color:color-mix(in srgb,var(--gtfa-accent) 40%,var(--gtfa-line));color:var(--gtfa-ink);background:var(--gtfa-hover)}
.gd-route-dot{width:7px;height:7px;border-radius:50%;background:var(--gtfa-green);box-shadow:0 0 0 3px var(--gtfa-green-soft);flex:none}
.gd-route-dot.warn{background:var(--gtfa-warn);box-shadow:0 0 0 3px var(--gtfa-warn-soft)}
.gd-actions{display:flex;align-items:center;gap:8px}

/* Workspace Container */
.gd-workspace{padding:20px 24px 28px;max-width:1320px;margin:0 auto}

/* Buttons & Inputs */
.gd-button,.gd-input{
  height:36px;min-height:36px;max-height:36px;
  border:1px solid var(--gtfa-line);border-radius:8px;
  background:var(--gtfa-surface);color:var(--gtfa-ink);
  font-size:12.5px!important;line-height:20px;
}
.gd-button{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;
  padding:0 13px;font-weight:550;white-space:nowrap;
  transition:border-color .14s,background .14s,color .14s;
}
.gd-button:not(:disabled):hover{border-color:color-mix(in srgb,var(--gtfa-accent) 42%,var(--gtfa-line));background:var(--gtfa-hover)}
.gd-button.primary{background:var(--gtfa-accent);border-color:var(--gtfa-accent);color:#fff}
.gd-button.primary:not(:disabled):hover{background:#1d4ed8;border-color:#1d4ed8}
.gd-button.ghost{border-color:transparent;background:transparent;color:var(--gtfa-muted);padding:0 9px}
.gd-button.ghost:not(:disabled):hover{background:var(--gtfa-soft);color:var(--gtfa-ink);border-color:transparent}
.gd-button.active{border-color:var(--gtfa-accent);background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}
.gd-button.compact{height:32px;min-height:32px;max-height:32px;padding:0 11px;font-size:12px!important}
.gd-settings-view{max-width:820px;margin:0 auto}
.gd-settings-bar{display:flex;align-items:center;gap:12px;margin-bottom:14px}
.gd-settings-bar h2{font-size:15px;font-weight:650;letter-spacing:-.015em;color:var(--gtfa-ink)}
.gd-input{padding:0 12px;width:100%;min-width:0}
.gd-input::placeholder{color:var(--gtfa-quiet)}

/* Custom Checkbox */
.gd-check{position:relative;display:inline-flex;align-items:center;gap:7px;cursor:pointer;user-select:none;font-size:12px;color:var(--gtfa-muted)}
.gd-check.disabled{opacity:.45;cursor:not-allowed}
.gd-check>input{position:absolute;opacity:0;width:1px;height:1px;margin:0;pointer-events:none}
.gd-check-box{
  width:16px;height:16px;border-radius:5px;border:1.5px solid color-mix(in srgb,var(--gtfa-ink) 24%,var(--gtfa-line));
  background:var(--gtfa-surface);color:#fff;display:inline-flex;align-items:center;justify-content:center;flex:none;
  transition:background .14s,border-color .14s,box-shadow .14s;
}
.gd-check:hover:not(.disabled) .gd-check-box{border-color:var(--gtfa-accent)}
.gd-check>input:focus-visible+.gd-check-box{border-color:var(--gtfa-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--gtfa-accent) 18%,transparent)}
.gd-check-box.checked,.gd-check-box.indeterminate{background:var(--gtfa-accent);border-color:var(--gtfa-accent)}

/* Upgraded ChoicePicker inside Dashboard Query Bar (preserves 40px height & 0px left padding test contract) */
.gd-command-bar .gtfa-choice-field,.gd-record-tools .gtfa-choice-field{gap:0;min-width:0}
.gd-command-bar .gtfa-choice-field.compact .gtfa-choice-control,.gd-record-tools .gtfa-choice-field.compact .gtfa-choice-control{
  height:40px;min-height:40px;max-height:40px;padding:0;gap:0;
  border-radius:8px;background:var(--gtfa-surface);
}
.gd-command-bar .gtfa-choice-control input,.gd-record-tools .gtfa-choice-control input{
  height:38px;min-height:38px;flex:1;width:0;min-width:0;
  font-size:12.5px;font-weight:500;padding:0 12px;text-overflow:ellipsis;
}
.gd-command-bar .gtfa-choice-field.compact .gtfa-choice-toggle,.gd-record-tools .gtfa-choice-field.compact .gtfa-choice-toggle{height:38px;width:30px;flex:0 0 30px}
.gtfa-dashboard .gtfa-choice-option{min-height:34px;font-size:12.5px;padding:7px 10px;border-radius:7px}
.gtfa-dashboard .gtfa-choice-popover{
  border-radius:12px;padding:5px;min-width:178px;
  box-shadow:0 16px 40px rgba(15,23,42,.14),0 2px 6px rgba(15,23,42,.06);
}

/* Unified Command Query Bar */
.gd-query-shell{margin-bottom:18px}
.gd-command-bar{
  display:grid;grid-template-columns:minmax(220px,1fr) 1px 148px 1px 142px auto;
  align-items:center;gap:0;padding:4px;
  background:var(--gtfa-surface);border:1px solid var(--gtfa-line);border-radius:13px;
  box-shadow:0 2px 8px rgba(15,23,42,.04);
  transition:border-color .15s,box-shadow .15s;
}
.gd-command-bar:focus-within{
  border-color:var(--gtfa-accent);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--gtfa-accent) 14%,transparent),0 2px 8px rgba(15,23,42,.04);
}
.gd-cmd-input-wrap{display:flex;align-items:center;gap:9px;padding:0 12px;min-width:0}
.gd-cmd-input-wrap>svg{color:var(--gtfa-quiet);flex:none}
.gd-cmd-input{
  width:100%;min-width:0;height:40px;border:0;background:transparent;
  color:var(--gtfa-ink);font-size:13.5px;font-weight:500;outline:none!important;
}
.gd-cmd-input::placeholder{color:var(--gtfa-quiet);font-weight:400}
.gd-term-badge{
  font-size:11px;font-weight:550;color:var(--gtfa-muted);background:var(--gtfa-soft);
  padding:2px 7px;border-radius:6px;white-space:nowrap;font-variant-numeric:tabular-nums;
}
.gd-term-badge.over{color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,#dc2626 10%,var(--gtfa-surface))}
.gd-cmd-sep{width:1px;height:22px;background:var(--gtfa-line);justify-self:center}
.gd-command-bar .gtfa-choice-field.compact .gtfa-choice-control{border-color:transparent;background:transparent;box-shadow:none}
.gd-command-bar .gtfa-choice:not(.disabled):hover .gtfa-choice-control{background:var(--gtfa-hover);border-color:transparent}
.gd-command-bar .gtfa-choice.open .gtfa-choice-control{background:var(--gtfa-soft);border-color:transparent;box-shadow:none}
.gd-command-bar .gd-button.primary{height:38px;min-height:38px;max-height:38px;padding:0 16px;margin-left:5px;border-radius:9px}
.gd-field-error{grid-column:1/-1;color:var(--dsw-alias-state-error-primary,#dc2626);font-size:12px;padding:7px 12px 4px}
.gd-query-sub{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:9px;padding:0 4px;font-size:11.5px;color:var(--gtfa-muted)}
.gd-query-sub-note{margin-left:auto;color:var(--gtfa-quiet)}

/* Compact Summary Strip & Records Dual-View Header */
.gd-records-bar{
  display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;
  margin-bottom:12px;
}
.gd-mode-switch{
  display:inline-flex;align-items:center;padding:3px;gap:2px;border-radius:10px;
  background:var(--gtfa-soft);border:1px solid var(--gtfa-line);
}
.gd-mode-switch>button{
  border:0;background:transparent;height:30px;padding:0 13px;border-radius:7px;
  font-size:12.5px;font-weight:500;color:var(--gtfa-muted);
  display:inline-flex;align-items:center;gap:6px;transition:color .14s,background .14s,box-shadow .14s;
}
.gd-mode-switch>button:hover{color:var(--gtfa-ink)}
.gd-mode-switch>button[aria-pressed=true]{
  background:var(--gtfa-surface);color:var(--gtfa-ink);font-weight:600;
  box-shadow:0 1px 2px rgba(15,23,42,.08);
}
.gd-mode-switch small{
  font-size:11px;font-weight:550;color:var(--gtfa-quiet);font-variant-numeric:tabular-nums;
}
.gd-mode-switch>button[aria-pressed=true] small{color:var(--gtfa-accent)}
.gd-records-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}

.gd-summary-strip{
  display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;
  padding:10px 14px;margin-bottom:14px;
  background:var(--gtfa-surface);border:1px solid var(--gtfa-line);border-radius:12px;
}
.gd-summary-window{display:inline-flex;padding:2px;gap:2px;border-radius:8px;background:var(--gtfa-soft);flex:none}
.gd-summary-window button{border:0;background:transparent;padding:4px 10px;border-radius:6px;font-size:11.5px;font-weight:500;color:var(--gtfa-muted)}
.gd-summary-window button[aria-pressed=true]{background:var(--gtfa-surface);color:var(--gtfa-ink);font-weight:600;box-shadow:0 1px 2px rgba(15,23,42,.07)}
.gd-summary-stats{display:flex;align-items:center;gap:14px;flex-wrap:wrap;flex:1}
.gd-summary-stat{display:inline-flex;align-items:baseline;gap:6px;font-size:12px}
.gd-summary-stat>span{color:var(--gtfa-muted);font-size:11.5px}
.gd-summary-stat>strong{font-weight:650;color:var(--gtfa-ink);font-variant-numeric:tabular-nums}
.gd-summary-stat>strong.accent{color:var(--gtfa-accent)}
.gd-summary-stat small{font-size:10.5px;color:var(--gtfa-warn);font-weight:550;font-variant-numeric:tabular-nums}
.gd-summary-sep{width:1px;height:13px;background:var(--gtfa-line)}

/* Cards & Section Toolbars */
.gd-toolbar{display:flex;justify-content:space-between;align-items:center;gap:14px;margin-bottom:14px}
.gd-toolbar h2{font-size:16px;font-weight:650;letter-spacing:-.02em;display:flex;align-items:center;gap:8px}
.gd-toolbar p{color:var(--gtfa-muted);font-size:12px;margin-top:3px}
.gd-card{background:var(--gtfa-surface);border:1px solid var(--gtfa-line);border-radius:15px;min-width:0;box-shadow:0 1px 2px rgba(15,23,42,.03)}
.gd-card h3{font-size:13.5px;font-weight:650;padding:16px 20px}

/* Progress Banner */
.gd-progress{
  padding:11px 16px;margin-bottom:16px;
  border:1px solid color-mix(in srgb,var(--gtfa-accent) 22%,var(--gtfa-line));
  border-radius:12px;background:var(--gtfa-accent-soft);
}
.gd-progress-top{display:flex;align-items:center;justify-content:space-between;gap:12px}
.gd-progress-copy{display:flex;align-items:center;gap:10px;min-width:0}
.gd-progress-copy>div{min-width:0}
.gd-progress-copy strong{font-size:12.5px;font-weight:600}
.gd-progress-copy p{font-size:11.5px;color:var(--gtfa-muted);margin-top:2px;font-variant-numeric:tabular-nums}
.gd-progress-track{height:3px;background:color-mix(in srgb,var(--gtfa-accent) 12%,var(--gtfa-surface));margin-top:10px;border-radius:3px;overflow:hidden}
.gd-progress-track>i{display:block;height:100%;width:30%;border-radius:inherit;background:var(--gtfa-accent);animation:gd-progress 1.6s ease-in-out infinite}
.gd-spinner{display:flex;color:var(--gtfa-accent);animation:gtfa-spin 1.2s linear infinite}
@keyframes gd-progress{from{transform:translateX(-110%)}to{transform:translateX(440%)}}
@keyframes gd-shimmer{from{background-position:200% 0}to{background-position:-200% 0}}
@media(prefers-reduced-motion:reduce){.gd-progress-track>i,.gd-spinner,.gd-skel{animation:none}}

/* Loading Skeleton while new query runs */
.gd-loading-grid{display:grid;grid-template-columns:minmax(0,1.88fr) minmax(300px,1fr);gap:16px;align-items:start}
.gd-skeleton-card{padding:20px;display:grid;gap:12px}
.gd-skel{
  border-radius:8px;
  background:linear-gradient(90deg,var(--gtfa-soft) 25%,color-mix(in srgb,var(--gtfa-ink) 6%,var(--gtfa-surface)) 50%,var(--gtfa-soft) 75%);
  background-size:200% 100%;animation:gd-shimmer 1.5s ease-in-out infinite;
}
.gd-skel.title{height:22px;width:36%;border-radius:7px}
.gd-skel.sub{height:14px;width:54%;border-radius:6px}
.gd-skel.chart{height:240px;border-radius:11px;margin-top:4px}
.gd-skel.row{height:38px;border-radius:9px}
.gd-skel.side-title{height:18px;width:44%;border-radius:6px}
.gd-skel.side-btn{height:38px;border-radius:9px}

/* Result 2-Column Workspace */
.gd-results{display:flex;flex-direction:column;gap:16px;margin-top:0}
.gd-result-grid{display:grid;grid-template-columns:minmax(0,1.88fr) minmax(300px,1fr);gap:16px;align-items:start}
.gd-chart-card{overflow:hidden}
.gd-result-head{
  display:flex;align-items:flex-start;justify-content:space-between;gap:12px;
  padding:18px 20px 10px;min-height:60px;flex-wrap:wrap;
}
.gd-result-title-block{min-width:0}
.gd-result-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.gd-result-title-row h2{font-size:17px;font-weight:680;letter-spacing:-.025em;overflow-wrap:anywhere}
.gd-result-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px;font-size:12px;color:var(--gtfa-muted)}
.gd-result-tools{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}

.gd-metric-switch{display:inline-flex;align-items:center;padding:3px;gap:2px;border-radius:9px;background:var(--gtfa-soft);flex:none}
.gd-metric-switch button{border:0;background:transparent;border-radius:6px;padding:5px 11px;font:inherit;font-size:12px;font-weight:500;color:var(--gtfa-muted);transition:all .14s}
.gd-metric-switch button[aria-pressed=true]{color:var(--gtfa-ink);font-weight:600;background:var(--gtfa-surface);box-shadow:0 1px 2px rgba(15,23,42,.08)}

/* Chart & Tooltip */
.gd-chart-wrap{position:relative;padding:4px 12px 8px}
.gd-trend-chart{width:100%;height:282px;display:block;user-select:none}
.gtfa-dashboard svg text{font-family:inherit;font-size:10.5px;fill:var(--gtfa-quiet)}
.gd-trend-chart text.gd-log-tag{fill:var(--gtfa-accent);font-weight:600}
.gd-chart-tooltip{
  position:absolute;top:14px;z-index:4;pointer-events:none;max-width:calc(52% - 10px);min-width:150px;
  border:1px solid var(--gtfa-line);border-radius:10px;padding:9px 12px;
  background:color-mix(in srgb,var(--gtfa-surface) 95%,transparent);backdrop-filter:blur(8px);
  box-shadow:0 6px 20px rgba(15,23,42,.12);font-size:11.5px;font-variant-numeric:tabular-nums;
}
.gd-chart-tooltip time{display:block;color:var(--gtfa-muted);font-size:11px;font-weight:550;margin-bottom:5px}
.gd-chart-tooltip>div{display:flex;gap:8px;align-items:center;margin-top:3px}
.gd-chart-tooltip i{width:7px;height:7px;border-radius:2px;flex:none}
.gd-chart-tooltip span{min-width:0;overflow-wrap:anywhere}
.gd-chart-tooltip strong{margin-left:auto;text-align:right;font-weight:650}

/* Legend & Stats Table */
.gd-legend{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:11.5px;color:var(--gtfa-muted);padding:4px 20px 10px}
.gd-legend>span,.gd-chart-legend button{
  display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;
  border:1px solid var(--gtfa-line);background:var(--gtfa-surface);color:var(--gtfa-ink);font-size:12px;font-weight:500;
}
.gd-legend i{display:inline-block;width:8px;height:8px;border-radius:2px;flex-shrink:0}
.gd-chart-legend i{background:currentColor}
.gd-chart-legend i.gd-band-marker{border:1px solid currentColor;background:color-mix(in srgb,currentColor 24%,transparent)}
.gd-chart-legend .gd-legend-missing{opacity:.6;border-style:dashed}
.gd-chart-legend .gd-legend-missing i{background:none;border:1.5px solid currentColor}
.gd-chart-legend small{color:var(--gtfa-muted);font-size:10.5px}
.gd-chart-legend button[aria-pressed=false]{opacity:.42}
.gd-chart-legend button:hover{background:var(--gtfa-hover)}
.gd-chart-note{margin:0;padding:2px 20px 10px;color:var(--gtfa-muted);font-size:11.5px}

.gd-result-stats{width:100%;border-collapse:collapse;text-align:left}
.gd-result-stats th,.gd-result-stats td{padding:11px 20px;border-top:1px solid var(--gtfa-line);font-size:12px}
.gd-result-stats th{color:var(--gtfa-muted);font-size:11px;font-weight:500;background:color-mix(in srgb,var(--gtfa-soft) 65%,transparent)}
.gd-result-stats th:not(:first-child),.gd-result-stats td:not(:first-child){text-align:right;font-variant-numeric:tabular-nums}
.gd-stat-term{display:inline-flex;align-items:center;gap:8px;font-weight:600;color:var(--gtfa-ink)}
.gd-stat-term i{width:8px;height:8px;border-radius:2px;flex:none}
.gd-stat-vol{color:var(--gtfa-accent);font-weight:650}

/* Right Side Column */
.gd-side-stack{display:flex;flex-direction:column;gap:14px}
.gd-result-info{padding:18px}
.gd-result-info h3{padding:0 0 12px;font-size:13.5px;font-weight:650}

/* On-Demand Volume Estimation */
.gd-estimate{margin:0;border:0;padding:0}
.gd-estimate h4{font-size:13.5px;font-weight:650;margin:0 0 12px}
.gd-estimate-action{width:100%;height:38px;min-height:38px;max-height:38px;font-weight:600;font-size:13px!important;margin-top:4px}
.gd-estimate-step{
  display:flex;gap:8px;align-items:center;color:var(--gtfa-accent);
  background:var(--gtfa-accent-soft);padding:9px 12px;border-radius:9px;
  font-size:12px;font-weight:550;margin-bottom:10px;
}
.gd-estimate-line{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:10px 0}
.gd-estimate-line+.gd-estimate-line{border-top:1px solid var(--gtfa-line)}
.gd-estimate-term{display:flex;align-items:center;gap:8px;min-width:0;font-weight:550;font-size:12.5px;overflow-wrap:anywhere}
.gd-estimate-term i{width:8px;height:8px;border-radius:2px;flex:none}
.gd-estimate-line>div{text-align:right;flex:none}
.gd-estimate-line strong{display:block;font-size:14px;font-weight:700;letter-spacing:-.02em;color:var(--gtfa-accent);font-variant-numeric:tabular-nums}
.gd-estimate-line strong.hero{font-size:20px;line-height:1.25}
.gd-estimate-line strong.gd-muted{font-size:12.5px;font-weight:500;color:var(--gtfa-muted)}
.gd-estimate small{display:block;color:var(--gtfa-muted);font-size:11px;margin-top:2px;overflow-wrap:anywhere}

.gd-anchor-list{background:var(--gtfa-soft);border-radius:10px;padding:11px 13px;margin:12px 0 6px}
.gd-anchor-head{display:flex;gap:10px;align-items:baseline;justify-content:space-between;font-size:11px;color:var(--gtfa-muted);margin-bottom:6px}
.gd-anchor-head b{color:var(--gtfa-ink);font-weight:600}
.gd-anchor-line{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:8px;align-items:baseline;padding:4px 0;font-size:11.5px}
.gd-anchor-round{font-size:10.5px;font-weight:600;color:var(--gtfa-muted);background:var(--gtfa-surface);padding:1px 6px;border-radius:4px}
.gd-anchor-line b{overflow-wrap:anywhere;font-weight:600}
.gd-anchor-line>span:last-child{font-variant-numeric:tabular-nums;color:var(--gtfa-muted)}
.gd-anchor-source{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--gtfa-line);font-size:11px;color:var(--gtfa-muted)}
.gd-anchor-source a{display:inline-flex;align-items:center;gap:4px;color:var(--gtfa-accent);font-weight:550;text-decoration:none}
.gd-anchor-source a:hover{text-decoration:underline}

/* Legacy / Individual Volume Cards */
.gd-volume-note{font-size:12px;color:var(--gtfa-muted);line-height:1.65;padding:12px;border-radius:10px;background:var(--gtfa-soft)}
.gd-volume-list{display:grid;gap:10px}
.gd-volume-list>span{font-size:13.5px;font-weight:650;color:var(--gtfa-ink)}
.gd-volume-row{padding:11px 12px;background:var(--gtfa-soft);border:1px solid var(--gtfa-line);border-radius:10px}
.gd-volume-row>span{font-size:11.5px;color:var(--gtfa-muted)}
.gd-volume-row strong{display:block;font-size:17px;font-weight:650;color:var(--gtfa-accent);margin-top:2px;font-variant-numeric:tabular-nums}
.gd-volume-row small,.gd-volume-list>small{font-size:11px;line-height:1.6;color:var(--gtfa-muted)}
.gd-volume-row>small{display:block;margin-top:3px}
.gd-volume-action{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;margin-top:9px}
.gd-volume-action .gd-button{height:30px;min-height:30px;max-height:30px;padding:0 10px;font-size:11.5px!important}

.gd-meta-cost{color:var(--gtfa-accent);font-weight:600;font-variant-numeric:tabular-nums}
/* Details Disclosure */
.gd-query-details{margin-top:12px;border-top:1px solid var(--gtfa-line);padding-top:10px;font-size:11.5px;color:var(--gtfa-muted)}
.gd-query-details:first-child{margin-top:0;border-top:0;padding-top:0}
.gd-query-details summary{cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;color:var(--gtfa-muted)}
.gd-query-details summary::-webkit-details-marker{display:none}
.gd-query-details[open] .gd-chevron{transform:rotate(180deg)}
.gd-chevron{transition:transform .16s ease}
.gd-query-details dl{margin:10px 0 0;display:grid;gap:7px}
.gd-query-details dl>div{display:flex;justify-content:space-between;gap:12px}
.gd-query-details dt{color:var(--gtfa-quiet);white-space:nowrap;flex:none}
.gd-query-details dd{margin:0;color:var(--gtfa-ink);text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.gd-detail-runs{margin-top:11px;padding-top:10px;border-top:1px dashed var(--gtfa-line);display:grid;gap:6px}
.gd-detail-runs-head{font-size:11px;font-weight:600;color:var(--gtfa-muted)}
.gd-detail-run-row{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:11px;padding:4px 8px;border-radius:7px;background:var(--gtfa-soft)}
.gd-detail-run-meta{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap;color:var(--gtfa-ink);font-weight:500}
.gd-detail-run-meta code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;color:var(--gtfa-muted);font-weight:400}
.gd-detail-run-cost{font-variant-numeric:tabular-nums;font-weight:650;color:var(--gtfa-ink);white-space:nowrap}
.gd-warnings{padding:12px 16px;border:1px solid var(--gtfa-line);border-radius:12px;margin:0;font-size:11.5px;color:var(--gtfa-muted);background:var(--gtfa-surface)}
.gd-warnings summary{cursor:pointer}
.gd-warnings p{margin-top:8px;overflow-wrap:anywhere}

/* Compact Related Queries Card */
.gd-related-card{padding:16px 16px 14px}
.gd-related-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 4px 10px}
.gd-related-head h3{padding:0;font-size:13.5px;font-weight:650}
.gd-related-tabs{display:inline-flex;padding:2px;gap:2px;border-radius:8px;background:var(--gtfa-soft)}
.gd-related-tabs button{border:0;background:transparent;padding:4px 10px;border-radius:6px;font-size:11.5px;font-weight:500;color:var(--gtfa-muted);transition:color .14s,background .14s}
.gd-related-tabs button[aria-selected=true]{background:var(--gtfa-surface);color:var(--gtfa-ink);font-weight:600;box-shadow:0 1px 2px rgba(15,23,42,.06)}
.gd-related-list{display:flex;flex-direction:column;gap:2px}
.gd-related-row{position:relative;display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:8px;font-size:12.5px;overflow:hidden;transition:background .12s}
.gd-related-row:hover{background:var(--gtfa-hover)}
.gd-related-bar{position:absolute;inset:0 auto 0 0;background:color-mix(in srgb,var(--gtfa-accent) 5.5%,transparent);pointer-events:none;border-radius:8px}
.gd-related-rank{position:relative;z-index:1;width:16px;font-size:11px;font-weight:500;color:var(--gtfa-quiet);text-align:center;font-variant-numeric:tabular-nums;flex:none}
.gd-related-term{position:relative;z-index:1;flex:1;min-width:0;border:0;background:none;padding:0;text-align:left;color:var(--gtfa-ink);font-weight:500;display:flex}
.gd-related-term>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gd-related-row:hover .gd-related-term:not(:disabled){color:var(--gtfa-accent)}
.gd-related-row>strong{position:relative;z-index:1;font-weight:600;color:var(--gtfa-muted);white-space:nowrap;font-variant-numeric:tabular-nums;font-size:12px}
.gd-related-row>strong.rising{color:var(--gtfa-green)}
.gd-related-add{
  position:relative;z-index:1;width:22px;height:22px;padding:0;border:0;border-radius:6px;
  background:transparent;color:var(--gtfa-quiet);display:inline-flex;align-items:center;justify-content:center;flex:none;
  opacity:.35;transition:opacity .12s,background .12s,color .12s;
}
.gd-related-row:hover .gd-related-add,.gd-related-add:focus-visible{opacity:1;color:var(--gtfa-muted)}
.gd-related-add:not(:disabled):hover{color:var(--gtfa-accent);background:var(--gtfa-accent-soft)}
.gd-related{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:0}
.gd-related .gd-card{padding-bottom:10px}
.gd-related p{display:flex;justify-content:space-between;gap:16px;padding:8px 20px;font-size:12px;border-top:1px solid var(--gtfa-soft)}

/* Error, Local Egress Alert & Empty */
.gd-error{
  padding:12px 16px;border-radius:12px;
  border:1px solid color-mix(in srgb,#dc2626 22%,var(--gtfa-line));
  background:color-mix(in srgb,#dc2626 6%,var(--gtfa-surface));
  color:var(--dsw-alias-state-error-primary,#c53d47);
  font-size:12.5px;line-height:1.55;margin:0;
  display:flex;align-items:center;justify-content:space-between;gap:14px;
}
.gd-workspace>.gd-error{margin-bottom:16px}
.gd-error-code{
  font-size:11.5px;color:var(--dsw-alias-state-error-primary,#c53d47);
  background:color-mix(in srgb,#dc2626 7%,var(--gtfa-surface));
  border:1px solid color-mix(in srgb,#dc2626 18%,var(--gtfa-line));
  padding:9px 11px;border-radius:8px;margin:10px 0 0;
}
.gd-local-alert{
  display:flex;align-items:center;justify-content:space-between;gap:16px;
  padding:13px 16px;border-radius:13px;
  border:1px solid color-mix(in srgb,#dc2626 24%,var(--gtfa-line));
  background:color-mix(in srgb,#dc2626 5%,var(--gtfa-surface));
  box-shadow:0 2px 8px rgba(220,38,38,.04);
}
.gd-local-alert-main{display:flex;align-items:center;gap:12px;min-width:0;flex:1}
.gd-local-alert-icon{
  width:32px;height:32px;border-radius:9px;flex:none;
  display:inline-flex;align-items:center;justify-content:center;
  background:color-mix(in srgb,#dc2626 12%,var(--gtfa-surface));
  color:var(--dsw-alias-state-error-primary,#dc2626);
}
.gd-local-alert-copy{min-width:0;flex:1}
.gd-local-alert-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.gd-local-alert-head h3{font-size:13.5px;font-weight:650;color:var(--gtfa-ink);padding:0}
.gd-local-alert-code{
  font-size:10.5px;font-weight:600;padding:1.5px 7px;border-radius:6px;
  background:color-mix(in srgb,#dc2626 11%,var(--gtfa-surface));
  color:var(--dsw-alias-state-error-primary,#c53d47);
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
}
.gd-local-alert-copy>p{font-size:12px;color:var(--gtfa-muted);line-height:1.5;margin-top:2px}
.gd-local-alert-cta{flex:none;height:34px;min-height:34px;max-height:34px;padding:0 14px;border-radius:8px;font-weight:600}
.gd-failed-empty{
  min-height:208px;display:flex;flex-direction:column;align-items:center;justify-content:center;
  gap:8px;padding:28px 24px 32px;text-align:center;border-top:1px solid var(--gtfa-line);
  background:color-mix(in srgb,var(--gtfa-soft) 35%,var(--gtfa-surface));
}
.gd-failed-empty-icon{
  width:40px;height:40px;border-radius:12px;margin-bottom:2px;
  display:inline-flex;align-items:center;justify-content:center;
  background:color-mix(in srgb,#dc2626 9%,var(--gtfa-surface));
  color:var(--dsw-alias-state-error-primary,#c53d47);
}
.gd-failed-empty h4{font-size:14px;font-weight:650;color:var(--gtfa-ink)}
.gd-failed-empty p{font-size:12.5px;color:var(--gtfa-muted);max-width:460px;line-height:1.6}
.gd-failed-terms{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:6px;margin-top:6px}
.gd-failed-terms span{
  display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;
  border:1px solid var(--gtfa-line);background:var(--gtfa-surface);font-size:11.5px;font-weight:500;color:var(--gtfa-ink);
}
.gd-failed-terms i{width:7px;height:7px;border-radius:2px;display:inline-block}
.gd-status-box{
  display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:10px 12px;border-radius:10px;margin-bottom:12px;
  background:color-mix(in srgb,#dc2626 6%,var(--gtfa-surface));
  border:1px solid color-mix(in srgb,#dc2626 18%,var(--gtfa-line));
  font-size:12px;color:var(--gtfa-muted);
}
.gd-empty{min-height:240px;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;color:var(--gtfa-quiet);padding:40px 20px;text-align:center}
.gd-empty h3{font-size:14.5px;padding:0;color:var(--gtfa-ink)}
.gd-empty p{font-size:12px;color:var(--gtfa-muted)}
.gd-empty-chips{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:7px;margin-top:8px;font-size:11.5px;color:var(--gtfa-muted)}
.gd-chip{
  border:1px solid var(--gtfa-line);background:var(--gtfa-soft);color:var(--gtfa-ink);
  font-size:12px;font-weight:500;padding:4px 11px;border-radius:999px;
  transition:border-color .14s,background .14s,color .14s;
}
.gd-chip:not(:disabled):hover{border-color:color-mix(in srgb,var(--gtfa-accent) 45%,var(--gtfa-line));background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}

/* Records Table */
.gd-record-tools{display:flex;align-items:center;gap:10px;margin-bottom:14px;flex-wrap:wrap}
.gd-record-tools>.gd-input{flex:1;min-width:180px;max-width:300px;height:40px;min-height:40px;max-height:40px}
.gd-record-tools>.gtfa-choice-field{width:136px}
.gd-record-tools>.gd-record-clear{margin-left:auto;display:flex;gap:8px}
.gd-records{overflow:hidden}
.gd-scroll{overflow-x:auto}
.gd-records table{width:100%;border-collapse:collapse;text-align:left}
.gd-records th{background:color-mix(in srgb,var(--gtfa-soft) 75%,transparent);font-weight:500;font-size:11px;color:var(--gtfa-muted);padding:11px 16px;white-space:nowrap}
.gd-records td{padding:12px 16px;border-top:1px solid var(--gtfa-line);font-size:12px;color:var(--gtfa-muted);white-space:nowrap}
.gd-record-row{cursor:pointer;transition:background .12s}
.gd-records tbody tr:hover{background:var(--gtfa-hover)}
.gd-records td>strong{display:block;max-width:280px;overflow:hidden;text-overflow:ellipsis;font-size:13px;font-weight:600;color:var(--gtfa-ink)}
.gd-records td>small{display:block;font-size:11px;color:var(--gtfa-quiet);margin-top:3px}
.gd-records .gd-button{height:30px;min-height:30px;max-height:30px;font-size:11.5px!important;padding:0 10px}
.gd-records.gd-queries-table td:first-child,.gd-records.gd-queries-table th:first-child{padding-right:0;width:36px}
.gd-num-col{text-align:right!important;font-variant-numeric:tabular-nums}
.gd-cost-cell{display:flex;flex-direction:column;align-items:flex-end;gap:2px}
.gd-cost-val{font-size:12.5px;font-weight:650;color:var(--gtfa-ink);font-variant-numeric:tabular-nums}
.gd-cost-val.muted{color:var(--gtfa-quiet);font-weight:500}
.gd-cost-cell>small{font-size:10.5px;color:var(--gtfa-quiet)}
.gd-run-title{display:flex;align-items:center;gap:7px;min-width:0;max-width:340px}
.gd-run-title>strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600;color:var(--gtfa-ink)}
.gd-purpose-pill{
  font-size:10.5px;font-weight:600;padding:1.5px 7px;border-radius:6px;white-space:nowrap;flex:none;
  background:var(--gtfa-soft);color:var(--gtfa-muted);
}
.gd-purpose-pill.query{background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}
.gd-purpose-pill.batch-round,.gd-purpose-pill.single-retry,.gd-purpose-pill.estimate{background:color-mix(in srgb,#7c3aed 10%,var(--gtfa-surface));color:#6d28d9}
.gd-run-sub{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px;font-size:11px;color:var(--gtfa-quiet)}
.gd-run-id-btn{
  display:inline-flex;align-items:center;gap:4px;border:1px solid var(--gtfa-line);border-radius:5px;
  background:var(--gtfa-soft);color:var(--gtfa-muted);padding:1px 6px;
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;line-height:1.4;
  transition:border-color .12s,color .12s,background .12s;
}
.gd-run-id-btn:hover{border-color:color-mix(in srgb,var(--gtfa-accent) 45%,var(--gtfa-line));color:var(--gtfa-accent);background:var(--gtfa-accent-soft)}
.gd-muted-action{font-size:11px;color:var(--gtfa-quiet);padding:0 6px}
.gd-badges{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}
.gd-records .gd-badges{margin-top:6px}
.gd-badge{font-size:10.5px;font-weight:550;border-radius:6px;padding:2px 7px;white-space:nowrap;background:var(--gtfa-soft);color:var(--gtfa-muted)}
.gd-badge.ok{background:var(--gtfa-green-soft);color:var(--gtfa-green)}
.gd-badge.warn{background:var(--gtfa-warn-soft);color:var(--gtfa-warn)}
.gd-badge.blocked,.gd-badge.error{background:color-mix(in srgb,#dc2626 10%,var(--gtfa-surface));color:var(--dsw-alias-state-error-primary,#c53d47)}
.gd-badge.cache{background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}
.gd-badge.vol{background:var(--gtfa-accent-soft);color:var(--gtfa-accent);font-variant-numeric:tabular-nums}
.gd-table-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 16px;border-top:1px solid var(--gtfa-line);color:var(--gtfa-quiet);font-size:11.5px;background:color-mix(in srgb,var(--gtfa-soft) 50%,transparent)}
.gd-table-footer .gd-button{height:32px;min-height:32px;max-height:32px}
.gd-footer{display:flex;justify-content:space-between;align-items:center;gap:14px;font-size:11px;color:var(--gtfa-quiet);padding-top:18px}
.gd-footer-ver{display:inline-flex;align-items:center;gap:6px;border:0;background:none;padding:2px 6px;border-radius:6px;font:inherit;color:var(--gtfa-muted);cursor:pointer}
.gd-footer-ver:hover{background:var(--gtfa-hover);color:var(--gtfa-ink)}
.gd-footer-dot{width:6px;height:6px;border-radius:50%;background:var(--gtfa-accent);flex:none}
.gd-footer-dot.warn{background:var(--gtfa-warn)}
.gd-footer-tag{color:var(--gtfa-accent);font-weight:550}
.gd-footer-tag.warn{color:var(--gtfa-warn)}
.gd-muted{color:var(--gtfa-muted)}

/* Confirm Dialog */
.gd-dialog{border:1px solid var(--gtfa-line);border-radius:16px;background:var(--gtfa-surface);color:var(--gtfa-ink);padding:24px;max-width:400px;width:calc(100% - 32px);box-shadow:0 20px 55px rgba(15,23,42,.22)}
.gd-dialog::backdrop{background:rgba(15,23,42,.38);backdrop-filter:blur(2px)}
.gd-dialog>div>svg{color:#dc2626;margin-bottom:12px}
.gd-dialog h2{font-size:17px;font-weight:650}
.gd-dialog p{font-size:12.5px;color:var(--gtfa-muted);margin-top:10px;line-height:1.65}
.gd-dialog .gd-clear-count{font-size:26px;font-weight:700;color:var(--gtfa-ink);font-variant-numeric:tabular-nums}
.gd-dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:20px}
.gd-dialog-actions>.gd-button:last-child{color:#fff;background:#dc2626;border-color:#dc2626}

/* Trending Now Monitor */
.gd-tm-wrap{display:flex;flex-direction:column;gap:14px}
.gd-tm-rules{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px}
.gd-tm-rule{
  text-align:left;padding:12px 14px;border-radius:12px;border:1px solid var(--gtfa-line);
  background:var(--gtfa-surface);display:flex;flex-direction:column;gap:5px;cursor:pointer;
  transition:border-color .14s,box-shadow .14s,background .14s;
}
.gd-tm-rule:hover{border-color:color-mix(in srgb,var(--gtfa-accent) 45%,var(--gtfa-line))}
.gd-tm-rule.active{border-color:var(--gtfa-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--gtfa-accent) 12%,transparent)}
.gd-tm-rule-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.gd-tm-rule-top>strong{font-size:13px;font-weight:650;color:var(--gtfa-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gd-tm-pill{font-size:10.5px;font-weight:600;padding:1.5px 7px;border-radius:999px;background:var(--gtfa-soft);color:var(--gtfa-muted);white-space:nowrap;flex:none}
.gd-tm-pill.accent{background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}
.gd-tm-rule-meta{font-size:11.5px;color:var(--gtfa-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gd-tm-rule-foot{display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--gtfa-quiet);margin-top:2px}
.gd-tm-auto{display:inline-flex;align-items:center;gap:5px}
.gd-tm-auto.on{color:var(--gtfa-green);font-weight:550}
.gd-tm-auto.on>i{width:6px;height:6px;border-radius:50%;background:var(--gtfa-green);display:inline-block}
.gd-tm-add{
  border:1.5px dashed var(--gtfa-line);border-radius:12px;background:transparent;color:var(--gtfa-muted);
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;min-height:78px;
  font-size:12px;font-weight:550;cursor:pointer;transition:border-color .14s,color .14s,background .14s;
}
.gd-tm-add:hover{border-color:var(--gtfa-accent);color:var(--gtfa-accent);background:var(--gtfa-accent-soft)}
.gd-tm-editor{padding:16px 18px;display:flex;flex-direction:column;gap:12px}
.gd-tm-editor-head{display:flex;align-items:center;justify-content:space-between}
.gd-tm-editor-head h3{font-size:14px;font-weight:650;padding:0}
.gd-tm-editor-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.gd-tm-editor-grid.two{grid-template-columns:1fr 1fr}
.gd-tm-field{display:flex;flex-direction:column;gap:5px;font-size:11.5px;color:var(--gtfa-muted)}
.gd-tm-field .gd-input{height:34px;min-height:34px;max-height:34px;font-size:12.5px}
.gd-tm-chip-row{display:flex;flex-wrap:wrap;gap:6px}
.gd-tm-sel-chip{
  border:1px solid var(--gtfa-line);background:var(--gtfa-soft);color:var(--gtfa-muted);
  font-size:11.5px;padding:3px 9px;border-radius:999px;cursor:pointer;transition:all .12s;
}
.gd-tm-sel-chip.on{border-color:var(--gtfa-accent);background:var(--gtfa-accent-soft);color:var(--gtfa-accent);font-weight:600}
.gd-tm-editor-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-top:6px;border-top:1px solid var(--gtfa-line)}
.gd-tm-inline-check{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--gtfa-muted);cursor:pointer}
.gd-tm-toolbar{
  display:flex;align-items:center;gap:8px;flex-wrap:wrap;
  padding:8px 10px;border-radius:12px;border:1px solid var(--gtfa-line);background:var(--gtfa-surface);
}
.gd-tm-select{
  height:34px;padding:0 10px;border-radius:8px;border:1px solid var(--gtfa-line);
  background:var(--gtfa-soft);color:var(--gtfa-ink);font-size:12px;font-weight:500;
}
.gd-tm-search{flex:1;min-width:170px;height:34px!important;min-height:34px!important;max-height:34px!important;font-size:12.5px}
.gd-tm-diff-btn{
  height:34px;padding:0 11px;border-radius:8px;border:1px solid var(--gtfa-line);
  background:var(--gtfa-soft);color:var(--gtfa-muted);font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap;
}
.gd-tm-diff-btn.on{border-color:var(--gtfa-accent);background:var(--gtfa-accent-soft);color:var(--gtfa-accent);font-weight:650}
.gd-tm-grid{display:grid;grid-template-columns:minmax(0,1fr) 310px;gap:14px;align-items:start}
.gd-tm-feed{overflow:hidden}
.gd-tm-feed-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 18px 12px;border-bottom:1px solid var(--gtfa-line);flex-wrap:wrap}
.gd-tm-feed-title{display:flex;align-items:center;gap:8px}
.gd-tm-feed-title h3{font-size:14.5px;font-weight:700;padding:0}
.gd-tm-feed-sub{font-size:11.5px;color:var(--gtfa-muted);margin-top:3px}
.gd-tm-diff-pills{display:flex;align-items:center;gap:6px}
.gd-tm-chip-new{font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}
.gd-tm-chip-surge{font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--gtfa-warn-soft);color:var(--gtfa-warn)}
.gd-tm-list{display:flex;flex-direction:column}
.gd-tm-row{
  display:grid;grid-template-columns:30px minmax(0,1fr) 114px auto;gap:12px;align-items:center;
  padding:12px 18px;border-bottom:1px solid var(--gtfa-line);
}
.gd-tm-row:last-child{border-bottom:none}
.gd-tm-row.is-new{background:linear-gradient(90deg,color-mix(in srgb,var(--gtfa-accent) 5%,transparent) 0%,transparent 55%)}
.gd-tm-rank{
  width:26px;height:26px;border-radius:7px;background:var(--gtfa-soft);color:var(--gtfa-muted);
  font-size:12px;font-weight:700;display:grid;place-items:center;font-variant-numeric:tabular-nums;
}
.gd-tm-rank.top{background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}
.gd-tm-item-main{display:flex;flex-direction:column;gap:4px;min-width:0}
.gd-tm-item-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.gd-tm-item-head>strong{font-size:13.5px;font-weight:650;color:var(--gtfa-ink)}
.gd-tm-tag-new{font-size:10px;font-weight:700;padding:1px 6px;border-radius:5px;background:var(--gtfa-accent);color:#fff}
.gd-tm-tag-surge{font-size:10px;font-weight:700;padding:1px 6px;border-radius:5px;background:var(--gtfa-warn-soft);color:var(--gtfa-warn)}
.gd-tm-cat{font-size:10.5px;padding:1px 6px;border-radius:4px;background:var(--gtfa-soft);color:var(--gtfa-muted)}
.gd-tm-item-meta{font-size:11px;color:var(--gtfa-muted);display:flex;gap:6px;flex-wrap:wrap}
.gd-tm-related{display:flex;gap:5px;flex-wrap:wrap;margin-top:2px}
.gd-tm-rchip{
  font-size:11px;color:var(--gtfa-muted);background:var(--gtfa-soft);border:1px solid var(--gtfa-line);
  border-radius:6px;padding:1px 7px;cursor:pointer;transition:border-color .12s,color .12s;
}
.gd-tm-rchip:hover{border-color:var(--gtfa-accent);color:var(--gtfa-accent)}
.gd-tm-vol{text-align:right;display:flex;flex-direction:column;align-items:flex-end;gap:1px;font-variant-numeric:tabular-nums}
.gd-tm-vol>strong{font-size:14px;font-weight:700;color:var(--gtfa-ink)}
.gd-tm-vol>.growth{font-size:11px;font-weight:600;color:var(--gtfa-green)}
.gd-tm-vol>.delta{font-size:10.5px;font-weight:600;color:var(--gtfa-warn)}
.gd-tm-drill{border-color:color-mix(in srgb,var(--gtfa-accent) 35%,var(--gtfa-line))!important;background:var(--gtfa-accent-soft)!important;color:var(--gtfa-accent)!important;font-weight:600}
.gd-tm-side{display:flex;flex-direction:column;gap:14px}
.gd-tm-side-card{padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.gd-tm-side-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.gd-tm-side-head h4{font-size:13.5px;font-weight:650;color:var(--gtfa-ink)}
.gd-tm-side-head small{font-size:11px;color:var(--gtfa-quiet)}
.gd-tm-link{border:0;background:none;color:var(--gtfa-accent);font-size:12px;font-weight:600;cursor:pointer;padding:0}
.gd-tm-kv{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--gtfa-muted)}
.gd-tm-kv strong.free{color:var(--gtfa-green);font-weight:650}
.gd-tm-mini-select{height:28px;padding:0 8px;border-radius:7px;border:1px solid var(--gtfa-line);background:var(--gtfa-soft);color:var(--gtfa-ink);font-size:12px}
.gd-tm-cost-box{padding:10px 12px;border-radius:9px;background:var(--gtfa-soft);display:flex;flex-direction:column;gap:4px}
.gd-tm-cost-row{display:flex;align-items:baseline;justify-content:space-between;font-size:12px;color:var(--gtfa-muted)}
.gd-tm-cost-row strong{font-size:14.5px;color:var(--gtfa-accent);font-weight:700}
.gd-tm-cost-box small{font-size:11px;color:var(--gtfa-quiet);line-height:1.45}
.gd-tm-paused{font-size:11.5px;color:var(--gtfa-warn);background:var(--gtfa-warn-soft);padding:8px 10px;border-radius:8px}
.gd-tm-empty-side{font-size:12px;color:var(--gtfa-muted);line-height:1.55}
.gd-tm-timeline{display:flex;flex-direction:column;gap:6px}
.gd-tm-tl-item{
  display:flex;align-items:flex-start;gap:9px;width:100%;text-align:left;border:0;background:transparent;
  padding:6px 7px;border-radius:8px;cursor:pointer;transition:background .12s;
}
.gd-tm-tl-item:hover{background:var(--gtfa-hover)}
.gd-tm-tl-item>i{width:7px;height:7px;border-radius:50%;margin-top:5px;flex:none}
.gd-tm-tl-item>i.new{background:var(--gtfa-accent)}
.gd-tm-tl-item>i.surge{background:var(--gtfa-warn)}
.gd-tm-tl-item>div{flex:1;min-width:0}
.gd-tm-tl-top{display:flex;justify-content:space-between;gap:6px;font-size:12px}
.gd-tm-tl-top strong{color:var(--gtfa-ink);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gd-tm-tl-top span{font-size:10.5px;color:var(--gtfa-quiet);flex:none}
.gd-tm-tl-item small{font-size:11px;color:var(--gtfa-muted);display:block;margin-top:1px}
.gd-tab-dot{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;padding:0 5px;border-radius:999px;background:var(--gtfa-accent);color:#fff;font-size:10px;font-weight:700;margin-left:5px}

/* Zero-Config AI New-Term Radar */
.gd-rd-wrap{display:flex;flex-direction:column;gap:14px}
.gd-rd-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.gd-rd-title{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.gd-rd-title h2{font-size:18px;font-weight:750;letter-spacing:-0.02em;color:var(--gtfa-ink)}
.gd-rd-free{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:600;padding:2.5px 9px;border-radius:999px;background:var(--gtfa-green-soft);color:var(--gtfa-green)}
.gd-rd-dot{width:6px;height:6px;border-radius:50%;background:var(--gtfa-green);display:inline-block}
.gd-rd-brief-head h4{display:inline-flex;align-items:center;gap:6px;font-size:13.5px;font-weight:700;color:var(--gtfa-ink)}
.gd-rd-sub{font-size:12px;color:var(--gtfa-muted)}
.gd-rd-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.gd-rd-time{font-size:11.5px;color:var(--gtfa-quiet)}
.gd-rd-ai-btn{border-color:color-mix(in srgb,#0d9488 38%,var(--gtfa-line))!important;background:color-mix(in srgb,#0d9488 10%,var(--gtfa-surface))!important;color:#0d9488!important;font-weight:650}
.gd-rd-aibar{
  display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:13px;
  border:1px solid var(--gtfa-line);background:var(--gtfa-surface);flex-wrap:wrap;
}
.gd-rd-spark{
  width:28px;height:28px;border-radius:8px;flex:none;display:grid;place-items:center;
  background:linear-gradient(135deg,#2563eb 0%,#0d9488 100%);color:#fff;font-size:13px;
}
.gd-rd-ai-input{
  flex:1;min-width:200px;border:0;background:transparent;color:var(--gtfa-ink);font-size:13px;outline:none;
}
.gd-rd-presets{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.gd-rd-chip{
  font-size:11.5px;font-weight:550;padding:4px 10px;border-radius:999px;cursor:pointer;
  border:1px solid var(--gtfa-line);background:var(--gtfa-soft);color:var(--gtfa-muted);
}
.gd-rd-chip.on{border-color:var(--gtfa-accent);background:var(--gtfa-accent-soft);color:var(--gtfa-accent);font-weight:650}
.gd-rd-sources{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.gd-rd-pill{
  height:30px;padding:0 11px;border-radius:999px;border:1px solid var(--gtfa-line);background:var(--gtfa-surface);
  color:var(--gtfa-muted);font-size:12px;font-weight:550;display:inline-flex;align-items:center;gap:5px;cursor:pointer;
}
.gd-rd-pill small{opacity:.72;font-variant-numeric:tabular-nums}
.gd-rd-pill.active{border-color:var(--gtfa-ink);background:var(--gtfa-ink);color:var(--gtfa-surface)}
.gd-rd-pill.res{border-color:color-mix(in srgb,#0d9488 40%,var(--gtfa-line));color:#0d9488}
.gd-rd-pill.res.active{background:#0d9488;border-color:#0d9488;color:#fff}
.gd-rd-grid{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:14px;align-items:start}
.gd-rd-feed{overflow:hidden}
.gd-rd-list{display:flex;flex-direction:column}
.gd-rd-row{
  display:grid;grid-template-columns:36px minmax(0,1fr) auto;gap:12px;align-items:center;
  padding:14px 16px;border-bottom:1px solid var(--gtfa-line);
}
.gd-rd-row:last-child{border-bottom:none}
.gd-rd-row.hot{background:linear-gradient(90deg,color-mix(in srgb,#0d9488 6%,transparent) 0%,transparent 52%)}
.gd-rd-score{
  width:34px;height:34px;border-radius:10px;background:var(--gtfa-soft);color:var(--gtfa-muted);
  display:flex;flex-direction:column;align-items:center;justify-content:center;line-height:1.05;
}
.gd-rd-score>strong{font-size:13px;font-weight:800}
.gd-rd-score>small{font-size:9px;font-weight:600;opacity:.85}
.gd-rd-score.hot{background:color-mix(in srgb,#0d9488 12%,var(--gtfa-surface));color:#0d9488;border:1px solid color-mix(in srgb,#0d9488 32%,var(--gtfa-line))}
.gd-rd-main{display:flex;flex-direction:column;gap:4px;min-width:0}
.gd-rd-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.gd-rd-name{font-size:14px;font-weight:700;color:var(--gtfa-ink);text-decoration:none}
a.gd-rd-name:hover{color:var(--gtfa-accent);text-decoration:underline}
.gd-rd-tag-res{font-size:10.5px;font-weight:700;padding:1.5px 8px;border-radius:999px;background:#0d9488;color:#fff}
.gd-rd-tag-new{font-size:10px;font-weight:700;padding:1.5px 6px;border-radius:5px;background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}
.gd-rd-tag-com{font-size:10.5px;font-weight:650;padding:1.5px 7px;border-radius:5px;background:var(--gtfa-green-soft);color:var(--gtfa-green)}
.gd-rd-desc{font-size:12px;color:var(--gtfa-muted);line-height:1.48;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.gd-rd-sigs{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:2px}
.gd-rd-sig{font-size:10.5px;font-weight:600;padding:2px 7px;border-radius:6px;background:var(--gtfa-soft);color:var(--gtfa-ink)}
.gd-rd-sig.huggingface{background:color-mix(in srgb,#eab308 14%,var(--gtfa-surface));color:#a16207}
.gd-rd-sig.hn{background:color-mix(in srgb,#f97316 14%,var(--gtfa-surface));color:#c2410c}
.gd-rd-sig.google{background:var(--gtfa-accent-soft);color:var(--gtfa-accent)}
.gd-rd-row-actions{display:flex;align-items:center;gap:6px;flex:none}
.gd-rd-item-ai{color:#0d9488!important;border-color:color-mix(in srgb,#0d9488 32%,var(--gtfa-line))!important}
.gd-rd-side{display:flex;flex-direction:column;gap:12px}
.gd-rd-brief{padding:15px 16px;display:flex;flex-direction:column;gap:11px}
.gd-rd-brief-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.gd-rd-brief-head h4{font-size:13.5px;font-weight:700;color:var(--gtfa-ink)}
.gd-rd-brief-empty{display:flex;flex-direction:column;gap:10px;font-size:12px;color:var(--gtfa-muted);line-height:1.55}
.gd-rd-brief-headline{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;font-size:13px;color:var(--gtfa-ink)}
.gd-rd-brief-items{display:flex;flex-direction:column;gap:8px}
.gd-rd-brief-item{padding:9px 11px;border-radius:9px;background:var(--gtfa-soft);display:flex;flex-direction:column;gap:3px}
.gd-rd-brief-item strong{font-size:12.5px;color:var(--gtfa-ink)}
.gd-rd-brief-item p{font-size:11.5px;color:var(--gtfa-muted);line-height:1.45}
.gd-rd-brief-item small{font-size:11px;color:#0d9488;font-weight:600}
.gd-rd-note{padding:11px 14px;display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:var(--gtfa-muted)}
.gd-rd-hero-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.gd-rd-hero{padding:18px 20px;display:flex;flex-direction:column;gap:8px;transition:border-color .14s,box-shadow .14s}
.gd-rd-hero.primary{border-color:color-mix(in srgb,#0d9488 45%,var(--gtfa-line));background:linear-gradient(155deg,color-mix(in srgb,#0d9488 6%,var(--gtfa-surface)) 0%,var(--gtfa-surface) 60%)}
.gd-rd-hero-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.gd-rd-hero-rank{font-size:12px;font-weight:800;color:var(--gtfa-quiet);font-variant-numeric:tabular-nums}
.gd-rd-hero.primary .gd-rd-hero-rank{color:#0d9488}
.gd-rd-hero-badges{display:flex;align-items:center;gap:6px}
.gd-rd-hero-name{font-size:20px;font-weight:800;letter-spacing:-0.02em;color:var(--gtfa-ink);line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gd-rd-hero-name a{color:inherit;text-decoration:none}
.gd-rd-hero-name a:hover{color:var(--gtfa-accent)}
.gd-rd-hero-metric{font-size:12.5px;font-weight:650;color:#0d9488;font-variant-numeric:tabular-nums}
.gd-rd-hero-desc{font-size:12px;color:var(--gtfa-muted);line-height:1.5;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;min-height:36px}
.gd-rd-hero-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px;padding-top:10px;border-top:1px solid var(--gtfa-line)}
.gd-rd-ai-drawer{padding:16px 18px;display:flex;flex-direction:column;gap:12px;border-color:color-mix(in srgb,#0d9488 35%,var(--gtfa-line))}
.gd-rd-drawer-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.gd-rd-drawer-title{display:flex;align-items:center;gap:8px;font-size:13.5px;color:var(--gtfa-ink)}
.gd-rd-drawer-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.gd-rd-stream{overflow:hidden}
.gd-rd-stream-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-bottom:1px solid var(--gtfa-line);flex-wrap:wrap}
.gd-rd-tab{border:0;background:transparent;padding:5px 10px;border-radius:7px;font-size:12px;font-weight:550;color:var(--gtfa-muted);cursor:pointer;display:inline-flex;align-items:center;gap:5px}
.gd-rd-tab:hover{color:var(--gtfa-ink);background:var(--gtfa-hover)}
.gd-rd-tab.active{background:var(--gtfa-soft);color:var(--gtfa-ink);font-weight:650}
.gd-rd-tab small{font-size:11px;color:var(--gtfa-quiet);font-variant-numeric:tabular-nums}
.gd-rd-mini-search{width:190px;height:30px!important;min-height:30px!important;max-height:30px!important;font-size:12px}
.gd-rd-compact-list{display:flex;flex-direction:column}
.gd-rd-compact-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 16px;border-bottom:1px solid var(--gtfa-line);transition:background .12s}
.gd-rd-compact-row:last-child{border-bottom:none}
.gd-rd-compact-row:hover{background:var(--gtfa-hover)}
.gd-rd-compact-left{display:flex;align-items:center;gap:9px;min-width:0;flex:1;flex-wrap:wrap}
.gd-rd-compact-name{font-size:13.5px;font-weight:650;color:var(--gtfa-ink);text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:340px}
a.gd-rd-compact-name:hover{color:var(--gtfa-accent)}
.gd-rd-compact-sig{font-size:11.5px;color:var(--gtfa-muted);white-space:nowrap}
.gd-rd-empty-row{padding:24px;text-align:center;font-size:12.5px;color:var(--gtfa-muted)}
.gd-rd-more{padding:10px 16px;text-align:center;border-top:1px solid var(--gtfa-line);background:color-mix(in srgb,var(--gtfa-soft) 45%,transparent)}
.gd-rd-tag-age{font-size:10.5px;font-weight:600;padding:1.5px 7px;border-radius:5px;background:var(--gtfa-soft);color:var(--gtfa-muted);font-variant-numeric:tabular-nums}
.gd-rd-burst{width:26px;height:22px;border-radius:6px;background:var(--gtfa-soft);color:var(--gtfa-muted);font-size:11px;font-weight:750;display:inline-grid;place-items:center;font-variant-numeric:tabular-nums;flex:none}
.gd-rd-burst.hi{background:color-mix(in srgb,#0d9488 12%,var(--gtfa-surface));color:#0d9488}
.gd-rd-compact-vel{font-size:12px;font-weight:650;color:#0d9488;font-variant-numeric:tabular-nums;white-space:nowrap}
.gd-rd-pool-add{display:flex;align-items:center;gap:8px;flex:1;max-width:380px}
.gd-rd-pool-input{flex:1;height:32px!important;min-height:32px!important;max-height:32px!important;font-size:12.5px}
.gd-rd-pool-hint{font-size:11.5px;color:var(--gtfa-quiet)}
.gd-rd-day-pill{font-size:10.5px;font-weight:750;padding:1.5px 6px;border-radius:5px;background:var(--gtfa-soft);color:var(--gtfa-ink);font-variant-numeric:tabular-nums}
.gd-rd-status{font-size:10.5px;font-weight:650;padding:1.5px 7px;border-radius:999px;background:var(--gtfa-soft);color:var(--gtfa-muted)}
.gd-rd-status.rising{background:var(--gtfa-green-soft);color:var(--gtfa-green)}
.gd-rd-status.cooling{background:var(--gtfa-warn-soft);color:var(--gtfa-warn)}
@container gd (max-width:960px){
  .gd-rd-hero-grid{grid-template-columns:1fr}
}
@container gd (max-width:1060px){
  .gd-rd-grid{grid-template-columns:1fr}
}
@container gd (max-width:680px){
  .gd-rd-row{grid-template-columns:32px minmax(0,1fr)}
  .gd-rd-row-actions{grid-column:2}
}
@container gd (max-width:1060px){
  .gd-tm-grid{grid-template-columns:1fr}
  .gd-tm-editor-grid{grid-template-columns:1fr 1fr}
}
@container gd (max-width:680px){
  .gd-tm-row{grid-template-columns:26px minmax(0,1fr);gap:8px}
  .gd-tm-vol{align-items:flex-start;text-align:left;grid-column:2}
  .gd-tm-drill{grid-column:2;justify-self:start}
  .gd-tm-editor-grid,.gd-tm-editor-grid.two{grid-template-columns:1fr}
}

@media(prefers-color-scheme:dark){
  .gd-purpose-pill.batch-round,.gd-purpose-pill.single-retry,.gd-purpose-pill.estimate{background:color-mix(in srgb,#8b5cf6 18%,var(--gtfa-surface));color:#c4b5fd}
  .gd-local-alert-icon,.gd-local-alert-code,.gd-error,.gd-error-code,.gd-badge.blocked,.gd-badge.error{color:var(--dsw-alias-state-error-primary,#f87171)}
}
@container gd (max-width:1060px){
  .gd-workspace{padding:18px 20px 24px}
  .gd-result-grid,.gd-loading-grid{grid-template-columns:1fr}
}
@container gd (max-width:780px){
  .gd-topbar{padding:0 14px;grid-template-columns:auto 1fr auto;gap:10px}
  .gd-route-pill{display:none}
  .gd-workspace{padding:14px 14px 22px}
  .gd-command-bar{grid-template-columns:1fr 1fr;gap:6px;padding:8px}
  .gd-cmd-input-wrap{grid-column:1/-1;padding:0 6px}
  .gd-cmd-sep{display:none}
  .gd-command-bar .gtfa-choice-field.compact .gtfa-choice-control{background:var(--gtfa-soft)}
  .gd-command-bar .gd-button.primary{grid-column:1/-1;margin-left:0}
  .gd-summary-sep{display:none}
  .gd-record-tools>.gd-input{max-width:none;flex-basis:100%}
  .gd-record-tools>.gd-record-clear{margin-left:0;width:100%}
  .gd-record-tools>.gd-record-clear>.gd-button{flex:1}
  .gd-local-alert{flex-direction:column;align-items:stretch;gap:14px;padding:15px 16px}
  .gd-local-alert-cta{width:100%}
}
@container gd (max-width:520px){
  .gd-brand h1{display:none}
  .gd-related{grid-template-columns:1fr}
  .gd-result-head{flex-wrap:wrap;padding:14px 16px 8px}
  .gd-result-stats th,.gd-result-stats td{padding:10px 14px;font-size:11px}
}
`;
