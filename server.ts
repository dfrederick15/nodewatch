/**
 * server.ts — AllStar Node Monitor
 *
 * Run:  npm start   (node --experimental-strip-types server.ts)
 *
 * What this does:
 *  1. Reads config.toml for all settings.
 *  2. Optionally reads the AllStar node database (astdb.txt) for callsign/location lookups.
 *  3. Maintains one persistent AMI connection per Asterisk host; reconnects on drop.
 *  4. Polls each node on the configured interval and pushes changes via SSE.
 *  5. Fetches what each connected remote node is itself connected to (subnodes)
 *     from the AllStar stats API — cached, non-blocking.
 *  6. Exposes a small REST API for connect/disconnect/DTMF/command actions.
 *  7. Session-based auth via HttpOnly cookie — no database needed.
 */

import * as http  from "node:http";
import * as fs    from "node:fs";
import * as path  from "node:path";
import * as os    from "node:os";
import * as crypto from "node:crypto";
import * as dgram from "node:dgram";
import * as net   from "node:net";
import { exec } from "node:child_process";
import { parse as parseToml } from "smol-toml";
import { AMIClient, type NodeStatus, type NodeConn } from "./ami.ts";

// ── NTP client ────────────────────────────────────────────────────────────────
// Sends a single RFC 4330 client packet to pool.ntp.org and reads back the
// Transmit Timestamp (bytes 40–47). No external dependencies — uses Node's
// built-in dgram module. Falls back to the OS clock if NTP is unreachable.
//
// ntpOffsetMs: correction to add to Date.now() to get NTP-sourced UTC ms.
// On a properly-configured Linux host systemd-timesyncd already keeps the OS
// clock within a few ms of NTP, so this offset is usually 0 ± a few ms.

let ntpOffsetMs  = 0;
let ntpSyncedAt  = 0;       // timestamp of last successful sync
let ntpServer    = "pool.ntp.org";

function queryNtp(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock   = dgram.createSocket("udp4");
    const packet = Buffer.alloc(48, 0);
    packet[0] = 0x1b; // LI=0  VN=3  Mode=3 (client)

    const timer = setTimeout(() => {
      sock.close();
      reject(new Error(`NTP timeout (${host})`));
    }, 5_000);

    sock.on("message", (msg) => {
      clearTimeout(timer);
      sock.close();
      if (msg.length < 48) { reject(new Error("NTP response too short")); return; }
      // Transmit Timestamp: 4-byte seconds + 4-byte fraction at offset 40
      // NTP epoch is 1 Jan 1900; Unix epoch is 1 Jan 1970 — delta is 70 years
      const NTP_DELTA = 2_208_988_800;
      const secs = msg.readUInt32BE(40) - NTP_DELTA;
      const frac = msg.readUInt32BE(44);
      resolve(secs * 1_000 + Math.trunc(frac / 4_294_967.296));
    });

    sock.on("error", (err) => { clearTimeout(timer); try { sock.close(); } catch (_) {} reject(err); });

    sock.send(packet, 0, 48, 123, host, (err) => {
      if (err) { clearTimeout(timer); sock.close(); reject(err); }
    });
  });
}

async function syncNtp(): Promise<void> {
  try {
    const t0  = Date.now();
    const ntp = await queryNtp(ntpServer);
    const t1  = Date.now();
    // Correct for one-way latency by assuming symmetric round-trip
    ntpOffsetMs = ntp - Math.round((t0 + t1) / 2);
    ntpSyncedAt = Date.now();
    console.log(`NTP synced to ${ntpServer}: offset ${ntpOffsetMs > 0 ? "+" : ""}${ntpOffsetMs} ms`);
  } catch (err) {
    console.warn(`NTP sync failed (${ntpServer}):`, (err as Error).message, "— using OS clock");
  }
}

// Sync on startup; re-sync every 10 minutes so drift stays negligible
syncNtp();
setInterval(syncNtp, 10 * 60 * 1_000);

// ── Config ────────────────────────────────────────────────────────────────────

interface NodeConfig {
  node: number;
  host: string;
  user: string;
  password: string;
  label?: string;
  private?: boolean;
  stream_url?: string;
  website_url?: string;
}

interface Schedule {
  label: string;
  node: number;
  remote: number;
  days: string[];       // ["sun","mon","tue","wed","thu","fri","sat"] subset
  connect: string;      // "HH:MM"
  disconnect?: string;  // "HH:MM" — omit for connect-only
  mode: string;         // "connect" | "monitor" | "localmonitor"
  permanent: boolean;
  enabled: boolean;
}

interface Config {
  server: {
    port: number;
    host: string;
    poll_interval_ms: number;
    ami_connect_timeout_s: number;
    ami_read_timeout_s: number;
  };
  auth: {
    username: string;
    password: string;
    session_timeout_s: number;
  };
  display: {
    callsign: string;
    title: string;
    location: string;
    max_nodes: number;
    show_never_heard: boolean;
    timezone: string;
  };
  nodes: NodeConfig[];
  commands: { label: string; command: string }[];
  schedules?: Schedule[];
  favorites?: { nodes: number[] };
  mobile_tokens?: MobileToken[];
}

interface MobileToken {
  token: string;
  label: string;     // device name, for display in settings
  created: number;   // Unix ms
}

const configPath = new URL("./config.toml", import.meta.url).pathname;
let cfg: Config;
try {
  cfg = parseToml(fs.readFileSync(configPath, "utf8")) as unknown as Config;
} catch (err) {
  console.error("Failed to read config.toml:", err);
  process.exit(1);
}
cfg.nodes    ??= [];
cfg.commands ??= [];

// ── Config serializer ─────────────────────────────────────────────────────────
// Converts the in-memory config back to TOML. Comments are not preserved —
// this is intentional when saving via the settings UI.

// Every value written here may have come from a client, so strings escape all
// control characters and numbers/booleans are coerced — nothing a client sends
// can break out of its value and inject new TOML keys or tables.
function tomlStr(v: unknown): string {
  return '"' + String(v ?? "").replace(/[\\"\u0000-\u001f\u007f]/g, (ch) => {
    switch (ch) {
      case "\\": return "\\\\";
      case '"':  return '\\"';
      case "\n": return "\\n";
      case "\r": return "\\r";
      case "\t": return "\\t";
      default:   return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
    }
  }) + '"';
}

function tomlInt(v: unknown, fallback: number): string {
  const n = Number(v);
  return String(Number.isSafeInteger(n) ? n : fallback);
}

function tomlBool(v: unknown, fallback: boolean): string {
  return String(typeof v === "boolean" ? v : fallback);
}

