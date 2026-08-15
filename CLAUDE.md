# vakka

## Environment hygiene — never commit machine- or employer-specific detail

This repo is public. Assume the machine you are running on is *not* the machine this
repo ships from: its hostnames, registry mirrors, home paths, installed plugins, and
account identity must not end up in a commit. Most of what follows leaks by accident
rather than by choice — a lockfile records whatever registry your shell points at, a
captured fixture records whatever you had installed — so the checks below matter more
than good intentions.

**1. Hostnames.** Never commit an internal or corporate hostname — API gateways,
artifact stores, crash reporters, dashboards. Use a placeholder that reads as one:
`gateway.internal.example`. This applies to prose and comments, not just code.

**2. Lockfile.** `bun.lock` must resolve every dependency to `registry.npmjs.org`.
If your shell, `.npmrc`, or `bunfig.toml` points at a corporate mirror, the lockfile
records that mirror silently for *every* package and the repo stops installing for
anyone outside that network. Verify before committing:

```sh
grep -oE 'https://[a-z0-9.-]+/' bun.lock | sort -u   # must print only registry.npmjs.org
```

**3. Paths.** No real home directories. Use `/Users/x/...` or a tmp path in docs,
tests, and examples. A path like `/Users/firstname.lastname/Git/projectname` leaks
a legal name *and* a private repo name in one string.

**4. Names.** No employer names, no full real names in doc bylines (first name only),
no private repo or internal project names. Test fixtures use neutral names.

**5. Never commit a terminal capture.** A `/context` or TUI dump records whatever the
capturing machine had installed: plugin names, skill descriptions, custom agents, MCP
servers, internal tooling, account identity. `*.raw` is gitignored — keep it that way.
Parser tests run against the synthetic `SELF_CHECK_SAMPLE` in
`src/agent/context-parser.ts`; when the render grows a shape the parser must handle,
add the shape to that sample rather than committing a dump.

> If you ever must sanitize a capture, replacements **must be length-preserving**, and
> matching must happen on the DECODED text. These are ANSI streams with absolute-column
> escapes (`\x1b[62G`), and escapes split words mid-token — so a regex over raw bytes
> can report clean while the rendered screen still shows the identifier. Decode first,
> substitute at the mapped byte offsets, verify the byte count is unchanged.

**6. Tests assert shapes, not environments.** A test that pins a plugin name, a model's
context window, an install's command count, or a session's fill percentage is asserting
a property of one laptop on one day. It fails for everyone else and quietly invites a
fresh dump as the "fix". Assert the structure: that grouping happened, that a source
exists, that a value never goes NaN.

**7. Commit messages are committed content.** Same rules. Scrubbing a message means
rewriting history, which is far more disruptive than catching it at write time.

**8. Runtime env.** When spawning `claude`, strip inherited parent-session identity
(`CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_ENTRYPOINT`,
`CLAUDECODE`) — see `buildPtyClaudeArgs` in `src/manager/pty-spawn.ts`. A spawned
claude that sees them behaves as a subagent and never writes its own manifest.

### The thing that excludes something is itself published

This is the rule that gets violated while writing the rules, so read it twice.

Every mechanism you reach for to keep something out of the repo — a `.gitignore`
entry, a scanner's pattern list, a CI check, **this file** — is committed content. If
that mechanism spells out the string or path you are excluding, you have published the
secret in the one file guaranteed to be read, and you have done it while believing you
were protecting it. Both instances of this mistake in this repo were made by someone
actively working on the leak, minutes after writing a rule against it.

The test: *if this line is read by a stranger, what does it tell them?* An ignore rule
saying `internal-notes/` tells them a directory exists and what it is called. A grep
for a company name tells them the company. Neither is protection; both are a signpost.

So: **name categories in committed files, never instances.**

| Instance-level (private) | Goes in |
|---|---|
| A specific path to ignore | `.git/info/exclude` — local, never committed |
| Specific strings to scan for | `.leak-patterns.local` — gitignored, read by the scanner if present |
| Anything else machine-specific | your private global `~/.claude/CLAUDE.md`, outside this repo |

Committed files get the generic form: an ignore rule for a neutral directory name, a
scanner that matches *shapes*, prose that says "internal hostname" instead of naming one.

### Check before committing — allowlist, not denylist

Committed checks must be **structural** (shapes) or **allowlist** (known-good), so
they never name the thing being excluded. These catch unknown internal hosts too,
which a denylist by construction cannot.

```sh
# 1. Any host in the staged diff that is not on the public allowlist.
#    Anything printed here is a host you must justify.
git diff --cached -U0 | grep -oE '\b[a-z0-9-]+(\.[a-z0-9-]+)+\.[a-z]{2,}\b' | sort -u \
  | grep -vxE 'api\.anthropic\.com|registry\.npmjs\.org|github\.com|code\.claude\.com|biomejs\.dev'

# 2. Home paths with a dotted username — a legal name and often a private repo name.
git diff --cached | grep -nE '/Users/[a-z]+\.[a-z]+'

# 3. Lockfile resolves only to public npm.
grep -oE 'https://[a-z0-9.-]+/' bun.lock | sort -u   # must print only registry.npmjs.org
```

A clean scan is necessary but not sufficient. The terminal-capture case (5) needs
eyes on the *decoded* text — the identifying strings sit between ANSI escapes, so a
regex over raw bytes can read clean while the rendered screen names your employer.

## Version-coupled surfaces

Two places in this repo are pinned to the `claude` CLI's *presentation* layer and
will drift on CLI releases. The API-shaped surface (the `/v1/messages` fetch tap in
`src/agent/cc-pty-preload.js`) is stable by comparison; prefer it when both would work.

- **`src/agent/pty-answer-keys.js`** — keystroke mapping for native Ink prompts.
  A dialog gaining an option silently changes what a keypress selects. Deny paths
  must never submit a selection: assert the *shape* (no ENTER, no DOWN), not today's
  bytes. Verified against 2.1.224.
- **`src/agent/context-parser.ts` + `src/manager/context-driver.ts`** — screen-scrape
  of the `/context` render. `selfCheck()` exists to catch drift; when it warns, the
  render changed. Tests run against the synthetic sample, never a capture (rules 5, 6),
  so a green suite does NOT mean the parser still matches the current CLI — only a live
  render tells you that. Do not add new features that depend on scraping the TUI when
  the same data can be read from disk or the API stream.
