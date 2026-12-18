import "server-only"

import { clioFetch, clioStatus } from "@/lib/clio"
import { nameDiffers } from "@/lib/grow-note"
import { isMediationLead, mediationParties, MEDIATION_PARTY_ROLES, MEDIATION_PRACTICE_AREA, type MediationParty } from "@/lib/mediation"
import type { IntakeLead } from "@/types/database"

// Read-only Clio lookups for one intake lead, plus a dry-run preview of what the
// automation would create. Nothing here writes to Clio.

export const CLIO_APP = "https://app.clio.com/nc/#"

export type ClioContact = {
  id: number
  name: string
  type?: string
  is_client?: boolean
  created_at?: string
  primary_email_address?: string | null
  primary_phone_number?: string | null
}
export type ClioMatter = {
  id: number
  display_number: string
  description: string | null
  status: string
  open_date: string | null
  created_at: string
  practice_area?: { name?: string } | null
}

const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "").slice(-10)

/**
 * Find the lead's person in Clio. Email first (exact match on the primary
 * email), then phone (last 10 digits). LexiDesk often creates this contact
 * before we ever see the lead, so this is the duplicate guard.
 *
 * A contact only counts as the client under the client's own name. A parent
 * or spouse who booked with their own email or phone comes back as `other`,
 * so nothing is linked to or made under their contact (a matter was once
 * opened under the booker's name that way); callers leave it to staff.
 */
export async function findClioContact(lead: Pick<IntakeLead, "email" | "phone" | "client_first" | "client_last">) {
  const fields = "id,name,type,is_client,created_at,primary_email_address,primary_phone_number"
  const search = async (q: string) =>
    (await clioFetch<{ data: ClioContact[] }>(
      `/api/v4/contacts?query=${encodeURIComponent(q)}&fields=${fields}&limit=10`
    )).data
  const theClient = (c: ClioContact) => !nameDiffers(lead.client_first, lead.client_last, c.name)
  let other: { contact: ClioContact; by: "email" | "phone" } | null = null

  if (lead.email) {
    const email = lead.email.trim().toLowerCase()
    const hits = (await search(email)).filter((c) => c.primary_email_address?.trim().toLowerCase() === email)
    const hit = hits.find(theClient)
    if (hit) return { contact: hit, matchedBy: "email" as const, other: null }
    if (hits[0]) other = { contact: hits[0], by: "email" }
  }
  const phone = digits(lead.phone)
  if (phone.length === 10) {
    const hits = (await search(phone)).filter((c) => digits(c.primary_phone_number) === phone)
    const hit = hits.find(theClient)
    if (hit) return { contact: hit, matchedBy: "phone" as const, other: null }
    if (hits[0] && !other) other = { contact: hits[0], by: "phone" }
  }
  return { contact: null, matchedBy: null, other }
}

const CONTACT_FIELDS = "id,name,type,is_client,created_at,primary_email_address,primary_phone_number"

/** One Clio contact by id. */
export async function clioContact(id: string | number) {
  return (await clioFetch<{ data: ClioContact }>(`/api/v4/contacts/${id}?fields=${CONTACT_FIELDS}`)).data
}

/**
 * A Clio Manage matter and its client, from a matter link or id. For a booking
 * made by someone else (a son booking for his mother): the matter Clio has is
 * under the real client.
 */
export async function matterWithClient(ref: string) {
  const id = ref.match(/matters\/(\d+)/)?.[1] ?? ref.trim().match(/^\d+$/)?.[0]
  if (!id) return null
  const fields = "id,display_number,status,created_at,client{id,name,first_name,last_name,primary_email_address,primary_phone_number}"
  const m = (
    await clioFetch<{
      data: {
        id: number
        display_number: string
        status: string
        created_at: string
        client?: { id: number; name: string; first_name?: string | null; last_name?: string | null; primary_email_address?: string | null; primary_phone_number?: string | null } | null
      }
    }>(`/api/v4/matters/${id}?fields=${encodeURIComponent(fields)}`)
  ).data
  return m
}

/**
 * Other Clio contacts for the same person: the client's own name and the same
 * email or phone. Converting in Clio Grow can make a new contact for someone
 * who already had one, so the consult's matter ends up under the new contact
 * (Steven Hitt, 16 Nov 2026). At most two, to stay inside Clio's rate limit.
 */
