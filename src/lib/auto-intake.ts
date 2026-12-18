import "server-only"

import { coverSameDay } from "@/lib/same-day"
import { acuityFormOn, fillAcuityForm } from "@/lib/acuity-form"
import { addCalendarGuest, calendarGuestOn } from "@/lib/calendar-guest"
import { autoAssignAdvocate, syncAdvocateFromGrow } from "@/lib/advocate-auto"
import { botJobLive } from "@/lib/bot-mode"
import { consultLocation } from "@/lib/attorney-zoom"
import { clioStatus } from "@/lib/clio"
import {
  createFollowUpTasks,
  executeClioPlan,
  fillConvertedMatter,
  findClioContact,
  matterFillOn,
  planClioCreate,
  sendClioPortalInvite,
} from "@/lib/clio-intake"
import { syncLeadFromClio } from "@/lib/clio-sync"
import { consultMethod, PORTAL_SUBJECT, portalInviteText } from "@/lib/client-messages"
import { consultPost, postMentions, slackEscape } from "@/lib/consult-post"
import { consultDay, followUpPlan, manageFollowUpsOn } from "@/lib/follow-ups"
import { advocateFromGrow, advocateSettled, BY_GROW } from "@/lib/grow-advocate"
import { growState, nameDiffers } from "@/lib/grow-note"
import { growIntakeNotes } from "@/lib/grow-sync"
import { clientSetByStaff } from "@/lib/intake-steps"
import { ADVOCATE_CLIO_NAMES } from "@/lib/intake"
import { clearFailure, logStep } from "@/lib/intake-step-log"
import { clioWaitUntilFree } from "@/lib/clio"
import { consultChannel } from "@/lib/slack-channels"
import { INITIAL_CONSULTS_CHANNEL, messageText, postToChannel, slackConfigured, slackUserIds } from "@/lib/slack"
import { syncSlackPosts } from "@/lib/slack-sync"
import { contactWaitOver, onSafetyHold, safetyHold } from "@/lib/safety-hold"
import { checkReturningClient, growMayProceed, returningState } from "@/lib/returning-client"
import { isMediationLead } from "@/lib/mediation"
import { createAdminClient } from "@/lib/supabase/admin"
import type { IntakeLead, IntakeStep } from "@/types/database"

// The intake steps that have an API, done on their own as soon as a booking is
// ready for them: the Clio contact and matter, the portal invite, the
// #initialconsultations post, the follow-up tasks, and the sign-off once staff
// have done the rest. Staff are left with what no API allows: the conflict
// check on a self-scheduled booking, the Clio text and pausing Lexi.
//
// AUTO_INTAKE=on does the work; AUTO_INTAKE=log only records what it would do
// (a test run on real bookings); anything else leaves the lead page buttons as
// the only way. Only bookings made from AUTO_INTAKE_FROM onwards, and only
// while the consult is still ahead, so switching it on never reaches back into
// leads staff already handled. Each step calls the same function as its
// button, after the Clio and Slack sync has picked up anything done by hand,
// so nothing is made twice. A step that can't run yet waits for the next
// trigger: the booking, the conflict decision, the advocate, a lead page
// opening, or the open-leads sync. The advocate comes from the client's Clio
// Grow matter (lib/grow-advocate.ts): the portal, the Slack post and the tasks
// wait until Grow names one, so they always match Grow. With
// ADVOCATE_SOURCE=free a booking nobody was assigned to gets the free advocate
// instead, with ADVOCATE_AUTO=on (lib/advocate-auto.ts). A matter pushed from
// Grow gets what the convert leaves blank filled in (fillConvertedMatter).

export type AutoIntakeMode = "off" | "log" | "on"

export function autoIntakeMode(): AutoIntakeMode {
  const v = (process.env.AUTO_INTAKE ?? "").trim().toLowerCase()
  return v === "on" || v === "log" ? v : "off"
}

/** Midnight in Arizona on the day this shipped, unless AUTO_INTAKE_FROM says otherwise. */
export const autoIntakeFrom = () => process.env.AUTO_INTAKE_FROM?.trim() || "2026-10-16T07:00:00Z"

/**
 * Whether the dashboard may open the Clio Manage matter itself. Off
 * (CLIO_AUTO_MATTER=off) when the firm wants every matter pushed from Clio Grow
 * with "Convert to Clio Manage", which keeps Grow and Manage linked. The
 * dashboard then waits for that matter and picks it up (lib/clio-sync.ts)
 * instead of opening a second, unlinked one in Manage. The rest of the
 * automation (portal, Slack, tasks, sign-off) still runs once the matter is
 * there. The lead page has no button to open one in Manage any more: it lists
 * what goes on the Grow matter, and links a matter when several fit.
 */
export const clioAutoMatter = () => process.env.CLIO_AUTO_MATTER?.trim().toLowerCase() !== "off"

export type AutoIntakeResult = { mode: "log" | "on"; done: string[]; waiting: string[]; failed: string[] }

type Admin = NonNullable<ReturnType<typeof createAdminClient>>
type Steps = Pick<IntakeStep, "step_key" | "state" | "detail" | "error" | "created_at" | "updated_at">[]
type State = {
  lead: IntakeLead
  steps: Steps
  portal: boolean
  slack: boolean
  tasks: boolean
  text: boolean
  lexi: boolean
}

