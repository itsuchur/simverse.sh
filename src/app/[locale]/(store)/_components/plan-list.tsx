import { ChevronRight } from "lucide-react";
import { getFormatter, getLocale, getTranslations } from "next-intl/server";

import { UnlimitedDataLabel } from "~/components/ui/unlimited-data-label";
import { Link } from "~/i18n/navigation";
import {
  catalogNumberFormatOptions,
  catalogPriceAmount,
} from "~/lib/catalog-price";
import { formatVolume, groupPlansByValidity } from "~/lib/public-catalog";
import type { CatalogPackage } from "~/server/suppliers/esimaccess/catalog-types";

/**
 * The Mini App package list, server-rendered: one heading per validity, then
 * data and price rows that open checkout.
 */
export async function PlanList({
  packages,
}: {
  packages: readonly CatalogPackage[];
}) {
  const t = await getTranslations("Store");
  const tCatalog = await getTranslations("Catalog");
  const format = await getFormatter();
  const locale = await getLocale();
  const priceFormat = catalogNumberFormatOptions(locale);

  return (
    <div className="space-y-8">
      {groupPlansByValidity(packages).map(({ duration, packages: plans }) => {
        const validity = tCatalog("duration.day", { count: duration });
        return (
          <section key={duration} className="space-y-3">
            <h3 className="text-center text-lg leading-snug font-semibold sm:text-xl">
              {validity}
            </h3>
            <ul className="space-y-2">
              {plans.map((pkg) => {
                const amount = catalogPriceAmount(pkg, locale);
                const price =
                  amount === undefined
                    ? null
                    : format.number(amount, priceFormat);
                const data = formatVolume(pkg.volume);
                return (
                  <li
                    key={pkg.packageCode}
                    className="border-border bg-card relative flex items-center justify-between gap-4 rounded-xl border px-4 py-3.5 text-base leading-snug shadow-xs sm:text-lg"
                  >
                    {price ? (
                      <Link
                        href={{
                          pathname: "/checkout",
                          query: { package: pkg.packageCode },
                        }}
                        prefetch={false}
                        aria-label={t("buyLabel", { data, validity, price })}
                        className="hover:bg-muted/60 focus-visible:ring-ring/50 absolute inset-0 rounded-xl transition-colors outline-none focus-visible:ring-3"
                      />
                    ) : null}
                    <span className="pointer-events-none relative z-10 min-w-0 font-medium">
                      {pkg.isUnlimited ? (
                        <UnlimitedDataLabel
                          fullSpeedAmount={data}
                          packageName={pkg.name}
                          triggerClassName="pointer-events-auto"
                        />
                      ) : (
                        data
                      )}
                    </span>
                    <span className="pointer-events-none relative z-10 flex items-center gap-2 font-semibold whitespace-nowrap">
                      {price ?? "—"}
                      {price ? (
                        <ChevronRight
                          className="text-muted-foreground size-5"
                          aria-hidden
                        />
                      ) : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
