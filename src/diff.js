// Unified diff with LCS, context lines and hunks. Pure JS, no deps.

function lcsTable(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  return dp;
}

export function diffLines(oldText, newText) {
  const a = oldText === '' ? [] : oldText.split('\n');
  const b = newText === '' ? [] : newText.split('\n');
  // Guard the O(n*m) table for huge files: fall back to replace-all.
  if (a.length * b.length > 4_000_000) {
    return [...a.map(l => ({ type: '-', line: l })), ...b.map(l => ({ type: '+', line: l }))];
  }
  const dp = lcsTable(a, b);
  const ops = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { ops.push({ type: ' ', line: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: '-', line: a[i] }); i++; }
    else { ops.push({ type: '+', line: b[j] }); j++; }
  }
  while (i < a.length) ops.push({ type: '-', line: a[i++] });
  while (j < b.length) ops.push({ type: '+', line: b[j++] });
  return ops;
}

export function diffPreview(oldText, newText, file, context = 3) {
  const ops = diffLines(oldText, newText);
  const changed = ops.map((op, idx) => (op.type === ' ' ? -1 : idx)).filter(idx => idx >= 0);
  if (!changed.length) return `(no changes to ${file})`;
  const out = [`--- a/${file}`, `+++ b/${file}`];
  const shown = new Set();
  for (const idx of changed) {
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++) shown.add(k);
  }
  let last = -2, oldNo = 1, newNo = 1;
  const numbers = ops.map(op => {
    const n = { oldNo, newNo };
    if (op.type !== '+') oldNo++;
    if (op.type !== '-') newNo++;
    return n;
  });
  for (let idx = 0; idx < ops.length; idx++) {
    if (!shown.has(idx)) continue;
    if (idx > last + 1) out.push(`@@ -${numbers[idx].oldNo} +${numbers[idx].newNo} @@`);
    out.push(ops[idx].type + ops[idx].line);
    last = idx;
  }
  const MAX = 120;
  return out.length > MAX ? [...out.slice(0, MAX), `… (${out.length - MAX} more diff lines)`].join('\n') : out.join('\n');
}

export function diffStats(oldText, newText) {
  const ops = diffLines(oldText, newText);
  return {
    added: ops.filter(o => o.type === '+').length,
    removed: ops.filter(o => o.type === '-').length,
  };
}