const BY = "Automatic"
const CLOSED: IntakeLead["status"][] = ["canceled", "stopped", "failed", "done"]
// A run that died (a timeout) frees the lead after this long.
const LOCK = "auto_lock"
const LOCK_TTL = 3 * 60 * 1000
// A step the automation tried and Clio or Slack refused (an attorney who isn't
// a Clio user, say) waits this long before the automation tries it again, so
// one stuck lead doesn't spend every sync on the same error. Its button on the
// lead page works any time.
const RETRY_AFTER = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
// Clio's rate limit (50 a minute) clears within a minute: try again sooner.
const RETRY_BUSY = 3 * 60 * 1000
const busy = (error: string | null) => /failed \(429\)|rate limit/i.test(error ?? "")
// A matter fill that failed on Clio's rate limit keeps the lead from being
// approved for up to FILL_HOLD, so the open-leads sync tries the fill again a
// few minutes later. Without it the approval could come first, and an approved
// lead is out of the automation's reach (23 Nov 2026: Clio busy at 10:04,
// approved at 10:13, the matter never filled).
const FILL_HOLD = 60 * 60 * 1000
const fillRetryPending = (s: State) =>
  s.steps.some(
    (x) =>
      x.step_key === "clio_matter_fill" &&
      x.state === "failed" &&
      busy(x.error) &&
      Date.now() - new Date(x.updated_at).getTime() < FILL_HOLD
  )

async function load(admin: Admin, leadId: string): Promise<State | null> {
  const [{ data: lead }, { data: steps }] = await Promise.all([
    admin.from("intake_leads").select("*").eq("id", leadId).maybeSingle(),
    admin.from("intake_steps").select("step_key, state, detail, error, created_at, updated_at").eq("lead_id", leadId),
  ])
  if (!lead) return null
  const rows = (steps ?? []) as Steps
  const done = (key: string) => rows.some((s) => s.step_key === key && s.state === "done")
  // A mediation consult never gets a portal invite or a text (lib/mediation.ts):
  // neither is waited for, sent, or needed to sign off.
  const mediation = isMediationLead(lead)
  return {
    lead,
    steps: rows,
    portal: mediation || Boolean(lead.clio_portal_id) || done("clio_portal_sent") || done("clio_client_portal"),
    slack: done("slack_posted"),
    // Follow-ups live in the Grow checklist unless CLIO_FOLLOWUP_TASKS=on.
    tasks: done("clio_tasks") || !manageFollowUpsOn(),
    text: mediation || done("clio_text_sent"),
    lexi: done("lexi_followups"),
  }
}

/** Bookings the automation is for: new Acuity consults, still open, conflict clear, consult ahead. */
function inScope(lead: IntakeLead) {
  return (
    lead.source === "acuity" &&
    !CLOSED.includes(lead.status) &&
    new Date(lead.created_at).getTime() >= new Date(autoIntakeFrom()).getTime() &&
    lead.conflict_status === "clear" &&
    Boolean(lead.consulting_attorney) &&
    Boolean(lead.consult_datetime) &&
    new Date(lead.consult_datetime!).getTime() > Date.now()
  )
}

/** The advocate's Clio name, only for the real advocates. */
const advocateOf = (lead: IntakeLead) =>
  lead.assigned_advocate ? ADVOCATE_CLIO_NAMES[lead.assigned_advocate] ?? null : null

/** The advocate the portal, Slack post and tasks may use: a real one, and final (from Grow or staff). */
const readyAdvocate = (s: State) => (advocateSettled(s.steps) ? advocateOf(s.lead) : null)

/** The automation's own attempt at this step failed within RETRY_AFTER. */
/** How long the Slack post waits for intake call notes when the booking has none. */
const NOTES_WAIT_MS = 30 * 60 * 1000

function backingOff(s: State, failureKey: string) {
  return s.steps.some(
    (x) =>
      x.step_key === failureKey &&
      x.state === "failed" &&
      (x.detail as { by?: string } | null)?.by === BY &&
      Date.now() - new Date(x.updated_at).getTime() < (busy(x.error) ? RETRY_BUSY : RETRY_AFTER)
  )
}

/** The matter still needs what Grow's convert leaves blank (once per matter). */
function fillDue(s: State, matterId: string | null) {
  return (
    matterFillOn() &&
    Boolean(matterId) &&
    !s.steps.some(
      (x) =>
        x.step_key === "clio_matter_filled" &&
        x.state === "done" &&
        String((x.detail as { matter_id?: string | number } | null)?.matter_id ?? "") === String(matterId)
    ) &&
    !backingOff(s, "clio_matter_fill")
  )
}

/** A self-scheduled booking's staff intake form in Acuity still needs filling in (once per lead). */
function acuityFormDue(s: State) {
  return (
    acuityFormOn() &&
    s.lead.self_scheduled === true &&
    Boolean(s.lead.external_id) &&
    // Done once, plus once more for forms filled before the ZOOM / PHONE / IN PERSON labels (16 Nov 2026).
    !s.steps.some((x) => x.step_key === "acuity_form_filled" && x.state === "done" && (x.detail as { labeled?: boolean } | null)?.labeled) &&
    !backingOff(s, "acuity_form_fill")
  )
}

