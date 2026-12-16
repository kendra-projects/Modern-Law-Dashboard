"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { createClient } from "@/lib/supabase/server"
import type { TablesInsert } from "@/types/database"
import { getRole, canSeeIntake } from "@/lib/role"
import { createFollowUpTasks, lookupLeadInClio, matterWithClient, sendClioPortalInvite, splitName } from "@/lib/clio-intake"
import { consultDay, followUpPlan } from "@/lib/follow-ups"
import { ADVOCATE_CLIO_NAMES } from "@/lib/intake"
import { PORTAL_SUBJECT, portalInviteText } from "@/lib/client-messages"
import { postMentions, slackEscape } from "@/lib/consult-post"
import { messageText, postToChannel, slackUserIds, updateMessage } from "@/lib/slack"
import { consultChannel } from "@/lib/slack-channels"
import { addGrowNoteTo } from "@/lib/grow-sync"
import { clearFailure, logStep } from "@/lib/intake-step-log"
import { autoIntakeMessage, autoSignoff, runAutoIntake } from "@/lib/auto-intake"
import { wakeBotFor } from "@/lib/bot"
import { CONFLICT_SEARCH, runConflictSearch, type ConflictSearch } from "@/lib/conflict-search"
import { conflictSearchLine } from "@/lib/intake-steps"
import { isMediationType, mediationLeads } from "@/lib/mediation-hold"
import { holdEmail, onSafetyHold, SAFETY_HOLD, SAFETY_HOLD_MESSAGE } from "@/lib/safety-hold"
import { hideAcuityContact, restoreAcuityContact } from "@/lib/acuity-hold-contact"
import { createAdminClient } from "@/lib/supabase/admin"
import { enrichLeadFromAcuity, fetchAcuityAppointment, isConsultType, upsertAppointment } from "@/lib/acuity"
import { startAcuityLead } from "@/lib/acuity-lead"
import { setAcuityWhere } from "@/lib/acuity-form"
import { RETURNING, RETURNING_MESSAGE, returningState, type ReturningDetail } from "@/lib/returning-client"

export type ActionResult = { ok: boolean; message: string }

// ── Human gates ──────────────────────────────────────────────────────────────
// These are the parts of the intake flow that a person decides, not an API.
// They only touch our own tables, so they work today, before any Clio/Acuity
// access exists. Each records an intake_steps row so the lead's timeline tells
// the story of who cleared/assigned what.

async function requireUser() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  return { supabase, user }
}

/**
 * Conflict-check gate. A clear result lets the automation continue; a conflict
 * stops the whole lead (nothing downstream should ever run for it).
 */
export async function setConflictDecision(
  leadId: string,
  decision: "clear" | "conflict"
): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }

  const cleared = decision === "clear"
  const { data: current } = await supabase
    .from("intake_leads")
    .select("status")
    .eq("id", leadId)
    .maybeSingle()
  if (!current) return { ok: false, message: "Lead not found." }
  if (current.status === "canceled") return { ok: false, message: "This lead is canceled." }

  // Clearing only moves an early-stage lead forward; a lead already further
  // along (e.g. matter created) keeps its status. A conflict always stops it.
  const early = ["received", "enriched", "conflict_pending"].includes(current.status)
  const { error } = await supabase
    .from("intake_leads")
    .update({
      conflict_status: decision,
      ...(cleared ? (early ? { status: "conflict_clear" as const } : {}) : { status: "stopped" as const }),
    })
    .eq("id", leadId)

  if (error) return { ok: false, message: "Could not save the conflict decision." }

  // What the conflict search had shown when the decision was made.
  const { data: search } = await supabase
    .from("intake_steps")
    .select("detail")
    .eq("lead_id", leadId)
    .eq("step_key", CONFLICT_SEARCH)
    .maybeSingle()
  const found = search?.detail as ConflictSearch | null
  // logStep, not insert: after a reopen the conflict_check row already exists,
  // and a plain insert would fail silently and lose who cleared it and when.
  await logStep(supabase, {
    lead_id: leadId,
    step_key: "conflict_check",
    state: cleared ? "done" : "failed",
    detail: { decision, by: user.email ?? user.id, ...(found ? { search: { flags: found.flags, at: found.at } } : {}) },
    error: cleared ? null : "Conflict found — lead stopped.",
  })

  // A clear conflict is usually the last thing the automatic steps wait for.
  const auto = cleared ? await runAutoIntake(leadId).catch(() => null) : null
  // A clear conflict can also make the lead ready for the bot's text.
  if (cleared) await wakeBotFor(leadId).catch(() => false)

  revalidatePath(`/intake/${leadId}`)
  revalidatePath("/intake")
  revalidatePath("/")
  return {
    ok: true,
    message: cleared ? `Conflict check cleared.${autoIntakeMessage(auto)}` : "Conflict found — lead stopped.",
  }
}

/**
 * Undo a conflict stop: put the lead back at the conflict-check decision so staff
 * can choose again (a misclick, or new information). Only for a lead a conflict
 * stopped — not one canceled or stopped another way.
 */
