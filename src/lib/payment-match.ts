// Reads Clio's "Payment submitted" emails and works out whose payment it is,
// so the client's Clio Grow matter says who paid when the card is in someone
// else's name (Dec 2026: the bookkeeper couldn't tell whose consult a payment
// was for). No imports, so scripts/check-payments.mjs can test it.

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

export type ClioPayment = {
  confirmation: string
  payer: string
  payerEmail: string | null
  amount: number
  description: string | null
  account: string | null
  /** "Visa ending in 5942", or "Pay Later". */
  card: string | null
  paidAt: string
}

export type PaymentLead = {
  id: string
  client_first: string | null
  client_last: string | null
  email: string | null
  created_at: string
  consulting_attorney: string | null
  status: string
  /** The booking's price in Acuity, and what was paid in Acuity (Stripe). */
  price: string | null
  amountPaid: string | null
}

const words = (s: string | null | undefined) =>
  (s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/['’]/g, "")
    .replace(/[^a-z]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)

const SUFFIX = new Set(["jr", "sr", "ii", "iii", "iv"])

/** First and last name, without middle names or Jr./Sr. Null when there's only one name. */
function firstLast(name: string): [string, string] | null {
  const w = words(name).filter((x) => !SUFFIX.has(x))
  return w.length >= 2 ? [w[0], w[w.length - 1]] : null
}

const fullName = (l: Pick<PaymentLead, "client_first" | "client_last">) => [l.client_first, l.client_last].filter(Boolean).join(" ")

/** Same first and last name: "Cam B Client" is "Cam Client". */
export function sameName(a: string, b: string) {
  const x = firstLast(a)
  const y = firstLast(b)
  return Boolean(x && y && x[0] === y[0] && x[1] === y[1])
}

/** "Dec 10, 2026 04:58pm MST" (Arizona, UTC-7 all year). */
function clioDate(s: string): string | null {
  const m = s.match(/([A-Z][a-z]{2}) (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2})\s*([ap])m MST/i)
  if (!m) return null
  const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[1].toLowerCase())
  if (month < 0) return null
  const hour = (Number(m[4]) % 12) + (m[6].toLowerCase() === "p" ? 12 : 0)
  return new Date(Date.UTC(Number(m[3]), month, Number(m[2]), hour + 7, Number(m[5]))).toISOString()
}

/**
 * A payment from Clio's email, or null when it isn't one to note: the "now
 * available" reminder for the same payment, a failed payment, or a payment on a
 * bill or trust request (Clio already has those under the client).
 */
