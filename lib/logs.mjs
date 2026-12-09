import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const num = v => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const pad = n => String(n).padStart(2, "0");
const QUARTER = 15 * 60 * 1000;

// Where the message was written from (the `cwd` of the record), shown relative to the home directory: "~/ok/app".
// "" = unknown. The path only ever lands in history.json and the generated page — never prompts or file contents.
export function projectOf(cwd, home = homedir()) {
  if (typeof cwd !== "string" || !cwd) return "";
  const c = cwd.length > 1 ? cwd.replace(/[\\/]+$/, "") : cwd;
  return home && (c === home || c.startsWith(`${home}/`) || c.startsWith(`${home}\\`)) ? `~${c.slice(home.length)}` : c;
}
const localDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Directories holding Claude Code transcripts: $CLAUDE_CONFIG_DIR (comma-separated) or the two default locations.
export function logRoots({ env = process.env, home = homedir() } = {}) {
  const bases = env.CLAUDE_CONFIG_DIR
    ? env.CLAUDE_CONFIG_DIR.split(",").map(s => s.trim()).filter(Boolean)
    : [join(env.XDG_CONFIG_HOME || join(home, ".config"), "claude"), join(home, ".claude")];
  const seen = new Set();
  const roots = [];
  for (const base of bases) {
    const dir = join(base, "projects");
    if (!existsSync(dir)) continue;
    const real = realpathSync(dir);
    if (!seen.has(real)) {
      seen.add(real);
      roots.push(dir);
    }
  }
  return roots;
}

export function jsonlFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = join(dir, e.name);
    return e.isDirectory() ? jsonlFiles(p) : e.isFile() && e.name.endsWith(".jsonl") ? [p] : [];
  });
}

// 15-minute UTC buckets → one cell per local calendar day and model (the shape the dashboard prices and shows).
export function bucketsToCells(buckets) {
  const cells = new Map();
  for (const b of buckets) {
    const date = localDate(new Date(b.t * QUARTER));
    const k = `${date}\t${b.model}`;
    const c = cells.get(k) ?? { date, model: b.model, input: 0, output: 0, cacheCreation: 0, cacheCreation1h: 0, cacheRead: 0 };
    c.input += b.input;
    c.output += b.output;
    c.cacheCreation += b.cacheCreation;
    c.cacheCreation1h += b.cacheCreation1h || 0;
    c.cacheRead += b.cacheRead;
    if (b.cost !== undefined) {           // buckets that carry a recorded cost (null = no price known yet)
      c.cost = (c.cost ?? 0) + (b.cost ?? 0);
      if (b.cost === null) c.unpriced = true;
    }
    cells.set(k, c);
  }
  return [...cells.values()];
}

// Same buckets, one row per local day × project × model (what the Today tab breaks down). `sinceDate` (YYYY-MM-DD) trims.
export function bucketsToProjectCells(buckets, sinceDate = "") {
  const cells = new Map();
  for (const b of buckets) {
    const date = localDate(new Date(b.t * QUARTER));
    if (date < sinceDate) continue;
    const project = b.project ?? "";
    const k = `${date}\t${project}\t${b.model}`;
    const c = cells.get(k) ?? { date, project, model: b.model, input: 0, output: 0, cacheCreation: 0, cacheCreation1h: 0, cacheRead: 0, cost: 0 };
    c.input += b.input;
    c.output += b.output;
    c.cacheCreation += b.cacheCreation;
    c.cacheCreation1h += b.cacheCreation1h || 0;
    c.cacheRead += b.cacheRead;
    c.cost += b.cost ?? 0; // null = no price known: counts as 0 here, and the model is reported as unpriced elsewhere
    cells.set(k, c);
  }
  return [...cells.values()].sort((a, b) => a.date.localeCompare(b.date) || a.project.localeCompare(b.project) || a.model.localeCompare(b.model));
}

const mergeIntervals = list => {
  const out = [];
  for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
};
function addSeconds(map, t, project, seconds) {
  const k = `${t}\t${project}`;
  const row = map.get(k) ?? { t, project, seconds: 0 };
  row.seconds += seconds;
  map.set(k, row);
}
const splitByBucket = (intervals, add) => {
  for (const [a, b] of intervals) {
    for (let t = Math.floor(a / QUARTER); t * QUARTER < b; t++) add(t, Math.min(b, (t + 1) * QUARTER) - Math.max(a, t * QUARTER));
  }
};