export async function reopenConflict(leadId: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: current } = await supabase
    .from("intake_leads")
    .select("conflict_status")
    .eq("id", leadId)
    .maybeSingle()
  if (!current) return { ok: false, message: "Lead not found." }
  if (current.conflict_status !== "conflict")
    return { ok: false, message: "This lead wasn't stopped by a conflict." }

  // Back to the decision point: pending check, early status, so the conflict
  // step shows its buttons again and the lead leaves the stopped list. A
  // mediation consult stays stopped (lib/mediation-hold.ts).
  const mediation = (await mediationLeads(supabase, [leadId])).length > 0
  const { error } = await supabase
    .from("intake_leads")
    .update({ conflict_status: "pending", status: mediation ? "stopped" : "conflict_pending" })
    .eq("id", leadId)
  if (error) return { ok: false, message: "Could not reopen the conflict check." }

  // The earlier stop no longer stands: mark it dismissed so Intake Recovery
  // stops flagging it, and record who reopened it.
  await supabase
    .from("intake_steps")
    .update({ state: "skipped", updated_at: new Date().toISOString() })
    .eq("lead_id", leadId)
    .eq("step_key", "conflict_check")
    .eq("state", "failed")
  // One row per step: a second reopen updates it to the latest person and time.
  await logStep(supabase, {
    lead_id: leadId,
    step_key: "conflict_reopened",
    state: "done",
    detail: { by: user.email ?? user.id },
  })

  revalidatePath(`/intake/${leadId}`)
  revalidatePath("/intake")
  revalidatePath("/intake/recovery")
  revalidatePath("/")
  return { ok: true, message: "Conflict check reopened — decide again below." }
}

/**
 * Safety hold (lib/safety-hold.ts): on, nothing automated contacts the client;
 * off, the automation carries on with the next sync. Only a person turns it off.
 */
export async function setSafetyHold(leadId: string, on: boolean, reason?: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const by = user.email ?? user.id
  const at = new Date().toISOString()
  const { error } = await logStep(supabase, {
    lead_id: leadId,
    step_key: SAFETY_HOLD,
    state: on ? "done" : "skipped",
    detail: on ? { by, reason: reason?.trim() || null, at } : { by, released_at: at },
  })
  if (error) return { ok: false, message: on ? "Could not turn the safety hold on. Try again." : "Could not release the safety hold." }

  // Acuity's own reminders (lib/acuity-hold-contact.ts): to the firm while held, back to the client after.
  const acuity = on
    ? await hideAcuityContact(supabase, leadId, by).catch(() => "failed" as const)
    : await restoreAcuityContact(supabase, leadId, by).catch(() => "failed" as const)

  revalidatePath(`/intake/${leadId}`)
  revalidatePath("/intake")
  revalidatePath("/")
  if (on) {
    const reminders =
      acuity === "hidden" || acuity === "already"
        ? ` Acuity's reminders now go to ${holdEmail()} instead of the client.`
        : acuity === "failed"
          ? " Couldn't redirect Acuity's reminders: turn them off for this appointment in Acuity by hand."
          : ""
    return { ok: acuity !== "failed", message: `Safety hold on. Nothing automated will contact this client.${reminders}` }
  }
  const reminders =
    acuity === "restored"
      ? " The client's email and phone are back on the Acuity appointment."
      : acuity === "failed"
        ? " Couldn't put the client's email and phone back in Acuity: release again, or fix it in Acuity by hand."
        : ""
  return { ok: acuity !== "failed", message: `Safety hold released. The automation carries on with the next sync.${reminders}` }
}

/** Assign the lead to an advocate. Human choice; no API involved. */
export async function assignAdvocate(
  leadId: string,
  advocate: string
): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }

  const clean = advocate.trim()
  if (!clean) return { ok: false, message: "Pick an advocate first." }

  const { error } = await supabase
    .from("intake_leads")
    .update({ assigned_advocate: clean })
    .eq("id", leadId)

  if (error) return { ok: false, message: "Could not assign the advocate." }

  // Replaces the earlier row when the advocate is changed.
  await logStep(supabase, {
    lead_id: leadId,
    step_key: "advocate_assigned",
    state: "done",
    detail: { advocate: clean, by: user.email ?? user.id },
  })

  const auto = await runAutoIntake(leadId).catch(() => null)
  await wakeBotFor(leadId).catch(() => false)

  revalidatePath(`/intake/${leadId}`)
  revalidatePath("/intake")
  return { ok: true, message: `Assigned to ${clean}.${autoIntakeMessage(auto)}` }
}

/**
 * Recovery: clear a failure that no longer matters (done some other way, or
 * not needed for this lead). The row stays in the lead's history marked
 * dismissed; the step itself is still done from the lead page.
 */
export async function dismissStep(stepId: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: row } = await supabase.from("intake_steps").select("lead_id, state, detail").eq("id", stepId).maybeSingle()
  if (!row) return { ok: false, message: "Step not found." }
  if (row.state !== "failed") return { ok: false, message: "Only failed steps can be dismissed." }

  const detail = { ...((row.detail ?? {}) as Record<string, unknown>), dismissed_by: user.email ?? user.id }
  const { error } = await supabase
    .from("intake_steps")
    .update({ state: "skipped", detail, updated_at: new Date().toISOString() })
    .eq("id", stepId)
  if (error) return { ok: false, message: "Could not dismiss it." }

  revalidatePath("/intake/recovery")
  revalidatePath(`/intake/${row.lead_id}`)
  return { ok: true, message: "Dismissed." }
}

