import { getTaskRepository, resolveTaskContext, resolveTaskScope } from './task-context.mjs';
import { isPureGithubIssueTask, requiresRepositoryTools } from './github-issue-executor.mjs';

const HOST_PATH_RE = /(?<![\w/.:])\/(?:[^\s，。；;！？'"`<>\/]+\/)*[^\s，。；;！？'"`<>\/]+|[A-Za-z]:\\[^\s，。；;！？'"`<>]*/g;
const EXECUTE_RE = /(?:执行|运行|调用|启动|使用|通过|用|需要)[^，。；;！？\n]{0,24}(?:\b(?:shell|bash|zsh|powershell|cmd|uptime|curl|wget|systemctl|journalctl|docker|kubectl|ssh|node|python\d*|gh|ls|cat|tail|head|find|ps|df|du|uname|whoami|hostname)\b|命令|终端|脚本)|\b(?:run|execute|invoke|launch)\b[^.!?\n]{0,24}\b(?:shell|bash|zsh|powershell|cmd|uptime|curl|wget|systemctl|journalctl|docker|kubectl|ssh|node|python\d*|gh|ls|cat|tail|head|find|ps|df|du|uname|whoami|hostname)\b/i;
const COMMAND_RE = /\b(?:curl|wget|journalctl|ssh|kubectl)\s+(?:--?[\w-]|https?:\/\/|[\w.-]+@)|\bsystemctl\s+(?:status|show|is-active|list-units|restart|start|stop)\b|\bdocker\s+(?:ps|logs|build|run|inspect|tag)\b|\b(?:cat|tail|head|ls|find|stat)\s+(?:--?[\w-]+\s+)*(?:\/|[A-Za-z]:\\)|\b(?:bash|sh|zsh|powershell)\s+(?:--?[\w-]|[\w./-]+\.sh)\b/i;
const SHELL_REQUEST_RE = /(?:执行|运行|调用)\s*(?:(?:一下|一次)\s*)?[`"']?[A-Za-z_$][\w./-]*(?=$|\s|[，。；;！？`"'])|\b(?:run|execute)\s+[`"'][^`"'\n]+[`"']|\bgh\s+(?:api|issue|pr|repo|run|auth)\b/i;
const HOST_INSPECTION_RE = /(?:检查|查看|读取|核查|诊断|重启|停止|启动|监控|获取)[^，。；;！？\n]{0,60}(?:线上(?:服务|环境)?|服务器|主机|运行中(?:的)?服务|系统(?:服务|进程|日志|负载)|磁盘(?:空间|用量)|CPU|内存(?:用量|使用)|日志|文件系统)|\b(?:check|inspect|read|tail|restart|monitor)\b[^.!?\n]{0,60}\b(?:server|host|system|service|logs?|filesystem)\b/i;
const FILE_OPERATION_RE = /(?:读取|查看|检查|列出|修改|写入|删除)[^，。；;！？\n]{0,80}(?:\b[\w.-]+\.[a-z][a-z0-9]{0,11}\b|文件(?:的)?(?:内容|权限|列表)|目录(?:的)?内容)|\b(?:read|inspect|write|delete)\b[^!?\n]{0,80}\b[\w.-]+\.[a-z][a-z0-9]{0,11}\b/i;
const NETWORK_RE = /(?:联网|上网|在线)(?:检索|搜索|查询|核查|查找|调研|获取|检查)|(?:搜索|检索|浏览)[^，。；;！？\n]{0,30}(?:互联网|网页|网站|新闻)|\b(?:search|browse)\s+(?:the\s+)?(?:web|internet)|\b(?:fetch|visit|open|check)\b[^\n]{0,40}https?:\/\//i;
// Natural-language host questions ("查一下操作系统/主机名/当前目录/环境变量/进程")
// describe work that only a tool-capable node can answer truthfully.
const HOST_QUERY_RE = /(?:执行|运行|调用|启动|查询|获取|取回|读取|查看|检查|核查|核实|诊断|打印|输出|回报|列出|统计|确认|抓取|拉取|下载|同步|导出|查)[^，。；;！？\n]{0,24}(?:操作系统|系统版本|内核(?:版本)?|系统架构|\bos\b|主机名|机器名|\bhostname\b|当前(?:的)?(?:工作)?目录|工作目录|\bcwd\b|\bpwd\b|环境变量|\benv\b|进程(?:列表|信息|状态)?|\bprocess(?:es)?\b|网络(?:状态|连接|配置|信息)?|\bip\s*地址|\bIP\b|路由表?|端口(?:占用|监听)?|磁盘(?:空间|用量)|内存(?:用量|使用)|\bCPU\b|负载|服务(?:状态|信息|运行状态)?|运行环境|数据库|\b(?:kernel|arch|uname|uptime|df|free|ps|netstat|ss|ifconfig)\b)|\b(?:check|get|show|print|read|report|list|fetch|tell me)\b[^.!?\n]{0,28}\b(?:os|kernel|arch|hostname|cwd|pwd|env|environment variables?|process(?:es)?|network|ip(?: address)?|disk|memory|cpu|service)\b/i;
// Requests for real data instead of a plausible-sounding answer.
const REAL_DATA_RE = /(?:真实|实际|实时|当前)(?:的)?(?:数据|输出|结果|响应|状态|指标|数值|文件内容|日志)|(?:取|拉取|获取|抓取|拿到)(?:真实|实际|实时)?数据|\breal (?:data|output|results?|response|metrics)\b|\b(?:fetch|pull|retrieve|collect)\b[^.!?\n]{0,24}\b(?:real|live|actual)\b/i;
// A mailbox/MCP request that asks for actual work must reach a tool-capable
// worker instead of a single tool-less cloud-light turn. The verb must carry a
// concrete object so a bare continuation ("继续按刚才步骤执行") stays light.
const MAILBOX_OBJECT = '(?:命令|脚本|终端|输出|数据|文件|日志|服务|服务器|主机|系统|进程|网络|端口|目录|仓库|代码|配置|状态|版本|环境变量|磁盘|内存|CPU|IP|主机名|容器|镜像|部署|接口|API|数据库)';
const MAILBOX_INTENT_RE = new RegExp(
  '(?:执行|运行|调用|启动|查询|获取|取回|读取|查看|检查|核查|核实|诊断|打印|输出|回报|列出|统计|确认|抓取|拉取|下载|同步|部署|重启|安装|连接|登录|导出)[^，。；;！？\\n]{0,16}' + MAILBOX_OBJECT
  + '|\\b(?:run|execute|invoke|launch|check|inspect|read|list|fetch|retrieve|download|export|sync|deploy|restart|install|connect|query|get)\\b[^.!?\\n]{0,24}\\b(?:command|script|shell|output|data|file|log|service|server|host|system|process|network|port|directory|repo|code|config|status|version|environment|disk|memory|cpu|ip|container|image|api|database)\\b', 'i');
const HOST_ACTION_RE = /(?:创建|构建|启动|部署|安装|删除)[^，。；;！？\n]{0,24}(?:Docker|容器|镜像)|\b(?:create|build|start|deploy)\b[^.!?\n]{0,24}\b(?:docker|container|image)\b/i;
const REPO_COMMAND_RE = /\bgit\s+(?:(?:-C|--git-dir|--work-tree)(?:=|\s+)\S+\s+)*(?:clone|fetch|pull|log|show|diff|status|checkout|switch|branch|worktree|grep|blame|rev-parse|ls-files|ls-tree)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:test|run|build|install|add)\b|\b(?:pytest|cargo\s+(?:test|build)|go\s+test)\b/i;
const REPO_PATH_RE = /(?:读取|查看|检查|修改|写入|删除|\b(?:read|cat|inspect|edit|write|delete)\b)[^，。；;！？\n]{0,80}(?<![\w./])(?:cloud|local|src|lib|tests?|tools|docs|memory|assistant|public|config|scripts|services|components|packages)\/[\w./-]+/i;

export function resolveTaskExecution(task, options = {}) {
  const context = resolveTaskContext(task, options);
  const title = context.intent_title;
  const body = context.intent_body;
  const text = `${title}\n${body}`
    .replace(/<!--\s*nera-meta\s*\n[\s\S]*?-->/gi, '')
    .replace(/(?:不要|请勿|无需|不得|禁止|不需要)\s*(?:修改|改动|编辑|变更)(?:任何|现有|已有)?(?:代码|文件|配置)(?:[、和或与](?:代码|文件|配置))*/g, '');
  const hostPaths = text.match(HOST_PATH_RE) || [];
  let repositoryText = text.replace(HOST_PATH_RE, 'host_path');
  if (hostPaths.length) repositoryText = repositoryText.replace(/本地文件/g, 'host_file');
  if (HOST_ACTION_RE.test(text) || /\bdocker\s+build\b/i.test(text)) repositoryText = repositoryText.replace(/\bbuild\b|构建/g, 'host_action');
  const fileText = text.replace(/https?:\/\/[^\s，。；;！？'"`<>]+/gi, 'url');
  const repositoryTools = requiresRepositoryTools('', repositoryText) || REPO_COMMAND_RE.test(repositoryText) || REPO_PATH_RE.test(repositoryText);
  const hostTools = EXECUTE_RE.test(text) || COMMAND_RE.test(text) || SHELL_REQUEST_RE.test(text) || HOST_INSPECTION_RE.test(text)
    || HOST_QUERY_RE.test(text) || REAL_DATA_RE.test(text)
    || FILE_OPERATION_RE.test(fileText) || NETWORK_RE.test(text) || HOST_ACTION_RE.test(text)
    || (hostPaths.length > 0 && /读取|查看|检查|修改|写入|删除|\b(?:read|cat|tail|inspect|write|delete)\b/i.test(text));
  const issueTask = !hostTools && context.task.workspace_mode !== 'host' && isPureGithubIssueTask(title, body);
  // A mailbox/MCP request with execution, retrieval, inspection or repository
  // intent is real work: never let it slide into the tool-less single turn.
  // Pure GitHub Issue operations keep their dedicated executor.
  const mailboxIntent = context.task.source === 'mailbox' && !issueTask && MAILBOX_INTENT_RE.test(text);
  const githubDevTask = ['github_issue', 'self_iter'].includes(context.task.source) && !issueTask
    && context.task.target_node !== 'cloud'
    && context.intent_tasks.every(entry => entry?.task_scope?.mode !== 'read_only');
  const requiresWorker = repositoryTools || hostTools || mailboxIntent || githubDevTask || context.task.workspace_mode === 'host'
    || context.task.source === 'gate_research' || context.task.source === 'gate_repair' || Boolean(context.task.ci_context);
  const workspaceMode = ['host', 'repository'].includes(context.task.workspace_mode) ? context.task.workspace_mode
    : (repositoryTools || ['github_issue', 'self_iter'].includes(context.task.source) ? 'repository'
      : (hostTools && !context.task.target_repo ? 'host' : 'repository'));
  return {
    ...context,
    requires_worker: requiresWorker,
    issue_task: issueTask,
    workspace_mode: workspaceMode,
    task_scope: context.intent_tasks.reduce((scope, entry) => resolveTaskScope(entry, scope), { mode: 'standard' }),
    repository: getTaskRepository(context.task)
  };
}

export function supportsWorkspaceMode(node, mode = 'repository') {
  // Absence means a pre-upgrade daemon. It can still receive repository passports.
  const modes = Array.isArray(node.workspace_modes) ? node.workspace_modes : ['repository'];
  return modes.includes(mode);
}