function serializeConfig(c: Config): string {
  const L: string[] = [
    "# AllStar Node Monitor — Configuration",
    "# Saved by nodewatch settings panel. Restart to apply changes.",
    "",
    "[server]",
    `port                 = ${tomlInt(c.server.port, 8080)}`,
    `host                 = ${tomlStr(c.server.host)}`,
    `poll_interval_ms     = ${tomlInt(c.server.poll_interval_ms, 1000)}`,
    `ami_connect_timeout_s = ${tomlInt(c.server.ami_connect_timeout_s, 5)}`,
    `ami_read_timeout_s   = ${tomlInt(c.server.ami_read_timeout_s, 5)}`,
    "",
    "[auth]",
    `username         = ${tomlStr(c.auth.username)}`,
    `password         = ${tomlStr(c.auth.password)}`,
    `session_timeout_s = ${tomlInt(c.auth.session_timeout_s, 3600)}`,
    "",
    "[display]",
    `callsign         = ${tomlStr(c.display.callsign)}`,
    `title            = ${tomlStr(c.display.title)}`,
    `location         = ${tomlStr(c.display.location ?? "")}`,
    `max_nodes        = ${tomlInt(c.display.max_nodes, 0)}`,
    `show_never_heard = ${tomlBool(c.display.show_never_heard, true)}`,
    `timezone         = ${tomlStr(c.display.timezone ?? "America/New_York")}`,
    "",
    "[favorites]",
    `nodes = [${(c.favorites?.nodes ?? []).map((n) => tomlInt(n, 0)).join(", ")}]`,
    "",
  ];
  for (const n of c.nodes ?? []) {
    L.push("[[nodes]]");
    L.push(`node        = ${tomlInt(n.node, 0)}`);
    L.push(`host        = ${tomlStr(n.host)}`);
    L.push(`user        = ${tomlStr(n.user)}`);
    L.push(`password    = ${tomlStr(n.password)}`);
    L.push(`label       = ${tomlStr(n.label ?? "")}`);
    L.push(`private     = ${tomlBool(n.private, false)}`);
    L.push(`stream_url  = ${tomlStr(n.stream_url ?? "")}`);
    L.push(`website_url = ${tomlStr(n.website_url ?? "")}`);
    L.push("");
  }
  for (const cmd of c.commands ?? []) {
    L.push("[[commands]]");
    L.push(`label   = ${tomlStr(cmd.label)}`);
    L.push(`command = ${tomlStr(cmd.command)}`);
    L.push("");
  }
  for (const s of c.schedules ?? []) {
    L.push("[[schedules]]");
    L.push(`label      = ${tomlStr(s.label)}`);
    L.push(`node       = ${tomlInt(s.node, 0)}`);
    L.push(`remote     = ${tomlInt(s.remote, 0)}`);
    L.push(`days       = [${(s.days ?? []).map(d => tomlStr(d)).join(", ")}]`);
    L.push(`connect    = ${tomlStr(s.connect)}`);
    if (s.disconnect) L.push(`disconnect = ${tomlStr(s.disconnect)}`);
    L.push(`mode       = ${tomlStr(s.mode ?? "connect")}`);
    L.push(`permanent  = ${tomlBool(s.permanent, false)}`);
    L.push(`enabled    = ${tomlBool(s.enabled, true)}`);
    L.push("");
  }
  for (const t of c.mobile_tokens ?? []) {
    L.push("[[mobile_tokens]]");
    L.push(`token   = ${tomlStr(t.token)}`);
    L.push(`label   = ${tomlStr(t.label)}`);
    L.push(`created = ${tomlInt(t.created, 0)}`);
    L.push("");
  }
  return L.join("\n");
}

// Writes config.toml (optionally backing up the previous file first). New
// files are created owner-only because they hold the admin and AMI passwords.
function saveConfig(c: Config, backup = false): void {
  if (backup && fs.existsSync(configPath)) fs.copyFileSync(configPath, configPath + ".bak");
  fs.writeFileSync(configPath, serializeConfig(c), { encoding: "utf8", mode: 0o600 });
}

// ── Input validation ──────────────────────────────────────────────────────────
// Anything that reaches an AMI command line or config.toml goes through these.

const NODE_RE  = /^\d{1,7}$/;                 // AllStar / EchoLink node number
const DTMF_RE  = /^[0-9*#A-Da-d]{1,32}$/;
const TIME_RE  = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOST_RE  = /^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/; // host or host:port (AMIClient has no IPv6 support)
const MODES    = ["connect", "monitor", "localmonitor"];
const DAYS     = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DEFAULT_PASSWORD = "changeme";

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

// A single-line string of at most `max` chars, or null if it isn't one.
function plainText(v: unknown, max: number): string | null {
  if (typeof v !== "string" || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) return null;
  return v;
}

function intInRange(v: unknown, min: number, max: number): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function isValidTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch (_) { return false; }
}