/**
 * Final sign-off: a person confirms the intake is complete. Replaces the Slack
 * "one required human sign-off". Needs the conflict cleared and a Clio matter.
 */
export async function approveIntake(leadId: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: lead } = await supabase
    .from("intake_leads")
    .select("status, conflict_status, clio_matter_id")
    .eq("id", leadId)
    .maybeSingle()
  if (!lead) return { ok: false, message: "Lead not found." }
  if (lead.status === "done") return { ok: true, message: "Already approved." }
  if (["canceled", "stopped", "failed"].includes(lead.status))
    return { ok: false, message: `This lead is ${lead.status}.` }
  if (lead.conflict_status !== "clear") return { ok: false, message: "Clear the conflict check first." }
  if (!lead.clio_matter_id) return { ok: false, message: "Create it in Clio first." }

  const { error } = await supabase.from("intake_leads").update({ status: "done" }).eq("id", leadId)
  if (error) return { ok: false, message: "Could not save the approval." }

  await logStep(supabase, {
    lead_id: leadId,
    step_key: "final_signoff",
    state: "done",
    detail: { by: user.email ?? user.id },
  })

  revalidatePath(`/intake/${leadId}`)
  revalidatePath("/intake")
  revalidatePath("/")
  return { ok: true, message: "Approved. Intake complete." }
}

/**
 * Open the client's portal in Clio and send the firm's welcome message; Clio
 * emails the invite. Writes to the live Clio and reaches the client, so it only
 * runs from the button, once per lead (clio_portal_id).
 */
export async function sendPortalInvite(leadId: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: lead } = await supabase.from("intake_leads").select("*").eq("id", leadId).maybeSingle()
  if (!lead) return { ok: false, message: "Lead not found." }
  if (lead.clio_portal_id) return { ok: true, message: "The portal invite was already sent." }
  if (["canceled", "stopped", "failed"].includes(lead.status)) return { ok: false, message: `This lead is ${lead.status}.` }
  if (lead.conflict_status !== "clear") return { ok: false, message: "Clear the conflict check first." }
  if (!lead.clio_matter_id || !lead.clio_client_contact_id) return { ok: false, message: "Create it in Clio first." }
  if (await onSafetyHold(supabase, leadId)) return { ok: false, message: `${SAFETY_HOLD_MESSAGE} Release the hold first.` }
  const { data: ret } = await supabase.from("intake_steps").select("step_key, state, detail").eq("lead_id", leadId).eq("step_key", RETURNING)
  if (returningState(ret ?? []) === "waiting") return { ok: false, message: RETURNING_MESSAGE }

  // Staff may have opened the portal by hand and marked it sent.
  const { data: marked } = await supabase
    .from("intake_steps")
    .select("id")
    .eq("lead_id", leadId)
    .eq("step_key", "clio_portal_sent")
    .eq("state", "done")
    .limit(1)
  if (marked?.length) return { ok: true, message: "The portal invite was already marked as sent." }

  try {
    const r = await sendClioPortalInvite({
      matterId: lead.clio_matter_id,
      contactId: lead.clio_client_contact_id,
      advocate: lead.assigned_advocate ? ADVOCATE_CLIO_NAMES[lead.assigned_advocate] ?? lead.assigned_advocate : null,
      attorney: lead.consulting_attorney,
      subject: PORTAL_SUBJECT,
      body: portalInviteText(lead.client_first),
    })
    await supabase
      .from("intake_leads")
      .update({ clio_portal_id: String(r.conversationId ?? r.messageId) })
      .eq("id", leadId)
    await logStep(supabase, {
      lead_id: leadId,
      step_key: "clio_portal_sent",
      state: "done",
      detail: {
        action: "sent",
        conversation_id: r.conversationId,
        members: r.members,
        notes: r.notes,
        by: user.email ?? user.id,
      },
    })
    await clearFailure(supabase, leadId, "clio_portal")
    revalidatePath(`/intake/${leadId}`)
    return { ok: true, message: ["Portal invite sent.", ...r.notes].join(" ") }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Clio rejected the portal invite."
    await logStep(supabase, {
      lead_id: leadId,
      step_key: "clio_portal",
      state: "failed",
      detail: { by: user.email ?? user.id },
      error: msg,
    })
    revalidatePath(`/intake/${leadId}`)
    return { ok: false, message: msg }
  }
}

/**
 * Checklist step 11: the three follow-up tasks on the Clio matter, due on the
 * consult day and the next business day, assigned to the advocate. Writes to
 * the live Clio, so it only runs from the button, once per lead.
 */
