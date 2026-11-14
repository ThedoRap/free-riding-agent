import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join, resolve as pathResolve, sep } from "node:path";

/**
 * 本地沙箱执行端(任务工具通道)——工作模式任务的工具调用在本地执行并回报。
 *
 * 安全边界(对齐 2951461586/Doubao2API agent.Sandbox 三条铁律):
 *   ① 路径必须落在 workspace 根内(拒绝绝对路径、盘符、.. 逃逸);
 *   ② 命令执行默认关闭(生成文档/表格只需 write_file/read_file/list_dir);
 *   ③ 读写有字节上限,防内存/磁盘打爆。
 */

const TOOL_MAX_BYTES = 1 * 1024 * 1024; // 单次读写 1 MiB

function resolveInRoot(root, p) {
  const raw = String(p ?? "").trim();
  if (!raw) throw new Error("路径为空");
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("\\\\")) throw new Error(`拒绝绝对路径: ${raw.slice(0, 60)}`);
  const abs = pathResolve(join(root, raw));
  const normRoot = pathResolve(root);
  if (abs !== normRoot && !abs.startsWith(normRoot + sep)) throw new Error(`路径超出工作区: ${raw.slice(0, 60)}`);
  return abs;
}

function relTo(root, abs) {
  const normRoot = pathResolve(root);
  return abs.startsWith(normRoot + sep) ? abs.slice(normRoot.length + 1).split(sep).join("/") : ".";
}

const strArg = (v) => (v === undefined || v === null ? "" : typeof v === "string" ? v : String(v));

/**
 * 执行一次工具调用。返回结果对象(总是含 ok 字段;失败时含 error)。
 * 支持 write_file/create_file、read_file、list_dir/list_files;
 * run_command 默认拒绝(沙箱不执行不可信命令)。
 */
export async function execSandboxTool(root, tool, input = {}) {
  const name = String(tool || "").trim().toLowerCase();
  try {
    switch (name) {
      case "write_file":
      case "create_file": {
        const abs = resolveInRoot(root, input.path);
        const content = strArg(input.content ?? input.text ?? "");
        if (Buffer.byteLength(content, "utf8") > TOOL_MAX_BYTES) throw new Error(`内容超过上限 ${TOOL_MAX_BYTES} 字节`);
        await mkdir(abs.slice(0, Math.max(abs.lastIndexOf(sep), abs.lastIndexOf("/"))), { recursive: true }).catch(() => {});
        await writeFile(abs, content, "utf8");
        return { ok: true, path: relTo(root, abs), bytes: Buffer.byteLength(content, "utf8"), message: "文件已写入" };
      }
      case "read_file": {
        const abs = resolveInRoot(root, input.path);
        const raw = await readFile(abs, "utf8");
        if (Buffer.byteLength(raw, "utf8") > TOOL_MAX_BYTES) throw new Error("文件超过上限 1 MiB");
        return { ok: true, path: relTo(root, abs), content: raw, bytes: Buffer.byteLength(raw, "utf8") };
      }
      case "list_dir":
      case "list_files": {
        const abs = resolveInRoot(root, input.path ?? ".");
        const entries = await readdir(abs, { withFileTypes: true });
        return {
          ok: true,
          path: relTo(root, abs),
          entries: entries.map((e) => ({ name: e.name, dir: e.isDirectory(), bytes: e.isFile() ? e.size : undefined })),
        };
      }
      case "run_command":
      case "execute_command":
        return { ok: false, error: "沙箱不允许执行命令(安全边界);请用 write_file 输出内容" };
      default:
        return { ok: false, error: `不支持的工具: ${name || "(空)"}` };
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err).slice(0, 200) };
  }
}
