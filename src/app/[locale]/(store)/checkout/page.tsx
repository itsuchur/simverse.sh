import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";

import {
  CheckoutScreen,
  type CheckoutBuyer,
} from "~/components/store/checkout-screen";
import { env } from "~/env";
import {
  getSession,
  hasDeletedAccountSession,
} from "~/server/better-auth/server";
import { isEmailConfigured } from "~/server/email/send";

import { CartLoader } from "../_components/cart-loader";
import { PurchaseNotes } from "../_components/purchase-notes";
import { WebAuthGate } from "../_components/web-auth-gate";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

function firstParam(value: string | string[] | undefined) {
  const first = Array.isArray(value) ? value[0] : value;
  return first && first.length <= 255 ? first : undefined;
}

export default async function WebCheckoutPage({
  searchParams,
}: {
  searchParams: Promise<{
    package?: string | string[];
    payment?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const packageCode = firstParam(params.package);
  const paymentFailed = firstParam(params.payment) === "failed";
  const t = await getTranslations("Store");

  const session = await getSession();
  if (session && packageCode) {
    return <CartLoader packageCode={packageCode} />;
  }

  const signIn = {
    botUsername: env.TELEGRAM_BOT_USERNAME,
    deletedAccount: session ? false : await hasDeletedAccountSession(),
    emailSignIn: isEmailConfigured(),
  };
  let buyer: CheckoutBuyer;
  if (session) buyer = { kind: "signedIn", session };
  else if (packageCode) buyer = { kind: "guest", packageCode, signIn };
  else {
    return (
      <main className="flex flex-1 flex-col justify-center gap-6 py-10">
        <WebAuthGate key={String(signIn.deletedAccount)} {...signIn} />
      </main>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-6">
      {paymentFailed ? (
        <p
          role="alert"
          className="border-destructive/40 text-destructive rounded-xl border p-4"
        >
          {t("paymentFailed")}
        </p>
      ) : null}
      <CheckoutScreen
        buyer={buyer}
        channel="web"
        catalogHref="/esim"
        myEsimsHref="/account"
      />
      <PurchaseNotes />
    </div>
  );
}
