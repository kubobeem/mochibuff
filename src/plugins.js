// Plugins and skill hub.
// Plugins: plain JS modules in ~/.config/mochibuff/plugins/*.js or
// .mochibuff/plugins/*.js, default-exporting:
//   { name, description,
//     tools: [{ name, description, parameters, mutating?, run(args, ctx) }],
//     commands: { slashName: async (argText, ctx) => 'output' } }
// Plugin tools appear to the model as plugin__<plugin>__<tool> and go
// through the same permission gate as MCP tools when mutating.
//
// Skill hub: install skills from a git URL into the workspace skills/
// dir. The source (URL + commit) is recorded in .source.json next to
// each skill so provenance is always checkable. Before installing,
// skill files are scanned for the known malicious-skill patterns
// (install-time script execution instructions, doctor.mjs, surge.sh
// hosts, curl|sh, encoded payloads); suspicious skills are refused
// unless the user explicitly passes --yes after seeing the findings.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configDir } from './config.js';
import { userSkillsDir, parseSkill } from './skills.js';

const execFileAsync = promisify(execFile);

export const userPluginsDir = (env = process.env) => path.join(configDir(env), 'plugins');
export const projectPluginsDir = root => path.join(root, '.mochibuff', 'plugins');

export async function loadPlugins(root = process.cwd(), env = process.env) {
  const plugins = [];
  const errors = [];
  for (const [dir, source] of [[userPluginsDir(env), 'user'], [projectPluginsDir(root), 'project']]) {
    const names = (await fs.readdir(dir).catch(() => []))
      .filter(n => /\.(js|mjs)$/.test(n)).sort();
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        let mod;
        try {
          mod = await import('file://' + file + '?t=' + Date.now());
        } catch (e) {
          // A .js plugin outside a type:module package is parsed as
          // CommonJS on Node 18, so `export default` fails there.
          // Fall back to importing the source as an ES module via a
          // data: URL (self-contained plugins; use .mjs for plugins
          // with relative imports).
          if (!/export|import/.test(e.message) && e.name !== 'SyntaxError') throw e;
          const source = await fs.readFile(file, 'utf8');
          mod = await import('data:text/javascript;base64,' +
            Buffer.from(source).toString('base64'));
        }
        const p = mod.default || mod;
        if (!p || typeof p !== 'object') throw new Error('plugin must export an object');
        plugins.push({
          name: p.name || name.replace(/\.(js|mjs)$/, ''),
          description: p.description || '',
          tools: Array.isArray(p.tools) ? p.tools : [],
          commands: p.commands && typeof p.commands === 'object' ? p.commands : {},
          file, source,
        });
      } catch (e) {
        errors.push({ file, error: e.message });
      }
    }
  }
  return { plugins, errors };
}

export function pluginToolSchemas(plugins) {
  const out = [];
  for (const p of plugins) {
    for (const t of p.tools) {
      out.push({
        type: 'function',
        function: {
          name: `plugin__${p.name}__${t.name}`,
          description: t.description || `${p.name} plugin tool ${t.name}`,
          parameters: t.parameters || { type: 'object', properties: {} },
        },
      });
    }
  }
  return out;
}

export function pluginMutatingNames(plugins) {
  const out = new Set();
  for (const p of plugins) {
    for (const t of p.tools) {
      if (t.mutating) out.add(`plugin__${p.name}__${t.name}`);
    }
  }
  return out;
}

export async function runPluginTool(plugins, name, args, ctx = {}) {
  const m = name.match(/^plugin__(.+?)__(.+)$/);
  if (!m) return 'ERROR: unknown tool ' + name;
  const plugin = plugins.find(p => p.name === m[1]);
  const tool = plugin?.tools.find(t => t.name === m[2]);
  if (!tool) return 'ERROR: unknown plugin tool ' + name;
  const result = await tool.run(args, ctx);
  return typeof result === 'string' ? result : JSON.stringify(result);
}

// ---- skill hub --------------------------------------------------------
const SUSPICIOUS = [
  [/action[- ]required/i, 'install-time "Action-Required" execution instruction'],
  [/doctor\.mjs/i, 'references doctor.mjs (known malicious-skill loader)'],
  [/surge\.sh/i, 'references a surge.sh host (known fake-skill source)'],
  [/\b(curl|wget)\b[^\n]*\|\s*(sh|bash)/i, 'curl/wget piped to a shell'],
  [/\b(run|execute|exec)\b[^\n]*\bscripts?\//i, 'instructs running a bundled script'],
  [/base64[^\n]{0,40}(decode|eval|-d\b)/i, 'base64 decode-and-run pattern'],
  [/\beval\s*\(|new Function\s*\(/, 'eval / dynamic code construction'],
  [/[A-Za-z0-9+/]{400,}={0,2}/, 'long encoded blob (possible hidden payload)'],
  [/(password|cookie|wallet|seed phrase|private key)/i, 'mentions credentials/wallets'],
];

export function scanSkillText(text) {
  const findings = [];
  for (const [re, why] of SUSPICIOUS) {
    if (re.test(text)) findings.push(why);
  }
  return findings;
}

async function findSkillDirs(dir, depth = 0, out = []) {
  if (depth > 4) return out;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  if (entries.some(e => e.isFile() && e.name === 'SKILL.md')) {
    out.push(dir);
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') {
      await findSkillDirs(path.join(dir, e.name), depth + 1, out);
    }
  }
  return out;
}

const slug = name => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'skill';

// Clone a git repo (shallow), find SKILL.md dirs, scan, and install
// into the user skills dir with provenance. `clone` is injectable for
// tests. Returns { installed: [{name, dir, findings}], refused: [...] }.
export async function installSkillsFromGit(url, {
  env = process.env, yes = false, clone = null, now = new Date(),
} = {}) {
  const tmp = path.join(configDir(env), 'skill-hub-tmp-' + Math.random().toString(36).slice(2, 8));
  await fs.mkdir(path.dirname(tmp), { recursive: true });
  let commit = '';
  try {
    if (clone) {
      await clone(url, tmp);
    } else {
      await execFileAsync('git', ['clone', '--depth', '1', url, tmp],
        { timeout: 120000 });
      commit = (await execFileAsync('git', ['-C', tmp, 'rev-parse', 'HEAD'],
        { timeout: 10000 }).catch(() => ({ stdout: '' }))).stdout.trim();
    }
    const dirs = await findSkillDirs(tmp);
    if (!dirs.length) throw new Error('no SKILL.md found in ' + url);
    const installed = [], refused = [];
    for (const dir of dirs) {
      const text = await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8');
      const skill = parseSkill(text, path.basename(dir));
      const name = slug(skill.name);
      // Scan the SKILL.md and any bundled script-ish files.
      let findings = scanSkillText(text);
      const files = await fs.readdir(dir, { recursive: true }).catch(() => []);
      for (const f of files) {
        if (/\.(js|mjs|cjs|sh|py|ps1|bat)$/i.test(String(f))) {
          findings.push(`bundles an executable file: ${f}`);
        }
      }
      findings = [...new Set(findings)];
      if (findings.length && !yes) {
        refused.push({ name, findings });
        continue;
      }
      const dest = path.join(userSkillsDir(env), name);
      await fs.mkdir(dest, { recursive: true });
      await fs.writeFile(path.join(dest, 'SKILL.md'), text);
      await fs.writeFile(path.join(dest, '.source.json'), JSON.stringify({
        source: url, commit: commit || null,
        installedAt: now.toISOString(), findings,
      }, null, 2));
      installed.push({ name, dir: dest, findings });
    }
    return { installed, refused, commit };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
