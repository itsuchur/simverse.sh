import "server-only";

import * as Sentry from "@sentry/nextjs";
import { getLocale, getTranslations } from "next-intl/server";

import { CheckoutView } from "~/app/[locale]/app/checkout/checkout-view";
import { buttonVariants } from "~/components/ui/button";
import { Link, redirect } from "~/i18n/navigation";
import type { WebSignInConfig } from "~/app/[locale]/(store)/_components/web-auth-gate";
import type { CartPlan } from "~/lib/cart-plan";
import type { CheckoutChannel } from "~/lib/checkout-channel";
import type { Session } from "~/server/better-auth/config";
import { cartPlanFromPackage, getCartSnapshot } from "~/server/cart";
import { db } from "~/server/db";
import { isSalesActive } from "~/server/sales";
import { checkBalance } from "~/server/suppliers/esimaccess/balance-check";
import { extractCoverage } from "~/server/suppliers/esimaccess/coverage";
import { getEsimAccessPackageByCode } from "~/server/suppliers/esimaccess/packages";

function CheckoutNotice({
  message,
  catalogHref,
  backLabel,
}: {
  message: string;
  catalogHref: string;
  backLabel: string;
}) {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-6 py-24 text-center">
      <p className="text-base leading-7">{message}</p>
      <Link
        href={catalogHref}
        className={buttonVariants({
          variant: "outline",
          size: "lg",
          className: "h-11 px-4 text-base",
        })}
      >
        {backLabel}
      </Link>
    </main>
  );
}

/**
 * Who is checking out: a signed-in buyer pays for their cart; a website
 * visitor sees the chosen package and signs in only when they press Pay.
 */
export type CheckoutBuyer =
  | { kind: "signedIn"; session: Session }
  | { kind: "guest"; packageCode: string; signIn: WebSignInConfig };

type CheckoutCart = {
  plan: CartPlan;
  /** Null until a guest signs in and the package goes into their cart. */
  revision: string | null;
  initialPayment: { orderUuid: string; invoiceUrl: string } | null;
};

async function loadCart(
  buyer: CheckoutBuyer,
  myEsimsHref: string,
  locale: Awaited<ReturnType<typeof getLocale>>,
): Promise<CheckoutCart | null> {
  if (buyer.kind === "guest") {
    const found = await getEsimAccessPackageByCode(buyer.packageCode);
    if (!found) return null;
    return {
      plan: cartPlanFromPackage(found.pkg, found.meta.usdRubRate),
      revision: null,
      initialPayment: null,
    };
  }

  const userId = buyer.session.user.id;
  const cart = await getCartSnapshot(userId);
  if (!cart?.plan || !cart.revision) return null;

  const existingPayment = await db.order.findFirst({
    where: {
      userId,
      cartRevision: cart.revision,
      paymentInvoiceUrl: { not: null },
      topupOfOrderId: null,
    },
    orderBy: { createdAt: "desc" },
    select: { orderUuid: true, paymentInvoiceUrl: true, paymentStatus: true },
  });
  if (existingPayment?.paymentStatus === "paid") {
    redirect({ href: myEsimsHref, locale });
  }
  return {
    plan: cart.plan,
    revision: cart.revision,
    initialPayment: existingPayment?.paymentInvoiceUrl
      ? {
          orderUuid: existingPayment.orderUuid,
          invoiceUrl: existingPayment.paymentInvoiceUrl,
        }
      : null,
  };
}

/** Cart checkout shared by the Mini App and the website. */
export async function CheckoutScreen({
  buyer,
  channel,
  catalogHref,
  myEsimsHref,
}: {
  buyer: CheckoutBuyer;
  channel: CheckoutChannel;
  catalogHref: string;
  myEsimsHref: string;
}) {
  const locale = await getLocale();
  const t = await getTranslations("Checkout");

  if (!(await isSalesActive())) {
    return (
      <CheckoutNotice
        message={t("salesClosed")}
        catalogHref={catalogHref}
        backLabel={t("backToCatalog")}
      />
    );
  }

  const cart = await loadCart(buyer, myEsimsHref, locale);
  if (!cart) {
    return (
      <CheckoutNotice
        message={t("empty")}
        catalogHref={catalogHref}
        backLabel={t("backToCatalog")}
      />
    );
  }
  const { plan, initialPayment } = cart;

  let hasBalance = initialPayment !== null;
  try {
    if (!initialPayment) {
      const balance = await checkBalance();
      hasBalance = balance >= plan.cost * plan.qty;
      if (!hasBalance) {
        Sentry.captureMessage("Supplier balance insufficient for checkout", {
          level: "fatal",
          tags: {
            component: "cart",
            reason: "insufficient_balance",
          },
          extra: {
            packageCode: plan.packageCode,
            cost: plan.cost,
            qty: plan.qty,
          },
        });
      }
    }
  } catch (error) {
    Sentry.captureException(error, {
      level: "fatal",
      tags: {
        component: "cart",
        reason: "balance_check_failed",
      },
    });
  }

  if (!hasBalance) {
    redirect({ href: catalogHref, locale });
  }

  const catalog = await getEsimAccessPackageByCode(plan.packageCode);
  return (
    <CheckoutView
      key={cart.revision ?? "guest"}
      channel={channel}
      catalogHref={catalogHref}
      myEsimsHref={myEsimsHref}
      initialPayment={initialPayment}
      plan={plan}
      cartRevision={cart.revision}
      signIn={buyer.kind === "guest" ? buyer.signIn : undefined}
      supportTopUpType={catalog?.pkg.supportTopUpType}
      networkCoverage={extractCoverage(
        catalog?.pkg.locationNetworkList,
        plan.country,
      )}
    />
  );
}
