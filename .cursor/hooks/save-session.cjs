#!/usr/bin/env node
/**
 * Copy the current Cursor Agent transcript into <project>/sessions/.
 * Triggered by sessionEnd and stop hooks. Also runnable as:
 *   node .cursor/hooks/save-session.cjs --backfill
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_STDIN = 1024 * 1024;

function projectDir() {
  return process.env.CURSOR_PROJECT_DIR || process.cwd();
}

function sessionsDir() {
  return path.join(projectDir(), 'sessions');
}

async function readStdinJson() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_STDIN) break;
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function extractText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (!block || typeof block !== 'object') return '';
        if (block.type === 'text' && block.text) return block.text;
        if (block.text) return block.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object') {
    if (content.text) return content.text;
    if (content.content) return extractText(content.content);
  }
  return '';
}

function firstUserQuery(text) {
  const match = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  if (match) return match[1].trim();
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function slugify(text) {
  const cleaned = text
    .replace(/[#<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  return cleaned || 'session';
}

function timestampFromText(text, fallbackDate) {
  const match = text.match(
    /<timestamp>\s*([A-Za-z]+,\s+[A-Za-z]+\s+\d+,\s+\d{4},\s+\d{1,2}:\d{2}\s+[AP]M)/,
  );
  if (match) {
    const parsed = new Date(match[1]);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallbackDate;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function formatStamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function jsonlToMarkdown(jsonl, meta) {
  const lines = jsonl.split(/\r?\n/).filter(Boolean);
  const parts = [];
  parts.push(`# Session ${meta.sessionId}`);
  parts.push('');
  parts.push(`- Saved: ${new Date().toISOString()}`);
  if (meta.reason) parts.push(`- Reason: ${meta.reason}`);
  if (meta.source) parts.push(`- Source: \`${meta.source}\``);
  parts.push('');

  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type === 'turn_ended') continue;
    const role = obj.role || obj.type;
    if (!role || role === 'tool' || role === 'tool_result') continue;
    const message = obj.message || obj;
    const text = extractText(message.content ?? message.text ?? obj.content);
    if (!text.trim()) continue;
    const heading = role === 'user' ? 'User' : role === 'assistant' ? 'Assistant' : role;
    parts.push(`## ${heading}`);
    parts.push('');
    parts.push(text.trim());
    parts.push('');
  }
  return parts.join('\n');
}

function titleFromJsonl(jsonl) {
  const lines = jsonl.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.role !== 'user') continue;
    const text = extractText(obj.message?.content ?? obj.content);
    const query = firstUserQuery(text);
    if (query) return query.split(/\r?\n/)[0];
  }
  return 'session';
}

function dateFromJsonl(jsonl, fallback) {
  const lines = jsonl.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.role !== 'user') continue;
    const text = extractText(obj.message?.content ?? obj.content);
    return timestampFromText(text, fallback);
  }
  return fallback;
}

function findTranscriptCandidates(sessionId) {
  const home = os.homedir();
  const projectsRoot = path.join(home, '.cursor', 'projects');
  const found = [];
  if (!fs.existsSync(projectsRoot)) return found;
  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return found;
  }
  for (const dir of projectDirs) {
    const transcriptsRoot = path.join(projectsRoot, dir.name, 'agent-transcripts');
    if (!fs.existsSync(transcriptsRoot)) continue;
    if (sessionId) {
      const named = path.join(transcriptsRoot, sessionId, `${sessionId}.jsonl`);
      if (fs.existsSync(named)) found.push(named);
      const flat = path.join(transcriptsRoot, `${sessionId}.jsonl`);
      if (fs.existsSync(flat)) found.push(flat);
    }
  }
  return found;
}

function listAllTranscripts() {
  const home = os.homedir();
  const projectsRoot = path.join(home, '.cursor', 'projects');
  const found = [];
  if (!fs.existsSync(projectsRoot)) return found;
  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return found;
  }
  const cwd = path.resolve(projectDir());
  for (const dir of projectDirs) {
    const transcriptsRoot = path.join(projectsRoot, dir.name, 'agent-transcripts');
    if (!fs.existsSync(transcriptsRoot)) continue;
    const slugLooksRelated =
      dir.name.includes('ai-town') || cwd.replace(/[\\/:]/g, '-').toLowerCase().includes(dir.name.toLowerCase());
    if (!slugLooksRelated) continue;
    const walk = (root) => {
      let entries = [];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.jsonl')) found.push(full);
      }
    };
    walk(transcriptsRoot);
  }
  return found;
}

function saveTranscript(srcPath, meta) {
  const jsonl = fs.readFileSync(srcPath, 'utf8');
  if (!jsonl.trim()) return null;
  const stat = fs.statSync(srcPath);
  const when = dateFromJsonl(jsonl, stat.mtime);
  const title = slugify(titleFromJsonl(jsonl));
  const sessionId = meta.sessionId || path.basename(srcPath, '.jsonl');
  const shortId = String(sessionId).slice(0, 8);
  const base = `${formatStamp(when)}_${shortId}_${title}`;
  const outDir = sessionsDir();
  fs.mkdirSync(outDir, { recursive: true });
  const jsonlDest = path.join(outDir, `${base}.jsonl`);
  const mdDest = path.join(outDir, `${base}.md`);
  fs.copyFileSync(srcPath, jsonlDest);
  fs.writeFileSync(
    mdDest,
    jsonlToMarkdown(jsonl, { ...meta, sessionId, source: srcPath }),
    'utf8',
  );
  return mdDest;
}

async function main() {
  if (process.argv.includes('--backfill')) {
    const files = listAllTranscripts();
    const saved = [];
    for (const file of files) {
      const sessionId = path.basename(file, '.jsonl');
      const dest = saveTranscript(file, { sessionId, reason: 'backfill', source: file });
      if (dest) saved.push(dest);
    }
    process.stderr.write(`Saved ${saved.length} session(s) to ${sessionsDir()}\n`);
    process.stdout.write('{}\n');
    return;
  }

  const input = await readStdinJson();
  const sessionId = input.session_id || input.conversation_id || input.sessionId;
  const envPath = process.env.CURSOR_TRANSCRIPT_PATH;
  const candidates = [
    input.transcript_path,
    envPath,
    ...findTranscriptCandidates(sessionId),
  ].filter(Boolean);

  let src = candidates.find((p) => fs.existsSync(p));
  if (!src && sessionId) {
    src = findTranscriptCandidates(sessionId)[0];
  }
  if (!src) {
    process.stdout.write('{}\n');
    return;
  }
  saveTranscript(src, {
    sessionId: sessionId || path.basename(src, '.jsonl'),
    reason: input.reason || input.final_status || 'stop',
    source: src,
  });
  process.stdout.write('{}\n');
}

main().catch((err) => {
  process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
  process.stdout.write('{}\n');
  process.exit(0);
});
