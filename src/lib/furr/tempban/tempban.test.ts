// Tests Temp-Bann-Scheduler gegen echtes Postgres (PGlite, wie die Preview-DB).
// Lauf: node --experimental-strip-types --test src/lib/furr/tempban/tempban.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import {
  TEMPBAN_MAX_ATTEMPTS,
  TEMPBAN_PRESETS,
  buildKickHint,
  classifyJobFailure,
  computeTempbanExpiry,
  createTempban,
  listKickHints,
  listTempbans,
  requestManualUnban,
  resolveTempbanDuration,
  tempbanBackoffMs,
  tickTempbans,
  type TempbanAuditInput,
  type TempbanDeps,
} from "./tempban.ts";

const MIGRATION = readFileSync(new URL("../../../../migrations/0026_vrchat_tempban.sql", import.meta.url), "utf8");
const BASE_SCHEMA = `
  create table if not exists furr_setting (key text primary key, value text not null, updated_at timestamptz not null default now());
  create table if not exists vrchat_job (
    id text primary key, kind text not null, payload_json text, status text not null default 'queued',
    result_json text, error text, requested_by text not null, created_at timestamptz not null default now(), completed_at timestamptz);
  create table if not exists mod_sanction (
    id text primary key, platform text not null default 'discord', target_id text, target_name text, type text, kind text,
    discord_id text, reason text, case_id text, expires_at timestamptz, created_by text not null default 'system',
    created_by_name text, created_at timestamptz not null default now(), lifted_at timestamptz, lifted_by text,
    lift_reason text, active boolean not null default true);
  create table if not exists watchlist_sighting (
    id text primary key, usr_id text not null, display_name text, kind text not null default 'join', world text,
    instance_id text, hopping boolean not null default false, source text not null default 'desktop',
    seen_at timestamptz not null default now());
`;

const GROUP = "grp_11111111-2222-3333-4444-555555555555";
const TARGET = "usr_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const MOD = { id: "mod-user-1", name: "Kitsu", source: "furrbox" as const };

async function openDb(dataDir?: string) {
  const pg = new PGlite(dataDir);
  await pg.waitReady;
  await pg.exec(BASE_SCHEMA);
  await pg.exec(MIGRATION);
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      let text = strings[0];
      for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
      return (await pg.query(text, values)).rows;
    },
    { query: async (text: string, params: unknown[] = []) => (await pg.query(text, params)).rows },
  ) as unknown as TempbanDeps["sql"];
  return { pg, sql };
}

function makeDeps(sql: TempbanDeps["sql"], clock: { t: number }) {
  const audits: TempbanAuditInput[] = [];
  const alerts: unknown[] = [];
  const deps: TempbanDeps = {
    sql,
    newId: () => randomUUID(),
    now: () => new Date(clock.t),
    audit: async (a) => {
      audits.push(a);
      return `audit-${audits.length}`;
    },
    alert: async (a) => {
      alerts.push(a);
    },
  };
  return { deps, audits, alerts };
}

/** Simuliert den Bot: alle eingereihten Jobs mit dem gewünschten Ergebnis abschließen. */
async function botRuns(sql: TempbanDeps["sql"], result: "done" | "failed", opts: { error?: string; httpStatus?: number; retryAfterSec?: number } = {}) {
  const jobs = await sql.query<{ id: string; payload_json: string }>(`select id, payload_json from vrchat_job where status = 'queued'`);
  for (const j of jobs) {
    const resultJson = result === "done" ? JSON.stringify({ ok: true }) : JSON.stringify({ httpStatus: opts.httpStatus ?? null, retryAfterSec: opts.retryAfterSec ?? null });
    await sql.query(`update vrchat_job set status = $2, error = $3, result_json = $4, completed_at = now() where id = $1`, [
      j.id, result, result === "failed" ? (opts.error ?? "VRChat antwortet mit Fehler 500.") : null, resultJson,
    ]);
  }
  return jobs.map((j) => JSON.parse(j.payload_json) as Record<string, unknown>);
}

async function newBan(deps: TempbanDeps, preset = "30m") {
  return createTempban(
    deps,
    { groupId: GROUP, targetUserId: TARGET, targetName: "Troll", reason: "Spam im Voice", caseId: "case-1", preset },
    MOD,
  );
}

// ---------- Reine Funktionen ----------