// Active time: in every session (transcript file) the gaps between consecutive events that are at most `idleMinutes`
// long count as work, longer gaps count as being away. A gap belongs to the project the session was in when it began.
// Intervals are united per project (parallel sessions in one folder count once) and, separately, over all projects
// (the day's real total). Result: seconds per 15-minute UTC bucket, so it merges into the history ledger like tokens.
export function activeTime(sessions, idleMinutes = 10) {
  const idle = idleMinutes * 60000;
  const byProject = new Map();
  const bySession = new Map(); // a Claude Code session is spread over several transcript files (the main one and its subagents)
  const all = [];
  for (const events of sessions) {
    const sorted = [...events].sort((a, b) => a.ms - b.ms);
    for (let i = 0; i + 1 < sorted.length; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (b.ms > a.ms && b.ms - a.ms <= idle) {
        if (!byProject.has(a.project)) byProject.set(a.project, []);
        byProject.get(a.project).push([a.ms, b.ms]);
        if (a.sid) {
          if (!bySession.has(a.sid)) bySession.set(a.sid, []);
          bySession.get(a.sid).push([a.ms, b.ms]);
        }
        all.push([a.ms, b.ms]);
      }
    }
  }
  const projectsOut = new Map();
  for (const [project, ivs] of byProject) splitByBucket(mergeIntervals(ivs), (t, ms) => addSeconds(projectsOut, t, project, ms / 1000));
  const allOut = new Map();
  splitByBucket(mergeIntervals(all), (t, ms) => addSeconds(allOut, t, "", ms / 1000));
  const round = r => ({ ...r, seconds: Math.round(r.seconds) });
  return {
    projects: [...projectsOut.values()].map(round).filter(r => r.seconds > 0),
    all: [...allOut.values()].map(({ t, seconds }) => ({ t, seconds: Math.round(seconds) })).filter(r => r.seconds > 0),
    // seconds per session id, parallel work of its subagents counted once
    sessions: new Map([...bySession].map(([sid, ivs]) => [sid, Math.round(mergeIntervals(ivs).reduce((s, [a, b]) => s + (b - a), 0) / 1000)])),
    // the same seconds cut into 15-minute UTC buckets: [{ session, t, seconds }], so a session can be cut by day
    sessionBuckets: [...bySession].flatMap(([sid, ivs]) => {
      const per = new Map();
      splitByBucket(mergeIntervals(ivs), (t, ms) => per.set(t, (per.get(t) ?? 0) + ms / 1000));
      return [...per].map(([t, seconds]) => ({ session: sid, t, seconds: Math.round(seconds) })).filter(r => r.seconds > 0);
    }).sort((a, b) => a.session.localeCompare(b.session) || a.t - b.t),
  };
}

// local calendar date of a 15-minute bucket (a bucket never straddles local midnight)
export const bucketDate = t => localDate(new Date(t * QUARTER));

