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

export function renderNodesHtml({ nodes = [] } = {}) {
  const higCss = readAppleHigCss();
  const initialNodes = JSON.stringify(nodes).replace(/<\//g, '<\\/');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Nera · 设备接入与节点管理</title>
  <style>
${higCss}
    body.nodes-body {
      margin: 0;
      min-height: 100dvh;
      background: var(--hig-bg);
      font-family: var(--hig-font);
      -webkit-font-smoothing: antialiased;
      color: var(--hig-text);
      padding: 18px 22px 32px;
      position: relative;
      overflow-x: hidden;
    }
    .nodes-shell {
      position: relative; z-index: 1;
      max-width: 1080px; margin: 0 auto;
      display: flex; flex-direction: column; gap: 16px;
    }
    .glass-panel {
      border-radius: 20px; corner-shape: squircle;
      background: var(--hig-glass-bg);
      backdrop-filter: blur(28px) saturate(180%);
      -webkit-backdrop-filter: blur(28px) saturate(180%);
      border: 0.5px solid var(--hig-glass-border);
      box-shadow: var(--hig-shadow), inset 0 1px 0 var(--hig-glass-highlight);
      padding: 18px 22px;
    }
    .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .brand-title { font-size: 17px; font-weight: 600; margin: 0; }
    .brand-sub { font-size: 12px; color: var(--hig-text-secondary); margin: 2px 0 0; }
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
    .sec-title { font-size: 14px; font-weight: 600; margin: 0 0 12px; }

    .node-grid { display: flex; flex-direction: column; gap: 10px; }
    .node-row {
      display: grid; grid-template-columns: 1.2fr 100px 1.6fr 120px auto; gap: 12px; align-items: center;
      padding: 12px 14px; border-radius: 14px;
      background: var(--hig-control-bg); border: 0.5px solid var(--hig-control-border);
      font-size: 12.5px;
    }
    @media (max-width: 780px) {
      .node-row { grid-template-columns: 1fr auto; }
      .node-row .hide-sm { display: none; }
    }
    .n-name { font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .n-dot { width: 8px; height: 8px; border-radius: 50%; background: #8e8e93; }
    .n-dot.online { background: #34c759; box-shadow: 0 0 0 3px rgba(52, 199, 89, 0.22); }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: var(--hig-text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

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
    .hint { font-size: 12px; color: var(--hig-text-secondary); line-height: 1.5; margin: 8px 0 0; }
    .cmd-box {
      margin-top: 10px; padding: 10px 12px; border-radius: 12px;
      background: rgba(0, 0, 0, 0.25); border: 0.5px solid var(--hig-control-border);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
      word-break: break-all; display: none;
    }
    .cmd-box.is-visible { display: block; }
  </style>
</head>
<body class="nodes-body">
  <div class="hig-ambient" aria-hidden="true">
    <div class="hig-orb hig-orb-1"></div>
    <div class="hig-orb hig-orb-2"></div>
  </div>
  <div class="nodes-shell">
    <header class="glass-panel topbar">
      <div>
        <h1 class="brand-title">Nera 集群设备接入与管理</h1>
        <p class="brand-sub">一键生成设备专属接入脚本（自动弹窗点选工作目录），支持在线设备远程自动卸载</p>
      </div>
      <a class="btn" href="/">← 返回拓扑监控台</a>
    </header>

    <section class="glass-panel">
      <h2 class="sec-title">已接入机器</h2>
      <div class="node-grid" id="node-list"></div>
    </section>

    <section class="glass-panel">
      <h2 class="sec-title">接入新设备</h2>
      <div class="os-tabs" id="os-tabs">
        <button type="button" class="os-tab" data-os="win32">Windows</button>
        <button type="button" class="os-tab" data-os="darwin">macOS</button>
        <button type="button" class="os-tab" data-os="linux">Linux</button>
      </div>
      <div class="form-row">
        <input class="field" id="node-id-input" type="text" placeholder="设备名称（如 WIN-WORK）" />
        <input class="field" id="linux-workdir" type="text" placeholder="工作目录（默认 ~/nera-work）" style="display:none" />
        <button type="button" class="btn btn-primary" id="provision-btn">生成并下载一键接入包</button>
      </div>
      <p class="hint" id="os-hint"></p>
      <div class="cmd-box" id="cmd-box"></div>
    </section>
  </div>

  <script id="initial-nodes" type="application/json">${initialNodes}</script>
  <script>
    (function () {
      var nodes = [];
      try { nodes = JSON.parse(document.getElementById('initial-nodes').textContent || '[]'); } catch (_e) {}

      var ua = navigator.userAgent || '';
      var currentOs = /Win/i.test(ua) ? 'win32' : (/Mac/i.test(ua) ? 'darwin' : 'linux');
      var nodeList = document.getElementById('node-list');
      var nodeIdInput = document.getElementById('node-id-input');
      var linuxWorkdir = document.getElementById('linux-workdir');
      var provisionBtn = document.getElementById('provision-btn');
      var osHint = document.getElementById('os-hint');
      var cmdBox = document.getElementById('cmd-box');

      function defaultNameFor(os) {
        if (os === 'win32') return 'WIN-WORK';
        if (os === 'darwin') return 'MAC-NODE';
        return 'LINUX-NODE';
      }

      function selectOs(os) {
        currentOs = os;
        document.querySelectorAll('.os-tab').forEach(function (b) {
          b.classList.toggle('is-active', b.getAttribute('data-os') === os);
        });
        if (!nodeIdInput.value || /^(WIN|MAC|LINUX)-/.test(nodeIdInput.value)) {
          nodeIdInput.value = defaultNameFor(os);
        }
        if (os === 'win32') {
          linuxWorkdir.style.display = 'none';
          provisionBtn.textContent = '下载 Windows 一键接入包 (.bat)';
          osHint.textContent = '点击下载后双击运行：会自动弹出 Windows 文件夹选择框让你点选 Nera 工作目录，并自动注册开机自启后台服务。';
        } else if (os === 'darwin') {
          linuxWorkdir.style.display = 'none';
          provisionBtn.textContent = '下载 macOS 一键接入包 (.command)';
          osHint.textContent = '点击下载后双击运行：会自动弹出 Finder 文件夹选择框让你点选 Nera 工作目录，并自动注册 LaunchAgent 常驻服务。';
        } else {
          linuxWorkdir.style.display = '';
          provisionBtn.textContent = '生成 Linux 一键接入命令';
          osHint.textContent = '生成包含设备专属密钥的一行安装命令，粘贴到 Linux 终端运行即可注册 systemd 常驻后台服务。';
        }
        cmdBox.classList.remove('is-visible');
      }

      document.querySelectorAll('.os-tab').forEach(function (b) {
        b.addEventListener('click', function () { selectOs(b.getAttribute('data-os')); });
      });

      function renderNodes() {
        while (nodeList.firstChild) nodeList.removeChild(nodeList.firstChild);
        if (!nodes.length) {
          var empty = document.createElement('div');
          empty.className = 'hint';
          empty.textContent = '当前暂无已接入设备，请在下方生成一键接入包。';
          nodeList.appendChild(empty);
          return;
        }
        nodes.forEach(function (n) {
          var row = document.createElement('div');
          row.className = 'node-row';
          var nameEl = document.createElement('div');
          nameEl.className = 'n-name';
          var dot = document.createElement('span');
          dot.className = 'n-dot' + (n.online ? ' online' : '');
          var txt = document.createElement('span');
          txt.textContent = n.node_id;
          nameEl.appendChild(dot); nameEl.appendChild(txt);

          var osEl = document.createElement('div');
          osEl.className = 'mono hide-sm';
          osEl.textContent = n.os || 'unknown';

          var dirEl = document.createElement('div');
          dirEl.className = 'mono hide-sm';
          dirEl.textContent = n.work_dir || '默认工作区';
          dirEl.title = n.work_dir || '';

          var stEl = document.createElement('div');
          stEl.className = 'mono hide-sm';
          stEl.textContent = n.online ? ('在线 (' + (n.active_workers || 0) + '/' + (n.max_workers || 6) + ')') : '离线';

          var actEl = document.createElement('div');
          var rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'btn btn-danger';
          rmBtn.textContent = '移除设备';
          rmBtn.addEventListener('click', function () { removeNode(n); });
          actEl.appendChild(rmBtn);

          row.appendChild(nameEl); row.appendChild(osEl); row.appendChild(dirEl); row.appendChild(stEl); row.appendChild(actEl);
          nodeList.appendChild(row);
        });
      }

      function reloadNodes() {
        fetch('/api/nodes').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
          if (d && Array.isArray(d.nodes)) { nodes = d.nodes; renderNodes(); }
        }).catch(function () {});
      }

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
        }).then(function (r) { if (r.ok) reloadNodes(); });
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

      provisionBtn.addEventListener('click', function () {
        var nodeId = (nodeIdInput.value || defaultNameFor(currentOs)).trim();
        var workDir = (linuxWorkdir.value || '').trim();
        fetch('/api/nodes/provision', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ node_id: nodeId, os: currentOs, work_dir: workDir })
        }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
          if (!d) return;
          if (currentOs === 'win32' && d.bat_content) {
            triggerDownload('nera-join-' + d.node_id + '.bat', d.bat_content);
          } else if (currentOs === 'darwin' && d.command_content) {
            triggerDownload('nera-join-' + d.node_id + '.command', d.command_content);
          } else if (d.bash_command) {
            cmdBox.textContent = d.bash_command;
            cmdBox.classList.add('is-visible');
          }
          reloadNodes();
        });
      });

      selectOs(currentOs);
      renderNodes();
    }());
  </script>
</body>
</html>`;
}