export async function createFollowUps(leadId: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: lead } = await supabase.from("intake_leads").select("*").eq("id", leadId).maybeSingle()
  if (!lead) return { ok: false, message: "Lead not found." }
  if (["canceled", "stopped", "failed"].includes(lead.status)) return { ok: false, message: `This lead is ${lead.status}.` }
  if (lead.conflict_status !== "clear") return { ok: false, message: "Clear the conflict check first." }
  if (!lead.clio_matter_id) return { ok: false, message: "Create it in Clio first." }
  if (!lead.assigned_advocate) return { ok: false, message: "Assign an advocate first." }

  const { data: done } = await supabase
    .from("intake_steps")
    .select("id")
    .eq("lead_id", leadId)
    .eq("step_key", "clio_tasks")
    .eq("state", "done")
    .limit(1)
  if (done?.length) return { ok: true, message: "Follow-up tasks are already in Clio." }

  const { data: appt } = await supabase
    .from("appointments")
    .select("datetime")
    .eq("lead_id", leadId)
    .eq("canceled", false)
    .order("datetime", { ascending: false })
    .limit(1)
    .maybeSingle()
  const consultAt = lead.consult_datetime ?? appt?.datetime
  if (!consultAt) return { ok: false, message: "The consult date isn't known yet." }

  try {
    const r = await createFollowUpTasks({
      matterId: lead.clio_matter_id,
      advocate: ADVOCATE_CLIO_NAMES[lead.assigned_advocate] ?? lead.assigned_advocate,
      consultDay: consultDay(consultAt),
      tasks: followUpPlan(consultAt),
    })
    // Same key as a failed attempt, so this replaces it.
    await logStep(supabase, {
      lead_id: leadId,
      step_key: "clio_tasks",
      state: "done",
      detail: { action: "created", assignee: r.assignee, created: r.created, skipped: r.skipped, by: user.email ?? user.id },
    })
    revalidatePath(`/intake/${leadId}`)
    const extra = r.skipped.length ? ` Already in Clio: ${r.skipped.join(", ")}.` : ""
    return { ok: true, message: `Created ${r.created.length} follow-up task${r.created.length === 1 ? "" : "s"} for ${r.assignee}.${extra}` }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Clio rejected the tasks."
    await logStep(supabase, {
      lead_id: leadId,
      step_key: "clio_tasks",
      state: "failed",
      detail: { by: user.email ?? user.id },
      error: msg,
    })
    revalidatePath(`/intake/${leadId}`)
    return { ok: false, message: msg }
  }
}

/**
 * Record that staff checked the client's LexiDesk follow-ups: paused them, or
 * found none pending. LexiDesk has no API, so the pause itself is done there.
 */
export async function markLexiFollowUps(leadId: string, result: "paused" | "none"): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: already } = await supabase
    .from("intake_steps")
    .select("id")
    .eq("lead_id", leadId)
    .eq("step_key", "lexi_followups")
    .eq("state", "done")
    .limit(1)
  if (already?.length) return { ok: true, message: "Already recorded." }

  const { error } = await supabase.from("intake_steps").insert({
    lead_id: leadId,
    step_key: "lexi_followups",
    state: "done",
    detail: { by: user.email ?? user.id, result },
  })
  if (error) return { ok: false, message: "Could not save." }

  const approved = await autoSignoff(leadId).catch(() => false)
  revalidatePath(`/intake/${leadId}`)
  if (approved) revalidatePath("/intake")
  const base = result === "paused" ? "Lexi follow-ups marked as paused." : "Recorded: nothing was pending in Lexi."
  return { ok: true, message: approved ? `${base} Every step is done, so the intake was approved.` : base }
}

/**
 * Record that staff sent the confirmation text or the portal invite from Clio,
 * or posted the consult in Slack themselves. Only our own log; the message
 * itself went out there.
 */
export async function markClientMessage(leadId: string, kind: "text" | "portal" | "slack"): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const stepKey = kind === "text" ? "clio_text_sent" : kind === "portal" ? "clio_portal_sent" : "slack_posted"
  const { data: lead } = await supabase.from("intake_leads").select("clio_matter_id").eq("id", leadId).maybeSingle()
  if (!lead) return { ok: false, message: "Lead not found." }
  if (kind !== "slack" && !lead.clio_matter_id) return { ok: false, message: "Create it in Clio first." }

  const { data: already } = await supabase
    .from("intake_steps")
    .select("id")
    .eq("lead_id", leadId)
    .eq("step_key", stepKey)
    .eq("state", "done")
    .limit(1)
  if (already?.length) return { ok: true, message: "Already marked as sent." }

  const { error } = await supabase.from("intake_steps").insert({
    lead_id: leadId,
    step_key: stepKey,
    state: "done",
    detail: { by: user.email ?? user.id },
  })
  if (error) return { ok: false, message: "Could not save." }
  // Done by hand, so an earlier failed attempt no longer needs anyone.
  if (kind === "slack") await clearFailure(supabase, leadId, "slack_post")
  if (kind === "portal") await clearFailure(supabase, leadId, "clio_portal")

  const approved = await autoSignoff(leadId).catch(() => false)
  revalidatePath(`/intake/${leadId}`)
  if (approved) revalidatePath("/intake")
  const base = kind === "text" ? "Text marked as sent." : kind === "portal" ? "Portal invite marked as sent." : "Slack post marked as done."
  return { ok: true, message: approved ? `${base} Every step is done, so the intake was approved.` : base }
}

