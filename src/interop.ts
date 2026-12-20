// Protocol adapters for harnesses that do not speak chat-completions.
//
//   * OpenAI Responses API (/v1/responses): Codex CLI and newer SDKs send
//     `function_call` / `function_call_output` items instead of `tool_calls`.
//   * Anthropic Messages API (/v1/messages): `tool_use` / `tool_result` blocks.
//
// Both translate *into* the internal chat shape and back out again, so the
// deterministic core never learns about protocol dialects.

import { randomUUID } from 'node:crypto';
import type { Decision, Opts } from './types.js';

const rid = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, '')}`;

/** Flatten any of the three providers' content shapes into plain text. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') {
      const c = content as Record<string, unknown>;
      return String(c.text ?? c.content ?? '');
    }
    return '';
  }
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      const p = part as Record<string, unknown>;
      return String(p.text ?? p.content ?? p.output_text ?? '');
    })
    .filter(Boolean)
    .join('\n');
}

/* ------------------------------ OpenAI Responses --------------------------- */

function responsesTools(tools: unknown): any[] {
  return (Array.isArray(tools) ? tools : [])
    .filter((t: any) => t && (t.type === 'function' || t.name))
    .filter((t: any) => !t.type || t.type === 'function')
    .map((t: any) => ({
      type: 'function',
      function: {
        name: t.name || t.function?.name,
        description: t.description ?? t.function?.description,
        parameters: t.parameters || t.function?.parameters || { type: 'object', properties: {} },
      },
    }))
    .filter((t) => t.function.name);
}

export function responsesToolChoice(choice: unknown): unknown {
  if (!choice || typeof choice === 'string') return choice;
  const c = choice as Record<string, any>;
  if (c.type === 'function') {
    return { type: 'function', function: { name: c.name || c.function?.name } };
  }
  if (c.type === 'allowed_tools' || c.type === 'auto') return 'auto';
  if (c.type === 'none') return 'none';
  if (c.type === 'required') return 'required';
  return undefined;
}

/** Responses request -> chat-completions request. */
export function responsesToChat(body: Record<string, any> = {}) {
  const messages: any[] = [];
  if (body.instructions) messages.push({ role: 'system', content: String(body.instructions) });

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (typeof item === 'string') { messages.push({ role: 'user', content: item }); continue; }
      if (item.type === 'function_call') {
        const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [{ id: item.call_id || item.id, type: 'function', function: { name: item.name, arguments: args } }],
        });
        continue;
      }
      if (item.type === 'function_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: item.call_id || item.id,
          content: typeof item.output === 'string' ? item.output : contentText(item.output) || JSON.stringify(item.output ?? ''),
          ...(item.is_error ? { is_error: true } : {}),
        });
        continue;
      }
      if (item.type === 'reasoning') continue;
      if (item.role || item.type === 'message') {
        messages.push({ role: item.role || 'user', content: contentText(item.content) });
      }
    }
  }

  return {
    model: body.model,
    messages,
    tools: responsesTools(body.tools),
    tool_choice: responsesToolChoice(body.tool_choice),
    parallel_tool_calls: body.parallel_tool_calls,
    stream: body.stream,
    stream_options: body.stream ? { include_usage: Boolean(body.stream_options?.include_usage) } : undefined,
  };
}

/** Internal result -> Responses API response object. */
export function chatToResponses(result: Decision, body: Record<string, any> = {}, cfg: Opts = {}): Record<string, any> {
  const created = Math.floor(Date.now() / 1000);
  const model = body.model || cfg.modelId || 'symbolic-edit';
  const output: any[] = [];
  // A reasoning item comes before the answer: it is the summary of how the
  // engine got there, which is the shape a Responses client renders as thinking.
  const thinking = typeof result.thinking === 'string' ? result.thinking : '';
  if (thinking) {
    output.push({
      type: 'reasoning',
      id: rid('rs'),
      status: 'completed',
      summary: [{ type: 'summary_text', text: thinking }],
    });
  }
  if (result.mode === 'tools') {
    for (const tc of result.toolCalls) {
      output.push({
        type: 'function_call',
        id: rid('fc'),
        call_id: tc.id,
        name: tc.name,
        arguments: JSON.stringify(tc.args),
        status: 'completed',
      });
    }
  } else {
    output.push({
      type: 'message',
      id: rid('msg'),
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: result.text, annotations: [] }],
    });
  }

  return {
    id: rid('resp'),
    object: 'response',
    created_at: created,
    status: 'completed',
    error: null,
    incomplete_details: null,
    instructions: body.instructions ?? null,
    max_output_tokens: body.max_output_tokens ?? null,
    model,
    output,
    output_text: result.mode === 'tools' ? '' : result.text,
    parallel_tool_calls: body.parallel_tool_calls ?? true,
    previous_response_id: body.previous_response_id ?? null,
    reasoning: { effort: result.meta.variant ?? null, summary: thinking ? 'auto' : null },
    store: body.store ?? true,
    temperature: body.temperature ?? 1,
    text: { format: { type: 'text' } },
    tool_choice: body.tool_choice ?? 'auto',
    tools: body.tools ?? [],
    top_p: body.top_p ?? 1,
    truncation: body.truncation ?? 'disabled',
    usage: {
      input_tokens: result.meta.inTokens,
      input_tokens_details: { cached_tokens: Number(result.meta.cachedTokens) || 0 },
      output_tokens: result.meta.outTokens + (Number(result.meta.thinkingTokens) || 0),
      output_tokens_details: { reasoning_tokens: Number(result.meta.thinkingTokens) || 0 },
      total_tokens: result.meta.inTokens + result.meta.outTokens + (Number(result.meta.thinkingTokens) || 0),
    },
    user: body.user ?? null,
    metadata: body.metadata ?? {},
  };
}

/** Named SSE events for a streaming Responses call. */
export function responsesSseFrames(response: Record<string, any>) {
  const frames: any[] = [
    ['response.created', { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }],
  ];
  response.output.forEach((item: any, index: number) => {
    frames.push(['response.output_item.added', { type: 'response.output_item.added', output_index: index, item }]);
    if (item.type === 'reasoning') {
      const text = String(item.summary?.[0]?.text ?? '');
      frames.push(['response.reasoning_summary_text.delta', {
        type: 'response.reasoning_summary_text.delta',
        item_id: item.id,
        output_index: index,
        summary_index: 0,
        delta: text,
      }]);
      frames.push(['response.reasoning_summary_text.done', {
        type: 'response.reasoning_summary_text.done',
        item_id: item.id,
        output_index: index,
        summary_index: 0,
        text,
      }]);
    }
    frames.push(['response.output_item.done', { type: 'response.output_item.done', output_index: index, item }]);
  });
  frames.push(['response.completed', { type: 'response.completed', response }]);
  return frames;
}

/* ------------------------------- Anthropic Messages ------------------------ */

/** Anthropic request -> chat-completions request. */
export function anthropicToChat(body: Record<string, any> = {}) {
  const messages: any[] = [];
  if (body.system) {
    const sys = typeof body.system === 'string' ? body.system : contentText(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }

  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!m) continue;
    if (typeof m.content === 'string') {
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];
    const texts = [];
    const toolCalls = [];
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'text') {
        texts.push(String(b.text ?? ''));
      } else if (b.type === 'tool_use') {
        toolCalls.push({
          id: b.id,
          type: 'function',
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        });
      } else if (b.type === 'tool_result') {
        const out = typeof b.content === 'string' ? b.content : contentText(b.content);
        messages.push({
          role: 'tool',
          tool_call_id: b.tool_use_id,
          content: out,
          ...(b.is_error ? { is_error: true } : {}),
        });
      }
    }
    if (m.role === 'assistant') {
      const msg: Record<string, any> = { role: 'assistant', content: texts.length ? texts.join('\n') : null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else if (texts.length) {
      messages.push({ role: 'user', content: texts.join('\n') });
    }
  }

  const tools = (Array.isArray(body.tools) ? body.tools : [])
    .filter((t) => t && t.name)
    .map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema || t.parameters || {} },
    }));

  let toolChoice = body.tool_choice;
  if (toolChoice && typeof toolChoice === 'object') {
    if (toolChoice.type === 'any') toolChoice = 'required';
    else if (toolChoice.type === 'tool') toolChoice = { type: 'function', function: { name: toolChoice.name } };
    else toolChoice = toolChoice.type;
  }

  return {
    model: body.model,
    messages,
    tools,
    tool_choice: toolChoice,
    max_tokens: body.max_tokens,
    stream: body.stream,
  };
}

/** Internal result -> Anthropic message object. */
export function chatToAnthropic(result: Decision, body: Record<string, any> = {}, cfg: Opts = {}): Record<string, any> {
  const model = body.model || cfg.modelId || 'symbolic-edit';
  const content: any[] = [];
  // Anthropic puts reasoning in its own content block before the answer. The
  // block carries no signature: this is not a signed extended-thinking turn, and
  // inventing one would be a lie about provenance.
  const thinking = typeof result.thinking === 'string' ? result.thinking : '';
  if (thinking) content.push({ type: 'thinking', thinking });
  if (result.mode === 'tools') {
    content.push(...result.toolCalls.map((tc) => ({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args })));
  } else {
    content.push({ type: 'text', text: result.text });
  }
  return {
    id: rid('msg'),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: result.mode === 'tools' ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      // Anthropic excludes cache reads from input_tokens and reports them in
      // cache_read_input_tokens, so the sum stays equal to our prompt count.
      input_tokens: Math.max(0, result.meta.inTokens - (Number(result.meta.cachedTokens) || 0)),
      output_tokens: result.meta.outTokens,
      cache_read_input_tokens: Number(result.meta.cachedTokens) || 0,
    },
  };
}

/** Anthropic SSE events for one completed message. */
export function anthropicSseFrames(message: Record<string, any>) {
  const frames: any[] = [];
  frames.push(['message_start', {
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } },
  }]);
  message.content.forEach((block: any, index: number) => {
    if (block.type === 'thinking') {
      frames.push(['content_block_start', {
        type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' },
      }]);
      frames.push(['content_block_delta', {
        type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking },
      }]);
    } else if (block.type === 'text') {
      frames.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }]);
      frames.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } }]);
    } else {
      frames.push(['content_block_start', { type: 'content_block_start', index, content_block: block }]);
    }
    frames.push(['content_block_stop', { type: 'content_block_stop', index }]);
  });
  frames.push(['message_delta', {
    type: 'message_delta',
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: message.usage.output_tokens },
  }]);
  frames.push(['message_stop', { type: 'message_stop' }]);
  return frames;
}
