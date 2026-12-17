"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { messages, type Lang } from "@/i18n/messages";
import { send } from "@/client/api";
import { JSON_TIMEOUT_MS } from "@/client/retry";
import { LangToggle } from "@/components/lang-toggle";
import Image from "next/image";
import { inputClass } from "@/components/ui/field";
import { buttonClass } from "@/components/ui/button";
import { Notice } from "@/components/ui/feedback";
import { Icon } from "@/components/ui/icons";

type Step = { kind: "phone" } | { kind: "code"; phone: string; devCode: string | null; whatsapp: boolean } | { kind: "company"; phone: string; code: string; companies: { id: string; name: string }[] };

async function post(url: string, body: unknown) {
  const res = await send(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, JSON_TIMEOUT_MS);
  // A reply that isn't JSON (a crash or timeout page) is a server problem, not "no connection".
  return (await res.json().catch(() => ({ ok: false, code: "UNKNOWN", status: res.status }))) as { ok: boolean; code?: string; [k: string]: unknown };
}

export function LoginForm({ initialLang, needsAccessCode }: { initialLang: Lang; needsAccessCode: boolean }) {
  const router = useRouter();
  const [lang, setLang] = useState<Lang>(initialLang);
  const t = messages(lang);
  const [step, setStep] = useState<Step>({ kind: "phone" });
  const [phone, setPhone] = useState("");
  const [accessCode, setAccessCode] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const showError = (c?: string, status?: unknown) => setError(`${t.err[c ?? "UNKNOWN"] ?? t.err.UNKNOWN}${typeof status === "number" ? ` (${status})` : ""}`);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch {
      showError("NETWORK");
    } finally {
      setBusy(false);
    }
  }

  const sendCode = () =>
    run(async () => {
      const r = await post("/api/auth/request", { phone, accessCode });
      if (!r.ok) return showError(r.code, r.status);
      setCode("");
      setStep({ kind: "code", phone: r.phone as string, devCode: (r.devCode as string | null) ?? null, whatsapp: r.channel === "whatsapp" });
    });

  const verify = (companyId?: string) =>
    run(async () => {
      const p = step.kind === "phone" ? phone : step.phone;
      const r = await post("/api/auth/verify", { phone: p, code: step.kind === "company" ? step.code : code, companyId });
      if (r.ok) {
        router.replace("/");
        router.refresh();
        return;
      }
      if (r.code === "CHOOSE_COMPANY") return setStep({ kind: "company", phone: p, code, companies: r.companies as { id: string; name: string }[] });
      showError(r.code, r.status);
    });

  const field = inputClass(false, "text-xl");
  const primary = buttonClass("primary", "lg", true);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Image src="/icons/icon-192.png" alt="" width={48} height={48} className="rounded-control shadow-card" priority />
          <h1 className="text-3xl font-bold text-brand">{t.appName}</h1>
        </div>
        <LangToggle lang={lang} onChange={(l) => { setLang(l); document.cookie = `ob_lang=${l}; path=/; max-age=31536000`; }} />
      </div>

      {step.kind === "phone" && (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); sendCode(); }}>
          <label className="block space-y-1.5">
            <span className="text-sm font-semibold text-ink-muted">{t.phoneLabel}</span>
            <input className={field} type="tel" inputMode="tel" autoComplete="tel" placeholder={t.phonePlaceholder} value={phone} onChange={(e) => setPhone(e.target.value)} required />
            <span className="block text-sm text-ink-subtle">{t.ui.login.willSend}</span>
          </label>
          {needsAccessCode && (
            <label className="block space-y-1.5">
              <span className="text-sm font-semibold text-ink-muted">{t.accessCodeLabel}</span>
              <input className={field} value={accessCode} onChange={(e) => setAccessCode(e.target.value)} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} required />
              <span className="block text-sm text-ink-subtle">{t.accessCodeHint}</span>
            </label>
          )}
          <button className={primary} disabled={busy}>{busy ? "…" : t.ui.login.cont}<Icon name="arrowRight" size={22} /></button>
        </form>
      )}

      {step.kind === "code" && (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); verify(); }}>
          <p className="text-ink-muted">
            {step.whatsapp ? t.codeSentWhatsApp : t.codeSentTo} <span className="num font-semibold text-ink">{step.phone}</span>
          </p>
          {step.whatsapp && <p className="text-sm text-ink-muted">{t.whatsappNoCode}</p>}
          {step.devCode && (
            <p className="rounded-card bg-status-pending-bg p-4 text-status-pending">
              {t.devCodeNote} <span className="font-mono text-2xl font-bold tracking-widest">{step.devCode}</span>
            </p>
          )}
          <label className="block space-y-1.5">
            <span className="text-sm font-semibold text-ink-muted">{t.codeLabel}</span>
            <input className={`${field} text-center font-mono text-3xl tracking-[.4em]`} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus required />
          </label>
          <button className={primary} disabled={busy || code.length !== 6}>{t.verify}</button>
          <button type="button" className={buttonClass("ghost", "md", true)} onClick={() => setStep({ kind: "phone" })}>{t.changeNumber}</button>
        </form>
      )}

      {step.kind === "company" && (
        <div className="space-y-3">
          <p className="text-lg font-semibold">{t.chooseCompany}</p>
          {step.companies.map((c) => (
            <button key={c.id} className={primary} disabled={busy} onClick={() => verify(c.id)}>{c.name}</button>
          ))}
        </div>
      )}

      {error && (
        <Notice tone="error" role="alert">
          {error}
        </Notice>
      )}
    </div>
  );
}