/**
 * Checklist step 10: announce the consult in #initialconsultations (a free
 * discovery session in #clientadvocates). Staff
 * check and edit the drafted text first (the post is the human sign-off);
 * the attorney's and advocate's @names become real mentions here.
 */
/** Post the consult in Slack. `again` posts even when a post is logged (the old one was deleted or went to the wrong channel). */
export async function postConsultToSlack(leadId: string, text: string, again = false): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }
  if (!text.trim()) return { ok: false, message: "The post is empty." }

  const { data: lead } = await supabase
    .from("intake_leads")
    .select("conflict_status, consulting_attorney, assigned_advocate, consult_datetime")
    .eq("id", leadId)
    .maybeSingle()
  if (!lead) return { ok: false, message: "Lead not found." }
  if (lead.conflict_status !== "clear") return { ok: false, message: "Clear the conflict check first." }

  const { data: already } = await supabase
    .from("intake_steps")
    .select("id")
    .eq("lead_id", leadId)
    .eq("step_key", "slack_posted")
    .eq("state", "done")
    .limit(1)
  if (already?.length && !again) return { ok: true, message: "Already posted." }

  const by = user.email ?? user.id
  try {
    const people = postMentions(lead)
    const ids = await slackUserIds(people.map((p) => p.name))
    let body = slackEscape(text.trim())
    for (const p of people) if (ids[p.name]) body = body.split(p.token).join(`<@${ids[p.name]}>`)

    const { data: appt } = await supabase
      .from("appointments")
      .select("type, datetime")
      .eq("lead_id", leadId)
      .eq("canceled", false)
      .order("datetime", { ascending: false })
      .limit(1)
      .maybeSingle()
    const channel = consultChannel(appt?.type, lead.consult_datetime ?? appt?.datetime ?? null)
    const posted = await postToChannel(channel.id, body)
    await logStep(supabase, {
      lead_id: leadId,
      step_key: "slack_posted",
      state: "done",
      detail: { by, action: again ? "reposted" : "sent", ts: posted.ts, link: posted.link, channel: channel.id },
    })
    await clearFailure(supabase, leadId, "slack_post")
    revalidatePath(`/intake/${leadId}`)
    const untagged = people.filter((p) => !ids[p.name]).map((p) => p.name)
    return {
      ok: true,
      message: untagged.length
        ? `Posted in ${channel.name}. Not found in Slack, so not tagged: ${untagged.join(", ")}.`
        : `Posted in ${channel.name}.`,
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Slack post failed."
    await logStep(supabase, { lead_id: leadId, step_key: "slack_post", state: "failed", error: msg, detail: { by } })
    revalidatePath(`/intake/${leadId}`)
    return { ok: false, message: msg }
  }
}

/**
 * Booking note in Clio Grow, from the lead page: staff picked the client's
 * matter (or pasted its link) because the automatic match couldn't be sure.
 * Adds a note only; nothing else on the Grow matter changes.
 */
export async function addGrowNote(leadId: string, matterRef: string): Promise<ActionResult> {
  const { user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }
  const r = await addGrowNoteTo(leadId, matterRef, user.email ?? user.id)
  revalidatePath(`/intake/${leadId}`)
  return r
}

/**
 * The conflict step's Search again: looks the names up in Clio afresh (reads
 * only), and with CONFLICT_AUTO on clears the check when nothing is flagged.
 */
export async function searchConflictsAgain(leadId: string): Promise<ActionResult> {
  const { user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }
  try {
    const r = await runConflictSearch(leadId, { force: true })
    if (!r?.search) return { ok: false, message: "Nothing to search: the conflict check is already decided, or Clio isn't connected." }
    revalidatePath(`/intake/${leadId}`)
    if (r.cleared) revalidatePath("/intake")
    return {
      ok: true,
      message: `Searched again: ${conflictSearchLine(r.search)}.${r.cleared ? " Nothing was flagged, so the conflict check was cleared." : ""}`,
    }
  } catch (e) {
    return { ok: false, message: `Clio couldn't be searched just now (${e instanceof Error ? e.message.slice(0, 120) : "error"}).` }
  }
}

// ── Link a Clio matter ──────────────────────────────────────────────────────
// The consult's matter comes from Clio Grow ("Convert to Clio Manage"), and the
// Clio sync links it on its own when exactly one of the client's matters fits.
// When several do, staff pick it here. Only our own tables change: nothing is
// written to Clio.

/**
 * Where the consult happens, set by staff (a Zoom booking that's really in
 * person, say). The lead takes it, Acuity's staff form answer is written again,
 * a Slack post already made is edited, and the confirmation text (if not sent
 * yet) goes out with it. A text already sent can't be taken back: staff send a
 * correction from Clio.
 */
