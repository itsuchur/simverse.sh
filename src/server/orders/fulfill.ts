import { ensureRefund, recordCompletedRefund } from "~/server/refunds/store";
import "server-only";

import { hasEsimCredentials } from "~/lib/esim-provisioning";

import * as Sentry from "@sentry/nextjs";

import { clearCartIfRevisionMatches } from "~/server/cart";
import { db, isUniqueConstraintError } from "~/server/db";
import { consumePromoRedemption } from "~/server/promos/promo";
import {
  orderEsimAccessPackage,
  queryEsimAccessProfiles,
  queryEsimAccessProfilesByIccid,
  topUpEsimAccessProfile,
  type EsimAccessProfile,
} from "~/server/suppliers/esimaccess/order";
import {
  CARDLINK_PAYMENT_PROVIDER,
  CENT_PAYMENT_PROVIDER,
  PLATEGA_PAYMENT_PROVIDER,
  TRYBIT_PAYMENT_PROVIDER,
  XHUB_PAYMENT_PROVIDER,
  UNITPAY_PAYMENT_PROVIDER,
  PAYPAL_PAYMENT_PROVIDER,
  CODAPAY_PAYMENT_PROVIDER,
  orderStatus,
  paymentStatus,
  STARS_PAYMENT_PROVIDER,
} from "~/lib/order-status";
import { projectEsimSnapshot } from "~/lib/esim-lifecycle";
import { isEsimLifecycleStatus } from "~/lib/esim-status";
import { reportedAcquisitionSource } from "~/lib/acquisition-source";
import {
  captureServerEvent,
  recordEsimFulfillment,
} from "~/lib/posthog/server";
import { notifyBuyerEsimDelivery } from "~/server/telegram/esim-delivery";
import { notifyBuyerTopupApplied } from "~/server/telegram/topup-notice";
import {
  processPendingRefund,
  requestIssueFailedRefund,
  requestTopupBalanceRefund,
  requestTopupRefund,
} from "~/server/orders/topup-refund";
import { confirmInsufficientBalanceFailure } from "~/server/suppliers/esimaccess/balance-check";
import { EsimAccessApiError } from "~/server/suppliers/esimaccess/error";
import { refundStatus } from "~/lib/refund-status";

export {
  CARDLINK_PAYMENT_PROVIDER,
  CENT_PAYMENT_PROVIDER,
  PLATEGA_PAYMENT_PROVIDER,
  TRYBIT_PAYMENT_PROVIDER,
  XHUB_PAYMENT_PROVIDER,
  UNITPAY_PAYMENT_PROVIDER,
  PAYPAL_PAYMENT_PROVIDER,
  CODAPAY_PAYMENT_PROVIDER,
  orderStatus,
  paymentStatus,
  STARS_PAYMENT_PROVIDER,
};

/**
 * How long an `ordering` claim is trusted before another worker may retry the
 * supplier order. Must exceed ESIMACCESS_TIMEOUT_MS (src/server/suppliers/
 * esimaccess/client.ts) by a wide margin so a reclaim never overlaps a request
 * that is still in flight.
 */
const STALE_SUPPLIER_CLAIM_MS = 5 * 60_000;

/** Payment states in which a confirmed charge may still be applied. */
const CHARGEABLE_PAYMENT_STATUSES: string[] = [
  paymentStatus.pending,
  paymentStatus.failed,
];

/** Order states from which a delivered profile can be attached. */
const ISSUABLE_ORDER_STATUSES: string[] = [
  orderStatus.paid,
  orderStatus.ordering,
  orderStatus.failed,
  orderStatus.issued,
];

/** Top-up is refused once the profile has expired or been cancelled. */
const TOPUP_BLOCKED_STATUSES = new Set([
  "USED_EXPIRED",
  "UNUSED_EXPIRED",
  "CANCEL",
  "REVOKED",
]);

type OrderRow = {
  id: bigint;
  orderUuid: string;
  userId: string;
  resellerPlanId: string;
  resellerOrderId: string | null;
  status: string;
  esimIccid: string | null;
  esimActivationCode?: string | null;
  esimSmdpAddress?: string | null;
  topupOfOrderId?: bigint | null;
};

async function applyProfile(
  orderId: bigint,
  profile: EsimAccessProfile,
  extra?: { resellerOrderId?: string },
) {
  if (
    !hasEsimCredentials({
      esimIccid: profile.iccid,
      esimActivationCode: profile.ac,
      esimSmdpAddress: profile.smdpAddress,
    })
  )
    return;
  const result = await db.order.updateMany({
    where: {
      id: orderId,
      OR: [
        { status: { not: orderStatus.issued } },
        { esimActivationCode: null },
        { esimIccid: null },
        { esimSmdpAddress: null },
      ],
      status: { in: ISSUABLE_ORDER_STATUSES },
      paymentStatus: paymentStatus.paid,
    },
    data: {
      status: orderStatus.issued,
      failureReason: null,
      issuedAt: new Date(),
      esimIccid: profile.iccid,
      esimStatus:
        profile.esimStatus && isEsimLifecycleStatus(profile.esimStatus)
          ? profile.esimStatus
          : undefined,
      esimSmdpStatus: profile.smdpStatus,
      esimActivationCode: profile.ac,
      esimQrUrl: profile.qrCodeUrl,
      esimSmdpAddress: profile.smdpAddress,
      ...(extra?.resellerOrderId
        ? { resellerOrderId: extra.resellerOrderId }
        : {}),
    },
  });
  if (result.count === 0) {
    return;
  }

  const updated = await db.order.findUnique({
    where: { id: orderId },
    include: { user: { select: { telegramId: true } } },
  });
  if (!updated) {
    return;
  }

  await notifyBuyerEsimDelivery(orderId);
  recordEsimFulfillment({
    outcome: "issued",
    kind: "issue",
    distinctId: updated.user.telegramId ?? updated.userId,
    orderUuid: updated.orderUuid,
    packageCode: updated.resellerPlanId,
  });
}