/** The client still has to be checked as a guest on the consult's calendar event (once per lead). */
function calendarGuestDue(s: State) {
  return (
    // Never for a mediation consult: Acuity's confirmation is all either person gets.
    !isMediationLead(s.lead) &&
    calendarGuestOn(s.lead.created_at) &&
    s.lead.conflict_status === "clear" &&
    contactWaitOver(s.lead.created_at) &&
    Boolean(s.lead.external_id && s.lead.email && s.lead.consult_datetime) &&
    new Date(s.lead.consult_datetime!).getTime() > Date.now() &&
    !s.steps.some((x) => x.step_key === "calendar_guest" && x.state === "done") &&
    !backingOff(s, "calendar_guest_failed")
  )
}

/**
 * Add the client to the consult's calendar event and record it: calendar_guest
 * when it worked, calendar_guest_failed when it didn't. A run Make didn't
 * confirm (its scenario off or queued) is marked retry, so it is tried again
 * every hour until the consult, after the approval too (retryCalendarGuests).
 */
async function calendarGuestStep(admin: Admin, lead: IntakeLead): Promise<"added" | "already" | { error: string }> {
  const log = (step_key: string, state: IntakeStep["state"], detail: Record<string, unknown>, error?: string) =>
    logStep(admin, { lead_id: lead.id, step_key, state, detail: { ...detail, by: BY }, error: error ?? null })
  let error: string
  let retry = false
  try {
    const r = await addCalendarGuest(lead)
    if (r.result === "added" || r.result === "already") {
      await log("calendar_guest", "done", { result: r.result })
      await clearFailure(admin, lead.id, "calendar_guest_failed")
      return r.result
    }
    retry = r.result === "unconfirmed"
    error =
      r.result === "none"
        ? "The consult's event wasn't found on the attorney's Google calendar."
        : r.result === "others"
          ? "The consult's event has other guests, so add the client by hand."
          : `${r.note} Make's scenario may be off or queued, or it found no event; the dashboard tries again every hour until the consult.`
  } catch (e) {
    error = e instanceof Error ? e.message : "The client couldn't be added to the calendar event."
  }
  await log("calendar_guest_failed", "failed", retry ? { retry: true } : {}, error)
  return { error }
}

/** The automation (or Grow) set the advocate after staff had posted the consult in Slack by hand. */
function advocateNoteDue(s: State) {
  const step = (key: string) => s.steps.find((x) => x.step_key === key)
  const by = (step("advocate_assigned")?.detail as { by?: string } | null)?.by
  return (
    Boolean(readyAdvocate(s)) &&
    (by === BY || by === BY_GROW) &&
    (step("slack_posted")?.detail as { action?: string } | null)?.action === "detected" &&
    !step("slack_advocate_note") &&
    !backingOff(s, "slack_advocate_note_failed")
  )
}

/** Is there anything the automation could still do, without asking Clio or Slack? */
function workLeft(s: State) {
  const advocate = Boolean(readyAdvocate(s))
  const slack = (advocate && !s.slack && !backingOff(s, "slack_post")) || advocateNoteDue(s)
  // The Acuity form needs only the clear conflict check, not the matter.
  if (acuityFormDue(s)) return true
  if (calendarGuestDue(s)) return true
  // With auto matter creation off, a matterless lead waits for the Grow-pushed
  // matter; only the Slack post (which needs no matter) is work the automation
  // can still do.
  if (!s.lead.clio_matter_id) return clioAutoMatter() ? !backingOff(s, "clio_create") || slack : slack
  return (
    slack ||
    fillDue(s, s.lead.clio_matter_id) ||
    (advocate && !s.portal && !botJobLive("portal") && !backingOff(s, "clio_portal")) ||
    (advocate && !s.tasks && !backingOff(s, "clio_tasks"))
  )
}

/** One run per lead at a time: Acuity can resend a booking while the first run is still writing. */
async function takeLock(admin: Admin, leadId: string) {
  const now = new Date().toISOString()
  const { error } = await admin
    .from("intake_steps")
    .insert({ lead_id: leadId, step_key: LOCK, state: "running", created_at: now, updated_at: now })
  if (!error) return true
  const { data } = await admin
    .from("intake_steps")
    .update({ updated_at: now })
    .eq("lead_id", leadId)
    .eq("step_key", LOCK)
    .lt("updated_at", new Date(Date.now() - LOCK_TTL).toISOString())
    .select("id")
  return Boolean(data?.length)
}

/**
 * Do (or, in log mode, list) every intake step that can be done for this lead
 * now. Returns null when the lead isn't one for the automation or nothing is
 * left to do.
 */
