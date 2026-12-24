import { Banner } from "@astryxdesign/core/Banner";
import { TextInput } from "@astryxdesign/core/TextInput";
import * as stylex from "@stylexjs/stylex";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { duelMaps } from "#/home/home_maps.ts";
import { rankedMapsQueryOptions } from "#/home/ranked_maps.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { FrontLine } from "#/play/FrontLine.tsx";
import { playerKeys } from "#/players/players.keys.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { authKeys } from "./auth.keys";
import { forgetViewerQueries } from "./forget_viewer.ts";
import { authClient } from "./client";
import { DISPLAY_NAME_HINT } from "./display_name.ts";
import { authSignInSchema, authSignUpSchema } from "./schemas";

type Mode = "sign-in" | "register";

/** A failed attempt: the problem, and whether switching to sign in fixes it. */
interface AuthProblem {
  title: string;
  isSignInFix: boolean;
}

export function AuthPage({
  isRegister,
  returnTo,
}: {
  isRegister: boolean;
  /** A path on this site to go to once signed in. */
  returnTo?: string;
}) {
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<AuthProblem | null>(null);
  const [isPending, setIsPending] = useState(false);

  function changeMode(next: Mode): void {
    setProblem(null);
    void navigate({
      search: { mode: next === "register" ? "register" : undefined, redirect: returnTo },
      to: "/auth",
    });
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setProblem(null);
    setIsPending(true);

    try {
      const result = await submitAuthRequest(isRegister, { email, password, name });
      if (result.error) {
        setProblem(describeFailure(result.error, isRegister));
        return;
      }

      queryClient.removeQueries({ queryKey: matchKeys.mine() });
      queryClient.removeQueries({ queryKey: matchKeys.completed() });
      queryClient.removeQueries({ queryKey: playerKeys.all });
      forgetViewerQueries(queryClient);
      await queryClient.invalidateQueries({ queryKey: authKeys.all });
      // Drop loads cached while signed out, but do not reload this page: its
      // guard would redirect home too, holding the form up for a second load.
      router.clearCache();
      await navigate({ href: returnTo ?? "/" });
    } catch (nextError) {
      setProblem({
        isSignInFix: false,
        title: nextError instanceof Error ? nextError.message : "Something went wrong",
      });
    } finally {
      setIsPending(false);
    }
  }

  const { data } = useInfiniteQuery(rankedMapsQueryOptions());
  const action = isRegister ? "Create account" : "Sign in";

  return (
    <FrontLine
      call={
        <>
          {/* <form> has no Astryx component (FormLayout says to wrap it in a native one).
                It posts, so a submit before hydration keeps the password out of the URL. */}
          <form method="post" noValidate onSubmit={handleSubmit} {...stylex.props(styles.fields)}>
            {problem ? (
              <Banner
                endContent={
                  problem.isSignInFix ? (
                    <Button
                      label="Sign in instead"
                      onClick={() => changeMode("sign-in")}
                      size="sm"
                      variant="secondary"
                    />
                  ) : undefined
                }
                role="alert"
                status="error"
                title={problem.title}
              />
            ) : null}
            {isRegister ? (
              <TextInput
                autoComplete="nickname"
                description={DISPLAY_NAME_HINT}
                enterKeyHint="next"
                htmlName="name"
                id="name"
                label="Name"
                onChange={setName}
                type="text"
                value={name}
                containerXstyle={styles.field}
              />
            ) : null}
            <TextInput
              autoComplete="username"
              enterKeyHint="next"
              hasSpellCheck={false}
              htmlName="email"
              id="email"
              label="Email"
              onChange={setEmail}
              type="email"
              value={email}
              containerXstyle={styles.field}
            />
            <TextInput
              autoComplete={isRegister ? "new-password" : "current-password"}
              enterKeyHint="done"
              htmlName="password"
              id="password"
              label="Password"
              onChange={setPassword}
              type="password"
              value={password}
              containerXstyle={styles.field}
            />
            <Button
              isLoading={isPending}
              label={action}
              size="lg"
              type="submit"
              variant="primary"
              width="100%"
            />
            <button
              onClick={() => changeMode(isRegister ? "sign-in" : "register")}
              type="button"
              {...stylex.props(styles.other)}
            >
              {isRegister ? "Sign in" : "Create account"}
            </button>
          </form>
        </>
      }
      far={{ coKey: "olaf", factionCode: "bm" }}
      map={duelMaps(data?.pages.flatMap((page) => page.maps) ?? [])[0] ?? null}
      near={{ coKey: "andy", factionCode: "os" }}
      title={action}
    />
  );
}

function describeFailure(
  error: { code?: string; message?: string; status?: number },
  isRegister: boolean,
): AuthProblem {
  const said = `${error.code ?? ""} ${error.message ?? ""}`;
  if (isRegister && /already|exists/i.test(said)) {
    return { isSignInFix: true, title: "That email already has an account" };
  }
  if (/invalid.*(email|password)|credential/i.test(said)) {
    return { isSignInFix: false, title: "Wrong email or password" };
  }
  if (/password.*short|too short/i.test(said)) {
    return { isSignInFix: false, title: "That password is too short" };
  }
  if (error.status === 429 || /too many/i.test(said)) {
    return { isSignInFix: false, title: "Too many tries, wait a minute" };
  }
  return { isSignInFix: false, title: error.message || "Something went wrong" };
}

async function submitAuthRequest(
  isRegister: boolean,
  payload: { email: string; password: string; name: string },
) {
  if (isRegister) {
    const parsed = authSignUpSchema.safeParse(payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      // A name that is there but breaks a rule says which rule.
      if (issue?.path[0] === "name" && payload.name.trim()) throw new Error(issue.message);
      throw new Error(fieldProblem(issue?.path[0], payload));
    }
    return authClient.signUp.email(parsed.data);
  }

  const parsed = authSignInSchema.safeParse({
    email: payload.email,
    password: payload.password,
  });
  if (!parsed.success) throw new Error(fieldProblem(parsed.error.issues[0]?.path[0], payload));
  return authClient.signIn.email(parsed.data);
}

/** The field a submitted form is missing or got wrong, said as the problem. */
function fieldProblem(field: PropertyKey | undefined, payload: { email: string }): string {
  if (field === "name") return "Enter your name";
  if (field === "email") return payload.email ? "That email is not valid" : "Enter your email";
  if (field === "password") return "Enter your password";
  return "Something went wrong";
}

const styles = stylex.create({
  fields: {
    display: "grid",
    gap: {
      default: "16px",
      [pageLayout.phoneMedia]: "12px",
    },
    // On a phone the account segment (the form's only md control; a text
    // input sets its own) takes 44px items, and the submit key (its only lg
    // control) the 44px target rather than the dock's 52px.
    "--size-element-md": {
      default: null,
      [pageLayout.phoneMedia]: "52px",
    },
    "--size-element-lg": {
      default: null,
      [pageLayout.phoneMedia]: "44px",
    },
  },
  other: {
    minBlockSize: "44px",
    padding: 0,
    borderStyle: "none",
    backgroundColor: "transparent",
    color: awbrnVars.textOnInkStrong,
    font: "inherit",
    fontWeight: 700,
    textDecoration: "underline",
    textUnderlineOffset: "3px",
    cursor: "pointer",
  },
  field: {
    gap: {
      default: null,
      [pageLayout.phoneMedia]: "6px",
    },
  },
});
