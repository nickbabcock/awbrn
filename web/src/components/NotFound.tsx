import { useRouterState } from "@tanstack/react-router";
import { useAppSession } from "#/auth/useAppSession.ts";
import { FrontLine } from "#/play/FrontLine.tsx";
import { RouterButton } from "#/ui/links.tsx";
import { sectionForPath } from "#/ui/site_sections.ts";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";

/** Sonja looks into the fog. */
export function NotFound({
  description,
  title = "Page not found",
  to = "/",
  label = "Home",
}: {
  description?: string;
  title?: string;
  to?: string;
  label?: string;
}) {
  return (
    <FrontLine
      call={
        <HStack align="center" justify="space-between" gap="4" wrap="wrap">
          {description ? <span>{description}</span> : null}
          <RouterButton
            data-go=""
            label={label}
            size="lg"
            to={to}
            variant="primary"
            css={css.raw(description ? null : styles.alone)}
          />
        </HStack>
      }
      far={{ coKey: null, factionCode: null }}
      map={null}
      near={{ coKey: "sonja", factionCode: "yc" }}
      title={title}
    />
  );
}

/**
 * A thing that does not exist ("Match not found") leads to the section it
 * would have been in, since trying again never finds it.
 */
export function SectionNotFound({ description, title }: { description?: string; title: string }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const section = sectionForPath(pathname, useAppSession() !== null);
  return (
    <NotFound description={description} label={section?.label} title={title} to={section?.to} />
  );
}

const styles = {
  alone: css.raw({ flexGrow: "1" }),
};
