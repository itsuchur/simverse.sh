"use client";

import { useEffect } from "react";
import { useLocale } from "next-intl";

import { usePathname } from "~/i18n/navigation";
import type { CheckoutChannel } from "~/lib/checkout-channel";
import {
  captureAppEvent,
  isPosthogEnabled,
  setAnalyticsChannel,
} from "~/lib/posthog/browser";

/**
 * One `$pageview` per route. posthog-js fills `$current_url` and `$pathname`
 * from the browser, so the locale prefix stays in the URL.
 */
export function PostHogPageView({ channel }: { channel: CheckoutChannel }) {
  const pathname = usePathname();
  const locale = useLocale();

  useEffect(() => {
    if (!isPosthogEnabled()) {
      return;
    }
    setAnalyticsChannel(channel);
  }, [channel]);

  useEffect(() => {
    if (!isPosthogEnabled()) {
      return;
    }
    captureAppEvent("$pageview", { locale });
  }, [pathname, locale]);

  return null;
}
