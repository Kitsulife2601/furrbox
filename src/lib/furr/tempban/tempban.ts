// Temporäre VRChat-Gruppen-Banns: Kernlogik (Datenmodell, Ablauf, Scheduler-Tick, Backoff).
// Bewusst ohne App-Imports (nur `import type`), damit `node --experimental-strip-types --test`
// die Logik direkt gegen PGlite testen kann. DB, Uhr, IDs, Audit und Alerts kommen über `deps`.
//
// VRChat-Aufrufe macht NIE der Server: Bann/Unban werden als vrchat_job ('moderate') eingereiht,
// der Bot auf dem Owner-PC führt sie mit dem eigenen Gruppen-Login aus (offizielle API:
// POST /groups/{groupId}/bans, DELETE /groups/{groupId}/bans/{userId}) und meldet das Ergebnis
// über /api/bridge/vrchat-result. Der Tick gleicht danach vrchat_tempban mit vrchat_job ab.
import type { Sql } from "../../db";

// ---------- Dauer ----------
export const TEMPBAN_PRESETS = { "30m": 30 * 60, "2h": 2 * 3600, "24h": 24 * 3600, "7d": 7 * 86400 } as const;
export type TempbanPreset = keyof typeof TEMPBAN_PRESETS;
/** Freie Dauer: mindestens 5 min (kürzer = Kick reicht), höchstens 30 Tage (länger = echter Bann). */
export const TEMPBAN_MIN_SEC = 5 * 60;
export const TEMPBAN_MAX_SEC = 30 * 86400;

// ---------- Scheduler / Backoff ----------
/** Unban-Versuche, bevor der Eintrag auf unban_failed geht (danach nur manueller Retry). */
export const TEMPBAN_MAX_ATTEMPTS = 10;
export const TEMPBAN_BACKOFF_BASE_MS = 30_000;
export const TEMPBAN_BACKOFF_MAX_MS = 30 * 60_000;
/** Max. Unban-Jobs pro Tick – der Bot arbeitet sie nacheinander ab, VRChat wird nicht geflutet. */
export const TEMPBAN_CLAIM_LIMIT = 3;
/** Retry-After von VRChat wird respektiert, aber auf 1 h gedeckelt (Schutz vor Unsinnswerten). */
export const TEMPBAN_RETRY_AFTER_MAX_SEC = 3600;
export const RATE_BLOCK_SETTING = "vrchat_tempban_rate_block_until";
/** Wer den Auto-Unban „ausführt“ (vrchat_job.requested_by, vrchat_moderation.moderator_user_id). */
export const TEMPBAN_SYSTEM_ACTOR = "system:tempban";

export type TempbanStatus =
  | "ban_pending"
  | "ban_failed"
  | "active"
  | "unbanning"
  | "expired_unbanned"
  | "manually_unbanned"
  | "unban_failed";
export const TEMPBAN_OPEN_STATUSES: TempbanStatus[] = ["ban_pending", "active", "unbanning"];

export type TempbanActor = { id: string; name: string | null; source: "furrbox" | "bot" };

export type TempbanAuditInput = {
  source: "furrbox" | "bot";
  action: string;
  actorId?: string | null;
  actorName?: string | null;
  targetId?: string | null;
  targetName?: string | null;
  caseId?: string | null;
  detail?: string | null;
  meta?: Record<string, string | number | boolean | null> | null;
};

export type TempbanAlertInput = {
  kind: "tempban.kick_hint" | "tempban.unban_failed";
  title: string;
  body: string;
  severity: "info" | "warn" | "critical";
  dedupKey: string;
  payload: Record<string, string | number | boolean | null>;
  ttlMinutes?: number;
};

export type TempbanDeps = {
  sql: Sql;
  newId: () => string;
  now?: () => Date;
  audit: (input: TempbanAuditInput) => Promise<unknown>;
  alert?: (input: TempbanAlertInput) => Promise<unknown>;
};

export type TempbanDto = {
  id: string;
  groupId: string;
  targetUserId: string;
  targetName: string | null;
  moderatorId: string;
  moderatorName: string | null;
  moderatorSource: string;
  reason: string;
  caseId: string | null;
  preset: string | null;
  durationSec: number;
  createdAt: string;
  expiresAt: string;
  status: TempbanStatus;
  sanctionId: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  finishedAt: string | null;
  unbanKind: string | null;
  unbanBy: string | null;
  unbanByName: string | null;
  kickAckAt: string | null;
};

type Row = Record<string, unknown>;