export async function sameClientContacts(
  lead: Pick<IntakeLead, "email" | "phone" | "client_first" | "client_last" | "created_at">,
  exceptId: string | number
): Promise<ClioContact[]> {
  const search = async (q: string) =>
    (await clioFetch<{ data: ClioContact[] }>(`/api/v4/contacts?query=${encodeURIComponent(q)}&fields=${CONTACT_FIELDS}&limit=10`)).data
  const found = new Map<number, ClioContact>()
  const keep = (c: ClioContact) =>
    String(c.id) !== String(exceptId) && c.type !== "Company" && !nameDiffers(lead.client_first, lead.client_last, c.name)
  const email = lead.email?.trim().toLowerCase()
  if (email)
    for (const c of await search(email))
      if (c.primary_email_address?.trim().toLowerCase() === email && keep(c)) found.set(c.id, c)
  const phone = digits(lead.phone)
  if (phone.length === 10)
    for (const c of await search(phone)) if (digits(c.primary_phone_number) === phone && keep(c)) found.set(c.id, c)
  // Staff sometimes open the matter straight in Clio Manage under a new contact
  // with only the name (Landauer, 19 Nov 2026): the same name, made since the
  // booking. Older same-name contacts are other people and stay out.
  const name = [lead.client_first, lead.client_last].filter(Boolean).join(" ").trim()
  const since = new Date(lead.created_at).getTime() - 24 * 60 * 60 * 1000
  if (name)
    for (const c of await search(name))
      if (keep(c) && c.created_at && new Date(c.created_at).getTime() >= since) found.set(c.id, c)
  return Array.from(found.values()).slice(0, 3)
}

export async function contactMatters(contactId: number) {
  const fields = "id,display_number,description,status,open_date,created_at,practice_area{name}"
  return (
    await clioFetch<{ data: ClioMatter[] }>(
      `/api/v4/matters?client_id=${contactId}&fields=${encodeURIComponent(fields)}&order=${encodeURIComponent("created_at(desc)")}&limit=10`
    )
  ).data
}

/**
 * Acuity "Type of matter?" → Clio practice area. Confirmed by the firm on
 * 2026-09-29 (Termination was added to Clio for this). Keys are lower-case and
 * include Acuity's stored typo "Terminatino".
 */
const PRACTICE_AREAS: Record<string, string> = {
  "divorce w/ children": "Divorce with Children",
  "divorce w/o children": "Divorce without Children",
  enforcement: "Enforcement",
  establishment: "Establishment",
  juvenile: "Juvenile",
  modification: "Modification",
  "orders of protection": "Orders of Protection",
  "pre/post nups": "Pre & Post Nup",
  termination: "Termination",
  terminatino: "Termination",
  "third party rights": "Third Party Rights",
  "trust & estates": "Trusts & Estates",
  other: "Other",
}

/** The Clio practice area name for a lead's matter type, or null when unknown. */
export function practiceAreaName(matterType: string | null | undefined) {
  const t = matterType?.trim()
  if (!t) return null
  return PRACTICE_AREAS[t.toLowerCase()] ?? null
}

/** The matter title the intake checklist uses: "IC with Hillary Ryan". */
export function matterDescription(lead: Pick<IntakeLead, "consult_type" | "consulting_attorney">) {
  const kind = lead.consult_type ?? "IC"
  return lead.consulting_attorney ? `${kind} with ${lead.consulting_attorney}` : kind
}

export type ClioLookup =
  | { state: "not_connected" }
  | { state: "error"; message: string }
  | {
      state: "ok"
      contact: ClioContact | null
      matchedBy: "email" | "phone" | "staff" | null
      matters: ClioMatter[]
      /** A matter opened for this person recently: likely already made by staff. */
      recentMatter: ClioMatter | null
    }