async function recordFulfillmentForUser(input: {
  userId: string;
  orderUuid: string;
  packageCode: string;
  outcome: "issued" | "failed";
  kind: "issue" | "topup";
  failureReason?: string;
}) {
  const user = await db.user.findUnique({
    where: { id: input.userId },
    select: { telegramId: true },
  });
  recordEsimFulfillment({
    outcome: input.outcome,
    kind: input.kind,
    distinctId: user?.telegramId ?? input.userId,
    orderUuid: input.orderUuid,
    packageCode: input.packageCode,
    failureReason: input.failureReason,
  });
}

async function refundUnfulfilledTopup(
  order: {
    id: bigint;
    userId: string;
    orderUuid: string;
    resellerPlanId: string;
  },
  uncertainSupplierOutcome: boolean,
) {
  const claimed = await requestTopupRefund(order.id, uncertainSupplierOutcome);
  if (!claimed) return;
  await recordFulfillmentForUser({
    userId: order.userId,
    orderUuid: order.orderUuid,
    packageCode: order.resellerPlanId,
    outcome: "failed",
    kind: "topup",
    failureReason: uncertainSupplierOutcome
      ? "topup_outcome_unknown"
      : "topup_parent_unavailable",
  });
}

const AMOUNT_MISMATCH_REASON =
  "Captured payment amount does not match the order. Manual refund required.";

/** Money was captured, but not for this order's price. A person refunds it. */
export async function holdCapturedPaymentMismatch(input: {
  provider: string;
  orderUuid: string;
  chargeId: string;
}) {
  const held = await db.order.updateMany({
    where: {
      orderUuid: input.orderUuid,
      paymentProvider: input.provider,
      paymentChargeId: null,
      paymentStatus: { in: [paymentStatus.pending, paymentStatus.failed] },
      status: { in: [orderStatus.created, orderStatus.failed] },
    },
    data: {
      paymentStatus: paymentStatus.paid,
      paymentChargeId: input.chargeId,
      paidAt: new Date(),
      status: orderStatus.refundRequired,
      failureReason: "amount_mismatch",
    },
  });
  if (!held.count) return;

  const order = await db.order.findUnique({
    where: { orderUuid: input.orderUuid },
    include: { user: { select: { telegramId: true } } },
  });
  if (!order) return;

  const refund = await ensureRefund(order, {
    source: "automatic",
    reason: AMOUNT_MISMATCH_REASON,
  });
  await db.refund.update({
    where: { id: refund.id },
    data: {
      status: refundStatus.manualReview,
      failureCode: "amount_mismatch",
    },
  });

  {
    try {
      await clearCartIfRevisionMatches(order.userId, order.cartRevision);
    } catch (error) {
      Sentry.captureException(error, {
        tags: { component: "cart", reason: "clear_failed" },
      });
    }
  }
}

async function completeAppliedTopup(order: {
  id: bigint;
  userId: string;
  orderUuid: string;
  resellerPlanId: string;
}) {
  const issued = await db.order.updateMany({
    where: {
      id: order.id,
      topupOfOrderId: { not: null },
      paymentStatus: paymentStatus.paid,
      esimIccid: null,
      status: {
        in: [orderStatus.paid, orderStatus.ordering, orderStatus.failed],
      },
    },
    data: {
      status: orderStatus.issued,
      failureReason: null,
      issuedAt: new Date(),
    },
  });
  if (!issued.count) return;
  await recordIssuedTopup(order);
}

async function recordIssuedTopup(order: {
  id: bigint;
  userId: string;
  orderUuid: string;
  resellerPlanId: string;
}) {
  await recordFulfillmentForUser({
    userId: order.userId,
    orderUuid: order.orderUuid,
    packageCode: order.resellerPlanId,
    outcome: "issued",
    kind: "topup",
  });
  await notifyBuyerTopupApplied(order.id);
}

function captureOrderPaid(input: {
  distinctId: string | null | undefined;
  orderUuid: string;
  paymentProvider: string;
  priceAmount: bigint;
  currency: string;
  acquisitionSource: string;
}) {
  captureServerEvent({
    event: "order_paid",
    distinctId: input.distinctId,
    orderUuid: input.orderUuid,
    properties: {
      paymentProvider: input.paymentProvider,
      priceAmount: input.priceAmount.toString(),
      currency: input.currency,
      acquisitionSource: input.acquisitionSource,
    },
  });
}

function alertSecondCharge(input: {
  provider: string;
  orderUuid: string;
  existingChargeId: string | null;
  incomingChargeId: string;
}) {
  Sentry.captureMessage("Duplicate payment charge for already-paid order", {
    level: "error",
    tags: { component: input.provider, reason: "second_charge" },
    extra: {
      orderUuid: input.orderUuid,
      existingChargeId: input.existingChargeId,
      incomingChargeId: input.incomingChargeId,
    },
  });
}

export async function syncEsimProfile(order: OrderRow) {
  if (order.status === orderStatus.issued && hasEsimCredentials(order)) {
    return;
  }
  if (!order.resellerOrderId) {
    return;
  }

  let profiles: EsimAccessProfile[];
  try {
    profiles = await queryEsimAccessProfiles(order.resellerOrderId);
  } catch (error) {
    // The supplier accepted the batch and is still allocating the profile.
    // Leave the order in `ordering` for the ready callback or the next pass.
    if (error instanceof EsimAccessApiError && error.code === "200010") {
      return;
    }
    throw error;
  }
  const profile = profiles[0];
  if (!profile) {
    return;
  }

  await applyProfile(order.id, profile);
}

async function claimSupplierOrder(orderId: bigint): Promise<boolean> {
  const claimed = await db.order.updateMany({
    where: {
      id: orderId,
      resellerOrderId: null,
      status: orderStatus.paid,
      paymentStatus: paymentStatus.paid,
    },
    data: {
      status: orderStatus.ordering,
    },
  });
  if (claimed.count > 0) {
    return true;
  }

  const staleBefore = new Date(Date.now() - STALE_SUPPLIER_CLAIM_MS);
  const reclaimed = await db.order.updateMany({
    where: {
      id: orderId,
      resellerOrderId: null,
      status: { in: [orderStatus.ordering, orderStatus.failed] },
      paymentStatus: paymentStatus.paid,
      updatedAt: { lt: staleBefore },
    },
    data: {
      status: orderStatus.ordering,
      updatedAt: new Date(),
    },
  });
  return reclaimed.count > 0;
}

