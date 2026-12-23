// opencode-style terminal UI, pure ANSI, zero dependencies (Termux-safe).
const isTTY = process.stdout.isTTY;
const c = (code, s) => isTTY ? `\x1b[${code}m${s}\x1b[0m` : s;
export const dim = s => c('2', s), bold = s => c('1', s), cyan = s => c('36', s),
  green = s => c('32', s), yellow = s => c('33', s), magenta = s => c('35', s), red = s => c('31', s);
const width = () => Math.min(process.stdout.columns || 80, 100);
export function banner({ model, cwd }) {
  const w = width();
  const line = '─'.repeat(w);
  console.log(cyan('╭' + line.slice(0, w - 2) + '╮'));
  console.log(cyan('│') + bold('  mochibuff ') + dim('· tiny coding agent for any OpenAI-compatible API'));
  console.log(cyan('│') + dim(`  model: ${model}   cwd: ${cwd}`));
  console.log(cyan('╰' + line.slice(0, w - 2) + '╯'));
  console.log(dim('  /help commands · /model · /diff · /clear · /exit · mutating tools ask first'));
}
export function userEcho(text) { console.log('\n' + cyan('┃ ') + bold(text)); }
export function toolLine(name, args) {
  const a = JSON.stringify(args);
  console.log(magenta('⏺ ') + bold(name) + dim('(' + (a.length > 120 ? a.slice(0, 120) + '…' : a) + ')'));
}
export function toolResult(text) {
  const first = String(text).split('\n')[0].slice(0, 140);
  console.log(dim('  ⎿ ' + first));
}
export function diffBlock(text) {
  for (const l of text.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) console.log(green(l));
    else if (l.startsWith('-') && !l.startsWith('---')) console.log(red(l));
    else console.log(dim(l));
  }
}
export function statusBar({ model, steps, tokens, contextTokens }) {
  console.log(dim('─'.repeat(width())));
  const ctx = tokens != null
    ? ` · ctx ~${Math.round(tokens / 100) / 10}k${contextTokens ? '/' + Math.round(contextTokens / 1000) + 'k' : ''}`
    : '';
  console.log(dim(` ${model} · ${steps} tool steps${ctx} · ctrl+c to interrupt`));
}
export class Spinner {
  constructor(label = 'thinking') { this.label = label; this.i = 0; }
  start() {
    if (!isTTY) return;
    const frames = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
    this.t = setInterval(() => { process.stdout.write(`\r${cyan(frames[this.i++ % frames.length])} ${dim(this.label + '…')}`); }, 80);
  }
  stop() { if (this.t) { clearInterval(this.t); process.stdout.write('\r\x1b[K'); } }
}

export function todoList(todos) {
  for (const t of todos) {
    const mark = t.status === 'done' ? green('✓') : t.status === 'in_progress' ? yellow('◐') : dim('○');
    console.log(`  ${mark} ${t.status === 'done' ? dim(t.content) : t.content}`);
  }
}
export function subagentLine(name, description) {
  console.log(cyan('⤷ ') + bold(`task[${name}]`) + (description ? dim(' ' + description) : ''));
}
export function notice(text) { console.log(yellow('· ') + dim(text)); }
