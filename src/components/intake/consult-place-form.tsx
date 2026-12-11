"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { Loader2, MapPin } from "lucide-react"
import { setConsultPlace } from "@/app/actions/intake-leads"
import { Button } from "@/components/ui/button"
import { METHODS, OFFICES } from "@/lib/intake"
import { cn } from "@/lib/utils"

type Method = (typeof METHODS)[number]["value"]
type Office = (typeof OFFICES)[number]["value"]

/**
 * Where the consult happens, when the booking has it wrong (booked as Zoom but
 * coming in person). Updates the lead, Acuity, the Slack post and the text.
 */
export function ConsultPlaceForm({ leadId, method, office }: { leadId: string; method: Method | null; office: string | null }) {
  const router = useRouter()
  const [open, setOpen] = React.useState(false)
  const [m, setM] = React.useState<Method>(method ?? "zoom")
  const [o, setO] = React.useState<Office | "">((OFFICES.find((x) => x.value === office)?.value ?? "") as Office | "")
  const [pending, startTransition] = React.useTransition()
  const [result, setResult] = React.useState<{ ok: boolean; message: string } | null>(null)

  if (!open)
    return (
      <div className="flex flex-col gap-1">
        <button type="button" onClick={() => setOpen(true)} className="self-start text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
          Wrong place? (Zoom, phone or in person)
        </button>
        {result && <p className={cn("text-xs", result.ok ? "text-success" : "text-destructive")}>{result.message}</p>}
      </div>
    )

  function run(e: React.FormEvent) {
    e.preventDefault()
    startTransition(async () => {
      const r = await setConsultPlace(leadId, m, m === "in_person" ? (o || null) : null)
      setResult(r)
      if (r.ok) setOpen(false)
      router.refresh()
    })
  }

  return (
    <form onSubmit={run} className="space-y-2 rounded-lg border border-dashed border-border px-3 py-2.5">
      <p className="text-xs text-muted-foreground">
        Where the consult really happens. The lead, Acuity&apos;s intake form and the Slack post change with it, and the confirmation text uses it if it hasn&apos;t gone out yet.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select value={m} onChange={(e) => setM(e.target.value as Method)} className="h-8 rounded-md border border-input bg-background px-2 text-xs">
          {METHODS.map((x) => (
            <option key={x.value} value={x.value}>{x.label}</option>
          ))}
        </select>
        {m === "in_person" && (
          <select value={o} onChange={(e) => setO(e.target.value as Office)} className="h-8 rounded-md border border-input bg-background px-2 text-xs">
            <option value="">Office…</option>
            {OFFICES.map((x) => (
              <option key={x.value} value={x.value}>{x.label}</option>
            ))}
          </select>
        )}
        <Button type="submit" size="sm" variant="outline" className="h-8 gap-1.5 text-xs" disabled={pending || (m === "in_person" && !o)}>
          {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <MapPin className="h-3.5 w-3.5" />}
          {pending ? "Saving…" : "Save place"}
        </Button>
        <button type="button" onClick={() => setOpen(false)} className="text-xs text-muted-foreground hover:text-foreground">Cancel</button>
      </div>
      {result && !result.ok && <p className="text-xs text-destructive">{result.message}</p>}
    </form>
  )
}
