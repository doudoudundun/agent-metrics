import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  antigravityLimitIdForModel,
  type PersonalQuotaAccount,
  type PersonalQuotaFamily,
  type PersonalQuotaTokens
} from "@agent-metrics/contracts";
import type { SqliteDatabaseLike } from "./domain-types.js";
import {
  readAntigravityManagerQuotaAccounts,
  resolveCredentialRoots,
  type AntigravityCredentialOptions
} from "./official-key-usage-antigravity-auth.js";
import { parseAntigravityManagerQuota } from "./official-key-usage-antigravity-quota.js";
import { normalizeEpochMs, readFiniteNumber } from "./official-key-usage-antigravity-values.js";
import { andWhere, buildTimeWindow } from "./query-support.js";
import { resolveTimeScope, type ResolvedTimeScope } from "./time-scope.js";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const LOG_NAME = /^acp-server-(\d{4})(\d{2})\d{2}_\d{6}-\d+\.log$/u;
const LOG_TIMESTAMP = /^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\d*\s/u;
const LOG_ACCOUNT = /\] OAuth: authenticated successfully as ([^\s,@]+@[^\s,@]+)/u;
const LOG_REQUEST = /\] Sending user message to conversation ([0-9a-f-]{36})\b/iu;
// Use the source/time index even when the selected time window is unbounded.
const ANTIGRAVITY_INCREMENT = `u.usage_measurement = 'increment' AND u.source_instance_id IN (
  SELECT source_instance_id FROM source_instances WHERE source_vendor = 'antigravity'
)`;

type AccountTokens = PersonalQuotaTokens & { accountId: string | null; accountLabel: string | null };
type QuotaWindowUsage = PersonalQuotaTokens & {
  timestamp: string;
  modelId: string | null;
  accountId: string;
};
type PendingUsage = { eventId: string; sessionId: string; timestamp: string };
type RequestWindow = { email: string; from: number; to: number };
type AccountLog = { email: string; requests: Map<string, number>; until: number };
type CachedLog = { signature: string; log: AccountLog | null };
let cachedLogs = new Map<string, CachedLog>();

export function initializeAntigravityUsageAccounts(db: SqliteDatabaseLike): void {
  db.exec(`CREATE TABLE IF NOT EXISTS antigravity_usage_accounts (
    event_id TEXT PRIMARY KEY REFERENCES usage_events (event_id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    account_label TEXT NOT NULL
  )`);
}

/** Capture while the ACP logs are available. Idempotent on resync or replay. */
export function captureAntigravityUsageAccounts(
  db: SqliteDatabaseLike,
  now: Date = new Date(),
  options: AntigravityCredentialOptions = {}
): void {
  const pending = db.prepare<PendingUsage>(`SELECT u.event_id AS eventId, u.session_id AS sessionId, u.occurred_at AS timestamp
    FROM usage_events AS u
    LEFT JOIN antigravity_usage_accounts AS a ON a.event_id = u.event_id
    WHERE u.source_vendor = 'antigravity' AND u.usage_source = 'antigravity-acp'
      AND u.usage_measurement = 'increment' AND u.occurred_at >= ? AND a.event_id IS NULL`
  ).all(new Date(now.getTime() - WEEK_MS).toISOString());
  if (pending.length === 0) return;

  const paths = resolveCredentialRoots(options);
  const roots = listEntries(paths.providersRoot).map((profile) => join(paths.providersRoot, profile, "antigravity-acp"));
  if (paths.cliHome !== null) roots.push(paths.cliHome);
  const requestWindows = readRequestWindows(roots);
  const insert = db.prepare(`INSERT OR IGNORE INTO antigravity_usage_accounts (event_id, account_id, account_label)
    VALUES (?, ?, ?)`);
  db.transaction(() => {
    for (const row of pending) {
      const when = Date.parse(row.timestamp);
      const candidates = new Set(requestWindows.get(row.sessionId.toLowerCase())
        ?.filter(({ from, to }) => from < when + 1_000 && to >= when)
        .map(({ email }) => email));
      if (candidates.size !== 1) continue;
      const email = candidates.values().next().value!;
      const { id, label } = identifyAccount(email);
      insert.run(row.eventId, id, label);
    }
  })();
}

