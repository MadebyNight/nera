// npm test also runs inside Nera task workspaces. Service configuration belongs
// to the actual daemon, never to a test fixture that creates another daemon or
// cloud server. Load before test modules and in each Node test worker.
for (const name of Object.keys(process.env)) {
  if (/^(?:NERA_|MAGPIE_|ANTHROPIC_|GITHUB_|GH_)/.test(name)) {
    delete process.env[name];
  }
}
// Native desktop notifications are side effects. Tests opt in with an injected
// execFile implementation instead of displaying popups on the developer's OS.
process.env.NERA_NOTIFY_ENABLED = 'false';
process.env.NERA_SIGNAL_BUS_ENABLED = 'false';