export async function lookupLeadInClio(lead: IntakeLead): Promise<ClioLookup> {
  const status = await clioStatus()
  if (!status.connected) return { state: "not_connected" }
  try {
    // The contact already linked to the lead (by the sync or Wrong client?) stays; else search by email and phone.
    const saved = lead.clio_client_contact_id ? await clioContact(lead.clio_client_contact_id).catch(() => null) : null
    // A mediation consult is linked only through its ML Mediation matter from Grow: no search by either person.
    if (!saved && isMediationLead(lead)) return { state: "ok", contact: null, matchedBy: null, matters: [], recentMatter: null }
    const { contact, matchedBy } = saved ? { contact: saved, matchedBy: "staff" as const } : await findClioContact(lead)
    const matters = contact ? await contactMatters(contact.id) : []
    const since = Date.now() - 21 * 24 * 60 * 60 * 1000
    const recentMatter = matters.find((m) => new Date(m.created_at).getTime() >= since) ?? null
    return { state: "ok", contact, matchedBy, matters, recentMatter }
  } catch (e) {
    return { state: "error", message: e instanceof Error ? e.message : "Clio lookup failed" }
  }
}

// ── Writing to Clio ─────────────────────────────────────────────────────────
// Everything below creates records in the firm's live Clio. Opening the
// contact and matter only runs from the automatic intake when CLIO_AUTO_MATTER
// is on (lib/auto-intake.ts; the lead page's button is gone), and it is idempotent:
// a lead that already has clio_matter_id is never created twice, and a matter
// staff made recently for the same client is reused instead of duplicated.
// fillConvertedMatter only fills empty fields on a matter Grow pushed.

type ClioCustomField = {
  id: number
  name: string
  field_type: string
  picklist_options?: { id: number; option: string; deleted_at?: string | null }[]
}

async function matterCustomField(name: string): Promise<ClioCustomField | null> {
  const fields = "id,name,field_type,picklist_options{id,option,deleted_at}"
  const res = await clioFetch<{ data: ClioCustomField[] }>(
    `/api/v4/custom_fields?parent_type=Matter&query=${encodeURIComponent(name)}&fields=${encodeURIComponent(fields)}&limit=50`
  )
  const want = name.trim().toLowerCase()
  return res.data.find((f) => f.name.trim().toLowerCase() === want) ?? null
}

const nameWords = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]+/g, " ").trim().split(" ").filter(Boolean)

/**
 * The enabled Clio user with this name. Exact match first; then a user whose
 * every name word is in it, because Acuity sometimes carries an extra surname
 * ("Eilen Castellano Tatis" is Clio's "Eilen Castellano") or an accent Clio
 * doesn't ("Peláez"). A loose match counts only when exactly one user fits.
 */
// Clio allows 50 requests a minute, and one lead's portal and tasks look up
// the same users several times: keep the list for a few minutes.
let usersCache: { at: number; users: { id: number; name: string; enabled?: boolean }[] } | null = null
const USERS_TTL = 10 * 60 * 1000

async function clioUser(name: string | null | undefined): Promise<{ id: number; name: string } | null> {
  if (!name?.trim()) return null
  if (!usersCache || Date.now() - usersCache.at > USERS_TTL) {
    const res = await clioFetch<{ data: { id: number; name: string; enabled?: boolean }[] }>(
      `/api/v4/users?fields=id,name,enabled&limit=200`
    )
    usersCache = { at: Date.now(), users: res.data }
  }
  const users = usersCache.users.filter((u) => u.enabled !== false)
  const want = nameWords(name)
  const exact = users.find((u) => nameWords(u.name).join(" ") === want.join(" "))
  if (exact) return exact
  const loose = users.filter((u) => {
    const w = nameWords(u.name)
    return w.length >= 2 && w.every((t) => want.includes(t))
  })
  return loose.length === 1 ? loose[0] : null
}

async function clioUserId(name: string | null | undefined): Promise<number | null> {
  return (await clioUser(name))?.id ?? null
}

export function splitName(full: string) {
  const parts = full.trim().split(/\s+/)
  if (parts.length === 1) return { first_name: parts[0], last_name: "" }
  return { first_name: parts.slice(0, -1).join(" "), last_name: parts[parts.length - 1] }
}

/** Acuity's answer when there is no opposing party; the checklist writes "N/A". */
const NO_OPPOSING = /^(n\/?a|no|none|unknown|-+)$/i

/** One person's full name: two words or more, not a list ("X, and Y") and not "N/A". */
export const onePerson = (name: string) => !NO_OPPOSING.test(name) && name.split(/\s+/).length >= 2 && !/,|\band\b|&/i.test(name)