export async function setConsultPlace(
  leadId: string,
  method: "zoom" | "phone" | "in_person",
  office: "mesa" | "peoria" | "scottsdale" | "tucson" | null
): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }
  if (method === "in_person" && !office) return { ok: false, message: "Pick the office." }
  const { data: lead } = await supabase.from("intake_leads").select("*").eq("id", leadId).maybeSingle()
  if (!lead) return { ok: false, message: "Lead not found." }
  if (lead.status === "canceled" || lead.status === "stopped") return { ok: false, message: `This lead is ${lead.status}.` }

  const by = user.email ?? user.id
  const place = { method, office: method === "in_person" ? office : null }
  const label = method === "in_person" ? `In person (${office})` : method === "phone" ? "Phone" : "Zoom"
  const { error } = await supabase.from("intake_leads").update(place).eq("id", leadId)
  if (error) return { ok: false, message: "Could not save." }
  const notes: string[] = []

  let acuity: string | null = null
  try {
    acuity = await setAcuityWhere(supabase, { ...lead, ...place })
    notes.push(`Acuity now says "${acuity}".`)
  } catch (e) {
    notes.push(`Acuity not changed: ${e instanceof Error ? e.message : "error"}.`)
  }

  const { data: posts } = await supabase
    .from("intake_steps")
    .select("detail")
    .eq("lead_id", leadId)
    .eq("step_key", "slack_posted")
    .eq("state", "done")
    .order("created_at", { ascending: false })
    .limit(1)
  const post = posts?.[0]?.detail as unknown as { ts?: string; channel?: string } | null
  let slack: string | null = null
  if (post?.ts && post.channel) {
    try {
      const old = await messageText(post.channel, post.ts)
      const how = method === "phone" ? "PHONE" : method === "in_person" ? `IN PERSON @ ${office}` : "ZOOM"
      const fixed = old?.replace(/\b(?:ZOOM|PHONE|IN PERSON(?: @ [a-z]+)?)(?= (?:Initial Consultation|Limited Scope Strategy Session|Free))/, how)
      if (!old) notes.push("The Slack post is gone, so it wasn't edited.")
      else if (fixed === old) notes.push("Slack post already right.")
      else {
        await updateMessage(post.channel, post.ts, fixed!)
        slack = "edited"
        notes.push("Slack post edited.")
      }
    } catch (e) {
      notes.push(`Slack post not edited: ${e instanceof Error ? e.message : "error"}.`)
    }
  }

  const { data: texted } = await supabase.from("intake_steps").select("id").eq("lead_id", leadId).eq("step_key", "clio_text_sent").eq("state", "done").limit(1)
  if (texted?.length) notes.push("The confirmation text already went out with the old place: send the client a correction from Clio.")

  await logStep(supabase, {
    lead_id: leadId,
    step_key: "place_set",
    state: "done",
    detail: { from: lead.method, from_office: lead.office, to: method, office: place.office, acuity, slack, by },
  })
  const auto = await runAutoIntake(leadId).catch(() => null)
  revalidatePath(`/intake/${leadId}`)
  return { ok: true, message: `Consult is now ${label}. ${notes.join(" ")}${autoIntakeMessage(auto)}` }
}

const EARLY_STATUSES = ["received", "enriched", "conflict_pending", "conflict_clear"]

export async function linkClioMatter(leadId: string, matterId: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: lead } = await supabase.from("intake_leads").select("*").eq("id", leadId).maybeSingle()
  if (!lead) return { ok: false, message: "Lead not found." }
  if (lead.clio_matter_id) return { ok: true, message: "Already linked to a Clio matter." }
  if (lead.status === "canceled" || lead.status === "stopped") return { ok: false, message: `This lead is ${lead.status}.` }

  // Only one of this client's own matters, as the lead page lists them.
  const r = await lookupLeadInClio(lead)
  if (r.state !== "ok") return { ok: false, message: r.state === "error" ? r.message : "Clio isn't connected." }
  const matter = r.matters.find((m) => String(m.id) === matterId)
  if (!matter || !r.contact) return { ok: false, message: "That matter isn't one of this client's in Clio." }

  await supabase
    .from("intake_leads")
    .update({
      clio_matter_id: String(matter.id),
      clio_client_contact_id: lead.clio_client_contact_id ?? String(r.contact.id),
      ...(EARLY_STATUSES.includes(lead.status) ? { status: "matter_created" as const } : {}),
    })
    .eq("id", leadId)
  await logStep(supabase, {
    lead_id: leadId,
    step_key: "clio_matter",
    state: "done",
    detail: { matter_id: matter.id, display: matter.display_number, action: "linked", by: user.email ?? user.id },
  })
  await clearFailure(supabase, leadId, "clio_create")

  const auto = await runAutoIntake(leadId).catch(() => null)
  await wakeBotFor(leadId).catch(() => false)
  revalidatePath(`/intake/${leadId}`)
  revalidatePath("/intake")
  return { ok: true, message: `Linked to Clio matter ${matter.display_number}.${autoIntakeMessage(auto)}` }
}

// ── Wrong client ────────────────────────────────────────────────────────────
// Someone booked for another person (a son for his mother), so the lead has
// the booker's name, and the Clio contact found by email is the booker's.
// Staff paste the Clio Manage matter that's under the real client: the lead
// takes that client's name, contact (and their email and phone, when Clio has
// them) and the matter. Only our own tables change: nothing is written to Clio.
// An Acuity reschedule keeps it (lib/acuity.ts).

const CLIENT_CHANGED = "client_changed"

