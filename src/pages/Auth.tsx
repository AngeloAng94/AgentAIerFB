import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";

import { useAuth } from "@/hooks/use-auth";
import { useLanguage } from "@/lib/i18n";
import { AgentAIerLogo, AntheraMark } from "@/components/Brand";
import { api } from "@/convex/_generated/api";
import { useMutation } from "convex/react";
import {
  ArrowRight,
  ArrowLeft,
  Eye,
  EyeOff,
  FlaskConical,
  KeyRound,
  Loader2,
  Mail,
} from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import {
  PASSWORD_MIN_LENGTH,
  authErrorCode,
  checkNewPassword,
  resetRequestPresentation,
  type AuthErrorCode,
} from "@/lib/auth/flows";

interface AuthProps {
  redirectAfterAuth?: string;
}

/**
 * Accept only same-origin absolute paths, so `returnTo` can never be turned
 * into an open redirect. Query strings are preserved (that is how a landing
 * example survives sign-in).
 */
function resolveRedirectAfterAuth(returnTo: string | null, fallback = "/dashboard") {
  if (returnTo?.startsWith("/") && !returnTo.startsWith("//")) {
    return returnTo;
  }
  return fallback;
}

/** Keep the demo intent in the URL so the workspace is provisioned on landing. */
function withDemoIntent(demo: boolean, path: string): string {
  if (!demo) return path;
  const [base, hash] = path.split("#");
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}demo=1${hash ? `#${hash}` : ""}`;
}

type Mode = "signIn" | "signUp" | "verifyEmail" | "resetRequest" | "resetConfirm" | "otp";

function Auth({ redirectAfterAuth }: AuthProps = {}) {
  const { isLoading: authLoading, isAuthenticated, signIn } = useAuth();
  const { t } = useLanguage();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const redirect = resolveRedirectAfterAuth(
    searchParams.get("returnTo"),
    redirectAfterAuth,
  );

  // `tab=signup` lets "Get Started" land straight on account creation.
  const [mode, setMode] = useState<Mode>(() =>
    searchParams.get("tab") === "signup" ? "signUp" : "signIn",
  );
  const [pendingEmail, setPendingEmail] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<AuthErrorCode | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [resetRequested, setResetRequested] = useState(false);

  // "Try AgentAIer Demo" is a REAL account with a Demo execution policy. Demo is
  // an execution mode, never a substitute for an identity.
  const [demoMode, setDemoMode] = useState(() => searchParams.get("demo") === "1");
  const activateDemo = useMutation(api.demoWorkspace.activate);
  const demoProvisioned = useRef(false);

  useEffect(() => {
    if (!demoMode || authLoading || !isAuthenticated || demoProvisioned.current) return;
    demoProvisioned.current = true;
    // Idempotent and owner-scoped: it can only ever provision the session's own
    // workspace. The dashboard retries and surfaces the failure if this attempt
    // raced the session, so we log rather than block navigation here.
    void activateDemo({}).catch((error) => {
      console.warn("Demo workspace activation deferred to dashboard:", error);
    });
  }, [demoMode, authLoading, isAuthenticated, activateDemo]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      navigate(withDemoIntent(demoMode, redirect));
    }
  }, [authLoading, isAuthenticated, navigate, redirect, demoMode]);

  const errorMessage = (code: AuthErrorCode | null): string | null => {
    if (!code) return null;
    const A = t.auth;
    switch (code) {
      case "INVALID_CREDENTIALS":
        return A.errorInvalidCredentials;
      case "EMAIL_IN_USE":
        return A.errorEmailInUse;
      case "WEAK_PASSWORD":
        return A.errorWeakPassword;
      case "INVALID_CODE":
        return A.errorInvalidCode;
      case "EXPIRED_CODE":
        return A.errorExpiredCode;
      case "RATE_LIMITED":
        return A.errorRateLimited;
      case "AUTH_EMAIL_NOT_CONFIGURED":
        return A.errorEmailNotConfigured;
      case "AUTH_EMAIL_SEND_FAILED":
        return A.errorEmailSendFailed;
      default:
        return A.errorUnknown;
    }
  };

  const switchMode = (next: Mode) => {
    setMode(next);
    setError(null);
    setResetRequested(false);
  };

  const formValue = (form: HTMLFormElement, name: string) =>
    String(new FormData(form).get(name) ?? "");

  /** Email + password sign in. */
  const handleSignIn = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setIsLoading(true);
    setError(null);
    try {
      const result = await signIn("password", {
        email: formValue(form, "email"),
        password: formValue(form, "password"),
        flow: "signIn",
      });
      if (!result?.signingIn) {
        // Only happens for an account that never completed email verification.
        setPendingEmail(formValue(form, "email"));
        switchMode("verifyEmail");
      }
    } catch (err) {
      setError(authErrorCode(err));
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Create an account. The address is verified once with a 6-digit code, which
   * is also what allows an existing (already verified) identity to be reused
   * instead of creating a second workspace for the same email.
   */
  const handleSignUp = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setError(null);

    const email = formValue(form, "email");
    const password = formValue(form, "password");
    const confirmation = formValue(form, "confirmPassword");
    const check = checkNewPassword(password, confirmation);
    if (!check.ok) {
      setError(check.code);
      return;
    }

    setIsLoading(true);
    try {
      const result = await signIn("password", {
        name: formValue(form, "name"),
        email,
        password,
        flow: "signUp",
      });
      if (result?.signingIn) return; // already-verified identity: session issued
      setPendingEmail(email);
      switchMode("verifyEmail");
    } catch (err) {
      setError(authErrorCode(err));
    } finally {
      setIsLoading(false);
    }
  };

  /** One-time code that proves ownership of the address (never per login). */
  const handleVerifyEmail = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setIsLoading(true);
    setError(null);
    try {
      await signIn("password", {
        email: pendingEmail || formValue(form, "email"),
        code: formValue(form, "code"),
        flow: "email-verification",
      });
    } catch (err) {
      setError(authErrorCode(err));
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Ask for a recovery code.
   *
   * SECURITY: the answer is ALWAYS the same neutral message. Whether the
   * address exists, whether the mail was queued — none of it is observable
   * from this screen, so the form cannot be used to enumerate accounts.
   */
  const handleResetRequest = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const email = formValue(form, "email");
    setIsLoading(true);
    setError(null);
    let failure: unknown = null;
    try {
      await signIn("password", { email, flow: "reset" });
    } catch (err) {
      failure = err;
    } finally {
      // The presentation never varies with the outcome (see resetRequestPresentation).
      const presentation = resetRequestPresentation({ error: failure });
      setPendingEmail(email);
      setResetRequested(presentation.status === "neutral");
      setIsLoading(false);
    }
  };

  /** Choose the new password with the emailed code. */
  const handleResetConfirm = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setError(null);

    const newPassword = formValue(form, "newPassword");
    const confirmation = formValue(form, "confirmPassword");
    const check = checkNewPassword(newPassword, confirmation);
    if (!check.ok) {
      setError(check.code);
      return;
    }

    setIsLoading(true);
    try {
      await signIn("password", {
        email: pendingEmail || formValue(form, "email"),
        code: formValue(form, "code"),
        newPassword,
        flow: "reset-verification",
      });
    } catch (err) {
      setError(authErrorCode(err));
    } finally {
      setIsLoading(false);
    }
  };

  /** Fallback for identities created before passwords existed. */
  const handleRequestOtp = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const email = formValue(form, "email");
    setIsLoading(true);
    setError(null);
    try {
      await signIn("email-otp", { email });
      setPendingEmail(email);
    } catch (err) {
      setError(authErrorCode(err));
    } finally {
      setIsLoading(false);
    }
  };

  const handleOtpVerify = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setIsLoading(true);
    setError(null);
    try {
      await signIn("email-otp", {
        email: pendingEmail || formValue(form, "email"),
        code: formValue(form, "code"),
      });
    } catch (err) {
      setError(authErrorCode(err));
    } finally {
      setIsLoading(false);
    }
  };

  const A = t.auth;
  const alert = errorMessage(error);

  const emailField = (
    <div className="space-y-2">
      <label htmlFor="email" className="text-sm font-medium">
        {A.emailLabel}
      </label>
      <div className="relative">
        <Mail className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          placeholder={A.emailPlaceholder}
          className="pl-9"
          defaultValue={pendingEmail}
          disabled={isLoading}
          required
        />
      </div>
    </div>
  );

  const passwordField = (
    <div className="space-y-2">
      <label htmlFor="password" className="text-sm font-medium">
        {A.passwordLabel}
      </label>
      <div className="relative">
        <Input
          id="password"
          name="password"
          type={showPassword ? "text" : "password"}
          autoComplete="current-password"
          placeholder={A.passwordPlaceholder}
          className="pr-10"
          disabled={isLoading}
          required
        />
        <button
          type="button"
          onClick={() => setShowPassword((v) => !v)}
          aria-label={showPassword ? A.hidePassword : A.showPassword}
          aria-pressed={showPassword}
          title={showPassword ? A.hidePassword : A.showPassword}
          className="absolute right-2 top-2 rounded-lg p-1.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
    </div>
  );

  const codeField = (label: string) => (
    <div className="space-y-2">
      <label htmlFor="code" className="text-sm font-medium">
        {label}
      </label>
      <div className="relative">
        <KeyRound className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" />
        <Input
          id="code"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="000000"
          className="pl-9 tracking-[0.4em]"
          disabled={isLoading}
          required
        />
      </div>
      <p className="text-xs text-muted-foreground">{A.codeHint}</p>
    </div>
  );

  const renderBody = () => {
    if (mode === "signUp") {
      return (
        <>
          <CardHeader className="text-center">
            <CardTitle className="text-xl">{A.signUpTitle}</CardTitle>
            <CardDescription>{A.signUpSubtitle}</CardDescription>
          </CardHeader>
          <form onSubmit={handleSignUp} noValidate>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <label htmlFor="name" className="text-sm font-medium">
                  {A.nameLabel}
                </label>
                <Input
                  id="name"
                  name="name"
                  type="text"
                  autoComplete="name"
                  placeholder={A.namePlaceholder}
                  disabled={isLoading}
                  required
                />
              </div>
              {emailField}
              {passwordField}
              <div className="space-y-2">
                <label htmlFor="confirmPassword" className="text-sm font-medium">
                  {A.confirmPasswordLabel}
                </label>
                <Input
                  id="confirmPassword"
                  name="confirmPassword"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder={A.confirmPasswordPlaceholder}
                  disabled={isLoading}
                  required
                />
              </div>
              <p className="text-xs text-muted-foreground">
                {A.passwordTooShort(PASSWORD_MIN_LENGTH)}
              </p>
              {alert && (
                <p role="alert" className="text-sm text-destructive">
                  {alert}
                </p>
              )}
            </CardContent>
            <CardFooter className="flex-col gap-3">
              <Button
                type="submit"
                className="w-full"
                disabled={isLoading}
                aria-busy={isLoading}
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {A.creatingAccount}
                  </>
                ) : (
                  <>
                    {A.createAccountButton}
                    <ArrowRight className="ml-2 h-4 w-4" />
                  </>
                )}
              </Button>
              <p className="text-sm text-muted-foreground">
                {A.haveAccount}{" "}
                <Button
                  type="button"
                  variant="link"
                  className="h-auto p-0"
                  onClick={() => switchMode("signIn")}
                  disabled={isLoading}
                >
                  {A.signInButton}
                </Button>
              </p>
            </CardFooter>
          </form>
        </>
      );
    }

    if (mode === "verifyEmail") {
      return (
        <>
          <CardHeader className="text-center">
            <CardTitle className="text-xl">{A.verifyTitle}</CardTitle>
            <CardDescription>{A.verifySubtitle(pendingEmail)}</CardDescription>
          </CardHeader>
          <form onSubmit={handleVerifyEmail}>
            <CardContent className="space-y-4">
              {codeField(A.codeLabel)}
              {alert && (
                <p role="alert" className="text-sm text-destructive">
                  {alert}
                </p>
              )}
            </CardContent>
            <CardFooter className="flex-col gap-3">
              <Button
                type="submit"
                className="w-full"
                disabled={isLoading}
                aria-busy={isLoading}
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {A.verifying}
                  </>
                ) : (
                  <>
                    {A.verifyButton}
                    <ArrowRight className="ml-2 h-4 w-4" />
                  </>
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="w-full"
                onClick={() => switchMode("signUp")}
                disabled={isLoading}
              >
                <ArrowLeft className="mr-2 h-4 w-4" />
                {A.verifyChangeEmail}
              </Button>
            </CardFooter>
          </form>
        </>
      );
    }

    if (mode === "resetRequest") {
      return (
        <>
          <CardHeader className="text-center">
            <CardTitle className="text-xl">{A.resetTitle}</CardTitle>
            <CardDescription>{A.resetSubtitle}</CardDescription>
          </CardHeader>
          <form onSubmit={handleResetRequest}>
            <CardContent className="space-y-4">
              {emailField}
              {resetRequested && (
                <div
                  role="status"
                  className="rounded-lg border border-primary/30 bg-primary/5 p-3 text-sm"
                >
                  <span className="block font-medium">{A.resetSentTitle}</span>
                  <span className="mt-1 block text-xs text-muted-foreground">
                    {A.resetSentNeutral}
                  </span>
                </div>
              )}
            </CardContent>
            <CardFooter className="flex-col gap-3">
              <Button
                type="submit"
                className="w-full"
                disabled={isLoading}
                aria-busy={isLoading}
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {A.sending}
                  </>
                ) : (
                  A.resetSendButton
                )}
              </Button>
              {resetRequested && (
                <Button
                  type="button"
                  className="w-full"
                  variant="outline"
                  onClick={() => switchMode("resetConfirm")}
                >
                  {A.resetSubmitButton}
                  <ArrowRight className="ml-2 h-4 w-4" />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                className="w-full"
                onClick={() => switchMode("signIn")}
                disabled={isLoading}
              >
                <ArrowLeft className="mr-2 h-4 w-4" />
                {A.resetBackToSignIn}
              </Button>
            </CardFooter>
          </form>
        </>
      );
    }

    if (mode === "resetConfirm") {
      return (
        <>
          <CardHeader className="text-center">
            <CardTitle className="text-xl">{A.resetTitle}</CardTitle>
            <CardDescription>{A.resetSentNeutral}</CardDescription>
          </CardHeader>
          <form onSubmit={handleResetConfirm} noValidate>
            <CardContent className="space-y-4">
              {codeField(A.resetCodeLabel)}
              <div className="space-y-2">
                <label htmlFor="newPassword" className="text-sm font-medium">
                  {A.resetNewPasswordLabel}
                </label>
                <Input
                  id="newPassword"
                  name="newPassword"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder={A.passwordPlaceholder}
                  disabled={isLoading}
                  required
                />
              </div>
              <div className="space-y-2">
                <label htmlFor="confirmPassword" className="text-sm font-medium">
                  {A.confirmPasswordLabel}
                </label>
                <Input
                  id="confirmPassword"
                  name="confirmPassword"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder={A.confirmPasswordPlaceholder}
                  disabled={isLoading}
                  required
                />
              </div>
              <p className="text-xs text-muted-foreground">
                {A.passwordTooShort(PASSWORD_MIN_LENGTH)}
              </p>
              {alert && (
                <p role="alert" className="text-sm text-destructive">
                  {alert}
                </p>
              )}
            </CardContent>
            <CardFooter className="flex-col gap-3">
              <Button
                type="submit"
                className="w-full"
                disabled={isLoading}
                aria-busy={isLoading}
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {A.sending}
                  </>
                ) : (
                  A.resetSubmitButton
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="w-full"
                onClick={() => switchMode("signIn")}
                disabled={isLoading}
              >
                <ArrowLeft className="mr-2 h-4 w-4" />
                {A.resetBackToSignIn}
              </Button>
            </CardFooter>
          </form>
        </>
      );
    }

    if (mode === "otp") {
      return (
        <>
          <CardHeader className="text-center">
            <CardTitle className="text-xl">{A.otpTitle}</CardTitle>
            <CardDescription>{A.otpSubtitle}</CardDescription>
          </CardHeader>
          <form onSubmit={pendingEmail ? handleOtpVerify : handleRequestOtp}>
            <CardContent className="space-y-4">
              {pendingEmail ? codeField(A.otpCodeLabel) : emailField}
              {alert && (
                <p role="alert" className="text-sm text-destructive">
                  {alert}
                </p>
              )}
            </CardContent>
            <CardFooter className="flex-col gap-3">
              <Button
                type="submit"
                className="w-full"
                disabled={isLoading}
                aria-busy={isLoading}
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    {A.verifying}
                  </>
                ) : pendingEmail ? (
                  A.otpButton
                ) : (
                  A.otpSendButton
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="w-full"
                onClick={() => switchMode("signIn")}
                disabled={isLoading}
              >
                <ArrowLeft className="mr-2 h-4 w-4" />
                {A.otpBackToPassword}
              </Button>
            </CardFooter>
          </form>
        </>
      );
    }

    return (
      <>
        <CardHeader className="text-center">
          <CardTitle className="text-xl">{A.signInTitle}</CardTitle>
          <CardDescription>{A.signInSubtitle}</CardDescription>
        </CardHeader>
        <form onSubmit={handleSignIn} noValidate>
          <CardContent className="space-y-4">
            {emailField}
            {passwordField}
            <div className="flex items-center justify-between">
              <Button
                type="button"
                variant="link"
                className="h-auto p-0 text-xs"
                onClick={() => switchMode("resetRequest")}
                disabled={isLoading}
              >
                {A.forgotPassword}
              </Button>
              <Button
                type="button"
                variant="link"
                className="h-auto p-0 text-xs"
                onClick={() => switchMode("otp")}
                disabled={isLoading}
              >
                {A.otpUseInstead}
              </Button>
            </div>
            {alert && (
              <p role="alert" className="text-sm text-destructive">
                {alert}
              </p>
            )}
            {demoMode && (
              <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 text-left">
                <p className="flex items-center gap-2 text-xs font-medium text-primary">
                  <FlaskConical className="h-3.5 w-3.5" />
                  {A.demoTitle}
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                  {A.demoSubtitle}
                </p>
                <ul className="mt-2 space-y-1 text-[11px] leading-relaxed text-muted-foreground">
                  <li>• {A.demoItem1}</li>
                  <li>• {A.demoItem2}</li>
                  <li>• {A.demoItem3}</li>
                  <li>• {A.demoItem4}</li>
                </ul>
              </div>
            )}
          </CardContent>
          <CardFooter className="flex-col gap-3">
            <Button
              type="submit"
              className="w-full"
              disabled={isLoading}
              aria-busy={isLoading}
            >
              {isLoading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  {A.signingIn}
                </>
              ) : (
                <>
                  {A.signInButton}
                  <ArrowRight className="ml-2 h-4 w-4" />
                </>
              )}
            </Button>
            <p className="text-sm text-muted-foreground">
              {A.noAccount}{" "}
              <Button
                type="button"
                variant="link"
                className="h-auto p-0"
                onClick={() => switchMode("signUp")}
                disabled={isLoading}
              >
                {A.createAccount}
              </Button>
            </p>
            {!demoMode && (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={() => setDemoMode(true)}
                disabled={isLoading}
              >
                <FlaskConical className="mr-2 h-4 w-4" />
                {t.landing.tryDemo}
              </Button>
            )}
          </CardFooter>
        </form>
      </>
    );
  };

  return (
    <div className="flex min-h-screen flex-col">
      <div className="flex flex-1 items-center justify-center px-4 py-10">
        <Card className="w-full max-w-[380px] pb-0 border shadow-md">
          <div className="flex justify-center px-6 pt-8">
            <button
              type="button"
              onClick={() => navigate("/")}
              className="flex flex-col items-center gap-2 transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              aria-label={A.brandLabel}
            >
              <AgentAIerLogo className="h-24 w-auto" alt="" />
              <span className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.32em] text-muted-foreground">
                <AntheraMark className="h-4 w-4 shrink-0" alt="" />
                {t.landing.parent}
              </span>
            </button>
          </div>
          {renderBody()}
          <div className="rounded-b-lg border-t bg-muted px-6 py-4 text-center text-xs text-muted-foreground">
            {A.securedBy}{" "}
            <a
              href="https://freebuff.com"
              target="_blank"
              rel="noopener noreferrer"
              className="underline transition-colors hover:text-primary"
            >
              freebuff.com
            </a>
          </div>
        </Card>
      </div>
    </div>
  );
}

export default function AuthPage(props: AuthProps) {
  return (
    <Suspense>
      <Auth {...props} />
    </Suspense>
  );
}