export async function runAutoIntake(leadId: string): Promise<AutoIntakeResult | null> {
  const mode = autoIntakeMode()
  const admin = createAdminClient()
  if (mode === "off" || !admin) return null

  let first = await load(admin, leadId)
  // A second booking the same day for the same client: its text, portal and
  // Slack post are the first booking's (lib/same-day.ts).
  if (first && (await coverSameDay(admin, first.lead).catch(() => null))) first = (await load(admin, leadId)) ?? first
  if (!first || !inScope(first.lead)) return null
  // A safety hold stops every step, the advocate pick included (lib/safety-hold.ts).
  if (safetyHold(first.steps)) return null
  if (mode === "on") {
    const changed = advocateFromGrow()
      ? await syncAdvocateFromGrow(admin, first.lead).catch(() => false)
      : !advocateOf(first.lead) && Boolean(await autoAssignAdvocate(admin, first.lead).catch(() => null))
    if (changed) first = (await load(admin, leadId)) ?? first
  }
  if (!workLeft(first)) return null
  if (!(await takeLock(admin, leadId))) return null

  try {
    // What staff already did straight in Clio or Slack counts first.
    await Promise.all([syncLeadFromClio(first.lead).catch(() => []), syncSlackPosts([first.lead]).catch(() => [])])
    const s = await load(admin, leadId)
    if (!s || !inScope(s.lead) || safetyHold(s.steps)) return null
    return await work(admin, s, mode)
  } finally {
    await admin.from("intake_steps").delete().eq("lead_id", leadId).eq("step_key", LOCK)
  }
}

