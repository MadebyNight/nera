function psSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

export function buildAgentJoinPrompt({
  osName = 'linux',
  nodeId = '',
  token = '',
  publicBase = '',
  wsBase = '',
  magpieHost = '',
  magpieKey = '',
  workDir = '',
  bashCommand = ''
} = {}) {
  const dirNote = workDir
    ? `工作目录已指定为：${workDir}`
    : (osName === 'win32'
      ? '请先确认本机 Nera 工作目录（例如 %USERPROFILE%\\nera-work 或当前项目目录），并将其写入 NERA_WORKDIR。'
      : '请先确认本机 Nera 工作目录（例如 ~/nera-work 或当前项目目录），并将其写入 NERA_WORKDIR。');

  if (osName === 'win32') {
    const wdLine = workDir
      ? `$env:NERA_WORKDIR = ${psSingleQuote(workDir)}`
      : '$env:NERA_WORKDIR = "$env:USERPROFILE\\nera-work"  # 如需指定其他目录请替换此处';
    const magpieLines = magpieKey
      ? `$env:MAGPIE_HOST = ${psSingleQuote(magpieHost)}\n$env:MAGPIE_CLIENT_KEY = ${psSingleQuote(magpieKey)}\n`
      : '';
    return [
      `请帮我将当前 Windows 设备接入 Nera Cloud 集群（节点名：${nodeId}）。`,
      dirNote,
      '',
      '1. 在 PowerShell 中执行以下安装命令（不要打印或泄露其中的密钥）：',
      '```powershell',
      '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
      `$env:NERA_BASE_URL = ${psSingleQuote(publicBase)}`,
      `$env:NERA_CLOUD_WS_URL = ${psSingleQuote(wsBase)}`,
      `$env:NERA_NODE_ID = ${psSingleQuote(nodeId)}`,
      `$env:NERA_NODE_SECRET = ${psSingleQuote(token)}`,
      magpieLines + wdLine,
      'irm "$env:NERA_BASE_URL/install.ps1" | iex',
      '```',
      '',
      '2. 安装完成后请验证节点状态并回报结果：',
      '- 运行 `& "$env:USERPROFILE\\.nera-node\\nera-node.cmd" status`（或检查 `%TEMP%\\nera-local-daemon-status.json` 中 `"connected":true`）。',
      '- 确认无误后汇报当前主机名、Node 版本、工作目录以及在线状态。'
    ].join('\n');
  }

  const osLabel = osName === 'darwin' ? 'macOS' : 'Linux';
  const checkCmd = '"$HOME/.local/bin/nera-node" status';
  const cmdWithWorkdir = workDir
    ? bashCommand
    : bashCommand.replace(/ bash$/, ' NERA_WORKDIR="$HOME/nera-work" bash');

  return [
    `请帮我将当前 ${osLabel} 设备接入 Nera Cloud 集群（节点名：${nodeId}）。`,
    dirNote,
    '',
    '1. 在终端中执行以下安装命令（不要打印或泄露其中的密钥）：',
    '```bash',
    cmdWithWorkdir,
    '```',
    '',
    '2. 安装完成后请验证节点状态并回报结果：',
    '```bash',
    checkCmd,
    '```',
    '- 确认节点在线、工具已就绪，且心跳时间戳持续更新。',
    '- 确认无误后汇报当前主机名、Node 版本、工作目录以及在线状态。'
  ].join('\n');
}

