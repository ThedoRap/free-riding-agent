import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { directFetch } from "../net/direct-fetch.js";
import { logInfo, logWarn } from "./logbuf.js";

/**
 * KukuAI 业务会话令牌（STOKEN）换发：调官方客户端引擎构造签名参数，向百度
 * 通行证换「genflowpro 作用域」的 STOKEN。
 *
 * ── 为什么需要这一步（上游约束，2026-10-08 实测）──
 * KukuAI 业务接口（userreport / model/list / sendmsg…）认的 STOKEN 是
 * **按产品签发**的会话令牌：网页/扫码登录后 Cookie 里那份是通行证级的，
 * 业务接口一律判「未登录」（errno=-6），而余额这类通用接口只看 BDUSS——
 * 症状总是「余额能查、模型拉不下」。
 * 官方客户端登录后的做法：
 *   1. 通行证登录收 Cookie（BDUSS / PTOKEN / PASS_STOKEN / STOKEN）；
 *   2. 用引擎构造**签名**参数体（genflow_engine_get_login_auth_param：
 *      bduss+ptoken 之外补 appid=1&return_type=1&tpl=genflowpro&
 *      tpl_list=genflowpro|netdisk&sig=…，sig 由引擎内置密钥计算，
 *      缺签/错签服务端都回 errno=4·110003）；
 *   3. POST https://passport.baidu.com/v3/login/api/auth → 响应顶层
 *      stoken_list.genflowpro 即业务会话令牌（响应不带 Set-Cookie）；
 *   4. 之后业务接口用 BDUSS + 该 STOKEN + gfprotpl=genflowpro 即可。
 *
 * ── 本模块与 Rust 参考的差别 ─────────────────────────────────
 * 上游 直接 FFI 调 DLL；Node 没有内建 FFI，也不为此引原生依赖——
 * 用 PowerShell + Add-Type 内联 C# P/Invoke（Windows 自带，零新依赖）。
 * DLL 定位（env 显式指定 → 注册表卸载项 → 常见安装目录）与调用全部在
 * 同一个 PowerShell 进程里完成，避免「中文名注册表值在 reg query 控制台
 * 输出里被代码页搞乱」的问题（.NET Registry API 是 Unicode 干净的）。
 *
 * ── 引擎依赖与回退 ─────────────────────────────────────────
 * genflowengine.dll 随官方「库库AI」客户端安装（约 14MB）。找不到/不在
 * Windows 上时换发失败，调用方回退原凭证并给出可读警告（不阻断登录收尾、
 * 不崩转发）——与上游实测 同一取舍。
 */

const PASSPORT_AUTH_URL = "https://passport.baidu.com/v3/login/api/auth";
const ENGINE_DLL_NAME = "genflowengine.dll";
// 与 上游 同名的环境变量：客户端装在非常规位置时的显式口子
const ENGINE_ENV = "WORKBUDDY_GENFLOW_ENGINE_DLL";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";
const BASE_URL = "https://kuku.baidu.com";

// DLL 定位结果缓存（进程内只找一次；找不到也缓存，避免每次都起 PowerShell）
let locatedDll = undefined; // undefined=没找过 | null=没找到 | string=路径
// 引擎输出的参数体按 (bduss 尾 8 位) 缓存：同一凭证重复换发没有意义，
// passport 侧连续换发还可能触发风控。
const authParamCache = new Map(); // bdussTail -> { body, at }

function isWindows() {
  return process.platform === "win32";
}

/** 从整段 Cookie 头里取 PTOKEN（换发的必要材料；PTOKEN 优先，PTOKEN_BFESS 兜底）。 */
export function ptokenOf(cookieHeader) {
  const text = String(cookieHeader || "");
  const primary = text.match(/(?:^|;\s*)PTOKEN=([^;]+)/i);
  if (primary) return primary[1].trim();
  const fallback = text.match(/(?:^|;\s*)PTOKEN_BFESS=([^;]+)/i);
  return fallback ? fallback[1].trim() : "";
}

/** 从整段 Cookie 头里取 BDUSS。 */
function bdussOf(cookieHeader) {
  const match = String(cookieHeader || "").match(/(?:^|;\s*)BDUSS=([^;]+)/i);
  return match ? match[1].trim() : "";
}

/** 把整段 Cookie 头里替换/追加某个键，保序去重（换发成功后回写 STOKEN 用）。 */
export function withCookieValue(cookieHeader, name, value) {
  const parts = [];
  const seen = new Set();
  for (const segment of String(cookieHeader || "").split(";")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    const key = segment.slice(0, eq).trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    if (lower === String(name).toLowerCase()) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    parts.push(`${key}=${segment.slice(eq + 1).trim()}`);
  }
  parts.push(`${name}=${value}`);
  return parts.join("; ");
}

