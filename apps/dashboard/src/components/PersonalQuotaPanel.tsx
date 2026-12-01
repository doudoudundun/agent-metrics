import type { PersonalQuotaAccount, PersonalQuotaFamily, PersonalQuotaTokens } from "@agent-metrics/contracts";
import { useState } from "react";
import {
  emptyPersonalQuotaLine,
  finishPersonalQuotaStretch,
  personalQuotaEstimate,
  readPersonalQuotaLines,
  writePersonalQuotaLines,
  type PersonalQuotaLine
} from "../personal-quota-store";
import "./personal-quota.css";

type PersonalQuotaPanelProps = {
  families: readonly PersonalQuotaFamily[];
  scopeLabel: string;
  accounts?: readonly PersonalQuotaAccount[] | undefined;
  unassigned?: PersonalQuotaTokens | undefined;
  loading?: boolean;
  errorMessage?: string | null;
  storage?: Storage;
};

const NUMBER = new Intl.NumberFormat("en-US");
const PERCENT = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const TOKEN = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const UNASSIGNED = "unassigned";
const TOKEN_FIELDS = [
  { key: "uncached", label: "Uncached input", compactLabel: "Uncached" },
  { key: "cacheRead", label: "Cache read", compactLabel: "Cache read" },
  { key: "output", label: "Output", compactLabel: "Output" }
] as const;

export function PersonalQuotaPanel({ families, scopeLabel, accounts, unassigned, loading, errorMessage, storage }: PersonalQuotaPanelProps) {
  const [accountId, setAccountId] = useState<string>();
  const choices = [...(accounts ?? [])];
  if (unassigned && Object.values(unassigned).some((value) => value > 0)) {
    choices.push({ id: UNASSIGNED, label: "Unassigned usage", selected: false, tokens: unassigned, families: [], quotaObservedAt: null });
  }
  const account = choices.find((choice) => choice.id === accountId)
    ?? choices.find((choice) => choice.selected)
    ?? choices[0];
  const legacyQuotas = accounts === undefined && account === undefined ? families : [];
  const hasUsage = account !== undefined || legacyQuotas.length > 0;

  return (
    <section className="panel personal-quota" aria-labelledby="antigravity-usage-title">
      <header className="personal-quota__header">
        <h2 id="antigravity-usage-title">Antigravity usage</h2>
      </header>
      {loading && !hasUsage ? <p className="panel-empty">Loading Antigravity usage…</p> : null}
      {errorMessage ? <p className="panel-empty" role="status">{errorMessage}</p> : null}
      {account ? (
        <div className="personal-quota__workspace">
          <div className="personal-quota__rail">
            <div className="personal-quota__rail-head">
              <h3 id="antigravity-accounts-title">Accounts</h3>
              <span>Local tokens · {scopeLabel}</span>
            </div>
            <ul className="personal-quota__account-list" aria-labelledby="antigravity-accounts-title">
              {choices.map((choice) => (
                <li key={choice.id}>
                  <AccountCard account={choice} viewing={choice.id === account.id} onSelect={() => setAccountId(choice.id)} />
                </li>
              ))}
            </ul>
            <p className="personal-quota__caption">Account selection applies only to this panel.</p>
          </div>
          <div className="personal-quota__detail">
            <div className="personal-quota__detail-head">
              <div>
                <span className="personal-quota__view-label">Viewing here</span>
                <h3>{account.label}</h3>
                {account.id !== UNASSIGNED ? <AccountId accountId={account.id} /> : null}
              </div>
              {account.selected ? <span className="personal-quota__status">Manager current</span> : null}
            </div>
            <div className="personal-quota__section">
              <div className="personal-quota__section-head">
                <h4>Local tokens</h4>
                <span className="personal-quota__scope">This device · {scopeLabel}</span>
              </div>
              <dl className="personal-quota__tokens">
                {TOKEN_FIELDS.map(({ key, label }) => (
                  <div key={key}>
                    <dt>{label}</dt>
                    <dd title={`${NUMBER.format(account.tokens[key])} tokens`}>{TOKEN.format(account.tokens[key])}</dd>
                  </div>
                ))}
              </dl>
            </div>
            <WeeklyQuota families={account.families} account={account} storage={storage} />
          </div>
        </div>
      ) : null}
      {legacyQuotas.length > 0 ? <WeeklyQuota families={legacyQuotas} storage={storage} /> : null}
      {!loading && !errorMessage && !hasUsage ? (
        <p className="personal-quota__empty">No Antigravity usage in this time window.</p>
      ) : null}
    </section>
  );
}

function AccountId({ accountId }: { accountId: string }) {
  return <span className="personal-quota__account-id" title={accountId}>ID · {accountId.slice(0, 16)}</span>;
}

function AccountCard({ account, viewing, onSelect }: { account: PersonalQuotaAccount; viewing: boolean; onSelect: () => void }) {
  const unknown = account.id === UNASSIGNED;
  return (
    <button className="personal-quota__account" type="button" aria-pressed={viewing}
      aria-label={`View ${account.label}`} data-unassigned={unknown} onClick={onSelect}>
      <span className="personal-quota__account-top">
        <span className="personal-quota__avatar" aria-hidden="true">{unknown ? "?" : account.label.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase()}</span>
        <span className="personal-quota__identity">
          <strong title={account.label}>{account.label}</strong>
          {unknown ? <span className="personal-quota__account-id">Needs account evidence</span> : <AccountId accountId={account.id} />}
        </span>
        {viewing ? <span className="personal-quota__view-check" aria-hidden="true">✓</span> : null}
      </span>
      <span className="personal-quota__account-state">
        {account.selected ? <span>Manager current</span> : null}
        {viewing ? <strong>Viewing</strong> : null}
      </span>
      <span className="personal-quota__mini-tokens">
        {TOKEN_FIELDS.map(({ key, compactLabel }) => (
          <span key={key}>
            <small>{compactLabel}</small>
            <b title={`${NUMBER.format(account.tokens[key])} tokens`}>{TOKEN.format(account.tokens[key])}</b>
          </span>
        ))}
      </span>
    </button>
  );
}

