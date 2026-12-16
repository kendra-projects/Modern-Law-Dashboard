import type { SupabaseClient } from "@supabase/supabase-js"
import type { Database, IntakeStep } from "@/types/database"
import { logStep } from "@/lib/intake-step-log"

// Mediation consults ("30 Minute Mediation Initial Consultation with …") are
// getting their own process (Kendra, 16 Dec 2026). Until it's built, one is
// shown on the dashboard and nothing else happens to it: no conflict search,
// Slack alert or post, Grow note or card, Clio matter, portal invite, text,
// calendar invite or Lexi pause, from the dashboard or the bot.
//
// The lead gets status "stopped", which every automated step already skips, and
// a "mediation_hold" step saying why. Nothing automated ever lifts it.

export const MEDIATION_HOLD = "mediation_hold"

type Db = SupabaseClient<Database>

/** Acuity's mediation appointment types, by name. */
export const isMediationType = (type: string | null | undefined) => /mediat/i.test(type ?? "")

export const mediationHeld = (steps: Pick<IntakeStep, "step_key" | "state">[]) =>
  steps.some((s) => s.step_key === MEDIATION_HOLD && s.state === "done")

/** Say on the lead why it's stopped. */
export const logMediationHold = (db: Db, leadId: string, type: string | null | undefined) =>
  logStep(db, { lead_id: leadId, step_key: MEDIATION_HOLD, state: "done", detail: { by: "Automatic", type: type ?? null } })

/** Stop an open lead whose booking is (or was changed to) a mediation consult. True when it did. */
export async function holdMediation(db: Db, leadId: string, type: string | null | undefined): Promise<boolean> {
  if (!isMediationType(type)) return false
  const { data } = await db
    .from("intake_leads")
    .update({ status: "stopped" })
    .eq("id", leadId)
    .not("status", "in", "(canceled,stopped,failed,done)")
    .select("id")
  if (!data?.length) return false
  await logMediationHold(db, leadId, type)
  return true
}

/** The held mediation leads among these, for lists. */
export async function mediationLeads(db: Db, leadIds: string[]): Promise<string[]> {
  if (!leadIds.length) return []
  const { data } = await db.from("intake_steps").select("lead_id").eq("step_key", MEDIATION_HOLD).eq("state", "done").in("lead_id", leadIds)
  return (data ?? []).map((r) => r.lead_id as string)
}
