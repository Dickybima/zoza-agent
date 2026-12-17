"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import type { LaunchedToken } from "@/lib/agent";
import { useTokens } from "@/lib/tokens";
import { pageHidden } from "@/lib/visible";

const REFRESH_MS = 60_000;

/**
 * Records a launch in Zoza's shared list (api/launches.mjs checks the
 * transaction on chain first). Best effort: a launch that isn't recorded still
 * shows in this browser, and Explore retries it on the next visit.
 */
export async function registerLaunch(tx: string): Promise<boolean> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return false;
  try {
    const r = await fetch("/api/launches", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tx }) });
    return r.ok;
  } catch {
    return false;
  }
}

// launches this page already tried to record, so a visit sends each at most once
const tried = new Set<string>();

/**
 * Every token launched through Zoza: the on-chain list from api/launches.mjs
 * (shared by every visitor) merged with this browser's own launches, which
 * show up instantly, before the next scan picks them up. Newest first.
 */
export function useAllLaunches() {
  const { tokens: local, fresh } = useTokens();
  const [remote, setRemote] = useState<LaunchedToken[]>([]);
  const [status, setStatus] = useState<"loading" | "ok" | "error">("loading");

  const localRef = useRef(local);
  useEffect(() => {
    localRef.current = local;
  }, [local]);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loaded = false;
    const load = async () => {
      try {
        if (loaded && pageHidden()) return;
        const r = await fetch("/api/launches");
        if (!r.ok) throw new Error(String(r.status));
        const data = (await r.json()) as { tokens: LaunchedToken[]; recorded?: boolean };
        loaded = true;
        const list = Array.isArray(data.tokens) ? data.tokens : [];
        if (live) {
          setRemote(list);
          setStatus("ok");
        }
        // this browser's launches the shared list doesn't have yet (e.g. made
        // before launches were recorded): record them now
        if (data.recorded) {
          const known = new Set(list.map((t) => t.address.toLowerCase()));
          for (const t of localRef.current) {
            if (known.has(t.address.toLowerCase()) || !t.tx || tried.has(t.tx)) continue;
            tried.add(t.tx);
            void registerLaunch(t.tx);
          }
        }
      } catch {
        // e.g. under `next dev`, which doesn't run the Vercel functions
        if (live) setStatus((s) => (s === "ok" ? s : "error"));
      } finally {
        if (live) timer = setTimeout(load, REFRESH_MS);
      }
    };
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);

  const tokens = useMemo(() => {
    const byAddress = new Map<string, LaunchedToken>();
    for (const t of remote) byAddress.set(t.address.toLowerCase(), t);
    // the browser's own record knows a few extras (exact launch time, launch speed)
    for (const t of local) {
      const k = t.address.toLowerCase();
      const r = byAddress.get(k);
      byAddress.set(k, r ? { ...r, ...t, logo: t.logo ?? r.logo, profile: t.profile ?? r.profile } : t);
    }
    return [...byAddress.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }, [remote, local]);

  return { tokens, fresh, status };
}
