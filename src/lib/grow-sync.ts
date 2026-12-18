import "server-only"

import { GROW_NOTES_FROM, growFetch, growNotesApply, growStatus } from "@/lib/grow"
import { consultLocation } from "@/lib/attorney-zoom"
import { growMatterGone, isGrowNumber, isGrowUlid, matchGrowUlid, ulidTime, ULID_MATCH_MS } from "@/lib/grow-ids"
import { growNote, growState, nameDiffers, type GrowCandidate, type GrowNoteKind, type GrowNoteLead } from "@/lib/grow-note"
import { createAdminClient } from "@/lib/supabase/admin"
import type { IntakeLead, IntakeStep, Json } from "@/types/database"
import { OFFICE_ADDRESSES } from "@/lib/intake"
import { isMediationLead, MEDIATION_CLIENT, MEDIATION_CLIO_CONTACT_ID } from "@/lib/mediation"

// Adds the booking note to the client's Clio Grow matter on its own: when the
// booking comes in, when a lead's page opens, and with the open-leads sync.
// It only writes when exactly one Grow matter fits the client; when several
// could, staff pick on the lead page. Reschedules and cancellations add a
// short note to the same matter. GROW_AUTO_NOTES=off turns the automatic part
// off and leaves the lead page's buttons.

const DAY = 24 * 60 * 60 * 1000
const MATCH_PER_RUN = 8
const MAX_MATTER_PAGES = 20

export const GROW_LEAD_COLUMNS =
  "id, status, created_at, external_id, client_first, client_last, email, phone, consult_datetime, consult_type, consulting_attorney, method, office, self_scheduled, matter_type, county, opposing_party_name, referral_source, qualified, description, raw_payload"

export type GrowLead = GrowNoteLead & Pick<IntakeLead, "id" | "status" | "created_at">

type GrowMatter = {
  id: string | number
  description?: string | null
  type?: string | null
  status?: string | null
  status_category?: string | null
  created_at: string
  client?: { id: string | number; full_name?: string | null; phone_number?: string | null; primary_email?: string | null } | null
}
type GrowContact = { id: string | number; emails?: string[] | null; phone_numbers?: string[] | null }
type Admin = NonNullable<ReturnType<typeof createAdminClient>>

const autoOn = () => process.env.GROW_AUTO_NOTES !== "off"
const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "").slice(-10)

/** intake_steps allows one row per lead and key, so a repeat updates that row. */
async function setStep(admin: Admin, leadId: string, key: string, state: IntakeStep["state"], detail: Record<string, unknown>, error: string | null = null) {
  const { data: row } = await admin.from("intake_steps").select("id").eq("lead_id", leadId).eq("step_key", key).maybeSingle()
  const now = new Date().toISOString()
  if (row) await admin.from("intake_steps").update({ state, detail: detail as unknown as Json, error, created_at: now, updated_at: now }).eq("id", row.id)
  else await admin.from("intake_steps").insert({ lead_id: leadId, step_key: key, state, detail: detail as unknown as Json, error })
}

const clearStep = (admin: Admin, leadId: string, key: string) => admin.from("intake_steps").delete().eq("lead_id", leadId).eq("step_key", key)

function candidate(m: GrowMatter): GrowCandidate {
  return {
    id: m.id,
    name: m.client?.full_name || m.description || `Matter ${m.id}`,
    detail: [m.description && m.description !== m.client?.full_name ? m.description : null, m.type, m.status].filter(Boolean).join(" · "),
    created_at: m.created_at,
  }
}

/** Grow matters opened since a date (Grow can't list a contact's matters directly). */
async function mattersCreatedSince(since: Date): Promise<GrowMatter[]> {
  const out: GrowMatter[] = []
  let pageToken: string | null = null
  for (let i = 0; i < MAX_MATTER_PAGES; i++) {
    const q = new URLSearchParams({ created_since: since.toISOString() })
    if (pageToken) q.set("page_token", pageToken)
    const res = await growFetch<{ data?: GrowMatter[]; meta?: { paging?: { next?: string | null } } }>(`/matters?${q}`)
    out.push(...(res.data ?? []))
    const next = res.meta?.paging?.next
    pageToken = next ? new URL(next).searchParams.get("page_token") : null
    if (!pageToken) break
  }
  return out
}

