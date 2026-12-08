import { rootRouteId, useMatch, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { HStack } from "@astryxdesign/core/Stack";
import { SectionNotFound } from "#/components/NotFound.tsx";
import { notFoundMessage } from "#/not_found.ts";
import { Button } from "#/ui/Button.tsx";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { Page } from "#/ui/Page.tsx";

/**
 * A thing that does not exist ("match not found", "Map not found.") leads to
 * its section, since trying again never finds it. Anything else may be
 * passing, so it keeps Try again.
 *
 * Anything else is reported in the same words whatever it was. An error's own
 * message can carry a validation dump or a database's table and column names,
 * so it goes to the log, which on the server is the worker's, and never onto
 * the page.
 */
export function DefaultCatchBoundary({ error }: ErrorComponentProps) {
  const router = useRouter();
  const isRoot = useMatch({
    strict: false,
    select: (state) => state.id === rootRouteId,
  });

  console.error("Route error:", error);

  const notFoundTitle = notFoundMessage(error);
  if (notFoundTitle !== null) {
    return <SectionNotFound title={notFoundTitle} />;
  }

  function handleGoBack() {
    if (!router.history.canGoBack()) {
      void router.navigate({ to: "/" });
      return;
    }

    router.history.back();
  }

  return (
    <Page width="narrow">
      <ProblemBanner
        action={
          <HStack gap={2} wrap="wrap">
            <Button clickAction={() => router.invalidate()} label="Try again" size="sm" />
            {isRoot ? (
              <RouterButton label="Home" size="sm" to="/" variant="ghost" />
            ) : (
              <Button label="Go back" onClick={handleGoBack} size="sm" variant="ghost" />
            )}
          </HStack>
        }
        title="This page failed to load"
      />
    </Page>
  );
}