/** The opposing party's Clio contact: the person with exactly this name, or a new one. */
async function opposingPartyContact(name: string): Promise<number> {
  const found = await clioFetch<{ data: { id: number; name: string; type: string }[] }>(
    `/api/v4/contacts?query=${encodeURIComponent(name)}&type=Person&fields=id,name,type&limit=10`
  )
  const exact = found.data.find((c) => c.name.trim().toLowerCase() === name.trim().toLowerCase())
  if (exact) return exact.id
  const made = await clioFetch<{ data: { id: number } }>("/api/v4/contacts?fields=id", {
    method: "POST",
    body: JSON.stringify({ data: { type: "Person", ...splitName(name) } }),
  })
  return made.data.id
}

/**
 * One person on a mediation consult: their Clio contact (same email, else
 * exactly this name with no other email), or a new one with their email and
 * phone. An existing contact is never changed.
 */
async function partyContact(p: MediationParty): Promise<number> {
  type Found = { id: number; name: string; primary_email_address?: string | null }
  const look = (q: string) =>
    clioFetch<{ data: Found[] }>(`/api/v4/contacts?query=${encodeURIComponent(q)}&type=Person&fields=id,name,primary_email_address&limit=10`).then((r) => r.data)
  const email = p.email?.trim().toLowerCase() || null
  if (email) {
    const byEmail = (await look(email)).find((c) => c.primary_email_address?.trim().toLowerCase() === email)
    if (byEmail) return byEmail.id
  }
  const sameName = (await look(p.name)).filter((c) => c.name.trim().toLowerCase() === p.name.toLowerCase())
  const fits = sameName.filter((c) => !email || !c.primary_email_address)
  if (fits.length === 1) return fits[0].id
  const made = await clioFetch<{ data: { id: number } }>("/api/v4/contacts?fields=id", {
    method: "POST",
    body: JSON.stringify({
      data: {
        type: "Person",
        first_name: p.first,
        last_name: p.last,
        ...(p.email ? { email_addresses: [{ name: "Home", address: p.email, default_email: true }] } : {}),
        ...(p.phone ? { phone_numbers: [{ name: "Mobile", number: p.phone, default_number: true }] } : {}),
      },
    }),
  })
  return made.data.id
}

export type ClioPlan = {
  contact: { reuseId: number; name: string } | { create: Record<string, unknown>; name: string }
  matter:
    | { reuseId: number; display: string }
    | { create: Record<string, unknown>; description: string }
  opposingParty: string
  notes: string[]
}

/** Resolve everything needed (read-only). Used for the preview and the write. */
export async function planClioCreate(lead: IntakeLead): Promise<ClioPlan> {
  const notes: string[] = []
  const { contact, other } = await findClioContact(lead)
  if (!contact && other) {
    throw new Error(
      `Clio has "${other.contact.name}" on this ${other.by}, not ${[lead.client_first, lead.client_last].filter(Boolean).join(" ")}. ` +
        "Find or make the client's own contact and matter in Clio; the dashboard picks them up."
    )
  }
  const matters = contact ? await contactMatters(contact.id) : []
  const since = Date.now() - 21 * 24 * 60 * 60 * 1000
  const recent = matters.find((m) => new Date(m.created_at).getTime() >= since) ?? null
  const fullName = [lead.client_first, lead.client_last].filter(Boolean).join(" ") || "Unknown"

  const plan: ClioPlan = {
    contact: contact
      ? { reuseId: contact.id, name: contact.name }
      : {
          name: fullName,
          create: {
            type: "Person",
            first_name: lead.client_first ?? fullName,
            last_name: lead.client_last ?? "",
            ...(lead.email ? { email_addresses: [{ name: "Home", address: lead.email, default_email: true }] } : {}),
            ...(lead.phone ? { phone_numbers: [{ name: "Mobile", number: lead.phone, default_number: true }] } : {}),
          },
        },
    matter: { description: matterDescription(lead), create: {} },
    // Opposing Party Name is the one required matter field; the checklist
    // uses "N/A" when there isn't one (e.g. Trusts & Estates).
    opposingParty: lead.opposing_party_name?.trim() || "N/A",
    notes,
  }

  if (recent) {
    plan.matter = { reuseId: recent.id, display: recent.display_number }
    return plan
  }

  const opField = await matterCustomField("Opposing Party Name")
  if (!opField) throw new Error('Clio custom field "Opposing Party Name" not found')
  const customFieldValues: Record<string, unknown>[] = [
    { custom_field: { id: opField.id }, value: plan.opposingParty },
  ]

  if (lead.county) {
    const countyField = await matterCustomField("What County is your case in?")
    const opt = countyField?.picklist_options?.find(
      (o) => !o.deleted_at && o.option.trim().toLowerCase() === lead.county!.trim().toLowerCase()
    )
    if (countyField && opt) customFieldValues.push({ custom_field: { id: countyField.id }, value: opt.id })
    else notes.push(`County "${lead.county}" not matched in Clio, left blank`)
  }

  const originating = await clioUserId(lead.consulting_attorney)
  if (lead.consulting_attorney && !originating)
    notes.push(`No Clio user named "${lead.consulting_attorney}", originating attorney left blank`)

  // A matter type that isn't in the mapping may already be a Clio name
  // (typed on a manual lead), so that is tried as-is.
  const areaName = practiceAreaName(lead.matter_type) ?? lead.matter_type?.trim()
  let practiceArea: number | null = null
  if (areaName) {
    const areas = await clioFetch<{ data: { id: number; name: string }[] }>(
      "/api/v4/practice_areas?fields=id,name&limit=200"
    )
    practiceArea = areas.data.find((a) => a.name.trim().toLowerCase() === areaName.toLowerCase())?.id ?? null
    if (!practiceArea) notes.push(`No Clio practice area for "${lead.matter_type}", left blank`)
  }

  plan.matter = {
    description: matterDescription(lead),
    create: {
      description: matterDescription(lead),
      status: "Pending",
      ...(originating ? { originating_attorney: { id: originating } } : {}),
      ...(practiceArea ? { practice_area: { id: practiceArea } } : {}),
      custom_field_values: customFieldValues,
    },
  }
  return plan
}

