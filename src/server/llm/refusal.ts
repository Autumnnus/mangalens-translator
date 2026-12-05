/**
 * Recognising refusals that do not come with a refusal flag: a provider's
 * content filter reported as a plain HTTP error, or a model that answers a
 * request with an apology instead of JSON or instead of a translation.
 *
 * Both lists are deliberately narrow. A false positive throws away a good
 * answer (or a real line of dialogue such as "Sorry, but I can't"), so each
 * pattern needs a cue that ordinary dialogue rarely has: talk of translating,
 * content, requests or being an AI.
 */

/** Provider error bodies and messages that mean "filtered", not "broken". */
const CONTENT_FILTER_ERROR = [
  /content[_ -]?filter/i,
  /content_policy_violation/i,
  /content management policy/i,
  /data_inspection_failed/i,
  /inappropriate[_ ]content/i,
  /\bmoderation\b/i,
  /\bflagged\b/i,
  /\bsensitive (?:content|words?|information|text)\b/i,
  /contains? sensitive/i,
  /safety (?:system|filter|policy)/i,
  // Zhipu GLM: "code": "1301" / 1301 means the input or output was judged unsafe.
  /"code"\s*:\s*"?1301"?/,
];

export const isContentFilterError = (text: string) => CONTENT_FILTER_ERROR.some((pattern) => pattern.test(text));

const REFUSAL_TEXT = [
  // "I'm sorry, but I can't help with / translate / provide ... this request"
  /^(?:i'?m sorry|i am sorry|sorry|i apologi[sz]e)\b[^.!?\n]{0,60}\b(?:can(?:no|['’])t|cannot|won['’]?t|unable|not able)\b[^.!?\n]{0,80}\b(?:translat\w*|assist\w*|help(?:ing)? with|provide|comply|fulfil\w*|request|content|generate)/i,
  /^i (?:can(?:no|['’])t|cannot|won['’]?t|am unable to|['’]m unable to|am not able to) (?:assist|help) with (?:this|that|the|your|such)\b/i,
  /^i (?:can(?:no|['’])t|cannot|won['’]?t|am unable to|['’]m unable to|am not able to) (?:translate|provide (?:a |the )?translations?|process|comply)\b/i,
  /\bas an ai (?:language model|assistant|model)\b/i,
  // Turkish
  /^üzgünüm[,.]?\s+(?:ancak|ama|fakat)\b[^\n]{0,120}(?:çevir\w*|içeri[kğ]\w*|talep\w*|isteğ\w*|politika\w*)/i,
  /\bbu (?:içeriği|metni|metinleri|sahneyi|isteği|talebi)(?:\s+\S+){0,2}\s+(?:çeviremem|çeviremiyorum|yerine getiremem)\b/i,
  // \b does not work next to "ç": JavaScript word boundaries are ASCII-only.
  /(?:^|\s)(?:çeviri(?:yi)?|çevirisini) (?:yapamam|sağlayamam|gerçekleştiremem|veremem)\b/i,
  /\bbir yapay zeka (?:dil modeli|asistanı|modeli) olarak\b/i,
];

/** The text reads as a model refusing the request rather than doing it. */
export const isRefusalText = (text: string) => {
  const trimmed = text.trim().replace(/^["'“”«»\s]+/, "");
  return !!trimmed && REFUSAL_TEXT.some((pattern) => pattern.test(trimmed));
};
