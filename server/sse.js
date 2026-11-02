/**
 * SSE 帮助器（console-frontend-design §2）：写头 / 心跳 / 单连接推送。
 */

export function openSse(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(": connected\n\n");
  return {
    /** 发送事件：sseWrite(res, "step", { ...data }, id?) */
    send(eventName, data, id) {
      let text = "";
      if (id !== undefined) text += `id: ${id}\n`;
      text += `event: ${eventName}\n`;
      text += `data: ${JSON.stringify(data)}\n\n`;
      res.write(text);
    },
    heartbeat() {
      res.write(": hb\n\n");
    },
    close() {
      try {
        res.end();
      } catch {
        // 已断开
      }
    },
  };
}
