import {
  rootRouteId,
  useMatch,
  useRouter,
  useRouterState,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { HStack } from "@astryxdesign/core/Stack";
import { NotFound } from "#/components/NotFound.tsx";
import { Button } from "#/ui/Button.tsx";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { Page } from "#/ui/Page.tsx";
import { sectionForPath } from "#/ui/site_sections.ts";
import { SERVER_FAILURE_MESSAGE } from "#/user_facing_error.ts";

/**
 * A thing that does not exist ("match not found", "Map not found.") leads to
 * its section, since trying again never finds it. Anything else may be
 * passing, so it keeps Try again.
 */
export function DefaultCatchBoundary({ error }: ErrorComponentProps) {
  const router = useRouter();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const isRoot = useMatch({
    strict: false,
    select: (state) => state.id === rootRouteId,
  });

  console.error("Route error:", error);

  // The server's own failures all arrive as the same words, which say no
  // more than the title already does.
  const said = error instanceof Error ? error.message.trim() : "";
  const message = said === SERVER_FAILURE_MESSAGE ? "" : said;
  if (/\bnot found\.?$/i.test(message)) {
    const section = sectionForPath(pathname);
    const title = message.charAt(0).toUpperCase() + message.slice(1).replace(/\.$/, "");
    return <NotFound label={section?.label} title={title} to={section?.to} />;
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
        title={message ? `This page failed to load: ${message}` : "This page failed to load"}
      />
    </Page>
  );
}