export function parseClioPayment(subject: string, text: string): ClioPayment | null {
  const t = text.replace(/\r/g, "").replace(/ /g, " ")
  if (!/payment submitted from/i.test(subject)) return null
  if (/fail|declin|unsuccessful|refund/i.test(subject)) return null
  const get = (re: RegExp) => t.match(re)?.[1]?.trim() || null
  const description = get(/^[ \t]*Description:[ \t]*(.+)$/im)
  if (/Clio Payment applied to/i.test(description ?? "")) return null

  const confirmation = get(/Confirmation #\s*([A-Z0-9]+)/i)
  const amount = Number(get(/Total payment\s*\$\s*([\d,]+(?:\.\d{2})?)/i)?.replace(/,/g, ""))
  const paidAt = clioDate(get(/^[ \t]*Date:[ \t]*(.+)$/im) ?? "")
  const who = t.match(/^[ \t]*(.+?) - (\S+@\S+)[ \t]*$/m)
  const payer = who?.[1]?.trim() ?? subject.replace(/^.*payment submitted from/i, "").trim()
  if (!confirmation || !(amount > 0) || !paidAt || !payer) return null
  return {
    confirmation,
    payer: payer.replace(/\s+/g, " "),
    payerEmail: who?.[2]?.toLowerCase() ?? null,
    amount,
    description,
    account: get(/^[ \t]*Deposit account type:[ \t]*(.+)$/im),
    card: get(/^[ \t]*((?:.+ ending in \d{4})|Pay Later)[ \t]*$/im),
    paidAt,
  }
}

export type PaymentMatch = { lead: PaymentLead; how: "description" | "payer" | "booking" }

// A card is usually run seconds before the booking is made, sometimes half an
// hour; a payment only the booking explains waits BOOKING_WAIT, so a second
// booking that fits just as well has time to show up.
const BOOKED_BEFORE = 30 * MIN
const BOOKED_AFTER = 4 * HOUR
export const BOOKING_WAIT = 30 * MIN
const CLIENT_WITHIN = 90 * DAY

/**
 * Whose payment it is, or null when that isn't clear; nothing is guessed.
 * 1. The description names one client ("Payment for Cam Client").
 * 2. The payer is a client, by name or email.
 * 3. One staff booking fits: same price, made around the payment, with the
 *    attorney the description names ("IC w/ Hillary Ryan").
 * `taken`: bookings another payment is already on; they can't be the answer to 3.
 */
export function matchPayment(p: ClioPayment, leads: PaymentLead[], taken: Set<string>, now = Date.now()): PaymentMatch | null {
  const paid = Date.parse(p.paidAt)
  const known = leads.filter((l) => {
    const at = Date.parse(l.created_at)
    return at <= paid + BOOKED_AFTER && at >= paid - CLIENT_WITHIN && !["stopped", "failed"].includes(l.status)
  })
  const said = new Set(words(p.description))
  // A booking can list two emails. Staff sometimes put their own on a payment, which says nothing.
  const payerEmail = p.payerEmail?.endsWith("@mymodernlaw.com") ? null : p.payerEmail
  const ownEmail = (l: PaymentLead) => payerEmail !== null && (l.email ?? "").toLowerCase().split(/[,;\s]+/).includes(payerEmail)
  const samePrice = (l: PaymentLead) => Number(l.price) === p.amount

  /** One client's booking for this payment; null when the bookings are different clients'. */
  const oneClient = (hits: PaymentLead[]): PaymentLead | null => {
    if (!hits.length || hits.slice(1).some((l) => !sameName(fullName(l), fullName(hits[0])))) return null
    const live = hits.filter((l) => l.status !== "canceled")
    const pool = live.length ? live : hits
    const priced = pool.filter(samePrice)
    return (priced.length ? priced : pool).sort((a, b) => Math.abs(Date.parse(a.created_at) - paid) - Math.abs(Date.parse(b.created_at) - paid))[0]
  }

  const named = known.filter((l) => {
    const n = firstLast(fullName(l))
    return n && said.has(n[0]) && said.has(n[1])
  })
  if (named.length) {
    const lead = oneClient(named)
    return lead && { lead, how: "description" }
  }

  const own = known.filter((l) => sameName(p.payer, fullName(l)) || ownEmail(l))
  if (own.length) {
    const lead = oneClient(own)
    return lead && { lead, how: "payer" }
  }

  if (now - paid < BOOKING_WAIT) return null
  const booked = known.filter(
    (l) =>
      !taken.has(l.id) &&
      samePrice(l) &&
      !(Number(l.amountPaid) > 0) &&
      Date.parse(l.created_at) >= paid - BOOKED_BEFORE &&
      words(l.consulting_attorney).some((w) => w.length > 2 && said.has(w))
  )
  return booked.length === 1 ? { lead: booked[0], how: "booking" } : null
}

/** Money paid into Operating with no bill is nearly always a consult fee: worth asking about when nobody fits. */
export const looksLikeConsult = (p: Pick<ClioPayment, "account" | "description">) =>
  /operating/i.test(p.account ?? "") || /\b(ic|lsss?|consult\w*|strategy session)\b/i.test(p.description ?? "")

export const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const day = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Phoenix", month: "long", day: "numeric", year: "numeric" }).format(new Date(iso))

export type NotePayment = {
  source: "clio" | "stripe"
  reference: string
  payer: string | null
  payer_email: string | null
  amount: number
  description: string | null
  card: string | null
  paid_at: string
  matched_by: string | null
}

/** The payment note for the client's Grow matter. The subject carries the reference, so it's never posted twice. */
export function paymentNote(p: NotePayment, clientName: string): { subject: string; body: string } {
  const other = Boolean(p.payer) && !sameName(p.payer!, clientName)
  const lines = [
    `Client: ${clientName}`,
    p.payer ? `Name on the payment: ${p.payer}${p.payer_email ? ` (${p.payer_email})` : ""}` : "Name on the card: not given by Acuity, look the payment up in Stripe",
    `Amount: ${money(p.amount)}`,
    `Paid: ${day(p.paid_at)}`,
    p.card && `Card: ${p.card}`,
    p.description && `Description: ${p.description}`,
    p.source === "clio" ? `Clio confirmation #${p.reference}` : `Stripe payment ${p.reference}`,
  ].filter(Boolean)
  return {
    subject: `Payment: ${money(p.amount)}${p.payer ? ` from ${p.payer}` : " online"}${other ? ` for ${clientName}` : ""} (${p.source === "clio" ? "Clio" : "Stripe"} ${p.reference})`,
    body: [
      ...(other ? ["Paid under a different name than the client's.", ""] : []),
      ...lines,
      "",
      ...(p.matched_by === "booking" ? ["Matched by the booking's time, price and attorney."] : []),
      "Added by the Modern Law dashboard.",
    ].join("\n"),
  }
}