export async function placeSupplierOrder(
  order: OrderRow,
  options?: { queryProfile?: boolean },
) {
  const queryProfile = options?.queryProfile !== false;
  const stored = await db.order.findUnique({ where: { id: order.id } });
  if (stored?.status === orderStatus.refundPending) {
    await processPendingRefund(stored.id);
    return;
  }
  if (stored?.topupOfOrderId) {
    await placeSupplierTopup(stored);
    return;
  }

  if (order.resellerOrderId) {
    if (queryProfile) await syncEsimProfile(order);
    return;
  }

  const claimed = await claimSupplierOrder(order.id);
  if (!claimed) {
    const current = await db.order.findUnique({ where: { id: order.id } });
    if (current?.resellerOrderId && queryProfile) {
      await syncEsimProfile(current);
    }
    return;
  }

  try {
    // Supplier contract: duplicate transactionId is the same request, including
    // retries after a timeout. Never generate another ID for this paid order.
    // https://docs.esimaccess.com/ (Order Profiles)
    const result = await orderEsimAccessPackage({
      transactionId: order.orderUuid,
      packageCode: order.resellerPlanId,
      // Do not let a supplier price change spend another invoice's reservation.
      amount: Number(stored?.costAmount),
    });

    // A GOT_RESOURCE webhook may have attached a supplier order while this
    // request was in flight; never overwrite it.
    const attached = await db.order.updateMany({
      where: { id: order.id, resellerOrderId: null },
      data: {
        resellerOrderId: result.orderNo,
        status: orderStatus.ordering,
        resellerRawResponse: result,
      },
    });
    const current = await db.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    if (attached.count === 0 && current.resellerOrderId !== result.orderNo) {
      Sentry.captureMessage("Duplicate supplier order for one paid order", {
        level: "fatal",
        tags: { component: "esimaccess", reason: "duplicate_supplier_order" },
        extra: {
          orderUuid: order.orderUuid,
          storedOrderNo: current.resellerOrderId,
          extraOrderNo: result.orderNo,
        },
      });
    }

    if (queryProfile) {
      try {
        await syncEsimProfile(current);
      } catch (error) {
        Sentry.captureException(error, {
          tags: { component: "esimaccess", reason: "query_failed" },
          extra: { orderUuid: order.orderUuid },
        });
      }
    }
  } catch (error) {
    Sentry.captureException(error, {
      level: "fatal",
      tags: { component: "esimaccess", reason: "order_failed" },
      extra: { orderUuid: order.orderUuid, packageCode: order.resellerPlanId },
    });

    if (error instanceof EsimAccessApiError && error.code === "200007") {
      const current = await db.order.findUnique({ where: { id: order.id } });
      if (
        current &&
        (await confirmInsufficientBalanceFailure({
          resellerOrderId: current.resellerOrderId,
          esimIccid: current.esimIccid,
          costAmount: current.costAmount,
          topupOfOrderId: current.topupOfOrderId,
        }))
      ) {
        if (await requestIssueFailedRefund(order.id)) {
          await recordFulfillmentForUser({
            userId: order.userId,
            orderUuid: order.orderUuid,
            packageCode: order.resellerPlanId,
            outcome: "failed",
            kind: "issue",
            failureReason: "supplier_balance_insufficient",
          });
        }
        return;
      }
      // Balance recovered or check uncertain: leave ordering/paid for recovery.
      return;
    }

    const failureReason =
      error instanceof Error ? error.message : "order_failed";
    const failed = await db.order.updateMany({
      where: {
        id: order.id,
        resellerOrderId: null,
        esimIccid: null,
        status: { in: [orderStatus.ordering, orderStatus.paid] },
      },
      data: {
        status: orderStatus.failed,
        failureReason,
      },
    });
    if (failed.count > 0) {
      await recordFulfillmentForUser({
        userId: order.userId,
        orderUuid: order.orderUuid,
        packageCode: order.resellerPlanId,
        outcome: "failed",
        kind: "issue",
        failureReason,
      });
    }
  }
}

