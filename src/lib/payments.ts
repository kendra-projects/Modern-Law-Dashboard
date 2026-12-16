import "server-only"

import { createHash, randomUUID } from "node:crypto"

import { fetchAcuityPayments } from "@/lib/acuity"
import { growStatus } from "@/lib/grow"
import { isMediationType } from "@/lib/mediation-hold"
import { postNote } from "@/lib/grow-sync"
import { looksLikeConsult, matchPayment, money, paymentNote, type ClioPayment, type NotePayment, type PaymentLead } from "@/lib/payment-match"
import { CLIENT_ADVOCATES_CHANNEL, postToChannel, slackConfigured } from "@/lib/slack"
import { createAdminClient } from "@/lib/supabase/admin"

// A note on the client's Clio Grow matter for every payment, with the name on
// the card, so the bookkeeper can search Grow for the payer and find the
// client. Clio payments come from Clio's emails (api/intake/payments);
// payments clients make when they book themselves come from Acuity (Stripe).
// They wait until the booking and its Grow matter exist. A payment nobody fits
// is asked about once in #clientadvocates, never guessed. GROW_AUTO_NOTES=off
// stops it.
//
// Payments are kept in bot_alerts, so no new table was needed: only the server
// reads it, always by `kind`. One row per payment:
//   id           made from the payment's reference, so it's only kept once
//   kind         "payment"
//   session_sha  changes with every write; a write only counts if it's still
//                the one that was read, so two syncs can't take the same payment
//   sent_to      the payment (Saved, as JSON)
//   created_at   when it was paid
// Once it's noted, or after KEEP_TRYING, the payer's details are removed.

const KIND = "payment"
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
// Nothing from before this went in, so Grow isn't filled with past payments.
const PAYMENTS_FROM = "2026-12-16T07:00:00Z"
const KEEP_TRYING = 14 * DAY
const ASK_AFTER = 2 * HOUR
const PER_RUN = 10
// A sync that stopped halfway gives its payment back after this.
const CLAIM = 5 * 60 * 1000

type Admin = NonNullable<ReturnType<typeof createAdminClient>>
type Saved = NotePayment & {
  account: string | null
  lead_id: string | null
  claimed_at?: string | null
  asked_at?: string | null
  /** Noted or given up on; the payer's details are gone. */
  closed_at?: string | null
  error?: string | null
}
type Row = { id: string; version: string; p: Saved }

const since = (ms: number) => new Date(Math.max(Date.now() - ms, Date.parse(PAYMENTS_FROM))).toISOString()
const now = () => new Date().toISOString()

