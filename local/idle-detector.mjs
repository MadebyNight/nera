import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Returns keyboard/mouse idle duration in seconds for macOS and Windows.
 */
export async function getIdleSeconds(platform = process.platform, run = execFileAsync) {
  try {
    if (platform === 'linux') {
      // A headless node has no interactive session. A desktop without a working sensor stays busy.
      try {
        const { stdout } = await run('loginctl', ['list-sessions', '--no-legend', '--no-pager'], { timeout: 1200 });
        const sessions = stdout.trim().split(/\r?\n/).filter(Boolean).map(row => row.trim().split(/\s+/)[0]);
        const interactive = await Promise.all(sessions.map(async id => {
          const result = await run('loginctl', ['show-session', id, '-p', 'Type', '-p', 'Remote', '-p', 'IdleHint', '-p', 'IdleSinceHint'], { timeout: 1200 });
          const properties = Object.fromEntries(result.stdout.trim().split(/\r?\n/).map(line => line.split('=')));
          if (!['x11','wayland','tty'].includes(properties.Type) || properties.Remote === 'yes') return null;
          if (properties.IdleHint !== 'yes') return 0;
          const hint = String(properties.IdleSinceHint || '');
          const at = /^\d+$/.test(hint) ? Number(hint) / 1000 : Date.parse(hint);
          return Number.isFinite(at) && at > 0 ? Math.max(0,Math.floor((Date.now()-at)/1000)) : 0;
        }));
        const durations = interactive.filter(v => Number.isFinite(v));
        if (durations.length) return Math.min(...durations);
        // No local keyboard/mouse session, bounded by host uptime.
        const { stdout: uptime } = await run('cat', ['/proc/uptime'], { timeout: 500 });
        return Math.floor(parseFloat(uptime)) || 0;
      } catch {
        try {
          const { stdout } = await run('xprintidle', [], { timeout: 1200 });
          return Math.max(0, Math.floor(Number(stdout.trim()) / 1000)) || 0;
        } catch { return 0; }
      }
    }
    if (platform === 'darwin') {
      const { stdout } = await run('sh', [
        '-c',
        "ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000); exit}'"
      ], { timeout: 3000 });
      const val = Number.parseInt(stdout.trim(), 10);
      return Number.isFinite(val) && val >= 0 ? val : 0;
    }

    if (platform === 'win32') {
      const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
public class IdleTime {
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  public static uint GetIdleMs() {
    LASTINPUTINFO lii = new LASTINPUTINFO();
    lii.cbSize = (uint)Marshal.SizeOf(lii);
    GetLastInputInfo(ref lii);
    return ((uint)Environment.TickCount - lii.dwTime);
  }
}
"@
[math]::Floor([IdleTime]::GetIdleMs() / 1000)
`.trim();
      const { stdout } = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        psScript
      ], { timeout: 5000 });
      const val = Number.parseInt(stdout.trim(), 10);
      return Number.isFinite(val) && val >= 0 ? val : 0;
    }
  } catch {
    return 0;
  }
  return 0;
}