async function placeSupplierTopup(order: {
  id: bigint;
  orderUuid: string;
  userId: string;
  resellerPlanId: string;
  status: string;
  costAmount: bigint | null;
  topupOfOrderId: bigint | null;
  topupPeriodDays: number | null;
}) {
  if (order.status === orderStatus.refundPending) {
    await processPendingRefund(order.id);
    return;
  }
  if (order.status === orderStatus.issued || order.topupOfOrderId === null) {
    return;
  }

  const claimed = await claimSupplierOrder(order.id);
  if (!claimed) return;

  try {
    let parent = await db.order.findUnique({
      where: { id: order.topupOfOrderId },
    });
    if (parent?.userId !== order.userId || !parent.esimIccid) {
      await refundUnfulfilledTopup(order, order.status !== orderStatus.paid);
      return;
    }

    let esimTranNo: string | undefined;
    if (parent.resellerOrderId) {
      const parentIccid = parent.esimIccid;
      const profiles = await queryEsimAccessProfiles(parent.resellerOrderId);
      const profile = profiles.find((row) => row.iccid === parentIccid);
      if (!profile) throw new Error("topup_parent_profile_missing");
      esimTranNo = profile.esimTranNo;
      // Refresh before deciding expiry: a prior timed-out top-up may already
      // have extended this profile at the supplier.
      const snapshot = projectEsimSnapshot(parent, {
        source: "query",
        observedAt: new Date(),
        esimStatus: profile.esimStatus,
        smdpStatus: profile.smdpStatus,
        activateTime: profile.activateTime,
        expiredTime: profile.expiredTime,
        totalVolume: profile.totalVolume,
        orderUsage: profile.orderUsage,
      });
      parent = await db.order.update({
        where: { id: parent.id },
        data: snapshot,
      });
      if (profile.transactionIds?.includes(order.orderUuid)) {
        await completeAppliedTopup(order);
        return;
      }
    } else if (order.status !== orderStatus.paid && parent.esimIccid) {
      // A lost top-up response leaves no supplier order id. The profile query
      // is the record that this transaction was already applied. A failed
      // lookup must not hide a later expiry refund.
      const parentIccid = parent.esimIccid;
      try {
        const profiles = await queryEsimAccessProfilesByIccid(parentIccid);
        const profile = profiles.find((row) => row.iccid === parentIccid);
        if (profile?.transactionIds?.includes(order.orderUuid)) {
          const snapshot = projectEsimSnapshot(parent, {
            source: "query",
            observedAt: new Date(),
            esimStatus: profile.esimStatus,
            smdpStatus: profile.smdpStatus,
            activateTime: profile.activateTime,
            expiredTime: profile.expiredTime,
            totalVolume: profile.totalVolume,
            orderUsage: profile.orderUsage,
          });
          if (Object.keys(snapshot).length > 0) {
            await db.order.update({ where: { id: parent.id }, data: snapshot });
          }
          await completeAppliedTopup(order);
          return;
        }
      } catch (error) {
        Sentry.captureException(error, {
          tags: {
            component: "esimaccess",
            reason: "topup_replay_query_failed",
          },
          extra: { orderUuid: order.orderUuid },
        });
      }
    }
    const parentStatus = parent?.esimStatus;
    const expiredAt = parent?.expiresAt?.getTime();
    if (
      parent?.userId !== order.userId ||
      !parent?.esimIccid ||
      (parentStatus != null && TOPUP_BLOCKED_STATUSES.has(parentStatus)) ||
      (expiredAt !== undefined && expiredAt <= Date.now())
    ) {
      await refundUnfulfilledTopup(order, order.status !== orderStatus.paid);
      return;
    }
    if (order.costAmount === null) {
      throw new Error("topup_amount_missing");
    }

    const result = await topUpEsimAccessProfile({
      ...(esimTranNo ? { esimTranNo } : { iccid: parent.esimIccid }),
      packageCode: order.resellerPlanId,
      transactionId: order.orderUuid,
      amount: Number(order.costAmount),
      ...(order.topupPeriodDays !== null
        ? { periodNum: order.topupPeriodDays }
        : {}),
    });

    const patch = projectEsimSnapshot(
      {
        esimStatus: parent.esimStatus,
        esimSmdpStatus: parent.esimSmdpStatus,
        firstActivatedAt: parent.firstActivatedAt,
        dataTotalBytes: parent.dataTotalBytes,
        dataUsedBytes: parent.dataUsedBytes,
        expiresAt: parent.expiresAt,
        usageSyncedAt: parent.usageSyncedAt,
      },
      {
        source: "query",
        observedAt: new Date(),
        expiredTime: result.expiredTime ?? null,
        totalVolume: result.totalVolume ?? null,
        orderUsage: result.orderUsage ?? null,
      },
    );
    if (Object.keys(patch).length > 0) {
      await db.order.update({ where: { id: parent.id }, data: patch });
    }

    const issued = await db.order.updateMany({
      where: {
        id: order.id,
        resellerOrderId: null,
        esimIccid: null,
        status: orderStatus.ordering,
      },
      data: {
        status: orderStatus.issued,
        failureReason: null,
        issuedAt: new Date(),
        resellerRawResponse: result,
      },
    });
    if (issued.count > 0) {
      await recordIssuedTopup(order);
    }
  } catch (error) {
    if (error instanceof EsimAccessApiError && error.code === "200002") {
      // The profile can expire after our query, while the top-up is in flight.
      // On a retry, an earlier unknown outcome still needs reconciliation.
      await refundUnfulfilledTopup(order, order.status !== orderStatus.paid);
      return;
    }
    if (error instanceof EsimAccessApiError && error.code === "200007") {
      const current = await db.order.findUnique({ where: { id: order.id } });
      if (
        current &&
        (await confirmInsufficientBalanceFailure({
          resellerOrderId: current.resellerOrderId,
          esimIccid: current.esimIccid,
          costAmount: current.costAmount,
          topupOfOrderId: current.topupOfOrderId,
        }))
      ) {
        if (await requestTopupBalanceRefund(order.id)) {
          await recordFulfillmentForUser({
            userId: order.userId,
            orderUuid: order.orderUuid,
            packageCode: order.resellerPlanId,
            outcome: "failed",
            kind: "topup",
            failureReason: "supplier_balance_insufficient",
          });
        }
        return;
      }
      // Balance recovered or check uncertain: leave ordering/paid for recovery.
      return;
    }
    Sentry.captureException(error, {
      level: "fatal",
      tags: { component: "esimaccess", reason: "topup_failed" },
      extra: { orderUuid: order.orderUuid, packageCode: order.resellerPlanId },
    });
    const failureReason =
      error instanceof Error ? error.message : "topup_failed";
    const failed = await db.order.updateMany({
      where: {
        id: order.id,
        resellerOrderId: null,
        esimIccid: null,
        status: { in: [orderStatus.ordering, orderStatus.paid] },
      },
      data: {
        status: orderStatus.failed,
        failureReason,
      },
    });
    if (failed.count > 0) {
      await recordFulfillmentForUser({
        userId: order.userId,
        orderUuid: order.orderUuid,
        packageCode: order.resellerPlanId,
        outcome: "failed",
        kind: "topup",
        failureReason,
      });
    }
  }
}

async function supersedePendingDrafts(
  order: {
    id: bigint;
    userId: string;
    resellerPlanId: string;
    topupOfOrderId?: bigint | null;
  },
  provider: string,
) {
  await db.order.updateMany({
    where: {
      userId: order.userId,
      id: { not: order.id },
      paymentProvider: provider,
      paymentStatus: paymentStatus.pending,
      status: orderStatus.created,
      resellerPlanId: order.resellerPlanId,
      topupOfOrderId: order.topupOfOrderId ?? null,
    },
    data: {
      status: orderStatus.failed,
      paymentStatus: paymentStatus.failed,
      failureReason: "superseded",
    },
  });
}

async function findOrderByCharge(provider: string, chargeId: string) {
  return db.order.findFirst({
    where: {
      paymentProvider: provider,
      paymentChargeId: chargeId,
    },
    include: { user: { select: { telegramId: true } } },
  });
}

