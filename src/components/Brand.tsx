import { useTheme, type Theme } from "@/lib/theme";

/**
 * Brand assets — the official AgentAIer / ANTHERA SVGs uploaded to the project
 * and served from `/assets/*`. Nothing in this file redraws, recolours, crops,
 * converts or approximates a logo: each component renders the official file
 * as-is, and this module is the single place that decides which file is used.
 *
 * Hierarchy:
 *
 *   AgentAIer                  ← product brand (primary identity)
 *     AI Agent Operating System ← descriptor (part of the official lockup)
 *       by ANTHERA              ← parent company (attribution only, never primary)
 *
 * ── Variant map (read off the artwork, not the filename) ────────────────────
 *
 *   light        dark artwork on a transparent background  → LIGHT surfaces
 *   transparent  light artwork on a transparent background → DARK surfaces
 *   dark         light artwork on an opaque dark plate     → banners / brand
 *                                                            cards only (never
 *                                                            dropped in a light
 *                                                            navbar)
 *
 * Components default to the variant that matches the active UI theme, so
 * `<AgentAIerLogo />` is already correct everywhere. The `variant` prop exists
 * for exceptional contexts (a poster, a social card) only.
 */

const AGENTAIER_MARK = "/assets/agentaier-mark.svg";
const ANTHERA_MARK = "/assets/anthera-mark.svg";

const AGENTAIER_LOCKUP = {
  light: "/assets/agentaier-logo-light.svg",
  transparent: "/assets/agentaier-logo-transparent.svg",
  dark: "/assets/agentaier-logo-dark.svg",
} as const;

const ANTHERA_LOCKUP = {
  light: "/assets/anthera-logo-light.svg",
  transparent: "/assets/anthera-logo-transparent.svg",
  dark: "/assets/anthera-logo-dark.svg",
} as const;

export type LogoVariant = keyof typeof AGENTAIER_LOCKUP;

/** The official lockup each UI theme needs. */
const THEME_VARIANT: Record<Theme, LogoVariant> = {
  light: "light",
  dark: "transparent",
};

function lockupFor(theme: Theme, variant: LogoVariant | undefined, selection: Record<LogoVariant, string>) {
  return selection[variant ?? THEME_VARIANT[theme]];
}

/** Official AgentAIer mark — favicon/app icon and compact icon-only contexts. */
export function AgentAIerMark({
  className = "h-8 w-8",
  alt = "AgentAIer",
}: {
  className?: string;
  alt?: string;
}) {
  return <img src={AGENTAIER_MARK} alt={alt} className={className} draggable={false} />;
}

/** Official AgentAIer lockup (mark + wordmark + descriptor), theme-aware. */
export function AgentAIerLogo({
  variant,
  className = "h-12 w-auto",
  alt = "AgentAIer",
}: {
  variant?: LogoVariant;
  className?: string;
  alt?: string;
}) {
  const { theme } = useTheme();
  return (
    <img
      src={lockupFor(theme, variant, AGENTAIER_LOCKUP)}
      alt={alt}
      className={className}
      draggable={false}
    />
  );
}

/** Official ANTHERA mark — parent-brand attribution. */
export function AntheraMark({
  className = "h-6 w-6",
  alt = "ANTHERA",
}: {
  className?: string;
  alt?: string;
}) {
  return <img src={ANTHERA_MARK} alt={alt} className={className} draggable={false} />;
}

/** Official ANTHERA lockup — parent-brand attribution, theme-aware. */
export function AntheraLogo({
  variant,
  className = "h-10 w-auto",
  alt = "ANTHERA",
}: {
  variant?: LogoVariant;
  className?: string;
  alt?: string;
}) {
  const { theme } = useTheme();
  return (
    <img
      src={lockupFor(theme, variant, ANTHERA_LOCKUP)}
      alt={alt}
      className={className}
      draggable={false}
    />
  );
}
