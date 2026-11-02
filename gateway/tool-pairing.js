/**
 * 出站请求体的孤儿 tool_call↔tool 配对清理 + 结果重排 + 背靠背调用合并。
 * 语义移植 上游 internal/upstream/tool_pairing.go。
 *
 * 背景：OpenAI 兼容协议要求带 tool_calls 的 assistant 消息，其每一个 tool_call id
 * 都必须有对应的一条 role:tool 结果消息；反之 role:tool 也必须有对应的前置 tool_call。
 * 缺任一侧，上游以 HTTP 400 拒绝整个请求（CodeBuddy 文案「工具记录不完整，请新建任务」）。
 * 工具执行失败时客户端会把 tool_calls 持久化进历史却写不回结果，坏历史随后每次请求
 * 原样重放 → 每条用户消息都 400，整条会话报废。网关发出前剔除无法配对的条目让会话自愈。
 */

/** content 是否为空（缺失 / null / 空串 / 空数组）。空数组也算空：有客户端把
 * "没有正文" 发成 `content: []`，按非空处理会漏合并背靠背的 assistant(tool_calls)。 */
function emptyContent(value) {
  if (value == null) return true;
  if (typeof value === "string") return value === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** assistant.tool_calls[] 单项的 function.name 是否为空白。function/name 缺失判假——
 * 历史报文里存在不带 function 的占位条目，上游不因此拒参，不扩大打击面。 */
function toolCallNameEmpty(tc) {
  const fn = tc?.function;
  if (!fn || typeof fn !== "object") return false;
  if (typeof fn.name !== "string") return false;
  return fn.name.trim() === "";
}

function mergeReasoningContent(dst, src) {
  const rc = typeof src?.reasoning_content === "string" ? src.reasoning_content : "";
  if (!rc) return;
  if (typeof dst.reasoning_content === "string" && dst.reasoning_content) {
    dst.reasoning_content = `${dst.reasoning_content}\n${rc}`;
  } else {
    dst.reasoning_content = rc;
  }
}

/**
 * 把背靠背的 assistant.tool_calls 消息合成一条（tool_calls 依原序拼接）。
 * 部分 agent 客户端回放历史时把同一批并行工具调用拆成多条紧邻的独立 assistant 消息，
 * 上游要求「声明 tool_calls 的 assistant 之后必须紧跟它自己的结果」——紧随的若是另一条
 * 带 tool_calls 的 assistant 即判配对断裂，整条会话报废。
 * 合并条件从严：两条相邻、后一条 content 为空、前一条本身带 tool_calls。
 * 形态二（反向）：纯正文 assistant 紧跟带 tool_calls 无正文的 assistant，正文折进前一条。
 */
export function mergeAdjacentToolCalls(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return messages;
  const out = [];
  let changed = false;
  for (const m of messages) {
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      out.push(m);
      continue;
    }
    if (m.role === "assistant" && out.length > 0) {
      const prev = out[out.length - 1];
      if (prev && typeof prev === "object" && !Array.isArray(prev) && prev.role === "assistant") {
        const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : null;
        // 形态一：本条带 tool_calls 且无正文 → 并入上一条同为 assistant 且带 tool_calls 的消息
        if (tcs && tcs.length > 0 && emptyContent(m.content) && Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0) {
          prev.tool_calls = [...prev.tool_calls, ...tcs];
          mergeReasoningContent(prev, m);
          changed = true;
          continue;
        }
        // 形态二（反向）：本条是纯字符串正文、无 tool_calls，上一条带 tool_calls 但无正文
        // → 正文折进上一条，合成 assistant(正文 + tool_calls)。
        if (!("tool_calls" in m) && typeof m.content === "string" && m.content !== "" &&
            Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0 && emptyContent(prev.content)) {
          prev.content = m.content;
          mergeReasoningContent(prev, m);
          changed = true;
          continue;
        }
      }
    }
    out.push(m);
  }
  return changed ? out : messages;
}

/**
 * 把插在 assistant.tool_calls 与其 tool 结果之间的非 tool 消息挪到整组之后，
 * 保证同一批 tool_call 的结果在 wire 上连续。中间插任何消息都算配对断裂。
 * 只调顺序、不改内容；下一组 assistant(tool_calls) 是新组头，绝不当插入物吞掉。
 */
