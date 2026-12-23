// Skills, Hermes style: reusable procedures as SKILL.md files.
//   ~/.config/mochibuff/workspace/skills/<name>/SKILL.md   (agent-owned)
//   .mochibuff/skills/<name>/SKILL.md                      (project)
// Frontmatter: name, description. The index (name + description) is
// injected into the system prompt; the body is loaded on demand with
// the skill_read tool, so 100 skills cost ~100 lines of context.
// The agent can save new skills itself (skill_save / /learn) — that is
// the self-improvement loop: do a task once, keep the procedure.
import fs from 'node:fs/promises';
import path from 'node:path';
import { workspaceDir } from './memory.js';

export const userSkillsDir = (env = process.env) => path.join(workspaceDir(env), 'skills');
export const projectSkillsDir = root => path.join(root, '.mochibuff', 'skills');

export function parseSkill(text, fallbackName) {
  let name = fallbackName, description = '', body = text;
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (fm) {
    body = fm[2];
    for (const line of fm[1].split('\n')) {
      const m = line.match(/^(\w+):\s*(.*)$/);
      if (m?.[1] === 'name') name = m[2].trim();
      if (m?.[1] === 'description') description = m[2].trim();
    }
  }
  if (!description) {
    description = body.split('\n').find(l => l.trim() && !l.startsWith('#'))?.trim().slice(0, 120) || '';
  }
  return { name, description, body: body.trim() };
}

async function loadFrom(dir, source) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      const text = await fs.readFile(path.join(dir, e.name, 'SKILL.md'), 'utf8');
      out.push({ ...parseSkill(text, e.name), dir: path.join(dir, e.name), source });
    } catch { /* no SKILL.md, not a skill */ }
  }
  return out;
}

// Project skills shadow user skills with the same name.
export async function loadSkills(root = process.cwd(), env = process.env) {
  const byName = new Map();
  for (const s of await loadFrom(userSkillsDir(env), 'user')) byName.set(s.name, s);
  for (const s of await loadFrom(projectSkillsDir(root), 'project')) byName.set(s.name, s);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function skillIndex(skills) {
  if (!skills.length) return '';
  const lines = skills.map(s => `- ${s.name}: ${s.description}`);
  return `# Skills\nReusable procedures you have saved. When one matches the task, ` +
    `load it with skill_read before starting. After solving something ` +
    `non-obvious, save the procedure with skill_save.\n${lines.join('\n')}`;
}

// Keyword match for /skills <query> and tests. Name hits weigh more.
export function matchSkills(skills, query) {
  const terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  return skills
    .map(s => {
      const name = s.name.toLowerCase(), desc = s.description.toLowerCase(), body = s.body.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (name.includes(t)) score += 3;
        if (desc.includes(t)) score += 2;
        if (body.includes(t)) score += 1;
      }
      return { skill: s, score };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(x => x.skill);
}

const slug = name => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'skill';

export async function saveSkill({ name, description = '', body }, env = process.env) {
  const dir = path.join(userSkillsDir(env), slug(name));
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  const text = `---\nname: ${slug(name)}\ndescription: ${description.replace(/\n/g, ' ')}\n---\n\n${String(body).trim()}\n`;
  await fs.writeFile(file, text);
  return file;
}