export function selectAntigravityUsageAccounts(
  db: SqliteDatabaseLike,
  now: Date = new Date(),
  options: AntigravityCredentialOptions & { scope?: ResolvedTimeScope } = {}
): { accounts: PersonalQuotaAccount[]; unassigned: PersonalQuotaTokens } {
  const paths = resolveCredentialRoots(options);
  const accounts = new Map<string, PersonalQuotaAccount>();
  let earliestQuotaStart = Infinity;
  for (const managerAccount of readAntigravityManagerQuotaAccounts(paths.managerRoot)) {
    const { email, selected, quota } = managerAccount;
    const { id, label } = identifyAccount(email);
    const account = createAccount(id, label, selected);
    const updated = readFiniteNumber(quota?.last_updated);
    const updateTime = new Date(updated === null ? NaN : normalizeEpochMs(updated));
    account.quotaObservedAt = Number.isFinite(updateTime.getTime()) ? updateTime.toISOString() : null;
    for (const snapshot of parseAntigravityManagerQuota(quota, account.quotaObservedAt ?? now.toISOString())) {
      const weekly = snapshot.secondary;
      if (weekly === null || weekly.windowMinutes <= 0) continue;
      const windowMs = weekly.windowMinutes * 60_000;
      const endMs = weekly.resetsAt === null ? now.getTime() : Date.parse(weekly.resetsAt);
      const startMs = endMs - windowMs;
      earliestQuotaStart = Math.min(earliestQuotaStart, startMs);
      account.families.push({
        limitId: snapshot.limitId ?? "antigravity",
        limitName: snapshot.limitName ?? "Antigravity",
        accountUsedPercent: weekly.usedPercent,
        resetsAt: weekly.resetsAt,
        windowStart: new Date(startMs).toISOString(),
        tokens: emptyTokens()
      });
    }
    accounts.set(id, account);
  }

  const scope = options.scope ?? resolveTimeScope({ mode: "rolling", range: "week" }, { now });
  const window = buildTimeWindow("u.occurred_at", scope, "antigravity", "u.source_vendor");
  const scopedTotals = db.prepare<AccountTokens>(`SELECT a.account_id AS accountId, MAX(a.account_label) AS accountLabel,
      SUM(u.displayed_input_tokens) AS uncached, SUM(u.cache_read_input_tokens) AS cacheRead,
      SUM(u.output_tokens) AS output
    FROM additive_usage_events AS u
    LEFT JOIN antigravity_usage_accounts AS a ON a.event_id = u.event_id
    ${andWhere(window, ANTIGRAVITY_INCREMENT)}
    GROUP BY a.account_id`
  ).all(...window.params);
  const unassigned = emptyTokens();
  for (const row of scopedTotals) {
    if (row.accountId === null || row.accountLabel === null) {
      addTokens(unassigned, row);
      continue;
    }
    const account = accounts.get(row.accountId) ?? createAccount(row.accountId, row.accountLabel, false);
    addTokens(account.tokens, row);
    accounts.set(row.accountId, account);
  }

  if (Number.isFinite(earliestQuotaStart)) {
    addWeeklyQuotaTokens(db, accounts, new Date(earliestQuotaStart).toISOString(), now.toISOString());
  }
  return {
    accounts: [...accounts.values()].sort((a, b) => Number(b.selected) - Number(a.selected) || a.label.localeCompare(b.label)),
    unassigned
  };
}

function addWeeklyQuotaTokens(
  db: SqliteDatabaseLike,
  accounts: Map<string, PersonalQuotaAccount>,
  start: string,
  end: string
): void {
  const usage = db.prepare<QuotaWindowUsage>(`SELECT u.occurred_at AS timestamp, u.model_id AS modelId,
      u.displayed_input_tokens AS uncached, u.cache_read_input_tokens AS cacheRead,
      u.output_tokens AS output, a.account_id AS accountId
    FROM additive_usage_events AS u
    INNER JOIN antigravity_usage_accounts AS a ON a.event_id = u.event_id
    WHERE u.source_vendor = 'antigravity' AND ${ANTIGRAVITY_INCREMENT}
      AND u.occurred_at >= ? AND u.occurred_at < ?`
  ).all(start, end);
  for (const row of usage) {
    const limitId = antigravityLimitIdForModel(row.modelId);
    const family = accounts.get(row.accountId)?.families.find((item) => item.limitId === limitId);
    if (family !== undefined && insideQuotaWindow(row.timestamp, family)) addTokens(family.tokens, row);
  }
}

