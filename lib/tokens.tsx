"use client";

import { useSyncExternalStore } from "react";

import type { LaunchedToken } from "@/lib/agent";
import { robinhoodChain } from "@/lib/chain";

// Every token launched through the agent is published to Explore. The feed
// lives in this browser's localStorage (with an in-memory fallback); the feed
// shared by every visitor comes from the launch factory's TokenLaunched events
// on Robinhood Chain (api/launches.mjs). Bumping the version starts every
// browser with an empty list (v1: simulated launches, v2–v3: lists cleared on
// request, v4: Robinhood Chain launches, v5–v6: Elysium launches). The list is
// kept per chain.
const STORE_KEY = `zoza.tokens.v7.${robinhoodChain.id}`;
const OLD_KEYS = ["zoza.tokens.v1", "zoza.tokens.v2", "zoza.tokens.v3", "zoza.tokens.v4", "zoza.tokens.v5.99801", "zoza.tokens.v5.99901", "zoza.tokens.v6.99901"];
const EMPTY: LaunchedToken[] = [];

// drop earlier lists so they don't linger in storage
try {
  if (typeof localStorage !== "undefined") OLD_KEYS.forEach((k) => localStorage.removeItem(k));
} catch {}

let memory = "[]";
let cachedRaw: string | null = null;
let cached: LaunchedToken[] = EMPTY;
let fresh: string | null = null;
const listeners = new Set<() => void>();

function readRaw() {
  try {
    return localStorage.getItem(STORE_KEY) ?? memory;
  } catch {
    return memory;
  }
}

function getSnapshot() {
  const raw = readRaw();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    try {
      const list = JSON.parse(raw);
      cached = Array.isArray(list) ? list : EMPTY;
    } catch {
      cached = EMPTY;
    }
  }
  return cached;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  // keep other open tabs in sync
  const onStorage = (e: StorageEvent) => e.key === STORE_KEY && cb();
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

function publishToken(t: LaunchedToken) {
  const raw = JSON.stringify([...getSnapshot(), t]);
  memory = raw;
  try {
    localStorage.setItem(STORE_KEY, raw);
  } catch {}
  fresh = t.address;
  listeners.forEach((l) => l());
}

export function useTokens() {
  const tokens = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY);
  return { tokens, fresh, publish: publishToken };
}
