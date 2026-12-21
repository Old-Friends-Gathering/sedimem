// 精确绑定与后台发现分离，cwd 猜测不能成为主库调用的身份凭据。
import { statSync } from 'node:fs';
import path from 'node:path';
import { listTaskMetas } from './task-meta.js';
import { harnessByKind } from './harnesses.js';
import { codexIdFromPath, codexRollouts, cwdToSessionSlug, readFirstCodexMeta, safeDirs } from './transcript.js';
import { findLatestClaudeTranscript } from './transcript-claude.js';
import { agyActivityTime, agyContentBytes, agySummariesDb, agyWorkspaceFiles, hasAgyUserTurn } from './transcript-agy.js';

const sessionTask = scope => /^session:([a-z0-9][a-z0-9._-]{0,63})$/.exec(scope ?? '')?.[1];
const validId = id => typeof id === 'string' && id.trim() && id.length <= 200 && !/[\/\\\r\n\0]/.test(id);

export function resolveAutoAttachTask({ memoHome, scope, toolName, result, sessionId }) {
  const taskId = (toolName === 'memory_session_start' && sessionTask(result?.scope)) || sessionTask(scope);
  if (taskId) return { taskId, autoAttached: false };
  if (!/^(repo|dir):.+/.test(scope) || !validId(sessionId)) return null;
  const tasks = listTaskMetas(memoHome);
  const bound = tasks.filter(t => t.hostSessionIds.includes(sessionId.trim()));
  const open = bound.filter(t => t.status === 'open');
  if (open.length === 1) return { taskId: open[0].id, autoAttached: false };
  if (bound.length) return null;
  const matches = tasks.filter(t => t.parentScope === scope && t.status === 'open');
  return matches.length === 1 ? { taskId: matches[0].id, autoAttached: true } : null;
}

// 只要注入过任一根目录，就禁止其余宿主回退到本机目录。
export function transcriptRoots({ sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb: db } = {}) {
  if ([sessionsRoot, codexRoot, claudeRoot, agyRoot, db].every(x => x === undefined)) {
    return {
      sessionsRoot: harnessByKind('dsh').root(), codexRoot: harnessByKind('codex').root(),
      claudeRoot: harnessByKind('claude').root(), agyRoot: harnessByKind('agy').root(), agySummariesDb: agySummariesDb(),
    };
  }
  return { sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb: db };
}

export function discoverUnboundRepoSession({ task, allBoundIds = new Set(), now = Date.now(), maxAgeMs = 3_600_000, ...roots }) {
  const cwd = task?.repo || task?.cwd;
  if (!cwd || !Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return null;
  const { sessionsRoot, codexRoot, claudeRoot, agyRoot, agySummariesDb: summariesDb } = transcriptRoots(roots);
  const eligible = (id, time) => validId(id) && !allBoundIds.has(id) && time >= now - maxAgeMs && time <= now + 3_600_000;
  const candidates = [];
  function add(kind, sessionId, file) {
    if (!validId(sessionId) || allBoundIds.has(sessionId)) return;
    try {
      const stat = statSync(file);
      const mtimeMs = kind === 'agy' ? agyActivityTime(file) : stat.mtimeMs;
      if (stat.isFile() && eligible(sessionId, mtimeMs)) candidates.push({ kind, sessionId, file, mtimeMs, size: stat.size });
    } catch { /* 会话已移走或不可读 */ }
  }
  if (sessionsRoot) {
    const dir = path.join(sessionsRoot, cwdToSessionSlug(cwd));
    for (const id of safeDirs(dir)) add('dsh', id, path.join(dir, id, 'session.v4.jsonl.zstd'));
  }
  if (claudeRoot) {
    const file = findLatestClaudeTranscript({
      projectsRoot: claudeRoot, cwd, now, lookbackDays: maxAgeMs / 86_400_000,
      accept: (f, time) => eligible(path.basename(f, '.jsonl'), time),
    });
    if (file) add('claude', path.basename(file, '.jsonl'), file);
  }
  if (codexRoot) {
    for (const file of codexRollouts(codexRoot)) add('codex', codexIdFromPath(file), file);
  }
  if (agyRoot && summariesDb) {
    for (const { f } of agyWorkspaceFiles({ conversationsRoot: agyRoot, summariesDb, cwd })) {
      add('agy', path.basename(f, '.db'), f);
    }
  }
  // 先按活动时间排序，只有可能胜出的候选才读元信息和用户步。
  for (const { kind, sessionId, file, mtimeMs, size } of candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (kind === 'codex') {
      const meta = readFirstCodexMeta(file);
      if ((meta?.session_id ?? meta?.id ?? sessionId) !== sessionId) continue;
      if (typeof meta?.cwd !== 'string' || !meta.cwd || path.resolve(meta.cwd) !== path.resolve(cwd)) continue;
    }
    if (kind === 'agy' && !hasAgyUserTurn(file)) continue;
    const probe = { sessionId, mtimeMs, size: kind === 'agy' ? agyContentBytes(file) ?? 0 : size };
    if (kind === 'dsh') return { kind, sessionId, probe };
    return { kind, sessionId, file, probe: { ...probe, kind, file } };
  }
  return null;
}