// Builds a clean Config from a settings-panel POST. Returns an error string on
// bad input. The admin password, schedules and mobile tokens are never taken
// from the request: they have their own endpoints and are carried over as-is.
function validateSettings(b: any, cur: Config): Config | string {
  const s = b?.server, a = b?.auth, d = b?.display;
  if (!s || !a || !d || !Array.isArray(b.nodes) || !Array.isArray(b.commands ?? [])) return "Invalid config structure";

  const port = intInRange(s.port, 1, 65535);
  const poll = intInRange(s.poll_interval_ms, 250, 600_000);
  const act  = intInRange(s.ami_connect_timeout_s, 1, 120);
  const art  = intInRange(s.ami_read_timeout_s, 1, 120);
  const bind = plainText(s.host, 64);
  if (port === null) return "Port must be 1–65535";
  if (poll === null) return "Poll interval must be 250–600000 ms";
  if (act === null || art === null) return "AMI timeouts must be 1–120 s";
  if (!bind || !/^[0-9A-Za-z.:-]+$/.test(bind)) return "Invalid bind host";

  const username = plainText(a.username, 64);
  const timeout  = intInRange(a.session_timeout_s, 60, 30 * 86400);
  if (!username) return "Username is required";
  if (timeout === null) return "Session timeout must be 60 s – 30 days";

  const callsign = plainText(d.callsign ?? "", 32);
  const title    = plainText(d.title ?? "", 128);
  const location = plainText(d.location ?? "", 128);
  const tz       = plainText(d.timezone ?? "", 64);
  const maxNodes = intInRange(d.max_nodes ?? 0, 0, 10_000);
  if (callsign === null || title === null || location === null) return "Display fields must be single-line text";
  if (!tz || !isValidTimezone(tz)) return "Unknown timezone";
  if (maxNodes === null) return "Invalid max nodes";

  const nodes: NodeConfig[] = [];
  for (const n of b.nodes) {
    const num = intInRange(n?.node, 1, 9_999_999);
    if (num === null) return "Node numbers must be 1–9999999";
    if (nodes.some((x) => x.node === num)) return `Node ${num} is listed twice`;
    const host = plainText(n.host, 260);
    if (!host || !HOST_RE.test(host)) return `Node ${num}: invalid host`;
    const user = plainText(n.user, 64);
    if (!user) return `Node ${num}: AMI username is required`;
    // The settings page never receives AMI passwords; blank means "keep".
    let password = plainText(n.password ?? "", 128);
    if (password === null) return `Node ${num}: invalid AMI password`;
    if (password === "") {
      const prev = cur.nodes.find((x) => x.node === num);
      if (!prev) return `Node ${num}: AMI password is required for a new node`;
      password = prev.password;
    }
    const label   = plainText(n.label ?? "", 64);
    const stream  = plainText(n.stream_url ?? "", 512);
    const website = plainText(n.website_url ?? "", 512);
    if (label === null) return `Node ${num}: invalid label`;
    for (const u of [stream, website]) {
      if (u === null || (u !== "" && !/^https?:\/\//i.test(u))) return `Node ${num}: URLs must start with http:// or https://`;
    }
    nodes.push({ node: num, host, user, password, label, private: n.private === true,
      stream_url: stream!, website_url: website! });
  }
  if (nodes.length === 0) return "At least one node is required";

  const commands: { label: string; command: string }[] = [];
  for (const c of b.commands ?? []) {
    const label   = plainText(c?.label, 64);
    const command = plainText(c?.command, 256);
    if (!label || !command) return "Commands need a single-line label and command";
    // shell: commands run on this host. They may be kept or removed from the
    // UI, but new ones can only be added by editing config.toml on the server.
    if (command.trim().startsWith("shell:") && !cur.commands.some((x) => x.command === command)) {
      return "shell: commands can only be added by editing config.toml on the server";
    }
    commands.push({ label, command });
  }

  return {
    server:  { port, host: bind, poll_interval_ms: poll, ami_connect_timeout_s: act, ami_read_timeout_s: art },
    auth:    { username, password: cur.auth.password, session_timeout_s: timeout },
    display: { callsign, title, location, max_nodes: maxNodes, show_never_heard: d.show_never_heard !== false, timezone: tz },
    nodes,
    commands,
    schedules:     cur.schedules,
    favorites:     cur.favorites,
    mobile_tokens: cur.mobile_tokens,
  };
}

function validateSchedules(list: unknown, cur: Config): Schedule[] | string {
  if (!Array.isArray(list)) return "schedules must be an array";
  const out: Schedule[] = [];
  for (const [i, s] of list.entries()) {
    const where  = `Schedule ${i + 1}`;
    const label  = plainText(s?.label, 64);
    const node   = intInRange(s?.node, 1, 9_999_999);
    const remote = intInRange(s?.remote, 1, 9_999_999);
    if (label === null) return `${where}: invalid label`;
    if (node === null || !cur.nodes.some((n) => n.node === node)) return `${where}: node is not a configured local node`;
    if (remote === null) return `${where}: invalid remote node`;
    if (!Array.isArray(s.days) || s.days.length === 0 || !s.days.every((d: unknown) => DAYS.includes(d as string))) {
      return `${where}: days must be a non-empty list of sun…sat`;
    }
    if (typeof s.connect !== "string" || !TIME_RE.test(s.connect)) return `${where}: connect time must be HH:MM`;
    if (s.disconnect != null && s.disconnect !== "" && (typeof s.disconnect !== "string" || !TIME_RE.test(s.disconnect))) {
      return `${where}: disconnect time must be HH:MM`;
    }
    const mode = s.mode ?? "connect";
    if (!MODES.includes(mode)) return `${where}: invalid mode`;
    out.push({ label, node, remote, days: [...new Set<string>(s.days)], connect: s.connect,
      ...(s.disconnect ? { disconnect: s.disconnect } : {}),
      mode, permanent: s.permanent === true, enabled: s.enabled !== false });
  }
  return out;
}

// ── AllStar node database (astdb.txt) ─────────────────────────────────────────
// Maps node number → "CALLSIGN City, State"
// The astdb.txt file is maintained by AllStar and contains public node info.
// Common paths: /var/www/html/allmon3/astdb.txt  or  /var/lib/asterisk/astdb.txt
// If the file isn't found, node info just shows the IP or stays blank.

const astdb = new Map<string, string>();
const ASTDB_PATHS = [
  "/var/lib/asterisk/astdb.txt",
];

function loadAstdb(): void {
  for (const p of ASTDB_PATHS) {
    if (!fs.existsSync(p)) continue;
    try {
      const lines = fs.readFileSync(p, "utf8").split("\n");
      for (const line of lines) {
        const parts = line.split("|");
        if (parts.length >= 4) {
          const info = [parts[1], parts[2], parts[3]].filter(Boolean).join(" ").trim();
          astdb.set(parts[0].trim(), info);
        }
      }
      console.log(`Loaded ${astdb.size} nodes from ${p}`);
      return;
    } catch (_) {}
  }
}
loadAstdb();

function nodeInfo(nodeNum: string): string {
  return astdb.get(nodeNum) ?? "";
}

// ── Subnode cache ─────────────────────────────────────────────────────────────
// For each remote node connected to us, we fetch what IT is connected to
// from the AllStar stats API. Results are cached for SUBNODE_TTL ms.

interface SubnodeEntry {
  node: string;
  info: string;
}

interface SubnodeCacheEntry {
  subnodes: SubnodeEntry[];
  fetchedAt: number;
}

const subnodeCache = new Map<string, SubnodeCacheEntry>();
const SUBNODE_TTL = 60_000; // 60 seconds

// Parse an AllStar stats API response into a flat list of connected node entries.
// Endpoint: https://stats.allstarlink.org/api/stats/{node}
// Response shape: { stats: { data: { linkedNodes: [ { name: number, callsign: string,
//   node_frequency: string, server: { Location: string } } ] } } }
function parseStatsResponse(data: Record<string, unknown>, selfNode: string): SubnodeEntry[] {
  const stats = data.stats as Record<string, unknown> | undefined;
  const inner = stats?.data as Record<string, unknown> | undefined;
  const linked = (inner?.linkedNodes ?? []) as Array<Record<string, unknown>>;
  const entries: SubnodeEntry[] = [];
  for (const conn of linked) {
    const n = String(conn.name ?? "").trim();
    if (!n || n === selfNode) continue;
    // Prefer astdb for consistent display; fall back to API callsign + location.
    const apiInfo = [
      String(conn.callsign ?? "").trim(),
      String((conn.server as Record<string,unknown>)?.Location ?? conn.node_frequency ?? "").trim(),
    ].filter(Boolean).join(" — ");
    entries.push({ node: n, info: nodeInfo(n) || apiInfo });
  }
  return entries;
}

async function fetchSubnodes(nodeNum: string): Promise<SubnodeEntry[]> {
  const cached = subnodeCache.get(nodeNum);
  if (cached && Date.now() - cached.fetchedAt < SUBNODE_TTL) return cached.subnodes;

  try {
    const url = `https://stats.allstarlink.org/api/stats/${nodeNum}`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(5000),
      headers: { "User-Agent": "nodewatch/1.0" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as Record<string, unknown>;
    const subnodes = parseStatsResponse(data, nodeNum);
    subnodeCache.set(nodeNum, { subnodes, fetchedAt: Date.now() });
    return subnodes;
  } catch (_) {
    return [];
  }
}

// ── Favorites cache ───────────────────────────────────────────────────────────
// /api/favorites/status is public, so results are cached to stop each request
// from fanning out into fresh calls to the AllStar stats API.

interface FavoriteStatus {
  node: string; info: string; keyed: boolean; connection_count: number;
  connections: { node: string; info: string }[]; status: "online" | "offline";
}
const favCache = new Map<string, { data: FavoriteStatus; fetchedAt: number }>();
const FAV_TTL = 30_000;

async function fetchFavorite(n: string): Promise<FavoriteStatus> {
  const inf = nodeInfo(n);
  try {
    const apiRes = await fetch(`https://stats.allstarlink.org/api/stats/${n}`, {
      signal: AbortSignal.timeout(5000),
      headers: { "User-Agent": "nodewatch/1.0" },
    });
    if (!apiRes.ok) throw new Error(`HTTP ${apiRes.status}`);
    const data   = await apiRes.json() as Record<string, unknown>;
    const stats  = data.stats as Record<string, unknown> | undefined;
    const inner  = stats?.data as Record<string, unknown> | undefined;
    const linked = (inner?.linkedNodes ?? []) as Array<Record<string, unknown>>;
    const connNodes   = linked.map(c => String(c.name ?? "").trim()).filter(Boolean);
    const apiCallsign = String(linked[0]?.callsign ?? "").trim();
    return {
      node: n,
      info: inf || apiCallsign,
      keyed: !!(inner?.keyed ?? false),
      connection_count: connNodes.length,
      connections: connNodes.slice(0, 8).map((cn) => ({ node: cn, info: nodeInfo(cn) })),
      status: "online",
    };
  } catch (_) {
    return { node: n, info: inf, keyed: false, connection_count: 0, connections: [], status: "offline" };
  }
}

// ── Session store ─────────────────────────────────────────────────────────────

interface Session { username: string; expires: number; }
const sessions = new Map<string, Session>();

// ── Mobile token store ────────────────────────────────────────────────────────
// Long-lived bearer tokens for the Android/iOS app. Persisted to config.toml.
const mobileTokens = new Map<string, MobileToken>();

function loadMobileTokens(): void {
  for (const t of cfg.mobile_tokens ?? []) {
    mobileTokens.set(t.token, t);
  }
}
loadMobileTokens();

function createSession(username: string): string {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { username, expires: Date.now() + cfg.auth.session_timeout_s * 1000 });
  return token;
}

function getSession(token: string | undefined): Session | null {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expires) { sessions.delete(token); return null; }
  return s;
}

// Drop expired sessions so the map can't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [k, s] of sessions) if (now > s.expires) sessions.delete(k);
}, 10 * 60_000);

