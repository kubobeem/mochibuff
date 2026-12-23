// Isolated / remote execution backends for the bash tool.
//   local:  run in the workspace (default, historical behaviour)
//   docker|podman: run inside a container with the workspace mounted
//                  at /workspace (network off unless sandbox.network)
//   ssh:    run on a remote host via the system ssh (existing keys /
//           ~/.ssh/config; mochibuff never handles key material)
// Config:
//   "sandbox": { "mode": "docker", "image": "node:22-slim",
//                "network": false, "memory": "512m", "cpus": "1" }
//   "sandbox": { "mode": "ssh", "host": "myhost", "remoteDir": "~/work" }
// If the runtime binary is missing the tool reports that clearly
// instead of silently falling back to local execution.
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const shellOpt = () => (process.env.SHELL ? { shell: process.env.SHELL } : {});

export function sandboxConfig(cfg = {}, env = process.env) {
  const s = cfg.sandbox || {};
  return {
    mode: env.MOCHIBUFF_SANDBOX || s.mode || 'local',
    image: s.image || 'node:22-slim',
    network: !!s.network,
    memory: s.memory || '',
    cpus: s.cpus || '',
    host: s.host || env.MOCHIBUFF_SSH_HOST || '',
    remoteDir: s.remoteDir || '',
    timeoutMs: s.timeoutMs || 120000,
  };
}

export async function which(bin, env = process.env) {
  try {
    const { stdout } = await execAsync(`command -v ${bin}`,
      { timeout: 5000, env, ...shellOpt() });
    return stdout.trim() || null;
  } catch { return null; }
}

export async function sandboxStatus(cfg = {}, env = process.env) {
  const s = sandboxConfig(cfg, env);
  const status = { mode: s.mode, available: true, detail: '' };
  if (s.mode === 'docker' || s.mode === 'podman') {
    status.binary = await which(s.mode, env);
    status.available = !!status.binary;
    status.detail = status.available
      ? `${s.mode} image ${s.image}, workspace mounted at /workspace, network ${s.network ? 'on' : 'off'}`
      : `${s.mode} not found on PATH`;
  } else if (s.mode === 'ssh') {
    status.binary = await which('ssh', env);
    status.available = !!status.binary && !!s.host;
    status.detail = !s.host ? 'sandbox.host not configured'
      : status.binary ? `ssh ${s.host}${s.remoteDir ? ' in ' + s.remoteDir : ''}`
      : 'ssh not found on PATH';
  } else if (s.mode !== 'local') {
    status.available = false;
    status.detail = `unknown sandbox mode: ${s.mode}`;
  }
  return status;
}

// Build the argv for container execution. Exported for tests.
export function containerArgs(s, root, command) {
  const args = ['run', '--rm', '-v', `${root}:/workspace`, '-w', '/workspace'];
  if (!s.network) args.push('--network', 'none');
  if (s.memory) args.push('--memory', String(s.memory));
  if (s.cpus) args.push('--cpus', String(s.cpus));
  args.push(s.image, 'sh', '-lc', command);
  return args;
}

export function sshArgs(s, command) {
  const remote = s.remoteDir
    ? `cd ${JSON.stringify(s.remoteDir)} && ${command}` : command;
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', s.host, remote];
}

// Run a shell command through the configured backend.
// Returns combined stdout+stderr text (tool-result style).
export async function runCommand(command, { root, cfg = {}, env = process.env } = {}) {
  const s = sandboxConfig(cfg, env);
  const opts = { timeout: s.timeoutMs, maxBuffer: 1024 * 1024 };
  try {
    let out;
    if (s.mode === 'local') {
      out = await execAsync(command, { cwd: root, ...opts, ...shellOpt() });
    } else if (s.mode === 'docker' || s.mode === 'podman') {
      if (!(await which(s.mode, env))) {
        return `ERROR: sandbox mode is ${s.mode} but ${s.mode} is not on PATH ` +
          '(refusing to fall back to local execution)';
      }
      out = await execFileAsync(s.mode, containerArgs(s, root, command), opts);
    } else if (s.mode === 'ssh') {
      if (!s.host) return 'ERROR: sandbox mode is ssh but sandbox.host is not configured';
      if (!(await which('ssh', env))) return 'ERROR: sandbox mode is ssh but ssh is not on PATH';
      out = await execFileAsync('ssh', sshArgs(s, command), opts);
    } else {
      return `ERROR: unknown sandbox mode: ${s.mode}`;
    }
    return (out.stdout + out.stderr).slice(0, 20000) || '(no output)';
  } catch (e) {
    return 'ERROR: ' + (e.stdout || '') + (e.stderr || '') + e.message;
  }
}