async function work(admin: Admin, s: State, mode: "log" | "on"): Promise<AutoIntakeResult> {
  const dry = mode === "log"
  const lead = s.lead
  const done: string[] = []
  const waiting: string[] = []
  const failed: string[] = []
  const step = (step_key: string, state: IntakeStep["state"], detail: Record<string, unknown>, error?: string) =>
    logStep(admin, { lead_id: lead.id, step_key, state, detail: { ...detail, by: BY }, error: error ?? null })
  const why = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)

  const advocate = readyAdvocate(s)
  // Said when the advocate is missing: from Grow, or (ADVOCATE_SOURCE=free) none picked yet.
  const noAdvocate = advocateFromGrow() ? "waits for the advocate on the Clio Grow matter" : "needs the advocate"
  // The lead page's warning: Acuity and Grow are typed separately, so a typo
  // can split one client into two spellings. Nothing goes to the client or the
  // team under a name that might be wrong.
  const grow = growState(s.steps).noted
  const mediation = isMediationLead(lead)
  // A mediation consult's Grow client is ML Mediation, never either person's name.
  const nameIssue =
    grow && !mediation && !clientSetByStaff(s.steps) && nameDiffers(lead.client_first, lead.client_last, grow.clientName)
      ? `Clio Grow spells the name "${grow.clientName}"`
      : null

  // ── Self-scheduled: the staff intake form in Acuity (Kendra's walkthrough) ──
  if (acuityFormDue(s)) {
    if (dry) done.push("fill in the Acuity intake form")
    else {
      try {
        const r = await fillAcuityForm(admin, lead)
        await step("acuity_form_filled", "done", { changed: r.changed, notes: r.notes, labeled: true })
        await clearFailure(admin, lead.id, "acuity_form_fill")
        if (r.changed.length) done.push(`filled in the Acuity intake form (${r.changed.join(", ")})`)
      } catch (e) {
        const msg = why(e, "Acuity didn't take the form answers.")
        await step("acuity_form_fill", "failed", {}, msg)
        failed.push(`Acuity intake form: ${msg}`)
      }
    }
  }

  // ── The client as a guest on the attorney's calendar event (Kendra's walkthrough) ──
  if (calendarGuestDue(s)) {
    if (dry) done.push("add the client to the calendar event")
    else if (await onSafetyHold(admin, lead.id)) waiting.push("Calendar invite: safety hold is on")
    else {
      const r = await calendarGuestStep(admin, lead)
      if (r === "added") done.push("added the client to the calendar event")
      else if (r !== "already") failed.push(`Calendar guest: ${r.error}`)
    }
  }

  // ── Clio contact and matter ──
  let matterId = lead.clio_matter_id
  let contactId = lead.clio_client_contact_id
  let matterComing = false
  if (!matterId && mediation) {
    // Only from the Grow matter under ML Mediation: never a contact or matter for either person.
    waiting.push("Clio matter: waiting for the ML Mediation matter pushed from Clio Grow (Convert to Clio Manage)")
  } else if (!matterId) {
    if (!clioAutoMatter()) waiting.push("Clio matter: waiting for the matter pushed from Clio Grow (Convert to Clio Manage)")
    else if (backingOff(s, "clio_create")) waiting.push("Clio matter: tries again an hour after the last error")
    else if (!(await clioStatus()).connected) waiting.push("Clio matter: Clio is not connected")
    else {
      try {
        // A contact with this email or phone under another name is someone
        // else sharing it (a spouse, a parent who booked): staff decide.
        const found = await findClioContact(lead)
        // A returning client: same case or new case is staff's call (lib/returning-client.ts).
        const returning = found.other ? "none" : await checkReturningClient(admin, lead, s.steps)
        if (found.other) waiting.push(`Clio matter: the Clio contact with this ${found.other.by} is "${found.other.contact.name}"`)
        else if (!growMayProceed(returning)) waiting.push("Clio matter: returning client, staff decide same case or new case")
        else if (dry) {
          done.push("create the Clio contact and matter")
          matterComing = true
        } else {
          const plan = await planClioCreate(lead)
          const r = await executeClioPlan(plan)
          matterId = String(r.matterId)
          contactId = String(r.contactId)
          await admin
            .from("intake_leads")
            .update({
              clio_client_contact_id: contactId,
              clio_matter_id: matterId,
              clio_op_contact_id: r.opContactId ? String(r.opContactId) : null,
              status: "matter_created",
            })
            .eq("id", lead.id)
          await step("clio_contact", "done", { contact_id: r.contactId, action: "reuseId" in plan.contact ? "reused" : "created" })
          await step("clio_matter", "done", { matter_id: r.matterId, display: r.display, action: r.reused ? "reused" : "created", notes: plan.notes })
          if (r.opError) await step("clio_opposing_party", "failed", { matter_id: r.matterId }, r.opError)
          else if (r.opContactId) await step("clio_opposing_party", "done", { contact_id: r.opContactId })
          await clearFailure(admin, lead.id, "clio_create")
          done.push(r.reused ? `linked Clio matter ${r.display}` : `created Clio matter ${r.display}`)
        }
      } catch (e) {
        const msg = why(e, "Clio rejected the entry.")
        if (!dry) await step("clio_create", "failed", { phase: "auto" }, msg)
        failed.push(`Clio matter: ${msg}`)
      }
    }
  }
  const hasMatter = Boolean(matterId && contactId) || matterComing

  // A matter linked in this run can already carry the client's portal and
  // tasks: a second booking for the same person reuses the first booking's
  // matter. The sync before this run couldn't see them without the matter, so
  // look again before sending anything.
  let portalDone = s.portal
  let tasksDone = s.tasks
  if (!dry && matterId && contactId && matterId !== lead.clio_matter_id) {
    await syncLeadFromClio({ ...lead, clio_matter_id: matterId, clio_client_contact_id: contactId, clio_portal_id: null }).catch(() => [])
    const fresh = await load(admin, lead.id)
    if (fresh) {
      portalDone = fresh.portal
      tasksDone = fresh.tasks
    }
  }

  // ── The matter Grow pushed: fill in what the convert leaves blank ──
  // Opposing Party Name (required), practice area, originating attorney, the
  // opposing party as a related contact, and the client and opposing party
  // named on each other's contact; only empty fields, once per matter.
  if (matterId && fillDue(s, matterId)) {
    if (dry) done.push("fill in the Clio matter")
    else {
      try {
        const r = await fillConvertedMatter(lead, matterId, contactId)
        if (r.opContactId && !lead.clio_op_contact_id) {
          await admin.from("intake_leads").update({ clio_op_contact_id: String(r.opContactId) }).eq("id", lead.id)
        }
        await step("clio_matter_filled", "done", { matter_id: matterId, changed: r.changed, notes: r.notes })
        await clearFailure(admin, lead.id, "clio_matter_fill")
        if (r.changed.length) done.push(`filled in the Clio matter (${r.changed.join(", ")})`)
      } catch (e) {
        const msg = why(e, "Clio didn't take the matter details.")
        await step("clio_matter_fill", "failed", { matter_id: matterId }, msg)
        failed.push(`Clio matter details: ${msg}`)
      }
    }
  }

  // ── Client portal invite ──
  // While the bot's portal job is live it opens the real client portal, so
  // the internal-message invite isn't sent as well (lib/bot.ts).
  if (!portalDone) {
    if (botJobLive("portal")) waiting.push("Portal invite: the bot opens the Clio client portal")
    else if (!hasMatter) waiting.push("Portal invite: needs the Clio matter")
    else if (!advocate) waiting.push(`Portal invite: ${noAdvocate}`)
    else if (nameIssue) waiting.push(`Portal invite: ${nameIssue}`)
    else if (backingOff(s, "clio_portal")) waiting.push("Portal invite: tries again an hour after the last error")
    else if (!contactWaitOver(lead.created_at)) waiting.push("Portal invite: waits 3 minutes after the booking (time to put a safety hold on)")
    else if (dry) done.push("send the portal invite")
    else if (await onSafetyHold(admin, lead.id)) waiting.push("Portal invite: safety hold is on")
    else if (returningState(s.steps) === "waiting") waiting.push("Portal invite: returning client, decide same case or new case first")
    else {
      try {
        const r = await sendClioPortalInvite({
          matterId: matterId!,
          contactId: contactId!,
          advocate,
          attorney: lead.consulting_attorney,
          subject: PORTAL_SUBJECT,
          body: portalInviteText(lead.client_first),
        })
        await admin.from("intake_leads").update({ clio_portal_id: String(r.conversationId ?? r.messageId) }).eq("id", lead.id)
        await step("clio_portal_sent", "done", { action: "sent", conversation_id: r.conversationId, members: r.members, notes: r.notes })
        await clearFailure(admin, lead.id, "clio_portal")
        done.push("sent the portal invite")
      } catch (e) {
        const msg = why(e, "Clio rejected the portal invite.")
        await step("clio_portal", "failed", {}, msg)
        failed.push(`Portal invite: ${msg}`)
      }
    }
  }

  // ── The consult post: #initialconsultations (#clientadvocates for a discovery session) ──
  if (!s.slack) {
    if (!slackConfigured()) waiting.push("Slack post: Slack is not connected")
    else if (!advocate) waiting.push(`Slack post: ${noAdvocate}`)
    else if (nameIssue) waiting.push(`Slack post: ${nameIssue}`)
    else if (backingOff(s, "slack_post")) waiting.push("Slack post: tries again an hour after the last error")
    else {
      const { data: appt } = await admin
        .from("appointments")
        .select("datetime, end_time, location, type, paid:raw->>paid, notes:raw->>notes")
        .eq("lead_id", lead.id)
        .eq("canceled", false)
        .order("datetime", { ascending: false })
        .limit(1)
        .maybeSingle()
      const a = appt as { datetime: string | null; end_time: string | null; location: string | null; type: string | null; paid: string | null; notes: string | null } | null
      const channel = consultChannel(a?.type, lead.consult_datetime ?? a?.datetime ?? null)
      const { location } = await consultLocation(admin, lead, a?.location ?? null)
      // The Description: the client's own words from a self-scheduled booking,
      // else the advocate's intake call notes on the Grow matter. An empty one
      // confuses the attorneys (8 Dec 2026), so the post waits a while for the
      // notes before it goes out without them.
      let description = [lead.description, a?.notes].map((x) => x?.trim()).find(Boolean) ?? null
      if (!description && grow?.matterId) description = await growIntakeNotes(grow.matterId).catch(() => null)
      const notesWait = !description && Date.now() - new Date(lead.created_at).getTime() < NOTES_WAIT_MS
      const post = consultPost({
        lead,
        method: consultMethod(lead.method, location),
        start: lead.consult_datetime ?? a?.datetime ?? null,
        end: a?.end_time ?? null,
        feePaid: a?.paid ?? null,
        description,
      })
      if (!post.text) waiting.push(`Slack post: needs the ${post.missing.join(" and ")}`)
      else if (notesWait) waiting.push("Slack post: waits for the intake call notes in Clio Grow (up to 30 minutes after the booking)")
      else if (dry) done.push(`post in ${channel.name}`)
      else {
        try {
          const people = postMentions(lead)
          const ids = await slackUserIds(people.map((p) => p.name))
          let body = slackEscape(post.text)
          for (const p of people) if (ids[p.name]) body = body.split(p.token).join(`<@${ids[p.name]}>`)
          const posted = await postToChannel(channel.id, body)
          await step("slack_posted", "done", { action: "sent", ts: posted.ts, link: posted.link, channel: channel.id })
          await clearFailure(admin, lead.id, "slack_post")
          done.push(`posted in ${channel.name}`)
        } catch (e) {
          const msg = why(e, "Slack post failed.")
          await step("slack_post", "failed", {}, msg)
          failed.push(`Slack post: ${msg}`)
        }
      }
    }
  }

  // ── The advocate, in the thread of a post staff made without one ──
  // Staff post self-scheduled consults by hand with "Assigned Advocate:
  // @Client" (who booked). Once the automation picks the advocate, it says so
  // under that post and tags them, so Slack never lacks the advocate.
  if (advocateNoteDue(s) && slackConfigured() && !dry) {
    const post = s.steps.find((x) => x.step_key === "slack_posted")?.detail as { ts?: string; channel?: string } | null
    const ts = post?.ts
    const postChannel = post?.channel ?? INITIAL_CONSULTS_CHANNEL
    try {
      const text = ts ? await messageText(postChannel, ts) : null
      const line = text?.match(/Assigned Advocate:[ \t]*([^\r\n]*)/i)?.[1]?.trim() ?? ""
      if (!ts || !text || !/^@?(client|other)?$/i.test(line)) {
        // The post is gone, or already names someone: nothing to add.
        await step("slack_advocate_note", "done", { skipped: !text ? "post not found" : `post names ${line}` })
      } else {
        const name = ADVOCATE_CLIO_NAMES[lead.assigned_advocate!] ?? lead.assigned_advocate!
        const ids = await slackUserIds([name])
        const who = ids[name] ? `<@${ids[name]}>` : name
        const fromGrow = (s.steps.find((x) => x.step_key === "advocate_assigned")?.detail as { by?: string } | null)?.by === BY_GROW
        const posted = await postToChannel(
          postChannel,
          `Assigned Advocate: ${who} (${fromGrow ? "from the Clio Grow matter" : "picked automatically by the dashboard"})`,
          ts
        )
        await step("slack_advocate_note", "done", { ts: posted.ts, link: posted.link, advocate: lead.assigned_advocate })
        await clearFailure(admin, lead.id, "slack_advocate_note_failed")
        done.push("added the advocate under the Slack post")
      }
    } catch (e) {
      const msg = why(e, "Slack didn't take the reply.")
      await step("slack_advocate_note_failed", "failed", {}, msg)
      failed.push(`Slack advocate reply: ${msg}`)
    }
  }

  // ── Follow-up tasks ──
  if (!tasksDone) {
    if (!hasMatter) waiting.push("Follow-up tasks: need the Clio matter")
    else if (!advocate) waiting.push(`Follow-up tasks: ${noAdvocate}`)
    else if (backingOff(s, "clio_tasks")) waiting.push("Follow-up tasks: try again an hour after the last error")
    else if (dry) done.push("create the follow-up tasks")
    else {
      try {
        const consultAt = lead.consult_datetime!
        const r = await createFollowUpTasks({
          matterId: matterId!,
          advocate,
          consultDay: consultDay(consultAt),
          tasks: followUpPlan(consultAt),
        })
        await step("clio_tasks", "done", { action: "created", assignee: r.assignee, created: r.created, skipped: r.skipped })
        done.push("created the follow-up tasks")
      } catch (e) {
        const msg = why(e, "Clio rejected the tasks.")
        await step("clio_tasks", "failed", {}, msg)
        failed.push(`Follow-up tasks: ${msg}`)
      }
    }
  }

  // One row per lead says what the automation did, or would do in a test run.
  if (dry) await step("auto_intake", "pending", { mode: "log", done, waiting, failed })
  else if (done.length || failed.length) await step("auto_intake", "done", { mode: "on", done, waiting, failed })
  if (!dry) await autoSignoff(lead.id)
  return { mode, done, waiting, failed }
}

