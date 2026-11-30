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
      { id: 'github-webhook', title: 'GitHub 事件池', icon: 'webhook', init: '待命', tip: 'GitHub Issue 标签触发' }
    ]
  },
  {
    layer: 'core',
    label: '2. 核心不变层 Core',
    nodes: [
      { id: 'persona', title: '人设库', icon: 'sparkles', init: '未激活', tip: 'NERA-SOUL · 仅在对话/轻任务时加载' },
      { id: 'skills', title: '特别能力', icon: 'wrench', init: '未激活', tip: '技能与仓库规范注入' },
      { id: 'scheduler', title: '调度层', icon: 'split', init: '待机', tip: '优先级 / 并发 / 闲置窗口路由决策' },
      { id: 'cron', title: '定时守护', icon: 'clock', init: '守护中', tip: 'Watchdog 健康巡检、7天清理与自动回滚' },
      { id: 'memory', title: '记忆层', icon: 'database', init: '待机', tip: 'proper-lockfile 排他写回长期记忆' }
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
      { id: 'local-node', title: 'Mac · Claude', icon: 'laptop', init: 'MAC-MAIN', tip: '本地 Worktree 隔离 + Claude Hooks 工具流' }
    ]
  },
  {
    layer: 'delivery',
    label: '6. 交付回执 Delivery',
    nodes: [
      { id: 'github-pr', title: 'GitHub 推送', icon: 'gitpr', init: '待命', tip: '推送分支、更新状态标签并回收 Worktree' },
      { id: 'mailbox-inbox', title: '虚拟收件箱', icon: 'inbox', init: '待命', tip: '写回 Inbox 供 ChatGPT / Gemini MCP 读取' }
    ]
  }
];

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderNodeCard(node) {
  const iconPaths = ICONS[node.icon] || ICONS.cpu;
  return `<div class="m-node" data-node="${escapeAttr(node.id)}" data-tip="${escapeAttr(node.tip)}">
            <div class="m-head">
              <span class="m-icon" aria-hidden="true"><svg viewBox="0 0 24 24">${iconPaths}</svg></span>
              <span class="m-name">${escapeAttr(node.title)}</span>
              <span class="m-led"></span>
            </div>
            <div class="m-live" id="live-${escapeAttr(node.id)}">${escapeAttr(node.init)}</div>
          </div>`;
}

