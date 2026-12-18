import "server-only"

import { clioFetch, clioStatus } from "@/lib/clio"
import { contactMatters, findClioContact, matterTaskNames, matterWithClient, sameClientContacts, splitName, type ClioMatter } from "@/lib/clio-intake"
import { FOLLOW_UPS } from "@/lib/follow-ups"
import { growFetch, growStatus } from "@/lib/grow"
import { nameDiffers, sameClientSpelling } from "@/lib/grow-note"
import { isMediationLead, MEDIATION_CLIO_CONTACT_ID } from "@/lib/mediation"
import { createAdminClient } from "@/lib/supabase/admin"
import { clearFailure, logStep } from "@/lib/intake-step-log"
import type { IntakeLead } from "@/types/database"

// Staff still do parts of the intake straight in Clio. This brings that work
// back to the dashboard: it READS Clio and only writes our own tables, so the
// lead's progress is right whether the work was done here or in Clio.
// Clio Texting has no API, so a text sent from Clio can't be seen here.
// Found: the contact, the matter, the client portal and the follow-up tasks.

const EARLY: IntakeLead["status"][] = ["received", "enriched", "conflict_pending", "conflict_clear"]
const DAY = 24 * 60 * 60 * 1000

type Lead = Pick<
  IntakeLead,
  "id" | "client_first" | "client_last" | "email" | "phone" | "status" | "created_at" | "clio_client_contact_id" | "clio_matter_id" | "clio_portal_id"
>

type Conversation = { id: number; memberships?: { member?: { id: number; type: string } | null }[] | null }

type Admin = NonNullable<ReturnType<typeof createAdminClient>>

/**
 * The Manage matter the lead's Grow matter was converted to. Grow keeps its id
 * (clio_id), so this doesn't depend on how the name is spelled: Rosann
 * Enriquez, Andy Hakiel and Javier Pastor Jr (Dec 2026) were converted but
 * never linked, because the booking spelled them another way. The lead takes
 * Clio's spelling. A matter under someone else (a relative sharing the email or
 * phone) is left for staff. Returns the ids it linked, or null.
 */
export async function linkFromGrowMatter(admin: Admin, leadId: string): Promise<{ matterId: string; contactId: string } | null> {
  const { data: lead } = await admin
    .from("intake_leads")
    .select("id, client_first, client_last, status, created_at, clio_client_contact_id, clio_matter_id, raw_payload")
    .eq("id", leadId)
    .maybeSingle()
  if (!lead || lead.clio_matter_id) return null
  const mediation = isMediationLead(lead)
  const { data: note } = await admin
    .from("intake_steps")
    .select("detail")
    .eq("lead_id", leadId)
    .eq("step_key", "grow_note")
    .eq("state", "done")
    .maybeSingle()
  const growId = (note?.detail as { matter_id?: string | number } | null)?.matter_id
  if (growId == null || !(await growStatus()).connected) return null
  const { data: grow } = await growFetch<{ data: { clio_id?: string | number | null } }>(`/matters/${growId}`)
  if (!grow?.clio_id) return null

  const matter = await matterWithClient(String(grow.clio_id))
  const client = matter?.client
  if (!matter || !client || matter.status === "Closed") return null
  // One from well before the booking is a returning client's earlier case: staff decide.
  if (new Date(matter.created_at).getTime() < new Date(lead.created_at).getTime() - 3 * DAY) return null
  // A mediation consult's matter is ML Mediation's (lib/mediation.ts): that is
  // the client to find, and the lead keeps both people's names.
  if (mediation && client.id !== MEDIATION_CLIO_CONTACT_ID) return null
  const differs = !mediation && nameDiffers(lead.client_first, lead.client_last, client.name)
  if (differs && !sameClientSpelling(lead.client_first, lead.client_last, client.name)) return null

  const split = splitName(client.name)
  const name = client.first_name || client.last_name
    ? { first: client.first_name ?? "", last: client.last_name ?? "" }
    : { first: split.first_name, last: split.last_name }
  const matterId = String(matter.id)
  const contactId = String(client.id)
  // Only while nothing has linked the lead in the meantime (staff, another sync).
  const { data: linked } = await admin
    .from("intake_leads")
    .update({
      clio_matter_id: matterId,
      clio_client_contact_id: contactId,
      ...(differs ? { client_first: name.first || null, client_last: name.last || null } : {}),
      ...(EARLY.includes(lead.status) ? { status: "matter_created" as const } : {}),
    })
    .eq("id", leadId)
    .is("clio_matter_id", null)
    .select("id")
  if (!linked?.length) return null

  const log = (step_key: string, detail: Record<string, unknown>) =>
    logStep(admin, { lead_id: leadId, step_key, state: "done", detail: { action: "detected", from_grow: true, ...detail } })
  if (differs)
    // Also keeps Clio's spelling when Acuity sends the booking again (lib/acuity.ts).
    await log("client_changed", {
      from: [lead.client_first, lead.client_last].filter(Boolean).join(" "),
      to: [name.first, name.last].filter(Boolean).join(" "),
      contact_id: client.id,
      matter_id: matter.id,
      display: matter.display_number,
      by: "Automatic",
    })
  if (contactId !== lead.clio_client_contact_id) await log("clio_contact", { contact_id: client.id })
  await log("clio_matter", { matter_id: matter.id, display: matter.display_number })
  await clearFailure(admin, leadId, "clio_create")
  return { matterId, contactId }
}