function WeeklyQuota({ families, account, storage }: {
  families: readonly PersonalQuotaFamily[];
  account?: PersonalQuotaAccount;
  storage: Storage | undefined;
}) {
  const unknown = account?.id === UNASSIGNED;
  const observed = account?.quotaObservedAt;
  return (
    <div className="personal-quota__section">
      <div className="personal-quota__section-head">
        <h4>Weekly account quota</h4>
        {!unknown ? <span className="personal-quota__scope">All devices</span> : null}
      </div>
      {families.length > 0 ? (
        <>
          {account ? <p className="personal-quota__cache">Manager cache{observed ? <> · updated <time dateTime={observed}>{DATE.format(new Date(observed))}</time></> : null}</p> : null}
          <ul className="personal-quota__limits">
            {families.map((family) => {
              const storageKey = account ? `${account.id}/${family.limitId}` : family.limitId;
              return <QuotaLimit key={storageKey} family={family} storageKey={storageKey} storage={storage} />;
            })}
          </ul>
        </>
      ) : (
        <p className="personal-quota__empty">
          {unknown ? "No unique account match in the local session logs." : "No weekly quota in the Manager cache for this account."}
        </p>
      )}
    </div>
  );
}

function QuotaLimit({ family, storageKey, storage }: { family: PersonalQuotaFamily; storageKey: string; storage: Storage | undefined }) {
  const [line, setLine] = useState(() => readPersonalQuotaLines(storage)[storageKey] ?? emptyPersonalQuotaLine());
  const [notice, setNotice] = useState<string>();
  const estimate = personalQuotaEstimate(family, line);
  const used = PERCENT.format(family.accountUsedPercent / 100);
  const stale = family.resetsAt !== null && Date.parse(family.resetsAt) <= Date.now();
  const overLimit = estimate !== null && line.capPercent !== null && estimate >= line.capPercent;

  function save(next: PersonalQuotaLine) {
    writePersonalQuotaLines({ ...readPersonalQuotaLines(storage), [storageKey]: next }, storage);
    setLine(next);
  }

  function calibrate() {
    setNotice(undefined);
    if (line.calibration === null) {
      save({ ...line, calibration: { tokens: family.tokens, usedPercent: family.accountUsedPercent, resetsAt: family.resetsAt } });
      return;
    }
    const result = finishPersonalQuotaStretch(line, family);
    if (result.ok) {
      save(result.line);
    } else if (result.reason === "reset") {
      save({ ...line, calibration: null });
      setNotice("The quota window reset. Start calibration again.");
    } else {
      setNotice(result.reason === "meter" ? "The account quota has not moved yet." : "No new local tokens in this sample.");
    }
  }

  return (
    <li className="personal-quota__limit" data-stale={stale} data-high={family.accountUsedPercent >= 75}>
      <div className="personal-quota__limit-head">
        <strong>{family.limitName}</strong>
        <span className="personal-quota__percent">{used} <small>used</small></span>
      </div>
      <progress aria-label={`${family.limitName} account quota used`} max={100} value={Math.min(100, family.accountUsedPercent)} />
      <div className="personal-quota__limit-meta">
        {family.resetsAt ? <span>{stale ? "Reset was" : "Resets"} <time dateTime={family.resetsAt}>{DATE.format(new Date(family.resetsAt))}</time></span> : <span>Reset time unavailable</span>}
        {stale ? <strong className="personal-quota__stale">Reset point passed</strong> : null}
        {overLimit ? <strong role="status">Local reminder threshold reached</strong> : null}
      </div>
      <details className="personal-quota__settings">
        <summary>Reminder &amp; calibration</summary>
        {estimate !== null ? <p>Estimated local share {PERCENT.format(estimate / 100)}</p> : null}
        <div className="personal-quota__actions">
          <label>
            <span>Remind at</span>
            <input
              type="number" min={1} max={99} step={1} defaultValue={line.capPercent ?? ""}
              aria-label={`Reminder percent for ${family.limitName}`}
              onBlur={(event) => {
                const { value, valueAsNumber } = event.currentTarget;
                if (value !== "" && (!Number.isInteger(valueAsNumber) || valueAsNumber < 1 || valueAsNumber > 99)) {
                  event.currentTarget.value = line.capPercent?.toString() ?? "";
                  return;
                }
                save({ ...line, capPercent: value === "" ? null : valueAsNumber });
              }}
            />
            <span>%</span>
          </label>
          <button type="button" onClick={calibrate}>{line.calibration ? "Finish calibration" : "Start calibration"}</button>
          {line.calibration ? (
            <button type="button" onClick={() => { setNotice(undefined); save({ ...line, calibration: null }); }}>Cancel</button>
          ) : null}
        </div>
        {line.calibration ? <p>Finish after your next use if nobody else used this account.</p> : null}
        {notice ? <p role="status">{notice}</p> : null}
      </details>
    </li>
  );
}
