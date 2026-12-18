import * as Sentry from "@sentry/node";

import { SENTRY_DSN } from "~/lib/sentry-dsn";
import { redactUnitpayTelemetry } from "~/lib/unitpay-telemetry";

/**
 * The poller runs outside Next.js, where `@sentry/nextjs` does not start a
 * client. Start it with the Node SDK; shared code that captures through
 * `@sentry/nextjs` reports to this client.
 */
Sentry.init({
  dsn: SENTRY_DSN,
  beforeSend: redactUnitpayTelemetry,
  beforeBreadcrumb: redactUnitpayTelemetry,
  initialScope: { tags: { service: "poller" } },
});