function insideQuotaWindow(timestamp: string, family: PersonalQuotaFamily): boolean {
  return timestamp >= family.windowStart && (family.resetsAt === null || timestamp < family.resetsAt);
}

function identifyAccount(email: string): { id: string; label: string } {
  const [name = "", domain = ""] = email.split("@");
  return {
    id: createHash("sha256").update(email).digest("hex"),
    label: `${name.slice(0, Math.min(2, name.length - 1))}…${name.length > 4 ? name.slice(-2) : ""}@${domain}`
  };
}

function createAccount(id: string, label: string, selected: boolean): PersonalQuotaAccount {
  return {
    id,
    label,
    selected,
    quotaObservedAt: null,
    tokens: emptyTokens(),
    families: []
  };
}

function emptyTokens(): PersonalQuotaTokens {
  return { uncached: 0, cacheRead: 0, output: 0 };
}

function addTokens(total: PersonalQuotaTokens, row: PersonalQuotaTokens): void {
  total.uncached += row.uncached;
  total.cacheRead += row.cacheRead;
  total.output += row.output;
}

function listEntries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function readRequestWindows(roots: string[]): Map<string, RequestWindow[]> {
  const sessions = new Map<string, RequestWindow[]>();
  const nextCache = new Map<string, CachedLog>();
  for (const root of new Set(roots)) {
    const directory = join(root, "log");
    for (const name of listEntries(directory)) {
      const match = LOG_NAME.exec(name);
      if (match === null) continue;
      const path = join(directory, name);
      try {
        const stat = statSync(path);
        if (!stat.isFile()) continue;
        const signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
        const cached = cachedLogs.get(path);
        const log = cached?.signature === signature
          ? cached.log
          : parseAccountLog(readFileSync(path, "utf8"), Number(match[1]), Number(match[2]));
        nextCache.set(path, { signature, log });
        if (log === null) continue;
        for (const [session, from] of log.requests) {
          const windows = sessions.get(session) ?? [];
          windows.push({ email: log.email, from, to: log.until });
          sessions.set(session, windows);
        }
      } catch {
        // Missing, rotating, or unreadable ACP logs leave usage unassigned.
      }
    }
  }
  cachedLogs = nextCache;
  return sessions;
}

/** An ACP process can resume an existing conversation under a different login. */
function parseAccountLog(contents: string, year: number, firstMonth: number): AccountLog | null {
  let email: string | undefined;
  let lastLine = "";
  const requests = new Map<string, number>();
  const timestamp = (line: string): number => {
    const match = LOG_TIMESTAMP.exec(line);
    if (match === null) return NaN;
    const [, month, day, hour, minute, second, ms] = match.map(Number);
    const logYear = year + (firstMonth === 12 && month === 1 ? 1 : 0);
    return new Date(logYear, month! - 1, day!, hour!, minute!, second!, ms!).getTime();
  };
  for (const line of contents.split("\n")) {
    if (LOG_TIMESTAMP.test(line)) lastLine = line;
    const login = LOG_ACCOUNT.exec(line)?.[1]?.toLowerCase();
    if (login !== undefined) {
      if (email !== undefined && email !== login) return null;
      email = login;
    }
    const session = LOG_REQUEST.exec(line)?.[1]?.toLowerCase();
    if (email === undefined || session === undefined || requests.has(session)) continue;
    const from = timestamp(line);
    if (Number.isFinite(from)) requests.set(session, from);
  }
  const until = timestamp(lastLine);
  return email === undefined || !Number.isFinite(until) ? null : { email, requests, until };
}