export function repackToolResultBlocks(messages) {
  if (!Array.isArray(messages) || messages.length < 3) return messages;
  const out = [];
  let changed = false;
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (!m || typeof m !== "object" || Array.isArray(m) || m.role !== "assistant" ||
        !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) {
      out.push(m);
      i++;
      continue;
    }
    const want = new Set();
    for (const tci of m.tool_calls) {
      const id = tci && typeof tci === "object" ? tci.id : null;
      if (typeof id === "string" && id) want.add(id);
    }
    out.push(m);
    i++;
    const results = [];
    const between = [];
    let sawNonTool = false;
    while (i < messages.length) {
      const mm = messages[i];
      if (!mm || typeof mm !== "object" || Array.isArray(mm)) break;
      if (mm.role === "tool") {
        const id = typeof mm.tool_call_id === "string" ? mm.tool_call_id : "";
        if (!want.has(id)) break;
        results.push(mm);
        if (sawNonTool) changed = true;
        i++;
        continue;
      }
      // 下一组 assistant.tool_calls 是新组头，必须 break 交还外层循环
      if (mm.role === "assistant" && Array.isArray(mm.tool_calls) && mm.tool_calls.length > 0) break;
      // 结果之前的非 tool 消息（如先行 user 文本）也挪到整组之后——
      // 直接放弃会把 assistant(tool_calls) 留在紧邻 user 文本的位置，
      // 严格上游（CodeBuddy 11148）照样判配对断裂。
      between.push(mm);
      sawNonTool = true;
      i++;
    }
    out.push(...results, ...between);
  }
  return changed ? out : messages;
}

/**
 * 剔除无法配对的 tool_call 与 tool 结果（两侧共用同一份 keepCalls 按 id 对称裁剪，
 * 任何输入都不会产生半截配对）。function.name 为空白的调用一律不保留——上游对这类
 * 条目带不带配对结果都会拒参。无任何工具流量时原样返回。
 */
export function cleanupOrphanToolCalls(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const callIDs = new Set();
  const resultIDs = new Set();
  const nameBadIDs = new Set();
  let hasTraffic = false;
  for (const m of messages) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    if (m.role === "tool") {
      if (typeof m.tool_call_id === "string" && m.tool_call_id) {
        resultIDs.add(m.tool_call_id);
        hasTraffic = true;
      }
    } else if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tci of m.tool_calls) {
        if (!tci || typeof tci !== "object") continue;
        if (typeof tci.id === "string" && tci.id) {
          callIDs.add(tci.id);
          if (toolCallNameEmpty(tci)) nameBadIDs.add(tci.id);
          hasTraffic = true;
        }
      }
    }
  }
  if (!hasTraffic) return messages;
  const keepCalls = new Set();
  for (const id of callIDs) {
    if (nameBadIDs.has(id)) continue;
    if (resultIDs.has(id)) keepCalls.add(id);
  }
  let changed = false;
  // 1) assistant.tool_calls：按 keepCalls 对称裁剪——只留有结果的调用，过滤后为空则删键
  for (const m of messages) {
    if (!m || typeof m !== "object" || Array.isArray(m) || m.role !== "assistant") continue;
    if (!Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    const keptCalls = m.tool_calls.filter((tci) => {
      const id = tci && typeof tci === "object" ? tci.id : undefined;
      return typeof id === "string" && keepCalls.has(id);
    });
    if (keptCalls.length === m.tool_calls.length) continue; // 整批齐全：零改动
    changed = true;
    if (keptCalls.length === 0) delete m.tool_calls;
    else m.tool_calls = keptCalls;
  }
  // 2) role:tool 结果：只有对应 tool_call 被保留才保留；孤儿结果整条删除
  const kept = [];
  for (const m of messages) {
    if (m && typeof m === "object" && !Array.isArray(m) && m.role === "tool") {
      const id = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
      if (!keepCalls.has(id)) {
        changed = true;
        continue;
      }
    }
    kept.push(m);
  }
  return changed ? kept : messages;
}

/**
 * tool 配对三步入口：先合并再重排再清理。返回新 bodyBuffer。
 * 顺序不能换：mergeAdjacentToolCalls 必须最先跑，先合并再 repack，
 * repack 才看得到完整的一批调用；cleanup 最后删孤儿。
 */
export function sanitizeToolPairing(bodyBuffer) {
  try {
    const obj = JSON.parse(bodyBuffer.toString("utf8"));
    if (!Array.isArray(obj?.messages)) return bodyBuffer;
    obj.messages = cleanupOrphanToolCalls(
      repackToolResultBlocks(mergeAdjacentToolCalls(obj.messages))
    );
    return Buffer.from(JSON.stringify(obj), "utf8");
  } catch {
    return bodyBuffer; // 非法 JSON 交给后续既有错误路径
  }
}
