import { NextResponse, type NextRequest } from "next/server"
import { parseClioPayment } from "@/lib/payment-match"
import { saveClioPayment, syncPayments } from "@/lib/payments"
import { createAdminClient } from "@/lib/supabase/admin"

export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * Clio's payment emails, passed on by Make ("Clio payment email → Slack
 * #client-agreements"), as form fields `subject` and `text`. The payment is
 * kept and noted on the client's Clio Grow matter (lib/payments.ts). Public
 * like the Acuity webhook, so the x-intake-secret header is the gate.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INTAKE_WEBHOOK_SECRET
  if (!secret || req.headers.get("x-intake-secret") !== secret) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  const admin = createAdminClient()
  if (!admin) return NextResponse.json({ error: "server not configured" }, { status: 500 })

  const form = await req.formData().catch(() => null)
  const payment = form && parseClioPayment(String(form.get("subject") ?? ""), String(form.get("text") ?? ""))
  if (!payment) return NextResponse.json({ ok: true, ignored: "not a payment to note" })
  try {
    await saveClioPayment(admin, payment)
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Couldn't keep the payment." }, { status: 500 })
  }
  // The payment is kept; a note that fails here goes with the next sync.
  const result = await syncPayments().catch(() => null)
  return NextResponse.json({ ok: true, reference: payment.confirmation, ...result })
}
