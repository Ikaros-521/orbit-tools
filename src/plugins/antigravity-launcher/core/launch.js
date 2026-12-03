const { spawn, spawnSync, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

// 启动器自己的可执行文件叫 "Antigravity Launcher.exe" /
// "Antigravity.Launcher-*.exe"，只有精确同名匹配才能避免把启动器当成
// Antigravity 残留实例——进而误杀。

const isCliName = name => /^agy(\.exe)?$/i.test(name);

function parseProcessList(text) {
  if (process.platform === 'win32') {
    return text.split('\n').map(line => {
      const m = line.match(/^"([^"]+)","(\d+)"/);
      return m ? { name: m[1], pid: Number(m[2]) } : null;
    }).filter(Boolean);
  }
  return text.split('\n').map(line => {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    return m ? { name: path.basename(m[2]), pid: Number(m[1]) } : null;
  }).filter(Boolean);
}

// 一次读取进程表回答所有「是否在跑」。异步是因为 CH03 会轮询它：同步的
// tasklist 每次都会卡住主线程，连窗口一起卡。
function listProcesses() {
  const [cmd, args] = process.platform === 'win32'
    ? ['tasklist', ['/FO', 'CSV', '/NH']]
    : ['ps', ['-axo', 'pid=,comm=']];
  return new Promise(resolve => {
    execFile(cmd, args, { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (_err, stdout) => {
      resolve(parseProcessList(String(stdout || '')));
    });
  });
}

// 桌面客户端的实例。CLI 路径在这里没有可报告的东西：它的会话属于用户的
// 终端，从来不是「残留实例」。
function pickRunning(list, targetPath) {
  const base = (targetPath ? path.basename(targetPath) : 'Antigravity').toLowerCase();
  if (isCliName(base)) return [];
  const isTarget = name => name.toLowerCase() === base;
  return list.filter(p => isTarget(p.name) && p.pid !== process.pid);
}

// agy 会话对 CLI 页签只是信息展示，永远不是要终止的对象。
const pickCliSessions = list => list.filter(p => isCliName(p.name));

// Windows 很乐意复用进程 ID，所以一条记录下来的 PID 只有在其启动时间与
// 记录吻合时才算是「本工具启动的客户端」。解析为 epoch 毫秒，读不到时
// 返回 null。
function processStartEpoch(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() }`;
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15000 }, (_err, stdout) => {
        const ms = Number(String(stdout || '').trim());
        resolve(ms > 0 ? ms : null);
      });
  });
}

function killInstances(pids) {
  // Never act on our own process, whatever the caller passed in.
  const targets = (pids || []).map(Number).filter(p => p && p !== process.pid);
  if (!targets.length) return;
  if (process.platform === 'win32') {
    // taskkill takes one /PID per invocation — kill every残留实例, not just the first
    for (const pid of targets) {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { encoding: 'utf8' });
    }
  } else {
    for (const pid of targets) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
  }
}

// Go's net/http ignores ALL_PROXY entirely, and several CLI-side libs only read
// the lowercase spelling, so each value has to be written twice in two names.
// Credentials go into the env vars (Go and Node honour them there) but NOT into
// --proxy-server, which Chromium cannot authenticate through.
function urlFor(ep, scheme) {
  const auth = ep.user ? `${encodeURIComponent(ep.user)}:${encodeURIComponent(ep.pass || '')}@` : '';
  return `${scheme}://${auth}${ep.host}:${ep.port}`;
}

function redact(ep) {
  return ep && ep.user ? `${ep.scheme}://***:***@${ep.host}:${ep.port}` : `${ep.scheme}://${ep.host}:${ep.port}`;
}

// 回环地址是底线：Antigravity 的 UI 和 OAuth 回调都在本地，走代理会白屏。
// 宿主已经放行的目的地（局域网、WireGuard 对端、内部域名）同样保留——否则
// 它们会被交给代理然后失败。AGY_NO_PROXY 为单次运行提供覆盖。回环条目
// 始终合并进来，宿主列表漏掉它们也不会把 UI 一起拖垮。
const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1'].join(',');
const NO_PROXY_VALUE = Array.from(new Set(
  [LOOPBACK_NO_PROXY, process.env.AGY_NO_PROXY || process.env.NO_PROXY || '']
    .join(',').split(',').map(s => s.trim()).filter(Boolean),
)).join(',');