/**
 * Approve the intake once every step is done, the ones staff did by hand (the
 * Clio text, Lexi) included, so nobody has to click Approve. Returns true when
 * it approved.
 */
export async function autoSignoff(leadId: string): Promise<boolean> {
  const admin = createAdminClient()
  if (autoIntakeMode() !== "on" || !admin) return false
  const s = await load(admin, leadId)
  if (!s) return false
  const lead = s.lead
  const ready =
    lead.source === "acuity" &&
    !CLOSED.includes(lead.status) &&
    new Date(lead.created_at).getTime() >= new Date(autoIntakeFrom()).getTime() &&
    lead.conflict_status === "clear" &&
    Boolean(lead.clio_matter_id) &&
    s.portal &&
    s.slack &&
    s.tasks &&
    s.text &&
    s.lexi &&
    !fillRetryPending(s)
  if (!ready) return false
  const { error } = await admin.from("intake_leads").update({ status: "done" }).eq("id", leadId)
  if (error) return false
  await logStep(admin, { lead_id: leadId, step_key: "final_signoff", state: "done", detail: { by: BY } })
  // The last chance on this path: runAutoIntake stops at approval. A fast intake
  // can be approved before any run came after the 3-minute contact wait, and the
  // client was then never invited (Annie Propps, 16 Dec 2026). One approved
  // inside the wait is picked up by retryCalendarGuests.
  if (calendarGuestDue(s) && !safetyHold(s.steps) && !(await onSafetyHold(admin, leadId).catch(() => true)))
    await calendarGuestStep(admin, lead).catch(() => null)
  return true
}

