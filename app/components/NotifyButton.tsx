// app/components/NotifyButton.tsx
// "Turn on notifications" for the Farcaster / Base App Mini App.
// Renders nothing on the regular web (notifications need a Mini App host).
//
// Flow on click:
//   1. addMiniApp() if the app isn't added or notifications are off (host
//      shows its own prompt; the host then calls our webhook with a token),
//   2. Quick Auth token (proves the FID),
//   3. wallet signature over buildLinkMessage (proves the address),
//   4. POST /api/notify/link.

"use client";

import { useEffect, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";
import { useTranslations } from "next-intl";
import { buildLinkMessage } from "../../lib/notifyShared";
import { useLocaleSwitch } from "./I18nProvider";

type State = "hidden" | "idle" | "working" | "on" | "error";
const storeKey = (a: string) => `tc:notify:${a.toLowerCase()}`;

export default function NotifyButton() {
  const t = useTranslations("notify");
  const { locale } = useLocaleSwitch();
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [state, setState] = useState<State>("hidden");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { sdk } = await import("@farcaster/miniapp-sdk");
        if (!(await sdk.isInMiniApp().catch(() => false))) return;
        const ctx = await sdk.context;
        const linked = address && localStorage.getItem(storeKey(address));
        if (cancelled) return;
        setState(linked && ctx.client.notificationDetails ? "on" : "idle");
      } catch {
        // not in a Mini App host
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [address]);

  if (state === "hidden" || !address) return null;

  const enable = async () => {
    setState("working");
    setError("");
    try {
      const { sdk } = await import("@farcaster/miniapp-sdk");
      const ctx = await sdk.context;
      if (!ctx.client.added || !ctx.client.notificationDetails) {
        await sdk.actions.addMiniApp();
      }
      const { token } = await sdk.quickAuth.getToken();
      const issuedAt = new Date().toISOString();
      const signature = await signMessageAsync({
        message: buildLinkMessage(ctx.user.fid, address, issuedAt),
      });
      const res = await fetch("/api/notify/link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, address, issuedAt, signature, lang: locale }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      localStorage.setItem(storeKey(address), String(ctx.user.fid));
      setState("on");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(/reject|denied|cancel/i.test(msg) ? t("rejected") : msg);
      setState("error");
    }
  };

  if (state === "on") {
    return (
      <p className="dim" style={{ fontSize: 13, margin: "0 0 16px" }}>
        {t("on")}
      </p>
    );
  }

  return (
    <div className="surface" style={{ marginBottom: 16 }}>
      <p className="muted" style={{ fontSize: 13, lineHeight: 1.5, margin: "0 0 12px" }}>
        {t("pitch")}
      </p>
      <button
        type="button"
        onClick={enable}
        disabled={state === "working"}
        className="button-secondary"
        style={{ width: "100%" }}
      >
        {state === "working" ? t("working") : t("enable")}
      </button>
      {state === "error" && (
        <p style={{ color: "var(--error)", fontSize: 12, marginTop: 8 }}>{error}</p>
      )}
    </div>
  );
}