/** The Grow contacts that are this client: same email or same phone number. */
async function contactIds(lead: GrowLead): Promise<Set<string | number>> {
  const ids = new Set<string | number>()
  const email = lead.email?.trim().toLowerCase() || null
  const phone = digits(lead.phone)
  for (const query of [email, phone.length === 10 ? phone : null]) {
    if (!query) continue
    const res = await growFetch<{ data?: GrowContact[] }>(`/contacts?query=${encodeURIComponent(query)}`)
    for (const c of res.data ?? []) {
      const byEmail = email && (c.emails ?? []).some((e) => e.toLowerCase() === email)
      const byPhone = phone.length === 10 && (c.phone_numbers ?? []).some((p) => digits(p) === phone)
      if (byEmail || byPhone) ids.add(c.id)
    }
  }
  return ids
}

/**
 * The ML Mediation contact in Grow, the client on every mediation consult's
 * matter (lib/mediation.ts): the one Clio Manage knows as that contact, or the
 * only one by that name. Null when Grow has neither: the bot then makes nothing.
 */
export async function mediationGrowContactId(): Promise<string | null> {
  const res = await growFetch<{ data?: { id: string | number; name?: string | null; clio_id?: number | null }[] }>(
    `/contacts?query=${encodeURIComponent(MEDIATION_CLIENT)}`
  )
  const all = res.data ?? []
  const linked = all.find((c) => Number(c.clio_id) === MEDIATION_CLIO_CONTACT_ID)
  if (linked) return String(linked.id)
  const named = all.filter((c) => (c.name ?? "").trim().toLowerCase() === MEDIATION_CLIENT.toLowerCase())
  return named.length === 1 ? String(named[0].id) : null
}

/**
 * The ML Mediation Grow matters this mediation consult could be on: still in
 * intake, made from three days before the booking on (staff make it at the
 * intake call, usually before booking), and not already the noted matter of
 * another booking that's still on. Null when Grow has no ML Mediation contact.
 */
export async function mediationMattersForLead(admin: Admin, lead: Pick<GrowLead, "id" | "created_at">): Promise<GrowMatter[] | null> {
  const contact = await mediationGrowContactId()
  if (!contact) return null
  const since = new Date(new Date(lead.created_at).getTime() - 3 * DAY)
  const open = (await mattersCreatedSince(since)).filter(
    (m) => m.client && String(m.client.id) === contact && (m.status_category ?? "intake").toLowerCase() === "intake"
  )
  if (!open.length) return []
  const { data: noted } = await admin
    .from("intake_steps")
    .select("lead_id, detail")
    .eq("step_key", "grow_note")
    .neq("lead_id", lead.id)
    .in("detail->>matter_id", open.map((m) => String(m.id)))
  const others = Array.from(new Set((noted ?? []).map((n) => n.lead_id)))
  // A canceled booking's matter is free again (the consult may have been rebooked).
  const { data: live } = others.length
    ? await admin.from("intake_leads").select("id").in("id", others).neq("status", "canceled")
    : { data: [] as { id: string }[] }
  const liveIds = new Set((live ?? []).map((l) => l.id))
  const taken = new Set(
    (noted ?? []).filter((n) => liveIds.has(n.lead_id)).map((n) => String((n.detail as { matter_id?: string | number } | null)?.matter_id ?? ""))
  )
  return open.filter((m) => !taken.has(String(m.id)))
}

/** The client's Grow contact (same email or phone), when exactly one fits; null otherwise. */
export async function growContactId(lead: GrowLead): Promise<string | null> {
  const ids = Array.from(await contactIds(lead))
  return ids.length === 1 ? String(ids[0]) : null
}

/**
 * The client's matter for this consult: their one matter still in intake, or,
 * if they have several in intake, the one opened around the booking. Hired
 * matters are offered to staff but never picked on their own (a returning
 * client's new consult usually gets a new matter).
 */
function clientsMatters(lead: GrowLead, matters: GrowMatter[], ids: Set<string | number>) {
  const email = lead.email?.trim().toLowerCase() || null
  const phone = digits(lead.phone)
  return matters.filter(
    (m) =>
      m.client &&
      (ids.has(m.client.id) ||
        (email && m.client.primary_email?.toLowerCase() === email) ||
        (phone.length === 10 && digits(m.client.phone_number) === phone))
  )
}