// ── PowerShell 侧：定位 DLL + P/Invoke 调用 ─────────────────────────

// 内联 C#：LoadLibraryA + GetProcAddress + 两个导出函数（cdecl）。
// 参数经环境变量传入（避开命令行转义与长度问题）；结果打到 stdout。
// out_len 是字节数，返回指针指向 UTF-8 参数体。
const PS_HELPER = String.raw`
$ErrorActionPreference = 'Stop'
if (-not $env:KUKU_DLL_PATH) { Write-Output 'ERR:no-dll'; exit 0 }
if (-not (Test-Path -LiteralPath $env:KUKU_DLL_PATH)) { Write-Output 'ERR:dll-missing'; exit 0 }
$src = @'
using System;
using System.Runtime.InteropServices;
public static class KukuEngine {
  [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
  public static extern IntPtr LoadLibraryA(string lpFileName);
  [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
  public static extern IntPtr GetProcAddress(IntPtr hModule, string lpProcName);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  public delegate IntPtr GetParamDelegate(string bduss, string ptoken, out int len);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
  public delegate int FreeDelegate(IntPtr ptr);
  public static string GetAuthParam(string dllPath, string bduss, string ptoken) {
    IntPtr h = LoadLibraryA(dllPath);
    if (h == IntPtr.Zero) return "ERR:load-failed:" + Marshal.GetLastWin32Error();
    IntPtr gp = GetProcAddress(h, "genflow_engine_get_login_auth_param");
    IntPtr fp = GetProcAddress(h, "genflow_engine_free");
    if (gp == IntPtr.Zero || fp == IntPtr.Zero) return "ERR:no-export";
    var getParam = (GetParamDelegate)Marshal.GetDelegateForFunctionPointer(gp, typeof(GetParamDelegate));
    var free = (FreeDelegate)Marshal.GetDelegateForFunctionPointer(fp, typeof(FreeDelegate));
    int len;
    IntPtr p = getParam(bduss, ptoken, out len);
    if (p == IntPtr.Zero || len <= 0) return "ERR:empty-param";
    byte[] buf = new byte[len];
    Marshal.Copy(p, buf, 0, len);
    free(p);
    return System.Text.Encoding.UTF8.GetString(buf);
  }
}
'@
try { Add-Type -TypeDefinition $src } catch { Write-Output ("ERR:add-type:" + $_.Exception.Message); exit 0 }
$out = [KukuEngine]::GetAuthParam($env:KUKU_DLL_PATH, $env:KUKU_BDUSS, $env:KUKU_PTOKEN)
Write-Output $out
`;

