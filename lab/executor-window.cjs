'use strict';

// Only shorten the outgoing executor payload. The original trajectory, signature
// positions and planner's checkpoint are owned by the host and must remain intact.
const { digest } = require('./prefix-shape.cjs');
const { toolAttachmentKind, unpairedToolOutputOffset } = require('./provider-wire.cjs');

const MAX_WINDOWS = 100;
const NOTICE = Object.freeze({ role: 'user', content: '[Earlier execution history was shortened locally. Verify missing details before acting.]' });
const TRUNCATED = '\n[Large tool output shortened for execution. Read the relevant section again if needed.]\n';

// Estimate the fields actually sent over the wire, including tool schemas. For
// subsequent requests a matching prefix has a better count from the provider.
function estimate(value) {
  const text = JSON.stringify(value);
  const bytes = Buffer.byteLength(text);
  return Math.ceil(bytes / 3 + (bytes - text.length) / 5);
}

function itemTokens(item) {
  if (!Array.isArray(item.content)) return 6 + estimate(item);
  let tokens = 6 + estimate({ ...item, content: undefined });
  for (const part of item.content) {
    tokens += part.type === 'input_image' || part.type === 'image_url' ? 2048 : estimate(part);
  }
  return tokens;
}

function total(items) {
  return items.reduce((sum, item) => sum + itemTokens(item), 0);
}

function windowDigest(tools, items) {
  return digest(tools, items, items.map(toolAttachmentKind));
}

// Chat Completions stores a batch in one assistant message. Responses can put
// reasoning, messages and parallel calls before the corresponding outputs.
function exchanges(items, updates) {
  const groups = [];
  let start = 0, pending = 0, tokens = 0, handoff = false;
  for (const [index, item] of items.entries()) {
    tokens += itemTokens(item);
    if (item.type === 'function_call') pending++;
    if (item.tool_calls) pending += item.tool_calls.length;
    if (item.type === 'function_call_output' || item.role === 'tool') pending--;
    if (item.name === 'exit_plan_mode' || item.tool_calls?.some(call => call.function.name === 'exit_plan_mode')) {
      handoff = true;
    }
    const next = items[index + 1];
    const followsTool = item.role === 'assistant' || item.role === 'tool' || item.type === 'function_call_output';
    const nextAttachment = toolAttachmentKind(next) && (followsTool || unpairedToolOutputOffset(next) === undefined);
    if (pending || item.type === 'reasoning' || item.type === 'message' || nextAttachment) continue;
    const instruction = item.role === 'system' || item.role === 'developer' || updates.has(item.content);
    const user = !instruction && item.role === 'user' && toolAttachmentKind(item) !== 'tool';
    groups.push({ start, end: index + 1, tokens, handoff, instruction, user });
    start = index + 1;
    tokens = 0;
    handoff = false;
  }
  if (start !== items.length) throw new Error('执行模型的工具调用与结果不完整，请重新发送。');
  return groups;
}

function oversized() {
  return new Error('编排执行上下文不足以容纳系统指令、工具和当前任务。请调大“编排执行”上限或减小本轮输入。');
}

function toolOutputField(item) {
  if (item.type === 'function_call_output') return 'output';
  if (item.role === 'tool' || unpairedToolOutputOffset(item) !== undefined) return 'content';
}

function excerpt(item, size) {
  const field = toolOutputField(item);
  const offset = unpairedToolOutputOffset(item) ?? 0;
  const prefix = item[field].slice(0, offset);
  const text = item[field].slice(offset);
  return { ...item, [field]: prefix + text.slice(0, size) + TRUNCATED + text.slice(-size) };
}

// Only shorten tool output if a required exchange would otherwise fail. Never
// cut a user's message, function arguments, call IDs, or a signed reasoning item.
function fitRequired(items, required, room) {
  const excerpts = new Map();
  for (const group of required) room -= group.tokens;
  if (room >= 0) return { room, excerpts };
  for (const { start, end } of required) {
    for (let i = start; i < end; i++) {
      const item = items[i];
      const field = toolOutputField(item);
      const value = field && item[field];
      if (typeof value !== 'string') continue;
      const length = value.length - (unpairedToolOutputOffset(item) ?? 0);
      if (length < 1024) continue;
      const before = itemTokens(item);
      let size = Math.floor(length / 4);
      while (size > 256 && before - itemTokens(excerpt(item, size)) < -room) size = Math.floor(size / 2);
      room += before - itemTokens(excerpt(item, size));
      excerpts.set(i, size);
      if (room >= 0) return { room, excerpts };
    }
  }
  throw oversized();
}