// ── Login throttling ──────────────────────────────────────────────────────────
// After LOGIN_MAX_FAILURES bad passwords from one address inside the window,
// further attempts from it are refused until the window passes. The address
// comes from clientIp(), so clients behind a local proxy are counted separately.

const LOGIN_WINDOW_MS    = 15 * 60_000;
const LOGIN_MAX_FAILURES = 10;
const loginFailures = new Map<string, { count: number; first: number }>();

function loginBlocked(ip: string): boolean {
  const f = loginFailures.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > LOGIN_WINDOW_MS) { loginFailures.delete(ip); return false; }
  return f.count >= LOGIN_MAX_FAILURES;
}

function noteLoginFailure(ip: string): void {
  const f = loginFailures.get(ip);
  if (!f || Date.now() - f.first > LOGIN_WINDOW_MS) loginFailures.set(ip, { count: 1, first: Date.now() });
  else f.count++;
}

setInterval(() => {
  for (const [ip, f] of loginFailures) if (Date.now() - f.first > LOGIN_WINDOW_MS) loginFailures.delete(ip);
}, LOGIN_WINDOW_MS);

// The address login throttling is keyed on. A request that arrives over
// loopback came through a proxy on this host (e.g. cloudflared or a local
// reverse proxy), so the real client is taken from the header that proxy sets:
// Cf-Connecting-IP first, else the last X-Forwarded-For entry (the one the
// local proxy appended). Headers on connections from anywhere else are ignored,
// so a remote client can't pick its own address to dodge the limit.
function isLoopback(addr: string): boolean {
  return addr === "::1" || addr.startsWith("127.") || addr.startsWith("::ffff:127.");
}

function clientIp(req: http.IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!isLoopback(peer)) return peer;
  const cf = String(req.headers["cf-connecting-ip"] ?? "").trim();
  if (net.isIP(cf)) return cf;
  const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const last = xff[xff.length - 1] ?? "";
  if (net.isIP(last)) return last;
  return peer;
}

// Constant-time comparison (hashing first makes the lengths equal).
function safeEqual(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// "ok" | "blocked" | "bad" — counts the failure when the password is wrong.
function checkCredentials(req: http.IncomingMessage, body: Record<string, unknown>): "ok" | "blocked" | "bad" {
  const ip = clientIp(req);
  if (loginBlocked(ip)) return "blocked";
  const userOk = safeEqual(body.username, cfg.auth.username);
  const passOk = safeEqual(body.password, cfg.auth.password);
  if (userOk && passOk) { loginFailures.delete(ip); return "ok"; }
  noteLoginFailure(ip);
  return "bad";
}

function mustChangePassword(): boolean {
  return cfg.auth.password === DEFAULT_PASSWORD;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k) out[k.trim()] = decodeURIComponent(rest.join("=").trim());
  }
  return out;
}

function sessionFromReq(req: http.IncomingMessage): Session | null {
  return getSession(parseCookies(req.headers.cookie)["asl_session"]);
}

// ── Provision token store ─────────────────────────────────────────────────────
// One-time tokens for the remote node auto-provisioning flow.
// Each token holds an AES-256-CBC key+IV; expires in 10 minutes and can only
// be used once. The remote node script encrypts credentials with the key and
// POSTs them to /api/provision/register for decryption and config save.

interface ProvisionToken { keyHex: string; ivHex: string; expiresAt: number; used: boolean; }
const provisionTokens = new Map<string, ProvisionToken>();

function newProvisionToken(): { tokenId: string; keyHex: string; ivHex: string } {
  const tokenId = crypto.randomUUID();
  const keyHex  = crypto.randomBytes(32).toString("hex");
  const ivHex   = crypto.randomBytes(16).toString("hex");
  provisionTokens.set(tokenId, { keyHex, ivHex, expiresAt: Date.now() + 10 * 60_000, used: false });
  for (const [k, v] of provisionTokens) {
    if (v.expiresAt < Date.now()) provisionTokens.delete(k);
  }
  return { tokenId, keyHex, ivHex };
}

// ── Network info ──────────────────────────────────────────────────────────────
// Internal IP: first non-loopback IPv4 from OS network interfaces.
// External IPs: fetched from icanhazip.com, cached for 5 minutes.

function getInternalIp(): string {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      if (iface.family === "IPv4" && !iface.internal) return iface.address;
    }
  }
  return "";
}

interface NetCache { ipv4: string; ipv6: string; fetchedAt: number; }
let netCache: NetCache | null = null;

async function getExternalIps(): Promise<{ ipv4: string; ipv6: string }> {
  if (netCache && Date.now() - netCache.fetchedAt < 5 * 60_000) {
    return { ipv4: netCache.ipv4, ipv6: netCache.ipv6 };
  }
  const [v4, v6] = await Promise.allSettled([
    fetch("https://ipv4.icanhazip.com", { signal: AbortSignal.timeout(5000) })
      .then(r => r.text()).then(t => t.trim()),
    fetch("https://ipv6.icanhazip.com", { signal: AbortSignal.timeout(5000) })
      .then(r => r.text()).then(t => t.trim()),
  ]);
  const result = {
    ipv4: v4.status === "fulfilled" ? v4.value : "",
    ipv6: v6.status === "fulfilled" ? v6.value : "",
  };
  netCache = { ...result, fetchedAt: Date.now() };
  return result;
}

// ── AMI connection pool ───────────────────────────────────────────────────────

interface HostConn {
  socket: import("node:net").Socket | null;
  _connecting: Promise<void> | null;
  client: AMIClient;
  nodeCfg: NodeConfig;
}
const hostConns = new Map<string, HostConn>();

async function ensureConnected(nodeCfg: NodeConfig): Promise<HostConn> {
  const key = nodeCfg.host;
  let conn = hostConns.get(key);
  if (!conn) {
    const client = new AMIClient(nodeCfg.host, cfg.server.ami_connect_timeout_s, cfg.server.ami_read_timeout_s);
    conn = { socket: null, _connecting: null, client, nodeCfg };
    hostConns.set(key, conn);
  }
  if (conn.socket && !conn.socket.destroyed) return conn;

  // If a connect attempt is already in flight, wait for it rather than opening
  // a second TCP socket to Asterisk (which would accumulate orphaned connections).
  if (!conn._connecting) {
    conn._connecting = (async () => {
      try {
        conn!.socket = await conn!.client.connect(nodeCfg.user, nodeCfg.password);
        conn!.socket.on("error", () => { conn!.socket = null; });
        conn!.socket.on("close",  () => { conn!.socket = null; });
        console.log(`AMI connected: ${key} (node ${nodeCfg.node})`);
      } catch (err) {
        conn!.socket = null;
        throw err;
      } finally {
        conn!._connecting = null;
      }
    })();
  }
  await conn._connecting;
  return conn;
}

// ── AMI event stream (console output) ────────────────────────────────────────
// A second AMI connection per host, logged in with EVENTS: on, captures
// VerboseMessage and other AMI events for the Console tab.

const CONSOLE_MAX = 500;
const consoleHistory = new Map<string, string[]>();  // nodeStr → recent lines

