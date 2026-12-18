"use client";

import { useTranslations } from "next-intl";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";

import { SignInOptions, type WebSignInConfig } from "./web-auth-gate";

/** Sign-in asked for only when a website visitor presses Pay. */
export function CheckoutSignInDialog({
  open,
  onOpenChange,
  config,
  onSignedIn,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: WebSignInConfig;
  onSignedIn: () => void;
}) {
  const t = useTranslations("Store");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-xl">{t("payLoginTitle")}</DialogTitle>
          <DialogDescription className="leading-6">
            {config.emailSignIn
              ? t("loginDescriptionWithEmail")
              : t("loginDescription")}
          </DialogDescription>
        </DialogHeader>
        <SignInOptions {...config} onSignedIn={onSignedIn} />
      </DialogContent>
    </Dialog>
  );
}
