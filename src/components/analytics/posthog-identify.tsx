"use client";

import { useEffect } from "react";

import { initPosthog, isPosthogEnabled, posthog } from "~/lib/posthog/browser";

/**
 * Ties the browser to the signed-in buyer. `distinctId` matches the id server
 * events use (`telegramId ?? userId`), so `order_paid` joins the same person.
 */
export function PostHogIdentify({
  distinctId,
  languageCode,
  isPremium,
  fingerprint,
}: {
  distinctId: string;
  languageCode: string | null;
  isPremium: boolean;
  fingerprint: string | null;
}) {
  useEffect(() => {
    if (!isPosthogEnabled()) {
      return;
    }

    initPosthog();
    posthog.identify(distinctId, {
      languageCode: languageCode ?? undefined,
      isPremium,
      fingerprint: fingerprint ?? undefined,
    });
  }, [distinctId, languageCode, isPremium, fingerprint]);

  return null;
}
