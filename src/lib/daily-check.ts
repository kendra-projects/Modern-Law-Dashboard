import "server-only"

// The morning check (8 AM Arizona, with the daily sync): every upcoming consult
// that is still missing a step, in one Slack message, so a gap is found the
// morning after the booking instead of by an attorney or advocate (Annie
// Propps' calendar invite and Reary's matter link, 16-17 Dec 2026). Reads the
// dashboard's own records only: no Make, Clio or Google calls. Goes to
// DAILY_CHECK_CHANNEL (a channel or a person's Slack id; Kendra by default).

import { calendarGuestOn } from "@/lib/calendar-guest"
import { missingSteps } from "@/lib/daily-check-rules"
import { advocateSettled } from "@/lib/grow-advocate"
import { growState, nameDiffers } from "@/lib/grow-note"
import { clientSetByStaff } from "@/lib/intake-steps"
import { mediationHeld } from "@/lib/mediation-hold"
import { isMediationLead } from "@/lib/mediation"
import { safetyHold } from "@/lib/safety-hold"
import { slackEscape } from "@/lib/consult-post"
import { postToChannel, slackConfigured } from "@/lib/slack"
import { createAdminClient } from "@/lib/supabase/admin"
import type { IntakeLead, IntakeStep } from "@/types/database"

const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? "https://modern-law-dashboard.vercel.app"
const KENDRA = "U04PYA2PS5N"
const AHEAD_DAYS = 14

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: "America/Phoenix", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

export async function dailyCheck(): Promise<{ checked: number; flagged: number; posted: boolean }> {
  const admin = createAdminClient()
  if (!admin || !slackConfigured()) return { checked: 0, flagged: 0, posted: false }
  const now = Date.now()
  const { data } = await admin
    .from("intake_leads")
    .select("*")
    .eq("source", "acuity")
    .not("status", "in", "(canceled,failed)")
    .gt("consult_datetime", new Date(now).toISOString())
    .lt("consult_datetime", new Date(now + AHEAD_DAYS * 86_400_000).toISOString())
    .order("consult_datetime", { ascending: true })
    .limit(300)
  const leads = (data ?? []) as IntakeLead[]
  if (!leads.length) return { checked: 0, flagged: 0, posted: false }

  const { data: rows } = await admin
    .from("intake_steps")
    .select("lead_id, step_key, state, detail, error, updated_at")
    .in("lead_id", leads.map((l) => l.id))
  const byLead = new Map<string, IntakeStep[]>()
  for (const r of (rows ?? []) as IntakeStep[]) byLead.set(r.lead_id, [...(byLead.get(r.lead_id) ?? []), r])

  const link = (l: IntakeLead) => `<${SITE}/intake/${l.id}|${slackEscape([l.client_first, l.client_last].filter(Boolean).join(" ") || "Unnamed")}>`
  const gaps: string[] = []
  const held: string[] = []
  for (const lead of leads) {
    const steps = byLead.get(lead.id) ?? []
    if (mediationHeld(steps)) {
      held.push(`• ${link(lead)}, ${when(lead.consult_datetime!)}: mediation consult, on hold`)
      continue
    }
    if (safetyHold(steps)) {
      held.push(`• ${link(lead)}, ${when(lead.consult_datetime!)}: safety hold (nothing goes to the client)`)
      continue
    }
    if (lead.status === "stopped") continue
    const grow = growState(steps).noted
    const mediation = isMediationLead(lead)
    const nameIssue =
      grow && !mediation && !clientSetByStaff(steps) && nameDiffers(lead.client_first, lead.client_last, grow.clientName)
        ? `Grow spells it "${grow.clientName}"`
        : null
    const missing = missingSteps(lead, steps, {
      calendar: calendarGuestOn(lead.created_at),
      nameIssue,
      advocateReady: advocateSettled(steps),
      mediation,
    })
    if (missing.length) gaps.push(`• ${link(lead)}, ${when(lead.consult_datetime!)}\n${missing.map((m) => `      ◦ ${slackEscape(m)}`).join("\n")}`)
  }

  const head = `:clipboard: *Morning intake check*: ${leads.length} consult${leads.length === 1 ? "" : "s"} in the next ${AHEAD_DAYS} days`
  const text = [
    gaps.length ? `${head}, ${gaps.length} missing something:\n${gaps.join("\n")}` : `${head}. Nothing missing. :white_check_mark:`,
    held.length ? `\n*On hold:*\n${held.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n")
  await postToChannel(process.env.DAILY_CHECK_CHANNEL?.trim() || KENDRA, text)
  return { checked: leads.length, flagged: gaps.length, posted: true }
}