// The firm's standing rule: these never go on a client portal, whatever the
// matter or Grow's "Assigned to" says.
const NEVER_ON_PORTAL = ["billing department", "caitlin lindahl"]

/**
 * Open the client portal on a matter: one Clio for Clients conversation with
 * the client, the advocate and the consulting attorney, starting with the
 * firm's welcome message. Clio emails the client their invite. The attorney is
 * required (the checklist insists on it); a missing advocate is left off and
 * reported, as the checklist allows.
 */
export async function sendClioPortalInvite(x: {
  matterId: string
  contactId: string
  advocate: string | null
  attorney: string | null
  subject: string
  body: string
}) {
  const notes: string[] = []
  const attorney = await clioUser(x.attorney)
  if (!attorney) throw new Error(x.attorney ? `No Clio user matches the attorney "${x.attorney}"` : "The lead has no consulting attorney")
  const advocate = await clioUser(x.advocate)
  if (!advocate) notes.push(x.advocate ? `No Clio user matches "${x.advocate}", advocate left off` : "No advocate assigned, left off")

  const users = [attorney, advocate].filter((u): u is { id: number; name: string } => Boolean(u))
  for (const u of users)
    if (NEVER_ON_PORTAL.includes(u.name.trim().toLowerCase())) throw new Error(`${u.name} can never be on a client portal`)

  // The message is sent as the dashboard's Clio login, who is on the
  // conversation as its sender; Clio refuses that user as a receiver too
  // ("Cannot send a secure message to yourself"), e.g. when they're the advocate.
  const me = await clioFetch<{ data: { id: number } }>("/api/v4/users/who_am_i?fields=id")
    .then((r) => r.data.id)
    .catch(() => null)
  const receivers = Array.from(new Set(users.map((u) => u.id))).filter((id) => id !== me)

  const fields = encodeURIComponent("id,conversation{id}")
  const res = await clioFetch<{ data: { id: number; conversation?: { id: number } | null } }>(
    `/api/v4/conversation_messages?fields=${fields}`,
    {
      method: "POST",
      body: JSON.stringify({
        data: {
          subject: x.subject,
          body: x.body,
          matter: { id: Number(x.matterId) },
          receivers: [
            { type: "Contact", id: Number(x.contactId) },
            ...receivers.map((id) => ({ type: "User", id })),
          ],
        },
      }),
    }
  )
  return {
    messageId: res.data.id,
    conversationId: res.data.conversation?.id ?? null,
    members: [attorney.name, advocate?.name].filter(Boolean) as string[],
    notes,
  }
}

