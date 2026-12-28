# AGENTS.md

Project-specific guidance for AI coding agents.

## Tests

The worker tests start a Miniflare for each test file, which keeps that
file's D1 and Durable Object SQLite databases under `os.tmpdir()`. Where
`/tmp` is a small tmpfs shared with other work, a full parallel run can fill
it, and workerd then fails to start for whole files with `SQLITE_IOERR`. Run
the tests with `TMPDIR` on disk there, such as `TMPDIR=/var/tmp`.

## Staff operations

Staff act through the server functions in `src/moderation/`; the admin
plugin's `/api/auth/admin/*` endpoints are closed to the network. Acts with
no path in the app (anything done to an admin, password resets) are done
against D1 by hand.

## Interface

Panda CSS writes the styles and Ark UI drives the controls that need behavior
(dialogs, menus, popovers, selects). Look in `src/ui/` before making a part.

- The theme is `src/theme/`: tokens, text styles, conditions such as `_phone`.
  `panda.config.ts` reads it. `styled-system/` is generated; `pnpm install`
  and the dev server write it.
- Style with `className={css(styles.part)}`, with `styles` an object of
  `css.raw` below the component. A component takes a `css` prop and merges it
  last. Variants are a `cva`. Use `Stack` and `HStack` for bare layout.
- Panda reads styles when it builds, so a value known only at run time makes
  no CSS, and no error. Set `style={{ "--x": value }}` and use `var(--x)`
  (declared in `src/ui/style_vars.d.ts`), or choose between written styles.
- An army's colors come from `data-army` on an element: inside it `army.accent`,
  `army.wash` and the rest are that army's.
- An override replaces only the conditions it names. Over `{ base, _hover }`,
  a plain value leaves the old `_hover` in place; over a plain value, an object
  with no `base` drops it. Name both.
- A value that is no token goes in brackets: `gap: "[3px]"`.
- Import Ark by part: `@ark-ui/react/dialog`.