async function markOrderPaid(input: {
  orderId: bigint;
  provider: string;
  chargeId: string;
}) {
  const result = await db.order.updateMany({
    where: {
      id: input.orderId,
      paymentProvider: input.provider,
      paymentChargeId: null,
      paymentStatus: { in: CHARGEABLE_PAYMENT_STATUSES },
    },
    data: {
      paymentStatus: paymentStatus.paid,
      paymentChargeId: input.chargeId,
      paidAt: new Date(),
      status: orderStatus.paid,
      failureReason: null,
    },
  });
  if (result.count === 0) {
    return null;
  }
  await consumePromoRedemption(input.orderId);
  return db.order.findUniqueOrThrow({
    where: { id: input.orderId },
    include: { user: { select: { telegramId: true } } },
  });
}

async function continueFulfillment(order: OrderRow, provider: string) {
  await supersedePendingDrafts(order, provider);
  // Payment is already stored. Place the supplier order in this request so
  // issuance starts, and read the profile later: the supplier sends
  // ORDER_STATUS / GOT_RESOURCE when the resource exists, and recovery queries
  // anything still waiting. Querying here races that allocation (error 200010).
  await placeSupplierOrder(order, { queryProfile: false });
}

async function fulfillPayment(input: {
  provider: string;
  orderUuid: string;
  chargeId: string;
  telegramId?: string | null;
  validate?: (order: { priceAmount: bigint; currency: string }) => boolean;
}) {
  const alreadyCharged = await findOrderByCharge(
    input.provider,
    input.chargeId,
  );
  if (alreadyCharged) {
    if (alreadyCharged.paymentStatus !== paymentStatus.paid) return;
    if (alreadyCharged.status === orderStatus.refundRequired) return;
    await consumePromoRedemption(alreadyCharged.id);
    await continueFulfillment(alreadyCharged, input.provider);
    return;
  }

  const order = await db.order.findUnique({
    where: { orderUuid: input.orderUuid },
    include: {
      user: { select: { telegramId: true, acquisitionSource: true } },
    },
  });
  if (!order) {
    return;
  }
  if (order.paymentProvider !== input.provider) {
    return;
  }

  const telegramId = input.telegramId ?? order.user.telegramId;

  if (order.paymentStatus === paymentStatus.paid) {
    if (order.status === orderStatus.refundRequired) return;
    if (order.paymentChargeId === input.chargeId) {
      await consumePromoRedemption(order.id);
      await continueFulfillment(order, input.provider);
      return;
    }
    alertSecondCharge({
      provider: input.provider,
      orderUuid: order.orderUuid,
      existingChargeId: order.paymentChargeId,
      incomingChargeId: input.chargeId,
    });
    return;
  }

  if (
    order.paymentChargeId !== null ||
    !CHARGEABLE_PAYMENT_STATUSES.includes(order.paymentStatus)
  ) {
    return;
  }

  if (input.validate && !input.validate(order)) {
    return;
  }

  // The draft was closed (superseded, expired, provider FAIL callback) but the
  // customer still completed the invoice we issued: honour the payment.
  if (order.paymentStatus === paymentStatus.failed) {
    Sentry.captureMessage("Payment received for a failed order; fulfilling", {
      level: "warning",
      tags: { component: input.provider, reason: "revived_order" },
      extra: {
        orderUuid: order.orderUuid,
        failureReason: order.failureReason,
        chargeId: input.chargeId,
      },
    });
  }

  try {
    const paid = await markOrderPaid({
      orderId: order.id,
      provider: input.provider,
      chargeId: input.chargeId,
    });
    if (!paid) {
      const charged = await findOrderByCharge(input.provider, input.chargeId);
      if (charged) {
        await continueFulfillment(charged, input.provider);
        return;
      }
      const current = await db.order.findUnique({
        where: { id: order.id },
      });
      if (
        current?.paymentStatus === paymentStatus.paid &&
        current.paymentChargeId !== input.chargeId
      ) {
        alertSecondCharge({
          provider: input.provider,
          orderUuid: current.orderUuid,
          existingChargeId: current.paymentChargeId,
          incomingChargeId: input.chargeId,
        });
      }
      return;
    }

    captureOrderPaid({
      distinctId: telegramId ?? order.userId,
      orderUuid: paid.orderUuid,
      paymentProvider: input.provider,
      priceAmount: order.priceAmount,
      currency: order.currency,
      acquisitionSource: reportedAcquisitionSource(
        order.user.acquisitionSource,
      ),
    });
    try {
      await clearCartIfRevisionMatches(paid.userId, paid.cartRevision);
    } catch (error) {
      Sentry.captureException(error, {
        tags: { component: "cart", reason: "clear_failed" },
      });
    }
    await continueFulfillment(paid, input.provider);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const charged = await findOrderByCharge(input.provider, input.chargeId);
      if (charged) {
        await continueFulfillment(charged, input.provider);
      }
      return;
    }
    throw error;
  }
}

export async function fulfillStarsPayment(input: {
  orderUuid: string;
  telegramPaymentChargeId: string;
  telegramId: string;
  totalAmount: number;
  currency: string;
}) {
  await fulfillPayment({
    provider: STARS_PAYMENT_PROVIDER,
    orderUuid: input.orderUuid,
    chargeId: input.telegramPaymentChargeId,
    telegramId: input.telegramId,
    validate: (order) => {
      if (
        input.currency !== order.currency ||
        BigInt(input.totalAmount) !== order.priceAmount
      ) {
        Sentry.captureMessage("Telegram Stars payment amount mismatch", {
          level: "error",
          tags: { component: "telegram", reason: "amount_mismatch" },
          extra: {
            orderUuid: input.orderUuid,
            expected: `${order.priceAmount.toString()} ${order.currency}`,
            received: `${input.totalAmount} ${input.currency}`,
          },
        });
        return false;
      }
      return true;
    },
  });
}

function usdAmountToCents(amount: string) {
  const value = Number(amount);
  if (!Number.isFinite(value)) {
    return null;
  }
  return BigInt(Math.round(value * 100));
}

async function failPendingPayment(
  orderUuid: string,
  provider: string,
  failureReason: "payment_failed" | "expired" = "payment_failed",
) {
  await db.order.updateMany({
    where: {
      orderUuid,
      paymentProvider: provider,
      paymentStatus: paymentStatus.pending,
      status: orderStatus.created,
    },
    data: {
      status: orderStatus.failed,
      paymentStatus: paymentStatus.failed,
      failureReason,
    },
  });
}

