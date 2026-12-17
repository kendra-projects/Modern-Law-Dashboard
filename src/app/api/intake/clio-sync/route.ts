import { NextResponse, type NextRequest } from "next/server"
import { getRole, canSeeIntake } from "@/lib/role"
import { createAdminClient } from "@/lib/supabase/admin"
import { syncLeadFromClio, syncOpenLeadsFromClio } from "@/lib/clio-sync"
import { syncOpenLeadsFromSlack, syncSlackPosts } from "@/lib/slack-sync"
import { syncGrowForLead, syncOpenLeadsFromGrow } from "@/lib/grow-sync"
import { runAutoIntake, runAutoIntakeForOpenLeads } from "@/lib/auto-intake"
import { runConflictSearch, runConflictSearchForOpenLeads } from "@/lib/conflict-search"
import { markLexiBooked } from "@/lib/lexi-followups"
import { onSafetyHold } from "@/lib/safety-hold"
import { checkReturningClient, RETURNING } from "@/lib/returning-client"
import { ACUITY_CONTACT_HIDDEN, hideAcuityContact } from "@/lib/acuity-hold-contact"
import { wakeBotFor, wakeBotIfWork } from "@/lib/bot"
import { syncPayments } from "@/lib/payments"
import { dailyCheck } from "@/lib/daily-check"

