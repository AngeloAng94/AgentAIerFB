import { useNavigate } from "react-router";
import { motion } from "framer-motion";
import { AlertTriangle, ArrowLeft, Home, ShieldAlert } from "lucide-react";
import { AppSidebar } from "@/components/AppSidebar";
import { agentRouteErrorMessage, type AgentRouteErrorKind } from "@/lib/agent/agentRoute";

/**
 * Controlled "agent not found" route state.
 *
 * Rendered instead of the root error boundary whenever `/agent/:id` (or its Test
 * Lab) cannot be served: a deleted agent, a malformed id, an expired deep link
 * or a signed-out session. It always offers a working path back to the
 * dashboard, and it never hides a real server error (that case shows the
 * message).
 */
export function AgentNotFound({
  kind,
  detail,
}: {
  kind: AgentRouteErrorKind;
  detail?: string | null;
}) {
  const navigate = useNavigate();
  const { title, description } = agentRouteErrorMessage(kind);
  const Icon = kind === "AUTHORIZATION_ERROR" ? ShieldAlert : AlertTriangle;

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      <main className="ml-64 flex min-h-screen items-center justify-center px-8">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="w-full max-w-md rounded-2xl border border-border/60 bg-card p-8 text-center"
        >
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400">
            <Icon className="h-6 w-6" />
          </div>
          <h1 className="mt-4 text-lg font-semibold">{title}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{description}</p>
          {kind === "SERVER_ERROR" && detail && (
            <p className="mt-3 rounded-lg bg-destructive/10 p-3 text-left text-xs text-destructive">
              {detail}
            </p>
          )}
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
            <button
              onClick={() => navigate("/dashboard")}
              className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
            >
              <Home className="h-3.5 w-3.5" />
              Back to Dashboard
            </button>
            <button
              onClick={() => navigate(-1)}
              className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Go back
            </button>
          </div>
        </motion.div>
      </main>
    </div>
  );
}
