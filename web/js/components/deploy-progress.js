import { esc } from "../dom.js";
import { icon } from "../icons.js";
import { platformLogo, platformMeta } from "../ui.js";

/**
 * deploy-progress.js — 部署进度渲染（202 快照 / SSE 回放+实时 / 兜底轮询三源一致）。
 */

const STEP_LABELS = {
  "upload-script": "上传 Worker 脚本",
  "enable-subdomain": "启用 workers.dev 子域",
  "fetch-subdomain": "查询部署域名",
  "rollback-delete": "回滚删除",
  "create-deployment": "创建 Vercel 部署",
  "disable-protection": "关闭部署保护",
  "poll-ready": "等待部署就绪",
  "write-env": "写入环境变量",
  "cleanup-delete": "清理部署",
  "create-app": "创建 Deno 应用",
  "deploy-code": "部署代码",
  "poll-revision": "等待版本构建",
  "cleanup-delete-app": "清理应用",
};

const STATUS_LABELS = {
  running: ["running", "进行中"],
  done: ["done", "完成"],
  warn: ["warn", "警告"],
  failed: ["failed", "失败"],
};

function stepIcon(status) {
  if (status === "done") return icon("check", 12);
  if (status === "failed") return icon("x", 12);
  if (status === "warn") return icon("alert", 12);
  if (status === "running") return icon("clock", 12);
  return "";
}

export function renderDeploySteps(events) {
  const steps = (events || []).filter((e) => e.type === "step");
  return `<div class="stepper">${steps.map((s) => {
    const [cls, text] = STATUS_LABELS[s.status] || ["running", s.status || "进行中"];
    const label = STEP_LABELS[s.name] || s.name;
    return `<div class="step ${cls}" data-step="${esc(s.name)}">
      <span class="step-dot">${stepIcon(cls)}</span>
      <div class="step-body">
        <div class="step-name">${esc(label)}</div>
        <div class="step-status">${esc(text)}</div>
        ${s.detail ? `<div class="step-detail">${esc(s.detail)}</div>` : ""}
      </div>
    </div>`;
  }).join("")}</div>`;
}

export function renderDeployOutcome(events) {
  const result = (events || []).find((e) => e.type === "result");
  const error = (events || []).find((e) => e.type === "error");
  if (result) {
    return `<div class="deploy-outcome ok">
      <div class="deploy-outcome-title">${icon("check", 15)} 部署成功</div>
      <div class="deploy-outcome-url">${esc(result.url)}</div>
      <div class="modal-actions">
        <button type="button" class="btn btn-sm" data-copy-url="${esc(result.url)}">${icon("copy", 13)} 复制 URL</button>
        <button type="button" class="btn btn-sm btn-primary" data-open-url="${esc(result.url)}">${icon("external", 13)} 打开</button>
        <button type="button" class="btn btn-sm" data-act="close">关闭</button>
      </div>
    </div>`;
  }
  if (error) {
    return `<div class="deploy-outcome err">
      <div class="deploy-outcome-title">${icon("alert", 15)} 部署失败</div>
      <div class="deploy-outcome-msg">${esc(error.message)}</div>
      <div class="modal-actions">
        <button type="button" class="btn btn-sm" data-act="close">关闭</button>
      </div>
    </div>`;
  }
  return `<p class="muted" style="margin-top:14px;font-size:11.5px">部署进行中，请稍候…</p>`;
}

export function renderDeployModal(platform, events) {
  const meta = platformMeta(platform);
  return `
    <div class="deploy-progress-head">
      ${platformLogo(platform, 22)}
      <div>
        <div class="deploy-progress-title">${esc(meta.label)}</div>
        <div class="deploy-progress-sub">正在创建中继并登记到本地</div>
      </div>
    </div>
    <div id="deploy-progress-body">
      ${renderDeploySteps(events)}
      ${renderDeployOutcome(events)}
    </div>`;
}
