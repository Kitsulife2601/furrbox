// Temporäre VRChat-Gruppen-Banns: ServerFns (Desktop/VR, Session-Auth) + Helfer für die Bot-Bridge.
// Logik in ../tempban/tempban.ts (testbar). VRChat selbst spricht nur der Bot (vrchat_job), mit dem
// Gruppen-Login des eigenen Accounts – keine inoffiziellen Endpunkte, kein Scraping.
import { createServerFn } from "@tanstack/react-start";
import { accessMiddleware } from "../access";
import { appendAudit } from "../audit";
import { publishAlert } from "../alerts";
import { bridgeStatus, getSql, newId, requirePermission } from "../core";
import { BOT_JOB_STALE_MSG } from "../http";
import { effectiveRole, permissionsFor } from "../roles";
import {
  TEMPBAN_MAX_SEC,
  TEMPBAN_MIN_SEC,
  TEMPBAN_PRESETS,
  acknowledgeKickHint,
  buildKickHint,
  createTempban,
  listKickHints,
  listTempbans,
  lookupPresence,
  publishKickHint,
  reconcileTempbans,
  requestManualUnban,
  tickTempbans,
  type CreateTempbanInput,
  type TempbanActor,
  type TempbanDeps,
} from "../tempban/tempban.ts";

export type { KickHint, TempbanDto, TempbanStatus } from "../tempban/tempban.ts";
export const TEMPBAN_LIMITS = { presets: TEMPBAN_PRESETS, minSec: TEMPBAN_MIN_SEC, maxSec: TEMPBAN_MAX_SEC };

export async function tempbanDeps(): Promise<TempbanDeps> {
  return {
    sql: await getSql(),
    newId,
    audit: (input) => appendAudit(input),
    // Alerts dürfen eine Mod-Aktion nie scheitern lassen (Dedup/Rate-Limit im Alert-Bus).
    alert: (input) => publishAlert(input).catch((err) => console.warn("[furrbox] tempban alert", err)),
  };
}

async function connectedGroupId() {
  const sql = await getSql();
  const rows = await sql<{ group_id: string | null }>`select group_id from vrchat_connection where id = 1`;
  const g = rows[0]?.group_id ?? "";
  if (!g.startsWith("grp_")) throw new Error("Es ist keine VRChat-Gruppe verbunden.");
  return g;
}

/** Wie enqueue() in vrchat.ts: ohne Bot kein Bann – sofort klare Antwort statt hängendem Job. */
async function requireBotOnline() {
  const bot = await bridgeStatus();
  if (!bot.configured) throw new Error("BOT_BRIDGE_TOKEN ist nicht gesetzt – VRChat-Jobs können nicht zugestellt werden.");
  if (!bot.connected) throw new Error(BOT_JOB_STALE_MSG);
}

export function parseCreateInput(input: Record<string, unknown>, groupId: string): CreateTempbanInput {
  const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
  return {
    groupId,
    targetUserId: String(input.targetUserId ?? input.userId ?? "").trim(),
    targetName: input.targetName || input.userName ? String(input.targetName ?? input.userName).trim().slice(0, 100) : null,
    reason: String(input.reason ?? "").trim().slice(0, 512),
    caseId: input.caseId ? String(input.caseId).trim().slice(0, 80) : null,
    preset: input.preset ? String(input.preset).trim() : null,
    durationSec: num(input.durationSec),
    durationMinutes: num(input.durationMinutes),
  };
}

/** Anlegen + Kick-Hinweis (Event) – gemeinsam für ServerFn und Bridge. */
export async function createTempbanWithHint(input: CreateTempbanInput, actor: TempbanActor) {
  const deps = await tempbanDeps();
  const res = await createTempban(deps, input, actor);
  const hint = buildKickHint(res.tempban, await lookupPresence(deps.sql, res.tempban.targetUserId, new Date()));
  await publishKickHint(deps, hint);
  return { ok: true as const, tempban: res.tempban, banJobId: res.banJobId, auditId: res.auditId, kickHint: hint };
}

/**
 * Bridge: Discord-ID des Mods → FurrBox-Rolle (Profil + Discord-Privileg) → canModerateVrchat,
 * genau wie vrchatModerate es für die Desktop-UI prüft.
 */
export async function bridgeTempbanActor(
  body: Record<string, unknown>,
  need: "canModerateVrchat" | "canViewPresence" = "canModerateVrchat",
): Promise<TempbanActor> {
  const discordId = String(body.moderatorId ?? "").trim();
  if (!/^\d{17,22}$/.test(discordId)) throw new Error("moderatorId (Discord-ID des Mods) fehlt");
  const sql = await getSql();
  const rows = await sql<{ role: string | null; display_name: string | null; highest_privilege: string | null; dm_name: string | null }>`
    select p.role, p.display_name, dm.highest_privilege, coalesce(dm.nickname, dm.display_name, dm.username) as dm_name
    from (select ${discordId}::text as discord_id) x
    left join furr_profile p on p.discord_id = x.discord_id
    left join discord_member dm on dm.discord_id = x.discord_id`;
  const r = rows[0];
  if (!permissionsFor(effectiveRole(r?.role, r?.highest_privilege))[need]) {
    throw new Error(
      need === "canModerateVrchat"
        ? "Dafür fehlt dir die Berechtigung (VRChat-Moderation ab Moderator)."
        : "Dafür fehlt dir die Berechtigung (nur für das Team).",
    );
  }
  const name = body.moderatorName ? String(body.moderatorName).slice(0, 100) : r?.display_name || r?.dm_name || null;
  return { id: discordId, name, source: "bot" };
}