export function renderTopologyHtml({ activeTasks = [], recentTasks = [], nodes = [], layerStates = {}, recentEvents = [] } = {}) {
  const higCss = readAppleHigCss();
  const initialData = JSON.stringify({
    active_tasks: activeTasks,
    recent_tasks: recentTasks,
    nodes,
    layer_states: layerStates,
    recent_events: recentEvents
  }).replace(/<\//g, '<\\/');

  const colsHtml = TOPOLOGY_COLUMNS.map((col) => `        <div class="mesh-col col-${escapeAttr(col.layer || 'core')}">
          <div class="col-label">${escapeAttr(col.label)}</div>
          ${col.nodes.map(renderNodeCard).join('\n          ')}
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
      justify-content: space-between;
      gap: 14px;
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
    .brand-sub { font-size: 12px; color: var(--hig-text-secondary); margin: 1px 0 0; }
    .status-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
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
      background: var(--hig-text); border-color: var(--hig-text); color: var(--hig-bg);
      box-shadow: 0 3px 10px rgba(0,0,0,0.12);
    }
    @media (prefers-color-scheme: dark) {
      .mode-reset-btn.is-selected { background: #f5f5f7; border-color: #f5f5f7; color: #111318; }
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
    }
    .mesh-edge {
      fill: none;
      stroke: var(--hig-control-border);
      stroke-width: 1.4;
      opacity: 0.48;
      transition: stroke 0.18s ease, opacity 0.18s ease, stroke-width 0.18s ease;
    }
    .mesh-edge.is-dimmed { opacity: 0.14; }
    .mesh-edge.is-visited {
      stroke: #34c759;
      stroke-width: 2.1;
      opacity: 0.92;
      stroke-dasharray: 5 5;
      animation: flow 1.8s linear infinite;
    }
    .mesh-edge.is-active {
      stroke: var(--hig-accent);
      stroke-width: 2.6;
      opacity: 1;
      stroke-dasharray: 6 5;
      animation: flow 0.75s linear infinite;
    }
    .mesh-edge.is-reverse {
      stroke: #ff9f0a;
      stroke-width: 2.2;
      opacity: 0.95;
      stroke-dasharray: 5 4;
      animation: flow 1.1s linear infinite;
    }
    .mesh-edge.is-error {
      stroke: var(--hig-danger);
      stroke-width: 2.4;
      opacity: 0.95;
      stroke-dasharray: 5 4;
      animation: flow 1.1s linear infinite;
    }
    @keyframes flow { to { stroke-dashoffset: -22; } }

    .mesh-cols {
      position: relative;
      z-index: 2;
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 38px;
      align-items: start;
      padding-bottom: 34px;
    }
    @media (max-width: 980px) {
      .mesh-cols { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
    }
    @media (max-width: 640px) {
      .mesh-cols { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    }
    .mesh-col {
      display: flex;
      flex-direction: column;
      gap: 9px;
      min-width: 0;
    }
    .col-label {
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--hig-text-secondary);
      padding: 0 2px 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Unified 2-row compact topology node component */
    .m-node {
      position: relative;
      z-index: 2;
      border-radius: 14px;
      corner-shape: squircle;
      background: rgba(255, 255, 255, 0.92);
      border: 0.5px solid var(--hig-control-border);
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      cursor: pointer;
      transition: transform 0.16s ease, border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease, opacity 0.18s ease;
    }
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
    .m-head { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .m-icon {
      width: 15px; height: 15px; flex: none;
      color: var(--hig-text-secondary);
      display: grid; place-items: center;
    }
    .m-icon svg { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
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
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--hig-text-secondary);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      padding-left: 22px;
    }
    .m-node.is-visited .m-live, .m-node.is-active .m-live { color: var(--hig-text); }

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
    .budget-wrap {
      display: inline-flex; align-items: center; gap: 6px;
    }
    .budget-bar {
      width: 68px; height: 6px; border-radius: 999px;
      background: rgba(120, 120, 128, 0.22); overflow: hidden;
    }
    .budget-fill {
      height: 100%; border-radius: 999px; background: #34c759;
      transition: width 0.2s ease;
    }
    .budget-fill.is-warn { background: #ff9f0a; }
    .budget-fill.is-danger { background: #ff3b30; }
    .ext-link {
      font-size: 11px; font-weight: 600; color: var(--hig-accent);
      text-decoration: none; padding: 2px 8px; border-radius: 999px;
      border: 0.5px solid var(--hig-accent-border); background: var(--hig-control-bg);
    }
    .ext-link:hover { background: var(--hig-accent); color: #fff; }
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
    .ev-node-pill {
      display: inline-flex; align-items: center; gap: 4px;
      font-family: var(--hig-font); font-size: 11px; font-weight: 600;
      padding: 2px 8px; border-radius: 999px;
      background: rgba(120, 120, 128, 0.12); color: var(--hig-text);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%;
    }
    .ev-row.is-summary {
      grid-template-columns: 70px 66px 140px 210px 1fr auto;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
      border: 0.5px solid transparent;
    }
    .ev-metrics {
      display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap;
      font-size: 11px; color: var(--hig-text-secondary);
      white-space: nowrap; overflow: hidden;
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
      .ev-row.is-summary { grid-template-columns: 64px 64px 1fr auto; }
      .ev-row.is-summary > :nth-child(3), .ev-metrics { display: none; }
    }
    @media (max-width: 760px) {
      .ev-row { grid-template-columns: 64px 72px 1fr; }
      .ev-row > :nth-child(3), .ev-meta { display: none; }
    }
  </style>
</head>
<body class="topo-body">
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
          <p class="brand-sub" id="scope-label">全局实时视图 · 按任务 ID 聚合行为摘要（点击任意任务查看详细日志）</p>
        </div>
      </div>
      <div class="status-row">
        <span class="legend-row" aria-label="节点状态图例">
          <span class="legend-item"><span class="t-dot running"></span>工作中</span>
          <span class="legend-item"><span class="t-dot done"></span>已完成</span>
          <span class="legend-item"><span class="t-dot failed"></span>异常</span>
        </span>
        <a class="pill-badge is-cluster" id="node-badge" href="/nodes" title="点击管理已接入设备或接入新机器">NERA设备集群</a>
        <span class="pill-badge" id="sse-badge"><span class="pill-dot"></span><span>SSE 连接中</span></span>
      </div>
    </header>

    <section class="glass-panel">
      <div class="task-strip" id="task-strip"><span class="strip-label">最近任务追踪：</span></div>
    </section>

    <section class="glass-panel mesh-wrap" id="mesh-wrap">
      <svg class="mesh-svg" id="mesh-svg"></svg>
      <div class="mesh-cols">
${colsHtml}
      </div>
      <div class="mesh-controls">
        <button type="button" class="mesh-ctrl-btn" id="replay-btn" hidden title="重播当前任务流转动画">▶ 重播</button>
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
          <input type="search" class="filter-search" id="log-search" placeholder="搜索任务 ID / 标题..." />
        </div>
      </div>
      <div class="trace-banner" id="trace-banner" hidden></div>
      <div class="event-list" id="event-list"></div>
    </section>
  </div>
  <div class="node-tooltip" id="node-tooltip" hidden></div>

  <script id="initial-data" type="application/json">${initialData}</script>
  <script>
    (function () {
      var init = {};
      try { init = JSON.parse(document.getElementById('initial-data').textContent || '{}'); } catch (_e) {}

      var EDGES = [
        ['mcp-ingress', 'scheduler'], ['mcp-ingress', 'persona'],
        ['github-webhook', 'scheduler'], ['github-webhook', 'skills'],
        ['persona', 'cloud-light'],
        ['skills', 'passport-p'], ['skills', 'passport-team'],
        ['scheduler', 'cloud-light'], ['scheduler', 'passport-p'], ['scheduler', 'passport-team'],
        ['cloud-light', 'group/nera-brain'],
        ['passport-p', 'group/coding-fast'], ['passport-p', 'group/coding-heavy'], ['passport-p', 'group/idle-bg'],
        ['passport-team', 'group/coding-heavy'],
        ['group/nera-brain', 'cloud-worker'],
        ['group/coding-heavy', 'local-node'], ['group/coding-fast', 'local-node'], ['group/idle-bg', 'local-node'],
        ['cloud-worker', 'mailbox-inbox'],
        ['local-node', 'mailbox-inbox'], ['local-node', 'github-pr'],
        ['local-node', 'memory'], ['memory', 'mailbox-inbox']
      ];

      var selectedTaskId = '';
      var selectedNodeId = '';
      var selectedLogIdx = -1;
      var activeFilter = 'all';
      var searchQuery = '';
      var replayTimers = [];
      var SPEED_PRESETS = [
        { label: '0.5x', ms: 1400 },
        { label: '1.0x', ms: 850 },
        { label: '1.5x', ms: 550 },
        { label: '2.0x', ms: 350 }
      ];
      var speedIdx = 1;
      var lastNodeStates = {};
      var lastNodeLabels = {};
      var recentTasks = Array.isArray(init.recent_tasks) ? init.recent_tasks : [];
      var allEvents = Array.isArray(init.recent_events) ? init.recent_events : [];
      var nodes = Array.isArray(init.nodes) ? init.nodes : [];
      var traceCache = Object.create(null);
      var activeFetchCtrl = null;

      var NODE_NAMES = {
        'mcp-ingress': 'Web MCP',
        'github-webhook': 'GitHub 事件池',
        'persona': '人设库',
        'skills': '特别能力',
        'scheduler': '调度层',
        'cron': '定时守护',
        'memory': '记忆层',
        'cloud-light': '云端轻量协议',
        'passport-p': '单兵 Passport',
        'passport-team': '团队 Passport',
        'group/nera-brain': 'Nera 大脑组',
        'group/coding-heavy': 'P0 强编码组',
        'group/coding-fast': 'P1 快编码组',
        'group/idle-bg': '闲时后台组',
        'cloud-worker': '云端 Worker',
        'local-node': 'Mac · Claude',
        'github-pr': 'GitHub 推送',
        'mailbox-inbox': '虚拟收件箱'
      };

      var taskStrip = document.getElementById('task-strip');
      var eventList = document.getElementById('event-list');
      var logToolbar = document.getElementById('log-toolbar');
      var logSearch = document.getElementById('log-search');
      var traceBanner = document.getElementById('trace-banner');
      document.querySelectorAll('#log-filters .filter-chip').forEach(function (btn) {
        btn.addEventListener('click', function () {
          activeFilter = btn.getAttribute('data-filter') || 'all';
          document.querySelectorAll('#log-filters .filter-chip').forEach(function (b) {
            b.classList.toggle('is-active', b === btn);
          });
          renderTaskSummaries();
        });
      });
      if (logSearch) {
        logSearch.addEventListener('input', function () {
          searchQuery = (logSearch.value || '').trim().toLowerCase();
          renderTaskSummaries();
        });
      }
      var scopeLabel = document.getElementById('scope-label');
      var nodeBadge = document.getElementById('node-badge');
      var sseBadge = document.getElementById('sse-badge');
      var meshWrap = document.getElementById('mesh-wrap');
      var meshSvg = document.getElementById('mesh-svg');
      var replayBtn = document.getElementById('replay-btn');
      var speedBtn = document.getElementById('speed-btn');
      var nodeTooltip = document.getElementById('node-tooltip');
      if (speedBtn) {
        speedBtn.textContent = '速度 ' + SPEED_PRESETS[speedIdx].label;
        speedBtn.addEventListener('click', function () {
          speedIdx = (speedIdx + 1) % SPEED_PRESETS.length;
          speedBtn.textContent = '速度 ' + SPEED_PRESETS[speedIdx].label;
        });
      }
      if (replayBtn) {
        replayBtn.addEventListener('click', function () {
          if (!selectedTaskId) return;
          var tr = traceCache[selectedTaskId] || buildOptimisticTrace(selectedTaskId);
          if (tr) playTaskFlow(tr);
        });
      }

      function stopReplay() {
        while (replayTimers.length) clearTimeout(replayTimers.pop());
      }

      function parsePayload(ev) {
        if (!ev) return null;
        if (ev.payload && typeof ev.payload === 'object') return ev.payload;
        if (ev.payload_json) {
          try { return JSON.parse(ev.payload_json); } catch (_e) { return null; }
        }
        return null;
      }

      function resolveEventNodeId(ev, task, pp) {
        if (!ev) return '';
        var p = parsePayload(ev);
        if (ev.module === 'mcp-ingress' || ev.module === 'mailbox-api') return 'mcp-ingress';
        if (ev.module === 'github-webhook') return 'github-webhook';
        if (ev.module === 'persona' || ev.module === 'prompt-assembler' || ev.module === 'light-worker') return 'persona';
        if (ev.module === 'skills') return 'skills';
        if (ev.module === 'scheduler') return 'scheduler';
        if (ev.module === 'memory') return 'memory';
        if (ev.module === 'cloud-light') return 'cloud-light';
        if (ev.module === 'passport-p') return 'passport-p';
        if (ev.module === 'passport-team') return 'passport-team';
        if (ev.layer === 'gateway') {
          var mg = (p && (p.model_group || p.model)) || (pp && pp.model_group) || '';
          if (NODE_NAMES[mg]) return mg;
        }
        if (ev.layer === 'execution') {
          return ev.module === 'cloud-worker' ? 'cloud-worker' : 'local-node';
        }
        if (ev.module === 'mailbox-inbox') return 'mailbox-inbox';
        if (ev.module === 'github-pr') return 'github-pr';
        if (ev.layer === 'delivery') return ev.module === 'mailbox-inbox' ? 'mailbox-inbox' : 'github-pr';
        if (ev.layer === 'ingress') return (task && task.source === 'mailbox') ? 'mcp-ingress' : 'github-webhook';
        return NODE_NAMES[ev.module] ? ev.module : '';
      }

      function formatEventSummary(ev) {
        var p = parsePayload(ev);
        var parts = [ev.event || 'event'];
        if (p) {
          if (p.model_group) parts.push('模型组 ' + p.model_group);
          if (p.total_tokens) parts.push(p.total_tokens + ' tok');
          if (p.stage) parts.push('阶段 ' + p.stage);
          if (p.label) parts.push('标签 ' + p.label);
          if (p.issue) parts.push('#' + p.issue);
          if (p.email_sent) parts.push('已发邮件');
          if (p.error) parts.push('错误: ' + String(p.error).slice(0, 60));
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
          firstMatch.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }

      var lastFlowEdges = [];
      function drawEdges(nodeStates, flowEdges) {
        if (!meshWrap || !meshSvg) return;
        if (flowEdges !== undefined) lastFlowEdges = flowEdges || [];
        var wrapRect = meshWrap.getBoundingClientRect();
        var svgW = Math.max(1, wrapRect.width);
        var svgH = Math.max(1, wrapRect.height);
        meshSvg.setAttribute('viewBox', '0 0 ' + svgW + ' ' + svgH);
        while (meshSvg.firstChild) meshSvg.removeChild(meshSvg.firstChild);

        var defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
        [
          ['arrow-idle', 'rgba(142,142,147,0.55)'],
          ['arrow-visited', '#34c759'],
          ['arrow-active', '#0a84ff'],
          ['arrow-reverse', '#ff9f0a'],
          ['arrow-error', '#ff3b30']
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
        var flowMap = Object.create(null);
        (lastFlowEdges || []).forEach(function (fe) {
          if (fe && fe.from && fe.to) flowMap[fe.from + '->' + fe.to] = fe;
        });

        var itemsToDraw = [];
        EDGES.forEach(function (pair) {
          var flow = flowMap[pair[0] + '->' + pair[1]];
          var sa = nodeStates[pair[0]] || 'idle';
          var sb = nodeStates[pair[1]] || 'idle';
          var cls = 'mesh-edge';
          var markerId = 'arrow-idle';
          if (flow) {
            cls += flow.state === 'error' ? ' is-error' : (flow.state === 'active' ? ' is-active' : ' is-visited');
            markerId = flow.state === 'error' ? 'arrow-error' : (flow.state === 'active' ? 'arrow-active' : 'arrow-visited');
            delete flowMap[pair[0] + '->' + pair[1]];
          } else if (lastFlowEdges && lastFlowEdges.length > 0) {
            cls += ' is-dimmed';
          } else if (sa === 'active' || sb === 'active') {
            if (sa !== 'idle' && sb !== 'idle') { cls += ' is-active'; markerId = 'arrow-active'; }
            else if (hasSelection) cls += ' is-dimmed';
          } else if (sa !== 'idle' && sb !== 'idle') {
            cls += ' is-visited';
            markerId = 'arrow-visited';
          } else if (hasSelection) {
            cls += ' is-dimmed';
          }
          itemsToDraw.push({ from: pair[0], to: pair[1], cls: cls, markerId: markerId, forceRev: false });
        });

        Object.keys(flowMap).forEach(function (k) {
          var fe = flowMap[k];
          if (!fe || fe.from === fe.to) return;
          var aEl = document.querySelector('.m-node[data-node="' + fe.from + '"]');
          var bEl = document.querySelector('.m-node[data-node="' + fe.to + '"]');
          if (!aEl || !bEl) return;
          var isRev = aEl.getBoundingClientRect().left >= bEl.getBoundingClientRect().left;
          var cls = 'mesh-edge ' + (fe.state === 'error' ? 'is-error' : (isRev ? 'is-reverse' : (fe.state === 'active' ? 'is-active' : 'is-visited')));
          var markerId = fe.state === 'error' ? 'arrow-error' : (isRev ? 'arrow-reverse' : (fe.state === 'active' ? 'arrow-active' : 'arrow-visited'));
          itemsToDraw.push({ from: fe.from, to: fe.to, cls: cls, markerId: markerId, forceRev: isRev });
        });

        // Compute port slots per (node, side) so lines separate cleanly and only enter/exit left & right sides
        var portBuckets = Object.create(null);
        var resolvedItems = [];
        itemsToDraw.forEach(function (item) {
          var a = document.querySelector('.m-node[data-node="' + item.from + '"]');
          var b = document.querySelector('.m-node[data-node="' + item.to + '"]');
          if (!a || !b) return;
          var ar = a.getBoundingClientRect();
          var br = b.getBoundingClientRect();
          var ax = ar.left + ar.width / 2;
          var bx = br.left + br.width / 2;
          var sameCol = Math.abs(ax - bx) < 24;
          var outSide = sameCol ? 'right' : (ax < bx ? 'right' : 'left');
          var inSide = sameCol ? 'right' : (ax < bx ? 'left' : 'right');
          var outKey = item.from + ':' + outSide;
          var inKey = item.to + ':' + inSide;
          (portBuckets[outKey] = portBuckets[outKey] || []).push(item);
          (portBuckets[inKey] = portBuckets[inKey] || []).push(item);
          resolvedItems.push({ item: item, ar: ar, br: br, sameCol: sameCol, outSide: outSide, inSide: inSide, outKey: outKey, inKey: inKey });
        });

        function portOffset(bucketKey, item) {
          var list = portBuckets[bucketKey] || [item];
          if (list.length <= 1) return 0;
          var idx = list.indexOf(item);
          var spread = Math.min(7, 24 / Math.max(1, list.length - 1));
          return (idx - (list.length - 1) / 2) * spread;
        }

        resolvedItems.forEach(function (r, idx) {
          var ar = r.ar;
          var br = r.br;
          var showArrow = r.item.cls.indexOf('is-dimmed') === -1;
          var tipLen = showArrow ? 8.5 : 1;
          var outOff = portOffset(r.outKey, r.item);
          var inOff = portOffset(r.inKey, r.item);
          var y1 = ar.top + ar.height / 2 - wrapRect.top + outOff;
          var y2 = br.top + br.height / 2 - wrapRect.top + inOff;
          var x1 = (r.outSide === 'right' ? (ar.right - wrapRect.left + 1) : (ar.left - wrapRect.left - 1));
          var x2 = (r.inSide === 'left' ? (br.left - wrapRect.left - tipLen) : (br.right - wrapRect.left + tipLen));

          var d;
          if (r.sameCol) {
            var loopX = Math.max(x1, x2) + 28 + (idx % 3) * 8;
            d = 'M ' + x1 + ' ' + y1 + ' C ' + loopX + ' ' + y1 + ', ' + loopX + ' ' + y2 + ', ' + x2 + ' ' + y2;
          } else {
            var dx = Math.abs(x2 - x1);
            var ctrl = Math.max(26, Math.min(110, dx * 0.45));
            var c1x = r.outSide === 'right' ? (x1 + ctrl) : (x1 - ctrl);
            var c2x = r.inSide === 'left' ? (x2 - ctrl) : (x2 + ctrl);
            var laneShift = 0;
            if (dx > 220) {
              // Multi-column span: arch gently to separate from adjacent-column lines
              laneShift = ((idx % 2 === 0) ? -1 : 1) * (18 + (idx % 3) * 10);
            } else if (r.item.forceRev) {
              laneShift = -22;
            }
            d = 'M ' + x1 + ' ' + y1 + ' C ' + c1x + ' ' + (y1 + laneShift) + ', ' + c2x + ' ' + (y2 + laneShift) + ', ' + x2 + ' ' + y2;
          }

          var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', d);
          path.setAttribute('class', r.item.cls);
          if (showArrow) path.setAttribute('marker-end', 'url(#' + r.item.markerId + ')');
          meshSvg.appendChild(path);
        });
      }

      function applyNodes(nodeStates, labels, dimUnused, flowEdges) {
        lastNodeStates = nodeStates || {};
        lastNodeLabels = labels || {};
        document.querySelectorAll('.m-node').forEach(function (el) {
          var id = el.getAttribute('data-node');
          var st = nodeStates[id] || 'idle';
          el.classList.remove('is-active', 'is-visited', 'is-error', 'is-dimmed');
          if (st === 'active') el.classList.add('is-active');
          else if (st === 'visited') el.classList.add('is-visited');
          else if (st === 'error') el.classList.add('is-error');
          else if (dimUnused) el.classList.add('is-dimmed');
          var liveEl = document.getElementById('live-' + id);
          if (liveEl && labels[id]) liveEl.textContent = labels[id];
        });
        drawEdges(nodeStates, flowEdges);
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

        var rowTops = [];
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
          var top = btn.offsetTop;
          if (rowTops.indexOf(top) === -1) {
            if (rowTops.length >= 3) {
              taskWrap.removeChild(btn);
              break;
            }
            rowTops.push(top);
          }
        }
      }

      function formatDuration(ms) {
        if (!ms || ms < 0) return '';
        if (ms < 1000) return ms + 'ms';
        var s = ms / 1000;
        if (s < 60) return s.toFixed(1) + 's';
        return Math.floor(s / 60) + 'm' + Math.round(s % 60) + 's';
      }

      function renderTaskSummaries() {
        while (eventList.firstChild) eventList.removeChild(eventList.firstChild);
        var byTask = Object.create(null);
        var order = [];
        recentTasks.slice(0, 20).forEach(function (t) {
          if (!t || !t.id) return;
          byTask[t.id] = {
            task: t,
            events: [],
            eventCount: Number(t.event_count || 0),
            firstTs: t.first_event_ts || t.created_at || 0,
            lastTs: t.last_event_ts || t.updated_at || t.created_at || 0,
            tokens: Number(t.used_tokens || 0),
            toolCalls: Number(t.tool_calls || 0),
            requests: Number(t.requests || 0),
            hasError: Boolean(t.has_error)
          };
          order.push(t.id);
        });
        allEvents.forEach(function (ev) {
          var tid = ev.task_id || 'sys';
          if (!byTask[tid]) {
            byTask[tid] = { task: { id: tid, title: tid === 'sys' ? '系统巡检 / Watchdog' : tid, status: ev.status === 'error' ? 'failed' : 'running' }, events: [], eventCount: 0, firstTs: ev.ts || 0, lastTs: ev.ts || 0, tokens: 0, toolCalls: 0, requests: 0, hasError: false };
            order.push(tid);
          }
          var g = byTask[tid];
          g.events.push(ev);
          g.eventCount = Math.max(g.eventCount, g.events.length);
          if (ev.ts && (!g.firstTs || ev.ts < g.firstTs)) g.firstTs = ev.ts;
          if (ev.ts && ev.ts > g.lastTs) g.lastTs = ev.ts;
          if (ev.status === 'error') g.hasError = true;
          var p = parsePayload(ev);
          if (p && p.total_tokens) g.tokens = Math.max(g.tokens, Number(p.total_tokens) || 0);
        });

        order.sort(function (a, b) { return (byTask[b].lastTs || 0) - (byTask[a].lastTs || 0); });
        order = order.filter(function (tid) {
          var g = byTask[tid];
          var hasErr = g.hasError || g.task.status === 'failed';
          if (activeFilter === 'running' && ['queued', 'dispatched', 'running', 'accepting'].indexOf(g.task.status) < 0) return false;
          if (activeFilter === 'error' && !hasErr) return false;
          if (activeFilter === 'gate' && tid.indexOf('gate_') !== 0) return false;
          if (searchQuery) {
            var hay = (tid + ' ' + (g.task.title || '')).toLowerCase();
            if (hay.indexOf(searchQuery) === -1) return false;
          }
          return true;
        });
        order.slice(0, 20).forEach(function (tid) {
          var g = byTask[tid];
          var cached = traceCache[tid];
          if (cached && cached.passport && cached.passport.used_tokens) {
            g.tokens = Math.max(g.tokens, cached.passport.used_tokens);
          }
          var row = document.createElement('div');
          var hasErr = g.hasError || g.task.status === 'failed';
          row.className = 'ev-row is-summary' + (hasErr ? ' is-error' : '');
          var tsEl = document.createElement('span');
          tsEl.textContent = g.lastTs ? new Date(g.lastTs).toTimeString().slice(0, 8) : '--:--:--';
          var stEl = document.createElement('span');
          stEl.className = 'ev-layer';
          stEl.textContent = g.task.status || 'active';
          var idEl = document.createElement('span');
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
          if (g.tokens > 0) {
            var c2 = document.createElement('span');
            c2.className = 'ev-metric-chip';
            c2.textContent = (g.tokens >= 1000 ? (g.tokens / 1000).toFixed(1) + 'k' : g.tokens) + ' tok';
            metricsEl.appendChild(c2);
          }
          if (g.toolCalls > 0 || g.requests > 0) {
            var c3 = document.createElement('span');
            c3.className = 'ev-metric-chip';
            c3.textContent = (g.toolCalls ? ('工具 ' + g.toolCalls) : '') + (g.toolCalls && g.requests ? ' · ' : '') + (g.requests ? ('请求 ' + g.requests) : '');
            metricsEl.appendChild(c3);
          }

          var descEl = document.createElement('span');
          descEl.textContent = (g.task.title || tid).slice(0, 22);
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
        (list || []).slice(0, 35).forEach(function (ev, idx) {
          var nodeId = resolveEventNodeId(ev, task, pp);
          var row = document.createElement('div');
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
        var states = {};
        var labels = {
          'mcp-ingress': '待命', 'github-webhook': '待命',
          'persona': '待机', 'skills': '待机', 'scheduler': '巡检调度中', 'memory': '待机', 'cron': '守护中',
          'cloud-light': '待机', 'passport-p': '待机', 'passport-team': '待机',
          'group/nera-brain': '待机', 'group/coding-heavy': '待机', 'group/coding-fast': '待机', 'group/idle-bg': '待机',
          'cloud-worker': '待机', 'local-node': 'MAC-MAIN', 'mailbox-inbox': '待命', 'github-pr': '待命'
        };
        var taskStatusMap = Object.create(null);
        recentTasks.forEach(function (t) { if (t && t.id) taskStatusMap[t.id] = t.status; });
        allEvents.slice(0, 20).reverse().forEach(function (ev) {
          var tStatus = ev.task_id ? taskStatusMap[ev.task_id] : null;
          var taskDone = !tStatus || tStatus === 'done' || tStatus === 'failed';
          var active = !taskDone && ev.event !== 'completed' && ev.status !== 'idle';
          if (!active && ev.status !== 'error') return;
          var st = ev.status === 'error' ? 'error' : 'visited';
          var p = ev.payload || (ev.payload_json ? (function () { try { return JSON.parse(ev.payload_json); } catch (_e) { return null; } }()) : null);
          if (ev.module === 'mcp-ingress' || ev.module === 'mailbox-api') { states['mcp-ingress'] = st; labels['mcp-ingress'] = ev.event; }
          if (ev.module === 'github-webhook') { states['github-webhook'] = st; labels['github-webhook'] = ev.event; }
          if (ev.module === 'persona' || ev.module === 'prompt-assembler' || ev.module === 'light-worker') { states['persona'] = st; labels['persona'] = 'NERA-SOUL'; }
          if (ev.module === 'skills') { states['skills'] = st; labels['skills'] = '已装配'; }
          if (ev.module === 'scheduler') { states['scheduler'] = st; labels['scheduler'] = ev.event; }
          if (ev.module === 'memory') { states['memory'] = st; labels['memory'] = '已加锁写入'; }
          if (ev.module === 'cloud-light') { states['cloud-light'] = st; labels['cloud-light'] = '云端直出'; }
          if (ev.module === 'passport-p') { states['passport-p'] = st; labels['passport-p'] = ev.passport_id || 'active'; }
          if (ev.module === 'passport-team') { states['passport-team'] = st; labels['passport-team'] = ev.passport_id || 'active'; }
          if (ev.layer === 'gateway' && p && (p.model_group || p.model)) {
            var mg = p.model_group || p.model;
            if (labels[mg] !== undefined) { states[mg] = st; labels[mg] = (p.total_tokens ? p.total_tokens + ' tok' : ev.event); }
          }
          if (ev.layer === 'execution') {
            if (ev.module === 'cloud-worker') { states['cloud-worker'] = st; labels['cloud-worker'] = ev.event; }
            else { states['local-node'] = st; labels['local-node'] = ev.module; }
          }
          if (ev.module === 'mailbox-inbox') { states['mailbox-inbox'] = st; labels['mailbox-inbox'] = '已回写'; }
        });
        applyNodes(states, labels, false, []);
      }

      function buildFlowEdgesFromEvents(evs, t, pp) {
        var ordered = (evs || []).slice().sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
        var isRunning = t && ['queued', 'dispatched', 'running', 'accepting'].indexOf(t.status) >= 0;
        var edgeMap = Object.create(null);
        var list = [];
        var prevNid = '';
        ordered.forEach(function (ev, idx) {
          var nid = resolveEventNodeId(ev, t, pp);
          if (!nid) return;
          if (prevNid && prevNid !== nid) {
            var key = prevNid + '->' + nid;
            var isLast = idx === ordered.length - 1;
            var st = ev.status === 'error' ? 'error' : ((isRunning && isLast && ev.event !== 'completed') ? 'active' : 'visited');
            if (!edgeMap[key]) {
              edgeMap[key] = { from: prevNid, to: nid, state: st };
              list.push(edgeMap[key]);
            } else {
              edgeMap[key].state = st;
            }
          }
          prevNid = nid;
        });
        return list;
      }

      function renderTrace(trace) {
        if (!trace || !trace.task) return;
        var t = trace.task;
        var pp = trace.passport;
        var evs = trace.events || [];
        var states = {};
        var labels = {
          'mcp-ingress': '未经过', 'github-webhook': '未经过',
          'persona': '未加载', 'skills': '未加载', 'scheduler': '未经过', 'memory': '未写入', 'cron': '守护中',
          'cloud-light': '未经过', 'passport-p': '未经过', 'passport-team': '未经过',
          'group/nera-brain': '未经过', 'group/coding-heavy': '未经过', 'group/coding-fast': '未经过', 'group/idle-bg': '未经过',
          'cloud-worker': '未经过', 'local-node': '未经过', 'mailbox-inbox': '未经过', 'github-pr': '未经过'
        };

        var isRunning = ['queued', 'dispatched', 'running', 'accepting'].indexOf(t.status) >= 0;
        if (t.source === 'mailbox') { states['mcp-ingress'] = 'visited'; labels['mcp-ingress'] = t.thread_id || 'MCP'; }
        else { states['github-webhook'] = 'visited'; labels['github-webhook'] = t.source; }

        evs.forEach(function (ev) {
          var active = isRunning && ev.event !== 'completed' && ev.status !== 'idle';
          var st = ev.status === 'error' ? 'error' : (active ? 'active' : 'visited');
          var p = ev.payload_json ? (function () { try { return JSON.parse(ev.payload_json); } catch (_e) { return null; } }()) : null;
          if (ev.module === 'persona' || ev.module === 'prompt-assembler' || ev.module === 'light-worker') { states['persona'] = st; labels['persona'] = 'NERA-SOUL'; }
          if (ev.module === 'skills') { states['skills'] = st; labels['skills'] = '已装配'; }
          if (ev.module === 'scheduler') { states['scheduler'] = st; labels['scheduler'] = '-> ' + t.target_node; }
          if (ev.module === 'memory') { states['memory'] = st; labels['memory'] = '已写入'; }
          if (ev.module === 'cloud-light') { states['cloud-light'] = st; labels['cloud-light'] = '直出'; }
          if (ev.module === 'passport-p') { states['passport-p'] = st; labels['passport-p'] = ev.passport_id || 'issued'; }
          if (ev.module === 'passport-team') { states['passport-team'] = st; labels['passport-team'] = ev.passport_id || 'issued'; }
          if (ev.layer === 'gateway' && p) {
            var mg = p.model_group || p.model || (pp && pp.model_group);
            if (mg && labels[mg] !== undefined) { states[mg] = st; labels[mg] = (pp ? pp.used_tokens + ' tok' : ev.event); }
          }
          if (ev.layer === 'execution') {
            if (ev.module === 'cloud-worker') { states['cloud-worker'] = st; labels['cloud-worker'] = '云端完成'; }
            else { states['local-node'] = st; labels['local-node'] = ev.module; }
          }
          if (ev.module === 'mailbox-inbox') { states['mailbox-inbox'] = st; labels['mailbox-inbox'] = '已写回'; }
          if (ev.module === 'github-pr') { states['github-pr'] = st; labels['github-pr'] = (p && p.label) ? p.label : '已更新'; }
        });

        if (pp) {
          if (pp.engine === 'cloud-light') { states['cloud-light'] = states['cloud-light'] || 'visited'; labels['cloud-light'] = pp.id; states['cloud-worker'] = states['cloud-worker'] || 'visited'; labels['cloud-worker'] = '云端直出'; }
          if (pp.engine === 'claude-p') { states['passport-p'] = states['passport-p'] || 'visited'; labels['passport-p'] = pp.id; states['local-node'] = states['local-node'] || (isRunning ? 'active' : 'visited'); labels['local-node'] = pp.node_id + ' · claude-p'; }
          if (pp.engine === 'claude-team') { states['passport-team'] = states['passport-team'] || 'visited'; labels['passport-team'] = pp.id; states['local-node'] = states['local-node'] || (isRunning ? 'active' : 'visited'); labels['local-node'] = pp.node_id + ' · claude-team'; }
          if (pp.model_group && labels[pp.model_group] !== undefined) {
            states[pp.model_group] = isRunning && t.status === 'running' ? 'active' : 'visited';
            labels[pp.model_group] = pp.used_tokens + ' tok';
          }
        }
        if (t.status === 'done') {
          if (t.source === 'mailbox') { states['mailbox-inbox'] = 'visited'; labels['mailbox-inbox'] = '可读取回执'; }
          if (t.target_node === 'local') { states['github-pr'] = 'visited'; labels['github-pr'] = '已推送回收'; }
        }

        scopeLabel.textContent = '正在追踪任务：' + (t.title || t.id);
        traceBanner.hidden = false;
        traceBanner.title = '点击此条收起并返回全部实时监控';
        while (traceBanner.firstChild) traceBanner.removeChild(traceBanner.firstChild);
        var bannerMain = document.createElement('div');
        bannerMain.className = 'trace-banner-main';
        bannerMain.textContent = '▾ 任务 ID: ' + t.id + ' ｜ 状态: ' + t.status + ' ｜ 节点: ' + (pp ? pp.node_id : t.target_node) + (pp ? (' ｜ Passport: ' + pp.id + ' ｜ 模型组: ' + pp.model_group) : '');
        traceBanner.appendChild(bannerMain);

        if (pp && pp.max_tokens > 0) {
          var pct = Math.min(100, Math.round((pp.used_tokens || 0) / pp.max_tokens * 100));
          var bWrap = document.createElement('span');
          bWrap.className = 'budget-wrap';
          var bBar = document.createElement('span');
          bBar.className = 'budget-bar';
          var bFill = document.createElement('span');
          bFill.className = 'budget-fill' + (pct >= 100 ? ' is-danger' : (pct >= 80 ? ' is-warn' : ''));
          bFill.style.width = pct + '%';
          bBar.appendChild(bFill);
          var bTxt = document.createElement('span');
          bTxt.textContent = (pp.used_tokens || 0) + '/' + pp.max_tokens + ' tok (' + pct + '%)';
          bWrap.appendChild(bBar); bWrap.appendChild(bTxt);
          traceBanner.appendChild(bWrap);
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
        traceBanner.onclick = function () { selectTask(''); };

        var flowEdges = buildFlowEdgesFromEvents(evs, t, pp);
        applyNodes(states, labels, true, flowEdges);
        renderEvents(evs.slice().reverse(), t, pp);
      }

      function playTaskFlow(trace) {
        stopReplay();
        if (!trace || !trace.task) return;
        var t = trace.task;
        var pp = trace.passport;
        var ordered = (trace.events || []).slice().sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
        var hops = [];
        ordered.forEach(function (ev) {
          var nid = resolveEventNodeId(ev, t, pp);
          if (!nid) return;
          if (!hops.length || hops[hops.length - 1].nid !== nid) {
            hops.push({ nid: nid, ev: ev });
          } else {
            hops[hops.length - 1].ev = ev;
          }
        });
        if (!hops.length) {
          var fallbackNid = t.source === 'mailbox' ? 'mcp-ingress' : 'github-webhook';
          hops.push({ nid: fallbackNid, ev: { event: t.status || 'start', status: 'running' } });
        }
        var states = {};
        var labels = {};
        var flowEdges = [];
        var edgeSeen = Object.create(null);

        function scheduleStep(idx) {
          if (selectedTaskId !== t.id) return;
          if (idx >= hops.length) {
            var endTm = setTimeout(function () {
              if (selectedTaskId === t.id) renderTrace(trace);
            }, Math.min(450, SPEED_PRESETS[speedIdx].ms));
            replayTimers.push(endTm);
            return;
          }
          var hop = hops[idx];
          for (var k in states) {
            if (states[k] === 'active') states[k] = 'visited';
          }
          flowEdges.forEach(function (fe) {
            if (fe.state === 'active') fe.state = 'visited';
          });
          if (idx > 0) {
            var prevNid = hops[idx - 1].nid;
            var eKey = prevNid + '->' + hop.nid;
            var eState = hop.ev.status === 'error' ? 'error' : 'active';
            if (!edgeSeen[eKey]) {
              edgeSeen[eKey] = { from: prevNid, to: hop.nid, state: eState };
              flowEdges.push(edgeSeen[eKey]);
            } else {
              edgeSeen[eKey].state = eState;
            }
          }
          states[hop.nid] = hop.ev.status === 'error' ? 'error' : 'active';
          labels[hop.nid] = hop.ev.event || '处理中';
          applyNodes(states, labels, true, flowEdges);

          // Read SPEED_PRESETS[speedIdx].ms dynamically before scheduling next hop
          var tm = setTimeout(function () {
            scheduleStep(idx + 1);
          }, SPEED_PRESETS[speedIdx].ms);
          replayTimers.push(tm);
        }

        scheduleStep(0);
      }

      function buildOptimisticTrace(taskId) {
        var t = null;
        for (var i = 0; i < recentTasks.length; i++) {
          if (recentTasks[i] && recentTasks[i].id === taskId) { t = recentTasks[i]; break; }
        }
        if (!t) return null;
        var evs = allEvents.filter(function (e) { return e && e.task_id === taskId; }).slice().reverse();
        var pp = (t.engine || t.model_group || t.passport_id) ? {
          id: t.passport_id || 'pending',
          engine: t.engine || (t.target_node === 'cloud' ? 'cloud-light' : 'claude-p'),
          model_group: t.model_group || '',
          node_id: t.target_node || 'local',
          used_tokens: t.used_tokens || 0,
          max_tokens: t.max_tokens || 0
        } : null;
        return { task: t, passport: pp, events: evs };
      }

      function fetchAndCacheTrace(taskId, signal) {
        return fetch('/api/console/tasks/' + encodeURIComponent(taskId) + '/trace', signal ? { signal: signal } : undefined)
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (trace) {
            if (trace && trace.task) traceCache[taskId] = trace;
            return trace;
          });
      }

      function selectTask(taskId, skipReplay) {
        stopReplay();
        selectedTaskId = taskId || '';
        selectedNodeId = '';
        selectedLogIdx = -1;
        if (replayBtn) replayBtn.hidden = !selectedTaskId;
        if (logToolbar) logToolbar.hidden = Boolean(selectedTaskId);
        renderTaskPills();
        if (activeFetchCtrl) { try { activeFetchCtrl.abort(); } catch (_e) {} activeFetchCtrl = null; }
        if (!selectedTaskId) {
          scopeLabel.textContent = '全局实时视图 · 按任务 ID 聚合行为摘要（点击任意任务查看详细日志）';
          traceBanner.hidden = true;
          computeGlobalState();
          renderTaskSummaries();
          return;
        }
        if (traceCache[selectedTaskId]) {
          renderTrace(traceCache[selectedTaskId]);
          if (!skipReplay) playTaskFlow(traceCache[selectedTaskId]);
          return;
        }
        var optimistic = buildOptimisticTrace(selectedTaskId);
        if (optimistic) {
          renderTrace(optimistic);
          if (!skipReplay) playTaskFlow(optimistic);
        }

        var reqTaskId = selectedTaskId;
        activeFetchCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        fetchAndCacheTrace(reqTaskId, activeFetchCtrl ? activeFetchCtrl.signal : null)
          .then(function (trace) {
            if (trace && selectedTaskId === reqTaskId) {
              renderTrace(trace);
              if (!skipReplay && !optimistic) playTaskFlow(trace);
            }
          })
          .catch(function () {});
      }

      document.querySelectorAll('.m-node').forEach(function (el) {
        var nid = el.getAttribute('data-node');
        el.addEventListener('click', function () {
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
          var latestEv = allEvents.find(function (ev) { return resolveEventNodeId(ev) === nid; });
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
          lDiv.textContent = '当前状态: ' + liveTxt + (latestEv ? (' · 最近事件: ' + (latestEv.event || '')) : '');
          var tDiv = document.createElement('div');
          tDiv.className = 'nt-tip';
          tDiv.textContent = el.getAttribute('data-tip') || '';
          nodeTooltip.appendChild(h); nodeTooltip.appendChild(lDiv); nodeTooltip.appendChild(tDiv);
          nodeTooltip.hidden = false;
          nodeTooltip.style.left = Math.min(window.innerWidth - 315, e.clientX + 14) + 'px';
          nodeTooltip.style.top = Math.min(window.innerHeight - 130, e.clientY + 14) + 'px';
        });
        el.addEventListener('mousemove', function (e) {
          if (!nodeTooltip || nodeTooltip.hidden) return;
          nodeTooltip.style.left = Math.min(window.innerWidth - 315, e.clientX + 14) + 'px';
          nodeTooltip.style.top = Math.min(window.innerHeight - 130, e.clientY + 14) + 'px';
        });
        el.addEventListener('mouseleave', function () {
          if (nodeTooltip) nodeTooltip.hidden = true;
        });
      });

      renderNodeBadge();
      renderTaskPills();
      computeGlobalState();
      renderTaskSummaries();
      setTimeout(function () {
        recentTasks.slice(0, 5).forEach(function (t) {
          if (t && t.id && !traceCache[t.id]) fetchAndCacheTrace(t.id).catch(function () {});
        });
      }, 200);
      window.addEventListener('resize', function () {
        renderTaskPills();
        if (selectedTaskId && traceCache[selectedTaskId]) renderTrace(traceCache[selectedTaskId]);
        else if (selectedTaskId) selectTask(selectedTaskId);
        else computeGlobalState();
      });

      var es = new EventSource('/api/console/stream');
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
      function syncExecutionDeviceNodes() {
        var online = nodes.filter(function (n) { return n && n.online; });
        var execCol = document.querySelector('.col-execution');
        if (!execCol) return;
        execCol.querySelectorAll('.m-node[data-dynamic-device="1"]').forEach(function (el) { el.remove(); });
        var primary = document.querySelector('.m-node[data-node="local-node"]');
        if (primary) {
          var liveEl = document.getElementById('live-local-node');
          if (online.length === 0) {
            if (liveEl && !selectedTaskId) liveEl.textContent = '离线';
          } else if (online.length === 1) {
            if (liveEl && !selectedTaskId) liveEl.textContent = online[0].node_id + ' · ' + (online[0].active_workers || 0) + '/' + (online[0].max_workers || 6);
          } else {
            if (liveEl && !selectedTaskId) liveEl.textContent = online[0].node_id + ' · ' + (online[0].active_workers || 0) + '/' + (online[0].max_workers || 6);
            online.slice(1).forEach(function (dev) {
              var card = document.createElement('div');
              card.className = 'm-node';
              card.setAttribute('data-node', 'local-node-' + dev.node_id);
              card.setAttribute('data-dynamic-device', '1');
              card.setAttribute('data-tip', '在线设备 ' + dev.node_id + ' · ' + (dev.os || 'remote'));
              var head = document.createElement('div');
              head.className = 'm-head';
              var name = document.createElement('span');
              name.className = 'm-name';
              name.textContent = dev.node_id;
              var led = document.createElement('span');
              led.className = 'm-led';
              head.appendChild(name); head.appendChild(led);
              var live = document.createElement('div');
              live.className = 'm-live';
              live.textContent = (dev.active_workers || 0) + '/' + (dev.max_workers || 6) + ' workers';
              card.appendChild(head); card.appendChild(live);
              execCol.appendChild(card);
            });
          }
          drawEdges(lastNodeStates);
        }
      }
      es.addEventListener('snapshot', function (e) {
        try {
          var d = JSON.parse(e.data);
          if (Array.isArray(d.nodes)) { nodes = d.nodes; renderNodeBadge(); syncExecutionDeviceNodes(); }
          if (Array.isArray(d.recent_tasks)) { recentTasks = d.recent_tasks; renderTaskPills(); }
          if (Array.isArray(d.recent_events)) { allEvents = d.recent_events.slice(0, 120); }
          if (!selectedTaskId) {
            computeGlobalState();
            renderTaskSummaries();
          }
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
      var snapTimer = null;
      var lastSseAt = Date.now();
      function refreshSnapshotSoon() {
        if (snapTimer) return;
        snapTimer = setTimeout(function () {
          snapTimer = null;
          fetch('/api/console/snapshot').then(function (r) { return r.ok ? r.json() : null; }).then(function (snap) {
            if (!snap) return;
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
              renderTaskSummaries();
            }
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
          if (ev.task_id && traceCache[ev.task_id]) {
            traceCache[ev.task_id].events = traceCache[ev.task_id].events || [];
            traceCache[ev.task_id].events.push(ev);
          }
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
              if (traceCache[selectedTaskId]) renderTrace(traceCache[selectedTaskId]);
              else selectTask(selectedTaskId, true);
            }
          } else {
            computeGlobalState();
            renderTaskSummaries();
          }
        } catch (_e) {}
      });
    }());
  </script>
</body>
</html>`;
}