/**
 * The client's Grow matters made since this booking came in. The bot checks
 * before it creates one, so a second run never makes a second matter (Stacey
 * Castro, 17 Nov 2026: two identical matters, both converted to Manage, because
 * the bot doesn't report which matter it made and the next run looked again).
 */
export async function growMattersSinceBooking(lead: GrowLead): Promise<string[]> {
  const since = new Date(new Date(lead.created_at).getTime() - 60 * 60 * 1000)
  const [matters, ids] = await Promise.all([mattersCreatedSince(since), contactIds(lead)])
  return clientsMatters(lead, matters, ids).map((m) => String(m.id))
}

/** The client's Grow matter that a pasted grow.clio.com link (a ULID) stands for, or null (lib/grow-ids.ts). */
async function growMatterForUlid(lead: GrowLead, ulid: string): Promise<GrowMatter | null> {
  const at = ulidTime(ulid)
  if (at == null || at > Date.now() + DAY) return null
  const [matters, ids] = await Promise.all([mattersCreatedSince(new Date(at - 2 * ULID_MATCH_MS)), contactIds(lead)])
  // A mediation consult's matter is ML Mediation's, not either person's.
  const mine = isMediationLead(lead)
    ? matters.filter((m) => (m.client?.full_name ?? "").trim().toLowerCase() === MEDIATION_CLIENT.toLowerCase())
    : clientsMatters(lead, matters, ids)
  return matchGrowUlid(ulid, matters, mine)
}

function pickMatter(lead: GrowLead, matters: GrowMatter[], ids: Set<string | number>) {
  const mine = clientsMatters(lead, matters, ids)
  const intake = mine.filter((m) => (m.status_category ?? "intake").toLowerCase() === "intake")
  let matter: GrowMatter | null = intake.length === 1 ? intake[0] : null
  if (intake.length > 1) {
    const since = new Date(lead.created_at).getTime() - 3 * DAY
    const recent = intake.filter((m) => new Date(m.created_at).getTime() >= since)
    if (recent.length === 1) matter = recent[0]
  }
  return { matter, candidates: mine.map(candidate), result: (intake.length ? "several" : "hired") as "several" | "hired" }
}

/** Each lead's latest appointment and office address, for the note. */
async function noteContext(admin: Admin, leads: GrowLead[]) {
  const [{ data: appts }, { data: offices }] = await Promise.all([
    admin
      .from("appointments")
      .select("lead_id, canceled, end_time, location, paid:raw->>paid, notes:raw->>notes")
      .in("lead_id", leads.map((l) => l.id))
      .order("datetime", { ascending: false }),
    admin.from("office_addresses").select("office, address"),
  ])
  const address = new Map((offices ?? []).map((o) => [o.office as string, o.address as string]))
  const latest = (leadId: string) => {
    const rows = (appts ?? []).filter((a) => a.lead_id === leadId)
    return rows.find((a) => !a.canceled) ?? rows[0] ?? null
  }
  // A self-scheduled Zoom consult has no link in Acuity: use the attorney's room.
  const where = new Map(
    await Promise.all(leads.map(async (l) => [l.id, (await consultLocation(admin, l, latest(l.id)?.location ?? null)).location] as const))
  )
  return (lead: GrowLead) => {
    const appt = latest(lead.id)
    return {
      appt: appt ? { end_time: appt.end_time, location: where.get(lead.id) ?? appt.location, paid: appt.paid, notes: appt.notes } : null,
      office: lead.office ? address.get(lead.office) ?? OFFICE_ADDRESSES[lead.office] ?? null : null,
    }
  }
}

/**
 * The advocate's own notes on a Grow matter, for the Slack post's Description
 * when Acuity has none (a booking staff made: Reed and Laursen, 8 Dec 2026,
 * went out with an empty Description). Notes titled for the intake call come
 * first; the dashboard's booking notes, LexiDesk's conversation and the lead
 * source's message are left out. Null when there are none yet.
 */