/** Scheduler-Tick im Bridge-Queue-Poll (Bot ist dann nachweislich online). */
export async function runTempbanTick() {
  return tickTempbans(await tempbanDeps());
}

/** Nach vrchat-result eines Temp-Bann-Jobs: sofort abgleichen (Audit ohne Warten auf den nächsten Poll). */
export async function reconcileTempbansNow() {
  return reconcileTempbans(await tempbanDeps());
}

export async function liftTempbanFor(body: { id?: string; targetUserId?: string; reason?: string | null }, actor: TempbanActor) {
  const deps = await tempbanDeps();
  let id = String(body.id ?? "").trim();
  if (!id && body.targetUserId) {
    const open = await listTempbans(deps, { scope: "open", targetUserId: String(body.targetUserId).trim() });
    id = open[0]?.id ?? "";
  }
  if (!id) throw new Error("Temp-Bann nicht gefunden oder schon beendet.");
  const res = await requestManualUnban(deps, id, actor, body.reason ? String(body.reason).trim().slice(0, 200) : null);
  return { ok: true as const, ...res };
}

export async function listTempbansFor(body: Record<string, unknown> | null) {
  const deps = await tempbanDeps();
  return listTempbans(deps, {
    scope: body?.scope === "all" ? "all" : "open",
    targetUserId: body?.targetUserId ? String(body.targetUserId).trim().slice(0, 80) : null,
    limit: Number(body?.limit) || 100,
  });
}

export async function listKickHintsFor(includeAcknowledged = false) {
  return listKickHints(await tempbanDeps(), { includeAcknowledged });
}

export async function ackKickHintFor(id: string, actor: TempbanActor) {
  return acknowledgeKickHint(await tempbanDeps(), id, actor);
}

async function uiActor(userId: string): Promise<TempbanActor> {
  const me = await requirePermission(userId, "canModerateVrchat");
  return { id: userId, name: me.displayName ?? null, source: "furrbox" };
}

// ---------- ServerFns ----------

/** Moderator+: Temp-Bann anlegen (Preset 30m/2h/24h/7d oder durationMinutes 5…43 200). */
export const createVrchatTempban = createServerFn({ method: "POST" })
  .validator((input: {
    targetUserId: string;
    targetName?: string;
    reason: string;
    caseId?: string | null;
    preset?: string | null;
    durationMinutes?: number | null;
  }) => (input && typeof input === "object" ? (input as Record<string, unknown>) : {}))
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => {
    const actor = await uiActor(context.userId);
    const groupId = await connectedGroupId();
    await requireBotOnline();
    return createTempbanWithHint(parseCreateInput(data, groupId), actor);
  });

/** Moderator+: vorzeitig aufheben (oder nach unban_failed erneut versuchen). */
export const liftVrchatTempban = createServerFn({ method: "POST" })
  .validator((input: { id: string; reason?: string }) => ({
    id: String(input?.id ?? "").trim(),
    reason: input?.reason ? String(input.reason).trim().slice(0, 200) : null,
  }))
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => {
    const actor = await uiActor(context.userId);
    await requireBotOnline();
    return liftTempbanFor(data, actor);
  });

/** Team: offene (inkl. unban_failed) oder alle Temp-Banns. */
export const listVrchatTempbans = createServerFn({ method: "GET" })
  .validator((input: { scope?: "open" | "all"; targetUserId?: string; limit?: number } | null) => ({
    scope: input?.scope === "all" ? "all" : "open",
    targetUserId: input?.targetUserId ? String(input.targetUserId) : undefined,
    limit: Number(input?.limit) || 100,
  }))
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => {
    await requirePermission(context.userId, "canUseEvidence");
    return { tempbans: await listTempbansFor(data), limits: TEMPBAN_LIMITS };
  });

/** Team (FurrBox VR / Desktop): offene „evtl. noch in der Instanz → ingame kicken“-Hinweise. */
export const listTempbanKickHints = createServerFn({ method: "GET" })
  .validator((input: { includeAcknowledged?: boolean } | null) => ({ includeAcknowledged: Boolean(input?.includeAcknowledged) }))
  .middleware([accessMiddleware])
  .handler(async ({ context, data }) => {
    await requirePermission(context.userId, "canUseEvidence");
    const hints = await listKickHintsFor(data.includeAcknowledged);
    return { hints, suggestedPollMs: hints.length ? 5_000 : 15_000 };
  });

/** Team: „gekickt / nicht mehr da“ bestätigen – Hinweis verschwindet für alle. */
export const ackTempbanKickHint = createServerFn({ method: "POST" })
  .validator((id: string) => String(id ?? "").trim())
  .middleware([accessMiddleware])
  .handler(async ({ context, data: id }) => {
    const me = await requirePermission(context.userId, "canUseEvidence");
    if (!id) throw new Error("Temp-Bann-ID fehlt.");
    return ackKickHintFor(id, { id: context.userId, name: me.displayName ?? null, source: "furrbox" });
  });
