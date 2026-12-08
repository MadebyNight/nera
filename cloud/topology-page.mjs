import { deviceStyles, renderDevicesView } from './nodes-page.mjs';
import { layoutTaskNodes } from './topology-layout.mjs';
import { routeTaskEdges } from './topology-routing.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './db.mjs';

function readAppleHigCss() {
  try {
    return fs.readFileSync(path.join(REPO_ROOT, 'tools', 'apple-hig.css'), 'utf8');
  } catch {
    return '';
  }
}

const ICONS = {
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  webhook: '<path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2"/><path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06"/><path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8"/>',
  sparkles: '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"/>',
  split: '<path d="M16 3h5v5M8 3H3v5M12 22v-8.3a4 4 0 0 0-1.17-2.83L3 3M15 9l6-6"/>',
  database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5M3 12a9 3 0 0 0 18 0"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8Z"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  cpu: '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  laptop: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 20h20"/>',
  inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"/>',
  gitpr: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7M6 9v12"/>'
};

const TOPOLOGY_COLUMNS = [
  {
    layer: 'ingress',
    label: '1. 接入 Ingress',
    nodes: [
      { id: 'mcp-ingress', title: 'Web MCP', icon: 'globe', init: '待命', tip: 'ChatGPT / Gemini Streamable HTTP /mcp 与虚拟邮箱接入' },
      { id: 'github-webhook', title: 'GitHub 事件池', icon: 'webhook', init: '待命', tip: 'MadebyNight/nera-tasks Issue 触发' }
    ]
  },
  {
    layer: 'core',
    label: '2. 核心不变层 Core',
    nodes: [
      { id: 'persona', title: '人设库', icon: 'sparkles', init: '未激活', tip: 'NERA-SOUL · 对话、轻任务与执行监督' },
      { id: 'scheduler', title: '调度层', icon: 'split', init: '待机', tip: '优先级 / 并发 / 闲置窗口路由决策' },
      { id: 'skills', title: '特别能力', icon: 'wrench', init: '未激活', tip: '.agents/skills 与仓库规范注入' },
      { id: 'cron', title: '定时守护', icon: 'clock', init: '守护中', tip: 'Watchdog 健康巡检、7天清理与自动回滚' },
      { id: 'memory', title: '验收流水', icon: 'database', init: '待机', tip: '任务交付时写入的验收记录' }
    ]
  },
  {
    layer: 'protocol',
    label: '3. 协议层 Protocol',
    nodes: [
      { id: 'cloud-light', title: '云端轻量协议', icon: 'zap', init: '待机', tip: 'cloud-light 单轮直出，不占用本地 Worker' },
      { id: 'passport-p', title: '单兵 Passport', icon: 'key', init: '待机', tip: 'claude-p 限时/限 Token 凭证与 WS 下发' },
      { id: 'passport-team', title: '团队 Passport', icon: 'users', init: '待机', tip: 'claude-team Agent Teams 多角色协同' }
    ]
  },
  {
    layer: 'gateway',
    label: '4. 模型网关 Gateway',
    nodes: [
      { id: 'group/nera-brain', title: 'Nera 大脑组', icon: 'cpu', init: '待机', tip: 'Magpie group/nera-brain 云端对话主力' },
      { id: 'group/coding-heavy', title: 'P0 强编码组', icon: 'cpu', init: '待机', tip: 'Magpie group/coding-heavy 复杂架构重构' },
      { id: 'group/coding-fast', title: 'P1 快编码组', icon: 'cpu', init: '待机', tip: 'Magpie group/coding-fast 日常开发修复' },
      { id: 'group/idle-bg', title: '闲时后台组', icon: 'cpu', init: '待机', tip: 'Magpie group/idle-bg 键鼠闲置低成本执行' }
    ]
  },
  {
    layer: 'execution',
    label: '5. 执行层 Execution',
    nodes: [
      { id: 'cloud-worker', title: '云端 Worker', icon: 'cloud', init: '待机', tip: '服务器本机直出完成' },
      { id: 'local-node', title: '执行设备', icon: 'laptop', init: '等待设备接入', tip: '根据任务实际分配的设备生成执行卡片' }
    ]
  },
  {
    layer: 'delivery',
    label: '6. 交付回执 Delivery',
    nodes: [
      { id: 'mailbox-inbox', title: '虚拟收件箱', icon: 'inbox', init: '待命', tip: '写回 Inbox 供 ChatGPT / Gemini MCP 读取' },
      { id: 'github-pr', title: 'GitHub 推送', icon: 'gitpr', init: '待命', tip: '推送分支、更新状态标签并回收 Worktree' }
    ]
  }
];

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderNodeCard(node, layerName) {
  const iconPaths = ICONS[node.icon] || ICONS.cpu;
  return `<div class="m-node" data-node="${escapeAttr(node.id)}" data-tip="${escapeAttr(node.tip)}">
            <span class="m-layer-tag" aria-hidden="true">${escapeAttr(layerName)}</span>
            <div class="m-head">
              <span class="m-icon" aria-hidden="true"><svg viewBox="0 0 24 24">${iconPaths}</svg></span>
              <span class="m-name">${escapeAttr(node.title)}</span>
              <span class="m-led"></span>
            </div>
            <div class="m-live" id="live-${escapeAttr(node.id)}">${escapeAttr(node.init)}</div>
          </div>`;
}

