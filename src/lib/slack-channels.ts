// Slack channels the intake posts to. No secrets here, so the lead page's
// client components can name the channel too.

/** #initialconsultations, where every booked consult is announced to the attorney. */
export const INITIAL_CONSULTS_CHANNEL = "C43JU08KG"
/** #clientadvocates: self-schedule alerts, and the free discovery sessions' consult post. */
export const CLIENT_ADVOCATES_CHANNEL = "C08B7R2BH2P"
/** #samedayconsults: a consult posted on the day it happens (Durfee, 2 Dec 2026). */
export const SAME_DAY_CONSULTS_CHANNEL = "CBHEKMYTD"

/** Acuity's "Free Discovery Session with Linda/Shane…" bookings. */
export const isDiscoveryType = (type: string | null | undefined) => /discovery session/i.test(type ?? "")

export type ConsultChannel = { id: string; name: string }

const azDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Phoenix" }).format(d)

/** The consult is today, Arizona time. */
export const consultIsToday = (consultAt: string | null | undefined, now = new Date()) =>
  Boolean(consultAt) && azDay(new Date(consultAt!)) === azDay(now)

/**
 * Where a booking's consult post goes: discovery sessions to #clientadvocates;
 * a consult that is today (Arizona time) when it's posted to #samedayconsults;
 * every other consult to #initialconsultations.
 */
export function consultChannel(type: string | null | undefined, consultAt?: string | null, now = new Date()): ConsultChannel {
  if (isDiscoveryType(type)) return { id: CLIENT_ADVOCATES_CHANNEL, name: "#clientadvocates" }
  if (consultIsToday(consultAt, now)) return { id: SAME_DAY_CONSULTS_CHANNEL, name: "#samedayconsults" }
  return { id: INITIAL_CONSULTS_CHANNEL, name: "#initialconsultations" }
}

/** A channel's name from its id, for a step logged with one ("#initialconsultations" when unknown). */
export const channelName = (id: string | null | undefined) =>
  id === CLIENT_ADVOCATES_CHANNEL ? "#clientadvocates" : id === SAME_DAY_CONSULTS_CHANNEL ? "#samedayconsults" : "#initialconsultations"
