import { openSse } from "../sse.js";
import { getDeployBuffer } from "../services/relay-service.js";

/**
 * GET /api/relays/deploy-events?deployId=（SSE 带回放，§11.2）：
 * 建连先按序补发缓冲内全部历史事件（带 id: seq），再进入实时推送；
 * 终态（result/error）发送完毕后 server 关流。
 */
export async function deployEventsHandler(params, ctx, req, res, searchParams) {
  const deployIdValue = searchParams.get("deployId");
  if (!deployIdValue) {
    res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: { code: "bad_request", message: "缺少 deployId" } }));
    return true;
  }
  const buf = getDeployBuffer(deployIdValue);
  if (!buf) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "deployId 不存在或已过期" } }));
    return true;
  }

  const sse = openSse(res);
  let closed = false;
  req.on("close", () => {
    closed = true;
  });

  let lastSeq = 0;
  // 回放：Last-Event-ID 之后续发（fetch 流式订阅器重连时附带）
  const lastEventId = Number(req.headers["last-event-id"] || 0);
  for (const event of buf.events) {
    const seq = typeof event.seq === "number" ? event.seq : null;
    if (seq != null && seq <= lastEventId) continue;
    if (event.type === "step") {
      sse.send("step", { seq: event.seq, name: event.name, status: event.status, detail: event.detail }, event.seq);
      lastSeq = event.seq;
    } else if (event.type === "result") {
      sse.send("result", { relayId: event.relayId, url: event.url });
      sse.close();
      return true;
    } else if (event.type === "error") {
      sse.send("error", { message: event.message });
      sse.close();
      return true;
    }
  }

  // 实时推送：轮询缓冲增量（进程内事件源即缓冲，200ms 足够实时）
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (closed) {
        clearInterval(timer);
        resolve();
        return;
      }
      const events = buf.events;
      for (let i = 0; i < events.length; i++) {
        const event = events[i];
        if (event.type === "step") {
          if (event.seq <= lastSeq) continue;
          sse.send("step", { seq: event.seq, name: event.name, status: event.status, detail: event.detail }, event.seq);
          lastSeq = event.seq;
        } else if (event.type === "result") {
          sse.send("result", { relayId: event.relayId, url: event.url });
          clearInterval(timer);
          sse.close();
          resolve();
          return;
        } else if (event.type === "error") {
          sse.send("error", { message: event.message });
          clearInterval(timer);
          sse.close();
          resolve();
          return;
        }
      }
    }, 200);
  });
  return true;
}
