"use client";
import { useCallback, useEffect, useState } from "react";
import { getJson, postJson } from "@/client/api";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/ui/field";

type Overview = {
  perFirm: { groupId: string; companyId: string; firm: string; waGroupId: string | null; subject: string | null; status: string; language: string; inviteLink: string | null; messagesIn: number; messagesOut: number; drafts: Record<string, number> }[];
  failures: Ev[];
  unrouted: { waGroupId: string | null; n: number; last: string }[];
  failedSends: { id: string; text: string; error: string | null; attempts: number; at: string }[];
  recent: (Ev & { drafts: { id: string; kind: string; state: string; flag: string | null; confidence: number | null }[] })[];
  firms: { id: string; name: string }[];
};
type Ev = { id: string; waMessageId: string | null; replyTo: string | null; type: string; state: string; outcome: string | null; attempts: number; lastError: string | null; waGroupId: string | null; sender: string | null; messageType: string | null; text: string | null; at: string; firm: string | null };
type Chat = { at: string; from: string | null; id: string | null; replyTo: string | null; text: string; outcome: string | null; state: string; agent: boolean }[];
type Fixture = { name: string; title: string; expect: string };

const when = (s: string) => new Date(s).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const card = "space-y-2 rounded-card bg-surface p-4 shadow-card";
const h2 = "text-sm font-semibold uppercase tracking-wide text-ink-subtle";

/** Who a simulated message is from: the firm's seeded roles, or a number that isn't a member. */
const SENDERS = [
  { value: "{owner}", label: "Owner" },
  { value: "{staff}", label: "Staff" },
  { value: "{supervisor}", label: "Supervisor" },
  { value: "{viewer}", label: "Viewer" },
  { value: "+919999999999", label: "Not a member (+91 99999 99999)" },
];

