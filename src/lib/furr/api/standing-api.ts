// Stufen-Moderation + Account-Standing (ServerFns für Desktop-UI, Helfer für Bot-Bridge).
// Nur FurrBox-eigene Daten (mod_sanction + furr_audit), keine inoffiziellen VRChat-APIs.
// Evidence-API bleibt unverändert: evidence_ref ist nur ein Verweis (Clip-/Fall-Link oder ID).
import { createServerFn } from "@tanstack/react-start";
import { accessMiddleware } from "../access";
import { appendAudit, type AuditSource } from "../audit";
import { publishAlertLater } from "../alerts";
import { getSql, iso, newId, requirePermission } from "../core";
import { computeStanding, canonicalType, SANCTION_TYPES_ALL, type StandingResult } from "../standing/standing.ts";

export type AppealStatus = "open" | "accepted" | "rejected";
const TYPES = new Set<string>(SANCTION_TYPES_ALL);
const PLATFORMS = new Set(["discord", "vrchat"]);
const APPEAL_DECISIONS = new Set(["accepted", "rejected"]);
const BOT_ACTORS = new Set(["", "bot", "system"]);
const MAX_BULK = 100;

export type SanctionEntryDto = {
  id: string;
  platform: string;
  targetId: string;
  targetName: string | null;
  type: string;
  /** Kanonischer Typ (mute→chat_mute, ban→group_ban). */
  canonicalType: string | null;
  reason: string;
  caseId: string | null;
  expiresAt: string | null;
  permanent: boolean;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  active: boolean;
  liftedAt: string | null;
  liftedBy: string | null;
  liftReason: string | null;
  modNote: string | null;
  evidenceRef: string | null;
  appeal: {
    status: AppealStatus;
    text: string | null;
    openedAt: string | null;
    decidedBy: string | null;
    decidedAt: string | null;
  } | null;
};

type Row = Record<string, unknown>;
const COLS = `id, platform, target_id, target_name, coalesce(type, kind) as type, reason, case_id, expires_at,
  created_by, created_by_name, created_at, active, lifted_at, lifted_by, lift_reason, mod_note, evidence_ref,
  appeal_status, appeal_text, appeal_opened_at, appeal_decided_by, appeal_decided_at`;

function toDto(r: Row): SanctionEntryDto {
  const type = String(r.type ?? "");
  return {
    id: String(r.id),
    platform: String(r.platform ?? "discord"),
    targetId: String(r.target_id ?? ""),
    targetName: (r.target_name as string | null) ?? null,
    type,
    canonicalType: canonicalType(type),
    reason: String(r.reason ?? ""),
    caseId: (r.case_id as string | null) ?? null,
    expiresAt: iso(r.expires_at),
    permanent: r.expires_at == null && type !== "warn" && type !== "kick",
    createdBy: String(r.created_by ?? ""),
    createdByName: (r.created_by_name as string | null) ?? null,
    createdAt: iso(r.created_at) ?? "",
    active: Boolean(r.active),
    liftedAt: iso(r.lifted_at),
    liftedBy: (r.lifted_by as string | null) ?? null,
    liftReason: (r.lift_reason as string | null) ?? null,
    modNote: (r.mod_note as string | null) ?? null,
    evidenceRef: (r.evidence_ref as string | null) ?? null,
    appeal: r.appeal_status
      ? {
          status: r.appeal_status as AppealStatus,
          text: (r.appeal_text as string | null) ?? null,
          openedAt: iso(r.appeal_opened_at),
          decidedBy: (r.appeal_decided_by as string | null) ?? null,
          decidedAt: iso(r.appeal_decided_at),
        }
      : null,
  };
}

function str(v: unknown, max: number): string | null {
  const s = v == null ? "" : String(v).trim();
  return s ? s.slice(0, max) : null;
}

// ---------- Validierung (gemeinsam ServerFn + Bridge) ----------
export type CreateEntryInput = {
  platform: string;
  targetId: string;
  targetName: string | null;
  type: string;
  reason: string;
  caseId: string | null;
  expiresAt: string | null;
  modNote: string | null;
  evidenceRef: string | null;
};

export function parseCreateEntry(input: Record<string, unknown>): CreateEntryInput {
  const type = String(input.type ?? "");
  if (!TYPES.has(type)) throw new Error("Typ ungültig.");
  const targetId = str(input.targetId, 80);
  if (!targetId) throw new Error("Ziel fehlt.");
  const reason = str(input.reason, 512) ?? "";
  if (reason.length < 3) throw new Error("Begründung mindestens 3 Zeichen.");
  let expiresAt = str(input.expiresAt, 40);
  const durationMs = input.durationMs != null ? Number(input.durationMs) : null;
  if (!expiresAt && durationMs && durationMs > 0) expiresAt = new Date(Date.now() + durationMs).toISOString();
  if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) throw new Error("Ablaufdatum ungültig.");
  const evidenceRef = str(input.evidenceRef, 500);
  if (evidenceRef && /^(javascript|data):/i.test(evidenceRef)) throw new Error("Beweis-Link ungültig.");
  return {
    platform: PLATFORMS.has(String(input.platform)) ? String(input.platform) : "vrchat",
    targetId,
    targetName: str(input.targetName, 100),
    type,
    reason,
    caseId: str(input.caseId, 200),
    expiresAt,
    modNote: str(input.modNote, 2000),
    evidenceRef,
  };
}

