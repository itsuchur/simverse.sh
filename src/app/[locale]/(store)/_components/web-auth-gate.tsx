"use client";

import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "~/components/ui/card";
import { useRouter } from "~/i18n/navigation";
import { signOut } from "~/lib/auth-client";

import { EmailLogin } from "./email-login";
import { TelegramLogin } from "./telegram-login";

/** Sign-in settings the server passes to the website's sign-in UI. */
export type WebSignInConfig = {
  botUsername: string;
  /** False until Resend is configured. */
  emailSignIn: boolean;
  /** The browser holds a session for an account the user deleted. */
  deletedAccount: boolean;
};

/**
 * Telegram and email sign-in. A user who deleted their account must confirm
 * the restore before `onSignedIn` runs, matching the Mini App gate.
 */
export function SignInOptions({
  botUsername,
  deletedAccount,
  emailSignIn,
  onSignedIn,
}: WebSignInConfig & { onSignedIn: () => void }) {
  const t = useTranslations("Store");
  const tAuth = useTranslations("Auth");
  const [restoring, setRestoring] = useState(deletedAccount);
  const [failed, setFailed] = useState(false);

  const onTelegramSignedIn = useCallback(
    (deleted: boolean) => {
      if (deleted) setRestoring(true);
      else onSignedIn();
    },
    [onSignedIn],
  );

  async function restore() {
    const response = await fetch("/api/account/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmed: true }),
    }).catch(() => null);
    if (!response?.ok) {
      setFailed(true);
      return;
    }
    setRestoring(false);
    onSignedIn();
  }

  async function keepDeleted() {
    await signOut().catch(() => undefined);
    setRestoring(false);
  }

  return (
    <div>
      <TelegramLogin botUsername={botUsername} onSignedIn={onTelegramSignedIn} />
      {emailSignIn ? (
        <>
          <div className="text-muted-foreground my-5 flex items-center gap-3 text-xs uppercase">
            <span className="bg-border h-px flex-1" />
            {t("loginOr")}
            <span className="bg-border h-px flex-1" />
          </div>
          <EmailLogin onSignedIn={onSignedIn} />
        </>
      ) : null}
      {failed ? (
        <p role="alert" className="text-destructive mt-3 text-center text-sm">
          {tAuth("reasonNetwork")}
        </p>
      ) : null}
      <AlertDialog
        open={restoring}
        onOpenChange={(open) => {
          if (!open) void keepDeleted();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tAuth("restoreTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {tAuth("restoreDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => void keepDeleted()}>
              {tAuth("keepDeleted")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={() => void restore()}>
              {tAuth("restoreAccount")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Website sign-in card for pages that need an account, such as My eSIMs. */
export function WebAuthGate(config: WebSignInConfig) {
  const t = useTranslations("Store");
  const router = useRouter();
  const refresh = useCallback(() => router.refresh(), [router]);

  return (
    <Card className="mx-auto w-full max-w-md">
      <CardHeader>
        <CardTitle className="text-xl">
          {config.emailSignIn ? t("loginTitleWithEmail") : t("loginTitle")}
        </CardTitle>
        <CardDescription className="leading-6">
          {config.emailSignIn
            ? t("loginDescriptionWithEmail")
            : t("loginDescription")}
        </CardDescription>
      </CardHeader>
      <div className="px-6 pb-6">
        <SignInOptions {...config} onSignedIn={refresh} />
      </div>
    </Card>
  );
}

export function SignOutButton({ label }: { label: string }) {
  const router = useRouter();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => {
        void signOut().finally(() => router.refresh());
      }}
    >
      {label}
    </Button>
  );
}
