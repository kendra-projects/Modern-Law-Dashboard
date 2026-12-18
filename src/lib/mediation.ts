// Mediation consults (Kendra, 18 Dec 2026). A first call with the mediator
// (Jenni Pierson or Rebekah Chapman) for two people deciding whether to
// mediate. Both are booked on one Acuity appointment:
//
//   first name  "Mia Damon &"      last name  "Harsha Kosuru"
//   email       "mia@…, harsha@…"  phone      "6025551234, 4805556789"
//
// so both get Acuity's confirmation, in the same order (the first email and
// phone are the first person's). The firm sends neither party anything else:
// no portal invite, no text, no calendar invite. Neither should be able to
// talk to the firm without the other knowing.
//
// In Clio the client is the "ML Mediation" contact, never either party: the
// Grow matter is made under it and converted to Manage as usual, and both
// parties are related contacts on the Manage matter with their email and
// phone. Both are conflict checked. No imports, so the rules can be tested on
// their own.

export const MEDIATION_CLIENT = "ML Mediation"
/** The ML Mediation contact in Clio Manage (a Person: first name "ML", last name "Mediation"). */
export const MEDIATION_CLIO_CONTACT_ID = 2604465290
export const MEDIATION_PRACTICE_AREA = "Mediation"
/** How the two people are listed on the Manage matter, in booking order (as on the test matter Kendra set up, and the ADR Office's). */
export const MEDIATION_PARTY_ROLES = ["Petitioner", "Respondent"] as const

/** Acuity's mediation appointment types, by name. */
export const isMediationType = (type: string | null | undefined) => /mediat/i.test(type ?? "")

/** A lead booked as a mediation consult (the Acuity type is kept on raw_payload). */
export function isMediationLead(lead: { raw_payload?: unknown } | null | undefined): boolean {
  const acuity = (lead?.raw_payload as { acuity?: { type?: string | null } } | null | undefined)?.acuity
  return isMediationType(acuity?.type)
}

export type MediationParty = { name: string; first: string; last: string; email: string | null; phone: string | null }

const words = (s: string | null | undefined) => (s ?? "").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim()

/** "Mia Damon" → first "Mia", last "Damon". */
function splitPerson(name: string) {
  const parts = name.split(" ").filter(Boolean)
  if (parts.length < 2) return { first: parts[0] ?? "", last: "" }
  return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1] }
}

/** The booking's emails, in order. */
export function emailList(s: string | null | undefined): string[] {
  return (s ?? "")
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter((x) => x.includes("@"))
}

/** The booking's phone numbers, in order (separated by commas, semicolons or slashes). */
export function phoneList(s: string | null | undefined): string[] {
  return (s ?? "")
    .split(/[,;/]+/)
    .map((x) => x.trim())
    .filter((x) => x.replace(/\D/g, "").length >= 10)
}

/** Each person on the booking, with their own email and phone. */
export function mediationParties(lead: { client_first: string | null; client_last: string | null; email: string | null; phone: string | null }): MediationParty[] {
  const full = words([lead.client_first, lead.client_last].filter(Boolean).join(" "))
  const names = full
    .split(/\s*&\s*/)
    .map(words)
    .filter(Boolean)
  const emails = emailList(lead.email)
  const phones = phoneList(lead.phone)
  return names.map((name, i) => ({ name, ...splitPerson(name), email: emails[i] ?? null, phone: phones[i] ?? null }))
}

/** What's wrong with how the booking was entered, for staff; null when it's fine. */
export function mediationBookingProblem(lead: { client_first: string | null; client_last: string | null; email: string | null; phone: string | null }): string | null {
  const parties = mediationParties(lead)
  if (parties.length !== 2)
    return `The booking should name both people as "First Last & First Last" (first name field "Mia Damon &", last name field "Harsha Kosuru"); it has ${parties.length === 1 ? "one name" : `${parties.length} names`}.`
  const short = parties.filter((p) => !p.last)
  if (short.length) return `Each person needs a first and last name: "${short.map((p) => p.name).join('", "')}" has only one.`
  return null
}

/** "Mia Damon & Harsha Kosuru". */
export const mediationNames = (parties: MediationParty[]) => parties.map((p) => p.name).join(" & ")

/** The Grow (and so Manage) matter's description: "Mediation Initial Consult with Jenni Pierson". */
export const mediationDescription = (practitioner: string | null | undefined) =>
  practitioner ? `Mediation Initial Consult with ${practitioner}` : "Mediation Initial Consult"