// ---------- Kern (server-only) ----------
type Actor = { id: string; name: string | null; source: AuditSource };

function assertRealMod(actor: Actor) {
  if (BOT_ACTORS.has(actor.id.trim().toLowerCase())) throw new Error("Eintrag braucht einen echten Mod (nicht Bot).");
}

export async function createEntry(input: CreateEntryInput, actor: Actor) {
  assertRealMod(actor);
  const sql = await getSql();
  const id = newId();
  // discord_id/kind mitschreiben, damit Bot-Altpfade (bridge-ideen) die Einträge weiter sehen.
  const legacyKind = input.type === "chat_mute" ? "mute" : input.type;
  await sql`
    insert into mod_sanction (id, platform, target_id, target_name, type, kind, discord_id, reason, case_id, expires_at,
      created_by, created_by_name, mod_note, evidence_ref, active)
    values (${id}, ${input.platform}, ${input.targetId}, ${input.targetName}, ${input.type}, ${legacyKind},
      ${input.platform === "discord" ? input.targetId : null}, ${input.reason}, ${input.caseId}, ${input.expiresAt},
      ${actor.id}, ${actor.name}, ${input.modNote}, ${input.evidenceRef}, true)`;
  const auditId = await appendAudit({
    source: actor.source,
    action: `sanction.${input.type}`,
    actorId: actor.id,
    actorName: actor.name,
    targetId: input.targetId,
    targetName: input.targetName,
    caseId: input.caseId,
    detail: input.reason,
    meta: { sanctionId: id, expiresAt: input.expiresAt, evidenceRef: input.evidenceRef },
  });
  const ct = canonicalType(input.type);
  publishAlertLater({
    kind: "sanction.change",
    severity: ct === "group_ban" ? "critical" : "warn",
    title: `Sanktion: ${input.type}`,
    body: `${input.targetName || input.targetId} – ${input.reason}`,
    dedupKey: `sanction:${input.platform}:${input.targetId}:${input.type}`,
    payload: { sanctionId: id, platform: input.platform, type: input.type, caseId: input.caseId },
  });
  const standing = await loadStanding(input.targetId);
  return { ok: true as const, id, auditId, standing };
}

export type ListFilter = { targetId: string | null; type: string | null; active: boolean | null; limit: number };

export function parseListFilter(input: Record<string, unknown> | null): ListFilter {
  const type = input?.type ? String(input.type) : null;
  return {
    targetId: str(input?.targetId, 80),
    type: type && TYPES.has(type) ? type : null,
    active: input?.active == null ? null : Boolean(input.active),
    limit: Math.min(500, Math.max(1, Number(input?.limit) || 200)),
  };
}

async function deactivateExpired() {
  const sql = await getSql();
  await sql`update mod_sanction set active = false where active and expires_at is not null and expires_at < now()`;
}

export async function listEntries(f: ListFilter): Promise<SanctionEntryDto[]> {
  await deactivateExpired();
  const sql = await getSql();
  const rows = await sql.query<Row>(
    `select ${COLS} from mod_sanction
     where ($1::text is null or target_id = $1 or discord_id = $1)
       and ($2::text is null or coalesce(type, kind) = $2)
       and ($3::boolean is null or active = $3)
     order by created_at desc limit $4`,
    [f.targetId, f.type, f.active, f.limit],
  );
  return rows.map(toDto);
}

export async function liftEntries(ids: string[], reason: string | null, actor: Actor) {
  const clean = [...new Set(ids.map((i) => String(i ?? "").trim()).filter(Boolean))].slice(0, MAX_BULK);
  if (!clean.length) throw new Error("Keine Einträge angegeben.");
  const sql = await getSql();
  const rows = await sql.query<{ id: string; target_id: string; type: string; case_id: string | null }>(
    `update mod_sanction set active = false, lifted_at = now(), lifted_by = $2, lift_reason = $3
     where id = any($1::text[]) and active and lifted_at is null
     returning id, target_id, coalesce(type, kind) as type, case_id`,
    [clean, actor.id, reason],
  );
  for (const r of rows) {
    await appendAudit({
      source: actor.source,
      action: clean.length > 1 ? "sanction.lift_bulk" : "sanction.lift",
      actorId: actor.id,
      actorName: actor.name,
      targetId: r.target_id,
      caseId: r.case_id,
      detail: reason,
      meta: { sanctionId: r.id, type: r.type, bulkSize: clean.length },
    });
  }
  const lifted = rows.map((r) => r.id);
  return { ok: true as const, lifted, notFound: clean.filter((i) => !lifted.includes(i)) };
}