interface EventConn {
  socket: import("node:net").Socket | null;
  cleanup: (() => void) | null;
  client: AMIClient;
  nodeCfg: NodeConfig;
}
const eventConns = new Map<string, EventConn>();

function handleAmiEvent(node: string, fields: Record<string, string>): void {
  const event = fields["Event"];
  if (!event) return;

  let text: string;
  if (event === "VerboseMessage") {
    text = fields["Output"] ?? "";
  } else {
    const parts = [event];
    for (const k of ["Channel", "Peer", "Cause-txt", "Description", "Privilege"]) {
      if (fields[k]) parts.push(`${k}=${fields[k]}`);
    }
    text = parts.join("  ");
  }
  if (!text.trim()) return;

  const line = `[${new Date().toISOString().slice(11, 19)}] ${text}`;
  const hist = consoleHistory.get(node) ?? [];
  hist.push(line);
  if (hist.length > CONSOLE_MAX) hist.shift();
  consoleHistory.set(node, hist);
  broadcastAuthed("console_line", { node, text: line });
}

function startEventStreams(): void {
  for (const nodeCfg of cfg.nodes) {
    const nodeStr = String(nodeCfg.node);
    const key = nodeCfg.host;
    const client = new AMIClient(nodeCfg.host, cfg.server.ami_connect_timeout_s, cfg.server.ami_read_timeout_s);
    const conn: EventConn = { socket: null, cleanup: null, client, nodeCfg };
    eventConns.set(key, conn);

    const connect = async () => {
      try {
        conn.socket = await client.connectEvents(nodeCfg.user, nodeCfg.password);
        conn.socket.on("error", () => { conn.cleanup?.(); conn.socket = null; setTimeout(connect, 5_000); });
        conn.socket.on("close",  () => { conn.cleanup?.(); conn.socket = null; setTimeout(connect, 5_000); });
        try { await client.command(conn.socket, "core set verbose 3"); } catch (_) {}
        conn.cleanup = client.listenEvents(conn.socket, (f) => handleAmiEvent(nodeStr, f));
        console.log(`AMI event stream: ${key} (node ${nodeStr})`);
      } catch (err) {
        console.warn(`AMI event stream failed for ${key}:`, (err as Error).message);
        setTimeout(connect, 10_000);
      }
    };
    connect();
  }
}

// ── SSE broadcaster ───────────────────────────────────────────────────────────

interface SSEClient { res: http.ServerResponse; authed: boolean; }
const sseClients = new Set<SSEClient>();
const SSE_MAX_CLIENTS = 200;

function sseWrite(client: SSEClient, event: string, data: unknown): void {
  try { client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
  catch (_) { sseClients.delete(client); }
}

function broadcast(event: string, data: unknown): void {
  for (const c of sseClients) sseWrite(c, event, data);
}

// Sends the full payload to logged-in clients and a reduced one to everyone else.
function broadcastSplit(event: string, authedData: unknown, publicData: unknown): void {
  for (const c of sseClients) sseWrite(c, event, c.authed ? authedData : publicData);
}

// Peer IP addresses are only shown to logged-in users.
function publicStatus(s: NodeStatusFull): NodeStatusFull {
  return { ...s, connections: s.connections.map((c) => ({ ...c, ip: "" })) };
}

// Ends every logged-in SSE stream; browsers reconnect on their own and are
// re-checked against the current sessions (used after a password change).
function dropAuthedSseClients(): void {
  for (const c of sseClients) {
    if (!c.authed) continue;
    sseClients.delete(c);
    try { c.res.end(); } catch (_) {}
  }
}

function broadcastAuthed(event: string, data: unknown): void {
  for (const c of sseClients) if (c.authed) sseWrite(c, event, data);
}

// ── Extended status type (status + subnodes + info) ───────────────────────────

export interface NodeConnFull extends NodeConn {
  info: string;
  subnodes: SubnodeEntry[];
}

export interface NodeStatusFull {
  node: string;
  cos_keyed: boolean;
  tx_keyed: boolean;
  connections: NodeConnFull[];
  error?: string;
}

// ── Poll loop ─────────────────────────────────────────────────────────────────

const lastStatus = new Map<string, NodeStatusFull>();
let pollInProgress = false;

async function pollNodes(): Promise<void> {
  if (pollInProgress) return;
  pollInProgress = true;
  try { await _pollNodes(); } finally { pollInProgress = false; }
}

async function _pollNodes(): Promise<void> {
  for (const nodeCfg of cfg.nodes) {
    const nodeStr = String(nodeCfg.node);
    try {
      const conn = await ensureConnected(nodeCfg);
      if (!conn.socket) continue;

      const status = await conn.client.getNodeStatus(conn.socket, nodeStr);

      // Enrich connections with info from astdb and subnodes from stats API
      const connsFull: NodeConnFull[] = await Promise.all(
        status.connections.map(async (c) => {
          const subnodes = c.node !== "1" ? await fetchSubnodes(c.node) : [];
          return { ...c, info: nodeInfo(c.node), subnodes };
        })
      );

      const full: NodeStatusFull = {
        node: status.node,
        cos_keyed: status.cos_keyed,
        tx_keyed: status.tx_keyed,
        connections: connsFull,
      };

      // Push full status only when something structurally changed (ignore volatile
      // timing fields — those travel via node_times so the diff stays stable).
      const stripTiming = (f: NodeStatusFull) => ({
        ...f,
        connections: f.connections.map(({ elapsed: _e, last_keyed: _lk, ...rest }) => rest),
      });
      const prev = JSON.stringify(lastStatus.get(nodeStr) ? stripTiming(lastStatus.get(nodeStr)!) : null);
      const curr = JSON.stringify(stripTiming(full));
      if (prev !== curr) {
        lastStatus.set(nodeStr, full);
        broadcastSplit("node_status", full, publicStatus(full));
      }

      // Always push timing so clients can tick their live counters
      broadcast("node_times", {
        node: nodeStr,
        connections: connsFull.map((c) => ({
          node: c.node,
          elapsed: c.elapsed,
          last_keyed: c.last_keyed,
        })),
      });
    } catch (err) {
      // Raw errors can include AMI host addresses — keep them for logged-in users.
      broadcastSplit("node_error",
        { node: nodeStr, error: (err as Error).message },
        { node: nodeStr, error: "Node unavailable" });
    }
  }
}

function localDayTime(tz: string): { day: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? "0";
  const rawHour = get("hour");
  const hour = rawHour === "24" ? "00" : rawHour.padStart(2, "0");
  return {
    day: get("weekday").toLowerCase().slice(0, 3),
    time: `${hour}:${get("minute").padStart(2, "0")}`,
  };
}

function runScheduler(): void {
  const ilinkCodes: Record<string, [number, number]> = {
    connect: [3, 13], monitor: [2, 12], localmonitor: [8, 18],
  };

  setInterval(async () => {
    const tz = cfg.display.timezone ?? "America/New_York";
    const { day, time } = localDayTime(tz);

    for (const sched of cfg.schedules ?? []) {
      if (!sched.enabled) continue;
      if (!Array.isArray(sched.days) || !sched.days.includes(day)) continue;

      if (time === sched.connect) {
        const nodeCfg = cfg.nodes.find(n => n.node === sched.node);
        if (!nodeCfg) {
          console.warn(`Scheduler: node ${sched.node} not in config ("${sched.label}")`);
          continue;
        }
        const [temp, perm] = ilinkCodes[sched.mode ?? "connect"] ?? ilinkCodes.connect;
        const code = sched.permanent ? perm : temp;
        try {
          const conn = await ensureConnected(nodeCfg);
          await conn.client.ilink(conn.socket!, String(sched.node), String(sched.remote), code);
          console.log(`Scheduler: connected ${sched.node} → ${sched.remote} ("${sched.label}")`);
        } catch (err) {
          console.error(`Scheduler: connect failed for "${sched.label}":`, (err as Error).message);
        }
      }

      if (sched.disconnect && time === sched.disconnect) {
        const nodeCfg = cfg.nodes.find(n => n.node === sched.node);
        if (!nodeCfg) continue;
        const code = sched.permanent ? 11 : 1;
        try {
          const conn = await ensureConnected(nodeCfg);
          await conn.client.ilink(conn.socket!, String(sched.node), String(sched.remote), code);
          console.log(`Scheduler: disconnected ${sched.node} ↔ ${sched.remote} ("${sched.label}")`);
        } catch (err) {
          console.error(`Scheduler: disconnect failed for "${sched.label}":`, (err as Error).message);
        }
      }
    }
  }, 60_000);
}

setInterval(pollNodes, cfg.server.poll_interval_ms);
pollNodes();
runScheduler();
startEventStreams();

// SSE keepalive — comment sent every 25 s prevents NAT/proxy idle timeouts
setInterval(() => {
  for (const c of sseClients) {
    try { c.res.write(": keepalive\n\n"); }
    catch (_) { sseClients.delete(c); }
  }
}, 25_000);

// ── Static file server ────────────────────────────────────────────────────────

const MIME: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".ico": "image/x-icon",
  ".png": "image/png", ".svg": "image/svg+xml",
};
const publicDir = new URL("./public", import.meta.url).pathname;

