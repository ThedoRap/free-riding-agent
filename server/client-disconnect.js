/**
 * 客户端提前断开识别。
 *
 * Node 在请求体上传中断、响应 socket 被对端关闭、或流式传输期间取消时，
 * 常抛 `Error: aborted` / `ERR_STREAM_PREMATURE_CLOSE`。这不是服务端内部错误，
 * 不应记成 500「请求处理异常」，也不应再尝试写响应。
 */
export function isClientDisconnect(error, req = null, res = null) {
  const message = String(error?.message || error || "");
  if (/^aborted$/i.test(message)) return true;
  if (error?.code === "ERR_STREAM_PREMATURE_CLOSE") return true;
  if (req?.aborted === true || req?.destroyed === true) return true;
  if (res?.destroyed === true && res?.writableFinished !== true) return true;
  return false;
}

/** 客户端已经走了：不要再 writeHead/end 一个 500。 */
export function closeWithoutResponse(res) {
  if (!res || res.headersSent || res.writableEnded) return false;
  try {
    if (typeof res.destroy === "function" && !res.destroyed) res.destroy();
    else res.end();
    return true;
  } catch {
    return false;
  }
}
