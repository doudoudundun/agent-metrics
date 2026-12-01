import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import {
  captureAntigravityUsageAccounts,
  initializeAntigravityUsageAccounts,
  selectAntigravityUsageAccounts
} from "./antigravity-usage-accounts.js";
import { resolveTimeScope } from "./time-scope.js";

it("keeps a resumed conversation's account-specific usage after its ACP logs are removed", () => {
  const root = mkdtempSync(join(tmpdir(), "antigravity-usage-"));
  const db = new Database(":memory:");
  try {
    const logs = join(root, "t3-profile", "antigravity-acp", "log");
    mkdirSync(logs, { recursive: true });
    const session = "c1eb5800-0000-4000-8000-000000000000";
    const options = { providersRoot: root };
    for (const [hour, email] of [["12", "alice@example.test"], ["13", "brian@example.test"]]) {
      writeFileSync(join(logs, `acp-server-20261128_${hour}0000-${hour}.log`), [
        `I1128 ${hour}:00:01.000001  12 auth.go:99] OAuth: authenticated successfully as ${email}`,
        `I1128 ${hour}:00:02.000001  12 server.go:1883] Sending user message to conversation ${session}`,
        `I1128 ${hour}:00:16.000001  12 server.go:2852] Tool confirmation for conversation ${session}`
      ].join("\n"));
    }
    db.exec(`CREATE TABLE source_instances (source_instance_id TEXT PRIMARY KEY, source_vendor TEXT);
    INSERT INTO source_instances VALUES ('antigravity:default', 'antigravity');
    CREATE TABLE usage_events (
      event_id TEXT PRIMARY KEY, session_id TEXT, occurred_at TEXT, source_instance_id TEXT, source_vendor TEXT,
      usage_source TEXT, usage_measurement TEXT, model_id TEXT, displayed_input_tokens INTEGER,
      cache_read_input_tokens INTEGER, output_tokens INTEGER
    );
    CREATE VIEW additive_usage_events AS SELECT * FROM usage_events;`);
    initializeAntigravityUsageAccounts(db);
    const insert = db.prepare(`INSERT INTO usage_events VALUES (?, ?, ?, 'antigravity:default', 'antigravity', 'antigravity-acp',
      'increment', 'gemini-4-neon', ?, 0, 1)`);
    insert.run("first", session, new Date(2026, 10, 28, 12, 0, 8).toISOString(), 12);
    insert.run("second", session, new Date(2026, 10, 28, 13, 0, 8).toISOString(), 32);
    insert.run("outside", session, new Date(2026, 10, 28, 14, 0, 8).toISOString(), 77);
    const now = new Date(2026, 10, 28, 15);
    captureAntigravityUsageAccounts(db, now, options);
    captureAntigravityUsageAccounts(db, now, options);
    rmSync(logs, { recursive: true });
    const { accounts, unassigned } = selectAntigravityUsageAccounts(db, now, options);
    expect(accounts.map(({ label, tokens }) => ({ label, tokens }))).toEqual([
      { label: "al…ce@example.test", tokens: { uncached: 12, cacheRead: 0, output: 1 } },
      { label: "br…an@example.test", tokens: { uncached: 32, cacheRead: 0, output: 1 } }
    ]);
    expect(unassigned).toEqual({ uncached: 77, cacheRead: 0, output: 1 });

    insert.run("last-month", session, new Date(2026, 9, 28, 12).toISOString(), 240);
    insert.run("old-unassigned", session, new Date(2026, 9, 28, 13).toISOString(), 18);
    db.prepare(`INSERT INTO antigravity_usage_accounts
      SELECT 'last-month', account_id, account_label FROM antigravity_usage_accounts WHERE event_id = 'first'`).run();

    const managerRoot = join(root, "manager");
    mkdirSync(join(managerRoot, "accounts"), { recursive: true });
    writeFileSync(join(managerRoot, "accounts.json"), JSON.stringify({
      accounts: [{ id: "alice", email: "alice@example.test" }], current_account_id: "alice"
    }));
    writeFileSync(join(managerRoot, "accounts", "alice.json"), JSON.stringify({
      email: "alice@example.test",
      quota: {
        last_updated: now.getTime(),
        quota_groups: [{ display_name: "Gemini", buckets: [{
          bucket_id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5,
          reset_time: new Date(2026, 10, 30, 15).toISOString()
        }] }]
      }
    }));

    const lifetime = selectAntigravityUsageAccounts(db, now, {
      ...options, managerRoot, scope: resolveTimeScope({ mode: "lifetime" }, { now })
    });
    expect(lifetime.accounts[0]).toMatchObject({
      selected: true, tokens: { uncached: 252, output: 2 },
      families: [{ accountUsedPercent: 50, tokens: { uncached: 12, output: 1 } }]
    });
    expect(lifetime.unassigned).toMatchObject({ uncached: 95, output: 2 });

    const custom = selectAntigravityUsageAccounts(db, now, {
      ...options, managerRoot, scope: resolveTimeScope({
        mode: "custom", startAt: new Date(2026, 9, 28, 11).toISOString(),
        endAt: new Date(2026, 9, 28, 12).toISOString()
      }, { now })
    });
    expect(custom.accounts).toHaveLength(1);
    expect(custom.accounts[0]?.tokens).toMatchObject({ uncached: 240, output: 1 });
    expect(custom.accounts[0]?.families).toEqual(lifetime.accounts[0]?.families);
    expect(custom.unassigned).toEqual({ uncached: 0, cacheRead: 0, output: 0 });
  } finally {
    db.close();
    rmSync(root, { recursive: true });
  }
});
