"use client";
import { useEffect, useState } from "react";

type Info = { business: string; email: string; tubes: number | null; request: string | null; status: string; tracking: string | null; emailed: boolean };

export default function ShipPage({ params }: { params: { token: string } }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [err, setErr] = useState("");
  const [tracking, setTracking] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");

  useEffect(() => {
    fetch(`/api/sample/ship?token=${params.token}`).then((r) => r.json()).then((d) => {
      if (d.error) setErr(d.error); else { setInfo(d); setTracking(d.tracking || ""); }
    }).catch(() => setErr("Could not load this page."));
  }, [params.token]);

  async function ship() {
    setBusy(true); setErr("");
    const r = await fetch("/api/sample/ship", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: params.token, tracking }) });
    const d = await r.json(); setBusy(false);
    if (d.error) setErr(d.error); else setDone(d.emailed ? `Done. ${info?.business} was emailed their tracking. Expected around ${d.eta}.` : "Saved.");
  }

  const box: React.CSSProperties = { maxWidth: 520, margin: "40px auto", padding: 24, fontFamily: "system-ui, sans-serif", color: "#111" };
  if (err && !info) return <div style={box}><h2>{err}</h2></div>;
  if (!info) return <div style={box}>Loading…</div>;
  return (
    <div style={box}>
      <p style={{ color: "#0072BC", fontWeight: 700, letterSpacing: 1, fontSize: 13, margin: 0 }}>ACTIVE 10 FREE SAMPLES</p>
      <h1 style={{ fontSize: 26, margin: "6px 0 4px" }}>Ship {info.tubes ?? 3} tube{(info.tubes ?? 3) === 1 ? "" : "s"} to {info.business}</h1>
      <p style={{ color: "#555", marginTop: 0 }}>{info.email}</p>
      {info.request && <pre style={{ whiteSpace: "pre-wrap", background: "#f4f6f8", padding: 14, borderRadius: 10, fontFamily: "inherit", fontSize: 15 }}>{info.request}</pre>}
      {done ? <p style={{ background: "#e8f7ee", padding: 14, borderRadius: 10, fontWeight: 600 }}>{done}</p> : (
        <>
          {info.emailed && <p style={{ color: "#555" }}>Already marked shipped. You can still correct the tracking number.</p>}
          <label style={{ display: "block", fontWeight: 600, margin: "18px 0 6px" }}>USPS tracking number</label>
          <input value={tracking} onChange={(e) => setTracking(e.target.value)} inputMode="numeric" placeholder="9400…" style={{ width: "100%", padding: 14, fontSize: 18, borderRadius: 10, border: "1px solid #bbb", boxSizing: "border-box" }} />
          <button onClick={ship} disabled={busy} style={{ marginTop: 14, width: "100%", padding: 16, fontSize: 18, fontWeight: 700, color: "#fff", background: "#0072BC", border: 0, borderRadius: 10, opacity: busy ? 0.6 : 1 }}>{busy ? "Sending…" : "Shipped: email the customer"}</button>
          <p style={{ color: "#777", fontSize: 13 }}>No tracking number? Leave it blank and press the button.</p>
          {err && <p style={{ color: "#b00020", fontWeight: 600 }}>{err}</p>}
        </>
      )}
    </div>
  );
}