/** currentFirm: the admin's own firm, picked first in the simulator. */
export function AdminWhatsApp({ mode, currentFirm }: { mode: "live" | "simulator"; currentFirm?: string }) {
  const [data, setData] = useState<Overview | null>(null);
  const [firm, setFirm] = useState("");
  const [chat, setChat] = useState<Chat>([]);
  const [fixtures, setFixtures] = useState<Fixture[]>([]);
  const [last, setLast] = useState<string>("");
  const [text, setText] = useState("");
  const [from, setFrom] = useState("{owner}");
  const [replyTo, setReplyTo] = useState("");
  const [link, setLink] = useState({ companyId: "", waGroupId: "" });
  const [busy, setBusy] = useState(false);
  /** Simulate Meta's test number: messages sent one-to-one (WHATSAPP_DIRECT_TEST), from this member. */
  const [direct, setDirect] = useState(false);

  const load = useCallback(async () => {
    const r = await getJson<Overview>("/api/admin/whatsapp");
    if (r.ok) {
      setData(r);
      setFirm((f) => f || r.firms.find((x) => x.id === currentFirm)?.id || r.firms[0]?.id || "");
    }
  }, [currentFirm]);
  const loadChat = useCallback(async (companyId: string) => {
    if (mode !== "simulator" || !companyId) return;
    const r = await getJson<{ chat: Chat; fixtures: Fixture[] }>(`/api/whatsapp/simulate?companyId=${companyId}${direct ? `&direct=${encodeURIComponent(from)}` : ""}`);
    if (r.ok) {
      setChat(r.chat);
      setFixtures(r.fixtures);
    }
  }, [mode, direct, from]);
  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);
  useEffect(() => {
    const id = setTimeout(() => void loadChat(firm), 0);
    return () => clearTimeout(id);
  }, [firm, loadChat]);

  async function act(body: Record<string, unknown>) {
    setBusy(true);
    const r = await postJson<Record<string, unknown>>("/api/admin/whatsapp", body);
    setLast(JSON.stringify(r));
    setBusy(false);
    await load();
  }
  async function simulate(body: Record<string, unknown>) {
    setBusy(true);
    const r = await postJson<{ results: { status: number }[] }>("/api/whatsapp/simulate", { companyId: firm, direct, ...body });
    setLast(r.ok ? `webhook: ${r.results.map((x) => x.status).join(", ")}` : r.code);
    setBusy(false);
    await Promise.all([load(), loadChat(firm)]);
  }

  if (!data) return <main className="mx-auto w-full max-w-3xl p-4">Loading…</main>;
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 space-y-4 px-4 pt-4 pb-[calc(var(--tabbar-space)+1.5rem)] text-sm">
      <p className="rounded-card bg-sunken p-3">
        Mode: <b>{mode}</b>
        {mode === "simulator" && " · nothing goes to Meta; replies are captured below."}
      </p>

      <section className={card}>
        <h2 className={h2}>Groups (last 30 days)</h2>
        <table className="w-full text-left">
          <thead className="text-ink-subtle">
            <tr>
              <th>Firm</th>
              <th>Group</th>
              <th>In</th>
              <th>Out</th>
              <th>Drafts</th>
              <th>Lang</th>
            </tr>
          </thead>
          <tbody>
            {data.perFirm.map((g) => (
              <tr key={g.groupId} className="border-t border-line align-top">
                <td>{g.firm}</td>
                <td className="break-all">
                  {g.waGroupId ?? "(being created)"} {g.status !== "active" && <b className="text-danger">{g.status}</b>}
                  {g.inviteLink && (
                    <a className="block text-brand" href={g.inviteLink} target="_blank" rel="noreferrer">
                      invite link
                    </a>
                  )}
                </td>
                <td>{g.messagesIn}</td>
                <td>{g.messagesOut}</td>
                <td>{Object.entries(g.drafts).map(([k, v]) => `${k} ${v}`).join(", ") || "–"}</td>
                <td>
                  <button className="text-brand" onClick={() => act({ action: "language", groupId: g.groupId, language: g.language === "hi" ? "en" : "hi" })}>
                    {g.language}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
          <select className={inputClass()} value={link.companyId} onChange={(e) => setLink({ ...link, companyId: e.target.value })} aria-label="Firm">
            <option value="">Firm…</option>
            {data.firms.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          <input className={inputClass()} aria-label="Group id" placeholder="Group id (to link an existing API group)" value={link.waGroupId} onChange={(e) => setLink({ ...link, waGroupId: e.target.value })} />
          <Button size="md" variant="secondary" disabled={busy || !link.companyId || !link.waGroupId} onClick={() => act({ action: "link", ...link })}>
            Link
          </Button>
          <Button size="md" disabled={busy || !link.companyId} onClick={() => act({ action: "create", companyId: link.companyId })}>
            Create group
          </Button>
        </div>
      </section>

      <section className={card}>
        <div className="flex items-center justify-between">
          <h2 className={h2}>Failures</h2>
          <Button size="md" variant="secondary" disabled={busy} onClick={() => act({ action: "run" })}>
            Run due now
          </Button>
        </div>
        {!data.failures.length && !data.failedSends.length && <p className="text-ink-subtle">None.</p>}
        {data.failures.map((e) => (
          <div key={e.id} className="flex items-start justify-between gap-3 border-t border-line pt-2">
            <div>
              <b>{e.firm ?? "?"}</b> · {e.type} {e.messageType ?? ""} · {e.state} · try {e.attempts} · {when(e.at)}
              <div className="text-ink-subtle">{e.text}</div>
              <div className="text-danger break-all">{e.lastError}</div>
            </div>
            <Button size="md" variant="secondary" disabled={busy} onClick={() => act({ action: "retry", eventId: e.id })}>
              Retry
            </Button>
          </div>
        ))}
        {data.failedSends.map((o) => (
          <div key={o.id} className="border-t border-line pt-2">
            Send failed ×{o.attempts}: “{o.text.slice(0, 80)}” <span className="text-danger">{o.error}</span>
          </div>
        ))}
      </section>

      <section className={card}>
        <h2 className={h2}>Unknown groups</h2>
        {!data.unrouted.length && <p className="text-ink-subtle">None.</p>}
        {data.unrouted.map((u) => (
          <div key={u.waGroupId ?? "none"} className="flex justify-between border-t border-line pt-2">
            <span className="break-all">{u.waGroupId ?? "(not a group: 1:1 chat)"}</span>
            <span>
              {u.n} messages · last {when(u.last)}
            </span>
          </div>
        ))}
      </section>

      {mode === "simulator" && (
        <section className={card}>
          <h2 className={h2}>Simulator</h2>
          <select className={inputClass()} value={firm} onChange={(e) => setFirm(e.target.value)} aria-label="Firm to simulate">
            {data.firms.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={direct} onChange={(e) => setDirect(e.target.checked)} />
            One-to-one, as with Meta&apos;s test number (needs WHATSAPP_DIRECT_TEST=1). The chat shows the selected member&apos;s conversation.
          </label>
          <div className="grid gap-2 sm:grid-cols-2">
            {fixtures.map((f) => (
              <button key={f.name} disabled={busy} onClick={() => simulate({ fixture: f.name })} className="rounded-control border-2 border-line-strong bg-surface p-3 text-left active:bg-sunken disabled:opacity-50">
                <b>{f.title}</b>
                <span className="block text-ink-subtle">{f.expect}</span>
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2 border-t border-line pt-3">
            <select className={inputClass()} value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From">
              {SENDERS.map((p) => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </select>
            <input className={inputClass()} aria-label="Message" placeholder="Type a message…" value={text} onChange={(e) => setText(e.target.value)} />
            <input className={inputClass()} aria-label="Reply to message id" placeholder="Reply to message id (optional)" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} />
            <Button size="md" disabled={busy || !text.trim()} onClick={() => simulate({ message: { from, text, replyTo } }).then(() => setText(""))}>
              Send
            </Button>
          </div>
          {last && <p className="break-all text-ink-subtle" data-testid="sim-last">{last}</p>}
          <ol className="space-y-2 border-t border-line pt-3" data-testid="sim-chat">
            {chat.map((m, i) => (
              <li key={`${m.id}-${i}`} className={`max-w-[85%] rounded-card p-2 ${m.agent ? "ml-auto bg-brand-soft" : "bg-sunken"}`}>
                <div className="text-xs text-ink-subtle">
                  {m.from} · {when(m.at)} {m.replyTo && "· ↩︎ reply"} {m.outcome && `· ${m.outcome}`} {m.agent && `· ${m.state}`}
                </div>
                <div className="whitespace-pre-wrap">{m.text}</div>
                {m.id && (
                  <button className="text-xs text-brand" onClick={() => setReplyTo(m.id!)}>
                    reply to this
                  </button>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}

      <section className={card}>
        <h2 className={h2}>Recent events</h2>
        {data.recent.map((e) => (
          <div key={e.id} className="border-t border-line pt-2">
            <b>{e.firm ?? "–"}</b> · {e.type} {e.messageType ?? ""} · {e.state} · {e.outcome ?? ""} · {when(e.at)}
            {e.text && <div className="text-ink-subtle">“{e.text}”</div>}
            {(e.waMessageId || e.replyTo) && (
              <div className="break-all font-mono text-[11px] text-ink-subtle">
                {e.waMessageId ?? "–"}
                {e.replyTo ? ` ↩ ${e.replyTo}` : ""}
              </div>
            )}
            {e.drafts.map((d) => (
              <div key={d.id} className="pl-3 text-ink-subtle">
                draft: {d.kind} · {d.state} {d.flag ?? ""} · confidence {d.confidence ?? "–"}
              </div>
            ))}
          </div>
        ))}
      </section>
    </main>
  );
}