function serveStatic(res: http.ServerResponse, filePath: string): void {
  const mime = MIME[path.extname(filePath)] ?? "application/octet-stream";
  let content: Buffer;
  try { content = fs.readFileSync(filePath); }
  catch (_) { res.writeHead(404); res.end("Not found"); return; }
  res.writeHead(200, { "Content-Type": mime });
  res.end(content);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const MAX_BODY_BYTES = 256 * 1024;

// Reads a JSON object body. Only application/json is accepted: browsers can't
// send that cross-site without a CORS preflight, which blocks form-based CSRF.
function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      if (tooBig) return;                       // keep draining, stop buffering
      size += c.length;
      if (size > MAX_BODY_BYTES) { tooBig = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on("error", reject);
    req.on("end", () => {
      if (tooBig) return reject(new HttpError(413, "Request body too large"));
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
        return reject(new HttpError(415, "Content-Type must be application/json"));
      }
      let v: unknown;
      try { v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
      catch (_) { return reject(new HttpError(400, "Invalid JSON")); }
      if (!v || typeof v !== "object" || Array.isArray(v)) return reject(new HttpError(400, "Body must be a JSON object"));
      resolve(v as Record<string, any>);
    });
  });
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
};

function isHttps(req: http.IncomingMessage): boolean {
  return req.headers["x-forwarded-proto"] === "https";
}

function sessionCookie(req: http.IncomingMessage, token: string): string {
  return `asl_session=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${cfg.auth.session_timeout_s}` +
    (isHttps(req) ? "; Secure" : "");
}

function tokenFromReq(req: http.IncomingMessage): string | undefined {
  const auth = req.headers["authorization"];
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  return undefined;
}

function isAuthedReq(req: http.IncomingMessage): boolean {
  const bearer = tokenFromReq(req);
  if (bearer && mobileTokens.has(bearer)) return true;
  return !!sessionFromReq(req);
}

// Every authenticated action is refused until the default password is changed;
// only /api/change-password (cookie session) works in that state.
function requireAuth(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (!isAuthedReq(req)) { json(res, 401, { error: "Not logged in" }); return false; }
  if (mustChangePassword()) {
    json(res, 403, { error: "Change the default password first", must_change_password: true });
    return false;
  }
  return true;
}

