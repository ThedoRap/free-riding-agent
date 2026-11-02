import { openSse } from "../sse.js";
import { snapshotSince, latestSeq, subscribe } from "../../gateway/logbuf.js";

/**
 * GET /api/system-logs/events?since=<seq>（SSE 系统日志流）
 *
 * 系统日志页要当终端用：进入即拿到最近历史，然后持续追加。
 *   · 建连先按 seq 补发 since 之后的所有历史（带 id: <seq>）；
 *   · 再订阅 logbuf，实时推送新条目。
 *
 * 与 deploy-events 的差别：这条流**永不主动关闭**——系统日志是长期观察窗，
 * 用户不离开页面就不该断。断线重连由前端 fetch 流式订阅器负责（带
 * Last-Event-ID，服务端据此续发，不重复、不丢行）。
 */
export async function systemLogEventsHandler(params, ctx, req, res, searchParams) {
  const sinceParam = Number(searchParams.get("since") || req.headers["last-event-id"] || 0);
  const since = Number.isFinite(sinceParam) ? sinceParam : 0;

  const sse = openSse(res);
  let cursor = since;

  const sendEntry = (entry) => {
    sse.send("log", entry, entry.seq);
    cursor = entry.seq;
  };

  // 历史补发：把 since 之后的都补上，前端不必自己拼接两段
  for (const entry of snapshotSince(since)) sendEntry(entry);

  let closed = false;
  const unsubscribe = subscribe(sendEntry);
  // 心跳：反向代理/VPN 常在 60s 空闲后掐连接；注释行不触发前端 onEvent
  const heartbeat = setInterval(() => {
    if (!closed) sse.heartbeat();
  }, 25_000);
  heartbeat.unref?.();

  await new Promise((resolve) => {
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      resolve();
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
  });
  sse.close();
  return true;
}

/** GET /api/system-logs/snapshot —— 无 SSE 环境（测试/CLI）的一次性快照。 */
export async function systemLogSnapshotHandler(params, ctx, body, req, res, searchParams) {
  const limit = Math.max(1, Math.min(1000, Number(searchParams.get("limit")) || 300));
  const all = snapshotSince(0);
  return {
    ok: true,
    data: {
      logs: all.slice(-limit),
      latestSeq: latestSeq(),
      serverTime: new Date().toISOString(),
    },
  };
}