export async function changeLeadClient(leadId: string, matterRef: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: lead } = await supabase.from("intake_leads").select("*").eq("id", leadId).maybeSingle()
  if (!lead) return { ok: false, message: "Lead not found." }
  if (lead.status === "canceled" || lead.status === "stopped") return { ok: false, message: `This lead is ${lead.status}.` }

  let matter: Awaited<ReturnType<typeof matterWithClient>>
  try {
    matter = await matterWithClient(matterRef)
  } catch (e) {
    return { ok: false, message: `Couldn't read that matter in Clio (${e instanceof Error ? e.message.slice(0, 120) : "error"}).` }
  }
  if (!matter) return { ok: false, message: "Paste the Clio Manage matter's link (app.clio.com/…/matters/…)." }
  const client = matter.client
  if (!client) return { ok: false, message: `Matter ${matter.display_number} has no client in Clio.` }
  if (matter.status === "Closed") return { ok: false, message: `Matter ${matter.display_number} is closed.` }

  const split = splitName(client.name)
  const name = client.first_name || client.last_name
    ? { first: client.first_name ?? "", last: client.last_name ?? "" }
    : { first: split.first_name, last: split.last_name }
  const from = [lead.client_first, lead.client_last].filter(Boolean).join(" ")
  const to = [name.first, name.last].filter(Boolean).join(" ")
  await supabase
    .from("intake_leads")
    .update({
      client_first: name.first || null,
      client_last: name.last || null,
      ...(client.primary_email_address ? { email: client.primary_email_address } : {}),
      ...(client.primary_phone_number ? { phone: client.primary_phone_number } : {}),
      clio_client_contact_id: String(client.id),
      clio_matter_id: String(matter.id),
      ...(EARLY_STATUSES.includes(lead.status) ? { status: "matter_created" as const } : {}),
    })
    .eq("id", leadId)
  await logStep(supabase, {
    lead_id: leadId,
    step_key: CLIENT_CHANGED,
    state: "done",
    detail: { from, to, booked_by: from, contact_id: client.id, matter_id: matter.id, display: matter.display_number, by: user.email ?? user.id },
  })
  await logStep(supabase, {
    lead_id: leadId,
    step_key: "clio_matter",
    state: "done",
    detail: { matter_id: matter.id, display: matter.display_number, action: "linked", by: user.email ?? user.id },
  })
  await clearFailure(supabase, leadId, "clio_create")

  const auto = await runAutoIntake(leadId).catch(() => null)
  await wakeBotFor(leadId).catch(() => false)
  revalidatePath(`/intake/${leadId}`)
  revalidatePath("/intake")
  return { ok: true, message: `Client is now ${to}, on Clio matter ${matter.display_number}.${autoIntakeMessage(auto)}` }
}

/**
 * A returning client (lib/returning-client.ts): "same" links the booking to
 * one of the client's open matters (no new Grow or Manage matter); "new" lets
 * the bot make and convert a new one as usual. Anyone with Intake access.
 */
export async function decideReturningClient(leadId: string, decision: "same" | "new", matterId?: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Not authenticated." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }

  const { data: row } = await supabase
    .from("intake_steps")
    .select("state, detail")
    .eq("lead_id", leadId)
    .eq("step_key", RETURNING)
    .maybeSingle()
  if (!row) return { ok: false, message: "This lead isn't waiting on a returning-client decision." }
  const detail = (row.detail ?? {}) as ReturningDetail
  const by = user.email ?? user.id
  const at = new Date().toISOString()

  if (decision === "same") {
    const matter = (detail.matters ?? []).find((m) => m.id === matterId)
    if (!matter) return { ok: false, message: "Pick one of the client's open matters." }
    const { data: lead } = await supabase.from("intake_leads").select("clio_matter_id").eq("id", leadId).maybeSingle()
    let linked: ActionResult
    if (lead?.clio_matter_id && lead.clio_matter_id !== matter.id) {
      // Already tied to a matter made for this booking (a duplicate): point it at the client's open one.
      const duplicate = lead.clio_matter_id
      await supabase.from("intake_leads").update({ clio_matter_id: matter.id }).eq("id", leadId)
      await logStep(supabase, {
        lead_id: leadId,
        step_key: "clio_matter",
        state: "done",
        detail: { matter_id: matter.id, display: matter.display, action: "linked", replaced: duplicate, by },
      })
      linked = { ok: true, message: `Clio matter ${duplicate} was made for this booking: close or delete it in Clio by hand.` }
    } else {
      linked = await linkClioMatter(leadId, matter.id)
      if (!linked.ok) return linked
    }
    await logStep(supabase, {
      lead_id: leadId,
      step_key: RETURNING,
      state: "done",
      detail: { ...detail, decision: "same", matter_id: matter.id, display: matter.display, by, at },
    })
    revalidatePath(`/intake/${leadId}`)
    return { ok: true, message: `Same case: linked to ${matter.display}. Close the extra Grow lead by hand. ${linked.message}`.trim() }
  }

  await logStep(supabase, { lead_id: leadId, step_key: RETURNING, state: "done", detail: { ...detail, decision: "new", by, at } })
  await wakeBotFor(leadId).catch(() => false)
  revalidatePath(`/intake/${leadId}`)
  revalidatePath("/intake/recovery")
  return { ok: true, message: "New case: the bot makes the new Grow matter and converts it to Clio Manage as usual." }
}