function toIso(v: unknown): string | null {
  if (v == null || v === "") return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function toTempbanDto(r: Row): TempbanDto {
  return {
    id: String(r.id),
    groupId: String(r.group_id ?? ""),
    targetUserId: String(r.target_user_id ?? ""),
    targetName: (r.target_name as string | null) ?? null,
    moderatorId: String(r.moderator_id ?? ""),
    moderatorName: (r.moderator_name as string | null) ?? null,
    moderatorSource: String(r.moderator_source ?? "furrbox"),
    reason: String(r.reason ?? ""),
    caseId: (r.case_id as string | null) ?? null,
    preset: (r.preset as string | null) ?? null,
    durationSec: Number(r.duration_sec ?? 0),
    createdAt: toIso(r.created_at) ?? "",
    expiresAt: toIso(r.expires_at) ?? "",
    status: String(r.status) as TempbanStatus,
    sanctionId: (r.sanction_id as string | null) ?? null,
    attempts: Number(r.attempts ?? 0),
    nextAttemptAt: toIso(r.next_attempt_at),
    lastError: (r.last_error as string | null) ?? null,
    finishedAt: toIso(r.finished_at),
    unbanKind: (r.unban_kind as string | null) ?? null,
    unbanBy: (r.unban_by as string | null) ?? null,
    unbanByName: (r.unban_by_name as string | null) ?? null,
    kickAckAt: toIso(r.kick_ack_at),
  };
}

// ---------- Reine Funktionen ----------

/**
 * Preset ODER freie Dauer (Sekunden oder Minuten) → geprüfte Dauer.
 * Wirft mit deutscher Meldung bei ungültigen Werten (zu kurz/lang, NaN).
 */
export function resolveTempbanDuration(input: {
  preset?: string | null;
  durationSec?: number | null;
  durationMinutes?: number | null;
}): { durationSec: number; preset: TempbanPreset | "custom" } {
  const preset = String(input.preset ?? "").trim();
  if (preset && preset !== "custom") {
    if (!(preset in TEMPBAN_PRESETS)) throw new Error(`Unbekannte Dauer „${preset}“ (erlaubt: 30m, 2h, 24h, 7d oder frei).`);
    return { durationSec: TEMPBAN_PRESETS[preset as TempbanPreset], preset: preset as TempbanPreset };
  }
  const raw =
    input.durationSec != null ? Number(input.durationSec) : input.durationMinutes != null ? Number(input.durationMinutes) * 60 : NaN;
  if (!Number.isFinite(raw)) throw new Error("Bitte eine Dauer wählen (30m, 2h, 24h, 7d oder frei in Minuten).");
  const sec = Math.round(raw);
  if (sec < TEMPBAN_MIN_SEC) throw new Error("Temp-Bann mindestens 5 Minuten – für kürzer bitte ingame kicken.");
  if (sec > TEMPBAN_MAX_SEC) throw new Error("Temp-Bann höchstens 30 Tage – für länger bitte einen regulären Bann setzen.");
  const named = (Object.keys(TEMPBAN_PRESETS) as TempbanPreset[]).find((k) => TEMPBAN_PRESETS[k] === sec);
  return { durationSec: sec, preset: named ?? "custom" };
}

export function computeTempbanExpiry(createdAt: Date, durationSec: number): Date {
  return new Date(createdAt.getTime() + durationSec * 1000);
}

/**
 * Wartezeit nach dem n-ten fehlgeschlagenen Unban-Versuch (n ≥ 1): 30 s, 60 s, 2 min … max. 30 min.
 * Retry-After (Sekunden, z. B. bei 429) gewinnt, wenn es länger ist. `jitter` 0..1 streut ±10 %.
 */
export function tempbanBackoffMs(attempt: number, retryAfterSec?: number | null, jitter = 0.5): number {
  const n = Math.max(1, Math.floor(attempt));
  const exp = Math.min(TEMPBAN_BACKOFF_MAX_MS, TEMPBAN_BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 20));
  const spread = Math.round(exp * 0.2 * (Math.min(1, Math.max(0, jitter)) - 0.5));
  const base = Math.max(TEMPBAN_BACKOFF_BASE_MS, exp + spread);
  const ra = retryAfterSec != null && Number.isFinite(Number(retryAfterSec))
    ? Math.min(TEMPBAN_RETRY_AFTER_MAX_SEC, Math.max(0, Number(retryAfterSec))) * 1000
    : 0;
  return Math.max(base, ra);
}

