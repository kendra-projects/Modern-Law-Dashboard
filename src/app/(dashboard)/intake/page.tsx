import { createClient } from "@/lib/supabase/server"
import { IntakeClient } from "@/components/intake/intake-client"
import { growMatterLeads } from "@/lib/grow-ready-server"
import { mediationLeads } from "@/lib/mediation-hold"
import { leadsOnHold } from "@/lib/safety-hold"
import type { IntakeLead } from "@/types/database"

export const dynamic = "force-dynamic"

export default async function IntakePage() {
  const supabase = await createClient()
  const { data } = await supabase
    .from("intake_leads")
    .select("id, status, source, client_first, client_last, email, phone, matter_type, method, office, consult_datetime, consult_type, consulting_attorney, priority_score, conflict_status, assigned_advocate, clio_matter_id, created_at, updated_at")
    .order("created_at", { ascending: false })
    .limit(200)

  const leads = (data ?? []) as unknown as IntakeLead[]
  const ids = leads.map((l) => l.id)
  const [growMatter, held, mediation] = await Promise.all([growMatterLeads(supabase, leads), leadsOnHold(supabase, ids), mediationLeads(supabase, ids)])
  return <IntakeClient leads={leads} growMatter={growMatter} onHold={Array.from(held)} mediation={mediation} />
}
