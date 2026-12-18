// What the morning check (lib/daily-check.ts) says is still missing for one
// upcoming consult, from the dashboard's own records only. No imports, so the
// rules can be tested on their own.

export type CheckStep = { step_key: string; state: string; error?: string | null; updated_at?: string | null }
export type CheckLead = {
  status: string
  conflict_status: string | null
  assigned_advocate: string | null
  clio_matter_id: string | null
  clio_portal_id: string | null
  email: string | null
}

/** The latest failure among these step keys, as the dashboard saved it. */
function lastError(steps: CheckStep[], keys: string[]): string | null {
  const failed = steps
    .filter((s) => keys.includes(s.step_key) && (s.state === "failed" || s.state === "awaiting_human") && s.error)
    .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))
  return failed[0]?.error ?? null
}

/**
 * Each missing step, with why when the dashboard knows. `calendar` says whether
 * calendar invites are on for this booking; `nameIssue` is the lead page's
 * "Name differs in Grow" warning; `advocateReady` is an advocate from Grow or staff;
 * `mediation` is a mediation consult, which never gets a portal invite, a text
 * or a calendar invite.
 */
export function missingSteps(
  lead: CheckLead,
  steps: CheckStep[],
  o: { calendar: boolean; nameIssue: string | null; advocateReady: boolean; mediation?: boolean }
): string[] {
  const done = (...keys: string[]) => steps.some((s) => keys.includes(s.step_key) && s.state === "done")
  const why = (text: string, keys: string[]) => {
    const e = lastError(steps, keys)
    return e ? `${text} (${e.replace(/\s+/g, " ").slice(0, 160)})` : text
  }
  const out: string[] = []
  if (lead.conflict_status !== "clear") out.push("Conflict check not cleared")
  if (!lead.assigned_advocate || !o.advocateReady) out.push("No advocate on the Grow matter")
  if (!lead.clio_matter_id) out.push(o.nameIssue ? `No Clio matter linked (${o.nameIssue})` : "No Clio matter linked")
  if (!o.mediation && !(lead.clio_portal_id || done("clio_portal_sent", "clio_client_portal"))) out.push(why("Portal invite not sent", ["clio_portal", "bot_portal"]))
  if (!o.mediation && !done("clio_text_sent")) out.push(why("Confirmation text not sent", ["bot_text"]))
  if (!done("slack_posted")) out.push(why("Not posted in Slack", ["slack_post"]))
  if (o.calendar && !o.mediation && lead.email && !done("calendar_guest")) out.push(why("Not on the calendar invite", ["calendar_guest_failed"]))
  if (!done("lexi_followups")) out.push(why("Lexi follow-ups not paused", ["bot_lexi"]))
  // Only worth saying when nothing above explains it.
  if (!out.length && lead.status !== "done") out.push("Every step is done but the intake isn't signed off")
  return out
}