/** Fehlerbild eines fehlgeschlagenen Bot-Jobs (vrchat_job.result_json + error). */
export function classifyJobFailure(error: string | null, resultJson: string | null): {
  httpStatus: number | null;
  retryAfterSec: number | null;
  /** VRChat sagt „nicht (mehr) gebannt“ → Unban gilt als erledigt (idempotent). */
  alreadyUnbanned: boolean;
  rateLimited: boolean;
} {
  let httpStatus: number | null = null;
  let retryAfterSec: number | null = null;
  try {
    const r = resultJson ? (JSON.parse(resultJson) as Record<string, unknown> | null) : null;
    if (r && typeof r === "object") {
      if (Number.isFinite(Number(r.httpStatus)) && r.httpStatus != null) httpStatus = Number(r.httpStatus);
      if (Number.isFinite(Number(r.retryAfterSec)) && r.retryAfterSec != null) retryAfterSec = Number(r.retryAfterSec);
    }
  } catch {
    /* kein JSON */
  }
  const msg = String(error ?? "").toLowerCase();
  const rateLimited = httpStatus === 429 || /zu viele|too many|rate.?limit/.test(msg);
  const alreadyUnbanned = httpStatus === 404 || /not banned|nicht gebannt|is not banned/.test(msg);
  return { httpStatus, retryAfterSec, alreadyUnbanned, rateLimited };
}

// ---------- DB-Operationen ----------

const OPEN_SQL = `('ban_pending', 'active', 'unbanning')`;

function nowOf(deps: TempbanDeps) {
  return (deps.now ?? (() => new Date()))();
}

export type CreateTempbanInput = {
  groupId: string;
  targetUserId: string;
  targetName: string | null;
  reason: string;
  caseId: string | null;
  preset?: string | null;
  durationSec?: number | null;
  durationMinutes?: number | null;
};

const USER_ID = /^usr_[0-9a-f-]{36}$/i;
const GROUP_ID = /^grp_[0-9a-f-]{36}$/i;

export function validateCreateTempban(input: CreateTempbanInput) {
  if (!GROUP_ID.test(input.groupId)) throw new Error("Es ist keine VRChat-Gruppe verbunden (grp_…).");
  if (!USER_ID.test(input.targetUserId)) throw new Error("Bitte eine VRChat-Person auswählen (ID beginnt mit usr_).");
  if (input.reason.trim().length < 5) throw new Error("Temp-Bann-Begründung mindestens 5 Zeichen.");
  return resolveTempbanDuration(input);
}

/**
 * Legt Temp-Bann + mod_sanction + Bann-Job in EINEM Statement an (alles oder nichts).
 * Zweiter offener Temp-Bann für dieselbe Person/Gruppe → verständlicher Fehler (Unique-Index).
 */
export async function createTempban(deps: TempbanDeps, input: CreateTempbanInput, actor: TempbanActor) {
  const { durationSec, preset } = validateCreateTempban(input);
  if (!actor.id || ["", "bot", "system"].includes(actor.id.trim().toLowerCase())) {
    throw new Error("Temp-Bann braucht einen echten Mod (nicht Bot).");
  }
  const now = nowOf(deps);
  const expiresAt = computeTempbanExpiry(now, durationSec);
  const id = deps.newId();
  const sanctionId = deps.newId();
  const banJobId = deps.newId();
  const reason = input.reason.trim().slice(0, 512);
  const payload = JSON.stringify({
    action: "ban",
    userId: input.targetUserId,
    userName: input.targetName ?? "",
    reason: `Temp-Bann (${humanDuration(durationSec)}): ${reason}`,
    caseId: input.caseId,
    groupId: input.groupId,
    tempbanId: id,
    moderatorName: actor.name,
  });
  let rows: Row[];
  try {
    rows = await deps.sql.query<Row>(
      `with s as (
         insert into mod_sanction (id, platform, target_id, target_name, type, kind, reason, case_id, expires_at,
           created_by, created_by_name, created_at, active)
         values ($2, 'vrchat', $4, $5, 'group_ban', 'ban', $6, $7, $9::timestamptz, $10, $11, $8::timestamptz, true)
         returning id
       ), j as (
         insert into vrchat_job (id, kind, payload_json, requested_by, created_at)
         values ($3, 'moderate', $14, $10, $8::timestamptz)
         returning id
       )
       insert into vrchat_tempban (id, group_id, target_user_id, target_name, moderator_id, moderator_name, moderator_source,
         reason, case_id, preset, duration_sec, created_at, expires_at, status, sanction_id, ban_job_id, updated_at)
       select $1, $13, $4, $5, $10, $11, $12, $6, $7, $15, $16, $8::timestamptz, $9::timestamptz, 'ban_pending',
         (select id from s), (select id from j), $8::timestamptz
       returning *`,
      [
        id, sanctionId, banJobId, input.targetUserId, input.targetName, reason, input.caseId,
        now.toISOString(), expiresAt.toISOString(), actor.id, actor.name, actor.source, input.groupId, payload,
        preset, durationSec,
      ],
    );
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "23505" || /vrchat_tempban_one_open_idx|duplicate key/i.test(String((err as Error)?.message))) {
      throw new Error("Für diese Person läuft in der Gruppe schon ein Temp-Bann – erst aufheben oder ablaufen lassen.");
    }
    throw err;
  }
  const tempban = toTempbanDto(rows[0]);
  const auditId = String(
    (await deps.audit({
      source: actor.source,
      action: "vrchat.tempban",
      actorId: actor.id,
      actorName: actor.name,
      targetId: input.targetUserId,
      targetName: input.targetName,
      caseId: input.caseId,
      detail: `${reason} – Dauer ${humanDuration(durationSec)}, Ablauf ${berlinTime(tempban.expiresAt)}`,
      meta: auditMeta(tempban),
    })) ?? "",
  );
  return { tempban, banJobId, auditId };
}