function buildEnv(ep) {
  const http = urlFor(ep, 'http');
  const socks = urlFor(ep, 'socks5');
  return {
    HTTP_PROXY: http, HTTPS_PROXY: http,
    http_proxy: http, https_proxy: http,
    ALL_PROXY: socks, all_proxy: socks,
    NO_PROXY: NO_PROXY_VALUE,
    no_proxy: NO_PROXY_VALUE,
  };
}

function buildProxyCommands(ep) {
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const isLinux = process.platform === 'linux';

  const http = ep ? urlFor(ep, 'http') : '';
  const socks = ep ? urlFor(ep, 'socks5') : '';
  const hostPort = ep ? `${ep.host}:${ep.port}` : '';

  // 1. Unix 通用 shell (bash/zsh) export 命令
  const shellExport = ep
    ? `export HTTP_PROXY="${http}" && export HTTPS_PROXY="${http}" && export ALL_PROXY="${socks}" && export NO_PROXY="${NO_PROXY_VALUE}"`
    : '';
  const shellUnset = 'unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy';

  // 2. Windows PowerShell 命令
  const powershell = ep
    ? `$env:HTTP_PROXY="${http}"; $env:HTTPS_PROXY="${http}"; $env:ALL_PROXY="${socks}"; $env:NO_PROXY="${NO_PROXY_VALUE}"`
    : '';
  const powershellUnset = 'Remove-Item env:HTTP_PROXY, env:HTTPS_PROXY, env:ALL_PROXY, env:NO_PROXY -ErrorAction SilentlyContinue';

  // 3. Windows CMD 命令
  const cmd = ep
    ? `set "HTTP_PROXY=${http}" && set "HTTPS_PROXY=${http}" && set "ALL_PROXY=${socks}" && set "NO_PROXY=${NO_PROXY_VALUE}"`
    : '';
  const cmdUnset = 'set "HTTP_PROXY=" && set "HTTPS_PROXY=" && set "ALL_PROXY=" && set "NO_PROXY="';

  // 4. Git 代理命令
  const git = ep
    ? `git config --global http.proxy ${http} && git config --global https.proxy ${http}`
    : '';
  const gitUnset = 'git config --global --unset http.proxy && git config --global --unset https.proxy';

  // 5. 操作系统全局代理设置/清除命令
  let sysProxy = '';
  let sysProxyUnset = '';
  if (isWin) {
    sysProxy = ep
      ? `reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /t REG_DWORD /d 1 /f && reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer /t REG_SZ /d "${hostPort}" /f`
      : '';
    sysProxyUnset = 'reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyEnable /t REG_DWORD /d 0 /f';
  } else if (isMac) {
    sysProxy = ep
      ? `networksetup -setwebproxy "Wi-Fi" ${ep.host} ${ep.port} && networksetup -setsecurewebproxy "Wi-Fi" ${ep.host} ${ep.port}`
      : '';
    sysProxyUnset = 'networksetup -setwebproxystate "Wi-Fi" off && networksetup -setsecurewebproxystate "Wi-Fi" off';
  } else if (isLinux) {
    sysProxy = ep
      ? `gsettings set org.gnome.system.proxy mode 'manual' && gsettings set org.gnome.system.proxy.http host '${ep.host}' && gsettings set org.gnome.system.proxy.http port ${ep.port}`
      : '';
    sysProxyUnset = `gsettings set org.gnome.system.proxy mode 'none'`;
  }

  // 6. 带启动终端的完整单行快捷命令
  let launchTerminalCmd = '';
  if (isWin) {
    launchTerminalCmd = ep
      ? `powershell -NoExit -Command "$env:HTTP_PROXY='${http}'; $env:HTTPS_PROXY='${http}'; $env:ALL_PROXY='${socks}'; Write-Host '[AGY] Proxy environment set -> ${http}'"`
      : `powershell -NoExit`;
  } else {
    launchTerminalCmd = ep
      ? `bash -c "export HTTP_PROXY='${http}' && export HTTPS_PROXY='${http}' && export ALL_PROXY='${socks}' && echo '[AGY] Proxy environment set' && exec bash"`
      : `bash`;
  }

  return {
    platform: process.platform,
    shell: shellExport,
    shellUnset,
    powershell,
    powershellUnset,
    cmd,
    cmdUnset,
    git,
    gitUnset,
    sysProxy,
    sysProxyUnset,
    launchTerminalCmd,
  };
}