/** Names of the tasks already on a matter (lower-case), so none is made twice. */
export async function matterTaskNames(matterId: string) {
  const res = await clioFetch<{ data: { name: string }[] }>(`/api/v4/tasks?matter_id=${matterId}&fields=name&limit=200`)
  return new Set(res.data.map((t) => t.name.trim().toLowerCase()))
}

/**
 * Put the consult's follow-up tasks on the matter, assigned to the advocate.
 * A task that already exists there (staff made it by hand) is left alone.
 */
export async function createFollowUpTasks(x: {
  matterId: string
  advocate: string
  consultDay: string
  tasks: { name: string; due: string }[]
}) {
  const assignee = await clioUser(x.advocate)
  if (!assignee) throw new Error(`No Clio user matches the advocate "${x.advocate}"`)
  if (NEVER_ON_PORTAL.includes(assignee.name.trim().toLowerCase())) throw new Error(`${assignee.name} is not an advocate`)

  const existing = await matterTaskNames(x.matterId)
  const created: { name: string; due: string; id: number }[] = []
  const skipped: string[] = []
  for (const t of x.tasks) {
    if (existing.has(t.name.toLowerCase())) {
      skipped.push(t.name)
      continue
    }
    const res = await clioFetch<{ data: { id: number } }>("/api/v4/tasks?fields=id", {
      method: "POST",
      body: JSON.stringify({
        data: {
          name: t.name,
          description: `Follow-up for the consultation on ${x.consultDay}. Set by the intake dashboard.`,
          due_at: t.due,
          priority: "Normal",
          matter: { id: Number(x.matterId) },
          assignee: { id: assignee.id, type: "User" },
        },
      }),
    })
    created.push({ ...t, id: res.data.id })
  }
  return { assignee: assignee.name, created, skipped }
}

/**
 * Carry out the plan in Clio. Returns the ids it ended up with. Throws with a
 * readable message on the first failure; the caller logs it as a failed step.
 */
export async function executeClioPlan(plan: ClioPlan) {
  const post = <T>(path: string, data: Record<string, unknown>) =>
    clioFetch<{ data: T }>(path, { method: "POST", body: JSON.stringify({ data }) })

  const contactId =
    "reuseId" in plan.contact
      ? plan.contact.reuseId
      : (await post<{ id: number }>("/api/v4/contacts?fields=id", plan.contact.create)).data.id

  if ("reuseId" in plan.matter) {
    return {
      contactId,
      matterId: plan.matter.reuseId,
      display: plan.matter.display,
      reused: true as const,
      opContactId: null,
      opError: null,
    }
  }

  const matter = (
    await post<{ id: number; display_number: string }>("/api/v4/matters?fields=id,display_number", {
      ...plan.matter.create,
      client: { id: contactId },
    })
  ).data

  // Opposing party as a related contact on the matter (how the firm links them).
  // The matter already exists at this point, so a failure here is reported,
  // not thrown: losing the matter id would make a retry create a duplicate.
  let opContactId: number | null = null
  let opError: string | null = null
  if (plan.opposingParty && plan.opposingParty !== "N/A") try {
    opContactId = await opposingPartyContact(plan.opposingParty)
    await post("/api/v4/relationships?fields=id", {
      description: "Opposing Party",
      matter: { id: matter.id },
      contact: { id: opContactId },
    })
  } catch (e) {
    opError = e instanceof Error ? e.message : "Linking the opposing party failed"
  }

  return {
    contactId,
    matterId: matter.id,
    display: matter.display_number,
    reused: false as const,
    opContactId,
    opError,
  }
}

/** CLIO_FILL_MATTER=on lets the dashboard fill in matters pushed from Grow (off until then). */
export const matterFillOn = () => process.env.CLIO_FILL_MATTER?.trim().toLowerCase() === "on"

type ContactCustomField = { id: number; name: string; field_type: string }

async function contactCustomField(name: string): Promise<ContactCustomField | null> {
  const res = await clioFetch<{ data: ContactCustomField[] }>(
    `/api/v4/custom_fields?parent_type=Contact&query=${encodeURIComponent(name)}&fields=id,name,field_type&limit=50`
  )
  const want = name.trim().toLowerCase()
  return res.data.find((f) => f.name.trim().toLowerCase() === want) ?? null
}