test("Ablaufberechnung: Presets, freie Dauer, Grenzen", () => {
  assert.equal(resolveTempbanDuration({ preset: "30m" }).durationSec, 1800);
  assert.equal(resolveTempbanDuration({ preset: "7d" }).durationSec, TEMPBAN_PRESETS["7d"]);
  assert.deepEqual(resolveTempbanDuration({ durationMinutes: 120 }), { durationSec: 7200, preset: "2h" });
  assert.deepEqual(resolveTempbanDuration({ durationMinutes: 45 }), { durationSec: 2700, preset: "custom" });
  assert.throws(() => resolveTempbanDuration({ durationMinutes: 2 }), /mindestens 5 Minuten/);
  assert.throws(() => resolveTempbanDuration({ durationMinutes: 31 * 24 * 60 }), /höchstens 30 Tage/);
  assert.throws(() => resolveTempbanDuration({ preset: "1y" }), /Unbekannte Dauer/);
  assert.throws(() => resolveTempbanDuration({}), /Dauer/);
  assert.equal(computeTempbanExpiry(new Date(T0), 1800).toISOString(), "2026-11-16T10:30:00.000Z");
});

test("Backoff: exponentiell, gedeckelt, Retry-After gewinnt", () => {
  assert.equal(tempbanBackoffMs(1), 30_000);
  assert.equal(tempbanBackoffMs(2), 60_000);
  assert.equal(tempbanBackoffMs(3), 120_000);
  assert.equal(tempbanBackoffMs(50), 30 * 60_000);
  assert.equal(tempbanBackoffMs(1, 300), 300_000);
  assert.equal(tempbanBackoffMs(1, 999_999), 3600_000); // Retry-After gedeckelt
  assert.ok(tempbanBackoffMs(4, null, 0) < tempbanBackoffMs(4, null, 1)); // Jitter streut
  const f = classifyJobFailure("Zu viele Anfragen", JSON.stringify({ httpStatus: 429, retryAfterSec: 120 }));
  assert.equal(f.rateLimited, true);
  assert.equal(f.retryAfterSec, 120);
  assert.equal(classifyJobFailure("x", JSON.stringify({ httpStatus: 404 })).alreadyUnbanned, true);
});

// ---------- DB-Ablauf ----------

test("30-min-Temp-Bann wird nach 30 min (±1 min) automatisch aufgehoben + Audit vollständig", async () => {
  const { pg, sql } = await openDb();
  const clock = { t: T0 };
  const { deps, audits } = makeDeps(sql, clock);
  const { tempban } = await newBan(deps);
  assert.equal(tempban.status, "ban_pending");
  assert.equal(tempban.expiresAt, "2026-11-16T10:30:00.000Z");
  const banPayload = await botRuns(sql, "done");
  assert.equal(banPayload[0].action, "ban");
  assert.equal(banPayload[0].groupId, GROUP);

  clock.t = T0 + 29 * 60_000;
  let r = await tickTempbans(deps);
  assert.equal(r.bansConfirmed, 1);
  assert.equal(r.claimed.length, 0, "vor Ablauf kein Unban");
  assert.equal(r.nextDueAt, "2026-11-16T10:30:00.000Z");

  clock.t = T0 + 30 * 60_000 + 5_000; // Bot-Poll 5–10 s
  r = await tickTempbans(deps);
  assert.equal(r.claimed.length, 1);
  const unbanPayload = await botRuns(sql, "done");
  assert.equal(unbanPayload[0].action, "unban");
  assert.equal(unbanPayload[0].userId, TARGET);
  r = await tickTempbans(deps);
  assert.equal(r.unbanned, 1);
  assert.equal(r.nextDueAt, null);

  const [row] = await listTempbans(deps, { scope: "all" });
  assert.equal(row.status, "expired_unbanned");
  const finishedDelta = Date.parse(row.finishedAt!) - Date.parse(row.expiresAt);
  assert.ok(finishedDelta >= 0 && finishedDelta <= 60_000, `±1 min (war ${finishedDelta} ms)`);
  const [sanction] = await sql.query<{ active: boolean; type: string; platform: string }>(`select active, type, platform from mod_sanction`);
  assert.deepEqual(sanction, { active: false, type: "group_ban", platform: "vrchat" });

  const ban = audits.find((a) => a.action === "vrchat.tempban")!;
  assert.equal(ban.actorName, "Kitsu");
  assert.equal(ban.targetId, TARGET);
  assert.equal(ban.meta?.durationSec, 1800);
  assert.equal(ban.meta?.expiresAt, "2026-11-16T10:30:00.000Z");
  assert.equal(ban.meta?.reason, "Spam im Voice");
  assert.ok(audits.some((a) => a.action === "vrchat.tempban.unban_auto"));
  await pg.close();
});