// Antigravity does not always activate its own window when it is started by
// another process, so it can come up behind the launcher. The launcher still
// holds foreground rights (the user just clicked it), so it raises the new
// process's window explicitly instead of hoping the target does it.
const RAISE_PS = `
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Collections.Generic;
public class AggyRaiseW {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(uint pid);
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint a, uint b, IntPtr c, uint d);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
$want = [uint32]__PID__
$best = $null
$bestArea = 0
$hits = New-Object System.Collections.Generic.List[IntPtr]
$cb = [AggyRaiseW+EnumProc]{
  param($h, $l)
  $p = [uint32]0
  [void][AggyRaiseW]::GetWindowThreadProcessId($h, [ref]$p)
  if ($p -ne $want) { return $true }
  if (-not [AggyRaiseW]::IsWindowVisible($h)) { return $true }
  # Skip tool windows: they are never the main UI.
  if (([AggyRaiseW]::GetWindowLong($h, -20) -band 0x80) -ne 0) { return $true }
  $r = New-Object AggyRaiseW+RECT
  [void][AggyRaiseW]::GetWindowRect($h, [ref]$r)
  $area = [math]::Abs(($r.Right - $r.Left) * ($r.Bottom - $r.Top))
  if ($area -gt $script:bestArea) { $script:bestArea = $area; $script:best = $h }
  return $true
}
$deadline = (Get-Date).AddSeconds(75)
while ((Get-Date) -lt $deadline) {
  $script:best = $null; $script:bestArea = 0
  [void][AggyRaiseW]::EnumWindows($cb, [IntPtr]::Zero)
  if ($null -ne $script:best) { break }
  Start-Sleep -Milliseconds 500
}
if ($null -eq $script:best) { 'RAISE timeout: no visible window for pid ' + $want; exit }
$h = $script:best
[void][AggyRaiseW]::AllowSetForegroundWindow([uint32]0)
# Zeroing the lock timeout is what lets a process that did not receive the last
# input event still take the foreground.
[void][AggyRaiseW]::SystemParametersInfo(0x2000, 0, [IntPtr]::Zero, 2)
[void][AggyRaiseW]::ShowWindow($h, 9)
$fp = [uint32]0
[void][AggyRaiseW]::GetWindowThreadProcessId([AggyRaiseW]::GetForegroundWindow(), [ref]$fp)
$mine = [AggyRaiseW]::GetCurrentThreadId()
$other = [AggyRaiseW]::GetWindowThreadProcessId([AggyRaiseW]::GetForegroundWindow(), [ref]$fp)
# Defeat the foreground lock: share the input queue with the current foreground
# thread and tap ALT, without which SetForegroundWindow often only flashes the
# taskbar button.
[void][AggyRaiseW]::AttachThreadInput($mine, $other, $true)
[void][AggyRaiseW]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
[void][AggyRaiseW]::BringWindowToTop($h)
$ok = [AggyRaiseW]::SetForegroundWindow($h)
[void][AggyRaiseW]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
if (-not $ok) {
  # Last resort: minimising then restoring makes the shell pick a new
  # foreground window, and the restore lands on top.
  [void][AggyRaiseW]::ShowWindow($h, 6)
  Start-Sleep -Milliseconds 200
  [void][AggyRaiseW]::ShowWindow($h, 9)
  $ok = [AggyRaiseW]::SetForegroundWindow($h)
}
[void][AggyRaiseW]::AttachThreadInput($mine, $other, $false)
Start-Sleep -Milliseconds 300
$nowp = [uint32]0
[void][AggyRaiseW]::GetWindowThreadProcessId([AggyRaiseW]::GetForegroundWindow(), [ref]$nowp)
'RAISE hwnd=' + $h + ' area=' + $script:bestArea + ' setFG=' + $ok + ' foregroundIsTarget=' + ($nowp -eq $want)
`;

