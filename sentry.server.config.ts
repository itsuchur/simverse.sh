// This file configures the initialization of Sentry on the server.
// The config you add here will be used whenever the server handles a request.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/

import * as Sentry from "@sentry/nextjs";
import { SENTRY_DSN } from "./src/lib/sentry-dsn";
import { redactUnitpayTelemetry } from "./src/lib/unitpay-telemetry";

Sentry.init({
  beforeSend: redactUnitpayTelemetry,
  beforeSendTransaction: redactUnitpayTelemetry,
  beforeSendSpan: redactUnitpayTelemetry,
  beforeBreadcrumb: redactUnitpayTelemetry,
  dsn: SENTRY_DSN,

  // Define how likely traces are sampled. Adjust this value in production, or use tracesSampler for greater control.
  tracesSampleRate: 1,

  // Enable logs to be sent to Sentry
  enableLogs: true,

  dataCollection: {
    // To disable sending user data and HTTP bodies, uncomment the lines below. For more info visit:
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/configuration/options/#dataCollection
    // userInfo: false,
    // httpBodies: [],
  },
});