function auditMeta(t: TempbanDto): Record<string, string | number | boolean | null> {
  return {
    tempbanId: t.id,
    groupId: t.groupId,
    moderatorId: t.moderatorId,
    moderatorName: t.moderatorName,
    reason: t.reason.slice(0, 500),
    preset: t.preset,
    durationSec: t.durationSec,
    expiresAt: t.expiresAt,
    status: t.status,
    attempts: t.attempts,
  };
}

/** Für Audit-Texte: „16.11.2026, 11:30“ (Europe/Berlin). ISO bleibt in meta. */
export function berlinTime(iso: string | null) {
  if (!iso) return "–";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" });
}

export function humanDuration(sec: number) {
  if (sec % 86400 === 0) return `${sec / 86400} d`;
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  return `${Math.round(sec / 60)} min`;
}

export type TickResult = {
  bansConfirmed: number;
  bansFailed: number;
  unbanned: number;
  retried: number;
  failedFinal: number;
  claimed: { tempbanId: string; jobId: string }[];
  /** Nächster Zeitpunkt, zu dem der Tick wieder etwas zu tun hat (für den Bot-Poll), sonst null. */
  nextDueAt: string | null;
};

/**
 * Abgleich mit vrchat_job (Bann bestätigt/fehlgeschlagen, Unban erledigt/fehlgeschlagen).
 * Jede Zustandsänderung ist ein bedingtes Update (`where status = … and job = …`) → ein zweiter,
 * gleichzeitiger Abgleich findet nichts mehr und schreibt kein doppeltes Audit.
 */