export async function growIntakeNotes(matterId: string): Promise<string | null> {
  const res = await growFetch<{ data?: { subject?: string | null; body?: string | null; created_at?: string }[] }>(`/matters/${matterId}/notes`)
  const text = (s: string | null | undefined) =>
    (s ?? "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  const notOurs = (n: { subject?: string | null; body?: string | null }) =>
    !/^Consultation (booked|rescheduled|canceled)/i.test(n.subject ?? "") &&
    !/Added by the Modern Law dashboard/i.test(n.body ?? "") &&
    !/lexidesk/i.test(n.subject ?? "") &&
    !/^Message from/i.test(n.subject ?? "")
  const notes = (res.data ?? []).filter(notOurs).filter((n) => text(n.body))
  const intake = notes.filter((n) => /intake|call notes|consult notes/i.test(n.subject ?? ""))
  const pick = intake.length ? intake : notes
  if (!pick.length) return null
  return pick
    .sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")))
    .map((n) => text(n.body))
    .join("\n\n")
}

/** Post a note, unless an earlier run already posted one with this subject. */
export async function postNote(matterId: string, note: { subject: string; body: string }): Promise<string | null> {
  try {
    const existing = await growFetch<{ data?: { id: number; subject?: string }[] }>(`/matters/${matterId}/notes`)
    const same = (existing.data ?? []).find((n) => n.subject === note.subject)
    if (same) return String(same.id)
  } catch {
    /* reading the notes is only a duplicate guard */
  }
  const res = await growFetch<{ data?: { id: number } }>(`/matters/${matterId}/notes`, {
    method: "POST",
    body: JSON.stringify({ data: { subject: note.subject.slice(0, 255), body: note.body.slice(0, 65000) } }),
  })
  return res.data?.id != null ? String(res.data.id) : null
}

async function writeNote(
  admin: Admin,
  lead: GrowLead,
  kind: GrowNoteKind,
  matterId: string,
  context: Awaited<ReturnType<typeof noteContext>>,
  extra: Record<string, unknown>
) {
  const { appt, office } = context(lead)
  const noteId = await postNote(matterId, growNote(kind, lead, appt, office))
  const key = kind === "booked" ? "grow_note" : kind === "rescheduled" ? "grow_note_rescheduled" : "grow_note_canceled"
  await setStep(admin, lead.id, key, "done", { action: "auto", matter_id: matterId, note_id: noteId, datetime: lead.consult_datetime, ...extra })
  // Done, so nothing is left for the Recovery page to show.
  await clearStep(admin, lead.id, "grow_note_failed")
  if (kind === "booked") await clearStep(admin, lead.id, "grow_match")
}

/**
 * A reschedule or cancellation note for the matter the booking note is on.
 * When Grow answers 404 the matter was deleted or merged in Grow: the note is
 * recorded as skipped, with the reason and the consult time it was for, so the
 * sync stops trying it. It used to fail again on every sync until the lead was
 * 30 days old (Nov 2026).
 */
async function writeFollowNote(
  admin: Admin,
  lead: GrowLead,
  kind: "rescheduled" | "canceled",
  matterId: string,
  context: Awaited<ReturnType<typeof noteContext>>
) {
  try {
    await writeNote(admin, lead, kind, matterId, context, {})
  } catch (e) {
    if (!(e instanceof Error) || !growMatterGone(e.message)) throw e
    await setStep(admin, lead.id, kind === "rescheduled" ? "grow_note_rescheduled" : "grow_note_canceled", "skipped", {
      action: "auto",
      matter_id: matterId,
      datetime: lead.consult_datetime,
      why: "The Clio Grow matter the booking note is on no longer exists (deleted or merged in Grow).",
    })
    await clearStep(admin, lead.id, "grow_note_failed")
  }
}

/** Bring these leads' Grow notes up to date. Returns the ids of the leads that changed. */
export async function syncGrowNotes(leads: GrowLead[], opts: { matchLimit?: number } = {}): Promise<string[]> {
  const admin = createAdminClient()
  if (!admin || !leads.length || !autoOn() || !(await growStatus()).connected) return []

  const ids = leads.map((l) => l.id)
  const { data: steps } = await admin
    .from("intake_steps")
    .select("lead_id, step_key, state, detail, error, created_at, updated_at")
    .in("lead_id", ids)
    .or("step_key.like.grow_%,step_key.eq.bot_grow")
  const context = await noteContext(admin, leads.filter((l) => growNotesApply(l.created_at)))
  const changed = new Set<string>()
  const toMatch: GrowLead[] = []
  const toMatchMediation: GrowLead[] = []

  for (const lead of leads) {
    if (lead.status === "stopped" || lead.status === "failed" || !growNotesApply(lead.created_at)) continue
    const st = growState((steps ?? []).filter((s) => s.lead_id === lead.id))
    try {
      if (lead.status === "canceled") {
        if (st.noted && !st.canceled) {
          await writeFollowNote(admin, lead, "canceled", st.noted.matterId, context)
          changed.add(lead.id)
        }
        // A canceled consult needs no matter picked any more.
        if (st.match) {
          await clearStep(admin, lead.id, "grow_match")
          changed.add(lead.id)
        }
      } else if (!st.noted) {
        // A mediation consult's matter is under ML Mediation, not either person:
        // matched among ML Mediation's open matters (staff make it at the intake
        // call), or noted when the bot reports the one it made (noteMadeMatter).
        if (isMediationLead(lead)) toMatchMediation.push(lead)
        else if (lead.email || lead.phone) toMatch.push(lead)
      } else if (
        lead.consult_datetime &&
        st.lastDatetime &&
        new Date(lead.consult_datetime).getTime() !== new Date(st.lastDatetime).getTime()
      ) {
        await writeFollowNote(admin, lead, "rescheduled", st.noted.matterId, context)
        changed.add(lead.id)
      }
      // The noted Grow matter was deleted or merged in Grow (Seames, 9 Dec
      // 2026: staff remade it a few minutes later under the right spelling,
      // and the lead kept pointing at the gone one, so the bot and the Slack
      // post never ran). Forget it and match the client's current matter.
      const leadSteps = (steps ?? []).filter((s) => s.lead_id === lead.id)
      const goneSign = leadSteps.some(
        (s) =>
          (s.step_key === "bot_grow" && s.state === "failed" && String(s.error ?? "").includes(`/matters/${st.noted?.matterId} answered 404`)) ||
          ((s.step_key === "grow_note_rescheduled" || s.step_key === "grow_note_canceled") &&
            s.state === "skipped" &&
            String((s.detail as { matter_id?: string } | null)?.matter_id ?? "") === st.noted?.matterId)
      )
      const nameOff = Boolean(st.noted) && !isMediationLead(lead) && nameDiffers(lead.client_first, lead.client_last, st.noted!.clientName)
      if (st.noted && lead.status !== "canceled" && lead.status !== "done" && (goneSign || nameOff)) {
        let gone = false as boolean
        const matter = await growFetch<{ data: GrowMatter }>(`/matters/${st.noted.matterId}`)
          .then((r) => r.data)
          .catch((e) => {
            gone = e instanceof Error && growMatterGone(e.message)
            return null
          })
        if (gone) {
          for (const key of ["grow_note", "grow_note_rescheduled", "grow_note_canceled", "grow_match"]) await clearStep(admin, lead.id, key)
          if ((lead.email || lead.phone) && !isMediationLead(lead)) toMatch.push(lead)
          changed.add(lead.id)
          continue
        }
        // A failed read just waits for the next sync; it isn't a note failure.
        if (!matter || !nameOff) continue
        const now = matter.client?.full_name ?? null
        if (now && now !== st.noted.clientName) {
          const { data: row } = await admin.from("intake_steps").select("id, detail").eq("lead_id", lead.id).eq("step_key", "grow_note").maybeSingle()
          if (row) {
            const detail = { ...((row.detail ?? {}) as Record<string, unknown>), client_name: now, matter_name: candidate(matter).name }
            await admin.from("intake_steps").update({ detail: detail as unknown as Json }).eq("id", row.id)
            changed.add(lead.id)
          }
        }
      }
    } catch (e) {
      await setStep(admin, lead.id, "grow_note_failed", "failed", {}, e instanceof Error ? e.message : "Clio Grow didn't take the note.")
      changed.add(lead.id)
    }
  }

  // Mediation: the one unclaimed ML Mediation matter is this consult's; with
  // several, staff pick on the lead page (Kendra, 18 Dec 2026: staff create the
  // opportunity under ML Mediation themselves).
  for (const lead of toMatchMediation.slice(0, opts.matchLimit ?? MATCH_PER_RUN)) {
    try {
      const open = await mediationMattersForLead(admin, lead)
      if (open === null) continue
      const before = growState((steps ?? []).filter((s) => s.lead_id === lead.id)).match
      if (open.length === 1) {
        await writeNote(admin, lead, "booked", String(open[0].id), context, { matter_name: candidate(open[0]).name, client_name: MEDIATION_CLIENT })
        changed.add(lead.id)
      } else if (open.length > 1) {
        const candidates = open.map(candidate)
        const same = before && before.result === "several" && before.candidates.map((c) => c.id).join() === candidates.map((c) => c.id).join()
        if (!same) {
          await setStep(admin, lead.id, "grow_match", "awaiting_human", { result: "several", candidates })
          changed.add(lead.id)
        }
      } else if (before) {
        await clearStep(admin, lead.id, "grow_match")
        changed.add(lead.id)
      }
    } catch (e) {
      await setStep(admin, lead.id, "grow_note_failed", "failed", {}, e instanceof Error ? e.message : "Clio Grow didn't take the note.")
      changed.add(lead.id)
    }
  }

  const batch = toMatch.slice(0, opts.matchLimit ?? MATCH_PER_RUN)
  if (!batch.length) return Array.from(changed)
  // The consult's matter is opened around the booking (LexiDesk makes it, or staff).
  const since = new Date(Math.min(...batch.map((l) => new Date(l.created_at).getTime())) - 30 * DAY)
  const matters = await mattersCreatedSince(since)
  for (const lead of batch) {
    try {
      const { matter, candidates, result } = pickMatter(lead, matters, await contactIds(lead))
      const before = growState((steps ?? []).filter((s) => s.lead_id === lead.id)).match
      if (matter) {
        await writeNote(admin, lead, "booked", String(matter.id), context, { matter_name: candidate(matter).name, client_name: matter.client?.full_name ?? null })
        changed.add(lead.id)
      } else if (candidates.length) {
        const same = before && before.result === result && before.candidates.map((c) => c.id).join() === candidates.map((c) => c.id).join()
        if (!same) {
          await setStep(admin, lead.id, "grow_match", "awaiting_human", { result, candidates })
          changed.add(lead.id)
        }
      } else if (before) {
        await clearStep(admin, lead.id, "grow_match")
        changed.add(lead.id)
      }
    } catch (e) {
      await setStep(admin, lead.id, "grow_note_failed", "failed", {}, e instanceof Error ? e.message : "Clio Grow didn't take the note.")
      changed.add(lead.id)
    }
  }
  return Array.from(changed)
}

/**
 * The Grow matter the bot just made for a mediation consult: add the booking
 * note to it, which is how the lead knows its matter from then on. Nothing
 * when the lead already has its matter noted.
 */
export async function noteMadeMatter(leadId: string, matterId: string): Promise<boolean> {
  const admin = createAdminClient()
  if (!admin || !matterId) return false
  const { data } = await admin.from("intake_leads").select(GROW_LEAD_COLUMNS).eq("id", leadId).maybeSingle()
  const lead = data as unknown as GrowLead | null
  if (!lead || !isMediationLead(lead)) return false
  const { data: steps } = await admin.from("intake_steps").select("step_key, state, detail, error, created_at, updated_at").eq("lead_id", leadId).like("step_key", "grow_%")
  if (growState((steps ?? []) as unknown as Parameters<typeof growState>[0]).noted) return false
  try {
    const context = await noteContext(admin, [lead])
    await writeNote(admin, lead, "booked", matterId, context, { matter_name: MEDIATION_CLIENT, client_name: MEDIATION_CLIENT, made_by_bot: true })
  } catch (e) {
    // The note didn't go on, but the lead still has to know its matter.
    await setStep(admin, leadId, "grow_note", "done", { action: "auto", matter_id: matterId, note_id: null, datetime: lead.consult_datetime, client_name: MEDIATION_CLIENT, made_by_bot: true })
    await setStep(admin, leadId, "grow_note_failed", "failed", {}, e instanceof Error ? e.message : "Clio Grow didn't take the note.")
  }
  return true
}

/** One lead: when its booking comes in, or its page opens. */
export async function syncGrowForLead(leadId: string): Promise<string[]> {
  const admin = createAdminClient()
  if (!admin) return []
  const { data } = await admin.from("intake_leads").select(GROW_LEAD_COLUMNS).eq("id", leadId).maybeSingle()
  return data ? syncGrowNotes([data as unknown as GrowLead], { matchLimit: 1 }) : []
}

/** The last 30 days of leads (none from before Grow was connected), for the open-leads sync. */
export async function syncOpenLeadsFromGrow() {
  const admin = createAdminClient()
  if (!admin) return { checked: 0, changed: 0 }
  const { data } = await admin
    .from("intake_leads")
    .select(GROW_LEAD_COLUMNS)
    .not("status", "in", "(stopped,failed)")
    .gte("created_at", new Date(Math.max(Date.now() - 30 * DAY, Date.parse(GROW_NOTES_FROM))).toISOString())
    .order("created_at", { ascending: false })
  const leads = (data ?? []) as unknown as GrowLead[]
  return { checked: leads.length, changed: (await syncGrowNotes(leads)).length }
}

/**
 * From the lead page: put the booking note on the matter staff chose (one of
 * the candidates, or a Grow matter link they pasted).
 */
export async function addGrowNoteTo(leadId: string, matterRef: string, by: string): Promise<{ ok: boolean; message: string }> {
  const admin = createAdminClient()
  if (!admin) return { ok: false, message: "The server isn't set up for this (service key missing)." }
  if (!(await growStatus()).connected) return { ok: false, message: "Clio Grow isn't connected yet (Intake Settings)." }
  // A Grow link (grow.clio.com/matters/<id>) or the bare id. Grow's API takes
  // the matter's number; a link copied from the browser carries a ULID, which
  // is first matched to the client's matter (lib/grow-ids.ts).
  const ref = matterRef.trim()
  const given = ref.match(/\/matters\/([0-9A-Za-z]+)/)?.[1] ?? ref.match(/^[0-9A-Za-z]+$/)?.[0]
  if (!given || !(isGrowNumber(given) || isGrowUlid(given))) return { ok: false, message: "Paste the Clio Grow matter link." }

  const { data } = await admin.from("intake_leads").select(GROW_LEAD_COLUMNS).eq("id", leadId).maybeSingle()
  if (!data) return { ok: false, message: "Lead not found." }
  const lead = data as unknown as GrowLead
  const { data: done } = await admin.from("intake_steps").select("id").eq("lead_id", leadId).eq("step_key", "grow_note").maybeSingle()
  if (done) return { ok: true, message: "The booking note is already in Clio Grow." }

  try {
    let matterId = given
    if (!isGrowNumber(given)) {
      const found = await growMatterForUlid(lead, given)
      // Staff's link, not a Grow failure: nothing goes to Intake Recovery.
      if (!found)
        return {
          ok: false,
          message:
            "Couldn't match that Clio Grow link to one of this client's Grow matters (Grow's API doesn't take the id in the link). Pick the matter from the list on this step, if one is shown.",
        }
      matterId = String(found.id)
    }
    const { data: matter } = await growFetch<{ data: GrowMatter }>(`/matters/${matterId}`)
    const context = await noteContext(admin, [lead])
    const { appt, office } = context(lead)
    const noteId = await postNote(matterId, growNote("booked", lead, appt, office))
    await setStep(admin, leadId, "grow_note", "done", {
      action: "added",
      by,
      matter_id: matterId,
      note_id: noteId,
      datetime: lead.consult_datetime,
      matter_name: candidate(matter).name,
      client_name: matter.client?.full_name ?? null,
    })
    await clearStep(admin, leadId, "grow_match")
    await clearStep(admin, leadId, "grow_note_failed")
    return { ok: true, message: `Booking note added to ${candidate(matter).name} in Clio Grow.` }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Clio Grow didn't take the note."
    await setStep(admin, leadId, "grow_note_failed", "failed", { by }, msg)
    return { ok: false, message: msg.includes("(404)") ? "No Clio Grow matter has that link." : msg }
  }
}
