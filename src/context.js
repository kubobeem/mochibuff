// Context management: rough token estimation, trimming, and compaction.
// Estimation is intentionally approximate (~4 chars/token, CJK ~1.5) —
// it only drives the status bar and the auto-compact threshold.

export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if ((code >= 0x3000 && code <= 0x30ff) || (code >= 0x4e00 && code <= 0x9fff)) cjk++;
  }
  return Math.ceil(cjk / 1.5 + (text.length - cjk) / 4);
}

export function messagesTokens(messages) {
  let total = 0;
  for (const m of messages) {
    total += 4; // role/framing overhead
    if (typeof m.content === 'string') total += estimateTokens(m.content);
    for (const call of m.tool_calls || []) {
      total += estimateTokens(call.function?.name || '');
      total += estimateTokens(call.function?.arguments || '');
    }
  }
  return total;
}

// Drop oldest turns until under budget. Never splits an assistant
// tool_calls message from its tool results, and always keeps the system
// message plus the most recent user turn.
export function trimMessages(messages, budgetTokens) {
  if (messagesTokens(messages) <= budgetTokens) return messages;
  const system = messages.filter(m => m.role === 'system');
  const rest = messages.filter(m => m.role !== 'system');
  // Group into turns starting at each user message.
  const turns = [];
  for (const m of rest) {
    if (m.role === 'user' || turns.length === 0) turns.push([m]);
    else turns[turns.length - 1].push(m);
  }
  while (turns.length > 1 && messagesTokens([...system, ...turns.flat()]) > budgetTokens) {
    turns.shift();
  }
  return [...system, ...turns.flat()];
}

const SUMMARY_PROMPT = `Summarize this coding-agent conversation so work can continue
without the original. Keep: the goal, decisions made, files read/changed (paths),
commands run and their outcomes, open TODOs, and any user preferences stated.
Be terse and concrete. Do not invent anything not present below.`;

// Compact history into a single summary message. Uses the model when a
// client is available; falls back to an extractive digest (mock/offline).
export async function compactHistory(messages, client) {
  const system = messages.filter(m => m.role === 'system');
  const rest = messages.filter(m => m.role !== 'system');
  if (rest.length <= 2) return { messages, compacted: false };
  const transcript = rest.map(m => {
    if (m.role === 'tool') return `[tool result] ${String(m.content).slice(0, 500)}`;
    const calls = (m.tool_calls || []).map(c => `${c.function.name}(${c.function.arguments})`).join(' ');
    return `[${m.role}] ${m.content || ''} ${calls}`.trim();
  }).join('\n');
  let summary = null;
  if (client && !client.isMock) {
    try {
      const data = await client.chat(
        [{ role: 'user', content: `${SUMMARY_PROMPT}\n\n${transcript.slice(0, 60000)}` }],
        { tools: [] },
      );
      summary = data.choices?.[0]?.message?.content || null;
    } catch { /* fall through to extractive */ }
  }
  if (!summary) {
    const lines = transcript.split('\n').filter(l => l.startsWith('[user]') || l.startsWith('[assistant]'));
    summary = 'Earlier conversation (extractive summary):\n' + lines.slice(-20).join('\n').slice(0, 4000);
  }
  const lastUser = [...rest].reverse().find(m => m.role === 'user');
  const kept = lastUser && rest.at(-1) === lastUser ? [lastUser] : [];
  return {
    messages: [...system, { role: 'user', content: `[compacted context]\n${summary}` },
      { role: 'assistant', content: 'Understood, continuing from the summary.' }, ...kept],
    compacted: true,
    before: messagesTokens(messages),
  };
}
