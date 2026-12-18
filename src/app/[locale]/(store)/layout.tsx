import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";

import { MarketingFooter } from "../_components/marketing-footer";
import { MarketingHeader } from "../_components/marketing-header";
import { PostHogIdentify } from "~/components/analytics/posthog-identify";
import { PostHogPageView } from "~/components/analytics/posthog-page-view";
import { PostHogProvider } from "~/components/analytics/posthog-provider";
import { pickMessages, STORE_CLIENT_NAMESPACES } from "~/i18n/client-messages";
import { getSession } from "~/server/better-auth/server";

/** Website store: public catalog plus checkout and account. */
export default async function StoreLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const messages = pickMessages(await getMessages(), STORE_CLIENT_NAMESPACES);
  const session = await getSession();

  return (
    <NextIntlClientProvider messages={messages}>
      <PostHogProvider>
        <PostHogPageView channel="web" />
        {session ? (
          <PostHogIdentify
            distinctId={session.user.telegramId ?? session.user.id}
            languageCode={session.user.languageCode ?? null}
            isPremium={Boolean(session.user.isPremium)}
            fingerprint={session.user.fingerprint ?? null}
          />
        ) : null}
        <div className="bg-background relative flex min-h-dvh flex-col">
          <MarketingHeader />
          <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 py-10 sm:px-6 sm:py-14">
            {children}
          </div>
          <MarketingFooter />
        </div>
      </PostHogProvider>
    </NextIntlClientProvider>
  );
}