// ── Manual lead entry ────────────────────────────────────────────────────────
// Lets the team create a lead by hand (advocate-scheduled bookings, or testing
// the queue before LexiDesk is wired). Same table LexiDesk posts to, source
// "manual" so we can always tell them apart.

function str(fd: FormData, key: string): string | null {
  const v = fd.get(key)
  if (typeof v !== "string") return null
  const t = v.trim()
  return t.length ? t : null
}

export async function createManualLead(formData: FormData): Promise<void> {
  const { supabase, user } = await requireUser()
  if (!user) redirect("/login")

  const priorityRaw = str(formData, "priority_score")
  const priority = priorityRaw ? Number(priorityRaw) : null

  const insert: TablesInsert<"intake_leads"> = {
    source: "manual",
    status: "received",
    client_first: str(formData, "client_first"),
    client_last: str(formData, "client_last"),
    email: str(formData, "email"),
    phone: str(formData, "phone"),
    method: (str(formData, "method") as TablesInsert<"intake_leads">["method"]) ?? null,
    office: (str(formData, "office") as TablesInsert<"intake_leads">["office"]) ?? null,
    consult_type:
      (str(formData, "consult_type") as TablesInsert<"intake_leads">["consult_type"]) ?? null,
    matter_type: str(formData, "matter_type"),
    opposing_party_name: str(formData, "opposing_party_name"),
    consulting_attorney: str(formData, "consulting_attorney"),
    county: str(formData, "county"),
    description: str(formData, "description"),
    priority_score: priority != null && Number.isFinite(priority) ? priority : null,
  }

  const { data, error } = await supabase
    .from("intake_leads")
    .insert(insert)
    .select("id")
    .maybeSingle()

  if (error) {
    // Surface nothing sensitive; the form page shows a generic failure via ?error.
    redirect("/intake/new?error=1")
  }

  revalidatePath("/intake")
  revalidatePath("/")
  redirect(data?.id ? `/intake/${data.id}` : "/intake")
}

/**
 * "Start intake" on the Appointments page: an upcoming consult that has no lead
 * (booked before its type counted as a consult, e.g. the free discovery
 * sessions) gets one now, and the same automation as a new booking runs on it.
 */
export async function startIntakeFromAppointment(acuityId: string): Promise<ActionResult> {
  const { user } = await requireUser()
  if (!user) return { ok: false, message: "Sign in again." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }
  const admin = createAdminClient()
  if (!admin) return { ok: false, message: "Server not configured." }

  const { data: existing } = await admin
    .from("intake_leads")
    .select("id")
    .eq("source", "acuity")
    .eq("external_id", acuityId)
    .maybeSingle()
  if (existing) return { ok: true, message: "This booking already has a lead." }

  const appt = await fetchAcuityAppointment(acuityId)
  if (!appt) return { ok: false, message: "Couldn't load the booking from Acuity. Try again in a minute." }
  if (appt.canceled) return { ok: false, message: "This booking was canceled in Acuity." }
  if (!isConsultType(appt.type)) return { ok: false, message: "This booking isn't a consultation." }
  await upsertAppointment(appt).catch(() => {})

  const made = await startAcuityLead(admin, acuityId, appt, { source: "appointments_page", id: acuityId })
  if (!made.id) return { ok: false, message: made.error ?? "Couldn't create the lead." }
  revalidatePath("/intake/appointments")
  revalidatePath("/intake")
  return { ok: true, message: isMediationType(appt.type) ? "Added to the queue, on hold: mediation consults have their own process." : "Intake started." }
}

/**
 * "Refresh from Acuity" on the lead page: re-reads the booking (time, attorney,
 * how and where, form answers) for a change Acuity didn't send the webhook for,
 * e.g. a staff-form edit, then lets the automation and the bot carry on.
 */
export async function refreshFromAcuity(leadId: string): Promise<ActionResult> {
  const { supabase, user } = await requireUser()
  if (!user) return { ok: false, message: "Sign in again." }
  if (!canSeeIntake(await getRole())) return { ok: false, message: "Not allowed." }
  const { data: lead } = await supabase.from("intake_leads").select("source, external_id").eq("id", leadId).maybeSingle()
  if (!lead || lead.source !== "acuity" || !lead.external_id) return { ok: false, message: "This lead didn't come from Acuity." }
  const appt = await fetchAcuityAppointment(lead.external_id)
  if (!appt) return { ok: false, message: "Couldn't read the booking from Acuity. Try again in a minute." }
  const ok = await enrichLeadFromAcuity(leadId, lead.external_id, appt).catch(() => false)
  if (!ok) return { ok: false, message: "Couldn't update the lead from Acuity." }
  await upsertAppointment(appt, { leadId }).catch(() => {})
  await runAutoIntake(leadId).catch(() => null)
  await wakeBotFor(leadId).catch(() => false)
  revalidatePath(`/intake/${leadId}`)
  return { ok: true, message: "Updated from Acuity." }
}
