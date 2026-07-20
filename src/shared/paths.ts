// Shared filesystem-path comparison for project/session cwd matching.
//
// macOS/Windows filesystems are case-INSENSITIVE: a transcript's recorded cwd
// of `/Users/x/Git/foo` and a project path of `/Users/x/git/foo` are the same
// directory — a case-sensitive `!==` wrongly skips real sessions (the hard-won
// "Git vs git" bug). Sessions also `cd` into SUBDIRECTORIES: a session whose
// cwd is `repo/sub` still belongs to project `repo`.
//
// One implementation — previously copied inline in live-view.ts and
// chat-route.tsx (and missing entirely from cli-route), where refinements to
// the rule didn't propagate.
export const normPath = (p: string) => p.replace(/\/+$/, "").toLowerCase();

/** Same directory, tolerant of case (macOS/Windows) and trailing slashes. */
export function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

/** Is `cwd` the project dir OR a subdirectory of it? (Prefix-without-slash safe.) */
export function cwdUnderProject(cwd: string, projectPath: string): boolean {
  const c = normPath(cwd);
  const p = normPath(projectPath);
  return c === p || c.startsWith(`${p}/`);
}