export const deviceStyles = `
    .btn {
      display: inline-flex; align-items: center; gap: 6px;
      font: inherit; font-size: 12.5px; font-weight: 500;
      padding: 7px 14px; border-radius: 999px;
      border: 0.5px solid var(--hig-control-border);
      background: var(--hig-control-bg); color: var(--hig-text);
      cursor: pointer; text-decoration: none;
      transition: all 0.15s ease;
    }
    .btn:hover { border-color: var(--hig-accent); background: var(--hig-accent-soft); }
    .btn-primary { background: var(--hig-accent); border-color: var(--hig-accent); color: #fff; }
    .btn-primary:hover { background: var(--hig-accent-hover); border-color: var(--hig-accent-hover); }
    .btn-danger { color: var(--hig-danger); border-color: rgba(255, 59, 48, 0.35); background: var(--hig-danger-bg); }
    .sec-title { font-size: 14px; font-weight: 600; margin: 0; }

    #devices-view[hidden] { display: none; }
    .devices-toolbar {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      margin-bottom: 14px; flex-wrap: wrap;
    }
    .devices-toolbar-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .devices-count { font-size: 13px; font-weight: 600; color: var(--hig-text); font-variant-numeric: tabular-nums; }
    .local-connect { font-size: 11.5px; padding: 5px 11px; }
    .local-connect-status { color: var(--hig-text-secondary); font-size: 11.5px; margin: 0; }

    .node-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
      align-items: start;
    }
    @media (max-width: 920px) {
      .node-grid { grid-template-columns: minmax(0, 1fr); }
    }

    .node-row {
      display: flex; flex-direction: column; gap: 12px;
      padding: 16px 18px; border-radius: 20px; corner-shape: squircle;
      background: var(--hig-glass-bg);
      border: 1px solid var(--hig-glass-border);
      box-shadow: 0 8px 28px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.55);
      backdrop-filter: blur(22px) saturate(160%);
      -webkit-backdrop-filter: blur(22px) saturate(160%);
      font-size: 13px; font-variant-numeric: tabular-nums;
      transition: border-color 0.18s ease, box-shadow 0.18s ease;
    }
    .node-row.is-online {
      border-color: var(--hig-glass-border);
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.07), inset 0 1px 0 rgba(255, 255, 255, 0.65);
    }
    @media (prefers-color-scheme: dark) {
      .node-row {
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.10);
      }
      .node-row.is-online {
        border-color: rgba(255, 255, 255, 0.14);
        background:
          radial-gradient(circle at 12% 10%, rgba(125, 211, 252, 0.06), transparent 46%),
          var(--hig-glass-bg);
        box-shadow: 0 14px 34px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.14);
      }
    }
    .node-row:hover { border-color: rgba(120, 170, 255, 0.42); }

    .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
    .node-identity { display: flex; gap: 11px; align-items: center; min-width: 0; flex: 1; }
    .os-badge {
      position: relative;
      width: 40px; height: 40px; flex: 0 0 40px; border-radius: 12px;
      display: grid; place-items: center;
      background: rgba(120, 130, 150, 0.14); border: 1px solid var(--hig-control-border);
      color: var(--hig-text);
      transition: box-shadow 0.2s ease, transform 0.2s ease;
    }
    @keyframes os-breathe-darwin {
      0%, 100% {
        box-shadow: 0 0 14px rgba(186, 230, 253, 0.35), 0 0 28px rgba(226, 232, 240, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.45);
      }
      50% {
        box-shadow: 0 0 22px rgba(186, 230, 253, 0.72), 0 0 44px rgba(125, 211, 252, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.72);
      }
    }
    @keyframes os-breathe-linux {
      0%, 100% {
        box-shadow: 0 0 14px rgba(251, 191, 36, 0.34), 0 0 28px rgba(245, 158, 11, 0.18), inset 0 1px 0 rgba(253, 230, 138, 0.35);
      }
      50% {
        box-shadow: 0 0 24px rgba(251, 191, 36, 0.72), 0 0 46px rgba(245, 158, 11, 0.38), inset 0 1px 0 rgba(254, 243, 199, 0.65);
      }
    }
    @keyframes os-breathe-win32 {
      0%, 100% {
        box-shadow: 0 0 14px rgba(56, 189, 248, 0.36), 0 0 28px rgba(14, 165, 233, 0.18), inset 0 1px 0 rgba(186, 230, 253, 0.35);
      }
      50% {
        box-shadow: 0 0 24px rgba(56, 189, 248, 0.75), 0 0 46px rgba(14, 165, 233, 0.40), inset 0 1px 0 rgba(224, 242, 254, 0.65);
      }
    }
    .os-badge.os-win32 {
      color: #0284c7;
      background: linear-gradient(145deg, rgba(56, 189, 248, 0.24), rgba(2, 132, 199, 0.14));
      border-color: rgba(56, 189, 248, 0.48);
      box-shadow: 0 0 18px rgba(56, 189, 248, 0.30), inset 0 1px 0 rgba(186, 230, 253, 0.45);
    }
    .os-badge.os-win32 svg { filter: drop-shadow(0 0 6px rgba(56, 189, 248, 0.65)); }
    .os-badge.os-darwin {
      color: #1e293b;
      background: linear-gradient(145deg, rgba(226, 232, 240, 0.55), rgba(148, 163, 184, 0.22));
      border-color: rgba(148, 163, 184, 0.45);
      box-shadow: 0 0 16px rgba(100, 116, 139, 0.20), inset 0 1px 0 rgba(255, 255, 255, 0.75);
    }
    .os-badge.os-darwin svg { filter: drop-shadow(0 1px 3px rgba(15, 23, 42, 0.18)); }
    .os-badge.os-linux {
      color: #d97706;
      background: linear-gradient(145deg, rgba(251, 191, 36, 0.26), rgba(217, 119, 6, 0.14));
      border-color: rgba(251, 191, 36, 0.46);
      box-shadow: 0 0 18px rgba(251, 191, 36, 0.28), inset 0 1px 0 rgba(253, 230, 138, 0.45);
    }
    .os-badge.os-linux svg { filter: drop-shadow(0 0 6px rgba(251, 191, 36, 0.6)); }
    @media (prefers-color-scheme: dark) {
      .os-badge.os-darwin {
        color: #ffffff;
        background: linear-gradient(145deg, rgba(186, 230, 253, 0.26), rgba(148, 163, 184, 0.14));
        border-color: rgba(186, 230, 253, 0.56);
      }
      .os-badge.os-darwin svg { filter: drop-shadow(0 0 8px rgba(224, 242, 254, 0.92)); }
      .os-badge.os-linux { color: #fde68a; border-color: rgba(251, 191, 36, 0.62); }
      .os-badge.os-linux svg { filter: drop-shadow(0 0 9px rgba(251, 191, 36, 0.92)); }
      .os-badge.os-win32 { color: #7dd3fc; border-color: rgba(56, 189, 248, 0.62); }
      .os-badge.os-win32 svg { filter: drop-shadow(0 0 9px rgba(56, 189, 248, 0.92)); }
      .node-row.is-online .os-badge.os-darwin { animation: os-breathe-darwin 3.2s ease-in-out infinite; }
      .node-row.is-online .os-badge.os-linux { animation: os-breathe-linux 3.2s ease-in-out infinite; }
      .node-row.is-online .os-badge.os-win32 { animation: os-breathe-win32 3.2s ease-in-out infinite; }
    }
    @media (prefers-reduced-motion: reduce) {
      .node-row.is-online .os-badge { animation: none !important; }
    }
    .os-badge svg { width: 20px; height: 20px; }

    .node-identity-text { min-width: 0; flex: 1; }
    .n-name { font-weight: 600; font-size: 14.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .node-name-button { display: inline-flex; gap: 6px; align-items: center; max-width: 100%; border: 0; padding: 0; background: transparent; color: inherit; cursor: pointer; font-family: inherit; text-align: left; }
    .node-name-button span { overflow: hidden; text-overflow: ellipsis; }
    .node-name-button svg, .workspace-button svg { width: 12px; height: 12px; flex: 0 0 12px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; opacity: 0.45; }
    .node-name-button:hover, .workspace-button:hover { color: var(--hig-accent); }
    .card-sub {
      display: flex; align-items: center; gap: 6px; margin-top: 3px;
      font-size: 11.5px; color: var(--hig-text-secondary); min-width: 0;
    }
    .card-sub-os { flex: 0 0 auto; }
    .workspace-button { display: inline-flex; gap: 4px; align-items: center; min-width: 0; padding: 0; border: 0; background: transparent; cursor: pointer; color: var(--hig-text-secondary); font: inherit; text-align: left; }
    .workspace-button span, .n-workdir-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .local-badge {
      font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 999px;
      background: var(--hig-accent-soft); color: var(--hig-accent); flex: 0 0 auto;
    }

    .card-head-right { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
    .weight-pill {
      font-size: 11px; font-weight: 500; padding: 3px 9px; border-radius: 999px;
      background: rgba(120, 130, 150, 0.10); color: var(--hig-text-secondary);
      border: 0.5px solid var(--hig-control-border);
    }
    .status-pill {
      display: inline-flex; align-items: center; gap: 5px;
      font-size: 11.5px; font-weight: 500; color: var(--hig-text-secondary);
    }
    .status-pill.online { color: var(--hig-text); }
    .n-dot { width: 7px; height: 7px; border-radius: 50%; background: #8e8e93; flex: 0 0 auto; }
    .n-dot.online { background: #34c759; box-shadow: 0 0 0 3px rgba(52, 199, 89, 0.2); }
    .card-more-btn {
      width: 28px; height: 28px; padding: 0; border-radius: 999px;
      display: grid; place-items: center;
      border: 0.5px solid var(--hig-control-border);
      background: transparent; color: var(--hig-text-secondary); cursor: pointer;
    }
    .card-more-btn:hover { border-color: var(--hig-accent); color: var(--hig-text); }

    .hw-panel {
      display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 16px; align-items: center;
      padding: 11px 13px; border-radius: 14px;
      background: rgba(120, 130, 150, 0.05); border: 0.5px solid rgba(120, 130, 150, 0.14);
    }
    @media (max-width: 560px) {
      .hw-panel { grid-template-columns: minmax(0, 1fr); gap: 10px; }
    }
    .hw-label { font-size: 11px; color: var(--hig-text-secondary); margin-bottom: 4px; }
    .hw-cpu-val { font-size: 12.5px; font-weight: 600; color: var(--hig-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hw-sub { font-size: 11px; color: var(--hig-text-secondary); margin-top: 3px; }
    .hw-mem-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 7px; }
    .hw-mem-val { font-size: 12px; font-weight: 600; color: var(--hig-text); }
    .mem-bar { height: 4px; border-radius: 999px; background: rgba(120, 130, 150, 0.16); overflow: hidden; }
    .mem-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #38bdf8, #818cf8, #c084fc); transition: width 0.25s ease; }
    .mem-fill.is-warn { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
    .mem-fill.is-high { background: linear-gradient(90deg, #ef4444, #f87171); }

    .card-foot {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    }
    .harness-strip { display: flex; align-items: center; gap: 6px; }
    .harness-badge {
      width: 26px; height: 26px; border-radius: 8px;
      display: grid; place-items: center;
      border: 0.5px solid var(--hig-control-border);
      background: rgba(120, 130, 150, 0.06);
      color: var(--hig-text-secondary); opacity: 0.28;
      transition: opacity 0.15s ease, transform 0.15s ease, border-color 0.15s ease;
    }
    .harness-sep { width: 1px; height: 16px; background: var(--hig-control-border); margin: 0 2px; opacity: 0.5; }
    .harness-badge.is-installed {
      opacity: 1;
      background: rgba(15, 23, 42, 0.04);
      border-color: rgba(15, 23, 42, 0.12);
      color: var(--hig-text);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.65);
    }
    .harness-badge.is-installed:hover { transform: translateY(-1px); border-color: rgba(10, 132, 255, 0.35); }
    .harness-badge.is-installed[data-harness="codex"] img { filter: invert(0.88); }
    .harness-badge.is-installed[data-harness="opencode"] img { filter: invert(0.9) hue-rotate(180deg); border-radius: 4px; }
    @media (prefers-color-scheme: dark) {
      .harness-badge.is-installed {
        background: rgba(255, 255, 255, 0.07);
        border-color: rgba(255, 255, 255, 0.14);
        color: #f8fafc;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12);
      }
      .harness-badge.is-installed[data-harness="codex"] img { filter: drop-shadow(0 0 4px rgba(255, 255, 255, 0.45)); }
      .harness-badge.is-installed[data-harness="opencode"] img { filter: none; }
    }
    .harness-badge svg, .harness-badge img { width: 15px; height: 15px; object-fit: contain; border-radius: 3px; display: block; }

    .slot-strip { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--hig-text-secondary); }
    .idle-pill {
      font-size: 10.5px; font-weight: 500; padding: 2px 8px; border-radius: 999px;
      background: rgba(120, 130, 150, 0.10); color: var(--hig-text);
      border: 0.5px solid var(--hig-control-border);
    }
    .idle-pill.is-busy { background: var(--hig-accent-soft); color: var(--hig-accent); border-color: rgba(10, 132, 255, 0.25); }
    .idle-pill.is-offline { background: rgba(142, 142, 147, 0.12); color: #8e8e93; }
    .slot-pips { display: inline-flex; align-items: center; gap: 3px; }
    .slot-pip { width: 9px; height: 4px; border-radius: 2px; background: rgba(120, 130, 150, 0.22); }
    .slot-pip.is-used { background: var(--hig-accent); }

    .card-drawer {
      display: grid;
      padding: 0 12px; margin-top: 0; border-radius: 11px;
      max-height: 0; opacity: 0; overflow: hidden; pointer-events: none;
      background: rgba(120, 130, 150, 0.06); border: 0 solid var(--hig-control-border);
      grid-template-columns: minmax(0, 1fr) auto auto; column-gap: 18px; row-gap: 8px; align-items: end;
      transition: max-height 0.22s ease, opacity 0.18s ease, padding 0.2s ease, margin-top 0.2s ease;
    }
    .card-drawer.is-open {
      padding: 9px 12px; margin-top: 2px; border-width: 0.5px;
      max-height: 220px; opacity: 1; pointer-events: auto;
    }
    @media (prefers-reduced-motion: reduce) {
      .card-drawer { transition: none; }
    }
    @media (max-width: 560px) {
      .card-drawer.is-open { grid-template-columns: minmax(0, 1fr); row-gap: 10px; }
    }
    .node-setting { min-width: 0; }
    .setting-heading { display: flex; align-items: center; justify-content: space-between; height: 16px; margin-bottom: 3px; font-size: 11px; font-weight: 500; }
    .weight-value { color: var(--hig-text); font-size: 12.5px; font-weight: 600; }
    .setting-caption { display: flex; justify-content: space-between; gap: 8px; margin-top: 2px; min-height: 12px; color: var(--hig-text-secondary); font-size: 10px; }
    .effective-value { color: var(--hig-accent); font-weight: 600; }
    .card-drawer .hig-slider { height: 22px; }
    .card-drawer .hig-slider::-webkit-slider-thumb { width: 15px; height: 15px; margin-top: -5.5px; }
    .card-drawer .hig-slider::-moz-range-thumb { width: 15px; height: 15px; }
    .card-drawer .hig-stepper { grid-template-columns: 28px 34px 28px; border-radius: 8px; }
    .card-drawer .hig-stepper button, .card-drawer .hig-stepper input { height: 28px; font-size: 13px; }
    .card-drawer .hig-stepper button { font-size: 16px; }
    .node-actions {
      display: flex; align-items: center; justify-content: flex-end; padding-bottom: 14px;
    }
    .node-remove.btn { height: 28px; padding: 0 11px; font-size: 11px; border-radius: 999px; }
    .setting-feedback { margin: 0; color: var(--hig-danger); font-size: 12px; }
    .node-setting[aria-busy="true"] { opacity: 0.6; }

    dialog.node-editor, dialog.join-dialog {
      position: fixed; inset: 0; margin: auto; max-height: calc(100dvh - 32px);
      overflow: auto; text-align: left; padding: 22px 24px;
    }
    dialog.node-editor { width: min(392px, calc(100vw - 32px)); }
    dialog.join-dialog { width: min(640px, calc(100vw - 28px)); }
    .node-editor::backdrop, .join-dialog::backdrop { background: rgba(0, 0, 0, 0.5); backdrop-filter: blur(5px); }
    .join-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
    .join-head h2 { font-size: 16px; margin: 0; }
    .node-editor h2 { font-size: 18px; margin: 0 0 8px; }
    .editor-subtitle, .editor-hint { font-size: 12px; line-height: 1.6; color: var(--hig-text-secondary); margin: 0 0 16px; overflow-wrap: anywhere; }
    .editor-label { display: block; font-size: 12px; font-weight: 500; margin-bottom: 8px; }
    .node-editor .field { width: 100%; min-width: 0; margin-bottom: 8px; }
    .editor-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 20px; }
    .editor-error { font-size: 12px; color: var(--hig-danger); }
    .node-name-button:focus-visible, .workspace-button:focus-visible { outline: 2px solid var(--hig-accent); outline-offset: 3px; border-radius: 4px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: var(--hig-text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @media (prefers-reduced-transparency: reduce) { .glass-panel { backdrop-filter: none; -webkit-backdrop-filter: none; background: var(--hig-bg); } }

    .os-tabs { display: flex; gap: 8px; margin-bottom: 14px; flex-wrap: wrap; }
    .os-tab {
      font: inherit; font-size: 12.5px; font-weight: 500;
      padding: 6px 14px; border-radius: 999px;
      border: 0.5px solid var(--hig-control-border);
      background: var(--hig-control-bg); color: var(--hig-text); cursor: pointer;
    }
    .os-tab.is-active { background: var(--hig-accent); border-color: var(--hig-accent); color: #fff; }
    .form-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
    .field {
      font: inherit; font-size: 13px; padding: 8px 12px; border-radius: 12px;
      border: 0.5px solid var(--hig-control-border);
      background: var(--hig-control-bg); color: var(--hig-text); min-width: 200px;
    }
    @media (max-width: 768px) {
      .devices-toolbar { gap: 10px; }
      .devices-toolbar-left { width: 100%; justify-content: space-between; }
      .local-connect-status { width: 100%; }
      #open-join-dialog { width: 100%; justify-content: center; border-radius: 999px; height: 40px; }
      .node-row {
        padding: 15px 16px; border-radius: 22px;
        background: var(--hig-glass-bg); border: 1px solid var(--hig-glass-border);
        box-shadow: 0 8px 24px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.35);
        backdrop-filter: blur(22px) saturate(160%); -webkit-backdrop-filter: blur(22px) saturate(160%);
      }
      .mem-bar { height: 3px; border-radius: 99px; }
      .mem-fill { background: linear-gradient(90deg, #4285F4, #9B72CB); }
      .card-head { flex-wrap: wrap; gap: 8px; }
      .card-head-right { margin-left: auto; }
      .harness-strip { flex-wrap: wrap; gap: 6px; }
      .card-foot { gap: 8px; flex-wrap: wrap; }
      .card-drawer.is-open { grid-template-columns: minmax(0, 1fr); row-gap: 12px; max-height: 360px; }
      .card-drawer .hig-stepper { width: 100%; grid-template-columns: 36px 1fr 36px; }
      .card-drawer .hig-stepper button, .card-drawer .hig-stepper input { height: 34px; }
      .node-actions { justify-content: flex-start; padding-bottom: 0; }
      .field { min-width: 0; width: 100%; box-sizing: border-box; }
      dialog.node-editor, dialog.join-dialog { padding: 16px; }
    }
    .hint { font-size: 12px; color: var(--hig-text-secondary); line-height: 1.5; margin: 8px 0 0; }
    .cmd-box {
      margin-top: 10px; padding: 10px 12px; border-radius: 12px;
      background: rgba(0, 0, 0, 0.25); border: 0.5px solid var(--hig-control-border);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
      word-break: break-all; display: none;
    }
    .cmd-box.is-visible { display: block; }
    .prompt-panel {
      margin-top: 12px; padding: 12px 14px; border-radius: 14px;
      background: rgba(0, 0, 0, 0.22); border: 0.5px solid var(--hig-control-border);
      display: none;
    }
    .prompt-panel.is-visible { display: block; }
    .prompt-head {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      margin-bottom: 8px; flex-wrap: wrap;
    }
    .prompt-title { font-size: 12.5px; font-weight: 600; color: var(--hig-text); }
    .prompt-pre {
      margin: 0; white-space: pre-wrap; word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
      line-height: 1.55; color: var(--hig-text-secondary);
    }
`;