export function renderTopologyHtml({ activeTasks = [], recentTasks = [], nodes = [], layerStates = {}, recentEvents = [], longTasks = [], view = 'tasks' } = {}) {
  const devices = view === 'devices';
  const gateway = view === 'gateway';
  const tasks = !devices && !gateway;
  const higCss = readAppleHigCss();
  const initialData = JSON.stringify({
    active_tasks: activeTasks,
    recent_tasks: recentTasks,
    nodes,
    layer_states: layerStates,
    recent_events: recentEvents,
    long_tasks: longTasks
  }).replace(/<\//g, '<\\/');

  const colsHtml = TOPOLOGY_COLUMNS.map((col) => `        <div class="mesh-col col-${escapeAttr(col.layer || 'core')}" data-layer-name="${escapeAttr(col.label.split(' ')[1])}">
          <div class="col-label">${escapeAttr(col.label)}</div>
          <div class="col-nodes">
          ${col.nodes.map((node) => renderNodeCard(node, col.label.split(' ')[1])).join('\n          ')}
          </div>
        </div>`).join('\n\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Nera · 全链路网状拓扑监控台</title>
  <style>
${higCss}
    body.topo-body {
      margin: 0;
      min-height: 100dvh;
      background: var(--hig-bg);
      font-family: var(--hig-font);
      -webkit-font-smoothing: antialiased;
      color: var(--hig-text);
      padding: 14px 20px 24px;
      position: relative;
      overflow-x: hidden;
    }
    .topo-shell {
      position: relative;
      z-index: 1;
      max-width: 1460px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .glass-panel {
      border-radius: 20px;
      corner-shape: squircle;
      background: var(--hig-glass-bg);
      backdrop-filter: blur(28px) saturate(180%);
      -webkit-backdrop-filter: blur(28px) saturate(180%);
      border: 0.5px solid var(--hig-glass-border);
      box-shadow: var(--hig-shadow), inset 0 1px 0 var(--hig-glass-highlight);
      padding: 14px 18px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 11px; }
    .brand-mark {
      width: 34px; height: 34px; border-radius: 10px; corner-shape: squircle;
      background: var(--hig-accent-soft); border: 0.5px solid var(--hig-accent-border);
      display: grid; place-items: center;
    }
    .brand-mark svg { width: 18px; height: 18px; stroke: var(--hig-accent); fill: none; stroke-width: 1.8; }
    .brand-title { font-size: 16px; font-weight: 600; letter-spacing: -0.02em; margin: 0; }
    .brand-sub {
      display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      font-size: 11.5px; color: var(--hig-text-secondary); margin: 2px 0 0;
    }
    .control-status {
      display: inline-flex; align-items: center; gap: 5px;
      font-size: 11px; font-weight: 600; color: #28cd41;
    }
    .control-dot {
      width: 6px; height: 6px; border-radius: 50%; background: currentColor;
      box-shadow: 0 0 6px rgba(40, 205, 65, 0.55);
      animation: pulse 1.8s ease-in-out infinite;
    }
    .brand-sub-sep { opacity: 0.45; }
    .monitor-nav {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 3px; border-radius: 999px;
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
      margin-left: 8px; margin-right: auto;
    }
    .status-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-left: auto; }
    .pill-badge {
      display: inline-flex; align-items: center; gap: 6px;
      font-size: 12px; font-weight: 500;
      padding: 4px 11px; border-radius: 999px;
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
      color: var(--hig-text-secondary); text-decoration: none;
    }
    a.pill-badge:hover { border-color: var(--hig-accent); }
    .pill-badge.is-cluster { background: rgba(88, 86, 214, 0.14); border-color: rgba(88, 86, 214, 0.38); color: #5856d6; font-weight: 600; }
    @media (prefers-color-scheme: dark) {
      .pill-badge.is-cluster { background: rgba(94, 92, 230, 0.22); border-color: rgba(135, 133, 255, 0.45); color: #a5a3ff; }
    }
    .pill-badge.is-live { background: rgba(52, 199, 89, 0.14); border-color: rgba(52, 199, 89, 0.3); color: #28cd41; }
    .pill-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .pill-badge.is-live .pill-dot { animation: pulse 1.8s ease-in-out infinite; }
    @keyframes pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(0.8); } }

    .task-strip {
      display: flex; flex-direction: column; gap: 8px;
    }
    .strip-label {
      font-size: 11.5px; font-weight: 700; letter-spacing: 0.04em;
      color: var(--hig-text-secondary);
      white-space: nowrap;
    }
    .strip-body {
      display: flex; align-items: center; gap: 9px; flex-wrap: wrap;
    }
    .strip-divider {
      width: 1px; height: 20px; background: var(--hig-control-border); flex: none;
    }
    .strip-tasks {
      display: flex; align-items: center; gap: 7px; flex-wrap: wrap; flex: 1; min-width: 0;
    }
    .pill-seq {
      font-size: 10.5px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      opacity: 0.65; flex: none;
    }
    .mode-reset-btn {
      display: inline-flex; align-items: center; gap: 6px;
      font: inherit; font-size: 12px; font-weight: 600;
      padding: 5px 13px; border-radius: 10px;
      border: 1px solid var(--hig-control-border);
      background: var(--hig-control-bg); color: var(--hig-text);
      cursor: pointer; white-space: nowrap;
      transition: all 0.15s ease;
    }
    .mode-reset-btn:hover { border-color: var(--hig-accent); color: var(--hig-accent); }
    .mode-reset-btn.is-selected {
      background: var(--hig-accent); border-color: var(--hig-accent); color: #fff;
      box-shadow: 0 4px 14px rgba(0, 122, 255, 0.28);
    }
    .legend-row {
      display: inline-flex; align-items: center; gap: 10px;
      font-size: 11.5px; color: var(--hig-text-secondary);
      padding: 4px 10px; border-radius: 999px;
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
    }
    .legend-item { display: inline-flex; align-items: center; gap: 5px; }
    .task-pill {
      display: inline-flex; align-items: center; gap: 6px;
      font: inherit; font-size: 12px; font-weight: 500;
      padding: 5px 12px; border-radius: 999px;
      border: 0.5px solid var(--hig-control-border);
      background: var(--hig-control-bg); color: var(--hig-text);
      cursor: pointer; max-width: 260px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      transition: all 0.15s ease;
    }
    .task-pill:hover { border-color: var(--hig-accent); background: var(--hig-accent-soft); }
    .task-pill.is-selected { background: var(--hig-accent); border-color: var(--hig-accent); color: #fff; box-shadow: 0 4px 14px rgba(0,122,255,0.28); }
    .t-dot { width: 7px; height: 7px; border-radius: 50%; background: #8e8e93; flex: none; }
    .t-dot.done { background: #34c759; }
    .t-dot.running, .t-dot.dispatched, .t-dot.accepting { background: #0a84ff; }
    .t-dot.failed { background: #ff3b30; }
    .task-pill.is-selected .t-dot { background: #fff; }

    /* Mesh canvas: zero inner scrollbars so it never fights page scroll */
    .mesh-wrap {
      position: relative;
      overflow: hidden;
    }
    .mesh-controls {
      position: absolute;
      right: 12px;
      bottom: 8px;
      z-index: 4;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .mesh-ctrl-btn {
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      padding: 3px 9px;
      border-radius: 999px;
      border: 0.5px solid var(--hig-control-border);
      background: rgba(120, 120, 128, 0.10);
      color: var(--hig-text-secondary);
      cursor: pointer;
      opacity: 0.78;
      transition: opacity 0.15s ease, border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
    }
    .mesh-ctrl-btn[hidden] { display: none; }
    .mesh-ctrl-btn:hover {
      opacity: 1;
      border-color: var(--hig-accent);
      color: var(--hig-accent);
      background: var(--hig-accent-soft);
    }
    .mesh-svg {
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 1;
      transition: opacity 0.18s ease;
    }
    .mesh-wrap[data-view-transition="enter"] > .mesh-svg,
    .mesh-wrap[data-view-transition="leave"] > .mesh-svg { opacity: 0; }
    .mesh-wrap[data-view-transition] .m-node,
    .mesh-wrap[data-view-transition] .mesh-col { transition: none !important; }
    .mesh-view-ghosts { position: absolute; inset: 0; z-index: 3; pointer-events: none; }
    .mesh-view-ghost { position: absolute; pointer-events: none; }
    .mesh-edge {
      fill: none;
      stroke: var(--hig-control-border);
      stroke-width: 1.25;
      opacity: 0.26;
      stroke-linecap: round;
      stroke-linejoin: round;
      transition: stroke 0.18s ease, opacity 0.18s ease, stroke-width 0.18s ease;
    }
    .mesh-edge.is-bus-idle { opacity: 0.13; stroke-dasharray: 3 4; }
    .mesh-edge.is-dimmed { opacity: 0.10; }
    .mesh-edge.is-visited {
      stroke: #34c759;
      opacity: 0.55;
    }
    .mesh-edge.is-active {
      stroke: var(--hig-accent);
      stroke-width: 2.6;
      opacity: 1;
      stroke-dasharray: 6 5;
    }
    .mesh-wrap:not([data-task-layout]) > .mesh-svg {
      animation: global-edge-flow 0.75s linear infinite;
    }
    .mesh-wrap:not([data-task-layout]) .mesh-edge.is-active {
      stroke-dashoffset: inherit;
    }
    /* Edges and their SVG arrowheads share the same colors on both themes. */
    .mesh-svg {
      --path-forward: #218343;
      --path-reverse: #a95100;
      --path-step: #0875d0;
      --path-reverse-step: #b25b06;
      --path-error: #c3272e;
      --path-muted: #657281;
    }
    .mesh-wrap[data-task-layout] > .mesh-svg {
      /* SVG geometry is rebuilt on refresh. Keep one CSS phase on the stable canvas,
         and let only currently flowing, evidenced paths inherit it. */
      --flow-dash: 8px;
      --flow-gap: 5px;
      animation: task-edge-flow 0.75s linear infinite;
    }
    body.replay-paused .mesh-wrap[data-task-layout] > .mesh-svg { animation-play-state: paused; }
    @media (prefers-color-scheme: dark) {
      .mesh-svg {
        --path-forward: #55d879; --path-reverse: #ffad45; --path-step: #50aeff;
        --path-reverse-step: #ffad45; --path-error: #ff6b67; --path-muted: #a1abba;
      }
    }
    .mesh-edge.is-task-path {
      stroke-width: 2.35;
      stroke: var(--path-forward);
      stroke-dashoffset: 0;
      opacity: 1;
      transition: none;
    }
    .mesh-edge.is-task-path.is-reverse {
      stroke: var(--path-reverse);
      stroke-dasharray: 7 3;
      opacity: 0.35;
    }
    .mesh-edge.is-task-path.is-upcoming, .mesh-edge.is-task-path.is-trail {
      stroke-width: 1.25;
      stroke: var(--path-muted);
      opacity: 0.18;
    }
    .mesh-edge.is-task-path.is-trail { opacity: 0.31; }
    .mesh-edge.is-task-path.is-current {
      stroke: var(--path-step);
      stroke-width: 3.4;
      opacity: 1;
      filter: drop-shadow(0 0 2px var(--path-step));
    }
    .mesh-edge.is-task-path.is-flowing {
      stroke-dasharray: var(--flow-dash) var(--flow-gap);
      stroke-dashoffset: inherit;
    }
    .mesh-edge.is-task-path.is-current.is-reverse {
      stroke: var(--path-reverse-step);
      filter: drop-shadow(0 0 2px var(--path-reverse-step));
    }
    .mesh-edge.is-task-path.is-error { stroke: var(--path-error); }
    .mesh-edge.is-task-path.is-current.is-error {
      stroke: var(--path-error);
      filter: drop-shadow(0 0 2px var(--path-error));
    }
    .mesh-wrap[data-task-layout] .mesh-cols { pointer-events: none; }
    .mesh-wrap[data-task-layout] .m-node:not(.is-hidden) { pointer-events: auto; }
    .mesh-svg .is-task-path, .mesh-svg .edge-hit { pointer-events: stroke; cursor: pointer; }
    .mesh-svg .edge-hit { fill: none; stroke: transparent; stroke-width: 14px; }
    .mesh-svg .edge-count { pointer-events: all; cursor: pointer; }
    .mesh-svg .is-edge-selected { stroke-width: 3.6px; }
    .mesh-svg .edge-hit:focus-visible { stroke: var(--hig-accent-soft); outline: none; }
    .mesh-svg .edge-hit[aria-disabled="true"] { cursor: default; }
    .edge-count.is-muted, .edge-count-leader.is-muted { opacity: 0.42; }
    .edge-count-leader { fill: none; stroke-width: 1.2; stroke-linecap: round; }
    .edge-badge-bg {
      fill: rgba(18, 22, 32, 0.72);
      stroke: rgba(255, 255, 255, 0.18);
      stroke-width: 0.9;
    }
    .edge-badge-txt {
      fill: rgba(229, 231, 235, 0.9);
      font-size: 9.5px;
      font-weight: 600;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      text-anchor: middle;
      dominant-baseline: central;
    }
    .mesh-svg .edge-count { opacity: 0.78; }
    .mesh-svg .edge-count:hover, .mesh-svg .edge-count.is-selected { opacity: 1; }
    @keyframes task-edge-flow {
      from { stroke-dashoffset: 0; }
      to { stroke-dashoffset: calc(0px - var(--flow-dash) - var(--flow-gap)); }
    }
    @keyframes global-edge-flow { from { stroke-dashoffset: 0; } to { stroke-dashoffset: -11; } }

    .mesh-cols {
      position: relative;
      z-index: 2;
      display: flex;
      justify-content: center;
      align-items: stretch;
      gap: 46px;
      min-height: 330px;
      padding: 18px 6px 64px;
    }
    @media (max-width: 980px) {
      .mesh-cols { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; min-height: 0; align-items: start; }
    }
    @media (max-width: 640px) {
      .mesh-cols { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    }
    .mesh-col {
      display: flex;
      flex-direction: column;
      flex: 1 1 0;
      max-width: 220px;
      min-width: 0;
      transition: flex 0.62s cubic-bezier(0.16, 1, 0.3, 1), max-width 0.62s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.36s cubic-bezier(0.16, 1, 0.3, 1), margin 0.62s cubic-bezier(0.16, 1, 0.3, 1);
    }
    .mesh-col.is-col-empty {
      flex: 0 0 0;
      max-width: 0;
      opacity: 0;
      margin: 0 -23px;
      overflow: hidden;
      pointer-events: none;
    }
    .col-label {
      flex: none;
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--hig-text-secondary);
      padding: 2px 2px 10px;
      text-align: center;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .col-nodes {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      justify-content: center;
      min-width: 0;
    }

    /* Unified 2-row compact topology node component */
    .m-node {
      position: relative;
      z-index: 2;
      border-radius: 15px;
      corner-shape: squircle;
      background: rgba(255, 255, 255, 0.92);
      border: 0.5px solid var(--hig-control-border);
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.12);
      padding: 10px 12px;
      margin: 5px 0;
      display: flex;
      flex-direction: column;
      gap: 5px;
      min-width: 0;
      overflow: visible;
      cursor: pointer;
      transition: transform 0.58s cubic-bezier(0.16, 1, 0.3, 1), max-height 0.58s cubic-bezier(0.16, 1, 0.3, 1), padding 0.58s cubic-bezier(0.16, 1, 0.3, 1), margin 0.58s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.32s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.25s ease, background 0.25s ease, box-shadow 0.25s ease;
    }
    .m-node.is-hidden {
      opacity: 0 !important;
      transform: scale(0.92);
      max-height: 0 !important;
      padding-top: 0 !important;
      padding-bottom: 0 !important;
      margin-top: 0 !important;
      margin-bottom: 0 !important;
      border-width: 0 !important;
      box-shadow: none !important;
      overflow: hidden;
      pointer-events: none;
    }
    .m-layer-tag { display: none; }
    .m-load { font-size: 10px; color: var(--hig-text-secondary); margin-top: 4px; }
    .m-node.is-node-focused {
      opacity: 1 !important;
      border-color: var(--hig-accent) !important;
      box-shadow: 0 0 0 3px var(--hig-accent-ring), 0 8px 22px rgba(0, 122, 255, 0.28) !important;
      transform: translateY(-2px);
    }
    .node-tooltip {
      position: fixed;
      z-index: 999;
      pointer-events: none;
      max-width: 300px;
      padding: 10px 12px;
      border-radius: 12px;
      background: rgba(24, 26, 32, 0.94);
      color: #f5f5f7;
      border: 0.5px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.28);
      backdrop-filter: blur(14px);
      font-size: 12px;
      line-height: 1.45;
    }
    .node-tooltip[hidden] { display: none; }
    .nt-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; font-weight: 600; }
    .nt-badge { font-size: 10.5px; padding: 1px 7px; border-radius: 999px; background: rgba(255,255,255,0.14); }
    .nt-badge.is-active { background: rgba(10, 132, 255, 0.35); color: #7cc0ff; }
    .nt-badge.is-visited { background: rgba(52, 199, 89, 0.3); color: #6ee78f; }
    .nt-badge.is-error { background: rgba(255, 59, 48, 0.35); color: #ff8a80; }
    .nt-live { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #a5b4fc; margin-bottom: 3px; }
    .nt-err { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #ff8a80; margin-bottom: 3px; word-break: break-word; }
    .nt-tip { font-size: 11px; color: rgba(245, 245, 247, 0.72); }
    @media (prefers-color-scheme: dark) {
      .m-node { background: rgba(24, 26, 34, 0.95); }
    }
    /* Architectural layer color accents */
    .col-ingress .col-label, .col-ingress .m-icon { color: #32ade6; }
    .col-ingress .m-node { border-color: rgba(50, 173, 230, 0.28); }
    .col-core .col-label, .col-core .m-icon { color: #8b88ff; }
    .col-core .m-node { border-color: rgba(139, 136, 255, 0.30); }
    .col-protocol .col-label, .col-protocol .m-icon { color: #ff9f0a; }
    .col-protocol .m-node { border-color: rgba(255, 159, 10, 0.28); }
    .col-gateway .col-label, .col-gateway .m-icon { color: #0a84ff; }
    .col-gateway .m-node { border-color: rgba(10, 132, 255, 0.28); }
    .col-execution .col-label, .col-execution .m-icon { color: #00c7be; }
    .col-execution .m-node { border-color: rgba(0, 199, 190, 0.28); }
    .col-delivery .col-label, .col-delivery .m-icon { color: #ff375f; }
    .col-delivery .m-node { border-color: rgba(255, 55, 95, 0.28); }

    .m-node.is-dimmed { opacity: 0.34; }
    .m-node.is-visited {
      opacity: 1;
      border-color: rgba(52, 199, 89, 0.65);
      background: rgba(232, 249, 236, 0.96);
    }
    @media (prefers-color-scheme: dark) {
      .m-node.is-visited { background: rgba(22, 46, 31, 0.97); }
    }
    .m-node.is-active {
      opacity: 1;
      border-color: var(--hig-accent);
      background: rgba(232, 243, 255, 0.97);
      box-shadow: 0 6px 20px rgba(0, 122, 255, 0.22);
      transform: translateY(-1px);
    }
    @media (prefers-color-scheme: dark) {
      .m-node.is-active { background: rgba(18, 38, 66, 0.97); }
    }
    .m-node.is-error {
      opacity: 1;
      border-color: var(--hig-danger);
      background: rgba(255, 236, 235, 0.96);
    }
    @media (prefers-color-scheme: dark) {
      .m-node.is-error { background: rgba(58, 22, 24, 0.97); }
    }
    .m-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .m-icon {
      width: 24px; height: 24px; flex: none;
      border-radius: 7px;
      background: rgba(120, 120, 128, 0.12);
      color: var(--hig-text-secondary);
      display: grid; place-items: center;
    }
    .m-icon svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
    .col-ingress .m-icon { background: rgba(50, 173, 230, 0.14); }
    .col-core .m-icon { background: rgba(139, 136, 255, 0.14); }
    .col-protocol .m-icon { background: rgba(255, 159, 10, 0.14); }
    .col-gateway .m-icon { background: rgba(10, 132, 255, 0.14); }
    .col-execution .m-icon { background: rgba(0, 199, 190, 0.14); }
    .col-delivery .m-icon { background: rgba(255, 55, 95, 0.14); }
    .m-node.is-visited .m-icon { color: #28cd41; }
    .m-node.is-active .m-icon { color: var(--hig-accent); }
    .m-node.is-error .m-icon { color: var(--hig-danger); }
    .m-name { font-size: 12.5px; font-weight: 600; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .m-led { width: 7px; height: 7px; border-radius: 50%; background: var(--hig-text-secondary); opacity: 0.35; flex: none; }
    .m-node.is-visited .m-led { background: #34c759; opacity: 1; }
    .m-node.is-active .m-led { background: var(--hig-accent); opacity: 1; box-shadow: 0 0 0 3px var(--hig-accent-ring); }
    .m-node.is-error .m-led { background: var(--hig-danger); opacity: 1; }
    .m-live {
      font-size: 11px;
      line-height: 15px;
      height: 15px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--hig-text-secondary);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      padding-left: 22px;
    }
    .m-node.is-visited .m-live, .m-node.is-active .m-live { color: var(--hig-text); }

    .long-task-entry-btn {
      display: inline-flex; align-items: center; gap: 6px;
      font: inherit; font-size: 12px; font-weight: 600;
      padding: 5px 12px; border-radius: 999px; cursor: pointer;
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
      color: var(--hig-text); transition: border-color 0.15s ease, background 0.15s ease;
    }
    .long-task-entry-btn:hover { border-color: var(--hig-accent); }
    .long-task-entry-btn.is-open {
      background: var(--hig-accent-soft); border-color: var(--hig-accent-border); color: var(--hig-accent);
    }
    .long-task-entry-btn .lt-dot {
      width: 6px; height: 6px; border-radius: 50%; background: var(--hig-text-secondary); opacity: 0.5;
    }
    .long-task-entry-btn.has-active .lt-dot {
      background: var(--hig-accent); opacity: 1; box-shadow: 0 0 6px var(--hig-accent-ring);
    }
    .long-tasks-drawer {
      display: grid; gap: 12px;
      margin: 12px 0 14px; padding: 14px;
      border-radius: 14px;
      background: rgba(120, 130, 150, 0.05);
      border: 0.5px solid var(--hig-control-border);
    }
    .long-tasks-drawer[hidden], .long-task-entry-btn[hidden] { display: none; }
    .lt-subpanel {
      margin-top: 2px; padding: 9px 11px; border-radius: 11px;
      background: var(--hig-glass-bg); border: 0.5px solid var(--hig-control-border);
      display: grid; gap: 7px;
    }
    .lt-subpanel[hidden] { display: none; }
    .lt-cfg-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px 8px; }
    @media (max-width: 520px) { .lt-cfg-grid { grid-template-columns: minmax(0, 1fr); } }
    .lt-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
    .lt-field-full { grid-column: 1 / -1; }
    .lt-field-label { font-size: 10.5px; font-weight: 500; color: var(--hig-text-secondary); }
    .lt-inline-ctrl { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .lt-inline-ctrl .lt-input { flex: 1; min-width: 90px; }
    .lt-unit { font-size: 11px; color: var(--hig-text-secondary); flex: none; }
    .lt-input, .lt-textarea {
      width: 100%; box-sizing: border-box; font: inherit; font-size: 12px; color: var(--hig-text);
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
      border-radius: 8px; padding: 5px 9px; outline: none; transition: border-color 0.14s ease;
    }
    .lt-input:focus, .lt-textarea:focus { border-color: var(--hig-accent); }
    .lt-select { position: relative; width: 100%; min-width: 0; }
    .lt-select.is-compact { width: auto; min-width: 68px; flex: none; }
    .lt-select.is-time { width: auto; min-width: 58px; flex: none; }
    .lt-select-btn {
      width: 100%; box-sizing: border-box; font: inherit; font-size: 12px; color: var(--hig-text);
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
      border-radius: 8px; padding: 5px 9px; cursor: pointer;
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      transition: border-color 0.14s ease;
    }
    .lt-select-btn:hover, .lt-select.is-open .lt-select-btn { border-color: var(--hig-accent); }
    .lt-select-btn span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lt-select-chev { width: 12px; height: 12px; flex: none; opacity: 0.7; transition: transform 0.14s ease; }
    .lt-select.is-open .lt-select-chev { transform: rotate(180deg); }
    .lt-select-menu {
      position: absolute; top: calc(100% + 4px); left: 0; min-width: 100%; max-height: 184px;
      overflow-y: auto; z-index: 80; padding: 4px; border-radius: 10px;
      background: rgba(24, 26, 32, 0.96); backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
      border: 0.5px solid var(--hig-control-border); box-shadow: 0 12px 28px rgba(0, 0, 0, 0.52);
      display: none; gap: 2px;
    }
    .lt-select.is-open .lt-select-menu { display: grid; }
    .lt-select-opt {
      border: 0; background: transparent; color: var(--hig-text); font: inherit; font-size: 12px;
      padding: 5px 8px; border-radius: 6px; text-align: left; cursor: pointer;
      display: flex; align-items: center; justify-content: space-between; gap: 8px; white-space: nowrap;
    }
    .lt-select-opt:hover { background: rgba(255, 255, 255, 0.08); }
    .lt-select-opt.is-selected { background: var(--hig-accent-soft); color: var(--hig-accent); font-weight: 600; }
    .lt-time-sep { font-size: 12px; font-weight: 600; color: var(--hig-text-secondary); }
    .lt-seg {
      display: grid; grid-template-columns: 1fr 1fr; padding: 2px; border-radius: 8px;
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
    }
    .lt-seg button {
      border: 0; background: transparent; color: var(--hig-text-secondary);
      font: inherit; font-size: 11.5px; font-weight: 500; padding: 4px 8px;
      border-radius: 6px; cursor: pointer; transition: background 0.14s ease, color 0.14s ease;
      white-space: nowrap;
    }
    .lt-seg button.is-active {
      background: var(--hig-accent-soft); color: var(--hig-accent); font-weight: 600;
    }
    .lt-utc8-badge {
      flex: none; font-size: 10.5px; font-weight: 600; padding: 4px 7px; border-radius: 6px;
      background: rgba(10, 132, 255, 0.14); color: var(--hig-accent);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .lt-textarea { min-height: 52px; resize: vertical; line-height: 1.45; }
    .lt-cfg-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding-top: 0; }
    .lt-rounds { display: grid; gap: 6px; max-height: 220px; overflow-y: auto; }
    .lt-round-row {
      padding: 8px 10px; border-radius: 8px;
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
      display: grid; gap: 4px; font-size: 11.5px;
    }
    .lt-round-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .lt-round-res { color: var(--hig-text-secondary); line-height: 1.45; overflow-wrap: anywhere; }
    .long-tasks-drawer-head {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
    }
    .long-tasks-drawer-title { font-size: 13px; font-weight: 600; color: var(--hig-text); margin: 0; }
    .long-task-list {
      display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 12px; align-items: stretch;
    }
    .long-task-list.has-expanded { align-items: start; }
    @media (max-width: 640px) { .long-task-list { grid-template-columns: minmax(0, 1fr); } }
    .long-task-card {
      border-radius: 14px; padding: 12px 14px;
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
      display: flex; flex-direction: column; gap: 8px;
      transition: border-color 0.16s ease;
    }
    .long-task-card:hover { border-color: var(--hig-accent-border); }
    .long-task-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 14px; }
    .long-task-head strong { font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lt-status {
      flex: none; font-size: 11px; font-weight: 600; padding: 2px 9px; border-radius: 999px;
      background: rgba(142, 142, 147, 0.14); color: var(--hig-text-secondary);
    }
    .lt-status.is-done { background: rgba(52, 199, 89, 0.14); color: #28cd41; }
    .lt-status.is-active { background: var(--hig-accent-soft); color: var(--hig-accent); }
    .lt-status.is-warn { background: rgba(255, 159, 10, 0.15); color: #ff9f0a; }
    .lt-chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .lt-chip {
      font-size: 11px; font-weight: 500; padding: 2px 8px; border-radius: 6px;
      background: rgba(255, 255, 255, 0.05); border: 0.5px solid var(--hig-control-border);
      color: var(--hig-text-secondary);
    }
    .lt-chip.is-accent {
      background: var(--hig-accent-soft); border-color: var(--hig-accent-border); color: var(--hig-accent);
    }
    .long-task-meta {
      font-size: 11px; color: var(--hig-text-secondary); overflow-wrap: anywhere;
    }
    .long-task-progress {
      margin: 0; font-size: 12.5px; line-height: 1.55; color: var(--hig-text-secondary);
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
      overflow-wrap: anywhere; flex: 1;
    }
    .long-task-actions { display: flex; gap: 6px; flex-wrap: wrap; padding-top: 2px; }
    .long-task-actions button {
      border: 0.5px solid var(--hig-control-border); border-radius: 999px;
      background: var(--hig-glass-bg); color: var(--hig-text);
      padding: 5px 12px; cursor: pointer; font: inherit; font-size: 11.5px; font-weight: 500;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .long-task-actions button:hover:not(:disabled) { border-color: var(--hig-accent); }
    .long-task-actions button.is-primary {
      background: var(--hig-accent-soft); border-color: var(--hig-accent-border); color: var(--hig-accent); font-weight: 600;
    }
    .long-task-actions button.is-danger {
      background: var(--hig-danger-bg); border-color: rgba(255, 59, 48, 0.25); color: var(--hig-danger);
    }
    .long-task-actions button:disabled { opacity: 0.45; cursor: not-allowed; }
    .long-task-error { color: var(--hig-danger); font-family: var(--hig-font); }
    .lt-dispatch-box {
      display: flex; flex-direction: column; gap: 6px; padding: 8px 10px;
      border-radius: 10px; background: rgba(120, 120, 128, 0.06);
      border: 0.5px solid var(--hig-control-border);
    }
    .lt-dispatch-list { display: flex; flex-direction: column; gap: 4px; max-height: 220px; overflow-y: auto; }
    .lt-dispatch-row {
      display: flex; flex-direction: column; gap: 2px; padding: 4px 6px;
      border-radius: 7px; background: var(--hig-glass-bg); font-size: 11.5px;
    }
    .lt-dispatch-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .lt-dispatch-title {
      flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      color: var(--hig-text); cursor: pointer; font-weight: 500;
    }
    .lt-dispatch-title:hover { color: var(--hig-accent); text-decoration: underline; }
    .lt-dispatch-pr {
      font-size: 11px; color: var(--hig-accent); text-decoration: none; white-space: nowrap; font-weight: 600;
    }
    .lt-dispatch-pr:hover { text-decoration: underline; }
    .lt-dispatch-reason { font-size: 11px; color: var(--hig-danger); overflow-wrap: anywhere; }
    .trace-banner {
      display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;
      padding: 9px 12px; border-radius: 12px; margin-bottom: 8px;
      background: var(--hig-accent-soft); border: 0.5px solid var(--hig-accent-border);
      font-size: 12px;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .trace-banner:hover { border-color: var(--hig-accent); }
    .trace-banner[hidden] { display: none; }
    .m-node-err {
      margin-top: 3px; font-size: 10px; line-height: 1.3; color: var(--hig-danger);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .token-usage { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .ext-link {
      font-size: 11px; font-weight: 600; color: var(--hig-accent);
      text-decoration: none; padding: 2px 8px; border-radius: 999px;
      border: 0.5px solid var(--hig-accent-border); background: var(--hig-control-bg);
    }
    .ext-link:hover { background: var(--hig-accent); color: #fff; }
    .trace-stop-btn {
      font: inherit; font-size: 11px; font-weight: 600;
      padding: 3px 10px; border-radius: 999px;
      border: 0.5px solid rgba(255, 59, 48, 0.45);
      background: rgba(255, 59, 48, 0.14); color: #ff453a;
      cursor: pointer; white-space: nowrap;
      transition: all 0.15s ease;
    }
    .trace-stop-btn:hover:not(:disabled) {
      background: rgba(255, 59, 48, 0.24); border-color: rgba(255, 59, 48, 0.72);
    }
    .trace-stop-btn:disabled {
      opacity: 0.4; cursor: not-allowed;
      border-color: var(--hig-control-border); background: var(--hig-control-bg); color: var(--hig-text-secondary);
    }
    .trace-ops-btn {
      font: inherit; font-size: 11px; font-weight: 600;
      padding: 3px 10px; border-radius: 999px;
      border: 0.5px solid var(--hig-accent-border);
      background: var(--hig-control-bg); color: var(--hig-accent);
      cursor: pointer; white-space: nowrap;
    }
    .trace-ops-btn:hover { background: var(--hig-accent); color: #fff; }
    .trace-ops-drawer {
      margin: 8px 0 10px; padding: 10px 12px; border-radius: 12px;
      border: 0.5px solid var(--hig-control-border); background: rgba(15, 23, 42, 0.72);
      display: flex; flex-direction: column; gap: 8px; font-size: 12px;
    }
    .trace-ops-drawer[hidden] { display: none; }
    .trace-ops-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .trace-ops-pre {
      margin: 0; padding: 8px 10px; border-radius: 8px; max-height: 220px; overflow: auto;
      background: rgba(2, 6, 23, 0.85); color: #e2e8f0;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 1.45;
      white-space: pre-wrap; word-break: break-word;
    }
    .trace-ops-chat { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .trace-ops-input {
      flex: 1; min-width: 180px; font: inherit; font-size: 12px; padding: 6px 10px; border-radius: 8px;
      border: 0.5px solid var(--hig-control-border); background: var(--hig-control-bg); color: var(--hig-text);
    }
    .log-toolbar {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      flex-wrap: wrap; margin-bottom: 8px;
    }
    .log-toolbar[hidden] { display: none; }
    .log-filters { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .filter-chip {
      font: inherit; font-size: 11.5px; font-weight: 500;
      padding: 3px 10px; border-radius: 999px;
      border: 0.5px solid var(--hig-control-border);
      background: var(--hig-control-bg); color: var(--hig-text-secondary);
      cursor: pointer; transition: all 0.14s ease;
    }
    .filter-chip:hover { border-color: var(--hig-accent); color: var(--hig-text); }
    .filter-chip.is-active {
      background: var(--hig-accent); border-color: var(--hig-accent); color: #fff;
    }
    .log-right { display: inline-flex; align-items: center; gap: 7px; }
    .filter-search {
      font: inherit; font-size: 12px;
      padding: 4px 10px; border-radius: 999px; width: 170px;
      border: 0.5px solid var(--hig-control-border);
      background: var(--hig-control-bg); color: var(--hig-text);
      outline: none;
    }
    .filter-search:focus { border-color: var(--hig-accent); }
    .trace-banner-main { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; flex-wrap: wrap; }
    .trace-banner-actions { display: inline-flex; align-items: center; gap: 6px; flex: none; }
    .trace-btn {
      font: inherit; font-size: 11.5px; font-weight: 600;
      padding: 3px 9px; border-radius: 8px;
      border: 0.5px solid var(--hig-accent-border);
      background: var(--hig-control-bg); color: var(--hig-accent);
      cursor: pointer;
    }
    .trace-btn:hover { background: var(--hig-accent); color: #fff; }
    .event-list {
      display: flex; flex-direction: column; gap: 5px;
    }
    .ev-row {
      display: grid; grid-template-columns: 72px 86px 140px 1fr; gap: 10px; align-items: center;
      font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      padding: 7px 10px; border-radius: 10px; background: var(--hig-control-bg);
      border: 0.5px solid transparent;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
    }
    .ev-row:hover { border-color: var(--hig-accent-border); }
    .ev-row.is-log-selected, .ev-row.is-node-matched {
      background: var(--hig-accent-soft);
      border-color: var(--hig-accent);
      box-shadow: 0 2px 10px rgba(0, 122, 255, 0.14);
    }
    .ev-row.is-node-unmatched { opacity: 0.42; }
    .edge-filter { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 10px; font-size: 12px; }
    .edge-filter[hidden] { display: none; }
    .edge-step { color: var(--hig-text-secondary); margin-right: 7px; }
    .ev-node-pill {
      display: inline-flex; align-items: center; gap: 4px;
      font-family: var(--hig-font); font-size: 11px; font-weight: 600;
      padding: 2px 8px; border-radius: 999px;
      background: rgba(120, 120, 128, 0.12); color: var(--hig-text);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%;
    }
    .ev-row.is-summary {
      grid-template-columns: 8ch 22ch minmax(0, 30ch) minmax(0, min(32ch, 18vw)) minmax(0, 1fr) auto;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
      border: 0.5px solid transparent;
    }
    .ev-row.is-summary > .ev-status,
    .ev-row.is-summary > .ev-id {
      min-width: 0; white-space: normal; overflow-wrap: anywhere;
    }
    .ev-metrics {
      min-width: 0; width: 100%;
      display: inline-flex; align-items: center; gap: 6px; flex-wrap: nowrap;
      font-size: 11px; color: var(--hig-text-secondary);
      white-space: nowrap; overflow: hidden;
    }
    .ev-row.is-summary > :nth-child(5) {
      min-width: 0; font-family: var(--hig-font); font-size: 13px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .ev-metric-chip {
      padding: 1px 6px; border-radius: 6px;
      background: rgba(120, 120, 128, 0.10);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .ev-row.is-summary:hover {
      background: var(--hig-accent-soft);
      border-color: var(--hig-accent-border);
    }
    .ev-layer { font-weight: 600; color: var(--hig-accent); }
    .ev-row.is-error .ev-layer { color: var(--hig-danger); }
    .ev-meta { font-size: 11px; color: var(--hig-text-secondary); white-space: nowrap; }
    @media (max-width: 900px) {
      .ev-row.is-summary { grid-template-columns: 8ch 22ch minmax(0, 30ch) minmax(0, 1fr) auto; }
      .ev-metrics { display: none; }
    }
    @media (max-width: 760px) {
      .ev-row { grid-template-columns: 64px 72px 1fr; }
      .ev-row:not(.is-summary) > :nth-child(3), .ev-meta { display: none; }
    }
    body.replay-paused .mesh-wrap *, body.replay-paused .pill-dot { animation-play-state: paused !important; transition: none !important; }
    .ev-row:focus-visible, .m-node:focus-visible { outline: 2px solid var(--hig-accent); outline-offset: 2px; }
    .m-node.is-hidden { pointer-events: none; }
    #history-more { margin-top: 10px; }
    #history-message { color: var(--hig-text-secondary); font-size: 13px; }
    #history-more[hidden], #history-message[hidden] { display: none; }
    @media (max-width: 980px) {
      .mesh-col { max-width: none; }
      .mesh-col.is-col-empty { display: none; }
      .mesh-cols { column-gap: 26px; padding-left: 12px; padding-right: 12px; }
      .m-node:not(.is-hidden) { height: auto; min-height: 58px; max-height: none; }
      .m-name { white-space: normal; overflow-wrap: anywhere; }
    }
    @media (max-width: 760px) {
      .ev-row:not(.is-summary) { grid-template-columns: auto minmax(52px, auto) minmax(0, 1fr); gap: 3px 8px; }
      .ev-row:not(.is-summary) > :nth-child(3) { display: block; min-width: 0; }
      .ev-row .ev-node-pill { display: inline-block; white-space: normal; overflow-wrap: anywhere; vertical-align: middle; }
      .ev-row:not(.is-summary) > :last-child { grid-column: 1 / -1; overflow-wrap: anywhere; }
      .ev-row.is-summary { grid-template-columns: 8ch minmax(0, 1fr); align-items: baseline; gap: 3px 10px; }
      .ev-row.is-summary > .ev-id { grid-column: 2; }
      .ev-row.is-summary > :nth-child(5) { grid-column: 1 / -1; white-space: normal; overflow-wrap: anywhere; }
      .filter-search { max-width: 100%; }
      .mesh-controls { max-width: calc(100% - 16px); flex-wrap: wrap; }
    }
    @media (max-width: 480px) {
      body.topo-body { padding: 8px; }
      .mesh-wrap.glass-panel { padding: 8px 4px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .topo-body *, .topo-body *::before, .topo-body *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
      .mesh-controls { display: none; }
    }
    .mesh-wrap[data-task-layout] .mesh-cols {
      --task-gap: clamp(34px, 4.4vw, 62px);
      display: grid;
      grid-template-columns: repeat(var(--task-tracks, 2), minmax(0, 1fr));
      gap: clamp(44px, 4.6vw, 64px) 0;
      align-items: center;
      width: 100%; max-width: var(--task-grid-width, 1100px);
      min-height: 0; margin-inline: auto; padding: 30px 0 58px;
    }
    .mesh-wrap[data-task-layout] .mesh-col,
    .mesh-wrap[data-task-layout] .col-nodes { display: contents; }
    .mesh-wrap[data-task-layout] .col-label,
    .mesh-wrap[data-task-layout] .mesh-col.is-col-empty,
    .mesh-wrap[data-task-layout] .m-node.is-hidden { display: none; }
    .mesh-wrap[data-task-layout] .m-node {
      grid-row: var(--task-row);
      grid-column: var(--task-track) / span 2;
      margin: 0 calc(var(--task-gap) / 2);
      transition: border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease, opacity 0.18s ease;
    }
    .mesh-wrap[data-task-layout] .m-layer-tag {
      display: block;
      position: absolute;
      left: 12px; right: 12px; bottom: calc(100% + 6px);
      font-size: 10px; line-height: 1.2; font-weight: 600;
      color: var(--hig-text-secondary);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      pointer-events: none;
    }
    .mesh-wrap[data-task-layout] .mesh-cols[data-columns="1"] {
      max-width: min(238px, calc(100% - 40px));
    }
    .monitor-nav a {
      border-radius: 999px; color: var(--hig-text-secondary);
      padding: 5px 14px; text-decoration: none; font-size: 12.5px; font-weight: 500;
      transition: all 0.15s ease;
    }
    .monitor-nav a:hover { color: var(--hig-text); }
    .monitor-nav a[aria-current="page"] {
      background: var(--hig-accent); color: #fff; font-weight: 600;
      box-shadow: 0 2px 8px rgba(10, 132, 255, 0.28);
    }
    #tasks-view { display: flex; flex-direction: column; gap: 12px; width: 100%; }
    #tasks-view[hidden], #gateway-view[hidden], .status-row[hidden] { display: none; }
    #devices-view { display: grid; gap: 14px; width: 100%; }
    #gateway-view { display: flex; flex-direction: column; width: 100%; }
    .gateway-frame-wrap { padding: 0; overflow: hidden; min-height: calc(100dvh - 118px); display: flex; flex-direction: column; }
    .gateway-frame { width: 100%; flex: 1; min-height: calc(100dvh - 118px); border: 0; background: transparent; display: block; }
    ${deviceStyles}
  </style>
</head>
<body class="topo-body${devices ? ' device-view' : (gateway ? ' gateway-view' : '')}">
  <div class="hig-ambient" aria-hidden="true">
    <div class="hig-orb hig-orb-1"></div>
    <div class="hig-orb hig-orb-2"></div>
    <div class="hig-orb hig-orb-3"></div>
  </div>

  <div class="topo-shell">
    <header class="glass-panel topbar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="2.2"/><circle cx="12" cy="6" r="2.2"/><circle cx="12" cy="18" r="2.2"/><circle cx="19" cy="12" r="2.2"/><path d="M7 11l3.2-3.6M7 13l3.2 3.6M13.8 7.4L17 11M13.8 16.6L17 13"/></svg>
        </div>
        <div>
          <h1 class="brand-title">Nera 全链路网状拓扑监控台</h1>
          <p class="brand-sub">
            <span class="control-status" title="Nera Cloud 控制端在线"><span class="control-dot"></span>控制端</span>
            <span class="brand-sub-sep">·</span>
            <span id="scope-label">${devices ? '设备接入与运行配置' : (gateway ? '模型路由与网关配置' : '任务、节点与交付记录')}</span>
          </p>
        </div>
      </div>
      <nav class="monitor-nav" aria-label="监控视图">
        <a href="/tasks" id="nav-tasks" ${tasks ? 'aria-current="page"' : ''}>任务</a>
        <a href="/devices" id="nav-devices" ${devices ? 'aria-current="page"' : ''}>设备</a>
        <a href="/gateway" id="nav-gateway" ${gateway ? 'aria-current="page"' : ''}>网关</a>
      </nav>
      <div class="status-row" id="status-row">
        <span class="legend-row" aria-label="节点状态图例">
          <span class="legend-item"><span class="t-dot running"></span>工作中</span>
          <span class="legend-item"><span class="t-dot done"></span>已完成</span>
          <span class="legend-item"><span class="t-dot failed"></span>异常</span>
        </span>
        <a class="pill-badge is-cluster" id="node-badge" href="/devices" title="点击管理已接入设备或接入新机器">NERA设备集群</a>
        <span class="pill-badge" id="sse-badge"><span class="pill-dot"></span><span>SSE 连接中</span></span>
      </div>
    </header>

    ${renderDevicesView(nodes, { hidden: !devices })}
    <div id="gateway-view"${gateway ? '' : ' hidden'}>
      <section class="glass-panel gateway-frame-wrap">
        <iframe id="gateway-frame" class="gateway-frame" title="Nera 网关控制台"${gateway ? ' src="/_magpie/"' : ' data-src="/_magpie/"'}></iframe>
      </section>
    </div>
    <div id="tasks-view"${tasks ? '' : ' hidden'}>
    <section class="glass-panel">
      <div class="task-strip" id="task-strip"><span class="strip-label">最近任务追踪：</span></div>
    </section>

    <section class="glass-panel mesh-wrap" id="mesh-wrap">
      <svg class="mesh-svg" id="mesh-svg"></svg>
      <div class="mesh-cols">
${colsHtml}
      </div>
      <div class="mesh-controls">
        <button type="button" class="mesh-ctrl-btn" id="pause-btn" hidden title="暂停或继续当前流转动画">⏸ 暂停</button>
        <button type="button" class="mesh-ctrl-btn" id="skip-btn" hidden title="跳过动画直接显示任务最终状态">⏭ 结束播放</button>
        <button type="button" class="mesh-ctrl-btn" id="replay-btn" hidden title="重播当前任务流转动画">▶ 重播</button>
        <button type="button" class="mesh-ctrl-btn" id="flow-detail-btn" hidden title="切换主干简化连线 / 全部内部往返飞线">全部连线</button>
        <button type="button" class="mesh-ctrl-btn" id="speed-btn" title="点击切换流转动画播放速度">速度 1.0x</button>
      </div>
    </section>

    <section class="glass-panel">
      <div class="log-toolbar" id="log-toolbar">
        <div class="log-filters" id="log-filters">
          <button type="button" class="filter-chip is-active" data-filter="all">全部</button>
          <button type="button" class="filter-chip" data-filter="running">进行中</button>
          <button type="button" class="filter-chip" data-filter="error">异常</button>
          <button type="button" class="filter-chip" data-filter="gate">门禁</button>
        </div>
        <div class="log-right">
          <button type="button" class="long-task-entry-btn" id="long-tasks-toggle" hidden title="在下方展开或收起长期任务管理">
            <span class="lt-dot"></span>
            <span id="long-tasks-heading">长期任务 · 0</span>
          </button>
          <input type="search" class="filter-search" id="log-search" placeholder="搜索任务 ID / 标题..." />
        </div>
      </div>
      <div class="long-tasks-drawer" id="long-tasks-panel" hidden>
        <div class="long-tasks-drawer-head">
          <h2 class="long-tasks-drawer-title" id="long-tasks-panel-title">长期任务</h2>
          <button type="button" class="trace-btn" id="long-tasks-close">收起</button>
        </div>
        <div class="long-task-list" id="long-task-list"></div>
        <p class="long-task-meta long-task-error" id="long-task-control-error" role="alert"></p>
      </div>
      <div class="trace-banner" id="trace-banner" hidden></div>
      <div class="trace-ops-drawer" id="trace-ops-drawer" hidden></div>
      <div class="edge-filter" id="edge-filter" hidden>
        <span id="edge-filter-label" aria-live="polite"></span>
        <button type="button" class="trace-btn" id="edge-filter-clear">全部日志</button>
      </div>
      <div class="event-list" id="event-list"></div>
      <p id="history-message" role="status" hidden></p>
      <button id="history-more" class="trace-btn" type="button" hidden>加载更多任务</button>
    </section>
  <div class="node-tooltip" id="node-tooltip" hidden></div>
  </div>

  <script id="initial-data" type="application/json">${initialData}</script>
  <script>
    (function () {
      var init = {};
      try { init = JSON.parse(document.getElementById('initial-data').textContent || '{}'); } catch (_e) {}

      var EDGES = [
        ['mcp-ingress', 'scheduler'], ['mcp-ingress', 'persona'],
        ['github-webhook', 'scheduler'], ['github-webhook', 'skills'],
        ['scheduler', 'persona'], ['scheduler', 'skills'],
        ['persona', 'cloud-light'],
        ['skills', 'passport-p'], ['skills', 'passport-team'],
        ['scheduler', 'cloud-light'], ['scheduler', 'passport-p'], ['scheduler', 'passport-team'],
        ['cloud-light', 'group/nera-brain'], ['cloud-light', 'group/coding-fast'], ['cloud-light', 'group/coding-heavy'], ['cloud-light', 'group/idle-bg'],
        ['passport-p', 'group/nera-brain'], ['passport-p', 'group/coding-fast'], ['passport-p', 'group/coding-heavy'], ['passport-p', 'group/idle-bg'],
        ['passport-team', 'group/coding-fast'], ['passport-team', 'group/coding-heavy'],
        ['group/nera-brain', 'cloud-worker'], ['group/coding-fast', 'cloud-worker'], ['group/coding-heavy', 'cloud-worker'], ['group/idle-bg', 'cloud-worker'],
        ['group/coding-heavy', 'local-node'], ['group/coding-fast', 'local-node'], ['group/idle-bg', 'local-node'],
        ['cloud-worker', 'mailbox-inbox'], ['cloud-worker', 'github-pr'], ['cloud-worker', 'memory'],
        ['local-node', 'mailbox-inbox'], ['local-node', 'github-pr'],
        ['local-node', 'memory'], ['memory', 'mailbox-inbox']
      ];

      var selectedTaskId = '';
      var selectedNodeId = '';
      var selectedLogIdx = -1;
      var activeFilter = 'all';
      var activeTasks = init.active_tasks || [];
      var longTasks = init.long_tasks || [];
      var historyRows = null;
      var historyCursor = null;
      var historyVersion = 0;
      var historyLoading = false;
      var searchTimer;
      var refreshTimer;
      var tracePageSize = 35;
      var visibleEvents = tracePageSize;
      var selectedEdge = null;
      var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
      var more = document.getElementById('history-more');
      var historyMessage = document.getElementById('history-message');
      var searchQuery = '';
      var SPEED_PRESETS = [
        { label: '0.5x', ms: 1700 },
        { label: '1.0x', ms: 850 },
        { label: '1.5x', ms: 850 / 1.5 },
        { label: '2.0x', ms: 425 }
      ];
      var speedIdx = 1;
      var lastNodeStates = {};
      var lastNodeLabels = {};
      var recentTasks = Array.isArray(init.recent_tasks) ? init.recent_tasks : [];
      var allEvents = Array.isArray(init.recent_events) ? init.recent_events : [];
      var nodes = Array.isArray(init.nodes) ? init.nodes : [];
      var deviceMetadata = Object.create(null);
      var traceCache = Object.create(null);
      var traceCacheRequests = Object.create(null);
      var traceRequestSequence = 0;
      var activeTraceSelection = null;
      var activeFetchCtrl = null;
      var traceRefreshTimer = null;
      var readingTrace = null;
      var traceDirty = false;

      var NODE_NAMES = {
        'mcp-ingress': 'Web MCP',
        'github-webhook': 'GitHub 事件池',
        'persona': '人设库',
        'skills': '特别能力',
        'scheduler': '调度层',
        'cron': '定时守护',
        'memory': '验收流水',
        'cloud-light': '云端轻量协议',
        'passport-p': '单兵 Passport',
        'passport-team': '团队 Passport',
        'group/nera-brain': 'Nera 大脑组',
        'group/coding-heavy': 'P0 强编码组',
        'group/coding-fast': 'P1 快编码组',
        'group/idle-bg': '闲时后台组',
        'cloud-worker': '云端 Worker',
        'local-node': '执行设备',
        'github-pr': 'GitHub 推送',
        'mailbox-inbox': '虚拟收件箱'
      };

      ${layoutTaskNodes.toString()}
      ${routeTaskEdges.toString()}

      var taskStrip = document.getElementById('task-strip');
      var eventList = document.getElementById('event-list');
      var logToolbar = document.getElementById('log-toolbar');
      var logSearch = document.getElementById('log-search');
      var traceBanner = document.getElementById('trace-banner');
      var traceOpsDrawer = document.getElementById('trace-ops-drawer');
      var traceOpsTimer = null;
      var traceOpsTab = null;
      var traceOpsHistory = [];
      var modelGroupsHealth = Object.create(null);
      function closeTraceOps() {
        if (traceOpsTimer) { clearInterval(traceOpsTimer); traceOpsTimer = null; }
        traceOpsTab = null;
        if (traceOpsDrawer) { traceOpsDrawer.hidden = true; traceOpsDrawer.replaceChildren(); }
      }
      function openTraceOps(taskObj, tab) {
        if (!traceOpsDrawer || !taskObj) return;
        if (traceOpsTab === tab && !traceOpsDrawer.hidden) { closeTraceOps(); return; }
        if (traceOpsTimer) { clearInterval(traceOpsTimer); traceOpsTimer = null; }
        traceOpsTab = tab;
        traceOpsDrawer.hidden = false;
        traceOpsDrawer.replaceChildren();
        var reqTaskId = taskObj.id;
        var head = document.createElement('div');
        head.className = 'trace-ops-head';
        var title = document.createElement('strong');
        title.textContent = tab === 'inspect' ? 'Worker 实时状态与输出' : '与 Nera 直接对接处置';
        var closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'trace-btn';
        closeBtn.textContent = '收起';
        closeBtn.addEventListener('click', closeTraceOps);
        head.appendChild(title);
        head.appendChild(closeBtn);
        traceOpsDrawer.appendChild(head);

        if (tab === 'inspect') {
          var meta = document.createElement('div');
          meta.textContent = '正在查询节点实时状态...';
          var pre = document.createElement('pre');
          pre.className = 'trace-ops-pre';
          pre.textContent = '等待输出...';
          traceOpsDrawer.appendChild(meta);
          traceOpsDrawer.appendChild(pre);
          var pullInspect = function () {
            if (selectedTaskId !== reqTaskId || traceOpsDrawer.hidden || traceOpsTab !== 'inspect') return;
            fetch('/api/console/tasks/' + encodeURIComponent(reqTaskId) + '/inspect')
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (d) {
                if (!d || selectedTaskId !== reqTaskId || traceOpsTab !== 'inspect') return;
                var ins = d.inspection || {};
                var silentSec = Math.floor((d.silent_ms || 0) / 1000);
                meta.textContent = '节点: ' + (d.node_id || '未分配') + (d.node_online ? ' (在线)' : ' (离线)')
                  + ' | 阶段: ' + (ins.phase || ins.state || d.status)
                  + ' | 静默: ' + silentSec + 's'
                  + (d.stalled_hint ? ' | ⚠ 疑似停滞（长时间无新输出）' : '');
                var lines = [];
                if (Array.isArray(ins.tail) && ins.tail.length) {
                  ins.tail.forEach(function (item) { lines.push('[' + (item.stream || 'out') + '] ' + (item.text || '')); });
                } else if (Array.isArray(ins.recent) && ins.recent.length) {
                  ins.recent.forEach(function (item) { lines.push('[' + (item.type || 'act') + '] ' + (item.name || item.text || '')); });
                } else {
                  lines.push('暂无实时输出（状态：' + (ins.state || d.status) + '）');
                }
                pre.textContent = lines.join('\\n');
              }).catch(function () {});
          };
          pullInspect();
          traceOpsTimer = setInterval(pullInspect, 3000);
          return;
        }

        var chatLog = document.createElement('pre');
        chatLog.className = 'trace-ops-pre';
        chatLog.textContent = '可点击下方快捷诊断，或直接输入指令让 Nera 检查卡点/纠偏/止损。';
        var actionBar = document.createElement('div');
        actionBar.className = 'trace-ops-chat';
        var inputRow = document.createElement('div');
        inputRow.className = 'trace-ops-chat';
        var input = document.createElement('input');
        input.className = 'trace-ops-input';
        input.placeholder = '输入给 Nera 的问题或纠偏指令...';
        var sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'trace-ops-btn';
        sendBtn.textContent = '发送给 Nera';
        var diagBtn = document.createElement('button');
        diagBtn.type = 'button';
        diagBtn.className = 'trace-btn';
        diagBtn.textContent = '一键诊断卡点';
        var rerouteBtn = document.createElement('button');
        rerouteBtn.type = 'button';
        rerouteBtn.className = 'trace-btn';
        rerouteBtn.textContent = '切换节点重跑';
        var sendAsk = function (msg) {
          if (selectedTaskId !== reqTaskId) return;
          sendBtn.disabled = true;
          chatLog.textContent += '\\n\\n[我] ' + msg + '\\n[Nera] 正在诊断...';
          fetch('/api/console/tasks/' + encodeURIComponent(reqTaskId) + '/ask-nera', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: msg, history: traceOpsHistory })
          }).then(function (r) { return r.json(); }).then(function (d) {
            if (selectedTaskId !== reqTaskId) return;
            sendBtn.disabled = false;
            var rep = (d && d.reply) || (d && d.error) || '无返回';
            traceOpsHistory.push({ role: 'user', content: msg }, { role: 'assistant', content: rep });
            if (traceOpsHistory.length > 10) traceOpsHistory = traceOpsHistory.slice(-10);
            chatLog.textContent += '\\n' + rep;
            actionBar.replaceChildren();
            var act = d && d.suggested_action;
            if (act && act.type && act.type !== 'none') {
              var confirmBtn = document.createElement('button');
              confirmBtn.type = 'button';
              confirmBtn.className = 'trace-ops-btn';
              confirmBtn.textContent = '确认执行: ' + act.type + (act.reason ? ' (' + act.reason.slice(0, 24) + ')' : '');
              confirmBtn.addEventListener('click', function () {
                confirmBtn.disabled = true;
                fetch('/api/console/tasks/' + encodeURIComponent(reqTaskId) + '/ask-nera', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action_confirm: act.type, expected_version: d.task_version, instruction: act.instruction || msg })
                }).then(function (r) { return r.json(); }).then(function (res) {
                  chatLog.textContent += '\\n[执行结果] ' + JSON.stringify(res);
                  selectTask(reqTaskId);
                }).catch(function () { confirmBtn.disabled = false; });
              });
              actionBar.appendChild(confirmBtn);
            }
          }).catch(function () { sendBtn.disabled = false; });
        };
        sendBtn.addEventListener('click', function () {
          var v = input.value.trim();
          if (!v) return;
          input.value = '';
          sendAsk(v);
        });
        diagBtn.addEventListener('click', function () { sendAsk('请诊断当前任务卡点并给出建议动作'); });
        rerouteBtn.addEventListener('click', function () {
          if (!window.confirm('确认中止当前节点并切换节点重跑吗？')) return;
          fetch('/api/console/tasks/' + encodeURIComponent(reqTaskId) + '/ask-nera', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action_confirm: 'reroute' })
          }).then(function (r) { return r.json(); }).then(function (res) {
            chatLog.textContent += '\\n[切换节点重跑] ' + JSON.stringify(res);
            selectTask(reqTaskId);
          }).catch(function () {});
        });
        inputRow.appendChild(input);
        inputRow.appendChild(sendBtn);
        inputRow.appendChild(diagBtn);
        inputRow.appendChild(rerouteBtn);
        traceOpsDrawer.appendChild(chatLog);
        traceOpsDrawer.appendChild(actionBar);
        traceOpsDrawer.appendChild(inputRow);
      }
      var edgeFilter = document.getElementById('edge-filter');
      var edgeFilterLabel = document.getElementById('edge-filter-label');
      var clearEdgeFilter = document.getElementById('edge-filter-clear');
      document.querySelectorAll('#log-filters .filter-chip').forEach(function (btn) {
        btn.addEventListener('click', function () {
          activeFilter = btn.getAttribute('data-filter') || 'all';
          document.querySelectorAll('#log-filters .filter-chip').forEach(function (b) {
            b.classList.toggle('is-active', b === btn);
          });
          loadHistory();
        });
      });
      if (logSearch) {
        logSearch.addEventListener('input', function () {
          searchQuery = (logSearch.value || '').trim().toLowerCase();
          clearTimeout(searchTimer);
          searchTimer = setTimeout(loadHistory, 160);
        });
      }
      more.addEventListener('click', function () {
        if (selectedTaskId && traceCache[selectedTaskId]) {
          visibleEvents += tracePageSize;
          var trace = traceCache[selectedTaskId];
          if (replayCtrl) renderEvents((trace.events || []).slice().reverse(), trace.task, trace.passport);
          else renderTrace(trace);
        } else if (historyCursor) loadHistory(true);
      });

      async function loadHistory(append) {
        if (selectedTaskId || (append && historyLoading)) return;
        var version = ++historyVersion;
        var cursor = append ? historyCursor : null;
        var params = new URLSearchParams({ filter: activeFilter, q: searchQuery, limit: '25' });
        if (cursor) params.set('cursor', cursor);
        historyLoading = true;
        more.disabled = true;
        try {
          var response = await fetch('/api/console/tasks?' + params);
          if (!response.ok) throw new Error('history');
          var page = await response.json();
          if (version !== historyVersion || selectedTaskId) return;
          var byId = new Map((append && historyRows || []).map(function (t) { return [t.id, t]; }));
          page.tasks.forEach(function (t) { byId.set(t.id, t); });
          historyRows = Array.from(byId.values());
          historyCursor = page.next_cursor;
          renderTaskSummaries();
        } catch (_error) {
          if (version === historyVersion && !selectedTaskId) {
            historyMessage.textContent = '任务列表暂时无法载入，请重试。';
            historyMessage.hidden = false;
          }
        } finally {
          if (version === historyVersion) { historyLoading = false; more.disabled = false; }
        }
      }

      function refreshHistory() {
        if (selectedTaskId || historyLoading) return;
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(function () {
          if (!selectedTaskId && !historyLoading && (!historyRows || historyRows.length <= 25)) loadHistory();
        }, 180);
      }

      var scopeLabel = document.getElementById('scope-label');
      var nodeBadge = document.getElementById('node-badge');
      var sseBadge = document.getElementById('sse-badge');
      var meshWrap = document.getElementById('mesh-wrap');
      var meshSvg = document.getElementById('mesh-svg');
      var pauseBtn = document.getElementById('pause-btn');
      var skipBtn = document.getElementById('skip-btn');
      var replayBtn = document.getElementById('replay-btn');
      var flowDetailBtn = document.getElementById('flow-detail-btn');
      var cleanFlowMode = true;
      var speedBtn = document.getElementById('speed-btn');
      var nodeTooltip = document.getElementById('node-tooltip');
      var replayCtrl = null;
      var meshViewTransition = null;
      var pendingTaskId = '';
      var taskSelectionVersion = 0;

      function captureMeshView() {
        var cards = new Map();
        meshWrap.querySelectorAll('.mesh-cols .m-node:not(.is-hidden)').forEach(function (card) {
          var box = card.getBoundingClientRect();
          if (box.width < 2 || box.height < 2) return;
          var style = getComputedStyle(card);
          var clone = card.cloneNode(true);
          // A disappearing card is a visual snapshot, never a second interactive node.
          clone.removeAttribute('data-node');
          clone.removeAttribute('data-dynamic-device');
          clone.removeAttribute('role');
          clone.removeAttribute('tabindex');
          clone.className = 'mesh-view-ghost';
          clone.querySelectorAll('[id]').forEach(function (el) { el.removeAttribute('id'); });
          clone.querySelectorAll('.m-layer-tag').forEach(function (el) { el.remove(); });
          ['background', 'border', 'border-radius', 'box-shadow', 'padding', 'display',
            'flex-direction', 'gap', 'color', 'font', 'line-height', 'box-sizing'].forEach(function (name) {
            clone.style.setProperty(name, style.getPropertyValue(name));
          });
          ['.m-icon', '.m-led', '.m-live'].forEach(function (selector) {
            var source = card.querySelector(selector), target = clone.querySelector(selector);
            if (!source || !target) return;
            var childStyle = getComputedStyle(source);
            ['color', 'background', 'box-shadow'].forEach(function (name) {
              target.style.setProperty(name, childStyle.getPropertyValue(name));
            });
            target.style.animation = 'none';
          });
          cards.set(card.dataset.node, { left: box.left + scrollX, top: box.top + scrollY,
            width: box.width, height: box.height, opacity: style.opacity, clone: clone });
        });
        return { cards: cards, height: meshWrap.getBoundingClientRect().height, width: meshWrap.clientWidth };
      }

      function finishMeshViewTransition(completed) {
        var current = meshViewTransition;
        if (!current) return;
        meshViewTransition = null;
        if (edgeAnimRaf) { cancelAnimationFrame(edgeAnimRaf); edgeAnimRaf = 0; }
        current.animations.forEach(function (animation) { animation.cancel(); });
        current.ghosts.remove();
        meshWrap.removeAttribute('data-view-transition');
        if (completed) {
          reflowTaskLayout();
          drawEdges(lastNodeStates);
        }
        current.resolve(Boolean(completed));
      }

      function transitionMeshView(before, render, direction) {
        finishMeshViewTransition(false);
        if (!before || reduceMotion.matches || typeof meshWrap.animate !== 'function') {
          meshWrap.removeAttribute('data-view-transition');
          render();
          return Promise.resolve(true);
        }
        if (edgeAnimRaf) { cancelAnimationFrame(edgeAnimRaf); edgeAnimRaf = 0; }
        meshWrap.dataset.viewTransition = direction;
        render();
        var bounds = meshWrap.getBoundingClientRect();
        var ghosts = document.createElement('div');
        ghosts.className = 'mesh-view-ghosts';
        ghosts.setAttribute('aria-hidden', 'true');
        ghosts.inert = true;
        meshWrap.appendChild(ghosts);
        var animations = [], visible = new Set();
        var updating = direction === 'update';
        var options = { duration: updating ? 480 : 620, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'both' };
        meshWrap.querySelectorAll('.mesh-cols .m-node:not(.is-hidden)').forEach(function (card) {
          var box = card.getBoundingClientRect();
          if (box.width < 2 || box.height < 2) return;
          visible.add(card.dataset.node);
          var previous = before.cards.get(card.dataset.node), style = getComputedStyle(card);
          var matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform);
          var dx = previous ? previous.left - box.left - scrollX : 0;
          var dy = previous ? previous.top - box.top - scrollY : 10;
          var sx = previous ? previous.width / box.width : 0.96;
          var sy = previous ? previous.height / box.height : 0.96;
          // Token/status refreshes leave stationary cards alone. Only changed
          // geometry and newly evidenced nodes need another spatial transition.
          if (updating && previous && Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 &&
            Math.abs(previous.width - box.width) < 0.5 && Math.abs(previous.height - box.height) < 0.5 &&
            Math.abs(Number(previous.opacity) - Number(style.opacity)) < 0.01) return;
          animations.push(card.animate([
            { transform: 'matrix(' + sx + ',0,0,' + sy + ',' + (dx + matrix.e) + ',' + (dy + matrix.f) + ')',
              opacity: previous ? previous.opacity : 0, transformOrigin: 'top left' },
            { transform: style.transform, opacity: style.opacity, transformOrigin: 'top left' }
          ], options));
        });
        before.cards.forEach(function (previous, id) {
          if (visible.has(id)) return;
          var ghost = previous.clone;
          Object.assign(ghost.style, { left: (previous.left - bounds.left - scrollX) + 'px',
            top: (previous.top - bounds.top - scrollY) + 'px', width: previous.width + 'px',
            height: previous.height + 'px', margin: '0', minWidth: '0', maxHeight: 'none' });
          ghosts.appendChild(ghost);
          animations.push(ghost.animate([{ opacity: previous.opacity, transform: 'scale(1)' },
            { opacity: 0, transform: 'scale(0.94)' }], { duration: 220, easing: 'ease-out', fill: 'both' }));
        });
        if (Math.abs(before.height - bounds.height) > 1) {
          animations.push(meshWrap.animate([{ height: before.height + 'px' }, { height: bounds.height + 'px' }], options));
        }
        if (!animations.length) {
          ghosts.remove();
          meshWrap.removeAttribute('data-view-transition');
          return Promise.resolve(true);
        }
        return new Promise(function (resolve) {
          var current = { animations: animations, ghosts: ghosts, resolve: resolve };
          meshViewTransition = current;
          if (updating) {
            // Read the moving cards' actual rectangles so arrows and hit areas
            // stay attached throughout the live layout change.
            drawEdges(lastNodeStates);
            animateEdgesFor(options.duration + 40);
          }
          Promise.allSettled(animations.map(function (animation) { return animation.finished; })).then(function () {
            if (meshViewTransition === current) finishMeshViewTransition(true);
          });
        });
      }

      function renderLiveTrace(trace) {
        var id = selectedTaskId, version = taskSelectionVersion;
        var before = taskLayout && taskLayout.id === id && trace && trace.task && trace.task.id === id &&
          !pendingTaskId && !meshViewTransition && !replayCtrl && !reduceMotion.matches ? captureMeshView() : null;
        if (!before) { renderTrace(trace); return; }
        transitionMeshView(before, function () { renderTrace(trace); }, 'update').then(function (completed) {
          if (!completed || version !== taskSelectionVersion || selectedTaskId !== id || replayCtrl) return;
          // SSE may advance while cards are moving. Coalesce those snapshots,
          // then present the newest one even if no further event arrives.
          var latest = traceCache[id];
          if (latest && traceViewChanged(trace, latest)) renderLiveTrace(latest);
        });
      }

      function inspectEdge(from, to, count) {
        var trace = traceCache[selectedTaskId];
        if (!trace || count < 1) return;
        if (replayCtrl && !replayCtrl.paused) {
          replayCtrl.pause();
          updateReplayButtons();
        }
        var same = selectedEdge && selectedEdge.from === from && selectedEdge.to === to;
        selectedEdge = same ? null : { from: from, to: to };
        selectedLogIdx = -1;
        selectedNodeId = '';
        visibleEvents = tracePageSize;
        renderEvents(trace.events.slice().reverse(), trace.task, trace.passport);
        drawEdges(lastNodeStates);
        var first = selectedEdge && eventList.querySelector('.ev-row');
        if (first) {
          first.focus({ preventScroll: true });
          edgeFilter.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'nearest' });
        }
      }
      function activateEdge(event) {
        var target = event.target.closest('[data-from][data-to]');
        if (!target || !selectedTaskId) return;
        if (event.type === 'keydown') {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
        }
        inspectEdge(target.dataset.from, target.dataset.to, Number(target.dataset.count || 0));
      }
      meshSvg.addEventListener('click', activateEdge);
      meshSvg.addEventListener('keydown', activateEdge);
      clearEdgeFilter.addEventListener('click', function () {
        if (selectedEdge) inspectEdge(selectedEdge.from, selectedEdge.to, 1);
        var first = eventList.querySelector('.ev-row');
        if (first) first.focus({ preventScroll: true });
      });

      function resetEdgeInspection() {
        selectedEdge = null;
        edgeFilter.hidden = true;
        visibleEvents = tracePageSize;
      }

      function updateReplayButtons() {
        document.body.classList.toggle('replay-paused', Boolean(replayCtrl && replayCtrl.paused));
        if (pauseBtn) {
          pauseBtn.hidden = !replayCtrl;
          pauseBtn.textContent = (replayCtrl && replayCtrl.paused) ? '▶ 继续' : '⏸ 暂停';
        }
        if (skipBtn) skipBtn.hidden = !replayCtrl;
      }
      if (speedBtn) {
        speedBtn.textContent = '速度 ' + SPEED_PRESETS[speedIdx].label;
        speedBtn.addEventListener('click', function () {
          speedIdx = (speedIdx + 1) % SPEED_PRESETS.length;
          speedBtn.textContent = '速度 ' + SPEED_PRESETS[speedIdx].label;
          if (replayCtrl) replayCtrl.changeSpeed();
        });
      }
      if (pauseBtn) {
        pauseBtn.addEventListener('click', function () {
          if (!replayCtrl) return;
          if (replayCtrl.paused && selectedEdge) {
            var trace = replayCtrl.trace;
            resetEdgeInspection();
            renderEvents(trace.events.slice().reverse(), trace.task, trace.passport);
          }
          if (replayCtrl.paused) replayCtrl.resume();
          else replayCtrl.pause();
          updateReplayButtons();
        });
      }
      if (skipBtn) {
        skipBtn.addEventListener('click', function () {
          if (!replayCtrl) return;
          replayCtrl.finish();
        });
      }
      if (flowDetailBtn) {
        flowDetailBtn.addEventListener('click', function () {
          cleanFlowMode = !cleanFlowMode;
          flowDetailBtn.textContent = cleanFlowMode ? '全部连线' : '仅主干连线';
          drawEdges(lastNodeStates);
        });
      }
      if (replayBtn) {
        replayBtn.addEventListener('click', function () {
          if (!selectedTaskId) return;
          finishMeshViewTransition(false);
          var tr = traceCache[selectedTaskId];
          if (tr) playTaskFlow(tr);
        });
      }

      function stopReplay() {
        if (replayCtrl) replayCtrl.cancel();
        replayCtrl = null;
        if (typeof updateReplayButtons === 'function') updateReplayButtons();
      }

      function parsePayload(ev) {
        if (!ev) return null;
        if (ev.payload && typeof ev.payload === 'object') return ev.payload;
        if (ev.payload_json) {
          try { return JSON.parse(ev.payload_json); } catch (_e) { return null; }
        }
        return null;
      }

      function executionNodeId(node, devices) {
        if (!node || node === 'auto' || node === 'local' || node === 'pending-local-node') return '';
        if (['cloud', 'cloud-gate', 'cloud-worker', 'CLOUD-WORKER'].includes(node)) return 'cloud-worker';
        if (devices.some(function (device) { return device.node_id === node && device.node_type === 'cloud-worker'; })) return 'cloud-worker';
        return resolveLocalNodeId(node);
      }

      function resolveEventNodeId(ev, task, pp) {
        if (!ev) return '';
        var p = parsePayload(ev);
        if (ev.module === 'mcp-ingress' || ev.module === 'mailbox-api') return 'mcp-ingress';
        if (ev.module === 'github-webhook') return 'github-webhook';
        if (ev.module === 'light-worker') return 'cloud-worker';
        if (ev.module === 'persona' || ev.module === 'prompt-assembler') return 'persona';
        if (ev.module === 'skills') return 'skills';
        if (ev.module === 'scheduler') return 'scheduler';
        if (ev.module === 'memory') return 'memory';
        if (ev.module === 'cloud-light') return 'cloud-light';
        if (ev.module === 'passport-p') return 'passport-p';
        if (ev.module === 'passport-team') return 'passport-team';
        if (ev.layer === 'gateway') {
          var attached = pp && (!ev.passport_id || pp.id === ev.passport_id);
          var mg = (p && (p.model_group || p.model)) || '';
          if (NODE_NAMES[mg]) return mg;
          if (attached && NODE_NAMES[pp.model_group]) return pp.model_group;
        }
        if (ev.layer === 'execution') {
          // Hook modules identify tools. Their execution device comes from the event or its passport.
          var eventDevice = (p && p.node_id) || (ev.module && !ev.module.startsWith('claude-') ? ev.module : '');
          var matchingPassport = pp && (!ev.passport_id || pp.id === ev.passport_id);
          return executionNodeId(eventDevice || (matchingPassport && pp.node_id), nodes);
        }
        if (ev.module === 'mailbox-inbox') return 'mailbox-inbox';
        if (ev.module === 'github-pr') return 'github-pr';
        if (ev.layer === 'delivery') return '';
        if (ev.layer === 'ingress') return (task && task.source === 'mailbox') ? 'mcp-ingress' : 'github-webhook';
        return NODE_NAMES[ev.module] ? ev.module : '';
      }

      function cleanSummaryText(str) {
        return String(str || '')
          .replace(/\\|[\\s:-]+\\|/g, ' ')
          .replace(/\\|/g, ' ')
          .replace(/#+\\s*/g, '')
          .replace(/\\x60+/g, '')
          .replace(/\\s+/g, ' ')
          .trim();
      }

      function formatEventSummary(ev) {
        var p = parsePayload(ev);
        var supervisionNames = { supervision_started: 'Nera 检查中', supervision_completed: 'Nera 已复核',
          supervision_applied: '已接收 Nera 纠偏', supervision_deferred: 'Nera 检查待重试' };
        var parts = [supervisionNames[ev.event] || ev.event || 'event'];
        if (p) {
          if (p.request_purpose === 'supervision') parts.push('Nera 监督调用');
          if (p.action) parts.push(({ continue: '继续执行', correct: '纠正方向', request_clarification: '明确阻塞' })[p.action] || p.action);
          if (p.model_group) parts.push('模型组 ' + p.model_group);
          if (p.model && p.model !== p.model_group) parts.push('模型 ' + p.model);
          if (ev.layer === 'gateway' && ev.event === 'completed') {
            if (p.http_status) parts.push('HTTP ' + p.http_status);
            parts.push('供应商 ' + (p.provider || '未知'));
            parts.push('回退 ' + (typeof p.fallback === 'boolean' ? (p.fallback ? '是' : '否') : '未知'));
          }
          if (p.total_tokens) parts.push(p.total_tokens + ' tok');
          if (p.stage) parts.push('阶段 ' + p.stage);
          if (p.label) parts.push('标签 ' + p.label);
          if (p.issue) parts.push('#' + p.issue);
          if (p.email_sent) parts.push('已发邮件');
          if (p.outcome) parts.push('结果 ' + p.outcome);
          var errMsg = p.error || p.reason || p.summary || p.accept_report || p.message;
          if (errMsg) parts.push('详情: ' + cleanSummaryText(errMsg).slice(0, 120));
        }
        return parts.join(' · ');
      }

      function syncNodeAndLogHighlights() {
        document.querySelectorAll('.m-node').forEach(function (el) {
          var nid = el.getAttribute('data-node');
          el.classList.toggle('is-node-focused', Boolean(selectedNodeId && nid === selectedNodeId));
        });
        var rows = eventList.querySelectorAll('.ev-row:not(.is-summary)');
        var firstMatch = null;
        rows.forEach(function (row, idx) {
          var rowNode = row.getAttribute('data-node-id') || '';
          row.classList.toggle('is-log-selected', selectedLogIdx === idx);
          if (selectedNodeId && selectedLogIdx === -1) {
            var matched = rowNode === selectedNodeId;
            row.classList.toggle('is-node-matched', matched);
            row.classList.toggle('is-node-unmatched', !matched);
            if (matched && !firstMatch) firstMatch = row;
          } else {
            row.classList.remove('is-node-matched', 'is-node-unmatched');
          }
        });
        if (firstMatch && typeof firstMatch.scrollIntoView === 'function') {
          firstMatch.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'nearest' });
        }
      }

      var lastFlowEdges = [];
      var pathCache = { key: '', paths: new Map() };
      var countLayoutCache = null;

      function taskPathsForGrid(svgBounds, edges) {
        var rects = [];
        meshWrap.querySelectorAll('.m-node:not(.is-hidden)').forEach(function (card) {
          var box = card.getBoundingClientRect();
          if (box.width < 2 || box.height < 2) return;
          rects.push({ id: card.dataset.node, x: box.left - svgBounds.left,
            y: box.top - svgBounds.top, width: box.width, height: box.height, labelTop: 20 });
        });
        var key = JSON.stringify([svgBounds.width, svgBounds.height, rects, edges.map(function (edge) { return [edge.from, edge.to]; })]);
        if (key !== pathCache.key) {
          pathCache = { key: key, paths: routeTaskEdges(rects, edges, svgBounds) };
        }
        return pathCache.paths;
      }

      function drawEdges(nodeStates, flowEdges) {
        if (!meshWrap || !meshSvg) return;
        if (flowEdges !== undefined) lastFlowEdges = flowEdges || [];
        if (pendingTaskId || (meshViewTransition && meshWrap.dataset.viewTransition !== 'update')) return;
        var wrapRect = meshSvg.getBoundingClientRect();
        var svgW = Math.max(1, wrapRect.width);
        var svgH = Math.max(1, wrapRect.height);
        meshSvg.setAttribute('viewBox', '0 0 ' + svgW + ' ' + svgH);
        var focusedEdge = meshSvg.contains(document.activeElement) ? document.activeElement.dataset : null;
        while (meshSvg.firstChild) meshSvg.removeChild(meshSvg.firstChild);

        var defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
        [
          ['arrow-idle', 'rgba(142,142,147,0.55)'],
          ['arrow-visited', '#34c759'],
          ['arrow-active', '#0a84ff'],
          ['arrow-reverse', '#ff9f0a'],
          ['arrow-error', '#ff3b30'],
          ['arrow-task-forward', 'var(--path-forward)'], ['arrow-task-reverse', 'var(--path-reverse)'],
          ['arrow-task-step', 'var(--path-step)'], ['arrow-task-reverse-step', 'var(--path-reverse-step)'],
          ['arrow-task-muted', 'var(--path-muted)'], ['arrow-task-error', 'var(--path-error)']
        ].forEach(function (item) {
          var marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
          marker.setAttribute('id', item[0]);
          marker.setAttribute('viewBox', '0 0 9 9');
          marker.setAttribute('refX', '0.5');
          marker.setAttribute('refY', '4.5');
          marker.setAttribute('markerWidth', '8');
          marker.setAttribute('markerHeight', '8');
          marker.setAttribute('markerUnits', 'userSpaceOnUse');
          marker.setAttribute('orient', 'auto');
          var poly = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          poly.setAttribute('d', 'M 0 1.2 L 8 4.5 L 0 7.8 z');
          poly.setAttribute('fill', item[1]);
          marker.appendChild(poly);
          defs.appendChild(marker);
        });
        meshSvg.appendChild(defs);

        var hasSelection = Boolean(selectedTaskId);
        var itemsToDraw = [];
        if (hasSelection) {
          var isPingPong = function (e) {
            if (e.current || e.state === 'error' || e.errors > 0) return false;
            if (e.reverse) return true;
            var isGw = function (id) { return String(id || '').indexOf('group/') === 0; };
            return (e.from === 'persona' && isGw(e.to)) || (isGw(e.from) && e.to === 'persona')
              || (isGw(e.from) && isGw(e.to));
          };
          (lastFlowEdges || []).forEach(function (edge) {
            if (typeof cleanFlowMode !== 'undefined' && cleanFlowMode && isPingPong(edge)) return;
            var appearance = taskEdgeAppearance(edge);
            itemsToDraw.push({
              from: edge.from, to: edge.to, count: edge.count, totalCount: edge.totalCount, state: edge.state, current: edge.current === true,
              cls: appearance.cls, markerId: appearance.markerId, forceRev: edge.reverse === true
            });
          });
        } else {
          var effectiveEdges = EDGES.slice();
          document.querySelectorAll('.m-node[data-dynamic-device="1"]').forEach(function (el) {
            var dynId = el.getAttribute('data-node');
            if (dynId) effectiveEdges.push(
              ['group/coding-heavy', dynId], ['group/coding-fast', dynId], ['group/idle-bg', dynId],
              [dynId, 'mailbox-inbox'], [dynId, 'github-pr'], [dynId, 'memory']
            );
          });
          effectiveEdges.forEach(function (pair) {
            var a = nodeStates[pair[0]] || 'idle', b = nodeStates[pair[1]] || 'idle';
            var state = a === 'idle' || b === 'idle' ? 'idle' : (a === 'error' || b === 'error' ? 'error' : (a === 'active' || b === 'active' ? 'active' : 'visited'));
            itemsToDraw.push({ from: pair[0], to: pair[1], cls: state === 'idle' ? 'mesh-edge' : 'mesh-edge is-' + state,
              markerId: 'arrow-' + state, forceRev: false });
          });
        }

        // Compute port slots per (node, side) sorted by opposite-end Y so fan-out/fan-in lines never twist
        var taskPaths = hasSelection && taskLayout ? taskPathsForGrid(wrapRect, itemsToDraw) : null;
        var wrapped = !taskPaths && window.matchMedia('(max-width: 980px)').matches;
        var layoutRows = new Map();
        if (wrapped) {
          document.querySelectorAll('.mesh-col:not(.is-col-empty)').forEach(function (col) {
            var bounds = col.getBoundingClientRect();
            var row = layoutRows.get(bounds.top) || { top: bounds.top - wrapRect.top, bottom: 0 };
            row.bottom = Math.max(row.bottom, bounds.bottom - wrapRect.top);
            layoutRows.set(bounds.top, row);
          });
        }
        var portBuckets = Object.create(null);
        var resolvedItems = [];
        var topBusItems = [];
        var botBusItems = [];
        itemsToDraw.forEach(function (item) {
          var a = document.querySelector('.m-node[data-node="' + item.from + '"]');
          var b = document.querySelector('.m-node[data-node="' + item.to + '"]');
          if (!a || !b || a.classList.contains('is-hidden') || b.classList.contains('is-hidden')) return;
          var ar = a.getBoundingClientRect();
          var br = b.getBoundingClientRect();
          if (ar.width < 2 || br.width < 2 || ar.height < 2 || br.height < 2) return;
          var ax = ar.left + ar.width / 2;
          var bx = br.left + br.width / 2;
          var ay = ar.top + ar.height / 2 - wrapRect.top;
          var by = br.top + br.height / 2 - wrapRect.top;
          var sameCol = Math.abs(ax - bx) < 24;
          var colSpan = Math.abs(bx - ax);
          var isReverse = !sameCol && ax > bx;
          var isLongSpan = !sameCol && colSpan > Math.max(ar.width, br.width) * 1.65;
          var isBusEdge = isLongSpan;
          var outSide = sameCol ? 'right' : (ax < bx ? 'right' : 'left');
          var inSide = sameCol ? 'right' : (ax < bx ? 'left' : 'right');
          var outKey = item.from + ':' + outSide;
          var inKey = item.to + ':' + inSide;
          var sourceRow = wrapped ? layoutRows.get(a.closest('.mesh-col').getBoundingClientRect().top) : null;
          var entry = {
            sourceRow: sourceRow, item: item, ar: ar, br: br, ay: ay, by: by, colSpan: colSpan,
            sameCol: sameCol, isBusEdge: isBusEdge, busSide: isReverse ? 'bottom' : 'top', busIdx: -1,
            outSide: outSide, inSide: inSide, outKey: outKey, inKey: inKey
          };
          (portBuckets[outKey] = portBuckets[outKey] || []).push(entry);
          (portBuckets[inKey] = portBuckets[inKey] || []).push(entry);
          if (isBusEdge) {
            if (isReverse) botBusItems.push(entry);
            else topBusItems.push(entry);
          }
          resolvedItems.push(entry);
        });

        // Sort each side's arches by span ascending so shorter spans nest cleanly inside longer arches
        [topBusItems, botBusItems].forEach(function (list) {
          list.sort(function (u, v) {
            if (Math.abs(u.colSpan - v.colSpan) > 20) return u.colSpan - v.colSpan;
            return (u.ay + u.by) - (v.ay + v.by);
          });
          list.forEach(function (b, i) { b.busIdx = i; });
        });

        Object.keys(portBuckets).forEach(function (key) {
          portBuckets[key].sort(function (u, v) {
            var uOtherY = (u.outKey === key) ? u.by : u.ay;
            var vOtherY = (v.outKey === key) ? v.by : v.ay;
            if (Math.abs(uOtherY - vOtherY) > 1) return uOtherY - vOtherY;
            return (u.item.forceRev ? 0 : 1) - (v.item.forceRev ? 0 : 1);
          });
        });

        function portOffset(bucketKey, entry) {
          var list = portBuckets[bucketKey] || [entry];
          if (list.length <= 1) return 0;
          var idx = list.indexOf(entry);
          var spread = Math.min(10, 34 / Math.max(1, list.length - 1));
          return (idx - (list.length - 1) / 2) * spread;
        }

        var minNodeTop = svgH;
        var maxNodeBottom = 0;
        document.querySelectorAll('.m-node:not(.is-hidden)').forEach(function (el) {
          var rect = el.getBoundingClientRect();
          if (rect.height < 4) return;
          minNodeTop = Math.min(minNodeTop, rect.top - wrapRect.top);
          maxNodeBottom = Math.max(maxNodeBottom, rect.bottom - wrapRect.top);
        });
        if (minNodeTop >= svgH) minNodeTop = 60;
        if (maxNodeBottom <= 0) maxNodeBottom = svgH - 60;
        var topFloor = 38;
        var botCeil = svgH - 12;

        var badgeEdges = [];
        resolvedItems.forEach(function (r, idx) {
          var ar = r.ar;
          var br = r.br;
          var isIdle = r.item.cls === 'mesh-edge';
          var edgeCls = r.item.cls + (r.isBusEdge && isIdle ? ' is-bus-idle' : '');
          var showArrow = edgeCls.indexOf('is-dimmed') === -1 && !(r.isBusEdge && isIdle);
          var tipLen = showArrow ? 8.5 : 1;
          var outOff = portOffset(r.outKey, r);
          var inOff = portOffset(r.inKey, r);
          var y1 = r.ay + outOff;
          var y2 = r.by + inOff;
          var x1 = (r.outSide === 'right' ? (ar.right - wrapRect.left + 1) : (ar.left - wrapRect.left - 1));
          var x2 = (r.inSide === 'left' ? (br.left - wrapRect.left - tipLen) : (br.right - wrapRect.left + tipLen));

          var d;
          if (taskPaths) {
            d = taskPaths.get(r.item.from + '->' + r.item.to);
            if (!d) return;
          } else if (wrapped && r.sourceRow) {
            // Card sides open onto the grid gutters. Cross a row only in the gap above or below its tallest column.
            var offsetOut = r.outSide === 'right' ? 1 : -1;
            var offsetIn = r.inSide === 'right' ? 1 : -1;
            var sourceGutter = (offsetOut === 1 ? ar.right : ar.left) - wrapRect.left + 9 * offsetOut;
            var destGutter = (offsetIn === 1 ? br.right : br.left) - wrapRect.left + 9 * offsetIn;
            var rail = r.by > r.ay ? r.sourceRow.bottom + 5 : r.sourceRow.top - 5;
            rail = Math.max(3, Math.min(svgH - 3, rail));
            d = ['M', x1, y1, 'H', sourceGutter, 'V', rail, 'H', destGutter, 'V', y2, 'H', x2].join(' ');
          } else if (r.sameCol) {
            // Vertical center-to-center connector between cards in the same column (never collides with right-side fan-out)
            var vx = ar.left + ar.width / 2 - wrapRect.left;
            var goingDown = r.by >= r.ay;
            var vy1 = (goingDown ? ar.bottom : ar.top) - wrapRect.top + (goingDown ? 1 : -1);
            var vy2 = (goingDown ? br.top : br.bottom) - wrapRect.top + (goingDown ? -tipLen : tipLen);
            d = 'M ' + vx + ' ' + vy1 + ' L ' + vx + ' ' + vy2;
          } else if (r.isBusEdge) {
            var dirOut = r.outSide === 'right' ? 1 : -1;
            var dirIn = r.inSide === 'left' ? -1 : 1;
            var lane = Math.max(0, r.busIdx);
            var stub = 14 + (lane % 4) * 6;
            var sx = x1 + dirOut * stub;
            var ex = x2 + dirIn * stub;
            var railY;
            if (r.busSide === 'top') {
              railY = Math.max(topFloor + 4, minNodeTop - 14 - lane * 11);
            } else {
              railY = Math.min(botCeil - 4, maxNodeBottom + 16 + lane * 11);
            }
            var hDir = ex >= sx ? 1 : -1;
            var vDir1 = railY >= y1 ? 1 : -1;
            var vDir2 = y2 >= railY ? 1 : -1;
            var r1 = Math.min(8, Math.abs(railY - y1) / 2, Math.abs(ex - sx) / 2);
            var r2 = Math.min(8, Math.abs(y2 - railY) / 2, Math.abs(ex - sx) / 2);
            d = [
              'M', x1, y1,
              'L', (sx - dirOut * 0), y1,
              'Q', sx, y1, sx, (y1 + vDir1 * r1),
              'L', sx, (railY - vDir1 * r1),
              'Q', sx, railY, (sx + hDir * r1), railY,
              'L', (ex - hDir * r2), railY,
              'Q', ex, railY, ex, (railY + vDir2 * r2),
              'L', ex, (y2 - vDir2 * r2),
              'Q', ex, y2, (ex - dirIn * r2), y2,
              'L', x2, y2
            ].join(' ');
          } else {
            var dx = Math.abs(x2 - x1);
            var ctrl = Math.max(24, Math.min(120, dx * 0.48));
            var c1x = r.outSide === 'right' ? (x1 + ctrl) : (x1 - ctrl);
            var c2x = r.inSide === 'left' ? (x2 - ctrl) : (x2 + ctrl);
            d = 'M ' + x1 + ' ' + y1 + ' C ' + c1x + ' ' + y1 + ', ' + c2x + ' ' + y2 + ', ' + x2 + ' ' + y2;
          }

          var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', d);
          path.setAttribute('class', edgeCls);
          path.setAttribute('data-from', r.item.from);
          path.setAttribute('data-to', r.item.to);
          if (r.item.state) {
            path.setAttribute('data-state', r.item.state);
            path.setAttribute('data-count', String(r.item.count));
            if (r.item.current) path.setAttribute('data-current', 'true');
            if (selectedEdge && selectedEdge.from === r.item.from && selectedEdge.to === r.item.to) {
              path.classList.add('is-edge-selected');
            }
          }
          if (showArrow) path.setAttribute('marker-end', 'url(#' + r.item.markerId + ')');
          meshSvg.appendChild(path);
          if (hasSelection) {
            var hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            hit.setAttribute('class', 'edge-hit');
            hit.setAttribute('d', d);
            hit.dataset.from = r.item.from;
            hit.dataset.to = r.item.to;
            hit.dataset.count = String(r.item.count);
            hit.setAttribute('role', 'button');
            hit.setAttribute('tabindex', r.item.count > 0 ? '0' : '-1');
            hit.setAttribute('aria-disabled', String(r.item.count === 0));
            hit.setAttribute('aria-label', (NODE_NAMES[r.item.from] || r.item.from) + ' 到 ' +
              (NODE_NAMES[r.item.to] || r.item.to) + '，查看流转日志');
            meshSvg.appendChild(hit);
            if (r.item.count > 0 && focusedEdge && focusedEdge.from === hit.dataset.from && focusedEdge.to === hit.dataset.to) {
              hit.focus({ preventScroll: true });
            }
          }

          if (r.item.totalCount > 1 && showArrow) badgeEdges.push({ edge: r.item, path: path });
        });
        if (badgeEdges.length) drawEdgeCounts(badgeEdges, wrapRect, svgW, svgH);
      }

      function placeEdgeCounts(routes, obstacles, bounds) {
        var placed = [];
        function blocks(a, b, pad) {
          return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x &&
            a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
        }
        function fits(r) {
          return r.x >= 2 && r.y >= 2 && r.x + r.w <= bounds.width - 2 && r.y + r.h <= bounds.height - 2 &&
            !obstacles.some(function (box) { return blocks(r, box, 2); }) &&
            !placed.some(function (slot) { return blocks(r, slot.box, 5); });
        }
        routes.forEach(function (route) {
          var width = Math.max(20, (String(route.edge.totalCount).length + 1) * 6.5 + 8);
          var length = route.path.getTotalLength();
          if (!length) return;
          var samples = [0.5, 0.34, 0.66, 0.22, 0.78, 0.12, 0.88, 0.42, 0.58, 0.06, 0.94];
          var anchors = samples.map(function (fraction) {
            var at = length * fraction;
            var p = route.path.getPointAtLength(at);
            var before = route.path.getPointAtLength(Math.max(0, at - 1));
            var after = route.path.getPointAtLength(Math.min(length, at + 1));
            var dx = after.x - before.x, dy = after.y - before.y;
            var size = Math.hypot(dx, dy) || 1;
            return { x: p.x, y: p.y, nx: -dy / size, ny: dx / size };
          });
          function slot(x, y, anchor) {
            var box = {x: x - width / 2, y: y - 8, w: width, h: 16};
            if (route.avoid && route.avoid.some(function (segment) { return blocks(box, segment, 1); })) return null;
            return fits(box) ? { route: route, box: box, anchor: anchor } : null;
          }
          var chosen;
          // Stay on the path if possible. Mirrored routes can share a short gap; use
          // opposite normals there, reserving the earlier badge for the whole replay.
          [0, 12, -12, 20, -20, 32, -32].some(function (offset) {
            return anchors.some(function (a) {
              chosen = slot(a.x + offset * a.nx, a.y + offset * a.ny, a);
              return Boolean(chosen);
            });
          });
          if (!chosen) {
            // Search the adjacent free canvas only when every short placement is occupied.
            var best = Infinity;
            for (var y = 11; y <= bounds.height - 10; y += 9) {
              for (var x = width / 2 + 3; x <= bounds.width - width / 2 - 2; x += 10) {
                var a = anchors.reduce(function (nearest, point) {
                  return Math.hypot(x - point.x, y - point.y) < Math.hypot(x - nearest.x, y - nearest.y) ? point : nearest;
                });
                var distance = Math.hypot(x - a.x, y - a.y);
                if (distance >= best) continue;
                var candidate = slot(x, y, a);
                if (candidate) { chosen = candidate; best = distance; }
              }
            }
          }
          if (chosen) placed.push(chosen);
        });
        return placed;
      }

      function drawEdgeCounts(routes, svgRect, width, height) {
        var obstacles = Array.from(meshWrap.querySelectorAll('.m-node:not(.is-hidden), .mesh-controls')).map(function (el) {
          var r = el.getBoundingClientRect();
          return { x: r.left - svgRect.left, y: r.top - svgRect.top, w: r.width, h: r.height };
        }).filter(function (box) { return box.w > 1 && box.h > 1; });
        // Badge reservations are geometric: keep them stable when only the current hop changes.
        var signature = JSON.stringify([obstacles, routes.map(function (route) {
          return [route.edge.from, route.edge.to, String(route.edge.totalCount).length];
        })]);
        if (!countLayoutCache || countLayoutCache.paths !== pathCache.paths || countLayoutCache.signature !== signature) {
          var lines = Array.from(meshSvg.querySelectorAll('.is-task-path')).map(function (path) {
            var length = path.getTotalLength();
            var intervals = Math.max(1, Math.ceil(length / 5));
            var segments = [];
            var previous = path.getPointAtLength(0);
            for (var step = 1; step <= intervals; step++) {
              var point = path.getPointAtLength(length * step / intervals);
              segments.push({ x: Math.min(previous.x, point.x) - 1.5, y: Math.min(previous.y, point.y) - 1.5,
                w: Math.abs(previous.x - point.x) + 3, h: Math.abs(previous.y - point.y) + 3 });
              previous = point;
            }
            return { path: path, segments: segments };
          });
          routes.forEach(function (route) {
            route.avoid = lines.filter(function (line) { return line.path !== route.path; })
              .flatMap(function (line) { return line.segments; });
          });
          var slots = placeEdgeCounts(routes, obstacles, { width: width, height: height });
          var positions = new Map(slots.map(function (slot) {
            return [slot.route.edge.from + '->' + slot.route.edge.to, { box: slot.box, anchor: slot.anchor }];
          }));
          countLayoutCache = { paths: pathCache.paths, signature: signature, positions: positions };
        }
        var svg = 'http://www.w3.org/2000/svg';
        var leaders = document.createDocumentFragment();
        var badges = document.createDocumentFragment();
        routes.forEach(function (route) {
          var edge = route.edge;
          var slot = countLayoutCache.positions.get(edge.from + '->' + edge.to);
          if (edge.count < 2 || !slot) return;
          var muted = edge.state === 'trail' || edge.state === 'upcoming';
          var box = slot.box, anchor = slot.anchor;
          var x = Math.max(box.x, Math.min(box.x + box.w, anchor.x));
          var y = Math.max(box.y, Math.min(box.y + box.h, anchor.y));
          if (Math.hypot(anchor.x - x, anchor.y - y) > 1) {
            var leader = document.createElementNS(svg, 'line');
            leader.setAttribute('class', 'edge-count-leader' + (muted ? ' is-muted' : ''));
            leader.setAttribute('stroke', 'var(--path-' + edge.markerId.slice('arrow-task-'.length) + ')');
            leader.setAttribute('x1', anchor.x); leader.setAttribute('y1', anchor.y);
            leader.setAttribute('x2', x); leader.setAttribute('y2', y);
            leader.setAttribute('data-from', edge.from); leader.setAttribute('data-to', edge.to);
            leaders.appendChild(leader);
          }
          var g = document.createElementNS(svg, 'g');
          g.setAttribute('class', 'edge-count' + (muted ? ' is-muted' : ''));
          g.setAttribute('data-from', edge.from); g.setAttribute('data-to', edge.to);
          g.setAttribute('data-count', String(edge.count));
          var rect = document.createElementNS(svg, 'rect');
          rect.setAttribute('class', 'edge-badge-bg'); rect.setAttribute('rx', '8');
          rect.setAttribute('x', box.x); rect.setAttribute('y', box.y);
          rect.setAttribute('width', box.w); rect.setAttribute('height', box.h);
          var label = document.createElementNS(svg, 'text');
          label.setAttribute('class', 'edge-badge-txt');
          label.setAttribute('x', box.x + box.w / 2); label.setAttribute('y', box.y + box.h / 2);
          label.textContent = '×' + edge.count;
          g.appendChild(rect); g.appendChild(label); badges.appendChild(g);
        });
        meshSvg.appendChild(leaders);
        meshSvg.appendChild(badges);
      }

      var edgeAnimRaf = 0;
      function animateEdgesFor(durationMs) {
        if (reduceMotion.matches || pendingTaskId || (meshViewTransition && meshWrap.dataset.viewTransition !== 'update') || (replayCtrl && replayCtrl.paused)) return;
        if (edgeAnimRaf) cancelAnimationFrame(edgeAnimRaf);
        var start = performance.now();
        function tick(now) {
          drawEdges(lastNodeStates);
          if (now - start < durationMs) {
            edgeAnimRaf = requestAnimationFrame(tick);
          } else {
            edgeAnimRaf = 0;
          }
        }
        edgeAnimRaf = requestAnimationFrame(tick);
      }

      var lastHiddenSig = '';
      var lastDimUnused = false;
      var lastUsedSet = null;
      var taskLayout = null;
      var taskGridKey = '';

      function prepareTaskLayout(trace) {
        var hops = taskFlowHops(trace.events, trace.task, trace.passport);
        var ids = new Set(hops.map(function (hop) { return hop.node; }));
        var ingressId = trace.task.source === 'mailbox' ? 'mcp-ingress' : 'github-webhook';
        var prefix = ids.has(ingressId) ? [] : [ingressId];
        var protocolId = trace.passport && { 'cloud-light': 'cloud-light', 'claude-p': 'passport-p', 'claude-team': 'passport-team' }[trace.passport.engine];
        if (protocolId) ids.add(protocolId);
        Object.keys(buildTaskUsedSet(trace.events, trace.task, trace.passport)).forEach(function (id) { ids.add(id); });
        taskLayout = { id: trace.task.id, order: prefix.concat(Array.from(ids)),
          edges: buildFlowEdgesFromEvents(trace.events, trace.task, trace.passport, undefined, hops) };
        meshWrap.dataset.taskLayout = '';
      }

      function reflowTaskLayout() {
        if (!taskLayout) return;
        var grid = meshWrap.querySelector('.mesh-cols');
        var panelStyle = getComputedStyle(meshWrap);
        var width = meshWrap.clientWidth - parseFloat(panelStyle.paddingLeft) - parseFloat(panelStyle.paddingRight);
        if (width <= 0) return;
        var cards = new Map();
        grid.querySelectorAll('.m-node:not(.is-hidden)').forEach(function (card) {
          if (card.style.display !== 'none') cards.set(card.dataset.node, card);
        });
        var ordered = Array.from(new Set(taskLayout.order.concat(Array.from(cards.keys())))).filter(function (id) { return cards.has(id); });
        var key = JSON.stringify([taskLayout.id, Math.round(width), ordered, taskLayout.edges.map(function (edge) { return [edge.from, edge.to, edge.count]; })]);
        if (key === taskGridKey) return;
        var layout = layoutTaskNodes(ordered, taskLayout.edges, width);
        grid.style.setProperty('--task-tracks', String(2 * layout.columns));
        grid.style.setProperty('--task-grid-width', (274 * layout.columns) + 'px');
        grid.dataset.columns = String(layout.columns);
        grid.dataset.rows = String(layout.rowCount);
        layout.rows.forEach(function (slot) {
          var card = cards.get(slot.id);
          card.dataset.layerName = card.closest('.mesh-col').dataset.layerName;
          card.style.setProperty('--task-row', String(slot.row));
          card.style.setProperty('--task-track', String(slot.track));
        });
        taskGridKey = key;
      }

      function applyNodes(nodeStates, labels, dimUnused, flowEdges, usedSet) {
        if (!dimUnused && taskLayout) {
          taskLayout = null;
          taskGridKey = '';
          meshWrap.removeAttribute('data-task-layout');
        }
        lastNodeStates = nodeStates || {};
        lastNodeLabels = labels || {};
        lastDimUnused = dimUnused;
        lastUsedSet = usedSet;
        var hiddenSig = [];
        document.querySelectorAll('.m-node').forEach(function (el) {
          var id = el.getAttribute('data-node');
          var st = nodeStates[id] || 'idle';
          var isUsed = usedSet ? Boolean(usedSet[id]) : (st !== 'idle');
          el.tabIndex = dimUnused && !isUsed ? -1 : 0;
          el.classList.remove('is-active', 'is-visited', 'is-error', 'is-dimmed', 'is-hidden');
          if (dimUnused && !isUsed) {
            el.classList.add('is-hidden');
            hiddenSig.push(id);
          } else if (st === 'active') {
            el.classList.add('is-active');
          } else if (st === 'visited') {
            el.classList.add('is-visited');
          } else if (st === 'error') {
            el.classList.add('is-error');
          } else if (dimUnused) {
            el.classList.add('is-dimmed');
          }
          var liveEl = document.getElementById('live-' + id);
          if (liveEl && labels[id]) liveEl.textContent = labels[id];
        });
        document.querySelectorAll('.mesh-col').forEach(function (col) {
          var anyVisible = col.querySelector('.m-node:not(.is-hidden)');
          col.classList.toggle('is-col-empty', !anyVisible);
        });
        var sig = hiddenSig.join(',');
        if (dimUnused) reflowTaskLayout();
        drawEdges(nodeStates, flowEdges);
        if (!taskLayout && sig !== lastHiddenSig) {
          lastHiddenSig = sig;
          animateEdgesFor(680);
        }
        syncNodeAndLogHighlights();
      }

      function renderNodeBadge() {
        var online = nodes.filter(function (n) { return n.online; });
        nodeBadge.classList.add('is-cluster');
        if (online.length === 0) {
          nodeBadge.textContent = 'NERA设备集群 (0 在线)';
        } else {
          var active = online.reduce(function (s, n) { return s + (n.active_workers || 0); }, 0);
          var max = online.reduce(function (s, n) { return s + (n.max_workers || 6); }, 0);
          nodeBadge.textContent = 'NERA设备集群 (' + online.length + ' 在线 · ' + active + '/' + max + ')';
        }
      }

      function renderTaskPills() {
        while (taskStrip.firstChild) taskStrip.removeChild(taskStrip.firstChild);
        var lbl = document.createElement('div');
        lbl.className = 'strip-label';
        lbl.textContent = '最近任务追踪';
        taskStrip.appendChild(lbl);

        var body = document.createElement('div');
        body.className = 'strip-body';

        var allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.className = 'mode-reset-btn' + (selectedTaskId === '' ? ' is-selected' : '');
        allBtn.textContent = '全部实时监控';
        allBtn.addEventListener('click', function () { selectTask(''); });
        body.appendChild(allBtn);

        var divider = document.createElement('span');
        divider.className = 'strip-divider';
        body.appendChild(divider);

        var taskWrap = document.createElement('div');
        taskWrap.className = 'strip-tasks';
        body.appendChild(taskWrap);
        taskStrip.appendChild(body);

        for (var idx = 0; idx < recentTasks.length && idx < 24; idx++) {
          var t = recentTasks[idx];
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'task-pill' + (selectedTaskId === t.id ? ' is-selected' : '');
          btn.title = selectedTaskId === t.id ? '再次点击收起返回全部实时监控' : (t.title || t.id);
          var dot = document.createElement('span');
          dot.className = 't-dot ' + t.status;
          var ts = t.updated_at || t.created_at;
          var hhmm = ts ? new Date(ts).toTimeString().slice(0, 5) : '--:--';
          var seq = document.createElement('span');
          seq.className = 'pill-seq';
          seq.textContent = '#' + (idx + 1) + ' ' + hhmm;
          var shortTitle = (t.title || t.id).replace(/^\[[^\]]+\]\s*/, '').slice(0, 14);
          var span = document.createElement('span');
          span.textContent = shortTitle;
          btn.appendChild(dot);
          btn.appendChild(seq);
          btn.appendChild(span);
          (function (taskId) {
            btn.addEventListener('click', function () {
              selectTask(selectedTaskId === taskId ? '' : taskId);
            });
          }(t.id));
          taskWrap.appendChild(btn);
        }
        // Measure the completed layout before trimming: centered pills with
        // different font metrics can have different tops within the same row.
        var firstRect = taskWrap.firstElementChild && taskWrap.firstElementChild.getBoundingClientRect();
        if (taskWrap.children.length > 0 && (!firstRect || firstRect.height === 0)) {
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(renderTaskPills);
          return;
        }
        var wrapTop = taskWrap.getBoundingClientRect().top;
        var rowCenters = [];
        var overflowButtons = Array.from(taskWrap.children).filter(function (btn) {
          var rect = btn.getBoundingClientRect();
          var center = rect.top + rect.height / 2 - wrapTop;
          var row = rowCenters.findIndex(function (value) { return Math.abs(value - center) <= 2; });
          if (row === -1) {
            row = rowCenters.length;
            rowCenters.push(center);
          }
          return row >= 3;
        });
        overflowButtons.forEach(function (btn) { taskWrap.removeChild(btn); });
      }

      function formatDuration(ms) {
        if (!ms || ms < 0) return '';
        if (ms < 1000) return ms + 'ms';
        var s = ms / 1000;
        if (s < 60) return s.toFixed(1) + 's';
        return Math.floor(s / 60) + 'm' + Math.round(s % 60) + 's';
      }

      function renderTaskSummaries() {
        edgeFilter.hidden = true;
        while (eventList.firstChild) eventList.removeChild(eventList.firstChild);
        var summaries = historyRows || recentTasks;
        historyMessage.hidden = Boolean(summaries.length);
        historyMessage.textContent = '没有符合条件的任务';
        more.hidden = !historyCursor;
        more.textContent = '加载更多任务';
        summaries.forEach(function (task) {
          var tid = task.id;
          var g = { task: task, eventCount: task.event_count || 0, firstTs: task.first_event_ts || task.created_at,
            lastTs: task.last_event_ts || task.updated_at, tokens: task.used_tokens || 0,
            toolCalls: task.tool_calls || 0, requests: task.requests || 0 };
          var row = document.createElement('div');
          var hasErr = ['failed','gate_failed','waiting_clarification'].includes(task.status);
          row.className = 'ev-row is-summary' + (hasErr ? ' is-error' : '');
          row.tabIndex = 0;
          row.setAttribute('role', 'button');
          var tsEl = document.createElement('span');
          tsEl.textContent = g.lastTs ? new Date(g.lastTs).toTimeString().slice(0, 8) : '--:--:--';
          var stEl = document.createElement('span');
          stEl.className = 'ev-layer ev-status';
          stEl.textContent = g.task.status || 'active';
          stEl.title = stEl.textContent;
          var idEl = document.createElement('span');
          idEl.className = 'ev-id';
          idEl.title = tid;
          idEl.textContent = tid;

          var metricsEl = document.createElement('span');
          metricsEl.className = 'ev-metrics';
          var dur = formatDuration((g.lastTs && g.firstTs && g.lastTs > g.firstTs) ? (g.lastTs - g.firstTs) : 0);
          if (dur) {
            var c1 = document.createElement('span');
            c1.className = 'ev-metric-chip';
            c1.textContent = '耗时 ' + dur;
            metricsEl.appendChild(c1);
          }
          var c2 = document.createElement('span');
          c2.className = 'ev-metric-chip';
          c2.textContent = (g.tokens >= 1000 ? (g.tokens / 1000).toFixed(1) + 'k' : g.tokens) + ' tok';
          metricsEl.appendChild(c2);
          if (g.toolCalls > 0 || g.requests > 0) {
            var c3 = document.createElement('span');
            c3.className = 'ev-metric-chip';
            c3.textContent = (g.toolCalls ? ('工具 ' + g.toolCalls) : '') + (g.toolCalls && g.requests ? ' · ' : '') + (g.requests ? ('请求 ' + g.requests) : '');
            metricsEl.appendChild(c3);
          }

          var descEl = document.createElement('span');
          var titleText = (g.task.title || tid).slice(0, 22);
          descEl.textContent = g.task.title || tid;
          descEl.title = g.task.title || tid;
          if (/^[【「『（《]/.test(titleText)) descEl.style.textIndent = '-0.48em';
          else if (/^[\[(]/.test(titleText)) descEl.style.textIndent = '-0.12em';
          var metaEl = document.createElement('span');
          metaEl.className = 'ev-meta';
          metaEl.textContent = (g.eventCount ? (g.eventCount + ' 条 · ') : '') + '详单';
          row.appendChild(tsEl); row.appendChild(stEl); row.appendChild(idEl); row.appendChild(metricsEl); row.appendChild(descEl); row.appendChild(metaEl);
          if (tid !== 'sys') row.addEventListener('click', function () { selectTask(tid); });
          eventList.appendChild(row);
        });
      }

      function renderEvents(list, task, pp) {
        while (eventList.firstChild) eventList.removeChild(eventList.firstChild);
        var arrivals = null;
        edgeFilter.hidden = !selectedEdge;
        if (selectedEdge) {
          var hops = taskFlowHops(list.slice().reverse(), task, pp);
          // A paused replay exposes only occurrences reached so far, including repeated returns.
          var passed = replayCtrl && lastFlowEdges.find(function (edge) {
            return edge.from === selectedEdge.from && edge.to === selectedEdge.to;
          });
          arrivals = edgeLogSteps(hops, selectedEdge.from, selectedEdge.to, replayCtrl ? (passed ? passed.count : 0) : Infinity);
          // Keep the detailed log in its original newest-first order.
          list = list.filter(function (event) { return arrivals.has(event); });
          edgeFilterLabel.textContent = (NODE_NAMES[selectedEdge.from] || selectedEdge.from) + ' → ' +
            (NODE_NAMES[selectedEdge.to] || selectedEdge.to) + ' · 共 ' + list.length + ' 次';
        }
        historyMessage.hidden = Boolean(list && list.length);
        historyMessage.textContent = '还没有可显示的事件';
        more.hidden = !list || list.length <= visibleEvents;
        more.textContent = '加载更早事件';
        more.disabled = false;
        (list || []).slice(0, visibleEvents).forEach(function (ev, idx) {
          var nodeId = resolveEventNodeId(ev, task, pp);
          var row = document.createElement('div');
          row.tabIndex = 0;
          row.setAttribute('role', 'button');
          row.className = 'ev-row' + (ev.status === 'error' ? ' is-error' : '');
          if (nodeId) row.setAttribute('data-node-id', nodeId);

          var t = document.createElement('span');
          t.textContent = ev.ts ? new Date(ev.ts).toTimeString().slice(0, 8) : '--:--:--';
          var l = document.createElement('span');
          l.className = 'ev-layer';
          l.textContent = ev.status === 'error' ? '异常' : (ev.layer || 'core');

          var m = document.createElement('span');
          var pill = document.createElement('span');
          pill.className = 'ev-node-pill';
          pill.textContent = (nodeId && NODE_NAMES[nodeId]) ? NODE_NAMES[nodeId] : (ev.module || '-');
          m.appendChild(pill);

          var d = document.createElement('span');
          d.textContent = formatEventSummary(ev);
          if (arrivals) {
            var step = document.createElement('span');
            step.className = 'edge-step';
            step.textContent = '第 ' + arrivals.get(ev) + ' 步';
            row.dataset.step = String(arrivals.get(ev));
            d.prepend(step);
          }
          row.appendChild(t); row.appendChild(l); row.appendChild(m); row.appendChild(d);

          row.addEventListener('click', function () {
            if (selectedLogIdx === idx) {
              selectedLogIdx = -1;
              selectedNodeId = '';
            } else {
              selectedLogIdx = idx;
              selectedNodeId = nodeId;
            }
            syncNodeAndLogHighlights();
          });
          eventList.appendChild(row);
        });
        syncNodeAndLogHighlights();
      }

      function computeGlobalState() {
        if (meshViewTransition) return;
        syncExecutionDeviceNodes();
        var states = {};
        var labels = {
          'mcp-ingress': '待命', 'github-webhook': '待命',
          'persona': '待机', 'skills': '待机', 'scheduler': '巡检调度中', 'memory': '待机', 'cron': '守护中',
          'cloud-light': '待机', 'passport-p': '待机', 'passport-team': '待机',
          'group/nera-brain': (typeof modelGroupsHealth !== 'undefined' && modelGroupsHealth['group/nera-brain'] && modelGroupsHealth['group/nera-brain'].status !== 'idle' && modelGroupsHealth['group/nera-brain'].status !== 'ok') ? (modelGroupsHealth['group/nera-brain'].status === 'down' ? '异常' : '降级') : '待机',
          'group/coding-heavy': (typeof modelGroupsHealth !== 'undefined' && modelGroupsHealth['group/coding-heavy'] && modelGroupsHealth['group/coding-heavy'].status !== 'idle' && modelGroupsHealth['group/coding-heavy'].status !== 'ok') ? (modelGroupsHealth['group/coding-heavy'].status === 'down' ? '异常' : '降级') : '待机',
          'group/coding-fast': (typeof modelGroupsHealth !== 'undefined' && modelGroupsHealth['group/coding-fast'] && modelGroupsHealth['group/coding-fast'].status !== 'idle' && modelGroupsHealth['group/coding-fast'].status !== 'ok') ? (modelGroupsHealth['group/coding-fast'].status === 'down' ? '异常' : '降级') : '待机',
          'group/idle-bg': (typeof modelGroupsHealth !== 'undefined' && modelGroupsHealth['group/idle-bg'] && modelGroupsHealth['group/idle-bg'].status !== 'idle' && modelGroupsHealth['group/idle-bg'].status !== 'ok') ? (modelGroupsHealth['group/idle-bg'].status === 'down' ? '异常' : '降级') : '待机',
          'cloud-worker': cloudWorkerLabel(nodes), 'local-node': '等待设备接入', 'mailbox-inbox': '待命', 'github-pr': '待命'
        };
        var tasksById = Object.create(null);
        activeTasks.concat(recentTasks).forEach(function (t) { if (t && t.id) tasksById[t.id] = t; });
        activeTasks.forEach(function (t) {
          if (!t || !['queued', 'dispatched', 'running', 'accepting', 'retry_pending'].includes(t.status)) return;
          if (t.source === 'github' || t.source === 'github_issue') {
            states['github-webhook'] = 'visited'; labels['github-webhook'] = '已接入';
          } else {
            states['mcp-ingress'] = 'visited'; labels['mcp-ingress'] = 'activated';
          }
          states['scheduler'] = 'visited'; labels['scheduler'] = 'dispatched';
          if (t.long_task_id || t.source === 'long_task_review') {
            states['cron'] = 'visited'; labels['cron'] = '长期守护';
          }
          if (t.target_node === 'cloud') {
            states['persona'] = 'visited'; labels['persona'] = 'NERA-SOUL';
            states['cloud-light'] = 'visited'; labels['cloud-light'] = '云端直出';
          } else {
            states['skills'] = 'visited'; labels['skills'] = '已装配';
            states['passport-p'] = 'visited'; labels['passport-p'] = t.passport_id || 'active';
          }
        });
        allEvents.slice(0, 150).reverse().forEach(function (ev) {
          var task = tasksById[ev.task_id];
          var tStatus = task && task.status;
          var taskDone = !['queued','dispatched','running','accepting','retry_pending'].includes(tStatus);
          var active = !taskDone && ev.event !== 'completed' && ev.status !== 'idle';
          var visited = !taskDone && !active;
          var isRecentErr = ev.status === 'error' && ev.ts && (Date.now() - ev.ts) < 120000;
          if (!active && !visited && !isRecentErr) return;
          var st = isRecentErr ? 'error' : (active ? 'active' : 'visited');
          var p = ev.payload || (ev.payload_json ? (function () { try { return JSON.parse(ev.payload_json); } catch (_e) { return null; } }()) : null);
          if (ev.module === 'mcp-ingress' || ev.module === 'mailbox-api') { states['mcp-ingress'] = st; labels['mcp-ingress'] = ev.event; }
          if (ev.module === 'github-webhook') { states['github-webhook'] = st; labels['github-webhook'] = ev.event; }
          if (ev.module === 'light-worker') { states['cloud-worker'] = st; labels['cloud-worker'] = ev.event || '云端执行'; }
          if (ev.module === 'persona' || ev.module === 'prompt-assembler') { states['persona'] = st; labels['persona'] = 'NERA-SOUL'; }
          if (ev.module === 'skills') { states['skills'] = st; labels['skills'] = '已装配'; }
          if (ev.module === 'scheduler') { states['scheduler'] = st; labels['scheduler'] = ev.event; }
          if (ev.module === 'memory') { states['memory'] = st; labels['memory'] = '已记录验收'; }
          if (ev.module === 'cloud-light') { states['cloud-light'] = st; labels['cloud-light'] = '云端直出'; }
          if (ev.module === 'passport-p') { states['passport-p'] = st; labels['passport-p'] = ev.passport_id || 'active'; }
          if (ev.module === 'passport-team') { states['passport-team'] = st; labels['passport-team'] = ev.passport_id || 'active'; }
          if (ev.layer === 'gateway' && p && (p.model_group || p.model)) {
            var mg = p.model_group || p.model;
            if (labels[mg] !== undefined) { states[mg] = st; labels[mg] = (p.total_tokens ? p.total_tokens + ' tok' : ev.event); }
          }
          if (ev.layer === 'execution') {
            var pp = task && task.passport_id ? { id: task.passport_id, node_id: task.node_id } : null;
            var deviceId = resolveEventNodeId(ev, task, pp);
            if (deviceId) {
              states[deviceId] = st;
              if (deviceId !== 'cloud-worker') labels[deviceId] = ev.module;
            }
          }
          if (ev.module === 'mailbox-inbox') {
            states['mailbox-inbox'] = st;
            labels['mailbox-inbox'] = (p && p.email_sent) ? '已发邮件' : ((p && p.outcome === 'failed') || ev.status === 'error' ? '失败通知' : '已回写');
          }
          if (ev.module === 'github-pr') {
            states['github-pr'] = st;
            labels['github-pr'] = (p && (p.label || p.stage)) ? (p.label || p.stage) : (ev.event || '已更新');
          }
        });
        applyNodes(states, labels, false, []);
      }

      function orderTaskFlowEvents(evs) {
        var ordered = (evs || []).slice().sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
        var attempts = [], attempt = [], passportId = '';
        ordered.forEach(function (ev) {
          if (ev.passport_id && passportId && ev.passport_id !== passportId) { attempts.push(attempt); attempt = []; }
          if (ev.passport_id) passportId = ev.passport_id;
          attempt.push(ev);
        });
        if (attempt.length) attempts.push(attempt);
        return attempts.flatMap(function (events) {
          var lastGateway = -1;
          events.forEach(function (ev, index) { if (ev.layer === 'gateway') lastGateway = index; });
          var deliveryIndex = events.findIndex(function (ev, index) {
            return index > lastGateway && (ev.module === 'mailbox-inbox' || ev.module === 'github-pr');
          });
          if (deliveryIndex < 0) return events;
          while (deliveryIndex > 0) {
            var previous = events[deliveryIndex - 1];
            if (previous.event !== 'completed' || (previous.module !== 'memory' && previous.layer !== 'protocol')) break;
            deliveryIndex -= 1;
          }
          var lateExecution = [];
          var lateProtocol = [];
          var delivery = events.slice(deliveryIndex).filter(function (ev) {
            if (ev.module === 'light-worker' && (ev.status === 'error' || ['error','failed','retry_pending'].includes(ev.event))) { lateExecution.push(ev); return false; }
            if (ev.layer === 'execution' && (ev.event === 'completed' || ev.event === 'error')) { lateExecution.push(ev); return false; }
            if (ev.layer === 'protocol' && ev.event === 'completed') { lateProtocol.push(ev); return false; }
            return true;
          });
          return events.slice(0, deliveryIndex).concat(lateExecution, lateProtocol, delivery);
        });
      }

      function buildTaskUsedSet(evs, t, pp) {
        var used = Object.create(null);
        (evs || []).forEach(function (ev) {
          var nodeId = resolveEventNodeId(ev, t, pp);
          if (nodeId) used[nodeId] = true;
        });
        if (pp) {
          var protocolNode = { 'cloud-light': 'cloud-light', 'claude-p': 'passport-p', 'claude-team': 'passport-team' }[pp.engine];
          if (protocolNode) used[protocolNode] = true;
          if (pp.model_group && NODE_NAMES[pp.model_group]) used[pp.model_group] = true;
        }
        return used;
      }

      function taskFlowHops(evs, task, passport) {
        var hops = [];
        var lastPassport = '';
        var lastNode = '';
        var visited = new Set();
        orderTaskFlowEvents(evs).forEach(function (event) {
          // A new passport is a separate attempt. Its first event cannot imply a handoff from an older attempt.
          var startsAfterDelivery = event.module === 'scheduler' && event.event === 'activated'
            && (lastNode === 'mailbox-inbox' || lastNode === 'github-pr');
          if (startsAfterDelivery || (event.passport_id && lastPassport && event.passport_id !== lastPassport)) {
            lastNode = '';
            visited.clear();
            if (startsAfterDelivery) lastPassport = '';
          }
          if (event.passport_id) lastPassport = event.passport_id;
          var node = resolveEventNodeId(event, task, passport);
          if (!node) { lastNode = ''; return; }
          var isError = event.status === 'error' || ['error', 'failed', 'l1_failed', 'l2_rejected', 'upstream_unavailable', 'gate_error'].includes(event.event);
          if (lastNode === node) {
            var lastHop = hops[hops.length - 1];
            lastHop.error = lastHop.error || isError;
            lastHop.event = event;
          } else {
            hops.push({ node: node, from: lastNode, reverse: visited.has(node), arrival: event, event: event, error: isError });
            visited.add(node);
          }
          lastNode = node;
        });
        return hops;
      }

      function edgeLogSteps(hops, from, to, limit) {
        var arrivals = new Map();
        for (var step = 1; step < hops.length && arrivals.size < limit; step++) {
          var hop = hops[step];
          if (hop.from === from && hop.node === to) arrivals.set(hop.arrival, step);
        }
        return arrivals;
      }

      // With no frame this is the stable ordered, directed path consumed by task layout and static review.
      function buildFlowEdgesFromEvents(evs, task, passport, frame, knownHops) {
        var hops = knownHops || taskFlowHops(evs, task, passport);
        var playing = Number.isInteger(frame);
        var edges = new Map();
        hops.forEach(function (hop, index) {
          if (!hop.from) return;
          var key = JSON.stringify([hop.from, hop.node]);
          var edge = edges.get(key);
          if (!edge) {
            edge = { from: hop.from, to: hop.node, count: 0, state: 'upcoming', reverse: hop.reverse, current: false, errors: 0 };
            edges.set(key, edge);
          }
          edge.totalCount = (edge.totalCount || 0) + 1;
          if (playing && index > frame) return;
          edge.count++;
          if (hop.error) edge.errors++;
          if (playing) {
            edge.current = index === frame;
            edge.state = edge.current ? (hop.error ? 'error' : 'active') : 'trail';
          } else {
            edge.state = edge.errors ? 'error' : 'visited';
          }
        });
        return Array.from(edges.values());
      }

      function taskEdgeAppearance(edge) {
        var classes = ['mesh-edge', 'is-task-path', 'is-' + edge.state];
        if (edge.reverse) classes.push('is-reverse');
        if (edge.current) classes.push('is-current');
        if (edge.count > 0 && (edge.current || edge.state === 'visited' || edge.state === 'error')) {
          classes.push('is-flowing');
        }
        if (edge.state === 'trail' && edge.errors) classes.push('is-error');
        var color = 'forward';
        if (classes.includes('is-error')) color = 'error';
        else if (edge.current) color = edge.reverse ? 'reverse-step' : 'step';
        else if (edge.state === 'trail' || edge.state === 'upcoming') color = 'muted';
        else if (edge.reverse) color = 'reverse';
        return { cls: classes.join(' '), markerId: 'arrow-task-' + color };
      }

      function currentTraceAttempt(events, passport) {
        var start = 0, first = -1, lastPassport = '';
        var id = passport && passport.id;
        events.forEach(function (event, index) {
          if (event.module === 'scheduler' && event.event === 'activated' && (!event.passport_id || !id || event.passport_id === id)) start = index;
          if (id) {
            if (first < 0 && event.passport_id === id) first = index;
          } else if (event.passport_id && event.passport_id !== lastPassport) {
            start = index;
            lastPassport = event.passport_id;
          }
        });
        if (id && first < 0 && events.some(function (event) { return event.passport_id; })) {
          // A newly issued passport may not have emitted anything yet. Older receipts are not its outcome.
          var issued = traceStamp(passport.issued_at);
          return events.filter(function (event) { return !event.passport_id && issued > 0 && traceStamp(event.ts) >= issued; });
        }
        if (first >= 0) start = Math.max(start, first);
        return events.slice(start).filter(function (event) { return !id || !event.passport_id || event.passport_id === id; });
      }

      function finalTraceFailures(events, task, passport) {
        var failures = new Set();
        if (!['failed', 'gate_failed'].includes(task.status)) return failures;
        if (passport && passport.task_version && task.version && passport.task_version !== task.version) return failures;
        var faults = Object.create(null);
        events.forEach(function (event) {
          var node = resolveEventNodeId(event, task, passport);
          if (!node) return;
          if (event.status === 'error' || ['error', 'failed', 'l1_failed', 'l2_rejected', 'upstream_unavailable', 'gate_error'].includes(event.event)) {
            faults[node] = event;
          } else if (event.event === 'model_routed' || (event.event === 'completed' && (!faults[node] || faults[node].module !== 'circuit-breaker'))) {
            delete faults[node];
          }
        });
        Object.keys(faults).forEach(function (node) { failures.add(node); });
        if (passport && ['revoked', 'expired', 'failed'].includes(passport.status)) {
          var executor = executionNodeId(passport.node_id, nodes);
          if (executor && events.some(function (event) {
            return (event.layer === 'execution' || event.module === 'light-worker') && resolveEventNodeId(event, task, passport) === executor;
          })) failures.add(executor);
        }
        return failures;
      }

      function clearNodeErrorNotes() {
        document.querySelectorAll('.m-node-err').forEach(function (el) { el.remove(); });
      }
      function renderTaskTimeline(evs, task, passport, hops, maxHopIndex) {
        clearNodeErrorNotes();
        var ordered = orderTaskFlowEvents(evs || []);
        if (Number.isInteger(maxHopIndex) && maxHopIndex >= 0 && Array.isArray(hops) && hops[maxHopIndex] && hops[maxHopIndex].event) {
          var cutoff = ordered.indexOf(hops[maxHopIndex].event);
          if (cutoff >= 0) ordered = ordered.slice(0, cutoff + 1);
        }
        var nodeErrs = Object.create(null);
        ordered.forEach(function (ev) {
          var p = parsePayload(ev);
          var nid = resolveEventNodeId(ev, task, passport);
          var isErr = ev.status === 'error' || ['error', 'failed', 'l1_failed', 'l2_rejected', 'upstream_unavailable', 'gate_error'].includes(ev.event);
          var errMsg = isErr ? String((p && (p.error || p.reason || p.stage)) || ev.event || 'error').replace(new RegExp('\\\\s+', 'g'), ' ').trim().slice(0, 72) : '';
          if (nid && errMsg) nodeErrs[nid] = errMsg;
        });
        Object.keys(nodeErrs).forEach(function (nid) {
          var card = document.querySelector('.m-node[data-node="' + nid + '"]');
          if (!card || !card.classList.contains('is-error')) return;
          var note = document.createElement('div'); note.className = 'm-node-err';
          note.textContent = nodeErrs[nid]; note.title = nodeErrs[nid];
          card.appendChild(note);
        });
      }
      function renderTrace(trace) {
        if (!trace || !trace.task) return;
        if (replayBtn) replayBtn.disabled = !traceCache[trace.task.id];
        syncExecutionDeviceNodes(trace);
        prepareTaskLayout(trace);
        var t = trace.task;
        var pp = trace.passport;
        var evs = trace.events || [];
        var currentEvents = currentTraceAttempt(evs, pp);
        var states = {};
        var labels = {
          'mcp-ingress': '未经过', 'github-webhook': '未经过',
          'persona': '未加载', 'skills': '未加载', 'scheduler': '未经过', 'memory': '未写入', 'cron': '守护中',
          'cloud-light': '未经过', 'passport-p': '未经过', 'passport-team': '未经过',
          'group/nera-brain': '未经过', 'group/coding-heavy': '未经过', 'group/coding-fast': '未经过', 'group/idle-bg': '未经过',
          'cloud-worker': '未经过', 'local-node': '未经过', 'mailbox-inbox': '未经过', 'github-pr': '未经过'
        };

        var isRunning = ['queued', 'dispatched', 'running', 'accepting', 'ci_watching', 'auto_researching'].indexOf(t.status) >= 0;
        var ingress = t.source === 'mailbox' ? 'mcp-ingress' : (['github_issue', 'self_iter'].includes(t.source) ? 'github-webhook' : '');
        if (ingress) labels[ingress] = '来源已记录 · 无流转事件';

        function observe(ev) {
          var active = isRunning && ev.event !== 'completed' && ev.status !== 'idle';
          var st = ev.status === 'error' ? 'error' : (active ? 'active' : 'visited');
          var p = parsePayload(ev);
          var observedNode = resolveEventNodeId(ev, t, pp);
          if (observedNode === 'mcp-ingress' || observedNode === 'github-webhook') {
            states[observedNode] = st;
            labels[observedNode] = observedNode === 'mcp-ingress' ? (t.thread_id || 'MCP') : (t.source || ev.event);
          }
          if (ev.module === 'light-worker') { states['cloud-worker'] = st; labels['cloud-worker'] = ev.event || '云端执行'; }
          if (ev.module === 'persona' || ev.module === 'prompt-assembler') { states['persona'] = st; labels['persona'] = 'NERA-SOUL'; }
          if (ev.module === 'skills') { states['skills'] = st; labels['skills'] = '已装配'; }
          if (ev.module === 'scheduler') { states['scheduler'] = st; labels['scheduler'] = '-> ' + t.target_node; }
          if (ev.module === 'memory') { states['memory'] = st; labels['memory'] = '已记录验收'; }
          if (ev.module === 'cloud-light') { states['cloud-light'] = st; labels['cloud-light'] = '直出'; }
          if (ev.module === 'passport-p') { states['passport-p'] = st; labels['passport-p'] = ev.passport_id || 'issued'; }
          if (ev.module === 'passport-team') { states['passport-team'] = st; labels['passport-team'] = ev.passport_id || 'issued'; }
          if (ev.layer === 'gateway' && p) {
            var mg = resolveEventNodeId(ev, t, pp);
            if (mg && labels[mg] !== undefined) { states[mg] = st; labels[mg] = (pp ? pp.used_tokens + ' tok' : ev.event); }
          }
          if (ev.layer === 'execution') {
            var deviceId = resolveEventNodeId(ev, t, pp);
            if (deviceId) {
              states[deviceId] = st;
              labels[deviceId] = deviceId === 'cloud-worker' && pp && pp.node_id === 'cloud' ? '云端直出' : ev.module;
            }
          }
          if (ev.module === 'mailbox-inbox') { states['mailbox-inbox'] = st; labels['mailbox-inbox'] = p && p.outcome === 'failed' ? '失败回执已写回' : '已写回'; }
          if (ev.module === 'github-pr') { states['github-pr'] = st; labels['github-pr'] = (p && p.label) ? p.label : '已更新'; }
        }
        evs.forEach(observe);
        // A delayed receipt from an older passport cannot overwrite the recovered current attempt.
        if (currentEvents.length !== evs.length) currentEvents.forEach(observe);

        var protocolNode = pp && { 'cloud-light': 'cloud-light', 'claude-p': 'passport-p', 'claude-team': 'passport-team' }[pp.engine];
        if (pp) {
          if (protocolNode) labels[protocolNode] = states[protocolNode] ? pp.id : '已签发 · 无协议事件';
          if (pp.model_group && labels[pp.model_group] !== undefined) {
            labels[pp.model_group] = states[pp.model_group] ? (pp.used_tokens || 0) + ' tok' : '已分配 · 未调用';
          }
        }
        finalTraceFailures(currentEvents, t, pp).forEach(function (node) {
          states[node] = 'error';
          if (node === executionNodeId(pp && pp.node_id, nodes)) labels[node] = '任务失败';
        });
        scopeLabel.textContent = '正在追踪任务：' + (t.title || t.id);
        traceBanner.hidden = false;
        traceBanner.title = '点击此条收起并返回全部实时监控';
        while (traceBanner.firstChild) traceBanner.removeChild(traceBanner.firstChild);
        if (traceBanner._durTimer && typeof clearInterval === 'function') {
          clearInterval(traceBanner._durTimer);
          traceBanner._durTimer = null;
        }
        var formatDur = function (ms) {
          var sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
          var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
          var pad = function (n) { return String(n).padStart(2, '0'); };
          return h > 0 ? (h + 'h ' + pad(m) + 'm ' + pad(s) + 's') : (m > 0 ? (m + 'm ' + pad(s) + 's') : (s + 's'));
        };
        var startMs = Number(t.created_at) || (currentEvents.length ? Number(currentEvents[0].ts) : Date.now()) || Date.now();
        var endMs = isRunning ? Date.now() : (Number(t.updated_at) || (currentEvents.length ? Number(currentEvents[currentEvents.length - 1].ts) : startMs) || startMs);
        var bannerMain = document.createElement('div');
        bannerMain.className = 'trace-banner-main';
        var prefixSpan = document.createElement('span');
        prefixSpan.textContent = '▾ 任务 ID: ' + t.id + ' ｜ 状态: ' + t.status + ' ｜ 节点: ' + (pp ? pp.node_id : t.target_node) + ' ｜ 累计运行: ';
        var durSpan = document.createElement('span');
        durSpan.id = 'trace-duration-val';
        durSpan.textContent = formatDur(Math.max(0, endMs - startMs));
        bannerMain.appendChild(prefixSpan);
        bannerMain.appendChild(durSpan);
        if (pp && pp.model_group) {
          var mgSpan = document.createElement('span');
          mgSpan.textContent = ' ｜ 模型组: ' + pp.model_group;
          bannerMain.appendChild(mgSpan);
        }
        if (t.status === 'failed' && t.result_summary) {
          var errSpan = document.createElement('span');
          errSpan.textContent = ' ｜ 原因: ' + cleanSummaryText(t.result_summary).slice(0, 120);
          bannerMain.appendChild(errSpan);
        }
        traceBanner.appendChild(bannerMain);
        if (isRunning && typeof setInterval === 'function') {
          var liveTaskId = t.id;
          traceBanner._durTimer = setInterval(function () {
            if (selectedTaskId !== liveTaskId) {
              clearInterval(traceBanner._durTimer);
              traceBanner._durTimer = null;
              return;
            }
            durSpan.textContent = formatDur(Math.max(0, Date.now() - startMs));
          }, 1000);
        }

        if (pp) {
          var usage = document.createElement('span');
          usage.className = 'token-usage';
          usage.textContent = '累计用量 ' + Math.max(pp.used_tokens || 0, t.used_tokens || 0) + ' tok';
          traceBanner.appendChild(usage);
        }
        if (t.external_ref && /^https?:\\/\\//i.test(t.external_ref)) {
          var extA = document.createElement('a');
          extA.className = 'ext-link';
          extA.href = t.external_ref;
          extA.target = '_blank';
          extA.rel = 'noopener noreferrer';
          extA.textContent = '↗ Issue / PR';
          extA.addEventListener('click', function (e) { e.stopPropagation(); });
          traceBanner.appendChild(extA);
        }
        var inspectBtn = document.createElement('button');
        inspectBtn.type = 'button';
        inspectBtn.className = 'trace-ops-btn';
        inspectBtn.id = 'trace-inspect-btn';
        inspectBtn.textContent = '实时状态';
        inspectBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          openTraceOps(t, 'inspect');
        });
        traceBanner.appendChild(inspectBtn);

        var neraBtn = document.createElement('button');
        neraBtn.type = 'button';
        neraBtn.className = 'trace-ops-btn';
        neraBtn.id = 'trace-nera-btn';
        neraBtn.textContent = '问 Nera';
        neraBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          openTraceOps(t, 'nera');
        });
        traceBanner.appendChild(neraBtn);

        var stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'trace-stop-btn';
        stopBtn.id = 'trace-stop-btn';
        stopBtn.textContent = '停止任务';
        stopBtn.disabled = !isRunning;
        stopBtn.title = isRunning ? '停止当前正在运行的任务' : '任务未在运行中（回溯状态下不可停止）';
        stopBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          if (stopBtn.disabled) return;
          if (!window.confirm('确定停止任务 "' + (t.title || t.id) + '" 吗？')) return;
          stopBtn.disabled = true;
          stopBtn.textContent = '正在停止...';
          fetch('/api/tasks/' + encodeURIComponent(t.id) + '/abort', { method: 'POST' })
            .then(function (r) {
              if (!r.ok) throw new Error('HTTP ' + r.status);
              return r.json();
            })
            .then(function () {
              selectTask(t.id);
            })
            .catch(function (err) {
              window.alert('停止任务失败: ' + (err && err.message ? err.message : err));
              stopBtn.disabled = false;
              stopBtn.textContent = '停止任务';
            });
        });
        traceBanner.appendChild(stopBtn);
        traceBanner.onclick = function () { selectTask(''); };

        var flowEdges = buildFlowEdgesFromEvents(evs, t, pp);
        var usedSet = buildTaskUsedSet(evs, t, pp);
        if (pp && protocolNode) usedSet[protocolNode] = true;
        Object.keys(states).forEach(function (nodeId) { usedSet[nodeId] = true; });
        applyNodes(states, labels, true, flowEdges, usedSet);
        if (typeof renderTaskTimeline === 'function') renderTaskTimeline(evs, t, pp, null, -1);
        renderEvents(evs.slice().reverse(), t, pp);
      }

      function playTaskFlow(trace) {
        stopReplay();
        if (!trace || !trace.task) return;
        if (selectedEdge) {
          resetEdgeInspection();
          renderEvents(trace.events.slice().reverse(), trace.task, trace.passport);
        }
        if (reduceMotion.matches) { renderTrace(trace); return; }
        syncExecutionDeviceNodes(trace);
        prepareTaskLayout(trace);
        var task = trace.task, passport = trace.passport;
        var hops = taskFlowHops(trace.events, task, passport);
        if (!hops.length) { renderTrace(trace); return; }
        var states = {}, labels = {};
        var used = buildTaskUsedSet(trace.events, task, passport);
        Object.keys(used).forEach(function (id) { labels[id] = '待流转'; });
        if (passport && used[passport.model_group]) labels[passport.model_group] = '已分配 · 未调用';
        var index = 0, timer = null, remaining = 1, duration = 0, startedAt = 0;
        var controller = {
          trace: trace, paused: false, cancel: cancel, finish: finish,
          pause: function () {
            if (controller.paused) return;
            freezeClock();
            controller.paused = true;
            updateReplayButtons();
          },
          resume: function () {
            if (!controller.paused) return;
            controller.paused = false;
            updateReplayButtons();
            schedule();
          },
          changeSpeed: function () {
            if (controller.paused) return;
            freezeClock();
            schedule();
          }
        };
        function cancel() {
          if (timer !== null) clearTimeout(timer);
          timer = null;
        }
        function freezeClock() {
          if (timer === null) return;
          remaining = Math.max(0, remaining - (performance.now() - startedAt) / duration);
          cancel();
        }
        function finish() {
          if (replayCtrl !== controller || selectedTaskId !== task.id) return;
          var latest = controller.trace;
          stopReplay();
          renderLiveTrace(latest);
        }
        function schedule() {
          duration = SPEED_PRESETS[speedIdx].ms;
          startedAt = performance.now();
          timer = setTimeout(function () {
            timer = null;
            if (replayCtrl !== controller || selectedTaskId !== task.id || controller.paused) return;
            if (index + 1 === hops.length) { finish(); return; }
            index++;
            remaining = 1;
            showFrame();
            schedule();
          }, remaining * duration);
        }
        function showFrame() {
          var hop = hops[index];
          Object.keys(states).forEach(function (id) { if (states[id] === 'active') states[id] = 'visited'; });
          states[hop.node] = hop.error ? 'error' : 'active';
          labels[hop.node] = hop.event.event || '处理中';
          var edges = buildFlowEdgesFromEvents(trace.events, task, passport, index, hops);
          applyNodes(states, labels, true, edges, used);
          if (typeof renderTaskTimeline === 'function') renderTaskTimeline(trace.events, task, passport, hops, index);
        }
        replayCtrl = controller;
        updateReplayButtons();
        showFrame();
        schedule();
      }

      function buildOptimisticTrace(taskId) {
        var t = null;
        for (var i = 0; i < recentTasks.length; i++) {
          if (recentTasks[i] && recentTasks[i].id === taskId) { t = recentTasks[i]; break; }
        }
        if (!t) return null;
        var evs = allEvents.filter(function (e) { return e && e.task_id === taskId; }).slice().reverse();
        var pp = t.passport_id ? {
          id: t.passport_id,
          engine: t.passport_engine || t.engine,
          model_group: t.passport_model_group || t.model_group,
          node_id: t.node_id,
          used_tokens: t.used_tokens || 0,
          max_tokens: t.max_tokens || 0
        } : null;
        return { task: t, passport: pp, events: evs };
      }

      function traceStamp(value) {
        var numeric = Number(value);
        if (Number.isFinite(numeric)) return numeric;
        return Date.parse(value) || 0;
      }

      function traceEventProgress(events) {
        return (events || []).reduce(function (progress, event) {
          progress.id = Math.max(progress.id, Number(event.id) || 0);
          progress.ts = Math.max(progress.ts, traceStamp(event.ts));
          return progress;
        }, { count: (events || []).length, id: 0, ts: 0 });
      }

      function compareTraceFreshness(previous, next) {
        if (!previous) return 1;
        var a = previous.task, b = next.task;
        var taskVersion = (Number(b.version) || 0) - (Number(a.version) || 0);
        if (taskVersion) return Math.sign(taskVersion);
        var ap = previous.passport, bp = next.passport;
        var samePassport = (ap && ap.id || '') === (bp && bp.id || '');
        if (!samePassport) {
          if (!ap) return 1;
          if (!bp) return -1;
          var passportVersion = (Number(bp.task_version) || 0) - (Number(ap.task_version) || 0);
          if (passportVersion) return Math.sign(passportVersion);
          var issued = traceStamp(bp.issued_at) - traceStamp(ap.issued_at);
          if (issued) return Math.sign(issued);
        }
        var updated = traceStamp(b.updated_at) - traceStamp(a.updated_at);
        var ae = traceEventProgress(previous.events), be = traceEventProgress(next.events);
        var tokens = samePassport ? (Number(bp && bp.used_tokens) || 0) - (Number(ap && ap.used_tokens) || 0) : 0;
        // Events are append-only, and usage never decreases within a passport. A later request can still serve an older snapshot.
        if (updated < 0 || be.count < ae.count || be.id < ae.id || tokens < 0 || (!ae.id && !be.id && be.ts < ae.ts)) return -1;
        var finalTasks = ['done', 'failed', 'gate_failed', 'cancelled', 'superseded'];
        if (samePassport && finalTasks.includes(a.status) && !finalTasks.includes(b.status)) return -1;
        var taskStages = ['queued', 'dispatched', 'running', 'accepting'];
        var aStage = taskStages.indexOf(a.status), bStage = taskStages.indexOf(b.status);
        if (samePassport && aStage >= 0 && bStage >= 0 && bStage < aStage && updated <= 0) return -1;
        var finalPassports = ['completed', 'revoked', 'expired', 'superseded', 'cancelled', 'failed'];
        if (samePassport && ap && bp && finalPassports.includes(ap.status) && !finalPassports.includes(bp.status)) return -1;
        var settled = !finalTasks.includes(a.status) && finalTasks.includes(b.status);
        var passportSettled = ap && bp && !finalPassports.includes(ap.status) && finalPassports.includes(bp.status);
        return updated > 0 || be.count > ae.count || be.id > ae.id || tokens > 0 || (!ae.id && !be.id && be.ts > ae.ts) || settled || passportSettled || bStage > aStage ? 1 : 0;
      }

      function beginTraceRequest(taskId, version) {
        return { taskId: taskId, selectionVersion: version === undefined ? taskSelectionVersion : version, sequence: ++traceRequestSequence };
      }

      function isCurrentTraceRequest(request) {
        return request.selectionVersion === taskSelectionVersion && request.taskId === selectedTaskId;
      }

      function cacheTaskTrace(request, trace) {
        // Fence before every cache write, including same-id reselection and promises that ignore AbortSignal.
        if (!isCurrentTraceRequest(request)) return null;
        var id = request.taskId;
        if (trace && trace.task && trace.task.id === id) {
          var freshness = compareTraceFreshness(traceCache[id], trace);
          if (freshness > 0 || (freshness === 0 && request.sequence >= (traceCacheRequests[id] || 0))) {
            traceCache[id] = trace;
            traceCacheRequests[id] = Math.max(request.sequence, traceCacheRequests[id] || 0);
          }
        }
        return traceCache[id] || null;
      }

      function fetchAndCacheTrace(taskId, signal, request) {
        request = request || beginTraceRequest(taskId);
        return fetch('/api/console/tasks/' + encodeURIComponent(taskId) + '/trace', signal ? { signal: signal } : undefined)
          .then(function (r) {
            if (r.status === 401) throw Object.assign(new Error('auth_expired'), { authExpired: true });
            return r.ok ? r.json() : null;
          })
          .then(function (trace) {
            return cacheTaskTrace(request, trace);
          });
      }

      function traceViewChanged(previous, next) {
        if (!previous) return true;
        // Telemetry IDs are immutable. A new/replaced event, a task edit or a passport update needs a redraw.
        var a = previous.events || [], b = next.events || [];
        return a.length !== b.length || a[0]?.id !== b[0]?.id || a.at(-1)?.id !== b.at(-1)?.id ||
          JSON.stringify(previous.task) !== JSON.stringify(next.task) ||
          JSON.stringify(previous.passport) !== JSON.stringify(next.passport);
      }

      function selectTask(taskId, skipReplay, fromHistory) {
        var version = ++taskSelectionVersion;
        activeTraceSelection = null;
        if (traceRefreshTimer) clearTimeout(traceRefreshTimer);
        traceRefreshTimer = null;
        if (typeof traceBanner !== 'undefined' && traceBanner && traceBanner._durTimer && typeof clearInterval === 'function') {
          clearInterval(traceBanner._durTimer);
          traceBanner._durTimer = null;
        }
        readingTrace = null;
        traceDirty = false;
        var before = !skipReplay && !reduceMotion.matches ? captureMeshView() : null;
        finishMeshViewTransition(false);
        pendingTaskId = '';
        meshWrap.removeAttribute('data-view-transition');
        stopReplay();
        resetEdgeInspection();
        if (taskId !== selectedTaskId) visibleEvents = tracePageSize;
        selectedTaskId = taskId || '';
        selectedNodeId = '';
        selectedLogIdx = -1;
        if (!fromHistory) {
          var url = new URL(location.href);
          if (selectedTaskId) url.searchParams.set('task', selectedTaskId);
          else url.searchParams.delete('task');
          if (url.href !== location.href) history.pushState(null, '', url);
        }
        if (replayBtn) {
          replayBtn.hidden = !selectedTaskId || reduceMotion.matches;
          replayBtn.disabled = true;
        }
        if (typeof flowDetailBtn !== 'undefined' && flowDetailBtn) {
          flowDetailBtn.hidden = !selectedTaskId;
          flowDetailBtn.textContent = (typeof cleanFlowMode === 'undefined' || cleanFlowMode) ? '全部连线' : '仅主干连线';
        }
        if (logToolbar) logToolbar.hidden = Boolean(selectedTaskId);
        renderTaskPills();
        if (activeFetchCtrl) { try { activeFetchCtrl.abort(); } catch (_e) {} activeFetchCtrl = null; }
        if (typeof closeTraceOps === 'function') closeTraceOps();
        if (!selectedTaskId) {
          scopeLabel.textContent = '任务、节点与交付记录';
          traceBanner.hidden = true;
          if (typeof clearNodeErrorNotes === 'function') clearNodeErrorNotes();
          transitionMeshView(before, computeGlobalState, 'leave').then(function (completed) {
            if (completed && version === taskSelectionVersion && !selectedTaskId) computeGlobalState();
          });
          renderTaskSummaries();
          loadHistory();
          return;
        }
        var reqTaskId = selectedTaskId;
        var presented = null;
        pendingTaskId = reqTaskId;
        meshWrap.dataset.viewTransition = 'loading';
        scopeLabel.textContent = '正在载入任务…';
        eventList.replaceChildren();
        traceBanner.hidden = true;
        if (typeof clearNodeErrorNotes === 'function') clearNodeErrorNotes();
        more.hidden = true;
        historyMessage.textContent = '正在载入任务…';
        historyMessage.hidden = false;
        function present() {
          if (version !== taskSelectionVersion || selectedTaskId !== reqTaskId) return;
          var trace = traceCache[reqTaskId];
          if (!trace) return;
          if (presented) {
            if (replayCtrl) replayCtrl.trace = trace;
            else if (!meshViewTransition && traceViewChanged(presented, trace)) renderLiveTrace(trace);
            presented = trace;
            return;
          }
          presented = trace;
          pendingTaskId = '';
          // Wait for a complete trace so the entry animation never rearranges a partial path.
          if (before && before.width !== meshWrap.clientWidth) before = captureMeshView();
          transitionMeshView(before, function () { renderTrace(trace); }, 'enter').then(function (completed) {
            if (!completed || version !== taskSelectionVersion || selectedTaskId !== reqTaskId) return;
            var latest = traceCache[reqTaskId] || trace;
            if (traceViewChanged(trace, latest)) renderTrace(latest);
            if (replayBtn) replayBtn.disabled = false;
            if (!skipReplay && !reduceMotion.matches) playTaskFlow(latest);
          });
          if (replayBtn && meshViewTransition) replayBtn.disabled = true;
        }
        activeTraceSelection = { taskId: reqTaskId, version: version, present: present };
        if (traceCache[reqTaskId]) present();
        activeFetchCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var request = beginTraceRequest(reqTaskId, version);
        fetchAndCacheTrace(reqTaskId, activeFetchCtrl ? activeFetchCtrl.signal : null, request)
          .then(function () {
            if (version !== taskSelectionVersion || selectedTaskId !== reqTaskId) return;
            if (traceCache[reqTaskId]) {
              present();
            } else if (!presented) {
              pendingTaskId = '';
              meshWrap.removeAttribute('data-view-transition');
              applyNodes({}, {}, true, [], {});
              scopeLabel.textContent = '找不到该任务';
              historyMessage.textContent = '找不到该任务';
              historyMessage.hidden = false;
            }
          })
          .catch(function (error) {
            if (version === taskSelectionVersion && selectedTaskId === reqTaskId && error.name !== 'AbortError' && !presented) {
              if (traceCache[reqTaskId]) { present(); return; }
              pendingTaskId = '';
              meshWrap.removeAttribute('data-view-transition');
              applyNodes({}, {}, true, [], {});
              var errText = error && error.authExpired ? '登录已过期，请刷新页面完成 2FA 验证' : '任务详情暂时无法载入';
              scopeLabel.textContent = errText;
              historyMessage.textContent = errText;
              historyMessage.hidden = false;
            }
          });
      }

      function bindNode(el) {
        el.tabIndex = 0;
        el.setAttribute('role', 'button');
        var nid = el.getAttribute('data-node');
        el.addEventListener('click', function () {
          if (selectedEdge) {
            resetEdgeInspection();
            var trace = traceCache[selectedTaskId];
            if (trace) renderEvents(trace.events.slice().reverse(), trace.task, trace.passport);
            drawEdges(lastNodeStates);
          }
          selectedLogIdx = -1;
          selectedNodeId = (selectedNodeId === nid) ? '' : nid;
          syncNodeAndLogHighlights();
        });
        el.addEventListener('mouseenter', function (e) {
          if (!nodeTooltip) return;
          var st = lastNodeStates[nid] || 'idle';
          var stText = st === 'active' ? '工作中' : (st === 'visited' ? '已完成' : (st === 'error' ? '异常' : '待机'));
          var liveEl = document.getElementById('live-' + nid);
          var liveTxt = (liveEl && liveEl.textContent) || lastNodeLabels[nid] || '待机';
          var activeTrace = selectedTaskId ? traceCache[selectedTaskId] : null;
          var nodeEvs = [];
          if (activeTrace && Array.isArray(activeTrace.events)) {
            nodeEvs = activeTrace.events.filter(function (ev) {
              return resolveEventNodeId(ev, activeTrace.task, activeTrace.passport) === nid;
            });
          }
          var latestEv = nodeEvs.length ? nodeEvs[nodeEvs.length - 1] : activeTrace ? null : ((st === 'active' || st === 'error') ? allEvents.find(function (ev) { return resolveEventNodeId(ev) === nid; }) : null);
          while (nodeTooltip.firstChild) nodeTooltip.removeChild(nodeTooltip.firstChild);
          var h = document.createElement('div');
          h.className = 'nt-head';
          var nSpan = document.createElement('span');
          nSpan.textContent = NODE_NAMES[nid] || nid;
          var bSpan = document.createElement('span');
          bSpan.className = 'nt-badge' + (st !== 'idle' ? (' is-' + st) : '');
          bSpan.textContent = stText;
          h.appendChild(nSpan); h.appendChild(bSpan);
          var lDiv = document.createElement('div');
          lDiv.className = 'nt-live';
          lDiv.textContent = (selectedTaskId ? '当时状态: ' : '当前状态: ') + liveTxt + (latestEv ? (' · ' + (latestEv.event || '')) : '');
          nodeTooltip.appendChild(h); nodeTooltip.appendChild(lDiv);

          if (nodeEvs.length > 0) {
            var histDiv = document.createElement('div');
            histDiv.className = 'nt-tip';
            histDiv.style.marginBottom = '4px';
            histDiv.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, monospace';
            nodeEvs.slice(-4).forEach(function (ev) {
              var line = document.createElement('div');
              var tStr = ev.ts ? new Date(ev.ts).toTimeString().slice(0, 8) : '';
              var pObj = parsePayload(ev);
              var extra = (pObj && (pObj.tool || pObj.model || pObj.model_group || pObj.target_node || pObj.detail)) || '';
              line.textContent = tStr + ' ' + (ev.event || '') + (ev.status ? (' [' + ev.status + ']') : '') + (extra ? (' · ' + String(extra).slice(0, 32)) : '');
              histDiv.appendChild(line);
            });
            nodeTooltip.appendChild(histDiv);
          }

          var latestPayload = latestEv ? parsePayload(latestEv) : null;
          var errText = (latestPayload && (latestPayload.error || latestPayload.reason || latestPayload.summary || latestPayload.accept_report || latestPayload.message)) || '';
          if (!errText && activeTrace && activeTrace.task && activeTrace.task.status === 'failed' && st === 'error' && activeTrace.task.result_summary) {
            errText = activeTrace.task.result_summary;
          } else if (!errText && latestEv && latestEv.task_id) {
            var relTask = recentTasks.find(function (t) { return t && t.id === latestEv.task_id; });
            if (relTask && relTask.status === 'failed' && relTask.result_summary) errText = relTask.result_summary;
          }
          var isErrDetail = Boolean(st === 'error' || (latestEv && latestEv.status === 'error') || (latestPayload && latestPayload.error));
          if (errText && (isErrDetail || activeTrace || st === 'active')) {
            var eDiv = document.createElement('div');
            eDiv.className = isErrDetail ? 'nt-err' : 'nt-tip';
            eDiv.textContent = (isErrDetail ? '异常: ' : '详情: ') + cleanSummaryText(errText).slice(0, 140);
            nodeTooltip.appendChild(eDiv);
          }
          var tDiv = document.createElement('div');
          tDiv.className = 'nt-tip';
          tDiv.textContent = el.getAttribute('data-tip') || '';
          nodeTooltip.appendChild(tDiv);
          nodeTooltip.hidden = false;
          placeNodeTooltip(e.clientX, e.clientY);
        });
        function placeNodeTooltip(clientX, clientY) {
          if (!nodeTooltip || nodeTooltip.hidden) return;
          var w = nodeTooltip.offsetWidth || 280;
          var h = nodeTooltip.offsetHeight || 150;
          var left = Math.max(12, Math.min(window.innerWidth - w - 12, clientX + 14));
          var top = clientY + 14 + h > window.innerHeight - 12
            ? Math.max(12, clientY - h - 14)
            : Math.max(12, clientY + 14);
          nodeTooltip.style.left = left + 'px';
          nodeTooltip.style.top = top + 'px';
        }
        el.addEventListener('mousemove', function (e) {
          placeNodeTooltip(e.clientX, e.clientY);
        });
        el.addEventListener('mouseleave', function () {
          if (nodeTooltip) nodeTooltip.hidden = true;
        });
        el.addEventListener('focus', function () {
          var rect = el.getBoundingClientRect();
          el.dispatchEvent(new MouseEvent('mouseenter', { clientX: rect.left, clientY: rect.bottom }));
        });
        el.addEventListener('blur', function () { nodeTooltip.hidden = true; });
      }
      document.querySelectorAll('.m-node').forEach(bindNode);
      document.addEventListener('keydown', function (event) {
        var target = event.target.closest('.m-node, .ev-row');
        if (target && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          target.click();
        }
        if (event.key === 'Escape') nodeTooltip.hidden = true;
      });
      window.addEventListener('popstate', function () {
        selectTask(new URL(location.href).searchParams.get('task') || '', true, true);
      });
      reduceMotion.addEventListener('change', function () {
        if (replayBtn) replayBtn.hidden = !selectedTaskId || reduceMotion.matches;
        if (reduceMotion.matches) finishMeshViewTransition(true);
        if (replayCtrl && reduceMotion.matches) replayCtrl.finish();
        else if (!meshViewTransition && !pendingTaskId && selectedTaskId && traceCache[selectedTaskId]) renderTrace(traceCache[selectedTaskId]);
      });
      var longTasksOpen = false;
      function syncLongTasksDrawer() {
        var panel = document.getElementById('long-tasks-panel');
        var toggleBtn = document.getElementById('long-tasks-toggle');
        if (toggleBtn) {
          toggleBtn.hidden = !longTasks.length;
          toggleBtn.classList.toggle('is-open', longTasksOpen);
          toggleBtn.classList.toggle('has-active', longTasks.some(function (it) { return it.state === 'active'; }));
        }
        if (panel) panel.hidden = !longTasks.length || !longTasksOpen;
      }
      var ltToggleEl = document.getElementById('long-tasks-toggle');
      var ltCloseEl = document.getElementById('long-tasks-close');
      if (ltToggleEl) ltToggleEl.addEventListener('click', function () { longTasksOpen = !longTasksOpen; syncLongTasksDrawer(); });
      if (ltCloseEl) ltCloseEl.addEventListener('click', function () { longTasksOpen = false; syncLongTasksDrawer(); });

      var ltExpandedConfig = new Set();
      var ltExpandedHistory = new Set();
      var ltDetailsCache = Object.create(null);
      var ltConfigDrafts = Object.create(null);
      var LT_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      var LT_HOURS = Array.from({ length: 24 }, function (_v, i) { var s = String(i).padStart(2, '0'); return [s, s]; });
      var LT_MINUTES = Array.from({ length: 60 }, function (_v, i) { var s = String(i).padStart(2, '0'); return [s, s]; });
      var LT_MONTHDAYS = Array.from({ length: 31 }, function (_v, i) { var d = i + 1; return [String(d), d + ' 日']; });

      function formatLtInterval(sec) {
        var n = Number(sec) || 60;
        if (n % 3600 === 0) return '每 ' + (n / 3600) + ' 小时';
        if (n % 60 === 0) return '每 ' + (n / 60) + ' 分钟';
        return '每 ' + n + ' 秒';
      }

      function formatLtScheduleChip(item) {
        var t = item.daily_time || '09:00';
        if (item.schedule_type === 'daily_time') return '每日 ' + t + ' (UTC+8)';
        if (item.schedule_type === 'weekly_time') {
          var wd = LT_WEEKDAYS[Number(item.schedule_weekday ?? 1)] || '周一';
          return '每' + wd + ' ' + t + ' (UTC+8)';
        }
        if (item.schedule_type === 'monthly_time') {
          return '每月 ' + (item.schedule_monthday || 1) + ' 日 ' + t + ' (UTC+8)';
        }
        return formatLtInterval(item.interval_sec || 60);
      }

      function createLtSelect(options, value, onChange, extraClass) {
        var wrap = document.createElement('div');
        wrap.className = 'lt-select' + (extraClass ? ' ' + extraClass : '');
        var btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'lt-select-btn';
        var label = document.createElement('span');
        var chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        chev.setAttribute('viewBox', '0 0 12 12'); chev.setAttribute('class', 'lt-select-chev');
        var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M2.5 4.5L6 8l3.5-3.5'); path.setAttribute('fill', 'none');
        path.setAttribute('stroke', 'currentColor'); path.setAttribute('stroke-width', '1.5');
        path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round');
        chev.appendChild(path);
        btn.append(label, chev);

        var menu = document.createElement('div');
        menu.className = 'lt-select-menu';
        var currentVal = String(value);

        function sync() {
          var found = options.find(function (p) { return String(p[0]) === currentVal; }) || options[0];
          label.textContent = found ? found[1] : '';
          menu.querySelectorAll('.lt-select-opt').forEach(function (el) {
            el.classList.toggle('is-selected', el.dataset.val === currentVal);
          });
        }

        options.forEach(function (pair) {
          var optBtn = document.createElement('button');
          optBtn.type = 'button'; optBtn.className = 'lt-select-opt';
          optBtn.dataset.val = String(pair[0]);
          optBtn.textContent = pair[1];
          optBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            currentVal = String(pair[0]);
            wrap.classList.remove('is-open');
            sync();
            onChange(currentVal);
          });
          menu.appendChild(optBtn);
        });

        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          var wasOpen = wrap.classList.contains('is-open');
          document.querySelectorAll('.lt-select.is-open').forEach(function (el) { el.classList.remove('is-open'); });
          if (!wasOpen) wrap.classList.add('is-open');
        });

        sync();
        wrap.append(btn, menu);
        return wrap;
      }

      document.addEventListener('click', function (e) {
        if (!e.target || !document.contains(e.target)) return;
        if (!e.target.closest('.lt-select')) {
          document.querySelectorAll('.lt-select.is-open').forEach(function (el) { el.classList.remove('is-open'); });
        }
        if ((ltExpandedConfig.size > 0 || ltExpandedHistory.size > 0) && !e.target.closest('.long-task-card')) {
          ltExpandedConfig.forEach(function (id) { delete ltConfigDrafts[id]; });
          ltExpandedConfig.clear();
          ltExpandedHistory.clear();
          renderLongTasks(true);
        }
      });

      function ensureLtDraft(item) {
        if (!ltConfigDrafts[item.id]) {
          var detail = ltDetailsCache[item.id];
          var st = (detail && detail.schedule_type) || item.schedule_type || 'interval';
          var dt = (detail && detail.daily_time) || item.daily_time || '09:00';
          var parts = String(dt).split(':');
          ltConfigDrafts[item.id] = {
            title: (detail && detail.title) || item.title || '',
            mode: (detail && detail.mode) || item.mode || 'goal',
            schedule_type: st,
            time_freq: ['daily_time', 'weekly_time', 'monthly_time'].includes(st) ? st : 'daily_time',
            schedule_weekday: String((detail && detail.schedule_weekday != null ? detail.schedule_weekday : item.schedule_weekday) ?? 1),
            schedule_monthday: String((detail && detail.schedule_monthday != null ? detail.schedule_monthday : item.schedule_monthday) ?? 1),
            interval_sec: String((detail && detail.interval_sec) || item.interval_sec || 60),
            time_hh: parts[0] || '09',
            time_mm: parts[1] || '00',
            objective: (detail && detail.objective) || '',
            objectiveDirty: false
          };
        }
        return ltConfigDrafts[item.id];
      }

      function renderLongTasks(force) {
        var panel = document.getElementById('long-tasks-panel');
        var list = document.getElementById('long-task-list');
        if (!panel || !list) return;
        syncLongTasksDrawer();
        var countLabel = '长期任务 · ' + longTasks.length;
        var headingEl = document.getElementById('long-tasks-heading');
        var titleEl = document.getElementById('long-tasks-panel-title');
        if (headingEl) headingEl.textContent = countLabel;
        if (titleEl) titleEl.textContent = countLabel;
        if (!force && ltExpandedConfig.size > 0) return;
        list.classList.toggle('has-expanded', ltExpandedConfig.size > 0 || ltExpandedHistory.size > 0);
        list.replaceChildren();
        var names = { queued: '等待节点', dispatched: '已派发', running: '执行中', accepting: '交付中', retry_pending: '等待重试', reviewing: 'Nera 复核中', waiting: '等待下轮', ready: '准备继续', paused: '已暂停', needs_input: '等待补充信息', completed: '已完成', stopped: '已停止' };
        longTasks.forEach(function (item) {
          var card = document.createElement('article'); card.className = 'long-task-card';
          var head = document.createElement('div'); head.className = 'long-task-head';
          var title = document.createElement('strong'); title.textContent = item.title; title.title = item.title;
          var state = document.createElement('span');
          var stCls = item.phase === 'completed' ? 'is-done' : (['running', 'dispatched', 'accepting', 'reviewing', 'ready', 'queued'].includes(item.phase) ? 'is-active' : (['paused', 'retry_pending', 'needs_input'].includes(item.phase) ? 'is-warn' : ''));
          state.className = 'lt-status' + (stCls ? ' ' + stCls : '');
          state.textContent = names[item.phase] || item.phase;
          head.append(title, state); card.appendChild(head);

          var chips = document.createElement('div'); chips.className = 'lt-chips';
          var modeChip = document.createElement('span'); modeChip.className = 'lt-chip is-accent';
          modeChip.textContent = item.mode === 'goal' ? '持续推进' : '周期巡检';
          var schedChip = document.createElement('span'); schedChip.className = 'lt-chip';
          schedChip.textContent = formatLtScheduleChip(item);
          var roundChip = document.createElement('span'); roundChip.className = 'lt-chip';
          roundChip.textContent = '第 ' + item.round_count + ' 轮';
          chips.append(modeChip, schedChip, roundChip);
          if (item.phase === 'waiting' && item.next_run_at) {
            var nextChip = document.createElement('span'); nextChip.className = 'lt-chip';
            nextChip.textContent = '下次 ' + new Date(item.next_run_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            chips.appendChild(nextChip);
          }
          card.appendChild(chips);

          if (!ltExpandedConfig.has(item.id)) {
            var summary = document.createElement('p'); summary.className = 'long-task-progress';
            var summaryText = item.objective_preview || ((ltDetailsCache[item.id] && ltDetailsCache[item.id].objective) ? String(ltDetailsCache[item.id].objective).replace(/\s+/g, ' ').trim().slice(0, 140) : '') || '暂无任务详情摘要。';
            summary.textContent = summaryText;
            summary.title = summaryText;
            card.appendChild(summary);
          }
          if (item.dispatched_summary && !ltExpandedConfig.has(item.id)) {
            var ds = item.dispatched_summary;
            var dBox = document.createElement('div'); dBox.className = 'lt-dispatch-box';
            var dChips = document.createElement('div'); dChips.className = 'lt-chips';
            [
              ['接单 ' + ds.counts.total, ''],
              ['执行中 ' + ds.counts.running, ds.counts.running ? 'is-accent' : ''],
              ['阻塞/失败 ' + (ds.counts.blocked + ds.counts.failed), (ds.counts.blocked + ds.counts.failed) ? 'is-danger' : ''],
              ['完成 ' + ds.counts.done, ''],
              ['PR ' + ds.counts.pr_count, ds.counts.pr_count ? 'is-accent' : '']
            ].forEach(function (pair) {
              var c = document.createElement('span');
              c.className = 'lt-chip' + (pair[1] ? ' ' + pair[1] : '');
              c.textContent = pair[0];
              dChips.appendChild(c);
            });
            dBox.appendChild(dChips);
            var dList = document.createElement('div'); dList.className = 'lt-dispatch-list';
            var stMap = { running: '执行中', dispatched: '已派发', accepting: '验收中', ci_watching: '等CI', recovering: '恢复中', queued: '排队中', gate_pending: '待门禁', gate_failed: '门禁驳回', waiting_clarification: '待澄清', retry_pending: '待重试', done: '已完成', failed: '失败' };
            ds.items.forEach(function (sub) {
              var row = document.createElement('div'); row.className = 'lt-dispatch-row';
              var top = document.createElement('div'); top.className = 'lt-dispatch-top';
              var st = document.createElement('span');
              st.className = 'lt-chip' + (['gate_failed', 'waiting_clarification', 'failed'].includes(sub.status) ? ' is-danger' : (['running', 'dispatched', 'accepting', 'ci_watching', 'done'].includes(sub.status) ? ' is-accent' : ''));
              st.textContent = stMap[sub.status] || sub.status;
              var ttl = document.createElement('span'); ttl.className = 'lt-dispatch-title';
              ttl.textContent = sub.title || sub.id; ttl.title = sub.title || sub.id;
              ttl.addEventListener('click', function () {
                selectTask(sub.id);
                requestAnimationFrame(function () { window.scrollTo({ top: 0, behavior: reduceMotion.matches ? 'auto' : 'smooth' }); });
              });
              top.append(st, ttl);
              if (sub.pr_url) {
                var prLink = document.createElement('a'); prLink.className = 'lt-dispatch-pr';
                prLink.href = sub.pr_url; prLink.target = '_blank'; prLink.rel = 'noopener noreferrer';
                var prParts = sub.pr_url.split('/pull/');
                var prNum = prParts[1] ? prParts[1].replace(/[^0-9].*$/, '') : '';
                prLink.textContent = prNum ? ('PR #' + prNum) : '查看 PR';
                top.appendChild(prLink);
              }
              row.appendChild(top);
              if (sub.reason) {
                var rsn = document.createElement('div'); rsn.className = 'lt-dispatch-reason';
                rsn.textContent = '原因: ' + sub.reason;
                row.appendChild(rsn);
              }
              dList.appendChild(row);
            });
            dBox.appendChild(dList);
            card.appendChild(dBox);
          }
          if (item.last_error) { var error = document.createElement('p'); error.className = 'long-task-meta long-task-error'; error.textContent = item.last_error; card.appendChild(error); }

          var actions = document.createElement('div'); actions.className = 'long-task-actions';
          if (item.current_task_id) {
            var trace = document.createElement('button'); trace.type = 'button'; trace.className = 'is-primary'; trace.textContent = '查看本轮';
            trace.addEventListener('click', function () {
              selectTask(item.current_task_id);
              requestAnimationFrame(function () { window.scrollTo({ top: 0, behavior: reduceMotion.matches ? 'auto' : 'smooth' }); });
            });
            actions.appendChild(trace);
          }

          var histBtn = document.createElement('button'); histBtn.type = 'button'; histBtn.textContent = '历史轮次';
          histBtn.addEventListener('click', async function () {
            if (ltExpandedHistory.has(item.id)) { ltExpandedHistory.delete(item.id); renderLongTasks(true); return; }
            ltExpandedHistory.add(item.id);
            renderLongTasks(true);
            try {
              var r = await fetch('/api/console/long-tasks/' + encodeURIComponent(item.id));
              if (r.ok) { ltDetailsCache[item.id] = await r.json(); renderLongTasks(true); }
            } catch (_e) {}
          });
          actions.appendChild(histBtn);

          var cfgBtn = document.createElement('button'); cfgBtn.type = 'button'; cfgBtn.textContent = '调整配置';
          cfgBtn.addEventListener('click', async function () {
            if (ltExpandedConfig.has(item.id)) {
              ltExpandedConfig.delete(item.id);
              delete ltConfigDrafts[item.id];
              renderLongTasks(true);
              return;
            }
            ltExpandedConfig.add(item.id);
            ensureLtDraft(item);
            renderLongTasks(true);
            if (!ltDetailsCache[item.id] || !ltDetailsCache[item.id].objective) {
              try {
                var r = await fetch('/api/console/long-tasks/' + encodeURIComponent(item.id));
                if (r.ok) {
                  var fetched = await r.json();
                  ltDetailsCache[item.id] = fetched;
                  if (ltConfigDrafts[item.id] && !ltConfigDrafts[item.id].objectiveDirty) {
                    ltConfigDrafts[item.id].objective = fetched.objective || '';
                  }
                  renderLongTasks(true);
                }
              } catch (_e) {}
            }
          });
          actions.appendChild(cfgBtn);

          if (!['completed', 'stopped'].includes(item.state)) {
            var isBusyPhase = ['queued', 'dispatched', 'running', 'accepting', 'retry_pending', 'reviewing'].includes(item.phase);
            var trigBtn = document.createElement('button'); trigBtn.type = 'button';
            trigBtn.textContent = isBusyPhase ? '立即重跑' : '立即执行';
            trigBtn.addEventListener('click', async function () {
              if (isBusyPhase && !window.confirm('当前轮次仍在执行中，确定中止本轮并按最新配置立即重跑吗？')) return;
              trigBtn.disabled = true;
              try {
                var response = await fetch('/api/console/long-tasks/' + encodeURIComponent(item.id) + '/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'trigger' }) });
                if (!response.ok) throw new Error('trigger_failed');
                var result = await response.json();
                ltDetailsCache[item.id] = result;
                longTasks = longTasks.map(function (old) { return old.id === item.id ? result : old; }); renderLongTasks(true);
              } catch (_error) { document.getElementById('long-task-control-error').textContent = '触发失败，请刷新状态后重试。'; trigBtn.disabled = false; }
            });
            actions.appendChild(trigBtn);
            [[item.state === 'active' ? 'pause' : 'resume', item.state === 'active' ? '暂停后续轮次' : '继续'], ['stop', '停止']].forEach(function (action) {
              var button = document.createElement('button'); button.type = 'button';
              if (action[0] === 'stop') button.className = 'is-danger';
              button.textContent = action[1];
              button.addEventListener('click', async function () {
                if (action[0] === 'stop' && !window.confirm('停止这个长期任务并取消当前执行？')) return;
                button.disabled = true;
                try {
                  var response = await fetch('/api/console/long-tasks/' + encodeURIComponent(item.id) + '/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: action[0] }) });
                  if (!response.ok) throw new Error('save_failed');
                  var result = await response.json();
                  ltDetailsCache[item.id] = result;
                  longTasks = longTasks.map(function (old) { return old.id === item.id ? result : old; }); renderLongTasks(true);
                } catch (_error) { document.getElementById('long-task-control-error').textContent = '操作未确认，请刷新状态后重试。'; button.disabled = false; }
              }); actions.appendChild(button);
            });
          }
          var delBtn = document.createElement('button'); delBtn.type = 'button'; delBtn.className = 'is-danger'; delBtn.textContent = '删除';
          delBtn.addEventListener('click', async function () {
            if (!window.confirm('确定删除长期任务 "' + item.title + '" 吗？已执行的历史任务日志仍会保留，但挂载记录将被移除。')) return;
            delBtn.disabled = true;
            try {
              var resp = await fetch('/api/console/long-tasks/' + encodeURIComponent(item.id), { method: 'DELETE' });
              if (!resp.ok) throw new Error('delete_failed');
              ltExpandedConfig.delete(item.id);
              ltExpandedHistory.delete(item.id);
              delete ltConfigDrafts[item.id];
              delete ltDetailsCache[item.id];
              longTasks = longTasks.filter(function (old) { return old.id !== item.id; });
              renderLongTasks(true);
            } catch (_e) {
              document.getElementById('long-task-control-error').textContent = '删除失败，请刷新后重试。';
              delBtn.disabled = false;
            }
          });
          actions.appendChild(delBtn);
          card.appendChild(actions);

          if (ltExpandedConfig.has(item.id)) {
            var draft = ensureLtDraft(item);
            var cfgPanel = document.createElement('div'); cfgPanel.className = 'lt-subpanel';
            var isTerminal = ['completed', 'stopped'].includes(item.state);
            var grid = document.createElement('div'); grid.className = 'lt-cfg-grid';

            var titleField = document.createElement('div'); titleField.className = 'lt-field lt-field-full';
            var titleLbl = document.createElement('span'); titleLbl.className = 'lt-field-label'; titleLbl.textContent = '任务标题';
            var titleInput = document.createElement('input'); titleInput.type = 'text'; titleInput.className = 'lt-input';
            titleInput.value = draft.title;
            titleInput.addEventListener('input', function () { draft.title = titleInput.value; });
            titleField.append(titleLbl, titleInput);

            var modeField = document.createElement('div'); modeField.className = 'lt-field';
            var modeLbl = document.createElement('span'); modeLbl.className = 'lt-field-label'; modeLbl.textContent = '运行模式';
            var modeSel = createLtSelect([['goal', '持续推进'], ['recurring', '周期巡检']], draft.mode, function (val) { draft.mode = val; });
            modeField.append(modeLbl, modeSel);

            var schedTypeField = document.createElement('div'); schedTypeField.className = 'lt-field';
            var schedLbl = document.createElement('span'); schedLbl.className = 'lt-field-label'; schedLbl.textContent = '触发方式';
            var seg = document.createElement('div'); seg.className = 'lt-seg';
            var segIntBtn = document.createElement('button'); segIntBtn.type = 'button'; segIntBtn.textContent = '按周期设定';
            var segTimeBtn = document.createElement('button'); segTimeBtn.type = 'button'; segTimeBtn.textContent = '按时间设定';
            seg.append(segIntBtn, segTimeBtn);
            schedTypeField.append(schedLbl, seg);

            var schedValField = document.createElement('div'); schedValField.className = 'lt-field lt-field-full';
            var schedValLbl = document.createElement('span'); schedValLbl.className = 'lt-field-label';
            var schedInline = document.createElement('div'); schedInline.className = 'lt-inline-ctrl';
            var intInput = document.createElement('input'); intInput.type = 'number'; intInput.min = '60'; intInput.max = '31536000'; intInput.className = 'lt-input';
            intInput.value = draft.interval_sec;
            intInput.addEventListener('input', function () { draft.interval_sec = intInput.value; });
            var intUnit = document.createElement('span'); intUnit.className = 'lt-unit'; intUnit.textContent = '秒 (≥60)';

            var freqSel = createLtSelect(
              [['daily_time', '每日'], ['weekly_time', '每周'], ['monthly_time', '每月']],
              draft.time_freq,
              function (val) { draft.time_freq = val; draft.schedule_type = val; syncSchedRow(); },
              'is-compact'
            );
            var weekdaySel = createLtSelect(
              LT_WEEKDAYS.map(function (name, idx) { return [String(idx), name]; }),
              draft.schedule_weekday,
              function (val) { draft.schedule_weekday = val; },
              'is-compact'
            );
            var monthdaySel = createLtSelect(
              LT_MONTHDAYS,
              draft.schedule_monthday,
              function (val) { draft.schedule_monthday = val; },
              'is-compact'
            );
            var hhSel = createLtSelect(LT_HOURS, draft.time_hh, function (val) { draft.time_hh = val; }, 'is-time');
            var timeColon = document.createElement('span'); timeColon.className = 'lt-time-sep'; timeColon.textContent = ':';
            var mmSel = createLtSelect(LT_MINUTES, draft.time_mm, function (val) { draft.time_mm = val; }, 'is-time');
            var utc8Badge = document.createElement('span'); utc8Badge.className = 'lt-utc8-badge'; utc8Badge.textContent = 'UTC+8';

            function syncSchedRow() {
              var isTime = draft.schedule_type !== 'interval';
              segIntBtn.classList.toggle('is-active', !isTime);
              segTimeBtn.classList.toggle('is-active', isTime);
              schedValLbl.textContent = isTime ? '定时触发规则' : '触发周期';
              schedInline.replaceChildren();
              if (isTime) {
                schedInline.append(freqSel);
                if (draft.time_freq === 'weekly_time') schedInline.append(weekdaySel);
                else if (draft.time_freq === 'monthly_time') schedInline.append(monthdaySel);
                schedInline.append(hhSel, timeColon, mmSel, utc8Badge);
              } else {
                schedInline.append(intInput, intUnit);
              }
            }
            segIntBtn.addEventListener('click', function () { draft.schedule_type = 'interval'; syncSchedRow(); });
            segTimeBtn.addEventListener('click', function () { draft.schedule_type = draft.time_freq || 'daily_time'; syncSchedRow(); });
            syncSchedRow();
            schedValField.append(schedValLbl, schedInline);

            var objField = document.createElement('div'); objField.className = 'lt-field lt-field-full';
            var objLbl = document.createElement('span'); objLbl.className = 'lt-field-label'; objLbl.textContent = '任务详情 / 指令';
            var txtArea = document.createElement('textarea'); txtArea.className = 'lt-textarea';
            txtArea.placeholder = '输入完整任务目标或指令...';
            txtArea.value = draft.objective;
            txtArea.addEventListener('input', function () { draft.objective = txtArea.value; draft.objectiveDirty = true; });
            objField.append(objLbl, txtArea);

            grid.append(titleField, modeField, schedTypeField, schedValField, objField);
            cfgPanel.appendChild(grid);

            var saveRow = document.createElement('div'); saveRow.className = 'long-task-actions lt-cfg-footer';
            var saveBtn = document.createElement('button'); saveBtn.type = 'button'; saveBtn.className = 'is-primary';
            saveBtn.textContent = isTerminal ? '保存并重新挂载' : '保存配置';
            var cancelBtn = document.createElement('button'); cancelBtn.type = 'button'; cancelBtn.textContent = '取消';
            cancelBtn.addEventListener('click', function () {
              ltExpandedConfig.delete(item.id);
              delete ltConfigDrafts[item.id];
              renderLongTasks(true);
            });
            saveBtn.addEventListener('click', async function () {
              var nextTitle = draft.title.trim();
              var nextObjective = draft.objective.trim();
              if (!nextTitle) {
                document.getElementById('long-task-control-error').textContent = '任务标题不能为空。';
                return;
              }
              var payload = { action: 'update', title: nextTitle, mode: draft.mode, schedule_type: draft.schedule_type };
              if (draft.schedule_type !== 'interval') {
                payload.daily_time = String(draft.time_hh || '09').padStart(2, '0') + ':' + String(draft.time_mm || '00').padStart(2, '0');
                if (draft.schedule_type === 'weekly_time') payload.schedule_weekday = parseInt(draft.schedule_weekday, 10);
                if (draft.schedule_type === 'monthly_time') payload.schedule_monthday = parseInt(draft.schedule_monthday, 10);
              } else {
                var nextInt = parseInt(draft.interval_sec, 10);
                if (!Number.isInteger(nextInt) || nextInt < 60) {
                  document.getElementById('long-task-control-error').textContent = '触发周期必须为不小于 60 秒的整数。';
                  return;
                }
                payload.interval_sec = nextInt;
              }
              saveBtn.disabled = true;
              try {
                if (nextObjective) payload.objective = nextObjective;
                if (isTerminal) payload.reopen = true;
                var resp = await fetch('/api/console/long-tasks/' + encodeURIComponent(item.id) + '/control', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
                });
                if (!resp.ok) throw new Error('save_failed');
                var updated = await resp.json();
                ltDetailsCache[item.id] = updated;
                ltExpandedConfig.delete(item.id);
                delete ltConfigDrafts[item.id];
                document.getElementById('long-task-control-error').textContent = '';
                longTasks = longTasks.map(function (old) { return old.id === item.id ? updated : old; });
                renderLongTasks(true);
              } catch (_e) {
                document.getElementById('long-task-control-error').textContent = '保存配置失败，请检查输入后重试。';
                saveBtn.disabled = false;
              }
            });
            saveRow.append(cancelBtn, saveBtn); cfgPanel.appendChild(saveRow);
            card.appendChild(cfgPanel);
          }

          if (ltExpandedHistory.has(item.id)) {
            var histPanel = document.createElement('div'); histPanel.className = 'lt-subpanel';
            var detail = ltDetailsCache[item.id];
            if (!detail || !Array.isArray(detail.rounds)) {
              var loading = document.createElement('div'); loading.className = 'long-task-meta'; loading.textContent = '正在加载历史轮次...';
              histPanel.appendChild(loading);
            } else if (!detail.rounds.length) {
              var emptyR = document.createElement('div'); emptyR.className = 'long-task-meta'; emptyR.textContent = '暂无历史轮次记录。';
              histPanel.appendChild(emptyR);
            } else {
              var rList = document.createElement('div'); rList.className = 'lt-rounds';
              detail.rounds.forEach(function (rd) {
                var rRow = document.createElement('div'); rRow.className = 'lt-round-row';
                var rTop = document.createElement('div'); rTop.className = 'lt-round-top';
                var rTitle = document.createElement('strong'); rTitle.textContent = '第 ' + rd.round + ' 轮 · ' + rd.status;
                var rBtn = document.createElement('button'); rBtn.type = 'button'; rBtn.className = 'trace-btn'; rBtn.textContent = '定位轨迹';
                rBtn.addEventListener('click', function () {
                  selectTask(rd.task_id);
                  requestAnimationFrame(function () { window.scrollTo({ top: 0, behavior: reduceMotion.matches ? 'auto' : 'smooth' }); });
                });
                rTop.append(rTitle, rBtn); rRow.appendChild(rTop);
                if (rd.result) {
                  var rRes = document.createElement('div'); rRes.className = 'lt-round-res';
                  rRes.textContent = String(rd.result).slice(0, 180);
                  rRow.appendChild(rRes);
                }
                rList.appendChild(rRow);
              });
              histPanel.appendChild(rList);
            }
            card.appendChild(histPanel);
          }

          list.appendChild(card);
        });
      }
      renderLongTasks();
      renderNodeBadge();
      renderTaskPills();
      computeGlobalState();
      renderTaskSummaries();
      var initialTaskId = new URL(location.href).searchParams.get('task');
      if (initialTaskId) selectTask(initialTaskId, true, true);
      else loadHistory();
      window.addEventListener('resize', function () {
        finishMeshViewTransition(true);
        renderTaskPills();
        // Keep the original entry/replay intent while a complete trace is in flight.
        if (pendingTaskId) return;
        if (replayCtrl) {
          reflowTaskLayout();
          drawEdges(lastNodeStates);
        } else if (selectedTaskId && traceCache[selectedTaskId]) renderTrace(traceCache[selectedTaskId]);
        else if (selectedTaskId) selectTask(selectedTaskId, true);
        else computeGlobalState();
      });

      var geometryFrame = 0;
      var meshObserver = new ResizeObserver(function () {
        if (geometryFrame) return;
        geometryFrame = requestAnimationFrame(function () {
          geometryFrame = 0;
          if (meshViewTransition || pendingTaskId) return;
          reflowTaskLayout();
          drawEdges(lastNodeStates);
        });
      });
      meshObserver.observe(meshWrap);
      meshObserver.observe(meshWrap.querySelector('.mesh-cols'));
      document.fonts.ready.then(function () { renderTaskPills(); drawEdges(lastNodeStates); });

      var es = window.__neraConsoleStream || (window.__neraConsoleStream = new EventSource('/api/console/stream'));
      es.addEventListener('open', function () {
        sseBadge.classList.add('is-live');
        sseBadge.lastChild.textContent = 'SSE 实时在线';
      });
      es.addEventListener('error', function () {
        sseBadge.classList.remove('is-live');
        sseBadge.lastChild.textContent = 'SSE 重连中...';
      });
      function mergeNodeHeartbeat(hb) {
        if (!hb || !hb.node_id) return;
        var item = Object.assign({ online: true }, hb);
        var idx = -1;
        for (var i = 0; i < nodes.length; i++) {
          if (nodes[i] && nodes[i].node_id === hb.node_id) { idx = i; break; }
        }
        if (idx >= 0) nodes[idx] = Object.assign({}, nodes[idx], item);
        else nodes.push(item);
      }
      function osNodeTitle(os) {
        if (os === 'win32') return 'Win · Claude';
        if (os === 'linux') return 'Linux · Claude';
        if (os === 'darwin') return 'Mac · Claude';
        return '本地 · Claude';
      }

      function resolveLocalNodeId(nodeName) {
        if (!nodeName) return 'local-node';
        return 'local-node-' + nodeName;
      }

      function createDeviceIconSpan() {
        var iconSpan = document.createElement('span');
        iconSpan.className = 'm-icon';
        iconSpan.setAttribute('aria-hidden', 'true');
        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        var rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', '3'); rect.setAttribute('y', '4');
        rect.setAttribute('width', '18'); rect.setAttribute('height', '12');
        rect.setAttribute('rx', '2');
        var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M2 20h20');
        svg.appendChild(rect);
        svg.appendChild(path);
        iconSpan.appendChild(svg);
        return iconSpan;
      }

      function cloudWorkerLabel(devices) {
        var worker = devices.find(function (dev) { return dev && dev.node_type === 'cloud-worker' && dev.online; })
          || devices.find(function (dev) { return dev && dev.node_type === 'cloud-worker'; });
        if (!worker) return '未接入';
        if (!worker.online) return (worker.display_name || worker.node_id) + ' · 离线';
        return (worker.display_name || worker.node_id) + ' · ' + (worker.occupied_workers ?? worker.active_workers ?? 0) + '/' + (worker.max_workers ?? 1);
      }

      function syncExecutionDeviceNodes(trace) {
        nodes.forEach(function (dev) {
          if (dev && dev.node_id) deviceMetadata[dev.node_id] = Object.assign({}, deviceMetadata[dev.node_id], dev);
        });
        if (!trace && (pendingTaskId || meshViewTransition)) return;
        trace = trace || (selectedTaskId && traceCache[selectedTaskId]);
        var online = nodes.filter(function (n) { return n && n.online; });
        var visibleDevices = online.filter(function (n) { return n.node_type !== 'cloud-worker'; });
        if (selectedTaskId) {
          var used = buildTaskUsedSet(trace && trace.events, trace && trace.task, trace && trace.passport);
          visibleDevices = Object.keys(used).filter(function (id) {
            return id.startsWith('local-node-');
          }).map(function (id) {
            var nodeId = id.slice('local-node-'.length);
            return deviceMetadata[nodeId] || { node_id: nodeId };
          });
        }
        var cwLiveEl = document.getElementById('live-cloud-worker');
        var cloudDevice = nodes.find(function (dev) { return dev.node_type === 'cloud-worker'; });
        var directCloud = trace && trace.passport && trace.passport.node_id === 'cloud';
        var cloudTitle = document.querySelector('[data-node="cloud-worker"] .m-name');
        NODE_NAMES['cloud-worker'] = directCloud ? '云端轻量执行' : (cloudDevice && cloudDevice.display_name) || '云端 Worker';
        if (cloudTitle) cloudTitle.textContent = NODE_NAMES['cloud-worker'];
        if (cwLiveEl && !selectedTaskId) {
          cwLiveEl.textContent = cloudWorkerLabel(nodes);
        }
        var execCol = document.querySelector('.col-execution');
        if (!execCol) return;
        var changed = false;
        execCol.querySelectorAll('.m-node[data-dynamic-device="1"]').forEach(function (el) {
          if (!visibleDevices.some(function (dev) { return resolveLocalNodeId(dev.node_id) === el.getAttribute('data-node'); })) { el.remove(); changed = true; }
        });
        var primary = document.querySelector('.m-node[data-node="local-node"]');
        if (primary) {
          primary.style.display = selectedTaskId || visibleDevices.length ? 'none' : '';
          var liveEl = document.getElementById('live-local-node');
          var primaryNameEl = primary.querySelector('.m-name');
          if (visibleDevices.length === 0) {
            if (primaryNameEl) primaryNameEl.textContent = '执行设备';
            if (liveEl && !selectedTaskId) liveEl.textContent = '离线';
          } else {
            visibleDevices.forEach(function (dev) {
              var dynId = 'local-node-' + dev.node_id;
              var title = dev.display_name || (dev.os ? osNodeTitle(dev.os) : dev.node_id);
              NODE_NAMES[dynId] = title + ' (' + dev.node_id + ')';
              var existingCard = Array.from(execCol.querySelectorAll('.m-node[data-dynamic-device="1"]')).find(function (el) { return el.getAttribute('data-node') === dynId; });
              if (existingCard) {
                existingCard.querySelector('.m-name').textContent = title;
                if (!selectedTaskId && !lastNodeLabels[dynId]) existingCard.querySelector('.m-live').textContent = dev.node_id;
                return;
              }
              changed = true;
              var card = document.createElement('div');
              card.className = 'm-node';
              card.setAttribute('data-node', dynId);
              card.setAttribute('data-dynamic-device', '1');
              card.setAttribute('data-tip', '执行设备 ' + dev.node_id + ' · 本地 Worktree 隔离 + Claude Hooks 工具流');
              var layerTag = document.createElement('span');
              layerTag.className = 'm-layer-tag';
              layerTag.setAttribute('aria-hidden', 'true');
              layerTag.textContent = execCol.dataset.layerName;
              card.appendChild(layerTag);
              var head = document.createElement('div');
              head.className = 'm-head';
              var name = document.createElement('span');
              name.className = 'm-name';
              name.textContent = title;
              var led = document.createElement('span');
              led.className = 'm-led';
              head.appendChild(createDeviceIconSpan());
              head.appendChild(name);
              head.appendChild(led);
              var live = document.createElement('div');
              live.className = 'm-live';
              live.id = 'live-' + dynId;
              live.textContent = selectedTaskId ? dev.node_id : dev.node_id + ' · ' + (dev.active_workers || 0) + '/' + (dev.max_workers || 6);
              card.appendChild(head);
              card.appendChild(live);
              bindNode(card);
              execCol.querySelector('.col-nodes').appendChild(card);
            });
          }
          execCol.querySelectorAll('.m-node').forEach(function (card) {
            var load = card.querySelector('.m-load');
            // A historical task has no snapshot of the device's current weight or occupancy.
            var device = !selectedTaskId && nodes.find(function (dev) { return (dev.node_type === 'cloud-worker' ? 'cloud-worker' : resolveLocalNodeId(dev.node_id)) === card.getAttribute('data-node'); });
            if (!device) { if (load) load.remove(); return; }
            if (!load) { load = document.createElement('div'); load.className = 'm-load'; card.appendChild(load); }
            load.textContent = '有效权重 ' + (device.effective_weight ?? ((device.weight ?? 5) - (device.active_workers || 0))) + ' / 基础 ' + (device.weight ?? 5) + ' · 并发 ' + (device.occupied_workers ?? device.active_workers ?? 0) + '/' + (device.max_workers || 6);
          });
          if (selectedTaskId) {
            if (changed) {
              taskGridKey = '';
              applyNodes(lastNodeStates, lastNodeLabels, lastDimUnused, lastFlowEdges, lastUsedSet);
            }
          } else {
            drawEdges(lastNodeStates);
            if (changed) animateEdgesFor(680);
          }
        }
      }
      es.addEventListener('snapshot', function (e) {
        try {
          var d = JSON.parse(e.data);
          if (Array.isArray(d.long_tasks)) { longTasks = d.long_tasks; renderLongTasks(); }
          if (Array.isArray(d.active_tasks)) activeTasks = d.active_tasks;
          if (Array.isArray(d.nodes)) { nodes = d.nodes; renderNodeBadge(); syncExecutionDeviceNodes(); }
          if (Array.isArray(d.recent_tasks)) { recentTasks = d.recent_tasks; renderTaskPills(); }
          if (Array.isArray(d.recent_events)) { allEvents = d.recent_events.slice(0, 120); }
          if (!selectedTaskId) {
            computeGlobalState();
            refreshHistory();
          } else refreshOpenTrace();
        } catch (_e) {}
      });
      es.addEventListener('nodes', function (e) {
        try {
          var d = JSON.parse(e.data);
          if (Array.isArray(d.nodes)) {
            nodes = d.nodes;
            renderNodeBadge();
            syncExecutionDeviceNodes();
          }
        } catch (_e) {}
      });
      es.addEventListener('heartbeat', function (e) {
        try {
          var hb = JSON.parse(e.data);
          mergeNodeHeartbeat(hb);
          renderNodeBadge();
          syncExecutionDeviceNodes();
        } catch (_e) {}
      });
      function refreshOpenTrace() {
        traceDirty = true;
        if (traceRefreshTimer || readingTrace || !selectedTaskId) return;
        var id = selectedTaskId, version = taskSelectionVersion;
        var timer = setTimeout(async function () {
          if (traceRefreshTimer !== timer) return;
          traceRefreshTimer = null;
          if (selectedTaskId !== id || taskSelectionVersion !== version) return;
          var request = beginTraceRequest(id, version);
          readingTrace = request;
          traceDirty = false;
          try {
            await fetchAndCacheTrace(id, null, request);
            if (isCurrentTraceRequest(request) && activeTraceSelection) activeTraceSelection.present();
          } catch (_error) { /* The periodic snapshot retries a lost update. */ }
          finally {
            if (readingTrace === request) {
              readingTrace = null;
              if (traceDirty) refreshOpenTrace();
            }
          }
        }, 140);
        traceRefreshTimer = timer;
      }
      var snapTimer = null;
      es.addEventListener('long_tasks', function (event) {
        try { longTasks = JSON.parse(event.data).long_tasks || []; renderLongTasks(); } catch (_error) {}
      });
      es.addEventListener('model_health', function (event) {
        try {
          var mh = JSON.parse(event.data).model_groups;
          if (mh && typeof mh === 'object') {
            modelGroupsHealth = mh;
            if (!selectedTaskId) computeGlobalState();
          }
        } catch (_error) {}
      });
      var lastSseAt = Date.now();
      function refreshSnapshotSoon() {
        if (snapTimer) return;
        snapTimer = setTimeout(function () {
          snapTimer = null;
          fetch('/api/console/snapshot').then(function (r) { return r.ok ? r.json() : null; }).then(function (snap) {
            if (!snap) return;
            if (Array.isArray(snap.long_tasks)) { longTasks = snap.long_tasks; renderLongTasks(); }
            if (snap.model_groups && typeof snap.model_groups === 'object') modelGroupsHealth = snap.model_groups;
            if (Array.isArray(snap.active_tasks)) activeTasks = snap.active_tasks;
            if (Array.isArray(snap.nodes)) { nodes = snap.nodes; renderNodeBadge(); }
            if (Array.isArray(snap.recent_tasks)) {
              recentTasks = snap.recent_tasks;
              renderTaskPills();
            }
            if (Array.isArray(snap.recent_events)) {
              allEvents = snap.recent_events.slice(0, 120);
            }
            if (!selectedTaskId) {
              computeGlobalState();
              refreshHistory();
            } else refreshOpenTrace();
          }).catch(function () {});
        }, 150);
      }
      setInterval(function () {
        if (document.visibilityState === 'visible' && Date.now() - lastSseAt > 5000) {
          refreshSnapshotSoon();
        }
      }, 5000);

      es.addEventListener('telemetry', function (e) {
        try {
          lastSseAt = Date.now();
          var ev = JSON.parse(e.data);
          allEvents.unshift(ev);
          if (allEvents.length > 120) allEvents.pop();
          if (Array.isArray(ev.recent_tasks)) {
            recentTasks = ev.recent_tasks;
            renderTaskPills();
          } else if (ev.task_id) {
            if (!recentTasks.some(function (t) { return t && t.id === ev.task_id; })) {
              recentTasks.unshift({ id: ev.task_id, title: ev.task_id, status: 'running', updated_at: ev.ts || Date.now() });
              renderTaskPills();
              refreshSnapshotSoon();
            } else if (ev.event === 'completed' || ev.status === 'error') {
              refreshSnapshotSoon();
            }
          }
          if (selectedTaskId) {
            if (ev.task_id === selectedTaskId) {
              refreshOpenTrace();
            }
          } else {
            computeGlobalState();
            refreshHistory();
          }
        } catch (_e) {}
      });

      var navTasks = document.getElementById('nav-tasks');
      var navDevices = document.getElementById('nav-devices');
      var navGateway = document.getElementById('nav-gateway');
      var tasksViewEl = document.getElementById('tasks-view');
      var devicesViewEl = document.getElementById('devices-view');
      var gatewayViewEl = document.getElementById('gateway-view');
      var gatewayFrame = document.getElementById('gateway-frame');
      function switchView(nextView, pushHistory) {
        var isDevices = nextView === 'devices';
        var isGateway = nextView === 'gateway';
        var isTasks = !isDevices && !isGateway;
        if (tasksViewEl) tasksViewEl.hidden = !isTasks;
        if (devicesViewEl) devicesViewEl.hidden = !isDevices;
        if (gatewayViewEl) gatewayViewEl.hidden = !isGateway;
        document.body.classList.toggle('device-view', isDevices);
        document.body.classList.toggle('gateway-view', isGateway);
        if (navTasks) {
          if (isTasks) navTasks.setAttribute('aria-current', 'page');
          else navTasks.removeAttribute('aria-current');
        }
        if (navDevices) {
          if (isDevices) navDevices.setAttribute('aria-current', 'page');
          else navDevices.removeAttribute('aria-current');
        }
        if (navGateway) {
          if (isGateway) navGateway.setAttribute('aria-current', 'page');
          else navGateway.removeAttribute('aria-current');
        }
        if (scopeLabel) {
          var activeTrace = selectedTaskId && typeof traceCache !== 'undefined' && traceCache[selectedTaskId];
          scopeLabel.textContent = isDevices
            ? '设备接入与运行配置'
            : (isGateway
              ? '模型路由与网关配置'
              : (activeTrace && activeTrace.task ? '正在追踪任务：' + (activeTrace.task.title || selectedTaskId) : '任务、节点与交付记录'));
        }
        if (isTasks) {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(function () {
              if (typeof renderTaskPills === 'function') renderTaskPills();
              if (typeof drawEdges === 'function') drawEdges(lastNodeStates);
            });
          }
        }
        if (isGateway && gatewayFrame) {
          if (!gatewayFrame.getAttribute('src') && gatewayFrame.dataset.src) {
            gatewayFrame.setAttribute('src', gatewayFrame.dataset.src);
          }
          if (typeof setTimeout === 'function') {
            setTimeout(function () {
              try {
                var otp = gatewayFrame.contentDocument && gatewayFrame.contentDocument.querySelector('.hig-otp-cell');
                if (otp) otp.focus();
              } catch (_e) {}
            }, 50);
          }
        }
        if (pushHistory && window.history && window.history.pushState) {
          var tasksUrl = selectedTaskId ? '/?task=' + encodeURIComponent(selectedTaskId) : '/tasks';
          window.history.pushState({ view: nextView }, '', isDevices ? '/devices' : (isGateway ? '/gateway' : tasksUrl));
        }
        if (isTasks) {
          requestAnimationFrame(function () {
            reflowTaskLayout();
            drawEdges(lastNodeStates);
          });
        }
      }
      function bindViewLink(el, targetView) {
        if (!el) return;
        el.addEventListener('click', function (e) {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          switchView(targetView, true);
        });
      }
      bindViewLink(navTasks, 'tasks');
      bindViewLink(navDevices, 'devices');
      bindViewLink(navGateway, 'gateway');
      bindViewLink(nodeBadge, 'devices');
      window.addEventListener('popstate', function () {
        var p = window.location.pathname;
        var q = new URLSearchParams(window.location.search);
        var next = (p === '/devices' || q.get('view') === 'devices')
          ? 'devices'
          : ((p === '/gateway' || q.get('view') === 'gateway') ? 'gateway' : 'tasks');
        switchView(next, false);
      });
    }());
  </script>
  </div>
</body>
</html>`;
}