export async function setAppeal(
  id: string,
  action: "open" | "accepted" | "rejected",
  text: string | null,
  actor: Actor,
) {
  const sql = await getSql();
  const rows =
    action === "open"
      ? await sql<{ id: string; target_id: string; case_id: string | null }>`
          update mod_sanction set appeal_status = 'open', appeal_text = ${text}, appeal_opened_at = now(),
            appeal_decided_by = null, appeal_decided_at = null
          where id = ${id} and (appeal_status is null or appeal_status = 'rejected')
          returning id, target_id, case_id`
      : await sql<{ id: string; target_id: string; case_id: string | null }>`
          update mod_sanction set appeal_status = ${action}, appeal_decided_by = ${actor.id}, appeal_decided_at = now(),
            active = case when ${action} = 'accepted' then false else active end,
            lifted_at = case when ${action} = 'accepted' and lifted_at is null then now() else lifted_at end,
            lifted_by = case when ${action} = 'accepted' and lifted_by is null then ${actor.id} else lifted_by end,
            lift_reason = case when ${action} = 'accepted' and lift_reason is null then 'Einspruch angenommen' else lift_reason end
          where id = ${id} and appeal_status = 'open'
          returning id, target_id, case_id`;
  if (!rows.length) throw new Error("Eintrag nicht gefunden oder Einspruch-Status passt nicht.");
  await appendAudit({
    source: actor.source,
    action: `sanction.appeal_${action}`,
    actorId: actor.id,
    actorName: actor.name,
    targetId: rows[0].target_id,
    caseId: rows[0].case_id,
    detail: text,
    meta: { sanctionId: id },
  });
  return { ok: true as const, id };
}

export async function loadStanding(targetId: string): Promise<StandingResult & { targetId: string }> {
  const sql = await getSql();
  const rows = await sql<Row>`
    select coalesce(type, kind) as type, created_at, expires_at, lifted_at, appeal_status
    from mod_sanction where target_id = ${targetId} or discord_id = ${targetId}`;
  const res = computeStanding(
    rows.map((r) => ({
      type: String(r.type ?? ""),
      createdAt: iso(r.created_at) ?? new Date().toISOString(),
      expiresAt: iso(r.expires_at),
      liftedAt: iso(r.lifted_at),
      appealStatus: (r.appeal_status as string | null) ?? null,
    })),
  );
  return { targetId, ...res };
}

// ---------- ServerFns (Desktop-UI, Session-Auth, Recht canUseEvidence wie sanctions/evidence) ----------
async function uiActor(userId: string): Promise<Actor> {
  const me = await requirePermission(userId, "canUseEvidence");
  return { id: userId, name: me.displayName ?? null, source: "furrbox" };
}

export const createSanctionEntry = createServerFn({ method: "POST" })
  .validator((input: Record<string, unknown>) => parseCreateEntry(input ?? {}))
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => createEntry(data, await uiActor(context.userId)));

export const listSanctionEntries = createServerFn({ method: "GET" })
  .validator((input: Record<string, unknown> | null) => parseListFilter(input))
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => {
    await requirePermission(context.userId, "canUseEvidence");
    return listEntries(data);
  });

export const liftSanctionEntry = createServerFn({ method: "POST" })
  .validator((input: { id: string; reason?: string }) => ({ id: String(input?.id ?? ""), reason: str(input?.reason, 200) }))
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => {
    const r = await liftEntries([data.id], data.reason, await uiActor(context.userId));
    if (!r.lifted.length) throw new Error("Sanktion nicht gefunden oder schon beendet.");
    return r;
  });

export const liftSanctionEntriesBulk = createServerFn({ method: "POST" })
  .validator((input: { ids: string[]; reason?: string }) => ({
    ids: Array.isArray(input?.ids) ? input.ids.map(String) : [],
    reason: str(input?.reason, 200),
  }))
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => liftEntries(data.ids, data.reason, await uiActor(context.userId)));

export const getStanding = createServerFn({ method: "GET" })
  .validator((input: { targetId: string }) => {
    const targetId = str(input?.targetId, 80);
    if (!targetId) throw new Error("Ziel fehlt.");
    return { targetId };
  })
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => {
    await requirePermission(context.userId, "canUseEvidence");
    return loadStanding(data.targetId);
  });

export const updateSanctionAppeal = createServerFn({ method: "POST" })
  .validator((input: { id: string; status: string; text?: string }) => {
    const status = String(input?.status ?? "");
    if (status !== "open" && !APPEAL_DECISIONS.has(status)) throw new Error("Einspruch-Status ungültig.");
    return { id: String(input?.id ?? ""), status: status as "open" | "accepted" | "rejected", text: str(input?.text, 1000) };
  })
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => setAppeal(data.id, data.status, data.text, await uiActor(context.userId)));