// ── HTTP server ───────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  try {
    await handleRequest(req, res);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(`${req.method} ${req.url}:`, err);
    if (!res.headersSent) {
      res.setHeader("Connection", "close");
      json(res, status, { error: err instanceof HttpError ? err.message : "Internal server error" });
    } else {
      res.end();
    }
  }
});

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url      = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;

  // Reject cross-origin state-changing requests outright (CSRF defence in depth).
  if (pathname.startsWith("/api/") && req.method !== "GET" && req.method !== "HEAD") {
    const origin = req.headers.origin;
    if (origin && origin !== "null") {
      let originHost = "";
      try { originHost = new URL(origin).host; } catch (_) {}
      if (originHost !== req.headers.host) { json(res, 403, { error: "Cross-origin request refused" }); return; }
    } else if (origin === "null") {
      json(res, 403, { error: "Cross-origin request refused" }); return;
    }
  }

  // ── Auth ──────────────────────────────────────────────────────────────────

  if (pathname === "/api/login" && req.method === "POST") {
    const body = await readBody(req);
    const result = checkCredentials(req, body);
    if (result === "ok") {
      const token = createSession(cfg.auth.username);
      res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": sessionCookie(req, token) });
      res.end(JSON.stringify({ ok: true }));
    } else if (result === "blocked") {
      json(res, 429, { error: "Too many failed logins — try again later" });
    } else {
      json(res, 401, { error: "Invalid credentials" });
    }
    return;
  }

  if (pathname === "/api/logout" && req.method === "POST") {
    const token = parseCookies(req.headers.cookie)["asl_session"];
    if (token) sessions.delete(token);
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": "asl_session=; HttpOnly; Path=/; Max-Age=0",
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (pathname === "/api/token" && req.method === "POST") {
    const body = await readBody(req);
    const result = checkCredentials(req, body);
    if (result === "blocked") { json(res, 429, { error: "Too many failed logins — try again later" }); return; }
    if (result !== "ok")      { json(res, 401, { error: "Invalid credentials" }); return; }
    if (mustChangePassword()) {
      json(res, 403, { error: "Change the default password in the web UI first", must_change_password: true });
      return;
    }
    const token = crypto.randomBytes(32).toString("hex");
    const label = (str(body.label) || "Mobile").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 64);
    const entry: MobileToken = { token, label, created: Date.now() };
    mobileTokens.set(token, entry);
    cfg.mobile_tokens = [...(cfg.mobile_tokens ?? []), entry];
    saveConfig(cfg);
    json(res, 200, { token });
    return;
  }

  if (pathname === "/api/token" && req.method === "DELETE") {
    const bearer = tokenFromReq(req);
    if (!bearer || !mobileTokens.has(bearer)) {
      json(res, 401, { error: "Not logged in" });
      return;
    }
    mobileTokens.delete(bearer);
    cfg.mobile_tokens = (cfg.mobile_tokens ?? []).filter(t => t.token !== bearer);
    saveConfig(cfg);
    json(res, 200, { ok: true });
    return;
  }

  // ── Public read-only endpoints ────────────────────────────────────────────

  if (pathname === "/api/session") {
    const s = sessionFromReq(req);
    json(res, 200, {
      logged_in: !!s,
      username: s?.username ?? null,
      must_change_password: !!s && mustChangePassword(),
    });
    return;
  }

  // Changing the password logs out every other browser session and revokes
  // every mobile token; the caller gets a fresh session cookie.
  if (pathname === "/api/change-password" && req.method === "POST") {
    const s = sessionFromReq(req);
    if (!s) { json(res, 401, { error: "Not logged in" }); return; }
    const body = await readBody(req);
    const ip = clientIp(req);
    if (loginBlocked(ip)) { json(res, 429, { error: "Too many failed attempts — try again later" }); return; }
    if (!safeEqual(body.current_password, cfg.auth.password)) {
      noteLoginFailure(ip);
      json(res, 400, { error: "Current password is incorrect" }); return;
    }
    const newPw = plainText(body.new_password, 128);
    if (newPw === null) {
      json(res, 400, { error: "New password must be at most 128 characters with no control characters" }); return;
    }
    if (newPw.length < 8) {
      json(res, 400, { error: "New password must be at least 8 characters" }); return;
    }
    if (newPw === cfg.auth.password || newPw === DEFAULT_PASSWORD) {
      json(res, 400, { error: "New password must differ from the current and default passwords" }); return;
    }
    const prevPassword = cfg.auth.password;
    const prevTokens   = cfg.mobile_tokens;
    cfg.auth.password  = newPw;
    cfg.mobile_tokens  = [];
    try {
      saveConfig(cfg, true);
    } catch (err) {
      cfg.auth.password = prevPassword;
      cfg.mobile_tokens = prevTokens;
      console.error("Failed to persist password change:", err);
      json(res, 500, { error: "Could not save config.toml — password not changed" }); return;
    }
    mobileTokens.clear();
    sessions.clear();
    dropAuthedSseClients();
    const token = createSession(cfg.auth.username);
    res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": sessionCookie(req, token) });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // GET /api/provision/token — generate a one-time AES key for remote provisioning
  if (pathname === "/api/provision/token" && req.method === "GET") {
    if (!requireAuth(req, res)) return;
    const { tokenId, keyHex, ivHex } = newProvisionToken();
    // The URL ends up inside a shell command, so only accept a plain host[:port].
    const hostHdr   = String(req.headers.host ?? "");
    const host      = HOST_RE.test(hostHdr) ? hostHdr : `${getInternalIp() || "localhost"}:${cfg.server.port}`;
    const serverUrl = `${isHttps(req) ? "https" : "http"}://${host}`;
    let scriptSha256 = "";
    try {
      const script = fs.readFileSync(new URL("./provision.sh", import.meta.url).pathname);
      scriptSha256 = crypto.createHash("sha256").update(script).digest("hex");
    } catch (_) {}
    json(res, 200, { token_id: tokenId, key_hex: keyHex, iv_hex: ivHex, server_url: serverUrl,
      script_sha256: scriptSha256, expires_in: 600 });
    return;
  }

  // GET /api/provision/script — serve the bash provisioning script (public)
  if (pathname === "/api/provision/script" && req.method === "GET") {
    const scriptPath = new URL("./provision.sh", import.meta.url).pathname;
    try {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(fs.readFileSync(scriptPath, "utf8"));
    } catch (_) { res.writeHead(404); res.end("Not found"); }
    return;
  }

  // POST /api/provision/register — decrypt node credentials and add to config
  if (pathname === "/api/provision/register" && req.method === "POST") {
    const body    = await readBody(req);
    const tokenId = str(body.token_id);
    const token   = tokenId ? provisionTokens.get(tokenId) : undefined;
    // One attempt per token, successful or not, so a failed decrypt can't be
    // retried (no padding-oracle style probing of the CBC payload).
    if (token) provisionTokens.delete(tokenId);
    if (!token || token.used || Date.now() > token.expiresAt) {
      json(res, 401, { error: "Invalid, expired, or already-used token" }); return;
    }
    token.used = true;
    let data: { nodes?: unknown };
    try {
      const key   = Buffer.from(token.keyHex, "hex");
      const iv    = Buffer.from(token.ivHex,  "hex");
      const enc   = Buffer.from(str(body.payload), "base64");
      const dec   = crypto.createDecipheriv("aes-256-cbc", key, iv);
      const plain = Buffer.concat([dec.update(enc), dec.final()]);
      data = JSON.parse(plain.toString("utf8"));
    } catch (_) {
      json(res, 400, { error: "Could not decrypt payload — generate a new command and try again" }); return;
    }
    if (!Array.isArray(data?.nodes) || data.nodes.length === 0) {
      json(res, 400, { error: "No nodes in payload" }); return;
    }
    let added = 0;
    for (const n of data.nodes as Array<Record<string, unknown>>) {
      const num      = intInRange(n?.node, 1, 9_999_999);
      const host     = plainText(n?.host, 260);
      const user     = plainText(n?.user, 64);
      const password = plainText(n?.password, 128);
      const label    = plainText(n?.label ?? "", 64) ?? "";
      if (num === null || !host || !HOST_RE.test(host) || !user || !password) continue;
      if (cfg.nodes.find(x => x.node === num)) continue;
      cfg.nodes.push({ node: num, host, user, password, label, private: false, stream_url: "", website_url: "" });
      added++;
    }
    saveConfig(cfg, true);
    console.log(`Provision: added ${added} node(s) via remote script`);
    json(res, 200, { ok: true, message: `${added} node(s) added.`, added });
    return;
  }

  if (pathname === "/api/time") {
    json(res, 200, {
      unix_ms:    Date.now() + ntpOffsetMs,
      offset_ms:  ntpOffsetMs,
      ntp_server: ntpServer,
      synced_at:  ntpSyncedAt,
    });
    return;
  }

  if (pathname === "/api/network") {
    const ext = await getExternalIps();
    json(res, 200, {
      internal:      getInternalIp(),
      external_ipv4: ext.ipv4,
      external_ipv6: ext.ipv6,
    });
    return;
  }

  if (pathname === "/api/config") {
    json(res, 200, {
      display: cfg.display,
      nodes: cfg.nodes.map((n) => ({
        node: n.node, label: n.label ?? "", private: n.private ?? false,
        stream_url: n.stream_url ?? "", website_url: n.website_url ?? "",
      })),
      commands: cfg.commands,
    });
    return;
  }

  if (pathname === "/api/schedules" && req.method === "GET") {
    const list = (cfg.schedules ?? []).map((s, i) => ({ ...s, id: i }));
    json(res, 200, { schedules: list });
    return;
  }

  if (pathname === "/api/console/history" && req.method === "GET") {
    if (!requireAuth(req, res)) return;
    const node = url.searchParams.get("node") ?? "";
    json(res, 200, { node, lines: consoleHistory.get(node) ?? [] });
    return;
  }

  // ── Favorites status (public) ─────────────────────────────────────────────
  // Returns live data for each node in cfg.favorites.nodes by querying the
  // AllStar stats API. Results are not cached here — the client polls at its
  // own preferred interval (typically 30 s).

  if (pathname === "/api/favorites/status" && req.method === "GET") {
    const favNums = cfg.favorites?.nodes ?? [];
    const results = await Promise.all(
      favNums.map(async (nodeNum: number) => {
        const n   = String(nodeNum);
        const hit = favCache.get(n);
        if (hit && Date.now() - hit.fetchedAt < FAV_TTL) return hit.data;
        const data = await fetchFavorite(n);
        favCache.set(n, { data, fetchedAt: Date.now() });
        return data;
      })
    );
    json(res, 200, results);
    return;
  }

  // ── Settings (auth required) ──────────────────────────────────────────────
  // Passwords and mobile tokens never leave the server: the admin password has
  // its own endpoint, and AMI passwords are write-only (blank = unchanged).

  if (pathname === "/api/settings" && req.method === "GET") {
    if (!requireAuth(req, res)) return;
    const { mobile_tokens: _t, ...rest } = cfg;
    json(res, 200, {
      ...rest,
      auth:  { username: cfg.auth.username, session_timeout_s: cfg.auth.session_timeout_s },
      nodes: cfg.nodes.map((n) => ({ ...n, password: "" })),
      mobile_token_count: cfg.mobile_tokens?.length ?? 0,
    });
    return;
  }

  // ── SSE stream ────────────────────────────────────────────────────────────

  if (pathname === "/api/sse") {
    if (sseClients.size >= SSE_MAX_CLIENTS) { json(res, 503, { error: "Too many live connections" }); return; }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    const sseAuthed = isAuthedReq(req) && !mustChangePassword();
    // Send current known state immediately so page isn't blank on load
    for (const status of lastStatus.values()) {
      const data = sseAuthed ? status : publicStatus(status);
      res.write(`event: node_status\ndata: ${JSON.stringify(data)}\n\n`);
    }
    // Replay console ring buffer — authenticated clients only
    if (sseAuthed) {
      for (const [node, lines] of consoleHistory) {
        for (const text of lines) {
          res.write(`event: console_line\ndata: ${JSON.stringify({ node, text })}\n\n`);
        }
      }
    }
    const client: SSEClient = { res, authed: sseAuthed };
    sseClients.add(client);
    req.on("close", () => sseClients.delete(client));
    return;
  }

  // ── Authenticated action endpoints ────────────────────────────────────────

  if (pathname.startsWith("/api/") && req.method === "POST") {

    // Settings save — validated, then written to config.toml (backup first).
    // Some changes (port, bind host, nodes) take effect after a restart.
    if (pathname === "/api/settings") {
      if (!requireAuth(req, res)) return;
      const result = validateSettings(await readBody(req), cfg);
      if (typeof result === "string") { json(res, 400, { error: result }); return; }
      saveConfig(result, true);
      Object.assign(cfg, result);
      json(res, 200, { ok: true, message: "Config saved." });
      return;
    }

    // Favorites add / remove — update cfg in memory AND rewrite config.toml.
    // No restart needed; the favorites list is read fresh on each /api/favorites/status call.
    if (pathname === "/api/favorites/add" || pathname === "/api/favorites/remove") {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      const node = intInRange(body.node, 1, 9_999_999);
      if (node === null) { json(res, 400, { error: "Invalid node number" }); return; }
      if (!cfg.favorites) cfg.favorites = { nodes: [] };
      if (pathname === "/api/favorites/add") {
        if (!cfg.favorites.nodes.includes(node)) {
          if (cfg.favorites.nodes.length >= 100) { json(res, 400, { error: "At most 100 favorites" }); return; }
          cfg.favorites.nodes.push(node);
        }
      } else {
        cfg.favorites.nodes = cfg.favorites.nodes.filter((n) => n !== node);
      }
      saveConfig(cfg);
      json(res, 200, { ok: true, nodes: cfg.favorites.nodes });
      return;
    }

    if (pathname === "/api/schedules") {
      if (!requireAuth(req, res)) return;
      const body = await readBody(req);
      const result = validateSchedules(body.schedules, cfg);
      if (typeof result === "string") { json(res, 400, { error: result }); return; }
      cfg.schedules = result;
      saveConfig(cfg, true);
      json(res, 200, { ok: true });
      return;
    }

    if (!requireAuth(req, res)) return;
    const body = await readBody(req);

    const localNode = str(body.local_node);
    if (!localNode) { json(res, 400, { error: "local_node is required" }); return; }

    const nodeCfg = cfg.nodes.find((n) => String(n.node) === localNode);
    if (!nodeCfg) { json(res, 400, { error: `Node ${localNode} not in config.toml` }); return; }

    const permanent = body.permanent === true || body.permanent === "true";

    if (pathname === "/api/connect") {
      const remoteNode = str(body.remote_node).trim();
      const mode       = str(body.mode) || "connect";
      if (!NODE_RE.test(remoteNode)) { json(res, 400, { error: "remote_node must be a node number" }); return; }
      if (!MODES.includes(mode))     { json(res, 400, { error: "mode must be connect, monitor or localmonitor" }); return; }
      // ilink codes: connect=3/13  monitor=2/12  localmonitor=8/18
      const codes: Record<string, [number, number]> = {
        connect: [3, 13], monitor: [2, 12], localmonitor: [8, 18],
      };
      const [temp, perm] = codes[mode];
      try {
        const conn = await ensureConnected(nodeCfg);
        await conn.client.ilink(conn.socket!, localNode, remoteNode, permanent ? perm : temp);
        json(res, 200, { ok: true, message: `${mode} ${localNode} → ${remoteNode}` });
      } catch (err) { json(res, 500, { error: String(err) }); }
      return;
    }

    if (pathname === "/api/disconnect") {
      const remoteNode = str(body.remote_node).trim();
      if (!NODE_RE.test(remoteNode)) { json(res, 400, { error: "remote_node must be a node number" }); return; }
      // ilink 1 = temporary disconnect, 11 = permanent
      try {
        const conn = await ensureConnected(nodeCfg);
        await conn.client.ilink(conn.socket!, localNode, remoteNode, permanent ? 11 : 1);
        json(res, 200, { ok: true, message: `disconnect ${localNode} ↔ ${remoteNode}` });
      } catch (err) { json(res, 500, { error: String(err) }); }
      return;
    }

    if (pathname === "/api/dtmf") {
      const digits = str(body.digits).trim();
      if (!DTMF_RE.test(digits)) { json(res, 400, { error: "digits may only contain 0-9, *, # and A-D (max 32)" }); return; }
      try {
        const conn = await ensureConnected(nodeCfg);
        await conn.client.dtmf(conn.socket!, localNode, digits);
        json(res, 200, { ok: true, message: `DTMF ${digits} → node ${localNode}` });
      } catch (err) { json(res, 500, { error: String(err) }); }
      return;
    }

    if (pathname === "/api/command") {
      const cmdTemplate = str(body.command);
      if (!cmdTemplate) { json(res, 400, { error: "command is required" }); return; }
      // Whitelist: command must be in config.toml [[commands]]
      const allowed = cfg.commands.find((c) => c.command === cmdTemplate);
      if (!allowed) { json(res, 403, { error: "Command not in config.toml [[commands]] list" }); return; }
      const cmdString = cmdTemplate.replace(/%node%/g, localNode);

      // shell: prefix — run as a shell command instead of through AMI.
      // Only commands already in config.toml can get here (see validateSettings).
      if (cmdString.startsWith("shell:")) {
        const shellCmd = cmdString.slice(6).trim();
        const output = await new Promise<string>((resolve) => {
          exec(shellCmd, { timeout: 30_000 }, (err, stdout, stderr) => {
            resolve((stdout + stderr).trim() || (err ? err.message : "Done."));
          });
        });
        json(res, 200, { ok: true, output });
        return;
      }

      try {
        const conn = await ensureConnected(nodeCfg);
        const output = await conn.client.command(conn.socket!, cmdString);
        json(res, 200, { ok: true, output });
      } catch (err) { json(res, 500, { error: String(err) }); }
      return;
    }

    json(res, 404, { error: "Unknown endpoint" });
    return;
  }

  // ── Static files ──────────────────────────────────────────────────────────

  if (req.method !== "GET" && req.method !== "HEAD") { json(res, 405, { error: "Method not allowed" }); return; }
  const filePath = path.join(publicDir, pathname === "/" ? "index.html" : pathname);
  if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) { res.writeHead(403); res.end("Forbidden"); return; }
  serveStatic(res, filePath);
}

server.listen(cfg.server.port, cfg.server.host, () => {
  console.log(`AllStar Monitor running at http://${cfg.server.host}:${cfg.server.port}`);
  console.log(`Monitoring ${cfg.nodes.length} node(s): ${cfg.nodes.map((n) => n.node).join(", ")}`);
  if (mustChangePassword()) console.warn("WARNING: default password in use — log in and change it; all actions are locked until you do.");
});

// Prevent uncaught exceptions (e.g. double-response bugs) from crashing the process
process.on("uncaughtException", (err) => console.error("Uncaught exception:", err.message));
process.on("unhandledRejection", (err) => console.error("Unhandled rejection:", err));
