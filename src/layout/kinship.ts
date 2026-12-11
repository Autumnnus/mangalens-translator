/**
 * House rule for adult series: no family relationships between characters.
 * The prompt asks for it; this module is the check after the fact. It looks
 * for family words in a translation so the pipeline can ask for a rewrite and
 * flag what is left. Pure, so the pipeline, tests and the editor share it.
 *
 * Word lists exist for Turkish and English; romanised Japanese family
 * honorifics are checked in every language. Other target languages rely on
 * the prompt alone.
 */

export type KinshipLanguage = "tr" | "en";

export const kinshipLanguage = (targetLanguage: string | null | undefined): KinshipLanguage | null => {
  const value = (targetLanguage || "").trim().toLowerCase();
  if (/^(tr\b|tr-|turk|türk)/.test(value)) return "tr";
  if (/^(en\b|en-|eng)/.test(value)) return "en";
  return null;
};

/** Not preceded / followed by a letter or digit (\b does not know ğ, ı, ş). */
const START = "(?<![\\p{L}\\p{N}])";
const END = "(?![\\p{L}\\p{N}])";

const ROMANISED = [
  "o?nii[- ]?(?:chan|san|sama|tan|chama)",
  "o?nee[- ]?(?:chan|san|sama|tan|chama)",
  "o?(?:kaa|tou)[- ]?(?:chan|san|sama)",
  "aniki|aneki|aniue|aneue|imouto|otouto|ototo",
];

/** Turkish stems that take any suffix: "abla" also finds "ablacığım", "ablamın". */
const TURKISH_STEMS = [
  "abi",
  "abla",
  "ağabey",
  "anne",
  "baba",
  "kardeş",
  "teyze",
  "amca",
  "dayı",
  "yeğen",
  "kuzen",
  "üvey",
  "yenge",
  "enişte",
  "baldız",
  "kayınvalide",
  "kayınpeder",
  "kayınbirader",
  "kaynana",
  "kaynata",
  "ensest",
];
/** Words that start like a stem but mean something else. */
const TURKISH_EXCEPTIONS = new Set(["abide", "abideler", "abidik", "babacan", "babacanca"]);
/** Stems too short or too common on their own: only these forms count. */
const TURKISH_FORMS = [
  // "hala" alone is mostly "hâlâ" (still).
  "hala(?:m|mı|ma|mın|mla|n|sı|cığım|cım|cık)",
  "ana(?:cığım|cım)",
  "oğ(?:ul|lum|lun|lu)\\p{L}*",
  "kızım\\p{L}*",
  "kan bağı\\p{L}*",
];

const ENGLISH_WORDS = [
  // Longest first: the alternation takes the first that matches.
  "(?:mother|father|sister|brother|son|daughter)[- ]in[- ]law",
  "mom|mommy|mum|mummy|mama|mother|motherly",
  "dad|daddy|papa|father|fatherly",
  "sis|sister|brother|sibling|siblings",
  "aunt|auntie|aunty|uncle|niece|nephew|cousin",
  "son|daughter",
  "step[- ]?(?:mom|mommy|mother|dad|daddy|father|sister|sis|brother|bro|son|daughter|family|sibling)",
  "incest|incestuous",
];

const compile = (source: string) => new RegExp(`${START}(?:${source})${END}`, "giu");

const romanised = compile(ROMANISED.join("|"));
const turkishStems = compile(`(?:${TURKISH_STEMS.join("|")})\\p{L}*`);
const turkishForms = compile(TURKISH_FORMS.join("|"));
const english = compile(`(?:${ENGLISH_WORDS.join("|")})(?:s|'s|’s)?`);

const matches = (pattern: RegExp, text: string) => Array.from(text.matchAll(pattern), (match) => match[0]);

/**
 * Family words found in a translation, as written, without duplicates.
 * Empty when there are none (or nothing to check them against).
 */
export const kinshipTerms = (text: string, targetLanguage: string | null | undefined): string[] => {
  if (!text.trim()) return [];
  const language = kinshipLanguage(targetLanguage);
  const lower = language === "tr" ? text.toLocaleLowerCase("tr") : text.toLowerCase();
  const found = [...matches(romanised, lower)];
  if (language === "tr") {
    found.push(...matches(turkishStems, lower).filter((word) => !TURKISH_EXCEPTIONS.has(word)));
    found.push(...matches(turkishForms, lower));
  } else if (language === "en") {
    found.push(...matches(english, lower));
  }
  return Array.from(new Set(found));
};

/**
 * Whether a translation still contains any of the terms flagged earlier; a
 * line fixed by hand no longer needs attention.
 */
export const stillHasKinship = (text: string, terms: readonly string[] | undefined) => {
  if (!terms?.length || !text.trim()) return false;
  const lower = text.toLocaleLowerCase("tr");
  const plain = text.toLowerCase();
  return terms.some((term) => lower.includes(term) || plain.includes(term));
};