/** For the open-leads sync: retry leads the automation could still move on. */
export async function runAutoIntakeForOpenLeads(limit = 2) {
  const admin = createAdminClient()
  if (autoIntakeMode() !== "on" || !admin) return { checked: 0, ran: 0, calendar: 0 }
  const { data } = await admin
    .from("intake_leads")
    .select("id")
    .eq("source", "acuity")
    .eq("conflict_status", "clear")
    .not("status", "in", "(canceled,stopped,failed,done)")
    .gte("created_at", autoIntakeFrom())
    .gt("consult_datetime", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(15)
  let checked = 0
  let ran = 0
  for (const { id } of data ?? []) {
    if (ran >= limit) break
    checked++
    const r = await runAutoIntake(id).catch(() => null)
    if (r && (r.done.length || r.failed.length)) ran++
  }
  const calendar = await retryCalendarGuests(admin).catch(() => 0)
  return { checked, ran, calendar }
}

/**
 * Matter fills that failed (mostly Clio's rate limit), tried again whatever
 * the lead's state: once a lead is approved runAutoIntake no longer reaches
 * it, and the open-leads sweep only gets to a few leads a run, so these sat
 * for weeks with the matter Open and its fields blank (Durfee, 2 Dec 2026).
 * After the consult the fields are still filled but the status is left alone.
 * Run on its own (api/intake/bot/fills, called by the bot's workflow): next
 * to the open-leads sync, which spends Clio's rate limit (50 a minute) first,
 * every retry hit the limit again.
 * Returns how many it tried.
 */
export async function retryMatterFills(limit = 2, deadline = Date.now() + 40_000) {
  const admin = createAdminClient()
  if (autoIntakeMode() !== "on" || !admin) return 0
  const { data: rows } = await admin
    .from("intake_steps")
    .select("lead_id, error, updated_at, detail")
    .eq("step_key", "clio_matter_fill")
    .eq("state", "failed")
    .gte("updated_at", new Date(Date.now() - 45 * DAY_MS).toISOString())
    .order("updated_at", { ascending: true })
    .limit(50)
  const due = (rows ?? []).filter(
    (r) => Date.now() - new Date(r.updated_at).getTime() >= (busy(r.error) ? RETRY_BUSY : RETRY_AFTER)
  )
  let tried = 0
  for (const r of due) {
    if (tried >= limit) break
    const s = await load(admin, r.lead_id)
    const matterId = s?.lead.clio_matter_id ?? null
    if (!s || !matterId || s.lead.source !== "acuity" || ["canceled", "stopped"].includes(s.lead.status)) continue
    if (!fillDue({ ...s, steps: s.steps.filter((x) => x.step_key !== "clio_matter_fill") }, matterId)) {
      // Filled since (by a later run or by hand): nothing left to retry.
      await clearFailure(admin, s.lead.id, "clio_matter_fill")
      continue
    }
    // A fill is about six Clio calls: wait out Clio's pause first, while the
    // sync's time allows, else leave the rest for the next sync.
    if (deadline - Date.now() < 12_000 || !(await clioWaitUntilFree(deadline - Date.now() - 12_000))) break
    if (!(await takeLock(admin, s.lead.id))) continue
    tried++
    const ahead = Boolean(s.lead.consult_datetime) && new Date(s.lead.consult_datetime!).getTime() > Date.now()
    try {
      const f = await fillConvertedMatter(s.lead, matterId, s.lead.clio_client_contact_id ?? null, { setPending: ahead })
      if (f.opContactId && !s.lead.clio_op_contact_id)
        await admin.from("intake_leads").update({ clio_op_contact_id: String(f.opContactId) }).eq("id", s.lead.id)
      await logStep(admin, {
        lead_id: s.lead.id,
        step_key: "clio_matter_filled",
        state: "done",
        detail: { matter_id: matterId, changed: f.changed, notes: f.notes, by: BY, action: "retried" },
      })
      await clearFailure(admin, s.lead.id, "clio_matter_fill")
    } catch (e) {
      await logStep(admin, {
        lead_id: s.lead.id,
        step_key: "clio_matter_fill",
        state: "failed",
        detail: { matter_id: matterId, by: BY },
        error: e instanceof Error ? e.message : "Clio didn't take the matter details.",
      })
    } finally {
      await admin.from("intake_steps").delete().eq("lead_id", s.lead.id).eq("step_key", LOCK)
    }
  }
  return tried
}

/**
 * Calendar invites for approved intakes, until the consult: approval doesn't
 * wait for the invite, and runAutoIntake stops at approval. Two kinds: the ones
 * Make didn't confirm, tried again every hour (only failures marked retry by
 * calendarGuestStep, so rows written before it existed aren't picked up), and
 * the ones never tried because the intake was approved first.
 * Returns how many it tried.
 */
export async function retryCalendarGuests(db?: Admin, limit = 3) {
  const admin = db ?? createAdminClient()
  if (autoIntakeMode() !== "on" || !admin) return 0
  const { data: rows } = await admin
    .from("intake_steps")
    .select("lead_id, detail")
    .eq("step_key", "calendar_guest_failed")
    .eq("state", "failed")
    .eq("detail->>retry", "true")
    .lt("updated_at", new Date(Date.now() - RETRY_AFTER).toISOString())
    .limit(50)
  const retry = (rows ?? []).filter((r) => (r.detail as { retry?: boolean } | null)?.retry === true).map((r) => r.lead_id)
  const ids = [...(await neverInvited(admin)), ...retry]
  if (!ids.length) return 0
  const { data: leads } = await admin
    .from("intake_leads")
    .select("id")
    .in("id", ids)
    .eq("source", "acuity")
    .eq("status", "done")
    .gt("consult_datetime", new Date().toISOString())
  let tried = 0
  for (const { id } of leads ?? []) {
    if (tried >= limit) break
    const s = await load(admin, id)
    if (!s || !calendarGuestDue(s) || safetyHold(s.steps) || (await onSafetyHold(admin, id))) continue
    if (!(await takeLock(admin, id))) continue
    try {
      await calendarGuestStep(admin, s.lead)
      tried++
    } finally {
      await admin.from("intake_steps").delete().eq("lead_id", id).eq("step_key", LOCK)
    }
  }
  return tried
}

/** Approved, consult still ahead, and no calendar invite step of any kind on the lead. */
async function neverInvited(admin: Admin): Promise<string[]> {
  const { data: leads } = await admin
    .from("intake_leads")
    .select("id, created_at")
    .eq("source", "acuity")
    .eq("status", "done")
    .gt("consult_datetime", new Date().toISOString())
    .order("consult_datetime", { ascending: true })
    .limit(200)
  const ids = (leads ?? []).filter((l) => calendarGuestOn(l.created_at)).map((l) => l.id)
  if (!ids.length) return []
  const { data: steps, error } = await admin
    .from("intake_steps")
    .select("lead_id")
    .in("lead_id", ids)
    .in("step_key", ["calendar_guest", "calendar_guest_failed"])
  if (error) return []
  const tried = new Set((steps ?? []).map((x) => x.lead_id))
  return ids.filter((id) => !tried.has(id))
}

/** A sentence for the lead page's toast after a gate opened the way. */
export function autoIntakeMessage(r: AutoIntakeResult | null): string {
  if (!r) return ""
  if (r.mode === "log") return r.done.length ? ` Test run: it would ${r.done.join(", ")}.` : ""
  const parts = [
    r.done.length ? `Done automatically: ${r.done.join(", ")}.` : "",
    r.failed.length ? `Didn't go through: ${r.failed.join("; ")}.` : "",
  ].filter(Boolean)
  return parts.length ? ` ${parts.join(" ")}` : ""
}