function usdNumberToCents(amount: number) {
  if (!Number.isFinite(amount)) {
    return null;
  }
  return BigInt(Math.round(amount * 100));
}

export async function fulfillTrybitPayment(input: {
  orderUuid: string;
  invoiceUuid: string;
  amountUsd: number;
}) {
  const order = await db.order.findUnique({
    where: { orderUuid: input.orderUuid },
  });
  if (order?.paymentProvider !== TRYBIT_PAYMENT_PROVIDER) return;
  if (order.paymentStatus !== paymentStatus.paid) {
    const cents = usdNumberToCents(input.amountUsd);
    if (
      order.currency !== "USD" ||
      cents === null ||
      cents !== order.priceAmount
    ) {
      Sentry.captureMessage("Trybit webhook amount mismatch", {
        level: "error",
        tags: { component: "trybit", reason: "amount_mismatch" },
        extra: {
          orderUuid: input.orderUuid,
          expected: order.priceAmount.toString(),
          received: input.amountUsd,
        },
      });
      await holdCapturedPaymentMismatch({
        provider: TRYBIT_PAYMENT_PROVIDER,
        orderUuid: input.orderUuid,
        chargeId: input.invoiceUuid,
      });
      return;
    }
  }
  await fulfillPayment({
    provider: TRYBIT_PAYMENT_PROVIDER,
    orderUuid: input.orderUuid,
    chargeId: input.invoiceUuid,
  });
}

export async function failTrybitPayment(orderUuid: string) {
  await failPendingPayment(orderUuid, TRYBIT_PAYMENT_PROVIDER);
}

export async function fulfillCardlinkPayment(input: {
  orderUuid: string;
  billId: string;
  amount: string;
  currency: string;
}) {
  await fulfillPayment({
    provider: CARDLINK_PAYMENT_PROVIDER,
    orderUuid: input.orderUuid,
    chargeId: input.billId,
    validate: (order) => {
      if (input.currency.toUpperCase() !== order.currency) {
        Sentry.captureMessage("Cardlink webhook currency mismatch", {
          level: "error",
          tags: { component: "cardlink", reason: "currency_mismatch" },
          extra: {
            orderUuid: input.orderUuid,
            expected: order.currency,
            received: input.currency,
          },
        });
        return false;
      }

      const cents = usdAmountToCents(input.amount);
      if (cents === null || cents !== order.priceAmount) {
        Sentry.captureMessage("Cardlink webhook amount mismatch", {
          level: "error",
          tags: { component: "cardlink", reason: "amount_mismatch" },
          extra: {
            orderUuid: input.orderUuid,
            expected: order.priceAmount.toString(),
            received: input.amount,
          },
        });
        return false;
      }
      return true;
    },
  });
}

export async function failCardlinkPayment(orderUuid: string) {
  await failPendingPayment(orderUuid, CARDLINK_PAYMENT_PROVIDER);
}

export async function fulfillCentPayment(input: {
  orderUuid: string;
  billId: string;
  amount: string;
  currency: string;
}) {
  await fulfillPayment({
    provider: CENT_PAYMENT_PROVIDER,
    orderUuid: input.orderUuid,
    chargeId: input.billId,
    validate: (order) => {
      if (input.currency.toUpperCase() !== order.currency) {
        Sentry.captureMessage("Cent webhook currency mismatch", {
          level: "error",
          tags: { component: "cent", reason: "currency_mismatch" },
          extra: {
            orderUuid: input.orderUuid,
            expected: order.currency,
            received: input.currency,
          },
        });
        return false;
      }

      const cents = usdAmountToCents(input.amount);
      if (cents === null || cents !== order.priceAmount) {
        Sentry.captureMessage("Cent webhook amount mismatch", {
          level: "error",
          tags: { component: "cent", reason: "amount_mismatch" },
          extra: {
            orderUuid: input.orderUuid,
            expected: order.priceAmount.toString(),
            received: input.amount,
          },
        });
        return false;
      }
      return true;
    },
  });
}

export async function failCentPayment(orderUuid: string) {
  await failPendingPayment(orderUuid, CENT_PAYMENT_PROVIDER);
}

export async function fulfillPlategaPayment(input: {
  orderUuid: string;
  transactionId: string;
  amount: number;
  currency: string;
}) {
  await fulfillPayment({
    provider: PLATEGA_PAYMENT_PROVIDER,
    orderUuid: input.orderUuid,
    chargeId: input.transactionId,
    validate: (order) => {
      if (input.currency.toUpperCase() !== order.currency) {
        Sentry.captureMessage("Platega webhook currency mismatch", {
          level: "error",
          tags: { component: "platega", reason: "currency_mismatch" },
          extra: {
            orderUuid: input.orderUuid,
            expected: order.currency,
            received: input.currency,
          },
        });
        return false;
      }

      const cents = usdNumberToCents(input.amount);
      if (cents === null || cents !== order.priceAmount) {
        Sentry.captureMessage("Platega webhook amount mismatch", {
          level: "error",
          tags: { component: "platega", reason: "amount_mismatch" },
          extra: {
            orderUuid: input.orderUuid,
            expected: order.priceAmount.toString(),
            received: input.amount,
          },
        });
        return false;
      }
      return true;
    },
  });
}

export async function failPlategaPayment(orderUuid: string) {
  await failPendingPayment(orderUuid, PLATEGA_PAYMENT_PROVIDER);
}

export async function markPlategaRefunded(input: {
  orderUuid: string;
  transactionId: string;
  refundedAmount: bigint;
}) {
  await recordCompletedRefund({
    orderUuid: input.orderUuid,
    provider: PLATEGA_PAYMENT_PROVIDER,
    paymentId: input.transactionId,
    refundId: input.transactionId,
    amount: input.refundedAmount,
  });
}

export async function markPlategaChargeback(input: {
  orderUuid: string;
  transactionId: string;
}) {
  await db.order.updateMany({
    where: {
      orderUuid: input.orderUuid,
      paymentProvider: PLATEGA_PAYMENT_PROVIDER,
      OR: [
        {
          paymentStatus: {
            in: [
              paymentStatus.pending,
              paymentStatus.failed,
              paymentStatus.paid,
            ],
          },
        },
        {
          paymentStatus: paymentStatus.chargeback,
          paymentChargebackId: input.transactionId,
        },
      ],
    },
    data: {
      paymentStatus: paymentStatus.chargeback,
      paymentChargebackId: input.transactionId,
    },
  });
}

