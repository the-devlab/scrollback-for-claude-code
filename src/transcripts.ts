import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** One user prompt and everything Claude said in reply, up to the next prompt. */
export interface Exchange {
  uuid: string;
  sessionId: string;
  file: string;
  timestamp: string;
  prompt: string;
  reply: ReplyPart[];
  /** The folder Claude Code ran in; relative file links in replies are relative to it. */
  cwd?: string;
}

/** For tool steps that edit or read one file, `tool` is the tool's name and `file` the file's path. */
export type ReplyPart = { kind: 'text' | 'tool'; text: string; tool?: string; file?: string };

export interface PromptSummary {
  uuid: string;
  sessionId: string;
  file: string;
  timestamp: string;
  prompt: string;
  index: number;
  sessionTitle: string;
  /** The folder Claude Code ran in. */
  cwd?: string;
}

/** Folders Claude Code writes transcripts into. */
export function projectRoots(extra: string[] = []): string[] {
  const home = os.homedir();
  const roots = [
    path.join(home, '.claude', 'projects'),
    path.join(home, '.claude-vscode', 'projects'),
    ...extra.map((p) => p.replace(/^~(?=$|[\\/])/, home)),
  ];
  return roots.filter((r) => isDir(r));
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Claude Code names each project folder after its path, with every non-alphanumeric character turned into "-". */
function encodeProjectPath(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
}

export interface SessionFile {
  file: string;
  mtimeMs: number;
  inWorkspace: boolean;
}

/**
 * Session transcripts, newest first: the open workspace's only, or with `everywhere` every project's (for Choose
 * Session). Never other projects' by default: in a folder with no sessions yet, showing another project's prompts as
 * the "current session" was confusing and could expose them while screen sharing.
 */
export function listSessionFiles(roots: string[], workspacePaths: string[], everywhere = false): SessionFile[] {
  const wanted = new Set(workspacePaths.map(encodeProjectPath));
  const mine: string[] = [];
  const others: string[] = [];
  for (const root of roots) {
    let dirs: fs.Dirent[] = [];
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (d.isDirectory()) (wanted.has(d.name.toLowerCase()) ? mine : others).push(path.join(root, d.name));
    }
  }
  const out = everywhere ? [...sessionsIn(mine, true), ...sessionsIn(others, false)] : sessionsIn(mine, true);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function sessionsIn(dirs: string[], inWorkspace: boolean): SessionFile[] {
  const out: SessionFile[] = [];
  for (const dir of dirs) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = path.join(dir, f);
      try {
        out.push({ file, mtimeMs: fs.statSync(file).mtimeMs, inWorkspace });
      } catch {
        /* file vanished */
      }
    }
  }
  return out;
}

interface RawEntry {
  type?: string;
  uuid?: string;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  /** The summary Claude Code writes after compacting a long session ("This session is being continued…"). */
  isCompactSummary?: boolean;
  /** Who sent it; "task-notification" for background-task notices delivered as user entries. Absent on older entries. */
  origin?: { kind?: string };
  message?: { role?: string; content?: unknown };
  /** A message typed while Claude was working is stored as a `queued_command` attachment, not a user entry. */
  attachment?: { type?: string; prompt?: unknown; commandMode?: string; origin?: { kind?: string } };
}

function readEntries(file: string): RawEntry[] {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: RawEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* a half-written last line while Claude is still working */
    }
  }
  return out;
}

const NOISE = /^\s*<(ide_[a-z_]+|system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr|user-prompt-submit-hook)[\s>]/;

/** A message the user typed while Claude was working (not a background-task notification, which uses the same type). */
function typedMidTurn(e: RawEntry): boolean {
  const a = e.attachment;
  return e.type === 'attachment' && a?.type === 'queued_command' && a.commandMode === 'prompt' && a.origin?.kind === 'human';
}

/**
 * The text of a real typed prompt, or null for tool results, meta entries, compaction summaries and injected context.
 * Messages typed while Claude was working count too: Claude reads them mid-turn, so its later replies belong to them.
 */
export function promptText(e: RawEntry): string | null {
  if (e.isMeta || e.isSidechain || e.isCompactSummary) return null;
  if (e.origin?.kind && e.origin.kind !== 'human') return null; // e.g. background-task notifications
  const c = e.type === 'user' ? e.message?.content : typedMidTurn(e) ? e.attachment!.prompt : undefined;
  if (c === undefined) return null;
  let parts: string[] = [];
  if (typeof c === 'string') {
    parts = [c];
  } else if (Array.isArray(c)) {
    if (c.some((b: any) => b && b.type === 'tool_result')) return null;
    parts = c.filter((b: any) => b && b.type === 'text' && typeof b.text === 'string').map((b: any) => b.text);
  }
  const kept = parts
    .filter((p) => !NOISE.test(p))
    .map((p) => stripImageNotes(stripTags(p)).trim())
    .filter(Boolean);
  if (!kept.length) return null;
  const text = kept.join('\n\n');
  if (text.startsWith('Caveat: The messages below were generated')) return null;
  if (text.startsWith('[Request interrupted')) return null;
  return text;
}