// Pin instructions, the current assignment and the latest exchange. Then keep
// older user turns and a contiguous recent tail, with room for more tool calls.
function select(items, updates, budget) {
  const groups = exchanges(items, updates);
  const keep = new Set(groups.filter(group => group.instruction));
  const latest = groups.findLast(group => !group.instruction);
  const task = groups.findLast(group => group.user);
  const handoff = groups.findLast(group => group.handoff);
  if (latest) keep.add(latest);
  if (task) keep.add(task);
  if (handoff) keep.add(handoff);
  let { room, excerpts } = fitRequired(items, keep, budget - itemTokens(NOTICE));
  let userRoom = Math.floor(room / 4);
  for (const group of groups) {
    if (!group.user || keep.has(group) || group.tokens > userRoom) continue;
    keep.add(group);
    userRoom -= group.tokens;
    room -= group.tokens;
  }
  let remaining = Math.floor(room * 0.72);
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i];
    if (keep.has(group)) continue;
    if (group.tokens > remaining) break;
    keep.add(group);
    remaining -= group.tokens;
  }
  const ranges = [];
  for (const group of groups) {
    if (!keep.has(group)) continue;
    const last = ranges.at(-1);
    if (last && last.end === group.start) last.end = group.end;
    else ranges.push({ start: group.start, end: group.end });
  }
  return { ranges, excerpts };
}

function project(items, { ranges, excerpts }) {
  const result = [];
  let previous = 0, notified = false;
  for (const { start, end } of ranges) {
    if (start > previous && !notified) {
      result.push(NOTICE);
      notified = true;
    }
    for (let i = start; i < end; i++) {
      const size = excerpts.get(i);
      result.push(size ? excerpt(items[i], size) : items[i]);
    }
    previous = end;
  }
  for (let i = previous; i < items.length; i++) result.push(items[i]);
  return result;
}

function fit(items, toolTokens, limit, previous, updates) {
  let window = previous?.window;
  let input = window ? project(items, window) : items;
  // A per-turn restriction can grow without changing any historical item.
  // Keep the measured prefix and charge extra space for a larger policy.
  const extraTools = previous ? Math.max(0, toolTokens - previous.toolTokens) : 0;
  let tokens = previous?.reported
    ? previous.reported + extraTools + total(items.slice(previous.length))
    : toolTokens + total(input);
  if (tokens > limit) {
    // If the provider counted more than our local estimate, shrink conservatively
    // using that measurement. Never restore an oversized earlier prefix on retry.
    const scale = Math.max(1, tokens / (toolTokens + total(input)));
    window = select(items, updates, Math.floor(limit / scale) - toolTokens);
    input = project(items, window);
    tokens = Math.ceil((toolTokens + total(input)) * scale);
    if (tokens > limit || (!window.excerpts.size && window.ranges.length === 1 && window.ranges[0].start === 0)) {
      throw oversized();
    }
  }
  return { input, tokens, window };
}

class ExecutorWindows {
  constructor() {
    this.sessions = new Map();
  }

  // Remember indices and a prefix fingerprint, never messages. An edit, native
  // checkpoint, account switch or fork cannot reuse a stale cut or usage report.
  bind({ session, model, limit, historyUpdates, result }) {
    const key = session && digest(session, model, limit);
    const updates = new Set(historyUpdates?.map(update => update.text));
    let current;
    return {
      apply: payload => {
        const field = payload.input ? 'input' : 'messages';
        const items = payload[field];
        if (!items.length) return payload;
        // Keep the window tied to tool definitions and input, not to this
        // turn's choice of which tools can be called. Forward the choice as is.
        const toolTokens = estimate([payload.tools, payload.tool_choice]);
        const previous = key && this.sessions.get(key);
        const matches = previous && items.length >= previous.length &&
          windowDigest(payload.tools, items.slice(0, previous.length)) === previous.hash;
        const { input, tokens, window } = fit(items, toolTokens, limit, matches ? previous : undefined, updates);
        result.executorWindow = { limit, estimatedTokens: tokens, originalItems: items.length,
          sentItems: input.length, shortened: Boolean(window) };
        if (key) {
          current = { hash: windowDigest(payload.tools, items), length: items.length, toolTokens, window };
          this.sessions.delete(key);
          this.sessions.set(key, current);
          if (this.sessions.size > MAX_WINDOWS) this.sessions.delete(this.sessions.keys().next().value);
        }
        return input === items ? payload : { ...payload, [field]: input };
      },
      report(usage) {
        if (current && usage.promptTokenCount > 0) current.reported = usage.promptTokenCount;
      },
    };
  }
}

module.exports = { ExecutorWindows };
