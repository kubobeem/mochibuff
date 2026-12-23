// Multi-agent separation: named profiles, each with its own workspace,
// session store, model and tool permissions. Channel senders (and CLI
// --profile) route to a profile; profiles never share memory/sessions
// unless explicitly pointed at the same workspace.
//
// Config:
//   "profiles": {
//     "work":  { "workspace": "~/work-ws", "model": "gpt-4o",
//                "tools": ["read_file","grep","bash"], "autoApprove": false },
//     "guest": { "tools": ["read_file","list_files","web_search"],
//                "denyTools": ["bash"], "system": "You are read-only." }
//   },
//   "routes": [
//     { "channel": "telegram", "sender": "12345", "profile": "work" },
//     { "channel": "discord", "profile": "guest" }
//   ]
// A profile's env is derived: MOCHIBUFF_HOME=<home>/profiles/<name>
// (sessions, queue, cron) and MOCHIBUFF_WORKSPACE=<workspace> (memory,
// skills, inbox), so existing subsystems isolate for free.
import path from 'node:path';
import { configDir } from './config.js';
import { MUTATING } from './tools.js';

const expandHome = (p, env) =>
  p && p.startsWith('~/') ? path.join(env.HOME || '', p.slice(2)) : p;

export function listProfiles(cfg = {}) {
  return Object.entries(cfg.profiles || {}).map(([name, p]) => ({ name, ...p }));
}

export function getProfile(cfg = {}, name) {
  if (!name || name === 'default') {
    return { name: 'default', ...(cfg.profiles?.default || {}) };
  }
  const p = cfg.profiles?.[name];
  if (!p) return null;
  return { name, ...p };
}

// Route an inbound message to a profile name. Exact sender match wins
// over channel-wide, which wins over the configured default.
export function routeProfile(cfg = {}, { channel = '', senderId = '' } = {}) {
  const routes = cfg.routes || [];
  const exact = routes.find(r => r.channel === channel && String(r.sender) === String(senderId));
  if (exact) return exact.profile;
  const byChannel = routes.find(r => r.channel === channel && !r.sender);
  if (byChannel) return byChannel.profile;
  return cfg.defaultProfile || 'default';
}

// Environment for a profile: isolated home + workspace. The default
// profile keeps the historical locations (no migration).
export function profileEnv(cfg = {}, name = 'default', env = process.env) {
  const profile = getProfile(cfg, name) || { name };
  if (name === 'default' && !profile.workspace && !profile.home) return { ...env };
  const home = expandHome(profile.home, env)
    || path.join(configDir(env), 'profiles', name);
  const workspace = expandHome(profile.workspace, env)
    || path.join(home, 'workspace');
  return { ...env, MOCHIBUFF_HOME: home, MOCHIBUFF_WORKSPACE: workspace };
}

// Effective config for a profile run: model/baseUrl overrides, root.
export function profileConfig(cfg = {}, name = 'default', env = process.env) {
  const profile = getProfile(cfg, name) || { name };
  return {
    profile,
    env: profileEnv(cfg, name, env),
    root: expandHome(profile.root, env) || null, // null = caller's cwd
    model: profile.model || cfg.model,
    baseUrl: profile.baseUrl || cfg.baseUrl,
    autoApprove: profile.autoApprove ?? cfg.gateway?.autoApprove ?? false,
    system: profile.system || '',
  };
}

// Tool permission check for a profile. `tools` is an allowlist,
// `denyTools` a denylist; readOnly:true strips every mutating tool.
// Returns null for "all tools" (agent.js allowedTools semantics).
export function profileAllowedTools(profile = {}, allToolNames = null) {
  let allowed = profile.tools ? [...profile.tools] : null;
  const deny = new Set(profile.denyTools || []);
  if (profile.readOnly) for (const t of MUTATING) deny.add(t);
  if (!allowed && !deny.size) return null;
  if (!allowed) {
    if (!allToolNames) return null; // caller filters with denyToolsOf
    allowed = [...allToolNames];
  }
  return allowed.filter(t => !deny.has(t));
}

export function profileDenyTools(profile = {}) {
  const deny = new Set(profile.denyTools || []);
  if (profile.readOnly) for (const t of MUTATING) deny.add(t);
  return deny;
}
