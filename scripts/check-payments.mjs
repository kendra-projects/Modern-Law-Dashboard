// Self-check for the payment notes: node --experimental-strip-types scripts/check-payments.mjs
// Clio's payment email, whose payment it is, and the note. Made-up people only.
import assert from "node:assert/strict"
import { looksLikeConsult, matchPayment, parseClioPayment, paymentNote, sameName } from "../src/lib/payment-match.ts"

const email = ({ payer = "Pat Payer", from = "pat@example.com", description = "IC w/ Ann Attorney", account = "Operating", amount = "125.00" } = {}) =>
  [
    "Payment notification",
    "Confirmation #ABC123",
    "",
    `A payment from ${payer} was submitted. It will be available in Clio within 1-2 business days.`,
    "",
    `Description: ${description}`,
    `Deposit account type: ${account}`,
    "Date: Dec 10, 2026 04:58pm MST",
    "",
    "Visa ending in 1234",
    `${payer} - ${from}`,
    "",
    `Total payment $${amount}`,
  ].join("\n")
const read = (o, subject = `Payment submitted from ${o?.payer ?? "Pat Payer"}`) => parseClioPayment(subject, email(o))

// ── The email ──
assert.deepEqual(read(), {
  confirmation: "ABC123",
  payer: "Pat Payer",
  payerEmail: "pat@example.com",
  amount: 125,
  description: "IC w/ Ann Attorney",
  account: "Operating",
  card: "Visa ending in 1234",
  paidAt: "2026-12-10T23:58:00.000Z",
})
assert.equal(read({ amount: "8,000.00" }).amount, 8000)
assert.equal(read({}, "[Action Required] Payment from Pat Payer is now available"), null, "the reminder is the same payment")
assert.equal(read({}, "Payment failed from Pat Payer"), null)
assert.equal(read({ description: "Clio Payment applied to trust request #1 for Cam Client" }), null, "Clio already has it under the client")
assert.equal(parseClioPayment("Payment submitted from Pat Payer", "nothing here"), null)

// ── Names ──
assert.equal(sameName("Brook B Client", "Brook Client"), true)
assert.equal(sameName("James D Client", "James Client Sr."), true)
assert.equal(sameName("Pat Payer", "Cam Client"), false)

// ── Whose payment ──
const lead = (o) => ({
  id: "1",
  client_first: "Cam",
  client_last: "Client",
  email: "cam@example.com",
  created_at: "2026-12-10T23:59:10Z",
  consulting_attorney: "Ann Attorney",
  status: "done",
  price: "125.00",
  amountPaid: "0.00",
  ...o,
})
const later = Date.parse("2026-12-11T12:00:00Z")
const who = (p, leads, taken = [], now = later) => {
  const m = matchPayment(p, leads, new Set(taken), now)
  return m && `${m.lead.id} ${m.how}`
}
const other = lead({ id: "2", client_first: "Other", client_last: "Person", email: "other@example.com" })
assert.equal(who(read(), [lead()]), "1 booking", "someone else's card, one booking fits")
assert.equal(who(read(), [lead(), other]), null, "two bookings fit: don't guess")
assert.equal(who(read(), [lead(), other], ["2"]), "1 booking", "the other one is already paid")
assert.equal(who(read(), [lead()], [], Date.parse("2026-12-11T00:05:00Z")), null, "wait for a second booking to show up")
assert.equal(who(read(), [lead({ price: "175.00" })]), null, "different price")
assert.equal(who(read(), [lead({ consulting_attorney: "Bea Barrister" })]), null, "different attorney")
assert.equal(who(read(), [lead({ amountPaid: "125.00" })]), null, "already paid in Acuity")
assert.equal(who(read({ description: "Payment for Cam Client's session" }), [lead(), other]), "1 description")
assert.equal(who(read({ description: "Cam Client and Other Person" }), [lead(), other]), null, "two clients named")
assert.equal(who(read({ payer: "Cam B Client" }), [lead(), other]), "1 payer")
assert.equal(who(read({ from: "cam@example.com" }), [lead({ email: "x@example.com, cam@example.com" }), other]), "1 payer", "same email, other name")
assert.equal(who(read({ from: "staff@mymodernlaw.com" }), [lead({ email: "staff@mymodernlaw.com", price: "1.00" })]), null, "a staff email isn't the client's")
assert.equal(who(read({ payer: "Cam Client" }), [lead({ id: "3", status: "canceled" }), lead()]), "1 payer", "rebooked: the live booking")

assert.equal(looksLikeConsult({ account: "Trust", description: "Deposit" }), false)
assert.equal(looksLikeConsult({ account: "Operating", description: "Payment" }), true)

// ── The note ──
const pay = {
  source: "clio",
  reference: "ABC123",
  payer: "Pat Payer",
  payer_email: "pat@example.com",
  amount: 125,
  description: null,
  card: null,
  paid_at: "2026-12-10T23:58:00Z",
  matched_by: "payer",
}
const note = paymentNote(pay, "Cam Client")
assert.equal(note.subject, "Payment: $125.00 from Pat Payer for Cam Client (Clio ABC123)")
assert.match(note.body, /different name/)
assert.match(note.body, /Added by the Modern Law dashboard/, "lib/grow-sync.ts skips its own notes by this line")
assert.doesNotMatch(paymentNote({ ...pay, payer: "Cam Client" }, "Cam Client").body, /different name/)
assert.match(paymentNote({ ...pay, source: "stripe", reference: "pi_1", payer: null }, "Cam Client").body, /look the payment up in Stripe/)

console.log("payments: all checks passed")
