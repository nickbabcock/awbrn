import { useRouterState } from "@tanstack/react-router";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { EmptySheet } from "#/ui/EmptySheet.tsx";
import { Page } from "#/ui/Page.tsx";
import { sectionForPath } from "#/ui/site_sections.ts";

export function NotFound({
  title = "Page not found",
  to = "/",
  label = "Home",
}: {
  title?: string;
  to?: string;
  label?: string;
}) {
  return (
    <Page width="narrow">
      <EmptySheet
        action={<RouterButton label={label} to={to} variant="ink" />}
        headingLevel={1}
        title={title}
      />
    </Page>
  );
}

/**
 * A thing that does not exist ("Match not found") leads to the section it
 * would have been in, since trying again never finds it.
 */
export function SectionNotFound({ title }: { title: string }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const section = sectionForPath(pathname);
  return <NotFound label={section?.label} title={title} to={section?.to} />;
}
