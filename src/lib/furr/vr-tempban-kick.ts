// Temp-Bann-Kick-Hinweis: Polling + Texte für die Handgelenk-UI.
// VRChat-API-Banns greifen erst beim Rejoin – FurrBox kickt nicht selbst.
// pollAlerts (Wake) + listTempbanKickHints (Präsenz/Ack); zugeklappt 10–15 s.
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { pollAlerts } from "@/lib/furr/api/alerts-api";
import { ackTempbanKickHint, listTempbanKickHints, type KickHint } from "@/lib/furr/api/tempban-api";
import { errorMessage } from "@/lib/furr/client";
import { useDocumentVisible } from "@/lib/furr/live-interval";
import { MOTION } from "@/lib/furr/motion";
import { pushVrAlert, vrHaptic } from "@/lib/furr/vr-alerts";

const QUERY_KEY = ["furr", "vr", "tempban-kick-hints"] as const;
const LEFT_TOAST_MS = 3_200;
const MAX_CARDS = 2;

type KickQuery = {
  hints: KickHint[];
  suggestedPollMs: number;
  wake: boolean;
};

/** Ablaufzeit in Europe/Berlin, kurz lesbar am Handgelenk. */
export function formatTempbanUntil(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "–";
  return d.toLocaleString("de-DE", {
    timeZone: "Europe/Berlin",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function kickHintLine(h: KickHint) {
  const name = h.targetName || h.targetUserId;
  const until = formatTempbanUntil(h.expiresAt);
  if (h.presence.status === "in_instance") {
    return `${name} hat Temp-Bann bis ${until} – noch in der Instanz, ingame kicken`;
  }
  if (h.presence.status === "left") {
    return `${name} hat Temp-Bann bis ${until} – Instanz verlassen`;
  }
  return `${name} hat Temp-Bann bis ${until} – Anwesenheit unklar`;
}

function pollMs(collapsed: boolean, suggested: number | undefined, hasOpen: boolean) {
  const s = suggested ?? (hasOpen ? 5_000 : 15_000);
  if (collapsed) return Math.max(s, hasOpen ? 10_000 : 15_000);
  return s;
}

function isPermissionError(e: unknown) {
  return /recht|erlaubt|permission|zugriff/i.test(String((e as Error)?.message ?? e));
}

async function fetchKickState(afterId: { current: string | null }, baseline: { current: boolean }, off: { current: boolean }): Promise<KickQuery> {
  let wake = false;
  try {
    const { alerts } = await pollAlerts({ data: { afterId: afterId.current, limit: 20 } });
    if (!baseline.current) {
      // Baseline: bestehende Alerts nicht als neu werten (kein Toast-Sturm beim Öffnen).
      baseline.current = true;
      afterId.current = alerts[0]?.id ?? afterId.current;
    } else if (alerts.length) {
      const ordered = afterId.current ? alerts : [...alerts].reverse();
      afterId.current = ordered[ordered.length - 1]?.id ?? afterId.current;
      wake = ordered.some((a) => a.kind === "tempban.kick_hint" && (!a.channels.length || a.channels.includes("vr")));
    }
  } catch (e) {
    if (isPermissionError(e)) {
      off.current = true;
      return { hints: [], suggestedPollMs: 60_000, wake: false };
    }
  }
  try {
    const res = await listTempbanKickHints({ data: {} });
    return { hints: res.hints, suggestedPollMs: res.suggestedPollMs, wake };
  } catch (e) {
    if (isPermissionError(e)) {
      off.current = true;
      return { hints: [], suggestedPollMs: 60_000, wake: false };
    }
    throw e;
  }
}

export function useTempbanKickHints(args: {
  /** Nur Staff On-Duty – sonst kein Poll und keine Anzeige. */
  enabled: boolean;
  mute: boolean;
  collapsed: boolean;
  boost: (ms: number) => void;
}) {
  const { enabled, mute, collapsed, boost } = args;
  const qc = useQueryClient();
  const lastAlertId = useRef<string | null>(null);
  const alertBaseline = useRef(false);
  const alertsOff = useRef(false);
  /** IDs, die schon als „verlassen“ gemeldet wurden – kein erneuter Toast. */
  const seenLeft = useRef(new Set<string>());
  /** IDs, für die schon geweckt/haptisch gepoppt wurde (kein Spam bei jedem Poll). */
  const announced = useRef(new Set<string>());
  const [ackError, setAckError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const visible = useDocumentVisible();

  const query = useQuery({
    queryKey: QUERY_KEY,
    enabled: enabled && !alertsOff.current,
    retry: false,
    queryFn: () => fetchKickState(lastAlertId, alertBaseline, alertsOff),
    refetchInterval: (q) => {
      if (!visible || !enabled || alertsOff.current) return false;
      const d = q.state.data;
      const hasOpen = (d?.hints ?? []).some((h) => !h.acknowledgedAt && h.presence.status !== "left");
      return pollMs(collapsed, d?.suggestedPollMs, hasOpen);
    },
  });

  const data = query.data;

  useEffect(() => {
    if (!enabled || !data) return;
    if (data.wake) boost(MOTION.alertPulseMs);
    for (const h of data.hints) {
      if (h.acknowledgedAt) continue;
      if (h.presence.status === "left") {
        if (seenLeft.current.has(h.tempbanId)) continue;
        seenLeft.current.add(h.tempbanId);
        if (!mute) {
          boost(MOTION.popMs);
          pushVrAlert({
            id: `tempban-left-${h.tempbanId}`,
            tone: "green",
            title: "Temp-Bann",
            text: kickHintLine(h),
            kind: "tempban-kick",
            ttlMs: LEFT_TOAST_MS,
          });
        }
        continue;
      }
      if (announced.current.has(h.tempbanId)) continue;
      announced.current.add(h.tempbanId);
      boost(MOTION.alertPulseMs);
      if (!mute) vrHaptic(h.presence.status === "in_instance");
    }
  }, [enabled, mute, boost, data]);

  async function ack(id: string) {
    if (busyId) return;
    setBusyId(id);
    setAckError(null);
    boost(MOTION.popMs);
    try {
      await ackTempbanKickHint({ data: id });
      announced.current.add(id);
      seenLeft.current.add(id);
      await qc.invalidateQueries({ queryKey: QUERY_KEY });
    } catch (e) {
      setAckError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  }

  const liveCards = (data?.hints ?? []).filter((h) => !h.acknowledgedAt && h.presence.status !== "left").slice(0, MAX_CARDS);
  return { cards: liveCards, ack, busyId, ackError };
}

export function collapsedKickNotice(hint: KickHint) {
  return {
    id: hint.tempbanId,
    tone: "amber" as const,
    title: hint.targetName || hint.targetUserId,
    text: hint.presence.status === "in_instance" ? "Temp-Bann – noch in der Instanz, ingame kicken" : "Temp-Bann – Anwesenheit unklar",
  };
}
