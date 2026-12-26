import * as stylex from "@stylexjs/stylex";
import { useRouterState } from "@tanstack/react-router";
import { HStack } from "@astryxdesign/core/Stack";
import { useAppSession } from "#/auth/useAppSession.ts";
import { FrontLine } from "#/play/FrontLine.tsx";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { sectionForPath } from "#/ui/site_sections.ts";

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
        <HStack align="center" gap={4} justify="between" wrap="wrap">
          {description ? <span>{description}</span> : null}
          <RouterButton
            data-go=""
            label={label}
            size="lg"
            to={to}
            variant="primary"
            xstyle={description ? null : styles.alone}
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

const styles = stylex.create({
  alone: { flexGrow: 1 },
});