function stripTags(s: string): string {
  return s.replace(/<(ide_[a-z_]+|system-reminder)[^>]*>[\s\S]*?<\/\1>/g, '');
}

/**
 * Pasted screenshots add notes like "[Image: source: C:\…\30.png]" or "[Image #1]". Drop lines that are only
 * such a note, and "[Image #n]" markers inside text; a prompt that was only a screenshot ends up empty and is skipped.
 */
function stripImageNotes(s: string): string {
  return s
    .split(/\r?\n/)
    .filter((l) => !/^\s*\[Image(?:\s*#\d+|:[^\n]*)\]\s*$/.test(l))
    .join('\n')
    .replace(/\[Image #\d+\]\s?/g, '');
}

function replyParts(e: RawEntry, showTools: boolean): ReplyPart[] {
  if (e.type !== 'assistant' || e.isSidechain) return [];
  const c = e.message?.content;
  if (typeof c === 'string') return c.trim() ? [{ kind: 'text', text: c }] : [];
  if (!Array.isArray(c)) return [];
  const out: ReplyPart[] = [];
  for (const b of c as any[]) {
    if (!b) continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      out.push({ kind: 'text', text: b.text });
    } else if (showTools && b.type === 'tool_use') {
      const file = b.input?.file_path || b.input?.notebook_path;
      out.push({ kind: 'tool', text: describeTool(b.name, b.input), tool: b.name, file: typeof file === 'string' ? file : undefined });
    }
  }
  return out;
}

function describeTool(name: string, input: any): string {
  const i = input || {};
  const target =
    i.file_path || i.notebook_path || i.path || i.pattern || i.url || i.query || i.description || i.command || '';
  const short = String(target).split(/\r?\n/)[0];
  return short ? `${name} · ${short.length > 90 ? short.slice(0, 87) + '…' : short}` : name;
}

export interface LiveMessage {
  id: string;
  kind: 'text' | 'tool';
  text: string;
  timestamp: string;
}

export interface LivePrompt extends PromptSummary {
  messages: LiveMessage[];
  /**
   * Time of the newest conversation entry under this prompt (prompt, reply, tool call or result). Claude Code also
   * writes untimed bookkeeping entries (cost, mode, last prompt) when a session is merely opened, so the file's
   * modified time isn't a reliable sign that Claude is working; this is.
   */
  lastActivity: string;
}

/** Entry types that mean the conversation moved on (bookkeeping entries have other types and no timestamp). */
const ACTIVITY = new Set(['user', 'assistant', 'attachment', 'system']);

/** Whole session in one pass: each prompt with Claude's messages under it. */
export function parseSession(file: string, showTools: boolean): LivePrompt[] {
  const entries = readEntries(file);
  const out: LivePrompt[] = [];
  let title = '';
  let current: LivePrompt | undefined;
  for (const e of entries) {
    const text = promptText(e);
    if (text !== null && e.uuid) {
      if (!title) title = firstLine(text);
      current = {
        uuid: e.uuid,
        sessionId: e.sessionId || path.basename(file, '.jsonl'),
        file,
        timestamp: e.timestamp || '',
        prompt: text,
        index: out.length + 1,
        sessionTitle: '',
        cwd: e.cwd,
        messages: [],
        lastActivity: e.timestamp || '',
      };
      out.push(current);
      continue;
    }
    if (!current) continue;
    if (e.timestamp && ACTIVITY.has(e.type || '')) current.lastActivity = e.timestamp;
    const msgs = current.messages;
    replyParts(e, showTools).forEach((p, i) =>
      msgs.push({ id: `${e.uuid || current!.uuid + '-' + msgs.length}:${i}`, kind: p.kind, text: p.text, timestamp: e.timestamp || '' }),
    );
  }
  for (const p of out) p.sessionTitle = title;
  return out;
}

/** Load one exchange: the prompt with this uuid and Claude's reply to it. */
export function loadExchange(file: string, uuid: string, showTools: boolean): Exchange | null {
  const entries = readEntries(file);
  const start = entries.findIndex((e) => e.uuid === uuid);
  if (start < 0) return null;
  const first = entries[start];
  const prompt = promptText(first);
  if (prompt === null) return null;
  const reply: ReplyPart[] = [];
  for (let i = start + 1; i < entries.length; i++) {
    const e = entries[i];
    if (promptText(e) !== null) break;
    reply.push(...replyParts(e, showTools));
  }
  return {
    uuid,
    sessionId: first.sessionId || path.basename(file, '.jsonl'),
    file,
    timestamp: first.timestamp || '',
    prompt,
    reply,
    cwd: first.cwd,
  };
}

export function firstLine(s: string): string {
  const line = s.split(/\r?\n/).find((l) => l.trim()) || s;
  return line.trim().replace(/^[-*•]\s+/, '');
}