/** What changed for one lead, for the caller to report. */
export async function syncLeadFromClio(lead: Lead): Promise<string[]> {
  const admin = createAdminClient()
  if (!admin) return []
  const changes: string[] = []
  // Replaces a failed attempt of the same step (e.g. tasks that failed from the
  // dashboard and were then made by hand).
  const log = (step_key: string, detail: Record<string, unknown>) =>
    logStep(admin, { lead_id: lead.id, step_key, state: "done", detail: { action: "detected", ...detail } })

  let contactId = lead.clio_client_contact_id
  let matterId = lead.clio_matter_id
  // A mediation consult is linked only through its Grow matter: the client is
  // ML Mediation, so neither person's contact or matters are looked for, and
  // there is no portal to find.
  const { data: payload } = await admin.from("intake_leads").select("raw_payload").eq("id", lead.id).maybeSingle()
  const mediation = isMediationLead(payload)
  // The matter Grow converted to comes first; the search by name below is for
  // matters made straight in Clio. Grow not answering leaves it to the search.
  if (!matterId) {
    const linked = await linkFromGrowMatter(admin, lead.id).catch(() => null)
    if (linked) {
      matterId = linked.matterId
      contactId = linked.contactId
      changes.push("matter")
    }
  }
  if (!contactId && !mediation) {
    const { contact } = await findClioContact(lead)
    if (contact) {
      contactId = String(contact.id)
      await admin.from("intake_leads").update({ clio_client_contact_id: contactId }).eq("id", lead.id)
      await log("clio_contact", { contact_id: contact.id })
      changes.push("contact")
    }
  }

  if (!matterId && contactId && !mediation) {
    // The consult's matter is one opened for this person around or after the
    // booking. Only link when exactly one fits; otherwise staff pick it with the
    // Link button on the lead page, which shows every matter.
    const since = new Date(lead.created_at).getTime() - 3 * DAY
    const fitting = (list: ClioMatter[]) => list.filter((m) => new Date(m.created_at).getTime() >= since && m.status !== "Closed")
    let fits = fitting(await contactMatters(Number(contactId)))
    // None under the contact we have: converting in Grow may have made a second
    // contact for the same person, with the matter under it. Then the matter's
    // contact becomes the lead's (the portal goes to the matter's client).
    let matterContact = contactId
    if (!fits.length) {
      const all: { contact: string; matter: ClioMatter }[] = []
      for (const c of await sameClientContacts(lead, contactId))
        for (const m of fitting(await contactMatters(c.id))) all.push({ contact: String(c.id), matter: m })
      if (all.length === 1) {
        fits = [all[0].matter]
        matterContact = all[0].contact
      }
    }
    if (fits.length === 1) {
      matterId = String(fits[0].id)
      const moved = matterContact !== contactId
      contactId = matterContact
      await admin
        .from("intake_leads")
        .update({
          clio_matter_id: matterId,
          ...(moved ? { clio_client_contact_id: contactId } : {}),
          ...(EARLY.includes(lead.status) ? { status: "matter_created" as const } : {}),
        })
        .eq("id", lead.id)
      if (moved) await log("clio_contact", { contact_id: Number(contactId), duplicate: true })
      await log("clio_matter", { matter_id: fits[0].id, display: fits[0].display_number })
      // Staff made it in Clio themselves, so a failed automatic create is settled.
      await clearFailure(admin, lead.id, "clio_create")
      changes.push("matter")
    }
  }

  if (matterId && contactId && !lead.clio_portal_id && !mediation) {
    const fields = encodeURIComponent("id,memberships{member}")
    const res = await clioFetch<{ data: Conversation[] }>(
      `/api/v4/conversations?for_user=true&matter_id=${matterId}&fields=${fields}&limit=50`
    )
    // A portal is a conversation on the matter with the client in it.
    const portal = res.data.find((c) =>
      (c.memberships ?? []).some((m) => m.member && m.member.type !== "User" && String(m.member.id) === contactId)
    )
    if (portal) {
      await admin.from("intake_leads").update({ clio_portal_id: String(portal.id) }).eq("id", lead.id)
      const { data: marked } = await admin
        .from("intake_steps")
        .select("id")
        .eq("lead_id", lead.id)
        .eq("step_key", "clio_portal_sent")
        .eq("state", "done")
        .limit(1)
      if (!marked?.length) await log("clio_portal_sent", { conversation_id: portal.id })
      await clearFailure(admin, lead.id, "clio_portal")
      changes.push("portal")
    }
  }

  if (matterId) {
    const { data: logged } = await admin
      .from("intake_steps")
      .select("id")
      .eq("lead_id", lead.id)
      .eq("step_key", "clio_tasks")
      .eq("state", "done")
      .limit(1)
    if (!logged?.length) {
      const names = await matterTaskNames(matterId)
      if (FOLLOW_UPS.every((t) => names.has(t.name.toLowerCase()))) {
        await log("clio_tasks", {})
        changes.push("tasks")
      }
    }
  }

  return changes
}

