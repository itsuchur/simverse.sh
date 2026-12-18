"use client";

import posthog from "posthog-js";

import { env } from "~/env";
import type { CheckoutChannel } from "~/lib/checkout-channel";

const ingestHost = "/ingest";

let initialized = false;

export function isPosthogEnabled() {
  return Boolean(env.NEXT_PUBLIC_POSTHOG_KEY);
}

/** Every later event carries `channel`, so web and Mini App funnels split. */
export function setAnalyticsChannel(channel: CheckoutChannel) {
  initPosthog();
  if (!initialized) {
    return;
  }
  posthog.register({ channel });
}

export function initPosthog() {
  const key = env.NEXT_PUBLIC_POSTHOG_KEY;
  if (!key || initialized || typeof window === "undefined") {
    return;
  }

  posthog.init(key, {
    api_host: ingestHost,
    ui_host: (env.NEXT_PUBLIC_POSTHOG_HOST ?? "").includes("eu.")
      ? "https://eu.posthog.com"
      : "https://us.posthog.com",
    person_profiles: "identified_only",
    capture_pageview: false,
    persistence: "localStorage",
    autocapture: true,
  });
  initialized = true;
}

export function captureAppEvent(
  event: string,
  properties?: Record<string, string | number | boolean | null | undefined>,
) {
  initPosthog();
  if (!initialized) {
    return;
  }
  posthog.capture(event, properties);
}

/** One Mini App open. `initialSource` is set once from the stored first touch. */
export function captureAppOpened(input: {
  source: string;
  startParam?: string;
  initialSource?: string | null;
}) {
  initPosthog();
  if (!initialized) {
    return;
  }
  posthog.capture("app_opened", {
    source: input.source,
    ...(input.startParam ? { start_param: input.startParam } : {}),
    $set: { latest_source: input.source },
    ...(input.initialSource
      ? { $set_once: { initial_source: input.initialSource } }
      : {}),
  });
}

export { posthog };
