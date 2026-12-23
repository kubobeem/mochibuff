// Sub-agents, Codebuff-style: specialist roles the main agent can delegate
// to via the `task` tool. Built-ins plus custom agents defined as markdown
// in .mochibuff/agents/*.md (frontmatter: name, description, tools).
import fs from 'node:fs/promises';
import path from 'node:path';

export const BUILTIN_AGENTS = {
  explore: {
    name: 'explore',
    description: 'Read-only codebase exploration: find files, trace code, answer where/how questions.',
    tools: ['read_file', 'list_files', 'glob', 'grep', 'search_code'],
    system: `You are an exploration sub-agent. Search the codebase with your
read-only tools and report concrete findings: file paths, key functions, how
things connect. Do not propose edits unless asked. Be terse and specific.`,
  },
  review: {
    name: 'review',
    description: 'Read-only code review: bugs, risks, missing tests in a diff or files.',
    tools: ['read_file', 'list_files', 'glob', 'grep', 'search_code', 'bash'],
    system: `You are a review sub-agent. Inspect the code or diff you are pointed
at and report real problems first (correctness, security, broken edge cases),
then minor ones. Cite file and line. If you find nothing serious, say so.
You may run read-only commands like git diff or tests via bash; never edit.`,
  },
  plan: {
    name: 'plan',
    description: 'Read-only planning: turn a task into a concrete step-by-step plan.',
    tools: ['read_file', 'list_files', 'glob', 'grep', 'search_code'],
    system: `You are a planning sub-agent. Explore just enough to ground the plan
in the actual codebase, then output numbered steps naming the files to touch
and how to verify each step. Do not edit anything.`,
  },
  general: {
    name: 'general',
    description: 'General-purpose sub-agent with the full tool set.',
    tools: null, // all tools except task (no nested delegation)
    system: `You are a general-purpose sub-agent. Complete the delegated task
end to end, verify your work, and report what you did with concrete results.`,
  },
};

function parseFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: text };
  const meta = {};
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { meta, body: match[2] };
}

export async function loadAgents(root) {
  const agents = { ...BUILTIN_AGENTS };
  const dir = path.join(root, '.mochibuff', 'agents');
  let names = [];
  try { names = await fs.readdir(dir); } catch { return agents; }
  for (const file of names.filter(n => n.endsWith('.md'))) {
    try {
      const { meta, body } = parseFrontmatter(await fs.readFile(path.join(dir, file), 'utf8'));
      const name = meta.name || file.replace(/\.md$/, '');
      agents[name] = {
        name,
        description: meta.description || `Custom agent ${name}`,
        tools: meta.tools ? meta.tools.split(',').map(s => s.trim()).filter(Boolean) : null,
        system: body.trim() || `You are the ${name} sub-agent.`,
        custom: true,
      };
    } catch { /* skip unreadable */ }
  }
  return agents;
}