/**
 * Put the other side on a contact's "Opposing Party" custom field, if it is
 * empty. This is how the firm links the client and the opposing party to each
 * other in Clio Manage (Kendra, 23 Oct 2026): the client's contact names the
 * opposing party, and the opposing party's contact names the client. A field
 * of the Contact type takes the other contact; a text field takes the name.
 */
async function linkOpposingParty(field: ContactCustomField, contactId: number, other: { id: number; name: string }) {
  const { data: c } = await clioFetch<{ data: { custom_field_values?: { id: string | number; value?: unknown; custom_field?: { id: number } | null }[] | null } }>(
    `/api/v4/contacts/${contactId}?fields=${encodeURIComponent("id,custom_field_values{id,value,custom_field}")}`
  )
  const current = (c.custom_field_values ?? []).find((v) => v.custom_field?.id === field.id)
  if (current && current.value != null && String(current.value).trim() !== "") return false
  const value = field.field_type.toLowerCase() === "contact" ? other.id : other.name
  await clioFetch(`/api/v4/contacts/${contactId}?fields=id`, {
    method: "PATCH",
    // Clio wants custom_field.id even when updating a value that already exists (422 otherwise, seen Nov 2026).
    body: JSON.stringify({ data: { custom_field_values: [{ ...(current && { id: current.id }), custom_field: { id: field.id }, value }] } }),
  })
  return true
}

type MatterNow = {
  id: number
  status?: string | null
  created_at?: string | null
  practice_area?: { id: number } | null
  originating_attorney?: { id: number } | null
  custom_field_values?: { id: string | number; value?: unknown; custom_field?: { id: number } | null }[] | null
  relationships?: { id: number; description?: string | null; contact?: { id: number } | null }[] | null
}

/**
 * Fill in what Clio Grow's "Convert to Clio Manage" leaves blank on the
 * consult's matter (the firm, 22 Oct 2026): the required Opposing Party Name
 * ("N/A" when there is none), the practice area, the originating attorney (the
 * consulting attorney), and the opposing party as a related contact on the
 * matter, and the client and opposing party named on each other's contact
 * ("Opposing Party" field). Only empty fields are filled: nothing staff or
 * Grow set is changed. An opposing party that isn't one person's full name is
 * reported, not linked. The one exception is the status: a consult's matter is
 * Pending until the client hires the firm (Kendra's walkthrough), so a matter
 * the convert made Open is set to Pending; one that existed before the booking
 * (a current client's case) is never touched.
 */
