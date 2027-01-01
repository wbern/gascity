// The production-path guard of scripts/state-save-proof.mjs, kept apart so it can be tested. Every path is canonicalised (the deepest existing ancestor is
// resolved through symlinks, so /private/var on macOS and a symlinked $HOME both match) before anything is compared or created.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The path with symlinks resolved as far as it exists, and the rest appended as written. */
export function canonical(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** The production state locations, as written and canonicalised. */
export function forbiddenRoots(home = os.homedir()) {
  const raw = [path.join(home, ".local", "state", "gc-mcp"), "/var/lib/gc-mcp", "/opt/gc-mcp"];
  return [...new Set([...raw.map((p) => path.resolve(p)), ...raw.map(canonical)])];
}

/** The forbidden root that `dir` is, or is under, or undefined. Checks both the path as given and its canonical form. */
export function forbiddenRootOf(dir, roots = forbiddenRoots()) {
  const candidates = [path.resolve(dir), canonical(dir)];
  return roots.find((bad) => candidates.some((c) => c === bad || c.startsWith(bad + path.sep)));
}