/** The same payment always gets the same id. */
function paymentId(source: string, reference: string) {
  const h = createHash("sha256").update(`${source}:${reference}`).digest("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

async function keep(admin: Admin, payments: Saved[]) {
  if (!payments.length) return
  const { error } = await admin.from("bot_alerts").upsert(
    payments.map((p) => ({ id: paymentId(p.source, p.reference), kind: KIND, session_sha: randomUUID(), sent_to: JSON.stringify(p), created_at: p.paid_at })),
    { onConflict: "id", ignoreDuplicates: true }
  )
  if (error) throw new Error(error.message)
}

/** Change a kept payment. False when another sync changed it first. */
async function change(admin: Admin, row: Row, patch: Partial<Saved>): Promise<boolean> {
  const p = { ...row.p, ...patch }
  const version = randomUUID()
  const { data } = await admin
    .from("bot_alerts")
    .update({ sent_to: JSON.stringify(p), session_sha: version })
    .eq("id", row.id)
    .eq("session_sha", row.version)
    .select("id")
  if (!data?.length) return false
  row.p = p
  row.version = version
  return true
}

const CLOSE = (): Partial<Saved> => ({ closed_at: now(), claimed_at: null, payer: null, payer_email: null, description: null, card: null })

/** Keep a payment from Clio's email. The same email twice is one payment. */
export async function saveClioPayment(admin: Admin, p: ClioPayment) {
  await keep(admin, [
    {
      source: "clio",
      reference: p.confirmation,
      payer: p.payer,
      payer_email: p.payerEmail,
      amount: p.amount,
      description: p.description,
      account: p.account,
      card: p.card,
      paid_at: p.paidAt,
      lead_id: null,
      matched_by: null,
    },
  ])
}

async function keptPayments(admin: Admin): Promise<Row[]> {
  const { data, error } = await admin
    .from("bot_alerts")
    .select("id, session_sha, sent_to")
    .eq("kind", KIND)
    .gte("created_at", since(30 * DAY))
    .order("created_at", { ascending: false })
    .limit(1000)
  if (error) throw new Error(error.message)
  return (data ?? []).map((r) => ({ id: r.id, version: r.session_sha, p: JSON.parse(r.sent_to) as Saved })).reverse()
}

/** Payments clients made in Acuity when booking; the booking says whose they are. True when there are new ones. */
async function saveStripePayments(admin: Admin, leads: (PaymentLead & { external_id: string | null })[], kept: Row[]) {
  const have = new Set(kept.filter((r) => r.p.source === "stripe").map((r) => r.p.lead_id))
  const paid = leads.filter(
    (l) => l.external_id && Number(l.amountPaid) > 0 && Date.parse(l.created_at) >= Date.parse(since(KEEP_TRYING)) && !have.has(l.id)
  )
  let added = false
  for (const lead of paid.slice(0, PER_RUN)) {
    const rows = (await fetchAcuityPayments(lead.external_id!).catch(() => []))
      .filter((x) => x.transactionID && Number(x.amount) > 0)
      .map((x): Saved => ({
        source: "stripe",
        reference: x.transactionID,
        payer: null,
        payer_email: null,
        amount: Number(x.amount),
        description: null,
        account: null,
        card: null,
        paid_at: new Date(x.created).toISOString(),
        lead_id: lead.id,
        matched_by: "acuity",
      }))
    await keep(admin, rows)
    added ||= rows.length > 0
  }
  return added
}

/** Match what's waiting, put the notes on the Grow matters, and ask about what nobody fits. */
export async function syncPayments(): Promise<{ noted: number; asked: number }> {
  const out = { noted: 0, asked: 0 }
  const admin = createAdminClient()
  if (!admin || process.env.GROW_AUTO_NOTES === "off" || !(await growStatus()).connected) return out

  const { data } = await admin
    .from("intake_leads")
    .select(
      "id, external_id, client_first, client_last, email, created_at, consulting_attorney, status, price:raw_payload->acuity->>price, amountPaid:raw_payload->acuity->>amountPaid, type:raw_payload->acuity->>type"
    )
    .gte("created_at", new Date(Date.now() - 105 * DAY).toISOString())
    .order("created_at", { ascending: false })
    .limit(1000)
  const leads = (data ?? []) as unknown as (PaymentLead & { external_id: string | null; type: string | null })[]

  let kept = await keptPayments(admin)
  if (await saveStripePayments(admin, leads, kept)) kept = await keptPayments(admin)

  const tooOld = (r: Row) => Date.now() - Date.parse(r.p.paid_at) > KEEP_TRYING
  for (const row of kept.filter((r) => !r.p.closed_at && tooOld(r))) await change(admin, row, CLOSE())
  const open = kept.filter((r) => !r.p.closed_at && !tooOld(r))
  if (!open.length) return out

  const taken = new Set(kept.flatMap((r) => (r.p.lead_id ? [r.p.lead_id] : [])))

  // Payments whose description or payer names the client go first, so their
  // booking can't be taken for someone else's payment.
  const asPayment = (p: Saved): ClioPayment => ({
    confirmation: p.reference,
    payer: p.payer ?? "",
    payerEmail: p.payer_email,
    amount: p.amount,
    description: p.description,
    account: p.account,
    card: p.card,
    paidAt: p.paid_at,
  })
  for (const pass of ["named", "booking"] as const) {
    for (const row of open.filter((r) => !r.p.lead_id)) {
      const m = matchPayment(asPayment(row.p), leads, taken)
      if (!m || (pass === "named" && m.how === "booking")) continue
      if (await change(admin, row, { lead_id: m.lead.id, matched_by: m.how })) taken.add(m.lead.id)
    }
  }

  // The note goes on the matter the booking note is on (lib/grow-sync.ts); without one yet, it waits.
  const ids = Array.from(new Set(open.flatMap((r) => (r.p.lead_id ? [r.p.lead_id] : []))))
  const { data: steps } = ids.length
    ? await admin.from("intake_steps").select("lead_id, detail").eq("step_key", "grow_note").eq("state", "done").in("lead_id", ids)
    : { data: [] }
  const matter = new Map((steps ?? []).map((s) => [s.lead_id, (s.detail as { matter_id?: string | number } | null)?.matter_id]))
  const byId = new Map(leads.map((l) => [l.id, l]))
  let tries = 0
  for (const row of open) {
    const lead = row.p.lead_id ? byId.get(row.p.lead_id) : null
    const matterId = lead && matter.get(lead.id)
    if (!lead || !matterId || (row.p.claimed_at && Date.now() - Date.parse(row.p.claimed_at) < CLAIM)) continue
    if (tries++ >= PER_RUN) break
    // Claimed first, so two syncs at once don't both post it.
    if (!(await change(admin, row, { claimed_at: now() }))) continue
    try {
      const name = [lead.client_first, lead.client_last].filter(Boolean).join(" ")
      await postNote(String(matterId), paymentNote(row.p, name))
      await change(admin, row, { ...CLOSE(), error: null })
      out.noted++
    } catch (e) {
      await change(admin, row, { error: e instanceof Error ? e.message : "Clio Grow didn't take the note." })
    }
  }

  if (!slackConfigured()) return out
  // A mediation consult's payment isn't asked about: nothing is done with those yet (lib/mediation-hold.ts).
  const mediation = leads.filter((l) => l.status === "stopped" && isMediationType(l.type)).map((l) => ({ ...l, status: "received" as const }))
  const forMediation = (p: Saved) => {
    if (isMediationType(p.description)) return true
    const m = matchPayment(asPayment(p), mediation, taken)
    return Boolean(m && m.how !== "booking")
  }
  for (const row of open) {
    const p = row.p
    if (p.lead_id || p.asked_at || p.source !== "clio" || !looksLikeConsult(p) || Date.now() - Date.parse(p.paid_at) < ASK_AFTER || forMediation(p)) continue
    if (!(await change(admin, row, { asked_at: now() }))) continue
    try {
      await postToChannel(
        CLIENT_ADVOCATES_CHANNEL,
        `:moneybag: Whose payment is this? ${money(p.amount)} from *${p.payer}*${p.description ? ` ("${p.description}")` : ""}, Clio confirmation #${p.reference}. No booking clearly fits. Please add a note with the payer's name to the client's Grow matter.`
      )
      out.asked++
    } catch {
      await change(admin, row, { asked_at: null })
    }
  }
  return out
}
