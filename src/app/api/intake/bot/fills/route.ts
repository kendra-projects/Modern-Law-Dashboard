import { NextResponse, type NextRequest } from "next/server"
import { retryCalendarGuests, retryMatterFills } from "@/lib/auto-intake"
import { botAllowed } from "@/lib/bot-auth"
import { canSeeIntake, getRole } from "@/lib/role"

export const dynamic = "force-dynamic"
export const fetchCache = "force-no-store"
export const maxDuration = 60

/**
 * Retry the Clio matter fills Clio refused (lib/auto-intake.ts, retryMatterFills),
 * on their own so nothing else spends Clio's rate limit at the same time. The
 * bot's workflow calls it on every run with BOT_SECRET; staff can open it too.
 * The calendar invites still owed to approved intakes go first: they use Make
 * and Acuity, not Clio, and otherwise wait for someone to open the dashboard.
 */
async function run(request: NextRequest) {
  const started = Date.now()
  if (!botAllowed(request) && !canSeeIntake(await getRole()))
    return NextResponse.json({ ok: false, message: "Unauthorized." }, { status: 401 })
  try {
    const calendar = await retryCalendarGuests().catch(() => 0)
    const tried = await retryMatterFills(3, started + (maxDuration - 8) * 1000)
    return NextResponse.json({ ok: true, tried, calendar })
  } catch (e) {
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : "Couldn't retry the fills." }, { status: 500 })
  }
}

export const GET = run
export const POST = run