export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * Brings work staff did straight in Clio (contact, matter, portal, tasks) and
 * in Slack (the #initialconsultations post) back into the dashboard. Reads
 * both only. It also adds the booking note to the client's Clio Grow matter
 * once that matter exists (a note, never an edit), and, when AUTO_INTAKE is
 * on, retries the automatic intake steps (lib/auto-intake.ts). For a lead whose
 * conflict check is pending it runs the conflict search (lib/conflict-search.ts).
 * `?lead=<id>` syncs one lead (the lead page
 * calls this when it opens); without it, the open leads are synced in a batch.
 *
 * /api/intake is a public route (the Acuity webhook lives there), so this
 * checks its own callers: a scheduler with CRON_SECRET, or a signed-in
 * intake/admin user.
 */
async function allowed(request: NextRequest) {
  const secret = process.env.CRON_SECRET
  const auth = request.headers.get("authorization") ?? ""
  if (secret && auth === `Bearer ${secret}`) return true
  // No session reads as the "content" role, which can't see intake.
  return canSeeIntake(await getRole())
}

async function run(request: NextRequest) {
  if (!(await allowed(request))) return NextResponse.json({ ok: false, message: "Unauthorized." }, { status: 401 })

  const leadId = request.nextUrl.searchParams.get("lead")
  // The morning check (lib/daily-check.ts): only the 8 AM cron asks for it,
  // with CRON_SECRET, so opening the dashboard never posts it.
  const secret = process.env.CRON_SECRET
  const fromCron = Boolean(secret) && (request.headers.get("authorization") ?? "") === `Bearer ${secret}`
  const digest = fromCron && request.nextUrl.searchParams.get("digest") === "1"
  try {
    if (!leadId) {
      // One system's hiccup shouldn't hide what the others found.
      const [clio, slack, grow] = await Promise.all([
        syncOpenLeadsFromClio().catch(() => ({ checked: 0, changed: 0 })),
        syncOpenLeadsFromSlack().catch(() => ({ checked: 0, changed: 0 })),
        syncOpenLeadsFromGrow().catch(() => ({ checked: 0, changed: 0 })),
      ])
      // Then the automatic intake steps that couldn't run before (Clio down,
      // a Slack hiccup). After the sync, so they see what staff already did.
      // Payments go after the Grow sync too: their note needs the matter it found.
      const [auto, conflict, lexi, payments] = await Promise.all([
        runAutoIntakeForOpenLeads().catch(() => ({ checked: 0, ran: 0 })),
        runConflictSearchForOpenLeads().catch(() => ({ checked: 0, ran: 0, cleared: 0 })),
        markLexiBooked().catch(() => 0),
        syncPayments().catch(() => ({ noted: 0, asked: 0 })),
      ])
      // Matter fills Clio refused are retried on their own (api/intake/bot/fills).
      const changed = clio.changed + slack.changed + grow.changed + auto.ran + conflict.ran + conflict.cleared + lexi + payments.noted
      // A matter linked or a check cleared can make a lead ready for the bot.
      if (clio.changed || auto.ran || conflict.cleared) await wakeBotIfWork().catch(() => false)
      // After the sync and retries, so it lists only what is still missing.
      const morning = digest ? await dailyCheck().catch((e) => ({ error: e instanceof Error ? e.message : "failed" })) : null
      return NextResponse.json({
        ok: true,
        morning,
        checked: clio.checked,
        changed,
        slack,
        grow,
        auto,
        conflict,
        payments,
      })
    }

    const admin = createAdminClient()
    const { data: lead } = admin
      ? await admin
          .from("intake_leads")
          .select("id, client_first, client_last, email, phone, status, created_at, clio_client_contact_id, clio_matter_id, clio_portal_id, consulting_attorney")
          .eq("id", leadId)
          .maybeSingle()
      : { data: null }
    // A held lead whose Acuity reminders still go to the client (held before
    // this existed, or the last try failed): redirect them now.
    if (lead && admin && (await onSafetyHold(admin, lead.id))) {
      const { data: hidden } = await admin
        .from("intake_steps")
        .select("state")
        .eq("lead_id", lead.id)
        .eq("step_key", ACUITY_CONTACT_HIDDEN)
        .maybeSingle()
      if (!hidden || hidden.state === "failed") await hideAcuityContact(admin, lead.id, "Automatic").catch(() => "failed")
    }
    // A returning client with open matters: ask staff same case or new case (lib/returning-client.ts).
    if (lead && admin && !["canceled", "stopped", "failed", "done"].includes(lead.status)) {
      const { data: rows } = await admin.from("intake_steps").select("step_key, state, detail").eq("lead_id", lead.id).eq("step_key", RETURNING)
      await checkReturningClient(admin, lead, rows ?? []).catch(() => null)
    }
    if (!lead || ["stopped", "failed"].includes(lead.status)) return NextResponse.json({ ok: true, changes: [] })
    // A canceled lead only needs its Grow cancellation note.
    if (lead.status === "canceled") {
      const grow = await syncGrowForLead(lead.id).catch(() => [])
      return NextResponse.json({ ok: true, changes: grow.length ? ["grow"] : [] })
    }
    const [clio, slack, grow] = await Promise.all([
      syncLeadFromClio(lead).catch(() => []),
      syncSlackPosts([lead]).catch(() => []),
      syncGrowForLead(lead.id).catch(() => []),
    ])
    // After the sync, so both see the Clio records it linked.
    const [auto, conflict, lexi] = await Promise.all([
      runAutoIntake(lead.id).catch(() => null),
      runConflictSearch(lead.id).catch(() => null),
      markLexiBooked(lead.id).catch(() => 0),
    ])
    const autoChanged = Boolean(auto && auto.mode === "on" && (auto.done.length || auto.failed.length))
    // The sync may just have linked the matter (staff made it in Clio): the
    // portal and text can go now, not at the bot's next hourly run.
    if (clio.length || autoChanged || conflict?.cleared) await wakeBotFor(lead.id).catch(() => false)
    return NextResponse.json({
      ok: true,
      changes: [
        ...clio,
        ...(slack.length ? ["slack"] : []),
        ...(grow.length ? ["grow"] : []),
        ...(autoChanged ? ["auto"] : []),
        ...(conflict && (conflict.search || conflict.cleared) ? ["conflict"] : []),
        ...(lexi ? ["lexi"] : []),
      ],
    })
  } catch (e) {
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : "Sync failed" }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  return run(request)
}

export async function POST(request: NextRequest) {
  return run(request)
}