export async function fulfillXhubPayment(input: {
  orderUuid: string;
  paymentId: string;
  amountRub: string;
}) {
  const order = await db.order.findUnique({
    where: { orderUuid: input.orderUuid },
  });
  if (order?.paymentProvider !== XHUB_PAYMENT_PROVIDER) return;
  if (order.paymentStatus !== paymentStatus.paid) {
    const kopecks = usdAmountToCents(input.amountRub);
    if (
      order.currency !== "RUB" ||
      kopecks === null ||
      kopecks !== order.priceAmount
    ) {
      Sentry.captureMessage(
        order.currency !== "RUB"
          ? "X-Hub webhook currency mismatch"
          : "X-Hub webhook amount mismatch",
        {
          level: "error",
          tags: {
            component: "xhub",
            reason:
              order.currency !== "RUB"
                ? "currency_mismatch"
                : "amount_mismatch",
          },
          extra: {
            orderUuid: input.orderUuid,
            expected:
              order.currency === "RUB"
                ? order.priceAmount.toString()
                : order.currency,
            received: order.currency === "RUB" ? input.amountRub : "RUB",
          },
        },
      );
      await holdCapturedPaymentMismatch({
        provider: XHUB_PAYMENT_PROVIDER,
        orderUuid: input.orderUuid,
        chargeId: input.paymentId,
      });
      return;
    }
  }
  await fulfillPayment({
    provider: XHUB_PAYMENT_PROVIDER,
    orderUuid: input.orderUuid,
    chargeId: input.paymentId,
  });
}

export async function failXhubPayment(orderUuid: string) {
  await failPendingPayment(orderUuid, XHUB_PAYMENT_PROVIDER);
}

export async function markXhubRefunded(input: {
  orderUuid: string;
  paymentId: string;
  refundedAmount: bigint;
}) {
  await recordCompletedRefund({
    orderUuid: input.orderUuid,
    provider: XHUB_PAYMENT_PROVIDER,
    paymentId: input.paymentId,
    refundId: null,
    amount: input.refundedAmount,
    unmanagedOnly: true,
  });
}

export async function markCardlinkRefunded(input: {
  orderUuid: string;
  billId: string;
  refundId: string;
  amount: string;
  currency: string;
}) {
  const cents = usdAmountToCents(input.amount);
  if (cents === null) return;
  await recordCompletedRefund({
    orderUuid: input.orderUuid,
    provider: CARDLINK_PAYMENT_PROVIDER,
    paymentId: input.billId,
    refundId: input.refundId,
    amount: cents,
    currency: input.currency,
  });
}

export async function markCardlinkChargeback(input: {
  orderUuid: string;
  chargebackId: string;
}) {
  await db.order.updateMany({
    where: {
      orderUuid: input.orderUuid,
      paymentProvider: CARDLINK_PAYMENT_PROVIDER,
      OR: [
        {
          paymentStatus: {
            in: [
              paymentStatus.pending,
              paymentStatus.failed,
              paymentStatus.paid,
              paymentStatus.refunded,
            ],
          },
        },
        {
          paymentStatus: paymentStatus.chargeback,
          paymentChargebackId: input.chargebackId,
        },
      ],
    },
    data: {
      paymentStatus: paymentStatus.chargeback,
      paymentChargebackId: input.chargebackId,
    },
  });
}

export async function markCentRefunded(input: {
  orderUuid: string;
  billId: string;
  refundId: string;
  amount: string;
  currency: string;
}) {
  const cents = usdAmountToCents(input.amount);
  if (cents === null) return;
  await recordCompletedRefund({
    orderUuid: input.orderUuid,
    provider: CENT_PAYMENT_PROVIDER,
    paymentId: input.billId,
    refundId: input.refundId,
    amount: cents,
    currency: input.currency,
  });
}

export async function markCentChargeback(input: {
  orderUuid: string;
  chargebackId: string;
}) {
  await db.order.updateMany({
    where: {
      orderUuid: input.orderUuid,
      paymentProvider: CENT_PAYMENT_PROVIDER,
      OR: [
        {
          paymentStatus: {
            in: [
              paymentStatus.pending,
              paymentStatus.failed,
              paymentStatus.paid,
              paymentStatus.refunded,
            ],
          },
        },
        {
          paymentStatus: paymentStatus.chargeback,
          paymentChargebackId: input.chargebackId,
        },
      ],
    },
    data: {
      paymentStatus: paymentStatus.chargeback,
      paymentChargebackId: input.chargebackId,
    },
  });
}

/** Runs from both the delivery page and the durable cron worker. */
export async function recoverPendingOrders(userId?: string) {
  const pending = await db.order.findMany({
    where: {
      ...(userId ? { userId } : {}),
      paymentStatus: paymentStatus.paid,
      OR: [
        {
          topupOfOrderId: null,
          // refund_required is a manual hold. It cannot be claimed, and leaving
          // it in this oldest-first batch crowds out orders that can still issue.
          status: { not: orderStatus.refundRequired },
          OR: [
            { status: { not: orderStatus.issued } },
            { esimIccid: null },
            { esimActivationCode: null },
            { esimSmdpAddress: null },
          ],
        },
        {
          topupOfOrderId: { not: null },
          status: {
            in: [
              orderStatus.paid,
              orderStatus.ordering,
              orderStatus.failed,
              orderStatus.refundPending,
            ],
          },
        },
      ],
    },
    orderBy: { updatedAt: "asc" },
    take: 100,
  });
  for (const order of pending) {
    try {
      await placeSupplierOrder(order);
    } catch (error) {
      Sentry.captureException(error, {
        tags: { component: "esimaccess", reason: "recovery_failed" },
        extra: { orderUuid: order.orderUuid },
      });
    } finally {
      // Rotate pending profile queries through the worker batch. Do not extend
      // an in-flight supplier-order claim that has no supplier ID yet.
      if (order.resellerOrderId) {
        await db.order.updateMany({
          where: { id: order.id },
          data: { updatedAt: new Date() },
        });
      }
    }
  }
}

export async function syncPendingProfilesForUser(userId: string) {
  await recoverPendingOrders(userId);
}