export function renderDevicesView(nodes, { hidden = false } = {}) {
  const initialNodes = JSON.stringify(nodes).replace(/</g, '\\u003c');
  return `
  <main id="devices-view" aria-label="设备管理"${hidden ? ' hidden' : ''}>
    <div class="devices-toolbar">
      <div class="devices-toolbar-left">
        <span class="devices-count" id="devices-count">节点 ${nodes.length}</span>
        <button type="button" class="btn local-connect" id="connect-local-device">识别本机</button>
        <p class="local-connect-status" id="local-connect-status">连接本机节点服务后，可修改当前设备工作区。</p>
      </div>
      <button type="button" class="btn btn-primary" id="open-join-dialog">+ 接入新设备</button>
    </div>

    <div class="node-grid" id="node-list"></div>
    <p class="hint" role="status" id="uninstall-status" hidden></p>

    <dialog class="hig-glass-card join-dialog" id="join-dialog" aria-labelledby="join-dialog-title">
      <div class="join-head">
        <h2 id="join-dialog-title">接入新设备</h2>
        <button type="button" class="btn" id="close-join-dialog">关闭</button>
      </div>
      <div class="os-tabs" id="os-tabs">
        <button type="button" class="os-tab" data-os="win32">Windows</button>
        <button type="button" class="os-tab" data-os="darwin">macOS</button>
        <button type="button" class="os-tab" data-os="linux">Linux</button>
      </div>
      <div class="form-row">
        <input class="field" id="node-id-input" type="text" placeholder="设备名称（如 WIN-WORK）" />
        <input class="field" id="linux-workdir" type="text" placeholder="工作目录（可选）" />
        <button type="button" class="btn btn-primary" id="provision-btn">生成并下载一键接入包</button>
        <button type="button" class="btn" id="prompt-btn">生成 Agent 接入提示词</button>
      </div>
      <p class="hint" id="os-hint"></p>
      <div class="cmd-box" id="cmd-box"></div>
      <div class="prompt-panel" id="prompt-panel">
        <div class="prompt-head">
          <span class="prompt-title">Agent 接入提示词（可直接发给 Claude Code / Codex / OpenCode / SSH Agent 执行）</span>
          <button type="button" class="btn" id="copy-prompt-btn">复制提示词</button>
        </div>
        <pre class="prompt-pre" id="prompt-pre"></pre>
      </div>
    </dialog>

  <dialog class="hig-glass-card node-editor" id="node-editor" aria-labelledby="node-editor-title">
    <form id="node-editor-form">
      <h2 id="node-editor-title"></h2>
      <p class="editor-subtitle" id="node-editor-subtitle"></p>
      <label class="editor-label" id="node-editor-label" for="node-editor-input"></label>
      <input class="field" id="node-editor-input" type="text" required autocomplete="off">
      <p class="editor-hint" id="node-editor-hint"></p>
      <p class="editor-error" id="node-editor-error" role="alert" hidden></p>
      <div class="editor-actions"><button class="btn" type="button" id="node-editor-cancel">取消</button><button class="btn btn-primary" type="submit" id="node-editor-save">保存</button></div>
    </form>
  </dialog>
  </main>
  <script id="initial-nodes" type="application/json">${initialNodes}</script>
  <script>
    (function () {
      var nodes = [];
      try { nodes = JSON.parse(document.getElementById('initial-nodes').textContent || '[]'); } catch (_e) {}

      var ua = navigator.userAgent || '';
      var currentOs = /Win/i.test(ua) ? 'win32' : (/Mac/i.test(ua) ? 'darwin' : 'linux');
      var nodeList = document.getElementById('node-list');
      var devicesCountEl = document.getElementById('devices-count');
      var joinDialog = document.getElementById('join-dialog');
      var openJoinBtn = document.getElementById('open-join-dialog');
      var closeJoinBtn = document.getElementById('close-join-dialog');
      if (openJoinBtn && joinDialog) openJoinBtn.addEventListener('click', function () { joinDialog.showModal(); });
      if (closeJoinBtn && joinDialog) closeJoinBtn.addEventListener('click', function () { joinDialog.close(); });
      var expandedCards = new Set();
      var savingNodes = new Set();
      var nodeErrors = Object.create(null);
      var removals = {};
      try { removals = JSON.parse(sessionStorage.getItem('nera-removals') || '{}'); } catch (_error) {}
      var removalStatus = document.getElementById('uninstall-status');
      var checkingRemovals = false;
      function persistRemovals() {
        try { sessionStorage.setItem('nera-removals', JSON.stringify(removals)); } catch (_error) {}
      }
      async function checkRemovals() {
        if (checkingRemovals || !Object.keys(removals).length) return;
        checkingRemovals = true;
        var messages = [];
        try {
          for (var id of Object.keys(removals)) {
            var response = await fetch('/api/nodes/uninstall/' + encodeURIComponent(removals[id]));
            if (!response.ok) {
              if (response.status === 404) delete removals[id];
              messages.push(id + ' 的卸载回执暂不可用');
              continue;
            }
            var result = await response.json();
            if (result.state === 'pending') messages.push('等待 ' + id + ' 确认卸载');
            else {
              delete removals[id];
              messages.push(id + (result.uninstalled ? ' 已确认卸载' : ' 卸载失败，可重新尝试'));
            }
          }
        } catch (_error) { messages.push('正在等待设备卸载回执'); }
        finally { checkingRemovals = false; persistRemovals(); }
        removalStatus.hidden = false;
        removalStatus.textContent = messages.join(' · ');
      }
      var localDevice = null;
      var localButton = document.getElementById('connect-local-device');
      var localStatus = document.getElementById('local-connect-status');
      var editor = document.getElementById('node-editor');
      var editorInput = document.getElementById('node-editor-input');
      var editorError = document.getElementById('node-editor-error');
      var editorSave = document.getElementById('node-editor-save');
      var editorCancel = document.getElementById('node-editor-cancel');
      var editing = null;
      var editorBusy = false;
      var nodeIdInput = document.getElementById('node-id-input');
      var linuxWorkdir = document.getElementById('linux-workdir');
      var provisionBtn = document.getElementById('provision-btn');
      var promptBtn = document.getElementById('prompt-btn');
      var osHint = document.getElementById('os-hint');
      var cmdBox = document.getElementById('cmd-box');
      var promptPanel = document.getElementById('prompt-panel');
      var promptPre = document.getElementById('prompt-pre');
      var copyPromptBtn = document.getElementById('copy-prompt-btn');

      var suggestedId = '';
      function defaultNameFor(os) {
        var base = os === 'win32' ? 'WIN-WORK' : (os === 'darwin' ? 'MAC-NODE' : 'LINUX-NODE');
        var existing = new Set(nodes.map(function (n) { return n.node_id; }));
        var name = base;
        for (var seq = 2; existing.has(name); seq++) name = base + '-' + seq;
        return name;
      }

      function selectOs(os) {
        currentOs = os;
        document.querySelectorAll('.os-tab').forEach(function (b) {
          b.classList.toggle('is-active', b.getAttribute('data-os') === os);
        });
        if (!nodeIdInput.value || nodeIdInput.value === suggestedId) {
          suggestedId = defaultNameFor(os);
          nodeIdInput.value = suggestedId;
        }
        if (os === 'win32') {
          linuxWorkdir.placeholder = '工作目录（可选，不填则弹窗或由 Agent 指定）';
          provisionBtn.textContent = '下载 Windows 一键接入包 (.bat)';
          osHint.textContent = '可下载 .bat 双击安装，或点击“生成 Agent 接入提示词”直接发给目标机器上的 Agent 自动完成接入。';
        } else if (os === 'darwin') {
          linuxWorkdir.placeholder = '工作目录（可选，不填则弹窗或由 Agent 指定）';
          provisionBtn.textContent = '下载 macOS 一键接入包 (.command)';
          osHint.textContent = '可下载 .command 双击安装，或点击“生成 Agent 接入提示词”直接发给目标机器上的 Agent 自动完成接入。';
        } else {
          linuxWorkdir.placeholder = '工作目录（默认 ~/nera-work）';
          provisionBtn.textContent = '生成 Linux 一键接入命令';
          osHint.textContent = '生成包含设备专属密钥的一行安装命令与 Agent 接入提示词，粘贴到终端或直接发给 SSH / 本地 Agent 执行即可。';
        }
        cmdBox.classList.remove('is-visible');
        promptPanel.classList.remove('is-visible');
      }

      document.querySelectorAll('.os-tab').forEach(function (b) {
        b.addEventListener('click', function () { selectOs(b.getAttribute('data-os')); });
      });

      async function identifyLocalDevice() {
        localButton.disabled = true;
        localStatus.textContent = '正在连接本机节点服务…';
        try {
          var response = await fetch('http://127.0.0.1:17319/identity', { signal: AbortSignal.timeout(8000), cache: 'no-store' });
          if (!response.ok) throw new Error('unavailable');
          var identity = await response.json();
          if (!nodes.some(function (node) { return node.node_id === identity.node_id; }) || typeof identity.control_token !== 'string') throw new Error('unknown_device');
          localDevice = identity;
          localButton.textContent = '本机已连接';
          localStatus.textContent = '已识别本机，可点击对应设备的工作区路径修改。';
          try { sessionStorage.setItem('nera-local-connected', '1'); } catch (_error) {}
          renderNodes();
        } catch (_error) {
          localDevice = null;
          localButton.textContent = '重新识别本机';
          localStatus.textContent = '未连接到本机服务。请确认节点已启动，并允许浏览器访问本地网络。';
        } finally { localButton.disabled = false; }
      }

      function openNodeEditor(node, field) {
        if (field === 'workspace' && (!localDevice || localDevice.node_id !== node.node_id)) return;
        editing = { node: node, field: field };
        var workspace = field === 'workspace';
        var busy = workspace && node.occupied_workers > 0;
        document.getElementById('node-editor-title').textContent = workspace ? '修改本机工作区' : '修改设备名称';
        document.getElementById('node-editor-subtitle').textContent = node.display_name && node.display_name !== node.node_id ? (node.display_name + ' · ID: ' + node.node_id) : ('设备 ID: ' + node.node_id);
        document.getElementById('node-editor-label').textContent = workspace ? '工作区绝对路径' : '显示名称';
        document.getElementById('node-editor-hint').textContent = workspace
          ? (busy ? '设备正在执行任务，请在空闲后修改。' : '请选择已存在且可写的文件夹。只影响新任务，不搬动已有项目。')
          : '仅修改显示名称，不改变设备 ID、接入凭证或历史任务。';
        editorInput.value = workspace ? (localDevice.work_dir || node.work_dir || '') : (node.display_name || node.node_id);
        editorInput.maxLength = workspace ? 4096 : 64;
        editorInput.disabled = Boolean(busy); editorSave.disabled = Boolean(busy);
        editorError.hidden = true;
        editor.showModal();
        if (!busy) { editorInput.focus(); editorInput.select(); }
      }

      localButton.addEventListener('click', identifyLocalDevice);
      editorCancel.addEventListener('click', function () { if (!editorBusy) editor.close(); });
      editor.addEventListener('cancel', function (event) { if (editorBusy) event.preventDefault(); });
      document.getElementById('node-editor-form').addEventListener('submit', async function (event) {
        event.preventDefault();
        if (editorBusy || !editing) return;
        var value = editorInput.value.trim();
        if (!value) return;
        editorBusy = true; editorSave.disabled = true; editorCancel.disabled = true; editorInput.disabled = true; editorError.hidden = true;
        try {
          var workspace = editing.field === 'workspace';
          var response = await fetch(workspace ? 'http://127.0.0.1:17319/workspace' : '/api/nodes/' + encodeURIComponent(editing.node.node_id), {
            method: workspace ? 'POST' : 'PATCH',
            headers: workspace ? { 'Content-Type': 'application/json', 'X-Nera-Local-Token': localDevice.control_token } : { 'Content-Type': 'application/json' },
            body: JSON.stringify(workspace ? { work_dir: value } : { display_name: value }),
            signal: AbortSignal.timeout(10000)
          });
          var result = await response.json();
          if (!response.ok) throw new Error(result.error || 'save_failed');
          if (workspace) localDevice.work_dir = result.work_dir;
          var index = nodes.findIndex(function (node) { return node.node_id === editing.node.node_id; });
          if (index >= 0) nodes[index] = Object.assign({}, nodes[index], result);
          editor.close(); renderNodes();
        } catch (error) {
          var messages = { node_busy: '设备正在执行任务，请在结束后重试。', directory_not_accessible: '文件夹不存在或不可读写，请检查本机路径。', absolute_directory_required: '请输入本机上的绝对目录路径。', local_authorization_required: '本机连接已失效，请关闭弹窗并重新识别本机。', display_name_must_be_1_to_64_characters: '名称应为 1–64 个字符，不能包含换行或控制字符。' };
          editorError.textContent = messages[error.message] || '未能保存，请检查连接后重试。';
          editorError.hidden = false;
        } finally { editorBusy = false; editorSave.disabled = false; editorCancel.disabled = false; editorInput.disabled = false; }
      });

      function createSvgPaths(viewBox, paths, filled) {
        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', viewBox || '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        if (filled) { svg.setAttribute('fill', 'currentColor'); svg.setAttribute('stroke', 'none'); }
        else { svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); }
        paths.forEach(function (data) {
          var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', data); svg.appendChild(path);
        });
        return svg;
      }

      function createLineIcon(paths) {
        return createSvgPaths('0 0 24 24', paths, false);
      }

      function createOsIcon(osName) {
        if (osName === 'darwin') {
          return createSvgPaths('0 0 24 24', ['M16.36 12.76c-.02-2.06 1.68-3.05 1.76-3.1-.96-1.4-2.45-1.6-2.98-1.62-1.26-.13-2.48.75-3.12.75-.65 0-1.64-.73-2.7-.71-1.38.02-2.66.81-3.37 2.05-1.45 2.5-.37 6.2 1.03 8.22.69.99 1.5 2.1 2.57 2.06 1.04-.04 1.43-.67 2.68-.67 1.25 0 1.6.67 2.69.65 1.11-.02 1.81-.99 2.49-1.99.79-1.15 1.11-2.26 1.13-2.32-.03-.01-2.16-.83-2.18-3.32ZM14.32 6.66c.57-.69.95-1.65.85-2.61-.82.03-1.82.55-2.4 1.23-.52.6-.98 1.58-.86 2.51.92.07 1.85-.46 2.41-1.13Z'], true);
        }
        if (osName === 'win32') {
          return createSvgPaths('0 0 24 24', ['M3 5.5 10.5 4.4V11.3H3V5.5ZM11.5 4.25 21 2.9V11.3H11.5V4.25ZM3 12.3H10.5V19.2L3 18.1V12.3ZM11.5 12.3H21V20.7L11.5 19.35V12.3Z'], true);
        }
        return createLineIcon(['M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z', 'M7 10l3 2.5L7 15', 'M12 15h5']);
      }

      var HARNESS_META = [
        { key: 'claude', label: 'Claude Code', iconUrl: '/assets/icons/claude.svg' },
        { key: 'codex', label: 'Codex CLI', iconUrl: '/assets/icons/codex.svg' },
        { key: 'opencode', label: 'OpenCode', iconUrl: '/assets/icons/opencode.svg' },
        { key: 'antigravity', label: 'Antigravity', iconUrl: '/assets/icons/antigravity.png' },
        { key: 'vibe', label: 'Mistral Vibe', iconUrl: '/assets/icons/vibe.svg' },
        { key: '_sep' },
        { key: 'orca', label: 'Orca', iconUrl: '/assets/icons/orca.png' },
        { key: 'multica', label: 'Multica', iconUrl: '/assets/icons/multica.png' }
      ];

      function formatUptime(sec) {
        if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
        var h = Math.floor(sec / 3600);
        if (h >= 1) return '运行 ' + h + 'h';
        var m = Math.max(1, Math.floor(sec / 60));
        return '运行 ' + m + 'm';
      }

      function formatMem(used, total) {
        if (typeof total !== 'number' || total <= 0) return { text: '—', pct: 0, cls: '' };
        var gb = 1024 * 1024 * 1024;
        var u = (Number(used || 0) / gb).toFixed(1);
        var t = Math.round(total / gb);
        var pct = Math.min(100, Math.max(0, Math.round((Number(used || 0) / total) * 100)));
        var cls = pct >= 90 ? ' is-high' : (pct >= 72 ? ' is-warn' : '');
        return { text: u + '/' + t + 'GB (' + pct + '%)', pct: pct, cls: cls };
      }

      function formatHeartbeatAge(node) {
        if (!node || !node.online) return '离线';
        if (!node.last_seen) return '心跳在线';
        var diff = Math.max(0, Math.floor((Date.now() - Number(node.last_seen)) / 1000));
        if (diff < 60) return '心跳 ' + diff + 's 前';
        return '心跳 ' + Math.floor(diff / 60) + 'm 前';
      }

      function osLabel(osName) {
        return ({ darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[osName] || osName || '未知系统');
      }

      function updateToolbarCount() {
        if (!devicesCountEl) return;
        var onlineCount = nodes.filter(function (item) { return Boolean(item && item.online); }).length;
        devicesCountEl.textContent = '节点 ' + onlineCount + '/' + nodes.length;
      }

      function refreshNodeReadouts() {
        updateToolbarCount();
        nodeList.querySelectorAll('.node-row').forEach(function (row) {
          var node = nodes.find(function (item) { return item.node_id === row.dataset.nodeId; });
          if (!node) return;
          row.classList.toggle('is-online', Boolean(node.online));
          var dot = row.querySelector('.n-dot');
          if (dot) dot.classList.toggle('online', Boolean(node.online));
          var stPill = row.querySelector('.status-pill');
          if (stPill) stPill.classList.toggle('online', Boolean(node.online));
          var stTxt = row.querySelector('.status-text');
          if (stTxt) stTxt.textContent = node.online ? '在线' : '离线';
          var wPill = row.querySelector('.weight-pill');
          if (wPill) wPill.textContent = '权重 ' + (node.weight ?? 5);
          var effEl = row.querySelector('.effective-value');
          if (effEl) effEl.textContent = String(node.effective_weight ?? ((node.weight ?? 5) - (node.active_workers || 0)));
          var occEl = row.querySelector('.node-occupancy');
          if (occEl) occEl.textContent = '占用 ' + (node.occupied_workers ?? node.active_workers ?? 0);
          var occupied = node.occupied_workers ?? node.active_workers ?? 0;
          var runEl = row.querySelector('.node-running');
          if (runEl) runEl.textContent = node.max_workers_pending ? '等待设备确认' : (occupied ? '已使用 ' + occupied + ' 个并发' : '当前空闲');
          var hbEl = row.querySelector('.hb-age');
          if (hbEl) hbEl.textContent = formatHeartbeatAge(node);
          var idleEl = row.querySelector('.idle-pill');
          if (idleEl) {
            idleEl.className = 'idle-pill' + (!node.online ? ' is-offline' : (occupied > 0 ? ' is-busy' : ''));
            idleEl.textContent = !node.online ? '离线' : (occupied > 0 ? '忙碌' : '空闲');
          }
          var slotCountEl = row.querySelector('.slot-count');
          var maxW = node.max_workers || 6;
          if (slotCountEl) slotCountEl.textContent = occupied + '/' + maxW;
          var memInfo = formatMem(node.mem_used_bytes, node.mem_total_bytes);
          var memValEl = row.querySelector('.hw-mem-val');
          if (memValEl) memValEl.textContent = memInfo.text;
          var memFillEl = row.querySelector('.mem-fill');
          if (memFillEl) {
            memFillEl.className = 'mem-fill' + memInfo.cls;
            memFillEl.style.width = memInfo.pct + '%';
          }
          var hwSubEl = row.querySelector('.hw-sub');
          if (hwSubEl) {
            var subParts = [];
            if (typeof node.load_1m === 'number') subParts.push('负载 ' + node.load_1m.toFixed(2));
            var upStr = formatUptime(node.uptime_sec);
            if (upStr) subParts.push(upStr);
            hwSubEl.textContent = subParts.length ? subParts.join(' · ') : (node.online ? '运行正常' : '—');
          }
          var pipsEl = row.querySelector('.slot-pips');
          if (pipsEl) {
            var pipTotal = Math.min(12, Math.max(1, maxW));
            var pipUsed = Math.min(pipTotal, Math.round((occupied / Math.max(1, maxW)) * pipTotal));
            var pipEls = pipsEl.querySelectorAll('.slot-pip');
            if (pipEls.length === pipTotal) {
              pipEls.forEach(function (pipEl, pIdx) {
                pipEl.classList.toggle('is-used', pIdx < pipUsed);
              });
            } else {
              while (pipsEl.firstChild) pipsEl.removeChild(pipsEl.firstChild);
              for (var pIdx = 0; pIdx < pipTotal; pIdx++) {
                var pip = document.createElement('span');
                pip.className = 'slot-pip' + (pIdx < pipUsed ? ' is-used' : '');
                pipsEl.appendChild(pip);
              }
            }
          }
        });
      }

      function renderNodes() {
        refreshNodeReadouts();
        var activeEl = document.activeElement;
        var editingInput = activeEl && nodeList.contains(activeEl) && /^(INPUT|SELECT|TEXTAREA)$/.test(activeEl.tagName);
        if (savingNodes.size || editingInput) return;
        var existingRows = Array.from(nodeList.querySelectorAll('.node-row'));
        if (nodes.length && existingRows.length === nodes.length && existingRows.every(function (r, idx) { return r.dataset.nodeId === nodes[idx].node_id; })) {
          return;
        }
        while (nodeList.firstChild) nodeList.removeChild(nodeList.firstChild);
        if (!nodes.length) {
          var empty = document.createElement('div');
          empty.className = 'hint';
          empty.textContent = '当前暂无已接入设备，请点击右上角「+ 接入新设备」。';
          nodeList.appendChild(empty);
          return;
        }
        nodes.forEach(function (n) {
          var occupied = n.occupied_workers ?? n.active_workers ?? 0;
          var maxW = n.max_workers || 6;
          var row = document.createElement('div');
          row.className = 'node-row' + (n.online ? ' is-online' : '');
          row.dataset.nodeId = n.node_id;

          // 1. Card Header
          var head = document.createElement('div');
          head.className = 'card-head';
          var nameEl = document.createElement('div');
          nameEl.className = 'node-identity';
          var osBadge = document.createElement('span');
          osBadge.className = 'os-badge os-' + (n.os || 'unknown');
          osBadge.appendChild(createOsIcon(n.os));

          var identityText = document.createElement('div');
          identityText.className = 'node-identity-text';
          var txt = document.createElement('button');
          txt.type = 'button'; txt.className = 'n-name node-name-button';
          var title = document.createElement('span'); title.textContent = n.display_name || n.node_id;
          txt.appendChild(title); txt.appendChild(createLineIcon(['M14 5l5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14Z']));
          txt.title = '修改设备名称 · ID: ' + n.node_id;
          txt.setAttribute('aria-label', '修改 ' + n.node_id + ' 名称');
          txt.addEventListener('click', function () { openNodeEditor(n, 'name'); });

          var sub = document.createElement('div');
          sub.className = 'card-sub';
          var osArch = document.createElement('span');
          osArch.className = 'card-sub-os';
          osArch.textContent = osLabel(n.os) + (n.arch ? ' · ' + n.arch : '') + ' ·';
          sub.appendChild(osArch);

          var isLocal = localDevice && localDevice.node_id === n.node_id;
          var currentDirectory = (isLocal && localDevice.work_dir) || n.work_dir || '';
          var dirEl = document.createElement(isLocal ? 'button' : 'span');
          dirEl.className = 'mono';
          if (isLocal) {
            dirEl.type = 'button'; dirEl.classList.add('workspace-button');
            var directoryText = document.createElement('span'); directoryText.textContent = currentDirectory || '设置工作区';
            dirEl.appendChild(directoryText); dirEl.appendChild(createLineIcon(['M14 5l5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14Z']));
            dirEl.setAttribute('aria-label', '修改 ' + n.node_id + ' 工作区');
            dirEl.addEventListener('click', function () { openNodeEditor(n, 'workspace'); });
          } else {
            dirEl.classList.add('n-workdir-text');
            dirEl.textContent = currentDirectory || '默认工作区';
          }
          dirEl.title = currentDirectory;
          sub.appendChild(dirEl);
          if (isLocal) { var badge = document.createElement('span'); badge.className = 'local-badge'; badge.textContent = '本机'; sub.appendChild(badge); }

          identityText.appendChild(txt); identityText.appendChild(sub);
          nameEl.appendChild(osBadge); nameEl.appendChild(identityText);

          var headRight = document.createElement('div');
          headRight.className = 'card-head-right';
          var wPill = document.createElement('span');
          wPill.className = 'weight-pill';
          wPill.textContent = '权重 ' + (n.weight ?? 5);
          wPill.title = '基础权重 0-10，点右侧 … 可调权重、并发或移除';

          var stPill = document.createElement('span');
          stPill.className = 'status-pill' + (n.online ? ' online' : '');
          var dot = document.createElement('span');
          dot.className = 'n-dot' + (n.online ? ' online' : '');
          var stTxt = document.createElement('span');
          stTxt.className = 'status-text';
          stTxt.textContent = n.online ? '在线' : '离线';
          stPill.appendChild(dot); stPill.appendChild(stTxt);

          var moreBtn = document.createElement('button');
          moreBtn.type = 'button'; moreBtn.className = 'card-more-btn';
          moreBtn.title = '调整权重、并发上限或移除设备';
          moreBtn.setAttribute('aria-label', n.node_id + ' 更多设置');
          moreBtn.appendChild(createSvgPaths('0 0 24 24', ['M6 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm7.5 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm7.5 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z'], true));

          headRight.appendChild(wPill); headRight.appendChild(stPill); headRight.appendChild(moreBtn);
          head.appendChild(nameEl); head.appendChild(headRight);

          // 2. Hardware & Runtime Panel
          var hw = document.createElement('div');
          hw.className = 'hw-panel';
          var hwLeft = document.createElement('div');
          var hwCpuLbl = document.createElement('div'); hwCpuLbl.className = 'hw-label'; hwCpuLbl.textContent = '处理器 · 运行状态';
          var hwCpuVal = document.createElement('div'); hwCpuVal.className = 'hw-cpu-val';
          var cpuText = n.cpu_model ? (n.cpu_model + (n.cpu_cores ? ' · ' + n.cpu_cores + '核' : '')) : (n.online ? '待节点上报硬件信息' : '设备离线');
          hwCpuVal.textContent = cpuText; hwCpuVal.title = cpuText;
          var hwSub = document.createElement('div'); hwSub.className = 'hw-sub';
          var subParts = [];
          if (typeof n.load_1m === 'number') subParts.push('负载 ' + n.load_1m.toFixed(2));
          var upStr = formatUptime(n.uptime_sec);
          if (upStr) subParts.push(upStr);
          hwSub.textContent = subParts.length ? subParts.join(' · ') : (n.online ? '运行正常' : '—');
          hwLeft.appendChild(hwCpuLbl); hwLeft.appendChild(hwCpuVal); hwLeft.appendChild(hwSub);

          var hwRight = document.createElement('div');
          var memInfo = formatMem(n.mem_used_bytes, n.mem_total_bytes);
          var memHead = document.createElement('div'); memHead.className = 'hw-mem-head';
          var memLbl = document.createElement('span'); memLbl.className = 'hw-label'; memLbl.style.margin = '0'; memLbl.textContent = '内存';
          var memVal = document.createElement('span'); memVal.className = 'hw-mem-val'; memVal.textContent = memInfo.text;
          memHead.appendChild(memLbl); memHead.appendChild(memVal);
          var memBar = document.createElement('div'); memBar.className = 'mem-bar';
          var memFill = document.createElement('div'); memFill.className = 'mem-fill' + memInfo.cls;
          memFill.style.width = memInfo.pct + '%';
          memBar.appendChild(memFill);
          hwRight.appendChild(memHead); hwRight.appendChild(memBar);
          hw.appendChild(hwLeft); hw.appendChild(hwRight);

          // 3. Footer: Harness icons + Idle/Heartbeat + Worker Pips
          var foot = document.createElement('div');
          foot.className = 'card-foot';
          var harnessStrip = document.createElement('div');
          harnessStrip.className = 'harness-strip';
          var installedHarnesses = [];
          var installedTools = [];
          HARNESS_META.forEach(function (hm) {
            if (hm.key === '_sep') return;
            var info = n.harnesses && n.harnesses[hm.key];
            var installed = info ? Boolean(info.installed) : (hm.key === 'claude' && Boolean(n.execution_ready));
            if (!installed) return;
            var hBadge = document.createElement('span');
            hBadge.className = 'harness-badge is-installed';
            hBadge.setAttribute('data-harness', hm.key);
            hBadge.title = hm.label + ' · ' + ((info && info.version) || '已安装');
            var hImg = document.createElement('img');
            hImg.src = hm.iconUrl;
            hImg.alt = hm.label;
            hImg.loading = 'lazy';
            hBadge.appendChild(hImg);
            if (hm.key === 'orca' || hm.key === 'multica') installedTools.push(hBadge);
            else installedHarnesses.push(hBadge);
          });
          installedHarnesses.forEach(function (b) { harnessStrip.appendChild(b); });
          if (installedHarnesses.length && installedTools.length) {
            var sep = document.createElement('span');
            sep.className = 'harness-sep';
            harnessStrip.appendChild(sep);
          }
          installedTools.forEach(function (b) { harnessStrip.appendChild(b); });

          var slotStrip = document.createElement('div');
          slotStrip.className = 'slot-strip';
          var idlePill = document.createElement('span');
          idlePill.className = 'idle-pill' + (!n.online ? ' is-offline' : (occupied > 0 ? ' is-busy' : ''));
          idlePill.textContent = !n.online ? '离线' : (occupied > 0 ? '忙碌' : '空闲');
          var hbAge = document.createElement('span');
          hbAge.className = 'hb-age';
          hbAge.textContent = formatHeartbeatAge(n);
          var pips = document.createElement('span');
          pips.className = 'slot-pips';
          var pipTotal = Math.min(12, Math.max(1, maxW));
          var pipUsed = Math.min(pipTotal, Math.round((occupied / Math.max(1, maxW)) * pipTotal));
          for (var pIdx = 0; pIdx < pipTotal; pIdx++) {
            var pip = document.createElement('span');
            pip.className = 'slot-pip' + (pIdx < pipUsed ? ' is-used' : '');
            pips.appendChild(pip);
          }
          var slotCount = document.createElement('span');
          slotCount.className = 'slot-count';
          slotCount.textContent = occupied + '/' + maxW;
          slotStrip.appendChild(idlePill); slotStrip.appendChild(hbAge); slotStrip.appendChild(pips); slotStrip.appendChild(slotCount);
          foot.appendChild(harnessStrip); foot.appendChild(slotStrip);

          // 4. Collapsible Settings Drawer (Weight + Capacity + Remove)
          var drawer = document.createElement('div');
          drawer.className = 'card-drawer' + (expandedCards.has(n.node_id) ? ' is-open' : '');
          moreBtn.addEventListener('click', function () {
            if (expandedCards.has(n.node_id)) expandedCards.delete(n.node_id);
            else expandedCards.add(n.node_id);
            drawer.classList.toggle('is-open', expandedCards.has(n.node_id));
          });

          var weightEl = document.createElement('div');
          weightEl.className = 'node-setting weight-setting';
          weightEl.title = '有效权重 = 基础权重 − 已占用并发；每次派发重新比较';
          var heading = document.createElement('div');
          heading.className = 'setting-heading';
          var wLabel = document.createElement('label');
          wLabel.textContent = '基础权重';
          var wSelect = document.createElement('input');
          wSelect.type = 'range'; wSelect.min = '0'; wSelect.max = '10'; wSelect.step = '1';
          wSelect.id = 'weight-' + n.node_id;
          wLabel.htmlFor = wSelect.id;
          wSelect.className = 'hig-slider';
          wSelect.setAttribute('aria-label', n.node_id + ' 基础权重');
          wSelect.value = String(typeof n.weight === 'number' ? n.weight : 5);
          var weightValue = document.createElement('output');
          weightValue.className = 'weight-value';
          weightValue.textContent = wSelect.value;
          weightValue.setAttribute('aria-hidden', 'true');
          wSelect.style.setProperty('--slider-fill', Number(wSelect.value) * 10 + '%');
          wSelect.addEventListener('input', function () {
            weightValue.textContent = wSelect.value;
            wSelect.style.setProperty('--slider-fill', Number(wSelect.value) * 10 + '%');
          });
          wSelect.addEventListener('change', function () {
            updateNodeSettings(n, { weight: Number(wSelect.value) }, wSelect);
          });
          heading.appendChild(wLabel); heading.appendChild(weightValue);
          weightEl.appendChild(heading);
          weightEl.appendChild(wSelect);
          var weightCaption = document.createElement('div');
          weightCaption.className = 'setting-caption';
          var effective = document.createElement('span');
          effective.className = 'effective-weight';
          effective.textContent = '有效权重 ';
          var effectiveValue = document.createElement('span');
          effectiveValue.className = 'effective-value';
          effectiveValue.textContent = String(n.effective_weight ?? ((n.weight ?? 5) - (n.active_workers || 0)));
          effective.appendChild(effectiveValue);
          var occupancy = document.createElement('span');
          occupancy.className = 'node-occupancy';
          occupancy.textContent = '占用 ' + (n.occupied_workers ?? n.active_workers ?? 0);
          weightCaption.appendChild(effective); weightCaption.appendChild(occupancy);
          weightEl.appendChild(weightCaption);
          var capacityEl = document.createElement('div');
          capacityEl.className = 'node-setting capacity-setting';
          var capacityLabel = document.createElement('label');
          capacityLabel.className = 'setting-heading';
          capacityLabel.textContent = '并发上限';
          var stepper = document.createElement('fieldset');
          stepper.className = 'hig-stepper';
          stepper.setAttribute('aria-label', n.node_id + ' 并发设置');
          var capacityInput = document.createElement('input');
          capacityInput.type = 'number'; capacityInput.min = '1'; capacityInput.max = '64'; capacityInput.step = '1';
          capacityInput.className = 'capacity-input';
          capacityInput.id = 'capacity-' + n.node_id;
          capacityLabel.htmlFor = capacityInput.id;
          capacityInput.value = String(n.max_workers || 6);
          capacityInput.setAttribute('aria-label', n.node_id + ' 并发上限');
          capacityInput.addEventListener('change', function () {
            if (!capacityInput.checkValidity()) { capacityInput.reportValidity(); return; }
            updateNodeSettings(n, { max_workers: Number(capacityInput.value) }, stepper);
          });
          var minus = document.createElement('button');
          var plus = document.createElement('button');
          [[minus, -1, '−', '减少'], [plus, 1, '+', '增加']].forEach(function (item) {
            var button = item[0]; var direction = item[1];
            button.id = (direction < 0 ? 'capacity-minus-' : 'capacity-plus-') + n.node_id;
            button.type = 'button'; button.textContent = item[2];
            button.setAttribute('aria-label', item[3] + n.node_id + ' 并发上限');
            button.disabled = direction < 0 ? Number(capacityInput.value) <= 1 : Number(capacityInput.value) >= 64;
            button.addEventListener('click', function () {
              var before = capacityInput.value;
              if (direction < 0) capacityInput.stepDown(); else capacityInput.stepUp();
              if (capacityInput.value !== before) capacityInput.dispatchEvent(new Event('change', { bubbles: true }));
            });
          });
          stepper.appendChild(minus); stepper.appendChild(capacityInput); stepper.appendChild(plus);
          var capacityCaption = document.createElement('div');
          capacityCaption.className = 'setting-caption node-running';
          capacityCaption.textContent = n.max_workers_pending ? '等待设备确认' : (occupied ? '已使用 ' + occupied + ' 个并发' : '当前空闲');
          capacityEl.appendChild(capacityLabel); capacityEl.appendChild(stepper); capacityEl.appendChild(capacityCaption);

          var actEl = document.createElement('div');
          actEl.className = 'node-actions';
          var rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'btn btn-danger node-remove';
          rmBtn.disabled = Boolean(removals[n.node_id]);
          rmBtn.title = removals[n.node_id] ? '等待设备确认卸载' : '移除设备';
          rmBtn.setAttribute('aria-label', '移除 ' + n.node_id);
          rmBtn.textContent = removals[n.node_id] ? '卸载中' : '移除';
          rmBtn.addEventListener('click', function () { removeNode(n); });
          actEl.appendChild(rmBtn);

          drawer.appendChild(weightEl); drawer.appendChild(capacityEl); drawer.appendChild(actEl);
          row.appendChild(head); row.appendChild(hw); row.appendChild(foot); row.appendChild(drawer);
          if (nodeErrors[n.node_id]) {
            var error = document.createElement('p'); error.className = 'setting-feedback'; error.setAttribute('role', 'alert');
            error.textContent = nodeErrors[n.node_id]; row.appendChild(error);
          }
          nodeList.appendChild(row);
        });
      }

      setInterval(refreshNodeReadouts, 1000);

      function updateNodeSettings(n, settings, selectEl) {
        if (savingNodes.has(n.node_id)) return;
        var focused = document.activeElement;
        var focusId = selectEl && (selectEl === focused || selectEl.contains(focused)) ? focused.id : '';
        savingNodes.add(n.node_id);
        delete nodeErrors[n.node_id];
        if (selectEl) selectEl.disabled = true;
        fetch('/api/nodes/' + encodeURIComponent(n.node_id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings)
        }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        }).then(function (result) {
          var index = nodes.findIndex(function (node) { return node.node_id === n.node_id; });
          if (index >= 0) nodes[index] = Object.assign({}, nodes[index], result);
        }).catch(function () {
          nodeErrors[n.node_id] = '未能保存设置，请重试。';
          reloadNodes();
        }).finally(function () {
          savingNodes.delete(n.node_id);
          if (selectEl) selectEl.disabled = false;
          renderNodes();
          if (focusId && document.activeElement === document.body) {
            var replacement = document.getElementById(focusId);
            if (replacement) replacement.focus({ preventScroll: true });
          }
        });
      }

      function reloadNodes() {
        fetch('/api/nodes').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
          if (d && Array.isArray(d.nodes)) { nodes = d.nodes; renderNodes(); }
        }).catch(function () {});
      }

      nodeList.addEventListener('focusout', function () { setTimeout(renderNodes, 0); });
      var nodeEvents = window.__neraConsoleStream || (window.__neraConsoleStream = new EventSource('/api/console/stream'));
      ['snapshot', 'nodes', 'heartbeat'].forEach(function (eventName) {
        nodeEvents.addEventListener(eventName, function (event) {
          try {
            var update = JSON.parse(event.data);
            if (Array.isArray(update.nodes)) nodes = update.nodes;
            else if (update.node_id) {
              var index = nodes.findIndex(function (node) { return node.node_id === update.node_id; });
              if (index >= 0) nodes[index] = Object.assign({}, nodes[index], update);
              else nodes.push(update);
            }
            renderNodes();
          } catch (_error) {}
        });
      });
      checkRemovals();
      setInterval(function () { reloadNodes(); checkRemovals(); }, 5000);

      function removeNode(n) {
        var uninstall = false;
        if (n.online) {
          var msg = '设备 "' + n.node_id + '" 当前在线。\\n\\n点击【确定】将同时远程卸载该设备的本地后台服务并清理本地文件；\\n点击【取消】可取消操作。';
          if (!window.confirm(msg)) return;
          uninstall = true;
        } else {
          if (!window.confirm('确定从云端移除离线设备 "' + n.node_id + '" 并吊销其接入凭证吗？')) return;
        }
        fetch('/api/nodes/' + encodeURIComponent(n.node_id), {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uninstall: uninstall })
        }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json().then(function (result) {
            if (document.activeElement && nodeList.contains(document.activeElement)) {
              try { document.activeElement.blur(); } catch (_e) {}
            }
            if (result.request_id && !result.uninstalled) {
              removals[n.node_id] = result.request_id;
              persistRemovals();
              checkRemovals();
            } else {
              nodes = nodes.filter(function (item) { return item.node_id !== n.node_id; });
              expandedCards.delete(n.node_id);
              renderNodes();
            }
            reloadNodes();
          });
        }).catch(function (err) { window.alert('移除设备失败: ' + (err && err.message ? err.message : err)); });
      }

      function triggerDownload(filename, content) {
        var blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }

      var lastProvision = null;
      function applyProvisionResult(d, selectedPlatform, downloadFile) {
        if (!d) return;
        if (downloadFile) {
          if (selectedPlatform === 'win32' && d.bat_content) {
            triggerDownload('nera-join-' + d.node_id + '.bat', d.bat_content);
          } else if (selectedPlatform === 'darwin' && d.command_content) {
            triggerDownload('nera-join-' + d.node_id + '.command', d.command_content);
          } else if (d.bash_command) {
            cmdBox.textContent = d.bash_command;
            cmdBox.classList.add('is-visible');
          }
        } else if (selectedPlatform === 'linux' && d.bash_command) {
          cmdBox.textContent = d.bash_command;
          cmdBox.classList.add('is-visible');
        }
        if (d.agent_prompt) {
          promptPre.textContent = d.agent_prompt;
          promptPanel.classList.add('is-visible');
          copyPromptBtn.textContent = '复制提示词';
        }
      }

      function requestProvision(downloadFile) {
        var nodeId = (nodeIdInput.value || defaultNameFor(currentOs)).trim();
        var selectedPlatform = currentOs;
        var workDir = (linuxWorkdir.value || '').trim();
        var cacheKey = selectedPlatform + '|' + nodeId + '|' + workDir;
        if (lastProvision && lastProvision.key === cacheKey) {
          applyProvisionResult(lastProvision.data, selectedPlatform, downloadFile);
          return;
        }
        provisionBtn.disabled = true;
        promptBtn.disabled = true;
        fetch('/api/nodes/provision', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ node_id: nodeId, os: currentOs, work_dir: workDir })
        }).then(function (r) {
          if (r.status === 409) throw new Error('设备 ID 已登记，请为新设备填写其他名称。');
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        }).then(function (d) {
          if (!d) return;
          lastProvision = { key: cacheKey, data: d };
          applyProvisionResult(d, selectedPlatform, downloadFile);
        }).catch(function (err) {
          window.alert('生成/下载接入包失败: ' + (err && err.message ? err.message : err));
        }).finally(function () {
          provisionBtn.disabled = false;
          promptBtn.disabled = false;
        });
      }

      provisionBtn.addEventListener('click', function () { requestProvision(true); });
      promptBtn.addEventListener('click', function () { requestProvision(false); });
      copyPromptBtn.addEventListener('click', function () {
        var text = promptPre.textContent || '';
        if (!text) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            copyPromptBtn.textContent = '已复制 ✓';
            setTimeout(function () { copyPromptBtn.textContent = '复制提示词'; }, 1800);
          }).catch(function () { copyPromptBtn.textContent = '复制失败，请手动选择提示词'; });
        } else { copyPromptBtn.textContent = '请手动选择提示词'; }
      });

      selectOs(currentOs);
      renderNodes();
      try { if (sessionStorage.getItem('nera-local-connected') === '1') identifyLocalDevice(); } catch (_error) {}
    }());
  </script>
`;
}