export async function fillConvertedMatter(
  lead: IntakeLead,
  matterId: string,
  clientContactId: string | null,
  /** False once the consult is over: by then Open may mean the client hired the firm. */
  opts: { setPending?: boolean } = {}
) {
  const fields = "id,status,created_at,practice_area{id},originating_attorney{id},custom_field_values{id,value,custom_field},relationships{id,description,contact}"
  const { data: m } = await clioFetch<{ data: MatterNow }>(`/api/v4/matters/${matterId}?fields=${encodeURIComponent(fields)}`)
  const changed: string[] = []
  const notes: string[] = []
  const patch: Record<string, unknown> = {}
  // A mediation consult (lib/mediation.ts): both people go on as related
  // contacts and in Opposing Party Name; no one is the opposing party.
  const mediation = isMediationLead(lead)
  const parties = mediation ? mediationParties(lead) : []
  const op = mediation ? parties.map((p) => p.name).join(", ") : lead.opposing_party_name?.trim() || ""

  const opField = await matterCustomField("Opposing Party Name")
  if (!opField) notes.push('Clio custom field "Opposing Party Name" not found')
  else {
    const current = (m.custom_field_values ?? []).find((c) => c.custom_field?.id === opField.id)
    if (!current || current.value == null || String(current.value).trim() === "") {
      const value = !op || NO_OPPOSING.test(op) ? "N/A" : op
      patch.custom_field_values = [{ ...(current && { id: current.id }), custom_field: { id: opField.id }, value }]
      changed.push("Opposing Party Name")
    }
  }

  if (!m.practice_area) {
    const areaName = mediation ? MEDIATION_PRACTICE_AREA : practiceAreaName(lead.matter_type) ?? lead.matter_type?.trim()
    if (areaName) {
      const areas = await clioFetch<{ data: { id: number; name: string }[] }>("/api/v4/practice_areas?fields=id,name&limit=200")
      const area = areas.data.find((a) => a.name.trim().toLowerCase() === areaName.toLowerCase())
      if (area) {
        patch.practice_area = { id: area.id }
        changed.push("practice area")
      } else notes.push(`No Clio practice area for "${lead.matter_type}", left blank`)
    }
  }

  if (!m.originating_attorney && lead.consulting_attorney) {
    const id = await clioUserId(lead.consulting_attorney)
    if (id) {
      patch.originating_attorney = { id }
      changed.push("originating attorney")
    } else notes.push(`No Clio user named "${lead.consulting_attorney}", originating attorney left blank`)
  }

  // Made by the convert for this booking (not a case from before it): Pending, not Open.
  const madeForBooking = m.created_at ? new Date(m.created_at).getTime() >= new Date(lead.created_at).getTime() - 60 * 60 * 1000 : false
  if (m.status === "Open" && madeForBooking && opts.setPending !== false) {
    patch.status = "Pending"
    changed.push("status Pending")
  }

  if (Object.keys(patch).length) {
    await clioFetch(`/api/v4/matters/${matterId}?fields=id`, { method: "PATCH", body: JSON.stringify({ data: patch }) })
  }

  if (mediation) {
    for (let i = 0; i < Math.min(parties.length, MEDIATION_PARTY_ROLES.length); i++) {
      const p = parties[i]
      const role = MEDIATION_PARTY_ROLES[i]
      if ((m.relationships ?? []).some((r) => (r.description ?? "").trim().toLowerCase() === role.toLowerCase())) continue
      if (!p.last) {
        notes.push(`"${p.name}" isn't a full name, not added as ${role}`)
        continue
      }
      const contactId = await partyContact(p)
      const unlabeled = (m.relationships ?? []).find((r) => String(r.contact?.id ?? "") === String(contactId))
      if (unlabeled)
        await clioFetch(`/api/v4/relationships/${unlabeled.id}?fields=id`, { method: "PATCH", body: JSON.stringify({ data: { description: role } }) })
      else
        await clioFetch("/api/v4/relationships?fields=id", {
          method: "POST",
          body: JSON.stringify({ data: { description: role, matter: { id: Number(matterId) }, contact: { id: contactId } } }),
        })
      changed.push(`${p.name} as ${role}`)
    }
    return { changed, notes, opContactId: null }
  }

  // The opposing party as a related contact, unless the matter already has one.
  let opContactId = (m.relationships ?? []).find((r) => /opposing/i.test(r.description ?? ""))?.contact?.id ?? null
  if (!opContactId && op && !NO_OPPOSING.test(op)) {
    if (!onePerson(op)) notes.push(`Opposing party "${op}" isn't one person's full name, not linked`)
    else {
      opContactId = await opposingPartyContact(op)
      // Grow's convert can already have linked the opposing party with no
      // label: label that link rather than adding the contact a second time
      // (Sharp, 8 Dec 2026: Amy Sharp twice on the matter).
      const unlabeled = (m.relationships ?? []).find((r) => String(r.contact?.id ?? "") === String(opContactId))
      if (unlabeled) {
        await clioFetch(`/api/v4/relationships/${unlabeled.id}?fields=id`, {
          method: "PATCH",
          body: JSON.stringify({ data: { description: "Opposing Party" } }),
        })
        changed.push("opposing party labeled on the matter")
      } else {
        await clioFetch("/api/v4/relationships?fields=id", {
          method: "POST",
          body: JSON.stringify({ data: { description: "Opposing Party", matter: { id: Number(matterId) }, contact: { id: opContactId } } }),
        })
        changed.push("opposing party as related contact")
      }
    }
  }

  // The client and the opposing party named on each other's contact.
  if (opContactId && clientContactId && op && !NO_OPPOSING.test(op)) {
    const field = await contactCustomField("Opposing Party")
    if (!field) notes.push('Clio contact field "Opposing Party" not found')
    else {
      const client = [lead.client_first, lead.client_last].filter(Boolean).join(" ").trim()
      if (await linkOpposingParty(field, Number(clientContactId), { id: opContactId, name: op })) changed.push("client's Opposing Party field")
      if (client && (await linkOpposingParty(field, opContactId, { id: Number(clientContactId), name: client })))
        changed.push("opposing party's Opposing Party field")
    }
  }
  return { changed, notes, opContactId }
}
