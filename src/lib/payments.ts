import "server-only"

import { fetchAcuityPayments } from "@/lib/acuity"
import { growStatus } from "@/lib/grow"
import { postNote } from "@/lib/grow-sync"
import { looksLikeConsult, matchPayment, money, paymentNote, type ClioPayment, type NotePayment, type PaymentLead } from "@/lib/payment-match"
import { CLIENT_ADVOCATES_CHANNEL, postToChannel, slackConfigured } from "@/lib/slack"
import { createAdminClient } from "@/lib/supabase/admin"

// A note on the client's Clio Grow matter for every payment, with the name on
// the card, so the bookkeeper can search Grow for the payer and find the
// client. Clio payments come from Clio's emails (api/intake/payments);
// payments clients make when they book themselves come from Acuity (Stripe).
// They wait in `payments` until the booking and its Grow matter exist. A
// payment nobody fits is asked about once in #clientadvocates, never guessed.
// Off until supabase/payments.sql is run; GROW_AUTO_NOTES=off stops it too.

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
const since = (ms: number) => new Date(Math.max(Date.now() - ms, Date.parse(PAYMENTS_FROM))).toISOString()

/** Keep a payment from Clio's email. The same email twice is one payment. */
export async function saveClioPayment(admin: Admin, p: ClioPayment) {
  const { error } = await admin.from("payments").upsert(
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
    },
    { onConflict: "source,reference", ignoreDuplicates: true }
  )
  if (error) throw new Error(error.message)
}

/** Payments clients made in Acuity when booking; the booking says whose they are. */
async function saveStripePayments(admin: Admin, leads: (PaymentLead & { external_id: string | null })[]) {
  const paid = leads.filter((l) => l.external_id && Number(l.amountPaid) > 0 && Date.parse(l.created_at) >= Date.parse(since(KEEP_TRYING)))
  if (!paid.length) return
  const { data: have } = await admin.from("payments").select("lead_id").eq("source", "stripe").in("lead_id", paid.map((l) => l.id))
  const done = new Set((have ?? []).map((r) => r.lead_id))
  for (const lead of paid.filter((l) => !done.has(l.id)).slice(0, PER_RUN)) {
    const rows = (await fetchAcuityPayments(lead.external_id!).catch(() => []))
      .filter((x) => x.transactionID && Number(x.amount) > 0)
      .map((x) => ({
        source: "stripe",
        reference: x.transactionID,
        amount: Number(x.amount),
        paid_at: new Date(x.created).toISOString(),
        lead_id: lead.id,
        matched_by: "acuity",
      }))
    if (rows.length) await admin.from("payments").upsert(rows, { onConflict: "source,reference", ignoreDuplicates: true })
  }
}