test("Idempotenz: doppelter/paralleler Tick entbannt nur einmal", async () => {
  const { pg, sql } = await openDb();
  const clock = { t: T0 };
  const { deps, audits } = makeDeps(sql, clock);
  await newBan(deps);
  await botRuns(sql, "done");
  clock.t = T0 + 31 * 60_000;
  const [a, b] = await Promise.all([tickTempbans(deps), tickTempbans(deps)]);
  assert.equal(a.claimed.length + b.claimed.length, 1, "genau ein Claim");
  const r3 = await tickTempbans(deps);
  assert.equal(r3.claimed.length, 0);
  const jobs = await sql.query<{ n: number }>(`select count(*)::int as n from vrchat_job where payload_json like '%"unban"%'`);
  assert.equal(jobs[0].n, 1, "genau ein Unban-Job");
  await botRuns(sql, "done");
  await Promise.all([tickTempbans(deps), tickTempbans(deps)]);
  await tickTempbans(deps);
  assert.equal(audits.filter((x) => x.action === "vrchat.tempban.unban_auto").length, 1, "genau ein Audit");
  await pg.close();
});

test("Neustart: fällige Einträge aus der DB werden nach Server-Neustart nachgeholt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tempban-"));
  try {
    const clock = { t: T0 };
    {
      const { pg, sql } = await openDb(dir);
      const { deps } = makeDeps(sql, clock);
      await newBan(deps);
      await botRuns(sql, "done");
      await tickTempbans(deps); // Bann bestätigt
      await pg.close(); // „Server weg“ – kein setTimeout, kein Speicherzustand
    }
    clock.t = T0 + 30 * 60_000 + 20_000;
    {
      const { pg, sql } = await openDb(dir); // frischer Prozess, gleiche DB
      const { deps, audits } = makeDeps(sql, clock);
      const r = await tickTempbans(deps);
      assert.equal(r.claimed.length, 1, "nach Neustart sofort geclaimt");
      await botRuns(sql, "done");
      await tickTempbans(deps);
      const [row] = await listTempbans(deps, { scope: "all" });
      assert.equal(row.status, "expired_unbanned");
      assert.ok(audits.some((a) => a.action === "vrchat.tempban.unban_auto"));
      await pg.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Backoff: Fehlschlag → Retry mit Wartezeit, 429 respektiert Retry-After, nach max. Versuchen unban_failed", async () => {
  const { pg, sql } = await openDb();
  const clock = { t: T0 };
  const { deps, audits, alerts } = makeDeps(sql, clock);
  await newBan(deps);
  await botRuns(sql, "done");
  clock.t = T0 + 30 * 60_000 + 1_000;
  await tickTempbans(deps); // claim #1
  await botRuns(sql, "failed", { error: "Zu viele Anfragen.", httpStatus: 429, retryAfterSec: 120 });
  let r = await tickTempbans(deps);
  assert.equal(r.retried, 1);
  assert.equal(r.claimed.length, 0, "während Retry-After nicht erneut");
  let [row] = await listTempbans(deps, { scope: "all" });
  assert.equal(row.status, "active");
  assert.equal(row.attempts, 1);
  assert.equal(Date.parse(row.nextAttemptAt!) - clock.t, 120_000, "Retry-After 120 s");
  assert.match(row.lastError ?? "", /Zu viele/);

  clock.t += 60_000;
  assert.equal((await tickTempbans(deps)).claimed.length, 0, "Rate-Block hält");
  clock.t += 61_000;
  assert.equal((await tickTempbans(deps)).claimed.length, 1, "nach Retry-After wieder");

  // Restliche Versuche scheitern (500) → unban_failed + Alert
  for (let i = 2; i <= TEMPBAN_MAX_ATTEMPTS; i += 1) {
    await botRuns(sql, "failed", { httpStatus: 500 });
    r = await tickTempbans(deps);
    [row] = await listTempbans(deps, { scope: "all" });
    if (i < TEMPBAN_MAX_ATTEMPTS) {
      assert.equal(row.status, "active");
      const wait = Date.parse(row.nextAttemptAt!) - clock.t;
      assert.ok(wait >= tempbanBackoffMs(i, null, 0) && wait <= tempbanBackoffMs(i, null, 1), `Backoff Versuch ${i}: ${wait}`);
      clock.t = Date.parse(row.nextAttemptAt!);
      assert.equal((await tickTempbans(deps)).claimed.length, 1);
    }
  }
  assert.equal(row.status, "unban_failed");
  assert.equal(row.attempts, TEMPBAN_MAX_ATTEMPTS);
  assert.ok(audits.some((a) => a.action === "vrchat.tempban.unban_failed"));
  assert.equal(alerts.length, 1);

  // Manueller Retry setzt zurück und reiht sofort ein
  const m = await requestManualUnban(deps, row.id, { id: "mod-2", name: "Nagie", source: "furrbox" }, "Bitte nochmal");
  assert.ok(m.unbanJobId);
  await botRuns(sql, "done");
  await tickTempbans(deps);
  [row] = await listTempbans(deps, { scope: "all" });
  assert.equal(row.status, "manually_unbanned");
  await pg.close();
});