/**
 * Sync the open leads that still have something Clio could fill in: those
 * without a matter first (up to four Clio reads each), then those waiting on
 * a portal (two reads each). Capped so a run stays inside Clio's rate limit;
 * newest first, since that is where staff are working.
 */
export async function syncOpenLeadsFromClio() {
  const admin = createAdminClient()
  if (!admin || !(await clioStatus()).connected) return { checked: 0, changed: 0 }
  const open = () =>
    admin
      .from("intake_leads")
      .select("id, client_first, client_last, email, phone, status, created_at, clio_client_contact_id, clio_matter_id, clio_portal_id")
      // Only leads still being worked: signed-off leads and past consults were
      // read again on every sync (the same old leads never get a portal id),
      // which spent Clio's 50 a minute and starved the bot (7 Dec 2026).
      .not("status", "in", "(canceled,stopped,failed,done)")
      .gte("created_at", new Date(Date.now() - 30 * DAY).toISOString())
      .gte("consult_datetime", new Date(Date.now() - DAY).toISOString())
      .order("created_at", { ascending: false })
  const [{ data: noMatter }, { data: noPortal }] = await Promise.all([
    open().is("clio_matter_id", null).limit(6),
    open().not("clio_matter_id", "is", null).is("clio_portal_id", null).limit(6),
  ])
  const leads = [...(noMatter ?? []), ...(noPortal ?? [])]

  let changed = 0
  for (const lead of leads) {
    try {
      if ((await syncLeadFromClio(lead)).length) changed++
    } catch {
      // One lead failing to read (a Clio hiccup) shouldn't stop the rest.
    }
  }
  return { checked: leads.length, changed }
}
