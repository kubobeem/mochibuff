// Jail a path to the workspace. The root is normalized with realpath
// (so a symlinked root, trailing slash, or `..` in the root itself is
// fine), and the target is checked by its real path: the deepest
// existing ancestor is realpath'd, so a symlink inside the workspace
// pointing outside is rejected even for not-yet-existing files under it.
import fsSync from 'node:fs';
import path from 'node:path';

const realpathOrNull = p => { try { return fsSync.realpathSync(p); } catch { return null; } };

export const safePath = (root, p) => {
  const rootAbs = path.resolve(root);
  const rootReal = realpathOrNull(rootAbs) || rootAbs;
  const target = path.resolve(rootReal, p || '.');
  // Resolve symlinks in the deepest existing ancestor, then re-attach
  // the not-yet-existing remainder.
  let existing = target;
  const rest = [];
  while (!fsSync.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  const real = path.join(realpathOrNull(existing) || existing, ...rest);
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    throw new Error('path escapes workspace: ' + p);
  }
  return real;
};
