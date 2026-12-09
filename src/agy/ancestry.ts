import { execFile } from 'node:child_process';

export interface ProcRow {
  pid: number;
  parentPid: number;
  name: string;
  creationTime?: string;
}

const AGY_NAME = /^agy(\.exe)?$/i;

export function findAgyAncestor(rows: ProcRow[], selfPid: number, maxSteps = 6): number | undefined {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  let child = byPid.get(selfPid);
  for (let step = 0; step < maxSteps && child; step++) {
    const parent = byPid.get(child.parentPid);
    if (!parent) return undefined;
    // Windows keeps a dead parent's PID in its children, and the number may since belong to a newer process.
    if (parent.creationTime && child.creationTime && Date.parse(parent.creationTime.slice(0, 23) + 'Z') > Date.parse(child.creationTime.slice(0, 23) + 'Z')) return undefined;
    if (AGY_NAME.test(parent.name)) return parent.pid;
    child = parent;
  }
  return undefined;
}

// Select-Object rather than a [pscustomobject] cast, which Constrained Language Mode (AppLocker/WDAC) refuses.
const WIN_SCRIPT = "ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process | Where-Object CreationDate | Select-Object @{ n = 'pid'; e = { [int]$_.ProcessId } }, @{ n = 'parentPid'; e = { [int]$_.ParentProcessId } }, @{ n = 'name'; e = { [string]$_.Name } }, @{ n = 'creationTime'; e = { $_.CreationDate.ToUniversalTime().ToString('o') } }) -Compress";

function run(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

export async function listProcesses(platform: NodeJS.Platform = process.platform, timeoutMs = 4000): Promise<ProcRow[]> {
  if (platform === 'win32') {
    const rows = JSON.parse(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_SCRIPT], timeoutMs));
    if (!Array.isArray(rows)) throw new Error('invalid process list');
    return rows as ProcRow[];
  }
  const out = await run('ps', ['-A', '-o', 'pid=,ppid=,comm='], timeoutMs);
  const rows: ProcRow[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), parentPid: Number(m[2]), name: m[3].split('/').pop()! });
  }
  return rows;
}
