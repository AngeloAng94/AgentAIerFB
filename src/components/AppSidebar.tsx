import { NavLink } from "react-router";
import { useAuth } from "@/hooks/use-auth";
import { useLanguage } from "@/lib/i18n";
import {
  LayoutDashboard,
  Plus,
  Wrench,
  Settings as SettingsIcon,
  LogOut,
  Globe,
} from "lucide-react";
import { AgentAIerLogo } from "@/components/Brand";
import { ThemeToggle } from "@/components/ThemeToggle";
import { cn } from "@/lib/utils";
import { motion } from "framer-motion";

export function AppSidebar() {
  const { user, signOut } = useAuth();
  const { t, lang, toggleLang } = useLanguage();

  const navItems = [
    { to: "/dashboard", icon: LayoutDashboard, label: t.sidebar.myAgents },
    { to: "/agent/create", icon: Plus, label: t.sidebar.newAgent },
    { to: "/tools", icon: Wrench, label: t.sidebar.toolbox },
    { to: "/settings", icon: SettingsIcon, label: t.sidebar.settings },
  ];

  return (
    <motion.aside
      initial={{ x: -20, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      transition={{ duration: 0.3 }}
      className="fixed left-0 top-0 z-40 flex h-screen w-64 flex-col border-r border-border bg-card"
    >
      {/* Brand: AgentAIer (product) */}
      <div className="flex h-16 items-center justify-between border-b border-border px-5">
        <AgentAIerLogo className="h-11 w-auto shrink-0" />
        {/* Theme + language: both preferences stay reachable on every screen. */}
        <div className="flex items-center gap-1.5">
          <ThemeToggle className="h-7 w-7" />
          <button
            onClick={toggleLang}
            className="flex h-7 items-center gap-1 rounded-lg border border-border bg-background px-2 text-[11px] font-semibold text-muted-foreground transition-all hover:bg-accent hover:text-foreground"
            title={lang === "en" ? "Passa all'italiano" : "Switch to English"}
          >
            <Globe className="h-3 w-3" />
            {lang === "en" ? "IT" : "EN"}
          </button>
        </div>
      </div>

      {/* Navigation */}
      <nav className="flex-1 space-y-1 px-3 py-4">
        {navItems.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            className={({ isActive }) =>
              cn(
                "flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-all duration-150",
                isActive
                  ? "bg-primary/10 text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )
            }
          >
            <item.icon className="h-4 w-4" />
            {item.label}
          </NavLink>
        ))}
      </nav>

      {/* User section */}
      <div className="border-t border-border p-3">
        <div className="flex items-center gap-3 rounded-lg px-3 py-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/10 text-xs font-semibold text-primary">
            {user?.name?.[0]?.toUpperCase() || user?.email?.[0]?.toUpperCase() || "A"}
          </div>
          <div className="flex-1 truncate">
            <p className="truncate text-sm font-medium">{user?.name || "User"}</p>
            <p className="truncate text-xs text-muted-foreground">{user?.email || ""}</p>
          </div>
          <button
            onClick={() => signOut()}
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title={t.sidebar.signOut}
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </motion.aside>
  );
}
