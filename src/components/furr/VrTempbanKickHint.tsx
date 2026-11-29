// Temp-Bann-Kick-Hinweis am Handgelenk (Karte). Hook/Texte: @/lib/furr/vr-tempban-kick.
import { Ban, Check } from "lucide-react";
import { type KickHint } from "@/lib/furr/api/tempban-api";
import { kickHintLine } from "@/lib/furr/vr-tempban-kick";
import { cn } from "@/lib/utils";

/** Offene Karte (in_instance deutlich, unknown dezent). Knopf quittiert nur – kein VRChat-Kick. */
export function TempbanKickHintCard({
  hint,
  onAck,
  busy,
  error,
}: {
  hint: KickHint;
  onAck: (id: string) => void;
  busy: boolean;
  error: string | null;
}) {
  const inInst = hint.presence.status === "in_instance";
  const where = [hint.presence.world, hint.presence.instanceId].filter(Boolean).join(" · ");
  return (
    <div
      className={cn(
        "furr-vr-notice relative flex flex-col gap-2 overflow-hidden rounded-2xl border-2 px-3 py-2",
        inInst ? "border-amber-400 bg-amber-500/22" : "border-amber-400/55 bg-amber-500/10",
      )}
    >
      <span aria-hidden className="furr-vr-ring furr-vr-ring-amber pointer-events-none absolute inset-0 rounded-[14px]" />
      <div className="relative flex items-center gap-3">
        <Ban className="furr-vr-pop size-8 shrink-0 text-amber-300" />
        <div className="min-w-0 flex-1">
          <p className="text-[12px] font-bold uppercase tracking-wide text-amber-200">
            Temp-Bann{inInst ? " · noch in der Instanz" : " · Anwesenheit unklar"}
          </p>
          <p className="text-[16px] font-bold leading-tight">{kickHintLine(hint)}</p>
          {where && <p className="truncate text-[12px] text-white/70">{where}</p>}
        </div>
      </div>
      <div className="relative flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => onAck(hint.tempbanId)}
          className="flex items-center gap-1.5 rounded-xl bg-white/15 px-3 py-2 text-[13px] font-semibold transition duration-150 hover:bg-emerald-500/60 active:scale-95 disabled:opacity-40"
          title="Bestätigt: Person wurde ingame gekickt oder ist nicht mehr da. FurrBox kickt nicht selbst."
        >
          <Check className="size-4" /> {busy ? "…" : "Gekickt"}
        </button>
        <p className="text-[11px] text-white/50">FurrBox kickt nicht selbst – in VRChat kicken, dann quittieren.</p>
      </div>
      {error && <p className="relative truncate text-[12px] text-red-200">{error}</p>}
    </div>
  );
}