export async function findOrderForResource(input: {
  orderNo: string | null;
  transactionId: string | null;
}) {
  if (input.transactionId) {
    try {
      const byUuid = await db.order.findUnique({
        where: { orderUuid: input.transactionId },
      });
      if (byUuid) {
        if (!byUuid.topupOfOrderId) return byUuid;
        return db.order.findUnique({ where: { id: byUuid.topupOfOrderId } });
      }
    } catch {
      // transactionId is not our UUID; fall through to orderNo.
    }
  }

  if (!input.orderNo) {
    return null;
  }

  return db.order.findFirst({
    where: {
      resellerCode: "esimaccess",
      resellerOrderId: input.orderNo,
    },
  });
}

export async function attachGotResource(input: {
  orderNo: string | null;
  transactionId: string | null;
}) {
  if (input.transactionId) {
    try {
      const child = await db.order.findUnique({
        where: { orderUuid: input.transactionId },
      });
      if (child?.topupOfOrderId) {
        await completeAppliedTopup(child);
        return;
      }
    } catch {
      // transactionId is not our UUID; fall through to the parent lookup.
    }
  }

  const order = await findOrderForResource(input);

  if (!order) {
    return;
  }
  if (order.status === orderStatus.issued && hasEsimCredentials(order)) {
    return;
  }

  const resellerOrderId = order.resellerOrderId ?? input.orderNo;
  if (!resellerOrderId) {
    return;
  }

  if (!order.resellerOrderId && input.orderNo) {
    await db.order.updateMany({
      where: {
        id: order.id,
        resellerOrderId: null,
        status: { in: ISSUABLE_ORDER_STATUSES },
        paymentStatus: paymentStatus.paid,
      },
      data: { resellerOrderId: input.orderNo, status: orderStatus.ordering },
    });
  }

  const current = await db.order.findUniqueOrThrow({ where: { id: order.id } });
  await syncEsimProfile(current);
}

/** Resolve an eSIM Access webhook to a local order (ICCID, then orderNo/transactionId). */
export async function findOrderForEsimWebhook(input: {
  iccid: string | null;
  orderNo: string | null;
  transactionId: string | null;
}) {
  let order = input.iccid
    ? await db.order.findFirst({ where: { esimIccid: input.iccid } })
    : null;

  order ??= await findOrderForResource({
    orderNo: input.orderNo,
    transactionId: input.transactionId,
  });

  if (!order?.topupOfOrderId) return order;
  return db.order.findUnique({ where: { id: order.topupOfOrderId } });
}

export async function applyEsimStatus(input: {
  iccid: string | null;
  orderNo: string | null;
  transactionId: string | null;
  esimStatus: string | null;
  smdpStatus: string | null;
}) {
  const order = await findOrderForEsimWebhook(input);

  if (!order) {
    return;
  }

  const patch = projectEsimSnapshot(
    {
      esimStatus: order.esimStatus,
      esimSmdpStatus: order.esimSmdpStatus,
      firstActivatedAt: order.firstActivatedAt,
      dataTotalBytes: order.dataTotalBytes,
      dataUsedBytes: order.dataUsedBytes,
      expiresAt: order.expiresAt,
      usageSyncedAt: order.usageSyncedAt,
    },
    {
      source: "status",
      observedAt: new Date(),
      esimStatus: input.esimStatus,
      smdpStatus: input.smdpStatus,
    },
  );

  await db.order.update({
    where: { id: order.id },
    data: {
      ...patch,
      ...(input.iccid && !order.esimIccid ? { esimIccid: input.iccid } : {}),
    },
  });
}

export async function fulfillUnitpayPayment(input: {
  orderUuid: string;
  paymentId: string;
  amount: bigint;
  currency: string;
}) {
  await fulfillPayment({
    provider: UNITPAY_PAYMENT_PROVIDER,
    orderUuid: input.orderUuid,
    chargeId: input.paymentId,
    validate: (order) =>
      order.priceAmount === input.amount && order.currency === input.currency,
  });
}

export async function failUnitpayPayment(orderUuid: string) {
  await failPendingPayment(orderUuid, UNITPAY_PAYMENT_PROVIDER);
}

export async function fulfillPaypalPayment(input: {
  orderUuid: string;
  captureId: string;
  amount: bigint;
  currency: string;
}) {
  const order = await db.order.findUnique({ where: { orderUuid: input.orderUuid } });
  if (order?.paymentProvider !== PAYPAL_PAYMENT_PROVIDER) return;
  if (order.paymentStatus !== paymentStatus.paid &&
      (order.priceAmount !== input.amount || order.currency !== input.currency)) {
    await holdCapturedPaymentMismatch({
      provider: PAYPAL_PAYMENT_PROVIDER, orderUuid: input.orderUuid, chargeId: input.captureId,
    });
    return;
  }
  await fulfillPayment({ provider: PAYPAL_PAYMENT_PROVIDER, orderUuid: input.orderUuid, chargeId: input.captureId });
}

export async function fulfillCodapayPayment(input: { orderUuid: string; transactionId: string; amount: bigint }) {
  await fulfillPayment({ provider: CODAPAY_PAYMENT_PROVIDER, orderUuid: input.orderUuid, chargeId: input.transactionId,
    validate: (order) => order.currency === "USD" && order.priceAmount === input.amount });
}
/** Far enough ahead that payment reconciliation never picks the order again. */
const NEVER_CHECK_AGAIN = new Date("9999-12-31T00:00:00Z");

/**
 * PayPal has no such order: it was made in another PayPal environment or
 * discarded unpaid, so it can never be paid. Expire it and stop checking.
 */
export async function expireMissingPaypalOrder(orderUuid: string) {
  await failPendingPayment(orderUuid, PAYPAL_PAYMENT_PROVIDER, "expired");
  await db.order.updateMany({
    where: {
      orderUuid,
      paymentProvider: PAYPAL_PAYMENT_PROVIDER,
      paymentChargeId: null,
    },
    data: { paymentNextCheckAt: NEVER_CHECK_AGAIN },
  });
}

export async function failCodapayPayment(orderUuid: string) {
  await failPendingPayment(orderUuid, CODAPAY_PAYMENT_PROVIDER);
}