export async function reconcileTempbans(deps: TempbanDeps) {
  const { sql } = deps;
  const now = nowOf(deps);
  const nowIso = now.toISOString();
  const out = { bansConfirmed: 0, bansFailed: 0, unbanned: 0, retried: 0, failedFinal: 0 };

  // 1) Bann-Phase
  const banRows = await sql.query<Row>(
    `update vrchat_tempban t
        set status = case when j.status = 'done' then 'active' else 'ban_failed' end,
            last_error = case when j.status = 'done' then null else coalesce(j.error, 'Bann fehlgeschlagen') end,
            finished_at = case when j.status = 'done' then null else $1::timestamptz end,
            updated_at = $1::timestamptz
       from vrchat_job j
      where t.status = 'ban_pending' and j.id = t.ban_job_id and j.status in ('done', 'failed')
      returning t.*`,
    [nowIso],
  );
  for (const r of banRows) {
    const t = toTempbanDto(r);
    if (t.status === "active") {
      out.bansConfirmed += 1;
      continue;
    }
    out.bansFailed += 1;
    if (t.sanctionId) {
      await sql.query(
        `update mod_sanction set active = false, lifted_at = $2::timestamptz, lifted_by = $3, lift_reason = $4
          where id = $1 and active`,
        [t.sanctionId, nowIso, TEMPBAN_SYSTEM_ACTOR, "Temp-Bann konnte nicht gesetzt werden"],
      );
    }
    await deps.audit({
      source: "furrbox",
      action: "vrchat.tempban.ban_failed",
      actorId: t.moderatorId,
      actorName: t.moderatorName,
      targetId: t.targetUserId,
      targetName: t.targetName,
      caseId: t.caseId,
      detail: `Bann nicht gesetzt: ${t.lastError ?? "unbekannt"}`,
      meta: auditMeta(t),
    });
  }

  // 2) Unban-Phase
  const unbanRows = await sql.query<Row>(
    `select t.*, j.status as job_status, j.error as job_error, j.result_json as job_result
       from vrchat_tempban t join vrchat_job j on j.id = t.unban_job_id
      where t.status = 'unbanning' and j.status in ('done', 'failed')
      order by t.expires_at
      limit 50`,
  );
  let rateBlockUntil: number | null = null;
  for (const r of unbanRows) {
    const jobId = String(r.unban_job_id);
    const failure = r.job_status === "failed" ? classifyJobFailure(r.job_error as string | null, r.job_result as string | null) : null;
    const success = r.job_status === "done" || Boolean(failure?.alreadyUnbanned);
    if (success) {
      const finalStatus: TempbanStatus = r.unban_kind === "manual" ? "manually_unbanned" : "expired_unbanned";
      const done = await sql.query<Row>(
        `update vrchat_tempban set status = $3, finished_at = $4::timestamptz, updated_at = $4::timestamptz,
                last_error = $5, next_attempt_at = null
          where id = $1 and status = 'unbanning' and unban_job_id = $2
          returning *`,
        [r.id, jobId, finalStatus, nowIso, failure?.alreadyUnbanned ? "VRChat: war bereits entbannt" : null],
      );
      if (!done.length) continue; // anderer Tick war schneller
      const t = toTempbanDto(done[0]);
      out.unbanned += 1;
      if (t.sanctionId) {
        await sql.query(
          `update mod_sanction set active = false, lifted_at = coalesce(lifted_at, $2::timestamptz),
                  lifted_by = coalesce(lifted_by, $3), lift_reason = coalesce(lift_reason, $4)
            where id = $1`,
          [
            t.sanctionId,
            nowIso,
            finalStatus === "manually_unbanned" ? t.unbanBy : TEMPBAN_SYSTEM_ACTOR,
            finalStatus === "manually_unbanned"
              ? (r.unban_reason as string | null) || "Temp-Bann manuell aufgehoben"
              : "Temp-Bann abgelaufen",
          ],
        );
      }
      await deps.audit({
        source: "furrbox",
        action: finalStatus === "manually_unbanned" ? "vrchat.tempban.unban_manual" : "vrchat.tempban.unban_auto",
        actorId: finalStatus === "manually_unbanned" ? t.unbanBy : TEMPBAN_SYSTEM_ACTOR,
        actorName: finalStatus === "manually_unbanned" ? t.unbanByName : "FurrBox Temp-Bann (automatisch)",
        targetId: t.targetUserId,
        targetName: t.targetName,
        caseId: t.caseId,
        detail:
          finalStatus === "manually_unbanned"
            ? `Vorzeitig entbannt${(r.unban_reason as string | null) ? `: ${r.unban_reason}` : ""} (Temp-Bann von ${t.moderatorName ?? t.moderatorId}, Grund: ${t.reason})`
            : `Temp-Bann abgelaufen (${humanDuration(t.durationSec)}, von ${t.moderatorName ?? t.moderatorId}, Grund: ${t.reason})`,
        meta: { ...auditMeta(t), unbanKind: t.unbanKind, alreadyUnbanned: Boolean(failure?.alreadyUnbanned) },
      });
      continue;
    }
    // Fehlschlag → Backoff oder Endzustand
    const attempts = Number(r.attempts ?? 0);
    const final = attempts >= TEMPBAN_MAX_ATTEMPTS;
    const waitMs = tempbanBackoffMs(attempts, failure?.retryAfterSec ?? null);
    const next = new Date(now.getTime() + waitMs).toISOString();
    const error = String(r.job_error ?? "Unban fehlgeschlagen").slice(0, 500);
    const upd = await sql.query<Row>(
      `update vrchat_tempban set status = $3, next_attempt_at = $4::timestamptz, last_error = $5,
              finished_at = $6::timestamptz, updated_at = $7::timestamptz
        where id = $1 and status = 'unbanning' and unban_job_id = $2
        returning *`,
      [r.id, jobId, final ? "unban_failed" : "active", final ? null : next, error, final ? nowIso : null, nowIso],
    );
    if (!upd.length) continue;
    const t = toTempbanDto(upd[0]);
    if (failure?.rateLimited) {
      const until = now.getTime() + Math.max(waitMs, (failure.retryAfterSec ?? 60) * 1000);
      rateBlockUntil = Math.max(rateBlockUntil ?? 0, until);
    }
    if (final) out.failedFinal += 1;
    else out.retried += 1;
    await deps.audit({
      source: "furrbox",
      action: final ? "vrchat.tempban.unban_failed" : "vrchat.tempban.unban_retry",
      actorId: TEMPBAN_SYSTEM_ACTOR,
      actorName: "FurrBox Temp-Bann",
      targetId: t.targetUserId,
      targetName: t.targetName,
      caseId: t.caseId,
      detail: final
        ? `Entbannen nach ${attempts} Versuchen fehlgeschlagen: ${error} – bitte manuell in VRChat prüfen`
        : `Entbannen fehlgeschlagen (Versuch ${attempts}/${TEMPBAN_MAX_ATTEMPTS}): ${error} – nächster Versuch ${berlinTime(next)}`,
      meta: { ...auditMeta(t), httpStatus: failure?.httpStatus ?? null, retryAfterSec: failure?.retryAfterSec ?? null },
    });
    if (final && deps.alert) {
      await deps.alert({
        kind: "tempban.unban_failed",
        severity: "critical",
        title: "Temp-Bann: Entbannen fehlgeschlagen",
        body: `${t.targetName || t.targetUserId} – ${error}`.slice(0, 1000),
        dedupKey: `tempban:unbanfail:${t.id}`,
        payload: { tempbanId: t.id, targetUserId: t.targetUserId, groupId: t.groupId, error },
      });
    }
  }
  if (rateBlockUntil) await setRateBlock(sql, new Date(rateBlockUntil));
  return out;
}

