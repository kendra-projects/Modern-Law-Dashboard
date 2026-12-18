import type { SupabaseClient } from "@supabase/supabase-js"
import type { Database, IntakeStep } from "@/types/database"

// The hold on mediation consults booked from 16 to 18 Dec 2026, while their
// process was being worked out: such a lead has status "stopped" and a
// "mediation_hold" step saying why, and nothing automated runs on it. New
// mediation bookings aren't held: they follow their own process
// (lib/mediation.ts). This only keeps the held ones labeled.

export const MEDIATION_HOLD = "mediation_hold"

type Db = SupabaseClient<Database>

export { isMediationType } from "@/lib/mediation"

export const mediationHeld = (steps: Pick<IntakeStep, "step_key" | "state">[]) =>
  steps.some((s) => s.step_key === MEDIATION_HOLD && s.state === "done")

/** The held mediation leads among these, for lists. */
export async function mediationLeads(db: Db, leadIds: string[]): Promise<string[]> {
  if (!leadIds.length) return []
  const { data } = await db.from("intake_steps").select("lead_id").eq("step_key", MEDIATION_HOLD).eq("state", "done").in("lead_id", leadIds)
  return (data ?? []).map((r) => r.lead_id as string)
}
