// Custom slash commands: .mochibuff/commands/*.md (project) and
// ~/.config/mochibuff/commands/*.md (user). The markdown body is the prompt;
// $ARGUMENTS is replaced with whatever followed the command name.
import fs from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './config.js';

async function readDir(dir, source) {
  const out = {};
  let names = [];
  try { names = await fs.readdir(dir); } catch { return out; }
  for (const file of names.filter(n => n.endsWith('.md'))) {
    try {
      const text = await fs.readFile(path.join(dir, file), 'utf8');
      const name = file.replace(/\.md$/, '');
      const firstLine = text.split('\n').find(l => l.trim()) || '';
      out[name] = {
        name,
        description: firstLine.replace(/^#+\s*/, '').slice(0, 80),
        template: text,
        source,
      };
    } catch { /* skip */ }
  }
  return out;
}

export async function loadCustomCommands(root, env = process.env) {
  const user = await readDir(path.join(configDir(env), 'commands'), 'user');
  const project = await readDir(path.join(root, '.mochibuff', 'commands'), 'project');
  return { ...user, ...project }; // project wins on name clash
}

export function expandCommand(command, args) {
  if (command.template.includes('$ARGUMENTS')) {
    return command.template.replaceAll('$ARGUMENTS', args || '');
  }
  return args ? `${command.template.trim()}\n\n${args}` : command.template;
}