async function getRateBlock(sql: Sql): Promise<number | null> {
  const rows = await sql.query<{ value: string }>(`select value from furr_setting where key = $1`, [RATE_BLOCK_SETTING]);
  const t = Date.parse(rows[0]?.value ?? "");
  return Number.isFinite(t) ? t : null;
}

async function setRateBlock(sql: Sql, until: Date) {
  // Nur verlängern, nie verkürzen (mehrere 429 in einem Tick).
  await sql.query(
    `insert into furr_setting (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = case
       when furr_setting.value !~ '^\\d{4}-' then excluded.value
       when furr_setting.value::timestamptz > excluded.value::timestamptz then furr_setting.value
       else excluded.value end, updated_at = now()`,
    [RATE_BLOCK_SETTING, until.toISOString()],
  );
}

/**
 * Fällige Einträge atomar claimen und je einen Unban-Job einreihen – ein Statement:
 * `for update skip locked` + `status = 'active'` → parallele/doppelte Ticks claimen nie denselben Eintrag.
 */
export async function claimDueTempbans(deps: TempbanDeps, limit = TEMPBAN_CLAIM_LIMIT) {
  const { sql } = deps;
  const now = nowOf(deps);
  const block = await getRateBlock(sql);
  if (block && block > now.getTime()) return [];
  const nowIso = now.toISOString();
  const rows = await sql.query<{ id: string; unban_job_id: string }>(
    `with due as (
       select id from vrchat_tempban
        where status = 'active' and coalesce(next_attempt_at, expires_at) <= $1::timestamptz
        order by coalesce(next_attempt_at, expires_at)
        limit $2
        for update skip locked
     ), claimed as (
       update vrchat_tempban t
          set status = 'unbanning',
              unban_job_id = gen_random_uuid()::text,
              unban_kind = coalesce(t.unban_kind, 'auto'),
              attempts = t.attempts + 1,
              last_attempt_at = $1::timestamptz,
              updated_at = $1::timestamptz
         from due where t.id = due.id
       returning t.*
     ), jobs as (
       insert into vrchat_job (id, kind, payload_json, requested_by, created_at)
       select c.unban_job_id, 'moderate',
              json_build_object(
                'action', 'unban',
                'userId', c.target_user_id,
                'userName', coalesce(c.target_name, ''),
                'reason', case when c.unban_kind = 'manual'
                               then 'Temp-Bann vorzeitig aufgehoben: ' || coalesce(c.unban_reason, c.reason)
                               else 'Temp-Bann abgelaufen: ' || c.reason end,
                'caseId', c.case_id,
                'groupId', c.group_id,
                'tempbanId', c.id,
                'moderatorName', case when c.unban_kind = 'manual' then c.unban_by_name else 'FurrBox Temp-Bann (automatisch)' end
              )::text,
              case when c.unban_kind = 'manual' then coalesce(c.unban_by, $3) else $3 end,
              $1::timestamptz
         from claimed c
       returning id
     )
     select c.id, c.unban_job_id from claimed c join jobs on jobs.id = c.unban_job_id`,
    [nowIso, Math.max(1, Math.min(20, limit)), TEMPBAN_SYSTEM_ACTOR],
  );
  return rows.map((r) => ({ tempbanId: r.id, jobId: r.unban_job_id }));
}

export async function nextTempbanDueAt(deps: TempbanDeps): Promise<string | null> {
  const { sql } = deps;
  const rows = await sql.query<{ due: unknown }>(
    `select min(coalesce(next_attempt_at, expires_at)) as due from vrchat_tempban where status = 'active'`,
  );
  const due = toIso(rows[0]?.due);
  const block = await getRateBlock(sql);
  let t = due ? Date.parse(due) : null;
  if (t != null && block && block > t) t = block;
  return t != null ? new Date(t).toISOString() : null;
}

