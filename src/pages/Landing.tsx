import { motion } from "framer-motion";
import { useLanguage, type Language } from "@/lib/i18n";
import { AgentAIerLogo, AntheraMark } from "@/components/Brand";
import { ThemeToggle } from "@/components/ThemeToggle";
import {
  Sparkles,
  ArrowRight,
  Zap,
  Shield,
  Brain,
  Workflow,
  TestTube,
  Gauge,
  ChevronRight,
  Terminal,
  Check,
  FlaskConical,
  Radio,
  Lock,
  GitBranch,
  Users,
} from "lucide-react";
import { useNavigate } from "react-router";
import { useMemo } from "react";
import { useAuth } from "@/hooks/use-auth";
import { exampleDestination, startDestination } from "@/lib/landing/exampleFlow";

const fadeUp = {
  initial: { opacity: 0, y: 24 },
  animate: { opacity: 1, y: 0 },
  transition: { duration: 0.6, ease: [0.22, 1, 0.36, 1] as const },
};

const stagger = {
  animate: { transition: { staggerChildren: 0.08 } },
};

/** Step numbers are structure, not copy. */
const STEP_NUMBERS = ["01", "02", "03", "04"] as const;

const scrollTo = (id: string) => {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth" });
};

export default function Landing() {
  const navigate = useNavigate();
  const { t, lang, setLang } = useLanguage();
  const { isAuthenticated } = useAuth();
  const L = t.landing;

  // Icons are UI, the text comes from the dictionary.
  const features = useMemo(
    () => [
      { icon: Brain, title: L.f1title, description: L.f1desc },
      { icon: Workflow, title: L.f2title, description: L.f2desc },
      { icon: Shield, title: L.f3title, description: L.f3desc },
      { icon: Zap, title: L.f4title, description: L.f4desc },
      { icon: TestTube, title: L.f5title, description: L.f5desc },
      { icon: Gauge, title: L.f6title, description: L.f6desc },
    ],
    [L],
  );

  const steps = useMemo(
    () => [
      { number: STEP_NUMBERS[0], title: L.s1title, description: L.s1desc },
      { number: STEP_NUMBERS[1], title: L.s2title, description: L.s2desc },
      { number: STEP_NUMBERS[2], title: L.s3title, description: L.s3desc },
      { number: STEP_NUMBERS[3], title: L.s4title, description: L.s4desc },
    ],
    [L],
  );

  const trust = useMemo(
    () => [
      { icon: Users, title: L.trustItem1title, description: L.trustItem1desc },
      { icon: Lock, title: L.trustItem2title, description: L.trustItem2desc },
      { icon: Shield, title: L.trustItem3title, description: L.trustItem3desc },
      { icon: GitBranch, title: L.trustItem4title, description: L.trustItem4desc },
    ],
    [L],
  );

  /**
   * The eight examples. The prompt is the payload: it is carried into the
   * creation flow (through authentication when necessary) so the selected
   * example is never silently dropped.
   */
  const examples = useMemo(
    () =>
      [
        { title: L.ex1title, description: L.ex1desc, prompt: L.ex1prompt },
        { title: L.ex2title, description: L.ex2desc, prompt: L.ex2prompt },
        { title: L.ex3title, description: L.ex3desc, prompt: L.ex3prompt },
        { title: L.ex4title, description: L.ex4desc, prompt: L.ex4prompt },
        { title: L.ex5title, description: L.ex5desc, prompt: L.ex5prompt },
        { title: L.ex6title, description: L.ex6desc, prompt: L.ex6prompt },
        { title: L.ex7title, description: L.ex7desc, prompt: L.ex7prompt },
        { title: L.ex8title, description: L.ex8desc, prompt: L.ex8prompt },
      ] as const,
    [L],
  );

  const openExample = (prompt: string) =>
    navigate(exampleDestination(isAuthenticated, prompt));

  /** Destinations are deliberate, never a generic bounce to /auth. */
  const goSignIn = () => navigate(startDestination(isAuthenticated, "/dashboard"));
  const goGetStarted = () =>
    navigate(
      isAuthenticated
        ? "/agent/create"
        : `/auth?returnTo=${encodeURIComponent("/agent/create")}&tab=signup`,
    );
  const goDemo = () => navigate(startDestination(isAuthenticated, "/dashboard", { demo: true }));

  const languages: { code: Language; label: string; name: string }[] = [
    { code: "it", label: L.langIt, name: L.langItName },
    { code: "en", label: L.langEn, name: L.langEnName },
  ];

  return (
    <div className="relative min-h-screen overflow-x-hidden bg-background text-foreground">
      {/* Anthera brand rule — the same four-stop gradient as the family site. */}
      <div aria-hidden className="anthera-gradient-bar absolute inset-x-0 top-0 z-[60] h-[3px]" />

      {/* ── Navigation ── */}
      <header className="sticky top-0 z-50 border-b border-border/60 bg-background/70 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-3 px-6">
          <button
            type="button"
            onClick={() => navigate("/")}
            className="flex items-center gap-3 rounded-lg text-left transition-opacity hover:opacity-90"
            aria-label={L.product}
          >
            <AgentAIerLogo className="h-10 w-auto shrink-0 sm:h-12" alt="" />
            <span className="hidden text-[9px] uppercase tracking-[0.24em] text-muted-foreground sm:block">
              {L.descriptor}
            </span>
          </button>

          <nav className="hidden items-center gap-1 md:flex" aria-label={L.product}>
            <button
              type="button"
              onClick={() => scrollTo("how-it-works")}
              className="rounded-xl px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {L.navHow}
            </button>
            <button
              type="button"
              onClick={() => scrollTo("examples")}
              className="rounded-xl px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {L.navExamples}
            </button>
            <button
              type="button"
              onClick={() => scrollTo("modes")}
              className="rounded-xl px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {L.navModes}
            </button>
          </nav>

          <div className="flex items-center gap-2">
            {/* Language selector: a real, persisted, keyboard-reachable toggle. */}
            <div
              className="flex items-center rounded-xl border border-border/70 p-0.5"
              role="group"
              aria-label={L.languageLabel}
            >
              {languages.map((option) => (
                <button
                  key={option.code}
                  type="button"
                  onClick={() => setLang(option.code)}
                  aria-pressed={lang === option.code}
                  aria-label={option.name}
                  title={option.name}
                  className={
                    lang === option.code
                      ? "rounded-lg bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground"
                      : "rounded-lg px-2.5 py-1 text-xs font-semibold text-muted-foreground transition-colors hover:text-foreground"
                  }
                >
                  {option.label}
                </button>
              ))}
            </div>

            {/* Light/Dark switch: same footprint as the language control. */}
            <ThemeToggle />

            <button
              type="button"
              onClick={goSignIn}
              className="hidden rounded-xl px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground sm:inline-flex"
            >
              {L.signIn}
            </button>
            <button
              type="button"
              onClick={goGetStarted}
              className="rounded-xl bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90"
            >
              {L.getStarted}
            </button>
          </div>
        </div>
      </header>

      {/* ── Hero ── */}
      <section className="relative overflow-hidden">
        {/* Discreet blue → cyan glow, never a heavy bloom. */}
        <div aria-hidden className="anthera-glow pointer-events-none absolute inset-0" />

        <div className="relative mx-auto max-w-6xl px-6 pb-20 pt-24 text-center">
          <motion.div {...fadeUp}>
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-primary/25 bg-primary/10 px-4 py-1.5 font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-primary">
              <Sparkles className="h-3.5 w-3.5" />
              {L.badge}
            </div>
          </motion.div>

          <motion.h1
            {...fadeUp}
            transition={{ ...fadeUp.transition, delay: 0.1 }}
            className="mx-auto max-w-3xl text-4xl font-bold leading-tight tracking-tight sm:text-5xl lg:text-6xl"
          >
            {L.h1a} <span className="anthera-gradient-text">{L.h1b}</span>
          </motion.h1>

          <motion.p
            {...fadeUp}
            transition={{ ...fadeUp.transition, delay: 0.2 }}
            className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-muted-foreground"
          >
            {L.subtitle}
          </motion.p>

          <motion.div
            {...fadeUp}
            transition={{ ...fadeUp.transition, delay: 0.3 }}
            className="mt-10 flex flex-wrap items-center justify-center gap-4"
          >
            <button
              type="button"
              onClick={goDemo}
              className="anthera-shadow inline-flex items-center gap-2 rounded-xl bg-primary px-7 py-3.5 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary/90"
            >
              <FlaskConical className="h-4 w-4" />
              {L.tryDemo}
            </button>
            <button
              type="button"
              onClick={goGetStarted}
              className="inline-flex items-center gap-2 rounded-xl border border-border/70 bg-card/60 px-7 py-3.5 text-sm font-semibold text-foreground transition-all hover:border-primary/40 hover:bg-accent"
            >
              {L.ctaButton}
              <ArrowRight className="h-4 w-4" />
            </button>
          </motion.div>

          <motion.p
            {...fadeUp}
            transition={{ ...fadeUp.transition, delay: 0.35 }}
            className="mx-auto mt-4 max-w-xl text-xs text-muted-foreground"
          >
            {L.demoHint}
          </motion.p>
        </div>
      </section>

      {/* ── Examples ── */}
      <section id="examples" className="border-t border-border/60 bg-card/25">
        <div className="mx-auto max-w-6xl px-6 py-24">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-80px" }}
            transition={{ duration: 0.5 }}
            className="text-center"
          >
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.2em] text-primary">
              {L.navExamples}
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight">{L.examplesTitle}</h2>
            <p className="mx-auto mt-4 max-w-2xl text-muted-foreground">{L.examplesSubtitle}</p>
          </motion.div>

          <motion.div
            variants={stagger}
            initial="initial"
            whileInView="animate"
            viewport={{ once: true, margin: "-80px" }}
            className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
          >
            {examples.map((example) => (
              <motion.button
                key={example.title}
                type="button"
                variants={fadeUp}
                onClick={() => openExample(example.prompt)}
                className="anthera-shadow group flex h-full flex-col rounded-2xl border border-border/70 bg-card p-5 text-left transition-all hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                aria-label={`${L.exampleCta}: ${example.title}`}
              >
                <span className="flex items-center gap-2">
                  <Terminal className="h-3.5 w-3.5 text-primary/60" />
                  <span className="text-sm font-semibold">{example.title}</span>
                </span>
                <span className="mt-2 flex-1 text-xs leading-relaxed text-muted-foreground">
                  {example.description}
                </span>
                <span className="mt-3 line-clamp-3 rounded-xl border border-border/50 bg-muted/50 p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
                  {example.prompt}
                </span>
                <span className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-primary">
                  {L.exampleCta}
                  <ChevronRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                </span>
              </motion.button>
            ))}
          </motion.div>

          <p className="mt-8 text-center text-xs text-muted-foreground">{L.examplesNote}</p>
        </div>
      </section>

      {/* ── How It Works ── */}
      <section id="how-it-works" className="border-t border-border/60">
        <div className="mx-auto max-w-6xl px-6 py-24">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-80px" }}
            transition={{ duration: 0.5 }}
            className="text-center"
          >
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.2em] text-primary">
              {L.howItWorks}
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight">{L.stepsTitle}</h2>
            <p className="mx-auto mt-4 max-w-lg text-muted-foreground">{L.stepsSubtitle}</p>
          </motion.div>

          <motion.div
            variants={stagger}
            initial="initial"
            whileInView="animate"
            viewport={{ once: true, margin: "-80px" }}
            className="mt-16 grid gap-6 sm:grid-cols-2 lg:grid-cols-4"
          >
            {steps.map((step) => (
              <motion.div
                key={step.number}
                variants={fadeUp}
                className="anthera-shadow group relative rounded-2xl border border-border/70 bg-card p-6 transition-all hover:border-primary/40"
              >
                <span className="font-mono text-4xl font-bold text-primary/20 transition-colors group-hover:text-primary/35">
                  {step.number}
                </span>
                <h3 className="mt-3 text-lg font-semibold">{step.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  {step.description}
                </p>
              </motion.div>
            ))}
          </motion.div>
        </div>
      </section>

      {/* ── Features ── */}
      <section className="border-t border-border/60 bg-card/25">
        <div className="mx-auto max-w-6xl px-6 py-24">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-80px" }}
            transition={{ duration: 0.5 }}
            className="text-center"
          >
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.2em] text-primary">
              {L.featuresTitle}
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight">{L.featuresSubtitle}</h2>
          </motion.div>

          <motion.div
            variants={stagger}
            initial="initial"
            whileInView="animate"
            viewport={{ once: true, margin: "-80px" }}
            className="mt-16 grid gap-5 sm:grid-cols-2 lg:grid-cols-3"
          >
            {features.map((feature) => (
              <motion.div
                key={feature.title}
                variants={fadeUp}
                className="anthera-shadow group rounded-2xl border border-border/70 bg-card p-6 transition-all hover:border-primary/40"
              >
                <div className="flex h-10 w-10 items-center justify-center rounded-2xl border border-primary/25 bg-primary/10 text-primary transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
                  <feature.icon className="h-5 w-5" />
                </div>
                <h3 className="mt-4 text-base font-semibold">{feature.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  {feature.description}
                </p>
              </motion.div>
            ))}
          </motion.div>
        </div>
      </section>

      {/* ── Demo & Live ── */}
      <section id="modes" className="border-t border-border/60">
        <div className="mx-auto max-w-6xl px-6 py-24">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-80px" }}
            transition={{ duration: 0.5 }}
            className="text-center"
          >
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.2em] text-primary">
              {L.modesTitle}
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight">{L.modesSubtitle}</h2>
            <p className="mx-auto mt-4 max-w-2xl text-muted-foreground">{L.modesDesc}</p>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-80px" }}
            transition={{ duration: 0.5, delay: 0.15 }}
            className="mx-auto mt-12 grid max-w-4xl gap-5 sm:grid-cols-2"
          >
            <div className="rounded-2xl border border-primary/30 bg-primary/[0.06] p-6">
              <h3 className="inline-flex items-center gap-2 text-sm font-semibold text-primary">
                <FlaskConical className="h-4 w-4" />
                {L.demoTitle}
              </h3>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{L.demoDesc}</p>
              <ul className="mt-4 space-y-2.5">
                {[L.demoItem1, L.demoItem2, L.demoItem3].map((item) => (
                  <li key={item} className="flex items-start gap-2 text-sm text-foreground">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                    {item}
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-2xl border border-border/70 bg-card p-6">
              <h3 className="inline-flex items-center gap-2 text-sm font-semibold">
                <Radio className="h-4 w-4 text-primary" />
                {L.liveTitle}
              </h3>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{L.liveDesc}</p>
              <ul className="mt-4 space-y-2.5">
                {[L.liveItem1, L.liveItem2, L.liveItem3].map((item) => (
                  <li key={item} className="flex items-start gap-2 text-sm text-foreground">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          </motion.div>

          <p className="mx-auto mt-6 max-w-2xl text-center text-xs text-muted-foreground">
            {L.modesNote}
          </p>
        </div>
      </section>

      {/* ── Trust ── */}
      <section className="border-t border-border/60 bg-card/25">
        <div className="mx-auto max-w-6xl px-6 py-24">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-80px" }}
            transition={{ duration: 0.5 }}
            className="text-center"
          >
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.2em] text-primary">
              {L.trustTitle}
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight">{L.trustSubtitle}</h2>
          </motion.div>

          <motion.div
            variants={stagger}
            initial="initial"
            whileInView="animate"
            viewport={{ once: true, margin: "-80px" }}
            className="mt-14 grid gap-5 sm:grid-cols-2"
          >
            {trust.map((item) => (
              <motion.div
                key={item.title}
                variants={fadeUp}
                className="rounded-2xl border border-border/70 bg-card p-6"
              >
                <div className="flex items-center gap-3">
                  <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
                    <item.icon className="h-4 w-4" />
                  </span>
                  <h3 className="text-sm font-semibold">{item.title}</h3>
                </div>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  {item.description}
                </p>
              </motion.div>
            ))}
          </motion.div>
        </div>
      </section>

      {/* ── Not a chatbot ── */}
      <section className="border-t border-border/60">
        <div className="mx-auto max-w-6xl px-6 py-24">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-80px" }}
            transition={{ duration: 0.5 }}
            className="text-center"
          >
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.2em] text-primary">
              {L.comparisonTitle}
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight">{L.comparisonSubtitle}</h2>
            <p className="mx-auto mt-4 max-w-2xl text-muted-foreground">{L.comparisonDesc}</p>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "-80px" }}
            transition={{ duration: 0.5, delay: 0.15 }}
            className="mx-auto mt-12 grid max-w-3xl gap-4 sm:grid-cols-2"
          >
            <div className="rounded-2xl border border-border/70 bg-card p-6">
              <h3 className="text-sm font-semibold text-muted-foreground">{L.chatbotTitle}</h3>
              <ul className="mt-4 space-y-2.5">
                {L.chatbotItems.map((item) => (
                  <li key={item} className="flex items-center gap-2 text-sm text-muted-foreground">
                    <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/30" />
                    {item}
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-2xl border border-primary/30 bg-primary/[0.06] p-6">
              <h3 className="text-sm font-semibold text-primary">{L.agentTitle}</h3>
              <ul className="mt-4 space-y-2.5">
                {L.agentItems.map((item) => (
                  <li key={item} className="flex items-center gap-2 text-sm text-foreground">
                    <Check className="h-3.5 w-3.5 text-primary" />
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          </motion.div>
        </div>
      </section>

      {/* ── Closing CTA ── */}
      <section className="border-t border-border/60 bg-card/25">
        <div className="mx-auto max-w-6xl px-6 py-24 text-center">
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.5 }}
          >
            <h2 className="text-3xl font-bold tracking-tight">{L.ctaTitle}</h2>
            <p className="mx-auto mt-4 max-w-md text-muted-foreground">{L.ctaSubtitle}</p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={goGetStarted}
                className="anthera-shadow inline-flex items-center gap-2 rounded-xl bg-primary px-8 py-3.5 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary/90"
              >
                {L.ctaButton}
                <ArrowRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => scrollTo("how-it-works")}
                className="inline-flex items-center gap-2 rounded-xl border border-border/70 bg-card/60 px-8 py-3.5 text-sm font-semibold text-foreground transition-all hover:border-primary/40 hover:bg-accent"
              >
                {L.ctaSecondary}
              </button>
            </div>
          </motion.div>
        </div>
      </section>

      {/* ── Footer ── */}
      <footer className="border-t border-border/60">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-4 px-6 py-6 sm:flex-row">
          <div className="flex items-center gap-3 text-sm text-muted-foreground">
            <AgentAIerLogo className="h-14 w-auto shrink-0" />
            <div className="leading-tight">
              <span className="block text-[10px] uppercase tracking-[0.24em]">
                {L.descriptor}
              </span>
              <span className="mt-1 flex items-center gap-1.5 text-[10px] uppercase tracking-[0.24em]">
                <AntheraMark className="h-4 w-4 shrink-0" alt="" />
                {L.parent}
              </span>
            </div>
          </div>
          <div className="text-center sm:text-right">
            <p className="text-xs text-muted-foreground/80">{L.footerTagline}</p>
            <p className="mt-1 text-[11px] text-muted-foreground/60">{L.footerNote}</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
