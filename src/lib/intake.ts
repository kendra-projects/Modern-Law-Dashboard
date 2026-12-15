// Shared, API-free constants for the consultation-intake UI. These are hand-set
// choices (who the advocates are, which offices exist) that the human-gate UI
// and the manual-lead form both read, so they can't drift apart.

/**
 * The advocates a lead can be handed to at the assignment gate. Matches Acuity's
 * "Intake by which Team Member" options (field 12016550): the named intake
 * staff. "Other"/"Client" there are not real advocates, so they're left out.
 */
// Mandie (Mandie Alean) left the team on 16 Nov 2026: leads still assigned to her
// read as unassigned, so they wait for a current advocate. Erick (Erick Garcia)
// left in December 2026: the same.
export const ADVOCATES = ["Shane", "Mia", "Linda", "Harsha", "Isack", "Kendra"] as const

/**
 * The intake advocates the automatic free pick chooses from. Kendra also
 * acts as the advocate on consults she handles (the Grow matter is assigned to
 * her and she names herself in Slack), but only when Grow or staff say so.
 */
export const PICK_ADVOCATES = ["Shane", "Mia", "Linda", "Harsha", "Isack"] as const

/** One of the advocates (Acuity's "Client" and "Other" are not). */
export const isAdvocate = (name: string | null | undefined) => Boolean(name && (ADVOCATES as readonly string[]).includes(name))

/** Each advocate's Clio user (the client portal needs the firm-user record). */
export const ADVOCATE_CLIO_NAMES: Record<string, string> = {
  Shane: "Shane Harper",
  Mia: "Mia Damon",
  Linda: "Linda Diamond",
  Harsha: "Harsha Kosuru",
  Isack: "Isack Peralta",
  Kendra: "Kendra Stephanski",
}

/**
 * Physical offices. Scottsdale is used for in-person consults since Nov 2026
 * (8707 E Vista Bonita Dr). A virtual consult isn't an office; it's
 * method = zoom with office left empty.
 */
/**
 * Each office's address, for when the office_addresses table has no row for it
 * (Scottsdale was missing in production, Nov 2026). The table wins when it has one.
 */
export const OFFICE_ADDRESSES: Record<"mesa" | "peoria" | "scottsdale" | "tucson", string> = {
  mesa: "4540 E Baseline Road, Suite 105, Mesa, AZ 85206",
  peoria: "7972 W Thunderbird Road, Suite 106, Peoria, AZ 85381",
  scottsdale: "8707 East Vista Bonita Drive, Suite 155, Scottsdale, AZ 85255",
  tucson: "7538 N La Cholla Blvd, Tucson, AZ 85741",
}

export const OFFICES: { value: "mesa" | "peoria" | "scottsdale" | "tucson"; label: string }[] = [
  { value: "mesa", label: "Mesa" },
  { value: "peoria", label: "Peoria" },
  { value: "scottsdale", label: "Scottsdale" },
  { value: "tucson", label: "Tucson" },
]

/** How the consult happens. */
export const METHODS: { value: "zoom" | "phone" | "in_person"; label: string }[] = [
  { value: "zoom", label: "Zoom" },
  { value: "phone", label: "Phone" },
  { value: "in_person", label: "In person" },
]

/** Consultation type: Initial Consult vs Limited-Scope Session. */
export const CONSULT_TYPES: { value: "IC" | "LSS"; label: string }[] = [
  { value: "IC", label: "IC — Initial Consult" },
  { value: "LSS", label: "LSS — Limited-Scope Session" },
]

/**
 * Clio has no conflict-check API, so staff run it in Clio itself. This opens
 * Clio Manage's Conflict checks page.
 */
export const CLIO_CONFLICT_URL = "https://app.clio.com/conflict_checks"