/** Ein kompletter Scheduler-Tick: abgleichen → fällige claimen → nächsten Termin melden. */
export async function tickTempbans(deps: TempbanDeps): Promise<TickResult> {
  // Billiger Vorab-Check: ohne offene Einträge nur 1 Query pro Bot-Poll.
  const open = await deps.sql.query<{ n: number }>(
    `select count(*)::int as n from vrchat_tempban where status in ${OPEN_SQL}`,
  );
  if (!Number(open[0]?.n ?? 0)) {
    return { bansConfirmed: 0, bansFailed: 0, unbanned: 0, retried: 0, failedFinal: 0, claimed: [], nextDueAt: null };
  }
  const rec = await reconcileTempbans(deps);
  const claimed = await claimDueTempbans(deps);
  return { ...rec, claimed, nextDueAt: await nextTempbanDueAt(deps) };
}

/**
 * Vorzeitig aufheben: markiert den Eintrag als manuell und sofort fällig, claimt direkt.
 * - active / ban_pending: Unban wird (nach Bann-Bestätigung) sofort eingereiht.
 * - unban_failed: manueller Retry (Versuchszähler auf 0).
 * - unbanning: läuft schon – nur Vermerk, kein zweiter Job.
 */
export async function requestManualUnban(deps: TempbanDeps, id: string, actor: TempbanActor, reason: string | null) {
  const { sql } = deps;
  const nowIso = nowOf(deps).toISOString();
  const rows = await sql.query<Row>(
    `update vrchat_tempban
        set unban_kind = 'manual', unban_by = $2, unban_by_name = $3, unban_reason = $4,
            next_attempt_at = case when status = 'unbanning' then next_attempt_at else $5::timestamptz end,
            attempts = case when status = 'unban_failed' then 0 else attempts end,
            status = case when status = 'unban_failed' then 'active' else status end,
            finished_at = case when status = 'unban_failed' then null else finished_at end,
            updated_at = $5::timestamptz
      where id = $1 and status in ('active', 'ban_pending', 'unban_failed', 'unbanning')
      returning *`,
    [id, actor.id, actor.name, reason, nowIso],
  );
  if (!rows.length) throw new Error("Temp-Bann nicht gefunden oder schon beendet.");
  const t = toTempbanDto(rows[0]);
  await deps.audit({
    source: actor.source,
    action: "vrchat.tempban.unban_requested",
    actorId: actor.id,
    actorName: actor.name,
    targetId: t.targetUserId,
    targetName: t.targetName,
    caseId: t.caseId,
    detail: `Vorzeitiges Entbannen angefordert${reason ? `: ${reason}` : ""} (Temp-Bann von ${t.moderatorName ?? t.moderatorId}, Grund: ${t.reason}, Ablauf ${berlinTime(t.expiresAt)})`,
    meta: auditMeta(t),
  });
  const claimed = t.status === "active" ? await claimDueTempbans(deps) : [];
  const job = claimed.find((c) => c.tempbanId === t.id) ?? null;
  return { tempban: t, unbanJobId: job?.jobId ?? null, alreadyRunning: t.status === "unbanning" };
}

export async function listTempbans(
  deps: TempbanDeps,
  filter: { scope: "open" | "all"; targetUserId?: string | null; limit?: number },
) {
  await reconcileTempbans(deps);
  const lim = Math.max(1, Math.min(200, filter.limit ?? 100));
  const rows = await deps.sql.query<Row>(
    `select * from vrchat_tempban
      where ($1::boolean or status in ${OPEN_SQL} or status = 'unban_failed')
        and ($2::text is null or target_user_id = $2)
      order by created_at desc limit $3`,
    [filter.scope === "all", filter.targetUserId ?? null, lim],
  );
  return rows.map(toTempbanDto);
}

// ---------- „Evtl. noch in der Instanz → bitte ingame kicken“ ----------

export type TempbanPresence = {
  /** in_instance = zuletzt beim Betreten gesehen, kein Verlassen danach; left = Verlassen gemeldet; unknown = keine Daten. */
  status: "in_instance" | "left" | "unknown";
  world: string | null;
  instanceId: string | null;
  seenAt: string | null;
  source: string | null;
};

export type KickHint = {
  type: "vrchat.tempban.kick_hint";
  tempbanId: string;
  groupId: string;
  targetUserId: string;
  targetName: string | null;
  reason: string;
  moderatorName: string | null;
  expiresAt: string;
  status: TempbanStatus;
  presence: TempbanPresence;
  message: string;
  createdAt: string;
  acknowledgedAt: string | null;
};