test("404 beim Entbannen (schon entbannt) gilt als erledigt", async () => {
  const { pg, sql } = await openDb();
  const clock = { t: T0 };
  const { deps } = makeDeps(sql, clock);
  await newBan(deps);
  await botRuns(sql, "done");
  clock.t = T0 + 31 * 60_000;
  await tickTempbans(deps);
  await botRuns(sql, "failed", { httpStatus: 404, error: "User is not banned" });
  await tickTempbans(deps);
  const [row] = await listTempbans(deps, { scope: "all" });
  assert.equal(row.status, "expired_unbanned");
  await pg.close();
});

test("Manuell vorzeitig aufheben, doppelter Temp-Bann wird abgelehnt, Bann-Fehlschlag", async () => {
  const { pg, sql } = await openDb();
  const clock = { t: T0 };
  const { deps, audits } = makeDeps(sql, clock);
  const { tempban } = await newBan(deps, "24h");
  await assert.rejects(newBan(deps), /schon ein Temp-Bann/);
  // Manuell noch während ban_pending → nach Bann-Bestätigung sofort Unban
  const m = await requestManualUnban(deps, tempban.id, { id: "mod-2", name: "Nagie", source: "furrbox" }, "Irrtum");
  assert.equal(m.unbanJobId, null);
  await botRuns(sql, "done"); // Bann
  const r = await tickTempbans(deps);
  assert.equal(r.claimed.length, 1);
  const p = await botRuns(sql, "done"); // Unban
  assert.equal(p[0].action, "unban");
  assert.equal(p[0].moderatorName, "Nagie");
  await tickTempbans(deps);
  const [row] = await listTempbans(deps, { scope: "all" });
  assert.equal(row.status, "manually_unbanned");
  assert.equal(row.unbanByName, "Nagie");
  assert.ok(audits.some((a) => a.action === "vrchat.tempban.unban_manual" && a.actorName === "Nagie"));
  await assert.rejects(requestManualUnban(deps, tempban.id, MOD, null), /schon beendet/);

  // Neuer Temp-Bann möglich, Bann schlägt fehl → ban_failed, Sanktion inaktiv
  await newBan(deps);
  await botRuns(sql, "failed", { error: "Keine Berechtigung", httpStatus: 403 });
  const r2 = await tickTempbans(deps);
  assert.equal(r2.bansFailed, 1);
  const open = await listTempbans(deps, { scope: "open" });
  assert.equal(open.length, 0);
  const act = await sql.query<{ n: number }>(`select count(*)::int as n from mod_sanction where active`);
  assert.equal(act[0].n, 0);
  await pg.close();
});

test("Kick-Hinweis: Präsenz aus watchlist_sighting, sonst neutral", async () => {
  const { pg, sql } = await openDb();
  const clock = { t: T0 };
  const { deps } = makeDeps(sql, clock);
  const { tempban } = await newBan(deps);
  let hints = await listKickHints(deps);
  assert.equal(hints.length, 1);
  assert.equal(hints[0].presence.status, "unknown");
  assert.match(hints[0].message, /möglicherweise noch in einer Instanz/);
  await sql.query(
    `insert into watchlist_sighting (id, usr_id, kind, world, instance_id, source, seen_at) values ('s1', $1, 'join', 'Furry Hangout', '123~group', 'bridge', $2::timestamptz)`,
    [TARGET, new Date(T0 - 60_000).toISOString()],
  );
  hints = await listKickHints(deps);
  assert.equal(hints[0].presence.status, "in_instance");
  assert.equal(hints[0].presence.world, "Furry Hangout");
  assert.match(hints[0].message, /bitte ingame kicken/);
  assert.equal(buildKickHint(tempban, { status: "left", world: null, instanceId: null, seenAt: null, source: null }).presence.status, "left");
  await pg.close();
});
