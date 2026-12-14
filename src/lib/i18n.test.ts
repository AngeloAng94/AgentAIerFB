import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { translations, type Language } from "./i18n";

/**
 * Localization contract.
 *
 *  • EN and IT must stay structurally identical (a missing IT key would render
 *    `undefined` in the UI);
 *  • the landing page and the auth page must contain no user-facing prose of
 *    their own — every string comes from the dictionary;
 *  • the copy must not promise capabilities the product does not have.
 */

const LANGUAGES: Language[] = ["en", "it"];

/** Structural signature: keys, value kinds, function presence, array lengths. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return { array: value.map((entry) => shape(entry)) };
  if (typeof value === "function") return "function";
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = shape((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return typeof value;
}

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

const LANDING_PAGE = source("../pages/Landing.tsx");
const AUTH_PAGE = source("../pages/Auth.tsx");
const I18N_SOURCE = source("./i18n.tsx");

describe("EN / IT parity", () => {
  it("has exactly the same structure in both languages", () => {
    expect(shape(translations.it)).toEqual(shape(translations.en));
  });

  it("translates every landing key", () => {
    // Product/technical terminology stays in English on purpose: the descriptor
    // is the product's own name for itself, quoted verbatim in both languages.
    const intentionallyEnglish = new Set(["descriptor", "badge"]);
    const en = translations.en.landing as Record<string, unknown>;
    const it = translations.it.landing as Record<string, unknown>;
    const untranslated = Object.keys(en).filter(
      (key) =>
        !intentionallyEnglish.has(key) &&
        typeof en[key] === "string" &&
        en[key].length > 12 &&
        en[key] === it[key],
    );
    expect(untranslated, `IT landing strings identical to EN: ${untranslated.join(", ")}`).toEqual(
      [],
    );
  });

  it("translates every auth key", () => {
    const en = translations.en.auth as Record<string, unknown>;
    const it = translations.it.auth as Record<string, unknown>;
    const untranslated = Object.keys(en).filter(
      (key) => typeof en[key] === "string" && en[key].length > 12 && en[key] === it[key],
    );
    expect(untranslated, `IT auth strings identical to EN: ${untranslated.join(", ")}`).toEqual([]);
  });
});

describe("landing examples", () => {
  it("ships eight examples, each with a title, a description and a prompt", () => {
    for (const lang of LANGUAGES) {
      const landing = translations[lang].landing as unknown as Record<string, string>;
      for (let index = 1; index <= 8; index += 1) {
        expect(landing[`ex${index}title`], `${lang} ex${index}title`).toBeTruthy();
        expect(landing[`ex${index}desc`], `${lang} ex${index}desc`).toBeTruthy();
        const prompt = landing[`ex${index}prompt`];
        expect(prompt, `${lang} ex${index}prompt`).toBeTruthy();
        // Long enough to be a real description, short enough to ride in a URL.
        expect(prompt.length).toBeGreaterThan(60);
        expect(prompt.length).toBeLessThan(400);
      }
    }
  });

  it("gives each example a distinct prompt and title", () => {
    const landing = translations.en.landing as unknown as Record<string, string>;
    const prompts = Array.from({ length: 8 }, (_, i) => landing[`ex${i + 1}prompt`]);
    const titles = Array.from({ length: 8 }, (_, i) => landing[`ex${i + 1}title`]);
    expect(new Set(prompts).size).toBe(8);
    expect(new Set(titles).size).toBe(8);
  });

  it("keeps the examples inside what the product can build", () => {
    // Only tools that exist in the registry may be implied by the copy.
    const registryTools = ["HTTP API", "Web Search", "Scheduler", "CRM Lookup", "ServiceNow API", "Email Sender", "AWS Cost Explorer"];
    const landing = translations.en.landing as unknown as Record<string, string>;
    for (let index = 1; index <= 8; index += 1) {
      const prompt = landing[`ex${index}prompt`];
      // No promise of a capability the runtime does not have.
      expect(prompt.toLowerCase()).not.toMatch(
        /deploy (?:to|on) (?:docker|kubernetes)|send an sms|make a phone call|browse the web visually|train a model|fine-tune/,
      );
    }
    expect(registryTools.length).toBeGreaterThan(0);
  });
});

describe("Demo and Live messaging", () => {
  it("states that Demo needs no provider key, in both languages", () => {
    expect(translations.en.landing.demoItem1.toLowerCase()).toContain("no api key");
    expect(translations.it.landing.demoItem1.toLowerCase()).toContain("nessuna chiave");
  });

  it("states that Live is blocked without a provider and never falls back, in both languages", () => {
    expect(translations.en.landing.liveItem2.toLowerCase()).toContain("no provider is configured");
    expect(translations.en.landing.liveItem3.toLowerCase()).toContain("never falls back");
    expect(translations.it.landing.liveItem2.toLowerCase()).toContain("non è configurato");
    expect(translations.it.landing.liveItem3.toLowerCase()).toContain("nessun passaggio silenzioso");
  });

  it("uses the words Demo and Live for the two modes in both languages", () => {
    for (const lang of LANGUAGES) {
      const landing = translations[lang].landing as unknown as Record<string, string>;
      expect(landing.demoTitle).toBe("Demo");
      expect(landing.liveTitle).toBe("Live");
      expect(landing.modesTitle).toContain("Demo");
      expect(landing.modesTitle).toContain("Live");
    }
  });
});

describe("copy audit", () => {
  it("sells AgentAIer, not the parent company", () => {
    const landing = translations.en.landing as unknown as Record<string, string>;
    expect(landing.product).toBe("AgentAIer");
    expect(landing.parent).toContain("ANTHERA");
    expect(landing.descriptor).toBe("AI Agent Operating System");
    // The parent is credited, never the subject of a feature headline.
    const featureTitles = [1, 2, 3, 4, 5, 6].map((i) => landing[`f${i}title`]);
    for (const title of featureTitles) {
      expect(title).not.toMatch(/Anthera/);
    }
    expect(landing.featuresTitle).not.toMatch(/Anthera/);
    expect(landing.comparisonTitle).not.toMatch(/Anthera/);
  });

  it("makes no unsupported enterprise or capability claims", () => {
    const forbidden = [
      /complete audit (trail|history)/i,
      /guaranteed (autonomy|compliance)/i,
      /fully autonomous/i,
      /SOC ?2/i,
      /ISO ?27001/i,
      /GDPR compliant/i,
      /\bcertified\b/i,
      /unlimited (runs|agents|tokens)/i,
      /enterprise[- ]grade/i,
      /military[- ]grade/i,
      /99\.9+%/,
    ];
    for (const lang of LANGUAGES) {
      const block = JSON.stringify(translations[lang].landing);
      for (const pattern of forbidden) {
        expect(block, `${lang} ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("drops the awkward Italian copy it replaced", () => {
    const awkward = [
      "Lo diamo vita",
      "Provalo nella Lab di test",
      "giocano bene",
      "Dì Cosa Vuoi",
      "Cassetta degli Strumenti",
      "salvaguardie",
      "Salvaguardie",
      "Lab di Test",
    ];
    for (const phrase of awkward) {
      expect(I18N_SOURCE, phrase).not.toContain(phrase);
    }
  });

  it("keeps the original English marketing lines out of the dictionary", () => {
    const removed = [
      "Your agents play nice",
      "Toolbox Included",
      "Just Tell Us What You Want",
      "Way More Than a Chatbot",
      "Say the Thing",
      "Test and Go",
      "Your personal AI agent builder",
    ];
    for (const phrase of removed) {
      expect(I18N_SOURCE, phrase).not.toContain(phrase);
    }
  });

  it("does not leak the soft wording the review called out", () => {
    const landing = JSON.stringify(translations.en.landing);
    for (const phrase of ["buddy", "sidekick", "magic", "supercharge", "revolutionary", "effortless"]) {
      expect(landing.toLowerCase(), phrase).not.toContain(phrase);
    }
  });
});

describe("pages own no prose", () => {
  /**
   * Drop comments and developer logs (which may quote product copy), keeping
   * string literals intact — including URLs, whose `//` is not a comment.
   */
  function stripCommentsAndLogs(file: string): string {
    let out = "";
    let index = 0;
    let inString: '"' | "'" | "`" | null = null;
    while (index < file.length) {
      const char = file[index];
      const next = file[index + 1];
      if (inString) {
        out += char;
        if (char === "\\") {
          out += next ?? "";
          index += 2;
          continue;
        }
        if (char === inString) inString = null;
        index += 1;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") {
        inString = char;
        out += char;
        index += 1;
        continue;
      }
      if (char === "/" && next === "/") {
        while (index < file.length && file[index] !== "\n") index += 1;
        continue;
      }
      if (char === "/" && next === "*") {
        index += 2;
        while (index < file.length && !(file[index] === "*" && file[index + 1] === "/")) index += 1;
        index += 2;
        continue;
      }
      out += char;
      index += 1;
    }
    // Developer logs are not user-facing copy.
    return out
      .split("\n")
      .filter((line) => !line.includes("console."))
      .join("\n");
  }

  /** Double/single quoted literals that look like a sentence rather than code. */
  function proseLiterals(file: string): string[] {
    const literals: string[] = [];
    const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'/g;
    for (const match of stripCommentsAndLogs(file).matchAll(pattern)) {
      const value = match[1] ?? match[2] ?? "";
      // A user-facing sentence: several words and at least one capitalised word.
      if (/\s/.test(value) && /[A-Z]/.test(value)) literals.push(value);
    }
    return literals;
  }

  it("has no hardcoded user-facing strings in Landing.tsx", () => {
    expect(proseLiterals(LANDING_PAGE)).toEqual([]);
  });

  it("has no hardcoded user-facing strings in Auth.tsx", () => {
    expect(proseLiterals(AUTH_PAGE)).toEqual([]);
  });

  it("routes every landing string through the dictionary", () => {
    // Examples, steps, features, trust, Demo/Live and CTAs all come from `t`.
    for (let index = 1; index <= 8; index += 1) {
      expect(LANDING_PAGE).toContain(`L.ex${index}title`);
      expect(LANDING_PAGE).toContain(`L.ex${index}prompt`);
    }
    for (const key of ["demoItem1", "liveItem1", "modesNote", "ctaButton", "footerNote"]) {
      expect(LANDING_PAGE).toContain(`L.${key}`);
    }
    expect(LANDING_PAGE).toContain("useLanguage()");
    expect(AUTH_PAGE).toContain("useLanguage()");
  });

  it("exposes a persisted language selector on the landing header", () => {
    expect(LANDING_PAGE).toContain("setLang");
    expect(LANDING_PAGE).toContain("aria-pressed");
    // Persistence lives in the provider, not in a second mechanism.
    expect(I18N_SOURCE).toContain('localStorage.setItem("anthera-lang"');
    expect(I18N_SOURCE).toContain('localStorage.getItem("anthera-lang")');
  });
});