/** Präsenz aus watchlist_sighting (Desktop/VR/Bridge melden Join/Leave), max. 6 h alt. */
export async function lookupPresence(sql: Sql, targetUserId: string, now: Date): Promise<TempbanPresence> {
  const since = new Date(now.getTime() - 6 * 3600_000).toISOString();
  const rows = await sql.query<Row>(
    `select kind, world, instance_id, seen_at, source from watchlist_sighting
      where usr_id = $1 and seen_at > $2::timestamptz order by seen_at desc limit 1`,
    [targetUserId, since],
  ).catch(() => [] as Row[]);
  const r = rows[0];
  if (!r) return { status: "unknown", world: null, instanceId: null, seenAt: null, source: null };
  return {
    status: r.kind === "leave" ? "left" : "in_instance",
    world: (r.world as string | null) ?? null,
    instanceId: (r.instance_id as string | null) ?? null,
    seenAt: toIso(r.seen_at),
    source: (r.source as string | null) ?? null,
  };
}

export function buildKickHint(t: TempbanDto, presence: TempbanPresence): KickHint {
  const who = t.targetName || t.targetUserId;
  const where = presence.world ? ` (${presence.world})` : "";
  const message =
    presence.status === "in_instance"
      ? `${who} wurde zuletzt in einer Instanz gesehen${where}. Der Temp-Bann greift erst beim nächsten Beitritt – bitte ingame kicken.`
      : presence.status === "left"
        ? `${who} hat die Instanz laut letzter Meldung verlassen. Der Temp-Bann greift beim nächsten Beitritt.`
        : `${who} ist möglicherweise noch in einer Instanz. VRChat setzt Gruppen-Banns erst beim nächsten Beitritt durch – falls anwesend, bitte ingame kicken.`;
  return {
    type: "vrchat.tempban.kick_hint",
    tempbanId: t.id,
    groupId: t.groupId,
    targetUserId: t.targetUserId,
    targetName: t.targetName,
    reason: t.reason,
    moderatorName: t.moderatorName,
    expiresAt: t.expiresAt,
    status: t.status,
    presence,
    message,
    createdAt: t.createdAt,
    acknowledgedAt: t.kickAckAt,
  };
}

/** Offene Kick-Hinweise: Temp-Banns der letzten 2 h (ban_pending/active), noch nicht bestätigt. */
export async function listKickHints(deps: TempbanDeps, opts: { includeAcknowledged?: boolean } = {}) {
  const now = nowOf(deps);
  const since = new Date(now.getTime() - 2 * 3600_000).toISOString();
  const rows = await deps.sql.query<Row>(
    `select * from vrchat_tempban
      where status in ('ban_pending', 'active') and created_at > $1::timestamptz
        and ($2::boolean or kick_ack_at is null)
      order by created_at desc limit 50`,
    [since, Boolean(opts.includeAcknowledged)],
  );
  const out: KickHint[] = [];
  for (const r of rows) {
    const t = toTempbanDto(r);
    out.push(buildKickHint(t, await lookupPresence(deps.sql, t.targetUserId, now)));
  }
  return out;
}

export async function acknowledgeKickHint(deps: TempbanDeps, id: string, actor: TempbanActor) {
  const nowIso = nowOf(deps).toISOString();
  const rows = await deps.sql.query<Row>(
    `update vrchat_tempban set kick_ack_at = $2::timestamptz, kick_ack_by = $3, updated_at = $2::timestamptz
      where id = $1 and kick_ack_at is null returning *`,
    [id, nowIso, actor.id],
  );
  if (!rows.length) return { ok: true as const, already: true };
  const t = toTempbanDto(rows[0]);
  await deps.audit({
    source: actor.source,
    action: "vrchat.tempban.kick_ack",
    actorId: actor.id,
    actorName: actor.name,
    targetId: t.targetUserId,
    targetName: t.targetName,
    caseId: t.caseId,
    detail: "Ingame-Kick / nicht mehr anwesend bestätigt",
    meta: { tempbanId: t.id },
  });
  return { ok: true as const, already: false };
}

/** Hinweis nach dem Anlegen auf den Alert-Bus (Bot / Desktop / VR) legen. */
export async function publishKickHint(deps: TempbanDeps, hint: KickHint) {
  if (!deps.alert) return;
  await deps.alert({
    kind: "tempban.kick_hint",
    severity: hint.presence.status === "left" ? "info" : "warn",
    title: "Temp-Bann: evtl. noch in der Instanz – bitte ingame kicken",
    body: hint.message,
    dedupKey: `tempban:kick:${hint.tempbanId}`,
    ttlMinutes: 60,
    payload: {
      type: hint.type,
      tempbanId: hint.tempbanId,
      groupId: hint.groupId,
      targetUserId: hint.targetUserId,
      targetName: hint.targetName,
      expiresAt: hint.expiresAt,
      presence: hint.presence.status,
      world: hint.presence.world,
      instanceId: hint.presence.instanceId,
      seenAt: hint.presence.seenAt,
    },
  });
}