// DLL 定位脚本：显式路径 → 常见安装目录 → 注册表卸载项（HKLM/HKCU × 两视图）。
// 不按 DisplayName 过滤：直接逐项试 InstallLocation / DisplayIcon 目录下
// 有没有引擎 DLL（与上游实测 同一取舍，理由见模块头）。
const PS_LOCATE = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
# 注意：本脚本经 JS String.raw 喂入，美元花括号会被 JS 当模板插值——取带
# 括号的环境变量必须走 [Environment]::GetEnvironmentVariable，不能写 env 冒号花括号形态。
$pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
$envName = Join-Path $env:LOCALAPPDATA 'Programs'
$candidateRoots = @(
  $env:KUKU_ENGINE_HINT,
  (Join-Path $env:ProgramFiles 'baidugenflowpro'),
  (Join-Path $env:ProgramFiles 'KukuAI'),
  $(if ($pf86) { Join-Path $pf86 'baidugenflowpro' }),
  $(if ($pf86) { Join-Path $pf86 'KukuAI' }),
  $envName
) | Where-Object { $_ -and (Test-Path $_) }
foreach ($root in $candidateRoots) {
  $hit = Get-ChildItem -LiteralPath $root -Recurse -Depth 4 -Filter 'genflowengine.dll' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($hit) { Write-Output $hit.FullName; exit 0 }
}
$uninstallRoots = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKCU:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($root in $uninstallRoots) {
  if (-not (Test-Path $root)) { continue }
  $keys = Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue
  foreach ($key in $keys) {
    $dir = $key.GetValue('InstallLocation')
    if (-not $dir) {
      $icon = $key.GetValue('DisplayIcon')
      if ($icon) { $dir = Split-Path -Parent ($icon -split ',')[0] }
    }
    if (-not $dir -or -not (Test-Path $dir)) { continue }
    $hit = Get-ChildItem -LiteralPath $dir -Recurse -Depth 4 -Filter 'genflowengine.dll' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hit) { Write-Output $hit.FullName; exit 0 }
  }
}
Write-Output 'NOT_FOUND'
`;

function runPowerShell(scriptText, extraEnv = {}, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    // 脚本经 stdin 喂入（-Command -）：免临时文件、免转义、不受执行策略限制
    const child = execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"],
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, ...extraEnv },
      },
      (err, stdout) => resolve({ err, stdout: String(stdout || "").trim() })
    );
    child.stdin?.end(scriptText, "utf8");
  });
}

/** 定位引擎 DLL（进程内缓存；非 Windows 直接返回 null）。 */
export async function locateEngineDll() {
  if (!isWindows()) return null;
  if (locatedDll !== undefined) return locatedDll;

  // ① 显式指定（排障口子，与 上游 同名）
  const explicit = String(process.env[ENGINE_ENV] || "").trim();
  if (explicit && existsSync(explicit)) {
    locatedDll = explicit;
    return locatedDll;
  }

  // ② PowerShell 扫常见目录 + 注册表（一次完成，结果缓存）
  try {
    const hint = join(homedir(), "AppData", "Local", "Programs");
    const { stdout } = await runPowerShell(
      PS_LOCATE,
      { KUKU_ENGINE_HINT: process.env[ENGINE_ENV] || hint },
      90_000
    );
    locatedDll = stdout && stdout !== "NOT_FOUND" && existsSync(stdout) ? stdout : null;
  } catch {
    locatedDll = null;
  }
  if (locatedDll) logInfo("login", `已定位 KukuAI 客户端引擎：${locatedDll}`);
  return locatedDll;
}

/**
 * 调引擎构造 passport 换发用的签名参数体（带进程内缓存）。
 * 返回 "" 表示引擎不可用/调用失败（调用方回退原凭证）。
 */
async function buildAuthParam(bduss, ptoken) {
  const tail = bduss.slice(-8);
  const cached = authParamCache.get(tail);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.body;

  const dll = await locateEngineDll();
  if (!dll) return "";
  const { stdout } = await runPowerShell(
    PS_HELPER,
    { KUKU_DLL_PATH: dll, KUKU_BDUSS: bduss, KUKU_PTOKEN: ptoken },
    60_000
  );
  if (!stdout || stdout.startsWith("ERR:")) {
    logWarn("login", `KukuAI 客户端引擎调用失败（${stdout || "无输出"}）`);
    return "";
  }
  authParamCache.set(tail, { body: stdout, at: Date.now() });
  return stdout;
}

/**
 * 用 BDUSS + PTOKEN 换发「genflowpro 作用域」的 STOKEN。
 *
 * 成功返回新 STOKEN；失败返回 null（引擎缺失 / 无 PTOKEN / 被拒），
 * 调用方回退原凭证并给出可读警告——不抛异常，换发是 best-effort 自愈。
 */
export async function exchangeGenflowproStoken(bduss, ptoken) {
  if (!isWindows()) return null;
  if (!bduss || !ptoken) return null;
  const body = await buildAuthParam(bduss, ptoken);
  if (!body) return null;
  try {
    const res = await directFetch(PASSPORT_AUTH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        Referer: `${BASE_URL}/genflowpro`,
        Origin: BASE_URL,
        "User-Agent": USER_AGENT,
      },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json().catch(() => null);
    const errno = Number(json?.errno);
    if (!res.ok || errno !== 0) {
      const message = json?.errmsg || json?.message || "未知错误";
      logWarn("login", `换发 KukuAI 业务会话令牌被拒（errno=${errno}：${message}）`);
      return null;
    }
    const stoken = String(json?.stoken_list?.genflowpro || "").trim();
    if (!stoken) return null;
    return stoken;
  } catch (err) {
    logWarn("login", `换发 KukuAI 业务会话令牌失败：${err?.message || err}`);
    return null;
  }
}

/**
 * 自愈入口：给定整段 Cookie 头，若含 PTOKEN 则尝试换发并回写 STOKEN。
 * 返回 { cookie, exchanged }——exchanged=false 时 cookie 原样返回。
 */
export async function healKukuCookie(cookieHeader) {
  const bduss = bdussOf(cookieHeader);
  const ptoken = ptokenOf(cookieHeader);
  if (!bduss || !ptoken) return { cookie: cookieHeader, exchanged: false };
  const stoken = await exchangeGenflowproStoken(bduss, ptoken);
  if (!stoken) return { cookie: cookieHeader, exchanged: false };
  logInfo("login", "KukuAI 已换发 genflowpro 业务会话令牌");
  return { cookie: withCookieValue(cookieHeader, "STOKEN", stoken), exchanged: true };
}

// 导出给测试用
export const internals = { PS_HELPER, PS_LOCATE, runPowerShell };
