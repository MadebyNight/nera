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

function readStaticAsset(relativePath) {
  return fs.readFileSync(path.join(REPO_ROOT, 'cloud', 'static', relativePath), 'utf8').replace(/\n$/, '');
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
      { id: 'persona', title: '大脑分诊', icon: 'sparkles', init: '未激活', tip: 'Brain Triage · 轻任务分诊与执行监督' },
      { id: 'scheduler', title: '调度层', icon: 'split', init: '待机', tip: '优先级 / 并发 / 闲置窗口路由决策' },
      { id: 'skills', title: '特别能力', icon: 'wrench', init: '未激活', tip: '.agents/skills 与仓库规范注入' },
      { id: 'cron', title: '定时守护', icon: 'clock', init: '守护中', tip: 'Watchdog 健康巡检、7天清理与自动回滚' },
      { id: 'memory', title: '验收裁决', icon: 'database', init: '待机', tip: '独立验收阶段与云端强校验裁决（通过 / 打回 / 免验收直通）' }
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
  return `<div class="m-node" data-node="${escapeAttr(node.id)}" data-tip="${escapeAttr(node.tip)}" aria-label="${escapeAttr(node.title)}">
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
  const topoCss = readStaticAsset('topology.css');
  const topoJs = readStaticAsset('topology.js')
    .replace('/*__LAYOUT_TASK_NODES__*/', () => layoutTaskNodes.toString())
    .replace('/*__ROUTE_TASK_EDGES__*/', () => routeTaskEdges.toString());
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
${topoCss}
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
        <a href="/tasks" id="nav-tasks" ${tasks ? 'aria-current="page"' : ''}><span class="nav-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9h10M7 13h6M7 17h4"/></svg></span><span class="nav-txt">任务</span></a>
        <a href="/devices" id="nav-devices" ${devices ? 'aria-current="page"' : ''}><span class="nav-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 20h20"/></svg></span><span class="nav-txt">设备</span></a>
        <a href="/gateway" id="nav-gateway" ${gateway ? 'aria-current="page"' : ''}><span class="nav-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/></svg></span><span class="nav-txt">网关</span></a>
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
    <div class="m-seg-bar" id="m-seg-bar">
      <button type="button" class="m-seg-btn is-active" data-mseg="list">任务列表</button>
      <button type="button" class="m-seg-btn" data-mseg="topo">6层拓扑 (18节点)</button>
    </div>
    <section class="glass-panel task-strip-panel">
      <div class="task-strip" id="task-strip"><span class="strip-label">最近任务追踪：</span></div>
    </section>

    <section class="glass-panel mesh-wrap" id="mesh-wrap">
      <svg class="mesh-svg" id="mesh-svg"></svg>
      <div class="mesh-cols">
${colsHtml}
      </div>
      <div class="m-mobile-inspector" id="m-mobile-inspector" aria-live="polite"></div>
      <div class="mesh-controls">
        <button type="button" class="mesh-ctrl-btn" id="pause-btn" hidden title="暂停或继续当前流转动画">⏸ 暂停</button>
        <button type="button" class="mesh-ctrl-btn" id="skip-btn" hidden title="跳过动画直接显示任务最终状态">⏭ 结束播放</button>
        <button type="button" class="mesh-ctrl-btn" id="replay-btn" hidden title="重播当前任务流转动画">▶ 重播</button>
        <button type="button" class="mesh-ctrl-btn" id="flow-detail-btn" hidden title="切换主干简化连线 / 全部内部往返飞线">全部连线</button>
        <button type="button" class="mesh-ctrl-btn" id="speed-btn" title="点击切换流转动画播放速度">速度 1.0x</button>
      </div>
    </section>

    <section class="glass-panel log-panel-card">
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
      <button type="button" class="m-back-btn" id="m-back-btn" hidden>← 返回任务</button>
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
${topoJs}
  </script>
  </div>
</body>
</html>`;
}
