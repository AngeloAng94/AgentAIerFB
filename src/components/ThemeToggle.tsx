import { Moon, Sun } from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

/**
 * Light/Dark switch. Deliberately the same visual language as the IT/EN
 * selector — same border, radius, hover and focus treatment — but icon-sized so
 * both preferences fit the header on mobile without crowding it.
 *
 * The icon shows the *active* theme; the accessible name and tooltip describe
 * the action, and `aria-pressed` exposes the current state.
 */
export function ThemeToggle({ className }: { className?: string }) {
  const { theme, toggleTheme } = useTheme();
  const { t } = useLanguage();

  const isDark = theme === "dark";
  const label = isDark ? t.theme.switchToLight : t.theme.switchToDark;
  const Icon = isDark ? Moon : Sun;

  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={label}
      aria-pressed={isDark}
      title={label}
      className={cn(
        "flex h-8 w-8 items-center justify-center rounded-xl border border-border/70 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        className,
      )}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}