/** Match what's waiting, put the notes on the Grow matters, and ask about what nobody fits. */
export async function syncPayments(): Promise<{ noted: number; asked: number }> {
  const out = { noted: 0, asked: 0 }
  const admin = createAdminClient()
  if (!admin || process.env.GROW_AUTO_NOTES === "off" || !(await growStatus()).connected) return out

  // The table isn't there until payments.sql is run: nothing to do.
  const { error: missing } = await admin.from("payments").select("id").limit(1)
  if (missing) return out

  const { data } = await admin
    .from("intake_leads")
    .select(
      "id, external_id, client_first, client_last, email, created_at, consulting_attorney, status, price:raw_payload->acuity->>price, amountPaid:raw_payload->acuity->>amountPaid"
    )
    .gte("created_at", new Date(Date.now() - 105 * DAY).toISOString())
    .order("created_at", { ascending: false })
    .limit(1000)
  const leads = (data ?? []) as unknown as (PaymentLead & { external_id: string | null })[]
  await saveStripePayments(admin, leads)

  const { data: open } = await admin
    .from("payments")
    .select("*")
    .is("noted_at", null)
    .gte("paid_at", since(KEEP_TRYING))
    .order("paid_at", { ascending: true })
  if (!open?.length) return out

  const { data: matched } = await admin.from("payments").select("lead_id").not("lead_id", "is", null).gte("paid_at", since(30 * DAY))
  const taken = new Set((matched ?? []).map((r) => r.lead_id as string))

  // Payments whose description or payer names the client go first, so their
  // booking can't be taken for someone else's payment.
  const asPayment = (r: (typeof open)[number]): ClioPayment => ({
    confirmation: r.reference,
    payer: r.payer ?? "",
    payerEmail: r.payer_email,
    amount: Number(r.amount),
    description: r.description,
    account: r.account,
    card: r.card,
    paidAt: r.paid_at,
  })
  for (const pass of ["named", "booking"] as const) {
    for (const row of open.filter((r) => !r.lead_id)) {
      const m = matchPayment(asPayment(row), leads, taken)
      if (!m || (pass === "named" && m.how === "booking")) continue
      const { error } = await admin.from("payments").update({ lead_id: m.lead.id, matched_by: m.how }).eq("id", row.id)
      if (error) continue
      row.lead_id = m.lead.id
      row.matched_by = m.how
      taken.add(m.lead.id)
    }
  }

  // The note goes on the matter the booking note is on (lib/grow-sync.ts); without one yet, it waits.
  const ids = Array.from(new Set(open.flatMap((r) => (r.lead_id ? [r.lead_id] : []))))
  const { data: steps } = ids.length
    ? await admin.from("intake_steps").select("lead_id, detail").eq("step_key", "grow_note").eq("state", "done").in("lead_id", ids)
    : { data: [] }
  const matter = new Map((steps ?? []).map((s) => [s.lead_id, (s.detail as { matter_id?: string | number } | null)?.matter_id]))
  const byId = new Map(leads.map((l) => [l.id, l]))
  let tries = 0
  for (const row of open) {
    const lead = row.lead_id ? byId.get(row.lead_id) : null
    const matterId = lead && matter.get(lead.id)
    if (!lead || !matterId || tries++ >= PER_RUN) continue
    // Claimed first, so two syncs at once don't both post it.
    const { data: mine } = await admin
      .from("payments")
      .update({ claimed_at: new Date().toISOString() })
      .eq("id", row.id)
      .is("noted_at", null)
      .or(`claimed_at.is.null,claimed_at.lt.${new Date(Date.now() - CLAIM).toISOString()}`)
      .select("id")
    if (!mine?.length) continue
    try {
      const name = [lead.client_first, lead.client_last].filter(Boolean).join(" ")
      await postNote(String(matterId), paymentNote({ ...row, amount: Number(row.amount) } as NotePayment, name))
      await admin.from("payments").update({ noted_at: new Date().toISOString(), error: null }).eq("id", row.id)
      out.noted++
    } catch (e) {
      await admin.from("payments").update({ error: e instanceof Error ? e.message : "Clio Grow didn't take the note." }).eq("id", row.id)
    }
  }

  if (!slackConfigured()) return out
  for (const row of open) {
    if (row.lead_id || row.asked_at || row.source !== "clio" || !looksLikeConsult(row) || Date.now() - Date.parse(row.paid_at) < ASK_AFTER) continue
    const { data: mine } = await admin.from("payments").update({ asked_at: new Date().toISOString() }).eq("id", row.id).is("asked_at", null).select("id")
    if (!mine?.length) continue
    try {
      await postToChannel(
        CLIENT_ADVOCATES_CHANNEL,
        `:moneybag: Whose payment is this? ${money(Number(row.amount))} from *${row.payer}*${row.description ? ` ("${row.description}")` : ""}, Clio confirmation #${row.reference}. No booking clearly fits. Please add a note with the payer's name to the client's Grow matter.`
      )
      out.asked++
    } catch {
      await admin.from("payments").update({ asked_at: null }).eq("id", row.id)
    }
  }
  return out
}
