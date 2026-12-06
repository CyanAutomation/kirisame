/** Sole staged destination for the canonical Soyuz preflight and canary policy. */
export const SOYUZ_CANARY_PUBLICATION_TARGET = {
  owner: "CyanAutomation",
  repository: "testacoda",
  baseRef: "main",
} as const;

/** Historical target retained only for the isolated legacy live-invoker path and fixtures. */
export const HISTORICAL_LIVE_CANARY_TARGET = {
  owner: "CyanAutomation",
  repository: "somatic",
  baseRef: "main",
} as const;

export const SOYUZ_CANARY_CALLER_ID = "soyuz" as const;
export const HISTORICAL_LIVE_CANARY_CALLER_ID = "kirisame-live-invoker" as const;