function raiseWindow(pid, appName, onResult) {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return;
  const done = typeof appName === 'function' ? appName : onResult;
  let cmd, args;
  if (process.platform === 'win32') {
    cmd = 'powershell.exe';
    // -Command does not populate $args from trailing tokens (only -File does),
    // so the pid has to be substituted into the script itself.
    args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', RAISE_PS.replace('__PID__', String(p))];
  } else if (process.platform === 'darwin') {
    cmd = 'osascript';
    args = ['-e', `tell application "${(appName || 'Antigravity')}" to activate`];
  } else {
    cmd = 'wmctrl';
    args = ['-a', 'Antigravity'];
  }
  try {
    const p = spawn(cmd, args, { detached: false, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    p.stdout.on('data', d => { out += d.toString(); });
    p.on('error', err => { if (done) done('raise helper unavailable: ' + err.message); });
    p.on('close', () => { if (done) done(out.trim() || 'raise helper returned nothing'); });
    p.unref();
  } catch (err) {
    if (done) done('raise failed: ' + err.message);
  }
}

// 针对用户自定义参数串的 shell 式拆分：空白分隔开关，"…"/'…' 分组让空格
// 留在同一个参数里。spawn() 收到的是原始 argv 数组，这里不做二次引号处理，
// 未闭合的引号只会一路吞到串尾。
function parseExtraArgs(str) {
  const out = [];
  const s = String(str || '');
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === '\'') {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) { out.push(cur); cur = ''; has = false; }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

// 交给桌面客户端的完整 argv，按启动顺序：代理开关在前，CDP 调试开关其次，
// 用户追加的最后（Chromium 对重复开关以后写为准，追加让用户可以有意覆盖
// 上面任何一项）。
function buildLaunchArgs(ep, { cdpDebug = false, extraArgs = '' } = {}) {
  const args = [];
  if (ep) {
    args.push(
      `--proxy-server=http://${ep.host}:${ep.port}`,
      '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
    );
  }
  // 端口 0 = 临时端口：Chromium 自选空闲端口并写入
  // <user-data-dir>\DevToolsActivePort，agy-capsule 等 CDP 客户端读它连接。
  // 只绑定回环。
  if (cdpDebug) args.push('--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1');
  args.push(...parseExtraArgs(extraArgs));
  return args;
}

async function launch(ep, targetPath, opts, onRaise, onSpawn) {
  const env = { ...process.env, ...buildEnv(ep) };
  const args = buildLaunchArgs(ep, opts);
  const child = spawn(targetPath, args, {
    env,
    cwd: path.dirname(targetPath),
    detached: true,
    stdio: 'ignore',
    // Must stay false: windowsHide passes SW_HIDE to the child, and Antigravity
    // inherits it for its first window, so the UI never appears at all.
    windowsHide: false,
  });
  // 调用方立刻拿到 pid，CH03 从进程存在的那一刻就显示它，而不是等下面的
  // settle 延迟过去之后。
  if (onSpawn && child.pid) onSpawn(child.pid);
  let spawnError = null;
  let exitInfo = null;
  child.on('error', err => { spawnError = err; });
  child.on('exit', (code, signal) => { exitInfo = { code, signal }; });
  child.unref();
  // spawn() reports ENOENT etc. on the next tick, so read it after a short
  // settle instead of claiming success before the event can land.
  await new Promise(r => setTimeout(r, 400));
  if (spawnError) return { pid: child.pid, spawnError, args };
  // 一秒内就退出的客户端从未画过窗口。实践中这是 Electron 的单实例锁——
  // 另一份副本仍持有 profile，新副本转发 argv 后 exit 0。要如实上报，
  // 否则用户面对绿色 UI 却等不来窗口。
  await new Promise(r => setTimeout(r, 900));
  if (exitInfo) return { pid: child.pid, spawnError: null, earlyExit: exitInfo, args };
  const appName = path.basename(path.dirname(path.dirname(targetPath)), '.app');
  raiseWindow(child.pid, appName, msg => { if (onRaise) onRaise(msg); });
  return { pid: child.pid, spawnError: null, args };
}

// 「未设置的 workDir 落到哪里」的唯一定义，终端打开与上报给渲染层共用，
// CH04 才能说清「默认」到底是什么。
const defaultWorkDir = () => process.env.USERPROFILE || process.env.HOME || process.cwd();

function openTerminal({ type = 'powershell', workDir, ep, runCommand }) {
  const validDir = workDir && fs.existsSync(workDir) ? workDir : defaultWorkDir();
  const env = { ...process.env, ...(ep ? buildEnv(ep) : {}) };

  // 目录名允许含引号（如 D:\John's work）：不经转义直接拼进 shell 字符串
  // 会提前闭合引号，后续目录名片段被当作命令执行
  const psDir = validDir.replace(/'/g, "''");        // PowerShell 单引号字面量转义
  const shDir = validDir.replace(/'/g, `'\\''`);     // POSIX 单引号转义
  const cmdDir = validDir.replace(/"/g, '""');       // cmd 双引号转义

  // 可选命令在环境变量就绪后执行，终端打开即直接进入例如 agy CLI，
  // 而不是停在空提示符；各 shell 用各自风格的转义。
  const psRun = runCommand ? runCommand.replace(/'/g, "''") : '';
  const shRun = runCommand ? runCommand.replace(/'/g, `'\\''`) : '';
  const cmdRun = runCommand ? runCommand.replace(/"/g, '""') : '';

  if (process.platform === 'win32') {
    if (type === 'cmd') {
      const http = ep ? urlFor(ep, 'http') : '';
      const socks = ep ? urlFor(ep, 'socks5') : '';
      const runTail = runCommand ? ` && "${cmdRun}"` : '';
      const cmdScript = ep
        ? `cd /d "${cmdDir}" && set "HTTP_PROXY=${http}" && set "HTTPS_PROXY=${http}" && set "ALL_PROXY=${socks}" && set "NO_PROXY=${NO_PROXY_VALUE}" && echo [AGY] Proxy environment set -> ${http}${runTail}`
        : `cd /d "${cmdDir}" && echo [AGY] Terminal ready${runTail}`;
      const child = spawn('cmd.exe', ['/c', 'start', '""', 'cmd.exe', '/K', cmdScript], {
        cwd: validDir,
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return { ok: true, dir: validDir };
    } else {
      // powershell
      const http = ep ? urlFor(ep, 'http') : '';
      const socks = ep ? urlFor(ep, 'socks5') : '';
      const runTail = runCommand ? `; & '${psRun}'` : '';
      const psScript = ep
        ? `Set-Location -LiteralPath '${psDir}'; $env:HTTP_PROXY='${http}'; $env:HTTPS_PROXY='${http}'; $env:ALL_PROXY='${socks}'; $env:NO_PROXY='${NO_PROXY_VALUE}'; Write-Host '[AGY] Proxy environment set -> ${http}' -ForegroundColor Cyan${runTail}`
        : `Set-Location -LiteralPath '${psDir}'; Write-Host '[AGY] Terminal ready' -ForegroundColor Yellow${runTail}`;
      const child = spawn('cmd.exe', ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-Command', psScript], {
        cwd: validDir,
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return { ok: true, dir: validDir };
    }
  } else if (process.platform === 'darwin') {
    // macOS：osascript 的 do script 字符串本身也是双引号包裹，目录中的
    // " 需要按 AppleScript 规则 \" 转义
    const http = ep ? urlFor(ep, 'http') : '';
    const socks = ep ? urlFor(ep, 'socks5') : '';
    const envExports = ep
      ? `export HTTP_PROXY="${http}" && export HTTPS_PROXY="${http}" && export ALL_PROXY="${socks}" && export NO_PROXY="${NO_PROXY_VALUE}" && `
      : '';
    const macRun = shRun.replace(/"/g, '\\"');
    const runTail = runCommand ? ` && '${macRun}'` : '';
    const script = `tell application "Terminal" to do script "cd '${shDir.replace(/"/g, '\\"')}' && ${envExports}echo '[AGY] Proxy environment set'${runTail}"` ;
    spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, dir: validDir };
  } else {
    // Linux
    const http = ep ? urlFor(ep, 'http') : '';
    const socks = ep ? urlFor(ep, 'socks5') : '';
    const envExports = ep
      ? `export HTTP_PROXY="${http}"; export HTTPS_PROXY="${http}"; export ALL_PROXY="${socks}"; `
      : '';
    const runTail = runCommand ? `; '${shRun}'` : '';
    const child = spawn('x-terminal-emulator', ['-e', `bash -c "cd '${shDir}'; ${envExports}echo '[AGY] Proxy environment set'${runTail}; exec bash"`], {
      cwd: validDir,
      env,
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {
      spawn('gnome-terminal', ['--', 'bash', '-c', `cd '${shDir}'; ${envExports}echo '[AGY] Proxy environment set'${runTail}; exec bash`], {
        cwd: validDir,
        env,
        detached: true,
        stdio: 'ignore',
      }).unref();
    });
    child.unref();
    return { ok: true, dir: validDir };
  }
}

// CLI 没法无头启动：它是交互式会话，输出属于用户的终端。启动它因此意味着
// 打开一个注入代理的终端，直接进入 agy。
function launchCli(ep, cliPath, { type, workDir } = {}) {
  const t = type || (process.platform === 'win32' ? 'powershell' : 'terminal');
  return openTerminal({ type: t, workDir, ep, runCommand: cliPath });
}

module.exports = {
  listProcesses, pickRunning, pickCliSessions, processStartEpoch,
  killInstances, buildEnv, buildProxyCommands, openTerminal, launchCli, launch, urlFor, redact, raiseWindow,
  parseExtraArgs, buildLaunchArgs, defaultWorkDir,
  NO_PROXY_VALUE,
};
