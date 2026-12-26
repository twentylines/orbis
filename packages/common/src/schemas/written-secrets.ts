export const HIDDEN = '[hidden]';

const NAME = String.raw`(?:(?:pass(?:word|wd|phrase|code)|pwd|secret|token|credential)s?(?:[ _-]?key)?|(?:api|private|access|encryption|master)[ _-]?key)[\w-]*["']?|(?<=_)pass(?![a-z0-9])["']?|(?<![a-z0-9])(?:pin(?:[ _-]?code)?|otp)(?![a-z0-9])["']?`;
const VALUE = String.raw`(?!\[hidden\])(?:"(?:\\.|[^"\\\n])+"|'(?:\\.|[^'\\\n])+'|[^\s,;]+)`;
const REFUSED = 'not|no|never|incorrect|invalid|wrong|bad|required|missing|mismatch|failed|failure|error|denied|empty|expired|unset|must|cannot|too';
/** What a sentence about a secret goes on with. Anything else after "is" could be the secret. */
const ORDINARY_WORD = String.raw`(?:${REFUSED}|a|an|the|as|at|in|on|by|for|from|of|to|and|or|but|if|being|been|already|also|now|only|still|about|set|needed|optional|mandatory|correct|valid|ok|weak|short|long|insecure|same|different|equal|unchanged|changed|reset|updated|stored|saved|read|loaded|used|unused|using|provided|generated|created|given|shown|printed|written|logged|sent|found|configured|defined|undefined|specified|supplied|enabled|disabled|hashed|encrypted|protected|hidden|available|unavailable|accepted|rejected|revoked|removed|deleted|ignored|deprecated|unknown|null|default|below|above|likely|going|expiring|between|less|more|longer|shorter)(?![\w-])`;
const NEW_LINE = String.raw`(?:[ \t]*\r?\n(?:[\w.-]+ {2}\|)?[ \t]*)`;
const COLON = String.raw`(?:(?<!\d):|:(?!\d))(?!\/\/|=)`;
/** Between the name and its colon: "password for the user admin", "password is provided for this session". */
const TOLD = String.raw`(?:[ \t]+(?:is|was|for|of|to|has|set|reset|changed|generated|created|provided|used)(?:[ \t]+(?!(?:${REFUSED})(?![\w-]))[^\s:=,;.!?]+){0,12}?)?`;
const ASSIGNED = new RegExp(`((?:${NAME})${TOLD}[ \\t]*(?:(?::=|=>|=)[ \\t]*|${COLON}[ \\t]*(?!${ORDINARY_WORD})))${VALUE}`, 'gi');
const ASSIGNED_BELOW = new RegExp(`((?:${NAME})${TOLD}[ \\t]*:${NEW_LINE}{1,3})(?!${ORDINARY_WORD})${VALUE}(?=[ \\t]*\\r?(?:\\n|$))`, 'gi');
const STATED = new RegExp(
  `((?:${NAME})[ \\t]+(?:(?:(?:has been|is|was) )?(?:now )?(?:set|changed|reset) to|(?:is|was)(?: now)?)[ \\t]+)(?!${ORDINARY_WORD})${VALUE}`,
  'gi',
);

/** Passwords, keys and tokens that a text itself names as such. */
export const hideWrittenSecrets = (text: string) =>
  text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, HIDDEN)
    .replace(/(:\/\/)[^\s/@]+@/g, `$1${HIDDEN}@`)
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${HIDDEN}`)
    .replace(STATED, `$1${HIDDEN}`)
    .replace(ASSIGNED, `$1${HIDDEN}`)
    .replace(ASSIGNED_BELOW, `$1${HIDDEN}`);