// What a session used, from its own lines: `Skill` / `Agent` (older: `Task`) / `mcp__<server>__<tool>` tool calls in assistant
// messages (counted once per tool-call id: a streamed or resumed repeat is the same call) and the `/command` lines the user
// typed (a skill started by hand shows up here, not as a `Skill` call). Only names and counts are kept, never arguments or text.
const bump = (map, name) => { if (typeof name === "string" && name) map.set(name, (map.get(name) ?? 0) + 1); };
function noteUse(md, o) {
  const content = o.message?.content;
  if (o.type === "assistant" && Array.isArray(content)) {
    for (const b of content) {
      if (b?.type !== "tool_use" || typeof b.name !== "string") continue;
      if (typeof b.id === "string") {
        if (md.seen.has(b.id)) continue;
        md.seen.add(b.id);
      }
      if (b.name === "Skill") bump(md.use.skills, b.input?.skill);
      else if (b.name === "Agent" || b.name === "Task") bump(md.use.agents, b.input?.subagent_type || "(default)");
      else if (b.name.startsWith("mcp__")) bump(md.use.mcp, b.name.split("__")[1]);
    }
  } else if (o.type === "user" && o.message?.role === "user") {
    const text = typeof content === "string" ? content : "";
    if (!text.startsWith("<command-")) return; // a pasted transcript may contain the tag; a real command line starts with it
    const name = text.match(/<command-name>\/?([^<\s]+)<\/command-name>/)?.[1];
    if (!name || (typeof o.uuid === "string" && md.seen.has(o.uuid))) return;
    if (typeof o.uuid === "string") md.seen.add(o.uuid);
    bump(md.use.commands, name);
  }
}
const useList = map => [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
const EMPTY_USE = () => ({ skills: [], agents: [], mcp: [], commands: [] });

// Reads assistant `message.usage` records. Claude Code writes several entries per API response while it streams
// (same message.id + requestId, growing output_tokens): keep the one with the largest output — the final usage.
//
// With `sessions` on it also returns, per Claude Code session (one `sessionId`, spread over the main transcript and its
// subagents' files): the project, branch, first/last message, active seconds, linked pull requests, and — unless
// `titles` is off — the session title Claude Code generated (or the user set). Titles come from the transcript's
// `ai-title` / `custom-title` entries and are the only text-derived data this tool ever stores.
export function readLogs({ roots = logRoots(), projects = true, home = homedir(), time = true, idleMinutes = 10, sessions: withSessions = true, titles = true } = {}) {
  const keyed = new Map();
  const unkeyed = [];
  const timeline = []; // per transcript file: every timestamped event with the project and session it happened in (for active time)
  const meta = new Map(); // sessionId → { title, customTitle, prs: Map, use: { skills, agents, mcp, commands: Map(name → count) }, seen: Set }
  const metaOf = sid => meta.get(sid) ?? meta.set(sid, { aiTitle: "", customTitle: "", prs: new Map(), use: { skills: new Map(), agents: new Map(), mcp: new Map(), commands: new Map() }, seen: new Set() }).get(sid);
  let files = 0;
  let duplicates = 0;
  for (const root of roots) {
    for (const file of jsonlFiles(root)) {
      files++;
      const events = [];
      let cwd = "";
      let sid = "";
      for (const line of readFileSync(file, "utf8").split("\n")) {
        // without active time and sessions only the lines that can hold token usage matter (most lines are prompts/attachments)
        if (!line || (!time && !withSessions && !line.includes('"usage"'))) continue;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof o?.cwd === "string" && o.cwd) cwd = o.cwd; // the folder keeps applying to the lines that do not repeat it
        if (typeof o?.sessionId === "string" && o.sessionId) sid = o.sessionId;
        if (time) {
          const ms = Date.parse(o?.timestamp);
          if (Number.isFinite(ms)) events.push({ ms, project: projects ? projectOf(cwd, home) : "", sid });
        }
        if (withSessions && sid) {
          if (o.type === "ai-title" && typeof o.aiTitle === "string") metaOf(sid).aiTitle = o.aiTitle;
          else if (o.type === "custom-title" && typeof o.customTitle === "string") metaOf(sid).customTitle = o.customTitle;
          else if (o.type === "pr-link" && typeof o.prRepository === "string" && Number.isInteger(o.prNumber)) metaOf(sid).prs.set(`${o.prRepository}#${o.prNumber}`, [o.prRepository, o.prNumber]);
          else noteUse(metaOf(sid), o);
        }
        const m = o?.message;
        const u = m?.usage;
        if (!m || typeof m !== "object" || !u || typeof u !== "object") continue;
        const model = typeof m.model === "string" && m.model ? m.model : "unknown";
        if (model === "<synthetic>") continue;
        const at = new Date(o.timestamp);
        if (Number.isNaN(at.getTime())) continue;
        const cacheCreation = num(u.cache_creation_input_tokens);
        const rec = {
          t: Math.floor(at.getTime() / QUARTER), // 15-minute UTC bucket: every real time-zone offset is a multiple of it
          ms: at.getTime(),
          project: projects ? projectOf(o.cwd, home) : "",
          model,
          input: num(u.input_tokens),
          output: num(u.output_tokens),
          cacheCreation,
          cacheCreation1h: Math.min(cacheCreation, num(u.cache_creation?.ephemeral_1h_input_tokens)), // written to the 1-hour cache (the rest: 5 minutes)
          cacheRead: num(u.cache_read_input_tokens),
          session: typeof o.sessionId === "string" ? o.sessionId : sid,
          branch: typeof o.gitBranch === "string" ? o.gitBranch : "",
          side: o.isSidechain ? 1 : 0, // 1 = written by a subagent
          thinking: Math.min(num(u.output_tokens), num(u.output_tokens_details?.thinking_tokens)),
        };
        if (m.id && o.requestId) {
          const key = `${m.id}:${o.requestId}`;
          const prev = keyed.get(key);
          if (prev) duplicates++;
          if (!prev || rec.output > prev.output) keyed.set(key, rec);
        } else {
          unkeyed.push(rec);
        }
      }
      if (events.length) timeline.push(events);
    }
  }
  const buckets = new Map();
  const sessionRows = new Map();
  const slices = new Map(); // session × 15-minute bucket × branch × model × subagent flag: what lets the page show a session's part of one day
  const sessionInfo = new Map(); // sessionId → { t0, t1, projects: Map(project → messages) }
  for (const r of [...keyed.values(), ...unkeyed]) {
    const k = `${r.t}\t${r.project}\t${r.model}`;
    const b = buckets.get(k) ?? { t: r.t, project: r.project, model: r.model, input: 0, output: 0, cacheCreation: 0, cacheCreation1h: 0, cacheRead: 0 };
    b.input += r.input;
    b.output += r.output;
    b.cacheCreation += r.cacheCreation;
    b.cacheCreation1h += r.cacheCreation1h;
    b.cacheRead += r.cacheRead;
    buckets.set(k, b);
    if (!withSessions) continue;
    const sk = `${r.session}\t${r.branch}\t${r.model}\t${r.side}`;
    const row = sessionRows.get(sk) ?? { session: r.session, branch: r.branch, model: r.model, side: r.side, input: 0, output: 0, cacheCreation: 0, cacheCreation1h: 0, cacheRead: 0, thinking: 0 };
    for (const f of ["input", "output", "cacheCreation", "cacheCreation1h", "cacheRead", "thinking"]) row[f] += r[f];
    sessionRows.set(sk, row);
    const lk = `${r.session}\t${r.t}\t${r.branch}\t${r.model}\t${r.side}`;
    const part = slices.get(lk) ?? { session: r.session, t: r.t, branch: r.branch, model: r.model, side: r.side, input: 0, output: 0, cacheCreation: 0, cacheCreation1h: 0, cacheRead: 0, thinking: 0 };
    for (const f of ["input", "output", "cacheCreation", "cacheCreation1h", "cacheRead", "thinking"]) part[f] += r[f];
    slices.set(lk, part);
    const info = sessionInfo.get(r.session) ?? { t0: r.ms, t1: r.ms, projects: new Map() };
    info.t0 = Math.min(info.t0, r.ms);
    info.t1 = Math.max(info.t1, r.ms);
    info.projects.set(r.project, (info.projects.get(r.project) ?? 0) + 1);
    sessionInfo.set(r.session, info);
  }
  const list = [...buckets.values()];
  const active = time ? activeTime(timeline, idleMinutes) : null;
  const sessions = !withSessions ? null : [...sessionInfo].map(([id, info]) => {
    const md = meta.get(id);
    const project = [...info.projects].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]; // where most of its messages were written
    return {
      id,
      title: titles ? (md?.customTitle || md?.aiTitle || "") : "",
      project,
      t0: info.t0,
      t1: info.t1,
      seconds: active?.sessions.get(id) ?? 0,
      prs: [...(md?.prs.values() ?? [])].sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]),
      use: md ? { skills: useList(md.use.skills), agents: useList(md.use.agents), mcp: useList(md.use.mcp), commands: useList(md.use.commands) } : EMPTY_USE(),
    };
  }).sort((a, b) => a.t0 - b.t0 || a.id.localeCompare(b.id));
  return {
    buckets: list,
    cells: bucketsToCells(list),
    time: active ? { projects: active.projects, all: active.all } : null,
    sessions,
    sessionRows: withSessions ? [...sessionRows.values()] : null,
    // the same usage and the active seconds cut by time; the page keeps only the two newest days of it (see source.mjs)
    sessionSlices: withSessions ? [...slices.values()].sort((a, b) => a.session.localeCompare(b.session) || a.t - b.t || a.branch.localeCompare(b.branch) || a.model.localeCompare(b.model) || a.side - b.side) : null,
    sessionTime: withSessions && active ? active.sessionBuckets : null,
    stats: { roots, files, records: keyed.size + unkeyed.length, duplicates },
  };
}
