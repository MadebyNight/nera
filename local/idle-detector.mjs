import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Returns keyboard/mouse idle duration in seconds for macOS and Windows.
 */
export async function getIdleSeconds(platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync('sh', [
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
      const { stdout } = await execFileAsync('powershell.exe', [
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
