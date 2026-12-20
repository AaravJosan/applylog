/**
 * ApplyLog application autofill. Injected by the popup into every frame it can
 * reach, in the extension's isolated world, so page scripts never see your
 * profile. Defines window.__applylog = { fill, capture, answers, job }.
 *
 * Fills only empty fields and never submits. On multi-step forms it clicks Next / Continue
 * once a step has nothing left for you, and stops wherever something does. Colours:
 *   green = from your profile, blue = from your saved answers (double-check),
 *   purple = drafted or picked by Claude (check it), red = couldn't be filled (yours to answer).
 *
 * Open-ended questions ("Why do you want to work here?") and required multiple-choice
 * questions your profile can't answer are sent with the job description to the
 * background worker, which asks the native helper (Claude) to answer them.
 * Legal status, demographics, salary and consent questions are never sent.
 */
(() => {
  if (window.__applylog) return; // already injected into this page

  // Order matters: specific rules first, so "company name" never hits the name rule
  const RULES = [
    ['email', /e-?mail/],
    ['linkedin', /linked ?in/],
    ['github', /git ?hub/],
    ['website', /portfolio|website|personal (site|url)|\bblog\b/],
    // Sponsorship first: "require sponsorship to extend your work authorization" asks about sponsorship.
    // "Authorized to work without sponsorship" is still the work authorization question.
    ['sponsorship', /^(?!.*\bwithout (\w+ ){0,3}sponsor).*sponsor/],
    ['workAuth', /authori[sz]ed to work|work authori[sz]ation|eligible to work|right to work|legally (able|permitted|entitled) to work|entitled to work/],
    // Export control screens list countries, so these come before the country rule
    ['sanctioned', /\bcuba|\biran\b|north korea|\bsyria|crimea|sanction|embargo|export control/],
    ['usCitizen', /\bu ?s citizen|citizen of the united states|united states citizen|american citizen/],
    ['clearance', /security clearance|\bclearance\b/],
    ['government', /government|public official|civil serv|federal (employee|agency)/],
    ['over18', /18 years|at least 18|age of 18|over 18|18 or older/],
    ['relocate', /relocat/],
    ['inOffice', /in.office|on.?site|hybrid|commut|days (a|per) week|\boffice\b/],
    ['startDate', /start date|when can you start|available to start|earliest (possible )?start|notice period/],
    ['salary', /salary|compensation|pay (range|expectation)|desired pay/],
    ['howHeard', /how (did )?you (hear|heard|find|found|learn)|hear(d)? about|where did you (hear|find|see)|referral source/],
    ['gender', /\bgender\b|\bsex\b/],
    ['hispanic', /hispanic|latin[oax]/],
    ['race', /\brace\b|ethnicit/],
    ['veteran', /veteran/],
    ['disability', /disabilit/],
    ['pronouns', /pronoun/],
    ['currentCompany', /current (company|employer)|most recent (company|employer)|\bemployer\b|\borganization\b/],
    ['currentTitle', /current (job )?(title|role|position)|most recent (title|role)|\bjob title\b/],
    ['school', /school|universit|college|institution/],
    ['degree', /\bdegree\b|level of education|education level|highest (level of )?education/],
    ['major', /\bmajor\b|discipline|field of study|area of study/],
    ['gradMonth', /graduation month|month (of|you) (will )?graduat/],
    ['gradYear', /graduation year|year (of|you) (will )?graduat|\bclass of\b/],
    ['gradDate', /graduat/],
    ['preferredName', /preferred (first )?name|nickname/],
    ['firstName', /first name|given name|\bfname\b/],
    ['lastName', /last name|family name|surname|\blname\b/],
    ['fullName', /full name|legal name|your name|^name$/],
    ['phone', /phone|mobile|\btel\b|\bcell\b/],
    ['zip', /\bzip\b|postal|post code|postcode/],
    ['city', /\bcity\b|\btown\b|address level2/],
    // Not "a U.S. state bar" or "state license": those ask about credentials, not where you live
    ['state', /^(?!.*\bstate (\w+ )?(bar|licen|certif|board|of the art)).*(\bstate\b|province|address level1)/],
    ['country', /country/],
    ['address', /street|address line ?1|^address$|\baddress$/],
    ['location', /location|where are you (currently )?(based|located)/],
    ['website', /\burl\b/]
  ];

  const AUTOCOMPLETE = {
    'given-name': 'firstName', 'family-name': 'lastName', name: 'fullName', email: 'email', tel: 'phone',
    'tel-national': 'phone', 'address-line1': 'address', 'street-address': 'address', 'address-level2': 'city',
    'address-level1': 'state', 'postal-code': 'zip', 'country-name': 'country', country: 'country',
    organization: 'currentCompany', 'organization-title': 'currentTitle'
  };

  // How a profile value can appear among a form's options
  const SYNONYMS = {
    decline: /decline|don.?t wish|do not wish|prefer not|choose not|not to (say|disclose|answer|self)|rather not|not specified/,
    male: /^(male|man)\b/,
    female: /^(female|woman)\b/,
    'non binary': /non ?binary/,
    'not a protected veteran': /\bnot\b.*veteran|^no\b/,
    'protected veteran': /^(?!.*\bnot\b).*(protected veteran|identify as)|^yes\b/,
    'black or african american': /black|african/,
    'american indian or alaska native': /american indian|alaska/,
    'native hawaiian or other pacific islander': /hawaiian|pacific/,
    'two or more races': /two or more|multi/,
    white: /^white\b/,
    asian: /^asian\b/
  };

  // Degrees by level, however they're written: "B.S.", "BS", "Bachelor's", "Bachelors", "Bachlor of Science"
  const DEGREE_LEVELS = [
    ['bachelor', /\bbach[a-z]*l[a-z]*r|baccalaureate|\bb ?(s|a|sc|eng|tech|s ?e|b ?a)\b/],
    ['master', /\bmast[a-z]*r|\bm ?(s|a|sc|eng|phil|ed|b ?a)\b/],
    ['doctorate', /\bph ?d\b|doctor/],
    ['associate', /\bassociate/]
  ];
  const degreeLevel = (t) => { for (const [level, re] of DEGREE_LEVELS) if (re.test(t)) return level; return null; };
  // Science, arts or engineering, so "B.S." picks "Bachelor of Science" over "Bachelor of Arts"
  const degreeField = (t) => (/\bmba\b|business admin/.test(t) ? 'business' : /\b[bm] ?sc?\b|of science/.test(t) ? 'science'
    : /\b[bm] ?a\b|of arts/.test(t) ? 'arts' : /\b[bm] ?(eng|s ?e)\b|of engineering/.test(t) ? 'engineering' : '');

  // Forms list countries by full name ("United States +1" in Greenhouse's phone country picker)
  const COUNTRY_ALIASES = {
    usa: 'United States', us: 'United States', 'u s': 'United States', 'u s a': 'United States', america: 'United States',
    'united states of america': 'United States', uk: 'United Kingdom', 'u k': 'United Kingdom', britain: 'United Kingdom',
    'great britain': 'United Kingdom', england: 'United Kingdom', uae: 'United Arab Emirates'
  };
  // Countries a question or posting may name, to tell whether it asks about yours
  const COUNTRIES = ['United States', 'Canada', 'Mexico', 'Brazil', 'Argentina', 'Colombia', 'Chile', 'United Kingdom', 'Ireland',
    'Germany', 'France', 'Netherlands', 'Belgium', 'Spain', 'Portugal', 'Italy', 'Switzerland', 'Austria', 'Poland', 'Czech Republic',
    'Romania', 'Sweden', 'Norway', 'Denmark', 'Finland', 'Israel', 'Turkey', 'United Arab Emirates', 'Saudi Arabia', 'Egypt',
    'Nigeria', 'Kenya', 'South Africa', 'India', 'Pakistan', 'Bangladesh', 'China', 'Hong Kong', 'Taiwan', 'Japan', 'South Korea',
    'Singapore', 'Malaysia', 'Indonesia', 'Thailand', 'Vietnam', 'Philippines', 'Australia', 'New Zealand'];
  const DIAL_CODES = {
    1: 'United States', 44: 'United Kingdom', 91: 'India', 61: 'Australia', 86: 'China', 49: 'Germany', 33: 'France',
    81: 'Japan', 82: 'South Korea', 65: 'Singapore', 971: 'United Arab Emirates', 52: 'Mexico', 55: 'Brazil', 234: 'Nigeria',
    92: 'Pakistan', 880: 'Bangladesh', 63: 'Philippines', 84: 'Vietnam', 353: 'Ireland', 31: 'Netherlands', 972: 'Israel'
  };

  const LOCATION_KEYS = new Set(['location', 'city']);
  const F1_STUDENT = /\bf ?1 (status|visa|student)|student in f ?1|curricular practical training|optional practical training/;
  const STOP = new Set(['the', 'a', 'an', 'to', 'of', 'in', 'for', 'and', 'or', 'you', 'your', 'are', 'do', 'is',
    'this', 'with', 'our', 'we', 'be', 'have', 'at', 'on', 'if', 'please', 'optional', 'required']);

  const CONTAINERS = 'fieldset, [role=radiogroup], [role=group], .application-question, .field-wrapper, .field, '
    + '[data-automation-id^="formField"], [class*="fieldEntry"], [class*="field-entry"], [class*="form-field"], '
    + '[class*="FormField"], .jobs-easy-apply-form-element, [data-test-form-element]';
  const TITLES = 'legend, label, [class*="label" i], [class*="title" i], [class*="question" i], [data-automation-id="formLabel"]';
  const PLACEHOLDER_TEXT = /^(select|select one|select\.\.\.|choose|choose one|please select|--|)$/i;

  const COLORS = { profile: '#34a853', saved: '#4285f4', draft: '#a142f4', missing: '#d93025' };

  // Never guessed by Claude: legal status, demographics and money stay yours to answer
  const NEVER_ASK = new Set(['workAuth', 'sponsorship', 'over18', 'sanctioned', 'usCitizen', 'clearance', 'government', 'gender', 'hispanic', 'race', 'veteran', 'disability', 'pronouns', 'salary']);
  const NEVER_ASK_TEXT = /acknowledg|consent|certif|attest|\bagree|privacy|criminal|convict|felony|background check|signature|lgbt|sexual orientation|transgender|gender identity|ethnicit|\brace\b|disabilit|veteran|religio|citizen|nationalit|government|public official|sanction|embargo|export control|clearance|\bcuba|\biran\b|north korea|\bsyria|crimea/i;
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

  // Questions worth a written answer rather than a lookup
  const OPEN_ENDED = /\bwhy\b|tell (us|me)|describe|cover letter|explain|what (excites|interests|motivates|draws|attracts)|share (a|an|with|about|your)|about yourself|anything else|additional information|elaborate/i;

  let P = {};
  let LIB = [];
  let RESUME = null;
  let TAILOR = false; // have Claude write a resume for this role instead of uploading yours as it is
  let DRAFTS = false;
  let PAGE_JOB = null; // job details from the top page, when this form is in an iframe
  let EXPERIENCE = []; // your jobs, most recent first
  let EDUCATION = []; // your school, from your profile
  let report = null;
  let seen = new WeakSet();
  let grown = new WeakSet(); // work-history and education sections we've added entries to
  let observer = null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Forms like Ashby's save each change over a copy of the previous answers, so changes made
  // in the same instant overwrite each other. Give each one time to land before the next.
  const settle = () => sleep(120);
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const norm = (s) => clean((s || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-\[\].:*✱?()]+/g, ' ')).toLowerCase();
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  // Web components (SmartRecruiters) keep a label's, button's or option's words in the page and slot them
  // into a shadow root, where the element itself reads as empty, or as just the "*" beside the slot.
  // Read text as it's shown: each <slot> stands for what's put in it, each shadow host for its shadow root.
  function shownText(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE || /^(script|style|template)$/.test(node.localName)) return '';
    if (node.localName === 'slot') {
      const given = node.assignedNodes({ flatten: true });
      return (given.length ? given : [...node.childNodes]).map(shownText).join('');
    }
    return [...(node.shadowRoot || node).childNodes].map(shownText).join('');
  }
  function textOf(el) {
    if (!el) return '';
    const own = clean(el.textContent);
    if (!el.querySelector || !(el.shadowRoot || el.querySelector('slot'))) return own;
    return clean(shownText(el)) || own;
  }

  // SmartRecruiters (and other forms built from web components) keep each real <input>
  // in a shadow root, which document.querySelectorAll never looks inside
  function roots(root = document) {
    const out = [root];
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) out.push(...roots(el.shadowRoot));
    return out;
  }
  const all = (sel, root = document) => roots(root).flatMap((r) => [...r.querySelectorAll(sel)]);
  // Parent and id lookups that step out of a shadow root to its host
  const up = (el) => el.parentElement || el.getRootNode().host || null;
  const byId = (el, id) => (el.getRootNode().getElementById && el.getRootNode().getElementById(id)) || document.getElementById(id);
  // Text of the custom elements a field sits in ("resume-upload"), since its own label may just say "Choose a file"
  const hostHints = (el) => {
    const out = [];
    for (let h = el.getRootNode().host; h; h = h.getRootNode().host) out.push(h.getAttribute('data-test'), h.getAttribute('label'));
    return out.filter(Boolean).join(' ');
  };

  // Jobvite keeps each upload's file field in an options pop-up at the end of the page, away from the
  // "Resume" or "Cover Letter" button that opens it. Each button adds its pop-up in turn, so they pair in page order.
  const uploadTrigger = (input) => {
    if (!/jobvite\.com$/i.test(location.hostname)) return null;
    const triggers = all('[jv-add-attachment], [data-jv-add-attachment]');
    const popups = [...document.body.children].filter((c) => c.querySelector('input[type=file]'));
    const i = popups.findIndex((p) => p.contains(input));
    return (i >= 0 && popups.length === triggers.length && triggers[i]) || null;
  };
  // What such an upload is for: the page's own scripts know for sure, else the button's label
  const uploadLabel = (input) => {
    if (!/jobvite\.com$/i.test(location.hostname)) return '';
    const own = (bridge(input, { op: 'upload-label' }) || {}).label;
    const t = !own && uploadTrigger(input);
    return own || (t ? (t.getAttribute('attachment-label') || t.getAttribute('data-attachment-label') || textOf(t)) : '');
  };

  // ---------- Working out what a field is asking ----------

  function questionFor(el, ownLabelIsOption = false) {
    if (!ownLabelIsOption) {
      const parts = [];
      if (el.labels) for (const l of el.labels) parts.push(textOf(l));
      const ids = el.getAttribute('aria-labelledby');
      if (ids) for (const id of ids.split(/\s+/)) parts.push(textOf(byId(el, id)));
      parts.push(el.getAttribute('aria-label') || '');
      // Labels and aria-label often repeat each other; keep each piece once
      const unique = [...new Set(parts.map(clean).filter(Boolean))];
      const t = unique.filter((x) => !unique.some((y) => y !== x && norm(y).includes(norm(x)))).join(' ');
      // Greenhouse's typed cover letter is labelled "Enter manually"; the question is the group's label
      const group = /^enter manually$/i.test(t) && el.closest('[role=group][aria-labelledby]');
      if (group) return textOf(byId(group, group.getAttribute('aria-labelledby'))).slice(0, 250);
      if (t) return t.slice(0, 250);
    }
    // A group that names its question (Workable's radio groups): that's the question, not the option's own label
    const named = el.closest('[role=radiogroup][aria-labelledby], [role=group][aria-labelledby], fieldset[aria-labelledby]');
    if (named) {
      const t = clean(named.getAttribute('aria-labelledby').split(/\s+/).map((id) => textOf(byId(named, id))).join(' '));
      if (t) return t.slice(0, 250);
    }
    const box = el.closest(CONTAINERS);
    if (box) {
      for (const t of box.querySelectorAll(TITLES)) {
        // A label that wraps an input is an option ("Yes"), not the question
        if (t.tagName !== 'LEGEND' && t.querySelector('input, button, select, textarea')) continue;
        if (t.contains(el)) continue;
        const txt = textOf(t);
        if (txt) return txt.slice(0, 250);
      }
    }
    // Fall back to the nearest container whose only field is this one
    let node = up(el);
    for (let i = 0; node && i < 4; i++, node = up(node)) {
      const others = all('input:not([type=hidden]), select, textarea', node)
        .filter((f) => f !== el && !(el.name && f.name === el.name));
      if (others.length) break;
      const lab = [...node.querySelectorAll(TITLES)].find((t) => !t.contains(el));
      if (lab && textOf(lab)) return textOf(lab).slice(0, 250);
    }
    // Some custom application forms render the prompt as a plain paragraph
    // immediately before the textarea, without label/ARIA markup or a known
    // field wrapper class. Walk up to the nearest single-field container and
    // use its preceding prompt text so open-ended questions still reach Claude.
    node = el;
    for (let i = 0; node && i < 7; i++, node = up(node)) {
      const parent = up(node);
      if (!parent) break;
      const fields = all('input:not([type=hidden]), select, textarea', parent)
        .filter((f) => visible(f));
      if (fields.length > 1) break;
      let sibling = node.previousElementSibling;
      while (sibling) {
        const text = textOf(sibling);
        if (text && !sibling.querySelector('input, select, textarea, button')) return text.slice(0, 250);
        sibling = sibling.previousElementSibling;
      }
    }
    return '';
  }

  const ruleFor = (text) => { for (const [key, re] of RULES) if (re.test(text)) return key; return null; };

  const tokens = (q) => new Set(norm(q).replace(/[^a-z0-9 ]/g, ' ').split(' ').filter((w) => w && !STOP.has(w)));
  function savedAnswer(question) {
    const a = tokens(question);
    if (a.size < 2) return null;
    let best = null;
    let bestScore = 0.75;
    for (const entry of LIB) {
      const b = tokens(entry.q);
      let shared = 0;
      for (const w of a) if (b.has(w)) shared++;
      const score = (2 * shared) / (a.size + b.size);
      if (score >= bestScore) { best = entry; bestScore = score; }
    }
    return best && best.a;
  }

  /** Countries named in some text, by the names in COUNTRIES. "Tell us" isn't the US, but "in the US" is. */
  function countriesIn(text, short = false) {
    const t = ` ${norm(text).replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ')} `;
    const found = new Set(COUNTRIES.filter((c) => t.includes(` ${c.toLowerCase()} `)));
    for (const [alias, c] of Object.entries(COUNTRY_ALIASES)) {
      if ((short || !['us', 'america'].includes(alias)) && t.includes(` ${alias} `)) found.add(c); // an option "US / UK" is never "tell us"
    }
    if (/ (in|within|to|the) us /.test(t)) found.add('United States');
    return found;
  }

  /**
   * Your work authorization and sponsorship answers are for your own country. A question naming
   * another one ("legally entitled to work in Canada?") is yours, and so is "the country where the
   * position is located" when the posting names only other countries.
   */
  function aboutMyCountry(question) {
    const mine = P.country;
    if (!mine) return true;
    const asked = countriesIn(question);
    if (asked.size) return asked.has(mine);
    const job = PAGE_JOB || jobContext();
    const named = countriesIn([job.place, job.title, job.description.slice(0, 4000)].join(' '));
    return !named.size || named.has(mine);
  }

  /** Returns { key, value, source } for a field, or null. */
  function answerFor(el, question) {
    let key = ruleFor(norm(question));
    if (!key && el.tagName === 'INPUT') {
      key = AUTOCOMPLETE[(el.getAttribute('autocomplete') || '').toLowerCase().split(' ').pop()]
        || ruleFor(norm([el.getAttribute('aria-label'), el.placeholder, el.name, el.id].join(' ')));
    }
    if ((key === 'workAuth' || key === 'sponsorship') && !aboutMyCountry(question)) return null; // yours to answer
    // A U.S. citizen isn't on a student visa. Anyone else answers this themselves (and can have it remembered).
    if (F1_STUDENT.test(norm(question)) && /^y/i.test(P.usCitizen || '') && (!P.country || P.country === 'United States')) {
      return { key: 'f1Student', value: 'No', source: 'profile' };
    }
    if (key && P[key]) return { key, value: P[key], source: 'profile' };
    const saved = question && savedAnswer(question);
    if (saved) return { key: key || 'saved', value: saved, source: 'saved' };
    return null;
  }

  // "University of California, Berkeley" is the same option as "University of California - Berkeley"
  const optionText = (s) => clean(norm(s).replace(/,/g, ' '));

  function pickOption(options, value) {
    const v = optionText(value);
    const syn = SYNONYMS[v];
    const lab = (o) => optionText(o.text);
    const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Several partial matches ("University of Washington - Bothell / Seattle / Tacoma"):
    // take the one naming your city, otherwise leave it for you rather than guess
    const one = (list) => {
      if (list.length <= 1) return list[0] || null;
      const city = norm(P.city);
      const bare = list.filter((o) => !/[a-z]/.test(lab(o).replace(v, ''))); // "United States +1"
      if (bare.length === 1) return bare[0];
      const local = city ? list.filter((o) => lab(o).includes(city)) : [];
      return local.length === 1 ? local[0] : undefined;
    };
    const exact = options.find((o) => lab(o) === v || optionText(o.value) === v);
    if (exact) return exact;
    // "BS", "B.S. Computer Science", "Bachelors" and "Bachelor of Science" are the same degree, either way round
    const level = degreeLevel(v);
    if (level) {
      // Same level, and not a different field: a B.A. never becomes "B.S.", nor an MBA "M.S."
      const field = degreeField(v);
      const fits = options.filter((o) => degreeLevel(lab(o)) === level && (!field || !degreeField(lab(o)) || degreeField(lab(o)) === field));
      if (fits.length === 1) return fits[0];
      // Several: "Bachelor of Science" for a B.S., a plain "Bachelor's Degree" for a plain "Bachelor's" (never "MBA" for "Master's")
      const best = fits.filter((o) => degreeField(lab(o)) === field && (field || /\bbach|\bmast|associate|doctor/.test(lab(o))));
      if (best.length === 1) return best[0];
    }
    if (syn) { const s = options.find((o) => syn.test(lab(o))); if (s) return s; }
    const prefix = one(options.filter((o) => new RegExp('^' + esc + '\\b').test(lab(o))));
    if (prefix !== null) return prefix || null;
    return (v.length > 3 && one(options.filter((o) => lab(o).includes(v)))) || null;
  }

  // "Computer Science and Engineering" → "Computer Science", "Engineering"
  const majorParts = (value) => clean(value).split(/\s+and\s+|\s*[&/,+]\s*/i).filter(Boolean);
  const majorWords = (text) => (norm(text).match(/[a-z0-9]+/g) || []).filter((w) => !['and', 'of', 'in', 'the', 'with'].includes(w));

  /** Lists often name a major more broadly than you do, so an option may also sit inside your answer. Ties go to you. */
  function pickMajor(options, value) {
    const direct = pickOption(options, value);
    if (direct) return direct;
    const mine = new Set(majorWords(value));
    const inside = options.map((o) => ({ o, words: majorWords(o.text) })).filter(({ words }) => words.length && words.every((w) => mine.has(w)));
    const most = Math.max(0, ...inside.map(({ words }) => words.length));
    const best = inside.filter(({ words }) => words.length === most);
    if (best.length) return best.length === 1 ? best[0].o : null;
    // "Computer Science, General" for "Computer Science and Engineering"
    const main = majorWords(majorParts(value)[0]);
    const starts = main.length ? options.filter((o) => { const w = majorWords(o.text); return main.every((m, i) => w[i] === m); }) : [];
    return starts.length === 1 ? starts[0] : null;
  }

  /** A "location" list of countries ("US / UK / India", "Poland") rather than cities: the one with your country. */
  function pickCountry(options) {
    if (!P.country) return null;
    const mine = options.filter((o) => countriesIn(o.text, true).has(P.country));
    // Or a list for everywhere else: "All Locations (English)", "Rest of world"
    const anywhere = options.filter((o) => /\ball (locations|countries|regions)\b|rest of (the )?world|worldwide/i.test(o.text));
    if (!mine.length && anywhere.length === 1) return anywhere[0];
    if (mine.length <= 1) return mine[0] || null;
    // "United States" over "United States Minor Outlying Islands"
    const exact = mine.filter((o) => optionText(o.text) === optionText(P.country));
    return exact.length === 1 ? exact[0] : null;
  }

  const pickFor = (options, ans) => (ans.key === 'major' ? pickMajor(options, ans.value)
    : pickOption(options, ans.value) || (LOCATION_KEYS.has(ans.key) ? pickCountry(options) : null));

  // Your city without the state some people type after it ("Santa Clara, CA")
  const cityOnly = () => clean((P.city || '').split(',')[0]);

  function pickLocation(options) {
    const city = norm(cityOnly());
    if (!city) return null;
    const state = norm(P.state || (P.city || '').split(',')[1]);
    const inCity = options.filter((o) => norm(o.text).startsWith(city));
    // "Santa Clara, California, United States" over "Santa Clara, Villa Clara, Cuba"
    const inCountry = inCity.filter((o) => P.country && countriesIn(o.text, true).has(P.country));
    const pool = inCountry.length ? inCountry : inCity;
    const places = (o) => norm(o.text).replace(/,/g, ' ').split(' ');
    return pool.find((o) => state && (state.length <= 3 ? places(o).some((w) => w.startsWith(state)) : norm(o.text).includes(state)))
      || pool[0] || null;
  }

  /** Your country as forms spell it; if it's blank, read it from your phone number's country code. */
  function countryName(country, phone) {
    const c = norm(country);
    if (c) return COUNTRY_ALIASES[c] || country;
    const digits = (phone || '').replace(/[^\d+]/g, '');
    const code = (digits.match(/^\+(\d{1,3})/) || [])[1];
    if (code) for (let n = code.length; n >= 1; n--) if (DIAL_CODES[code.slice(0, n)]) return DIAL_CODES[code.slice(0, n)];
    return /^\d{10}$/.test(digits) ? 'United States' : '';
  }

  // ---------- Setting values in a way frameworks notice ----------

  /**
   * Types one character at a time, for masked boxes ("(555) 555-5555", "MM/YYYY") that only commit their
   * own value as characters arrive. A mask that inserts each character itself cancels beforeinput.
   */
  function typeKeys(el, chars) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    el.focus();
    setter.call(el, '');
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
    for (const ch of chars) {
      const before = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: ch });
      if (!el.dispatchEvent(before)) continue;
      // Over the selection, like a key would: a mask that shows "MM/YYYY" selects the part to type next
      const v = el.value;
      const start = el.selectionStart ?? v.length;
      const end = el.selectionEnd ?? start;
      setter.call(el, v.slice(0, start) + ch + v.slice(end));
      try { el.setSelectionRange(start + 1, start + 1); } catch (_) { /* not every input has a caret */ }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
  }

  function setValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const next = String(value);
    // Focus and blur are real DOM transitions. Some form libraries only run
    // validation after blur, and synthetic blur events alone don't update
    // document.activeElement or trigger the browser's normal focus sequence.
    el.focus();
    // Phone inputs often have a mask that formats the displayed number but
    // only commits its internal value as characters arrive. A single bulk
    // input event can leave those widgets looking filled while still invalid.
    if (el instanceof HTMLInputElement && el.type === 'tel') {
      let digits = next.replace(/\D/g, '');
      if (/^\s*\+/.test(next)) {
        const dial = Object.entries(DIAL_CODES).find(([, country]) => country === P.country);
        if (dial && digits.startsWith(dial[0]) && digits.length > dial[0].length + 6) digits = digits.slice(dial[0].length);
      }
      typeKeys(el, digits);
      return;
    }
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, next);
    // React and other controlled-field handlers listen for `input`. Supplying
    // InputEvent metadata is closer to normal typing than a generic Event and
    // is required by a few form implementations.
    try {
      if (el instanceof HTMLSelectElement) throw new Error('select');
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: next }));
    } catch (_) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
  }

  function press(el) {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
    }
    el.click();
  }

  async function waitFor(fn, ms = 4000) {
    for (let t = 0; t < ms; t += 200) {
      const r = fn();
      if (r) return r;
      await sleep(200);
    }
    return fn();
  }

  function mark(el, kind, question, key) {
    const target = el.closest('[class*="select__control"]') || el;
    target.style.outline = `2px solid ${COLORS[kind]}`;
    target.style.outlineOffset = '1px';
    if (kind === 'missing') { if (key !== 'optional') report.missing.push(clean(question).replace(/[*✱]\s*$/, '').slice(0, 120)); }
    else report[kind === 'profile' ? 'filled' : 'saved'].push(key);
  }

  // Red outline on anything left empty; only required ones are listed in the popup
  const unfilled = (el, question, required) => mark(el, 'missing', question, required ? '' : 'optional');

  const isRequired = (el, question) => el.required || el.getAttribute('aria-required') === 'true' || /[*✱]\s*$/.test(question);

  // Radios that are elements of their own (role=radio) rather than <input type=radio>.
  // One that holds a real radio input is left to that input.
  const customRadios = () => all('[role=radio]').filter((r) => r.tagName !== 'INPUT'
    && !r.querySelector('input[type=radio]') && !(r.shadowRoot && r.shadowRoot.querySelector('input[type=radio]')));
  const radioGroupOf = (r) => r.closest('[role=radiogroup]') || up(r);
  const isChecked = (r) => (r.tagName === 'INPUT' ? r.checked : r.getAttribute('aria-checked') === 'true');
  const radioText = (r) => (r.tagName === 'INPUT' ? [...(r.labels || [])].map(textOf).join(' ') || r.value
    : r.getAttribute('label') || r.getAttribute('aria-label') || textOf(r));
  /** A web-component group's question is its own label, shown from inside its shadow root. */
  function radioQuestion(group, radios) {
    const ids = group.getAttribute('aria-labelledby');
    if (ids) {
      const t = clean(ids.split(/\s+/).map((id) => textOf(byId(group, id))).join(' '));
      if (t) return t.slice(0, 250);
    }
    if (group.getAttribute('aria-label')) return clean(group.getAttribute('aria-label')).slice(0, 250);
    const label = group.shadowRoot && group.shadowRoot.querySelector('label, legend');
    return (label && textOf(label).slice(0, 250)) || questionFor(radios[0], true);
  }

  // ---------- Field types ----------

  function bridge(el, req) {
    el.setAttribute('data-applylog-req', JSON.stringify(req));
    el.dispatchEvent(new CustomEvent('applylog:rs', { bubbles: true }));
    const res = el.getAttribute('data-applylog-res');
    el.removeAttribute('data-applylog-res');
    try { return JSON.parse(res); } catch (e) { return null; }
  }

  // Dropdowns you can type into. Not all say role=combobox; some only announce their suggestion list.
  const COMBO = 'input[role=combobox], input[aria-autocomplete=list], input[aria-autocomplete=both], input[aria-haspopup=listbox]';

  // Answers that must be one of the form's own options: your wording in the box only looks filled in
  const PICK_ONLY = new Set(['degree', 'major']);
  const DROPDOWN_HINT = /drop-?down|combo-?box|auto-?(complete|suggest)|type-?ahead|select(?!ed|ion|-none|-all|-text|-auto)/i;

  /** Custom dropdowns can pass for text boxes. Some say so in their attributes or class names, others only once clicked. */
  async function isDropdown(el) {
    if (el.matches(COMBO) || el.hasAttribute('aria-expanded') || el.hasAttribute('aria-controls') || el.hasAttribute('aria-owns')
      || !['', null, 'false'].includes(el.getAttribute('aria-haspopup'))) return true;
    for (let n = el, depth = 0; n && depth < 4; n = up(n), depth++) {
      const hints = [n.localName, n.getAttribute('class'), n.getAttribute('role'), n.getAttribute('data-testid'), n.getAttribute('data-automation-id')];
      if (DROPDOWN_HINT.test(hints.join(' '))) return true;
    }
    const open = openOptions();
    el.focus();
    press(el);
    const opened = await waitFor(() => visibleOptions(el, open).length > 0, 500);
    if (opened) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await sleep(120);
    }
    el.blur();
    return opened;
  }

  // What each typed dropdown listed while we looked for your answer, so Claude can choose from it instead
  const offered = new WeakMap();
  const NO_RESULTS = /^(no (results|options|matches)|nothing found|loading)/i;
  const offeredOptions = (el) => [...new Set(offered.get(el) || [])].filter((t) => t && !PLACEHOLDER_TEXT.test(t) && !NO_RESULTS.test(t));

  // What to type into a search-as-you-type dropdown, best first. Your own wording ("B.S.") filters a list
  // that says "Bachelor's Degree" down to nothing, so degrees also search by their level.
  const DEGREE_WORDS = { bachelor: ['Bachelor'], master: ['Master'], doctorate: ['Doctor', 'PhD'], associate: ['Associate'] };
  function searchTerms(ans) {
    if (LOCATION_KEYS.has(ans.key)) return [cityOnly() || ans.value];
    if (ans.key === 'major') return [...new Set([ans.value, ...majorParts(ans.value)])];
    // Searches match the list's own wording, so "University of California, Berkeley" finds nothing
    // where "Berkeley" finds "University of California - Berkeley"
    if (ans.key === 'school') {
      const parts = clean(ans.value).split(/\s*[,–—]\s*|\s+-\s+/).filter(Boolean).sort((a, b) => a.length - b.length);
      return [...new Set([ans.value, clean(ans.value.replace(/[,–—-]/g, ' ')), ...parts])];
    }
    const level = degreeLevel(norm(ans.value));
    return [...new Set([ans.value, ...(level ? DEGREE_WORDS[level] : [])])];
  }
  const choose = (opts, ans) => (LOCATION_KEYS.has(ans.key) ? pickLocation(opts) || pickCountry(opts) : pickFor(opts, ans));

  async function fillReactSelect(el, ans) {
    const state = bridge(el, { op: 'read' });
    if (!state) return null; // not a react-select
    if (state.value.length) return true;
    const asOptions = (s) => s.options.map((text, i) => ({ text, value: text, i }));
    let choice = state.options.length ? choose(asOptions(state), ans) : null;
    // Lists that only fill in as you type
    if (!choice && !state.options.length) {
      const read = () => bridge(el, { op: 'read' });
      let last = '[]';
      for (const text of searchTerms(ans)) {
        bridge(el, { op: 'search', text });
        // Greenhouse's city lookup can take several seconds, and keeps showing the last search's results until it answers
        const s = await waitFor(() => { const r = read(); return r && r.options.length && JSON.stringify(r.options) !== last ? r : null; }, 7000)
          || read();
        last = JSON.stringify((s && s.options) || []);
        choice = s && s.options.length ? choose(asOptions(s), ans) : null;
        if (choice) break;
      }
      if (!choice) bridge(el, { op: 'search', text: '' }); // or the failed search stays in the box, looking like an answer
    }
    if (!choice) return false;
    bridge(el, { op: 'select', index: choice.i });
    return true;
  }

  // Options already showing before a box was opened belong to some other field's list that never closed
  const openOptions = () => new Set(all('[role=option]').filter(visible));

  function visibleOptions(el, ignore = new Set()) {
    const id = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
    const list = id && byId(el, id);
    const opts = all('[role=option]', list || document).filter((o) => visible(o) && !ignore.has(o));
    return opts.map((o) => ({ el: o, text: textOf(o), value: o.getAttribute('data-value') || '' }));
  }

  async function fillCombobox(el, ans) {
    if (el.value.trim()) return true;
    const stale = openOptions();
    const options = async (ms) => {
      const found = await waitFor(() => { const o = visibleOptions(el, stale); return o.length ? o : null; }, ms);
      if (found) offered.set(el, [...(offered.get(el) || []), ...found.map((o) => o.text)]);
      return found;
    };
    // Open the list and choose from everything it offers; only type a search when that finds nothing
    el.focus();
    press(el);
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true }));
    let opts = await options(800);
    let choice = opts && choose(opts, ans);
    for (const text of choice ? [] : searchTerms(ans)) {
      setValue(el, text);
      el.focus(); // setValue blurs, and many lists close when their box loses focus
      opts = await options(3000);
      choice = opts && choose(opts, ans);
      if (choice) break;
    }
    if (choice) { press(choice.el); return true; }
    const close = () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    close();
    // A real combobox only takes its own options; a box that merely suggests takes your words
    if (el.getAttribute('role') !== 'combobox' && !PICK_ONLY.has(ans.key)) { setValue(el, ans.value); return true; }
    setValue(el, '');
    close(); // clearing the box can reopen its list
    return false;
  }

  /** Lets Claude choose among what a typed dropdown listed, picking its answer the same way yours would be. */
  const askCombo = (el, q, options, required) => askChoice(el, q, options,
    (i) => fillCombobox(el, { key: 'saved', value: options[i] }), () => !el.value.trim(), { required });

  async function fillListboxButton(btn, ans) {
    press(btn);
    const opts = await waitFor(() => { const o = visibleOptions(btn); return o.length ? o : null; }, 2000);
    const choice = opts && pickFor(opts, ans);
    if (choice) { press(choice.el); await sleep(150); return true; }
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return false;
  }

  // Greenhouse renders phone country codes as a separate required picker next
  // to the tel input. Filling only the number leaves the form invalid even
  // though the number is visible, so select the matching country first.
  async function fillPhoneCountry(input) {
    if (!P.country) return false;
    let group = up(input);
    for (let depth = 0; group && depth < 5; depth++, group = up(group)) {
      const candidates = all('select, button, [role="combobox"], [aria-haspopup="listbox"]', group)
        .filter((el) => el !== input && visible(el));
      const scored = candidates.map((el) => {
        const hint = norm([el.getAttribute('aria-label'), el.getAttribute('title'), el.name,
          el.getAttribute('data-testid'), el.textContent].join(' '));
        const score = (/country|calling code|dial code/.test(hint) ? 4 : 0)
          + (/^\+?\d{1,4}$/.test(clean(el.textContent)) ? 2 : 0)
          + (el.matches('[aria-haspopup="listbox"], [role="combobox"]') ? 1 : 0);
        return { el, score };
      }).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score);
      if (!scored.length) continue;
      const picker = scored[0].el;
      if (picker instanceof HTMLSelectElement) {
        const choice = pickOption([...picker.options].map((o) => ({ text: o.text, value: o.value, o })), P.country);
        if (!choice) return false;
        setValue(picker, choice.value);
        return true;
      }
      press(picker);
      const options = await waitFor(() => { const found = visibleOptions(picker); return found.length ? found : null; }, 1800);
      const choice = options && pickOption(options, P.country);
      if (choice) { press(choice.el); await sleep(120); return true; }
      picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return false;
    }
    return false;
  }

  async function listboxOptions(btn) {
    press(btn);
    const opts = await waitFor(() => { const o = visibleOptions(btn); return o.length ? o : null; }, 2000);
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(150);
    return opts ? opts.map((o) => o.text).filter((t) => t && !PLACEHOLDER_TEXT.test(t)) : [];
  }

  /** "May 2027", "05/2027" or "2027-05-15" as a date or month input's value. */
  function dateValue(text, type) {
    const t = norm(text);
    let y = (t.match(/\b(19|20)\d\d\b/) || [])[0];
    let m = MONTHS.findIndex((x) => t.includes(x) || t.split(' ').includes(x.slice(0, 3))) + 1;
    let d = 1;
    const iso = (text || '').match(/(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/);
    const us = (text || '').match(/\b(\d{1,2})\/(?:(\d{1,2})\/)?(\d{4})\b/);
    if (iso) { y = iso[1]; m = +iso[2]; d = +(iso[3] || 1); } else if (us) { y = us[3]; m = +us[1]; d = +(us[2] || 1); }
    if (!y || !m) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return type === 'month' ? `${y}-${pad(m)}` : `${y}-${pad(m)}-${pad(d)}`;
  }

  /** Puts a stored file ({ name, type, data in base64 }) into an upload field. */
  async function attach(input, doc) {
    const bytes = Uint8Array.from(atob(doc.data), (c) => c.charCodeAt(0));
    const file = () => {
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], doc.name, { type: doc.type || 'application/pdf' }));
      return dt;
    };
    input.files = file().files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // Some upload widgets (Ashby's dropzone) only react to a drop
    if (await waitFor(() => roots().some((r) => (r === document ? r.body : r).textContent.includes(doc.name)), 1500)) return;
    const zone = input.closest('[role=presentation], [class*="drop" i], [class*="upload" i]') || up(input);
    const dt = file();
    for (const type of ['dragenter', 'dragover', 'drop']) {
      zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    }
  }

  // ---------- Work history and education ----------

  // Sections that list each job or school on its own: Workday's "Work Experience", SmartRecruiters' "Experience" and "Education"
  const EXP_HEADING = /^(work |professional |relevant )?(experience|employment|work history|employment history)( \d+)?$|^(work|job|employment) (experience|history)\b/;
  const EDU_HEADING = /^(education|educational (background|history)|academic (background|history))( \d+)?$/;
  const ANY_SECTION = 'personal|contact|profile|resume|\\bcv\\b|language|skill|certif|question|website|social|link|address|reference|award|project|volunteer|document|message|voluntary|disclos|self identif';
  const OTHER_SECTION = new RegExp('educat|school|' + ANY_SECTION);
  const OTHER_EDU = new RegExp('experience|employment|work history|' + ANY_SECTION);
  const HEADINGS = 'h1, h2, h3, h4, h5, h6, legend, [role=heading]';
  const FIELDS = 'input:not([type=hidden]), select, textarea';

  // A web component's button carries its name on the custom element around it ("Add experience entry")
  const buttonNames = (b) => [textOf(b), b.value, b.getAttribute('aria-label'),
    b.getRootNode().host && b.getRootNode().host.getAttribute('aria-label')].map(clean).filter(Boolean);
  const findButton = (root, re) => all('button, [role=button]', root)
    .find((b) => visible(b) && !b.disabled && buttonNames(b).some((t) => re.test(t)));
  const addButton = (section, kind) => all('button, [role=button]', section).find((b) => visible(b) && !b.disabled
    && buttonNames(b).some((t) => /^\+?\s*add\b/i.test(t)) && !buttonNames(b).some((t) => kind.other.test(norm(t))));

  function entrySections(kind) {
    const found = [];
    for (const h of all(HEADINGS)) {
      if (!kind.heading.test(norm(textOf(h)))) continue;
      // The widest box that's still only this section: SmartRecruiters opens a new entry below the heading's row
      let section = null;
      for (let node = up(h), i = 0; node && i < 6; node = up(node), i++) {
        if (all(HEADINGS, node).some((x) => kind.other.test(norm(textOf(x))))) break;
        if (all('input[type=file], input[type=email]', node).length) break;
        if (section || all(FIELDS, node).some(visible) || addButton(node, kind)) section = node;
      }
      if (section) found.push(section);
    }
    // "Work Experience 1" inside "Work Experience" is the same section
    return found.filter((s) => !found.some((o) => o !== s && o.contains(s)));
  }

  /** What a field in a work-history section asks for ("title", "startmonth", "endfull"…), or null. */
  function jobField(el) {
    const host = el.getRootNode().host;
    const box = el.closest('[data-automation-id^="formField"]');
    const own = norm([questionFor(el), el.name, el.id, el.getAttribute('data-automation-id'), el.placeholder, hostHints(el)].join(' '));
    const near = own + ' ' + norm([questionFor(el, true), box && box.getAttribute('data-automation-id')].join(' '));
    if (el.type === 'checkbox') return /current|present|still/.test(near + ' ' + norm(host ? host.textContent : '')) ? 'current' : null;
    if (/descri|responsib|duties|achievement/.test(own)) return 'description';
    const part = /\bmonth\b/.test(own) ? 'month' : /\byear\b/.test(own) ? 'year' : 'full';
    if (/\bfrom\b|\bstart/.test(near)) return 'start' + part;
    if (/\bto\b|\bend\b|\buntil\b/.test(near)) return 'end' + part;
    if (/title|position|\brole\b/.test(own)) return 'title';
    if (/company|employer|organi[sz]ation/.test(own)) return 'company';
    return /location|city/.test(own) ? 'location' : null;
  }

  /** What a field in an education section asks for ("school", "degree", "endyear"…), or null. */
  function eduField(el) {
    const key = jobField(el);
    if (key && !['title', 'company'].includes(key)) return key; // dates, "I currently attend", location, description
    const own = norm([questionFor(el), el.name, el.id, el.getAttribute('data-automation-id'), el.placeholder, hostHints(el)].join(' '));
    if (/school|universit|college|institution/.test(own)) return 'school';
    if (/\bdegree\b/.test(own)) return 'degree';
    return /\bmajor\b|discipline|field of study|area of study|concentration/.test(own) ? 'major' : null;
  }

  const KINDS = {
    experience: { heading: EXP_HEADING, other: OTHER_SECTION, field: jobField, names: ['title', 'company'], entries: () => EXPERIENCE },
    education: { heading: EDU_HEADING, other: OTHER_EDU, field: eduField, names: ['school'], entries: () => EDUCATION }
  };

  /**
   * The section's fields by job: the nth title, nth company and nth start date belong together.
   * Hidden ones count too, so a job whose end date "I currently work here" hid doesn't shift the next job's onto it.
   */
  function jobSlots(section, kind) {
    const slots = [];
    const counts = {};
    for (const el of all(FIELDS, section)) {
      if (el.disabled || el.closest('.flatpickr-calendar')) continue; // a month picker's own year box
      const key = kind.field(el);
      if (!key) continue;
      const i = counts[key] = (counts[key] || 0) + 1;
      (slots[i - 1] = slots[i - 1] || {})[key] = el;
    }
    return slots.filter(Boolean);
  }

  const filledIn = (el) => (el.tagName === 'SELECT' ? el.selectedIndex > 0 && !!el.value : !!el.value.trim());
  const blankSlot = (slot, kind) => kind.names.every((k) => !slot[k] || !filledIn(slot[k]));
  // Already on the form, typed by you or read from your resume
  const listed = (section, job, kind) => {
    const text = norm(section.textContent + ' ' + all(FIELDS, section).map((el) => el.value || '').join(' '));
    return kind.names.map((k) => job[k]).filter(Boolean).every((v) => text.includes(norm(v)));
  };

  /** Month pickers that ignore typed text (flatpickr, on SmartRecruiters): step to the year, then click the month. */
  async function pickMonth(el, y, m) {
    if (!el.classList.contains('flatpickr-input')) return false;
    const id = el.getAttribute('aria-controls');
    press(el);
    const cal = await waitFor(() => { const c = id && byId(el, id); return c && c.querySelector('.flatpickr-monthSelect-month') ? c : null; }, 1500);
    if (!cal) return false;
    const year = cal.querySelector('.cur-year');
    for (let i = 0; i < 80 && year && +year.value !== y; i++) {
      press(cal.querySelector(+year.value > y ? '.flatpickr-prev-month' : '.flatpickr-next-month'));
      await sleep(60);
    }
    const label = new RegExp(`^${MONTHS[m - 1]}\\b.*\\b${y}$`, 'i');
    const cell = [...cal.querySelectorAll('.flatpickr-monthSelect-month')].find((c) => label.test(c.getAttribute('aria-label') || ''));
    if (!cell || cell.classList.contains('flatpickr-disabled')) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return false;
    }
    press(cell);
    await settle();
    return !!el.value;
  }

  async function fillJobField(el, key, job) {
    if (filledIn(el)) return false;
    const date = key.startsWith('start') ? job.start : key.startsWith('end') ? job.end : '';
    const [y, m] = (date || '').split('-').map(Number);
    const monthName = m ? MONTHS[m - 1][0].toUpperCase() + MONTHS[m - 1].slice(1) : '';
    let value = job[key]; // title, company, school, degree…
    if (key.endsWith('month')) value = monthName;
    if (key.endsWith('year')) value = y ? String(y) : '';
    if (key.endsWith('full')) {
      if (!y || !m) return false;
      if (await pickMonth(el, y, m)) return true;
      if (['date', 'month'].includes(el.type)) value = dateValue(date, el.type);
      else if (/\bmm\b.*\byy/.test(norm([el.placeholder, el.value, hostHints(el)].join(' ')))) {
        // An "MM/YYYY" mask drops the month when the whole date arrives at once, so type it
        typeKeys(el, String(m).padStart(2, '0') + y);
        await settle();
        return true;
      } else value = `${String(m).padStart(2, '0')}/${y}`;
    }
    if (!value) return false;
    if (el.tagName === 'SELECT') {
      const opts = [...el.options].map((o) => ({ text: o.text, value: o.value }));
      const opt = key.endsWith('month')
        ? opts.find((o) => norm(o.text).startsWith(MONTHS[m - 1].slice(0, 3))) || opts.find((o) => +clean(o.text) === m)
        : pickFor(opts, { key, value });
      if (!opt) return false;
      setValue(el, opt.value);
      return true;
    }
    if (el.matches(COMBO) || (PICK_ONLY.has(key) && await isDropdown(el))) {
      const ans = { key: PICK_ONLY.has(key) ? key : 'experience', value };
      const rs = await fillReactSelect(el, ans);
      return rs === null ? fillCombobox(el, ans) : rs;
    }
    if (key.endsWith('month')) value = String(m).padStart(2, '0'); // a typed month box (Workday) takes "05"
    setValue(el, value);
    await settle();
    return true;
  }

  async function fillJob(slot, job) {
    // Ticking "I currently work here" first, since it hides the end date
    if (slot.current && job.current && !slot.current.checked) { slot.current.click(); await settle(); }
    for (const [key, el] of Object.entries(slot)) {
      if (key === 'current' || !el.isConnected || !visible(el) || (job.current && key.startsWith('end'))) continue;
      if (await fillJobField(el, key, job)) mark(el, 'profile', '', job.school ? 'education' : 'experience');
    }
    // Graduating later than the form's "To" allows: you're still there
    const end = Object.keys(slot).find((k) => k.startsWith('end') && slot[k].isConnected && visible(slot[k]));
    if (job.school && slot.current && !slot.current.checked && end && !filledIn(slot[end]) && job.end > new Date().toISOString().slice(0, 7)) {
      slot.current.click();
      await settle();
    }
  }

  /** Adds an entry per saved job or school (clicking Add, and Save where each is saved on its own), then fills it. */
  async function fillEntries(section, kind, fresh) {
    if (grown.has(section)) return;
    grown.add(section);
    const entries = kind.entries();
    const todo = entries.filter((job) => !listed(section, job, kind));
    const empty = jobSlots(section, kind).filter((s) => blankSlot(s, kind));
    for (let clicks = 0; todo.length && clicks <= entries.length;) {
      let slot = empty.shift();
      if (!slot) {
        const add = addButton(section, kind);
        if (!add) break;
        const before = jobSlots(section, kind).length;
        press(add);
        clicks++;
        slot = await waitFor(() => { const s = jobSlots(section, kind); return s.length > before ? s[s.length - 1] : null; }, 3000);
        if (!slot) break;
      }
      await fillJob(slot, todo.shift());
      const save = findButton(section, /^save\b/i);
      if (save) {
        press(save);
        await waitFor(() => !save.isConnected || !visible(save), 3000);
        await settle();
      }
    }
    // What's left is yours: the rules below would put your current job in every entry
    for (const slot of jobSlots(section, kind)) {
      for (const el of Object.values(slot)) {
        if (!fresh(el) || el.type === 'checkbox' || !visible(el) || filledIn(el)) continue;
        const q = questionFor(el) || hostHints(el);
        unfilled(el, q, isRequired(el, q));
      }
    }
  }

  // ---------- One pass over the page ----------

  /** Returns how many fields it hadn't seen before, so a step that didn't change isn't advanced twice. */
  async function pass() {
    let found = 0;
    const fresh = (el) => { if (seen.has(el) || !el.isConnected) return false; seen.add(el); found++; return true; };

    // Resume and cover letter uploads
    const files = all('input[type=file]');
    for (const input of files) {
      if (!fresh(input) || input.files.length || input.disabled) continue;
      const q = norm([questionFor(input), input.name, input.id, input.getAttribute('data-automation-id'), hostHints(input), uploadLabel(input)].join(' '));
      // SmartRecruiters' "Apply with resume" box parses the file into the form, over what we fill
      if (/apply with/.test(q)) continue;
      if (/cover/.test(q)) {
        // Claude writes the letter as a file, unless the form lets it be typed (handled below)
        if (DRAFTS && !canTypeInstead(input)) askDoc(input, 'cover');
        continue;
      }
      if (!RESUME) continue;
      if (/resume|\bcv\b/.test(q) || files.length === 1) {
        if (TAILOR) askDoc(input, 'resume');
        else {
          await attach(input, RESUME);
          mark(uploadBox(input), 'profile', '', 'resume');
        }
      }
    }

    // Work history and education, before the rules below fill every job's title with your current one
    for (const kind of Object.values(KINDS)) {
      if (kind.entries().length) for (const section of entrySections(kind)) await fillEntries(section, kind, fresh);
    }

    // Searchable dropdowns (react-select, Ashby, LinkedIn typeaheads)
    for (const el of all(COMBO)) {
      if (!fresh(el) || el.disabled || el.type === 'search' || !visible(el)) continue;
      const q = questionFor(el);
      const ans = answerFor(el, q);
      let ok = false;
      if (ans) {
        const rs = await fillReactSelect(el, ans);
        ok = rs === null ? await fillCombobox(el, ans) : rs;
        if (ok) mark(el, ans.source, q, ans.key);
      }
      const st = bridge(el, { op: 'read' });
      // A react-select's own value says whether it's answered; a search we just cleared can linger in its box
      if (!ok && (st ? !st.value.length : !el.value)) {
        if (st && st.options.length && canAsk(q)) {
          askChoice(el, q, st.options, (i) => bridge(el, { op: 'select', index: i }),
            () => !(bridge(el, { op: 'read' }) || { value: [] }).value.length, { multi: st.multi, required: isRequired(el, q) });
        } else if (!st && ans && PICK_ONLY.has(ans.key) && offeredOptions(el).length && canAsk(q)) {
          askCombo(el, q, offeredOptions(el), isRequired(el, q));
        } else unfilled(el, q, isRequired(el, q));
      }
      await sleep(60);
    }

    // Uploads offered as "attach or enter manually" (cover letters and the like): open the text box so Claude drafts it.
    // Not the resume: that's your file, attached above.
    if (DRAFTS) {
      for (const b of all('button')) {
        if (!/^enter manually$/i.test(textOf(b)) || !fresh(b)) continue;
        const group = b.closest('[role=group], .field-wrapper, fieldset');
        const file = group && group.querySelector('input[type=file]');
        if (!group || (file && file.files.length) || group.querySelector('textarea')) continue;
        const label = group.getAttribute('aria-labelledby') && byId(group, group.getAttribute('aria-labelledby'));
        if (/resume|\bcv\b/i.test(label ? textOf(label) : textOf(group))) continue;
        press(b);
        await waitFor(() => group.querySelector('textarea'), 1500);
      }
    }

    // Plain text boxes and native dropdowns
    const SKIP = ['hidden', 'file', 'submit', 'button', 'reset', 'image', 'password', 'checkbox', 'radio', 'search'];
    for (const el of all('input, textarea, select')) {
      if (el.matches(COMBO) || SKIP.includes((el.type || '').toLowerCase())) continue;
      if (!fresh(el) || el.disabled || !visible(el)) continue;
      if (el.getAttribute('aria-hidden') === 'true') continue; // dropdowns' hidden "required" inputs
      const q = questionFor(el);
      // Read-only boxes are skipped, except a degree or major dropdown that opens when clicked
      if (el.readOnly && !(PICK_ONLY.has(ruleFor(norm(q))) && await isDropdown(el))) continue;
      if (el instanceof HTMLInputElement && el.type === 'tel') await fillPhoneCountry(el);
      const isSelect = el.tagName === 'SELECT';
      const empty = isSelect ? (!el.value || el.selectedIndex <= 0) : !el.value.trim();
      if (!empty) continue;
      const ans = answerFor(el, q);
      const type = (el.getAttribute('type') || '').toLowerCase();
      const isDate = ['date', 'month'].includes(type);
      let ok = false;
      // A degree or major box that must take one of its options: what Claude may choose from, never free text
      const hasList = !!(el.list && el.list.options.length);
      const pickOnly = !isSelect && !isDate && el.tagName === 'INPUT' && PICK_ONLY.has(ans ? ans.key : ruleFor(norm(q)));
      const custom = pickOnly && !hasList && await isDropdown(el);
      let choices = null;
      if (ans) {
        if (isSelect) {
          const opt = pickFor([...el.options].map((o) => ({ text: o.text, value: o.value, o })), ans);
          if (opt) { setValue(el, opt.value); ok = true; }
        } else if (isDate) {
          const d = dateValue(ans.value, type);
          if (d) { setValue(el, d); ok = el.value === d; }
        } else if (hasList) {
          // A text box with a suggestion list: the suggestion that means your answer, else your own words
          const listed = [...el.list.options].map((o) => ({ text: o.label || o.value, value: o.value }));
          const opt = pickFor(listed, ans);
          if (opt || !pickOnly) {
            setValue(el, opt ? opt.value : ans.value);
            ok = true;
          } else choices = { options: listed.map((o) => o.text), apply: (i) => setValue(el, listed[i].value) };
        } else if (custom) {
          ok = await fillCombobox(el, ans);
        } else if (!(el.tagName === 'TEXTAREA' && ans.source === 'profile' && ans.key !== 'address' && !linkBox(q, ans.key))) {
          setValue(el, ans.value);
          ok = true;
        }
      }
      const real = isSelect ? [...el.options].filter((o) => o.value && !PLACEHOLDER_TEXT.test(o.text.trim())) : [];
      const required = isRequired(el, q);
      if (ok) { mark(el, ans.source, q, ans.key); await settle(); }
      else if (choices) {
        if (canAsk(q)) askChoice(el, q, choices.options, choices.apply, () => !el.value.trim(), { required });
        else unfilled(el, q, required);
      } else if (custom) {
        if (offeredOptions(el).length && canAsk(q)) askCombo(el, q, offeredOptions(el), required);
        else unfilled(el, q, required);
      } else if (!isSelect && isOpenEnded(el, q) && canAsk(q)) askText(el, q);
      else if (isSelect && real.length && canAsk(q)) {
        askChoice(el, q, real.map((o) => clean(o.text)), (i) => setValue(el, real[i].value), () => el.selectedIndex <= 0 || !el.value, { required });
      } else if (!isSelect && el.tagName === 'INPUT' && canAsk(q) && !['email', 'tel', 'password'].includes(type)) {
        askText(el, q, { short: true, type, required }); // "GPA", "Expected graduation date", "Years of experience"
      } else unfilled(el, q, required);
    }

    // Radio groups: real radio inputs, and web-component radios (SmartRecruiters' <spl-radio role=radio>)
    const groups = new Map();
    for (const r of all('input[type=radio]')) {
      if (r.name && visible(r.closest('label') || r.parentElement || r)) {
        if (!groups.has(r.name)) groups.set(r.name, []);
        groups.get(r.name).push(r);
      }
    }
    for (const r of customRadios()) {
      const g = radioGroupOf(r);
      if (g && visible(r)) {
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(r);
      }
    }
    for (const [key, group] of groups) {
      if (!fresh(group[0]) || group.some(isChecked)) continue;
      const custom = typeof key !== 'string';
      const q = custom ? radioQuestion(key, group) : questionFor(group[0], true);
      const ans = answerFor(group[0], q);
      const opts = group.map((r) => ({ el: r, text: radioText(r), value: custom ? r.getAttribute('label') || '' : r.value }));
      const choice = ans && pickOption(opts, ans.value);
      const box = custom ? key : group[0].closest(CONTAINERS) || group[0];
      const pick = (r) => (custom ? press(r) : r.click());
      const required = isRequired(group[0], q) || /[*✱]/.test(q) || (custom && (key.hasAttribute('required') || key.getAttribute('aria-required') === 'true'));
      if (choice) { pick(choice.el); mark(custom ? choice.el : choice.el.closest('label') || choice.el, ans.source, q, ans.key); await settle(); }
      else if (canAsk(q)) {
        askChoice(box, q, opts.map((o) => clean(o.text)), (i) => pick(opts[i].el), () => !group.some(isChecked), { required });
      } else unfilled(box, q, required);
    }

    // Checkbox lists ("Select all that apply"). A lone checkbox is a consent box and stays yours.
    const boxes = new Map();
    for (const c of all('input[type=checkbox]')) {
      const box = c.closest('fieldset, [role=group], .checkbox-group, [class*="checkbox" i][class*="group" i], .field-wrapper, .application-question');
      if (box && visible(c.closest('label') || c.parentElement || c)) {
        if (!boxes.has(box)) boxes.set(box, []);
        boxes.get(box).push(c);
      }
    }
    for (const [box, list] of boxes) {
      if (list.length < 2 || !fresh(box) || list.some((c) => c.checked)) continue;
      const q = questionFor(list[0], true);
      const opts = list.map((c) => ({ el: c, text: clean([...(c.labels || [])].map(textOf).join(' ') || c.value) }));
      const required = box.getAttribute('aria-required') === 'true' || /[*✱]\s*$/.test(q);
      const ans = answerFor(list[0], q);
      const choice = ans && pickOption(opts, ans.value);
      if (choice) { choice.el.click(); mark(box, ans.source, q, ans.key); await settle(); }
      else if (canAsk(q)) {
        askChoice(box, q, opts.map((o) => o.text), (i) => { if (!opts[i].el.checked) opts[i].el.click(); },
          () => !list.some((c) => c.checked), { multi: true, required });
      } else unfilled(box, q, required);
    }
    for (const c of all('input[type=checkbox]')) {
      const inList = [...boxes.values()].some((l) => l.length > 1 && l.includes(c));
      if (inList || c.checked || !fresh(c) || !visible(c.closest('label') || c)) continue;
      const q = questionFor(c) || questionFor(c, true);
      if (isRequired(c, q) || /[*✱]\s*$/.test(q)) mark(c.closest('label') || c, 'missing', q); // consent: tick it yourself
    }

    // Yes/No button pairs (Ashby and others)
    const pairs = new Set();
    for (const b of all('button')) {
      if (/^(yes|no)$/i.test(textOf(b)) && b.parentElement) pairs.add(b.parentElement);
    }
    for (const box of pairs) {
      const btns = [...box.querySelectorAll('button')].filter((b) => /^(yes|no)$/i.test(textOf(b)));
      if (btns.length < 2 || !fresh(box) || !visible(box)) continue;
      if (btns.some((b) => b.getAttribute('aria-pressed') === 'true' || /active|selected/i.test(b.className))) continue;
      const q = questionFor(btns[0], true);
      const ans = answerFor(btns[0], q);
      const choice = ans && pickOption(btns.map((b) => ({ el: b, text: textOf(b), value: '' })), ans.value);
      if (choice) { press(choice.el); mark(box, ans.source, q, ans.key); await settle(); }
      else if (canAsk(q)) {
        askChoice(box, q, btns.map(textOf), (i) => press(btns[i]),
          () => !btns.some((b) => b.getAttribute('aria-pressed') === 'true' || /active|selected/i.test(b.className)),
          { required: /[*✱]/.test(q) });
      } else unfilled(box, q, /[*✱]/.test(q));
    }

    // Dropdown buttons that open a listbox (Workday)
    for (const btn of all('button[aria-haspopup=listbox]')) {
      if (!fresh(btn) || btn.disabled || !visible(btn) || !PLACEHOLDER_TEXT.test(textOf(btn))) continue;
      const q = questionFor(btn, true);
      const ans = answerFor(btn, q);
      const required = /[*✱]/.test(q) || btn.getAttribute('aria-required') === 'true';
      if (ans && await fillListboxButton(btn, ans)) { mark(btn, ans.source, q, ans.key); continue; }
      const options = canAsk(q) ? await listboxOptions(btn) : [];
      if (options.length) {
        askChoice(btn, q, options, async (i) => {
          press(btn);
          const opts = await waitFor(() => { const o = visibleOptions(btn); return o.length ? o : null; }, 2000);
          const pick = opts && opts.find((o) => o.text === options[i]);
          if (pick) press(pick.el); else btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        }, () => PLACEHOLDER_TEXT.test(textOf(btn)), { required });
      } else unfilled(btn, q, required);
    }
    return found;
  }

  // ---------- Moving to the next step ----------

  const NEXT = /^(next|continue|next step|next page|proceed|save (and|&) (continue|next)|continue to next step|review( your application)?)$/i;
  const NEVER_CLICK = /submit|apply|send|finish|complete|confirm|sign/i;
  const MAX_STEPS = 20;
  let steps = 0;

  function nextButton() {
    return all('button, input[type=submit], input[type=button], [role=button]').find((b) => {
      if (!visible(b) || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
      const names = buttonNames(b);
      return names.some((t) => NEXT.test(t)) && !names.some((t) => NEVER_CLICK.test(t));
    });
  }

  /** Clicks Next once this step is done: nothing required left empty, nothing of Claude's to read, no errors showing. */
  async function advance(rep, found, drafting) {
    if (!found || rep.missing.length || steps >= MAX_STEPS) return;
    if (drafting && await drafting) return;
    await sleep(800);
    if (all('[aria-invalid=true]').some(visible)) return;
    if (all('input[type=password]').some((el) => visible(el) && !el.value)) return; // a sign-in step is yours
    const btn = nextButton();
    if (!btn) return;
    steps++;
    press(btn);
  }

  // ---------- Drafting open-ended answers ----------

  // A multi-line box that only asks for a link ("Github profile", "LinkedIn"), not "Share your GitHub PRs and what you learned"
  const linkBox = (question, key) => ['linkedin', 'github', 'website'].includes(key) && norm(question).split(' ').length <= 4;

  function isOpenEnded(el, question) {
    if (!question || el.hasAttribute('data-applylog-drafting') || ruleFor(norm(question))) return false;
    if (el.tagName === 'INPUT' && !['text', ''].includes((el.getAttribute('type') || '').toLowerCase())) return false;
    return el.tagName === 'TEXTAREA' || OPEN_ENDED.test(question);
  }

  /** The posting itself: structured data if the page has it, else the biggest description block. */
  function jobContext() {
    const job = { title: '', company: '', url: location.href, description: '', place: '' };
    const strip = (html) => {
      const d = document.createElement('div');
      d.innerHTML = html || '';
      return d.textContent;
    };
    const find = (node) => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) { for (const n of node) { const r = find(n); if (r) return r; } return null; }
      if ([].concat(node['@type']).includes('JobPosting')) return node;
      return find(node['@graph']);
    };
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const jp = find(JSON.parse(s.textContent));
        if (!jp) continue;
        job.title = clean(jp.title);
        job.company = clean(jp.hiringOrganization && jp.hiringOrganization.name);
        job.description = strip(jp.description);
        break;
      } catch (e) { /* malformed JSON-LD */ }
    }
    if (job.description.length < 300) {
      const SEL = '.job__description, [class*="job-description" i], [class*="jobDescription" i], [class*="job-post" i], '
        + '[data-automation-id="jobPostingDescription"], [class*="description" i], #content, article, main';
      let best = '';
      for (const el of document.querySelectorAll(SEL)) {
        if (el.querySelector('input:not([type=hidden]), textarea, select')) continue; // that's the form
        const t = el.innerText || '';
        if (t.length > best.length) best = t;
      }
      if (best.length > job.description.length) job.description = best;
    }
    job.description = job.description.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim().slice(0, 15000);
    const og = (n) => (document.querySelector(`meta[property="${n}"]`) || {}).content || '';
    job.title = job.title || clean(og('og:title')) || textOf(document.querySelector('h1')) || clean(document.title);
    // The heading's box usually names the place ("AirCover Specialist… Canada"), even when the description doesn't
    const h1 = document.querySelector('h1');
    job.place = h1 && h1.parentElement ? clean(h1.parentElement.innerText).slice(0, 300) : '';
    // "Job Application for Program Manager at Discord"
    job.company = job.company || clean(og('og:site_name')) || (clean(document.title).match(/\bat ([^|–—-]+)$/) || [])[1] || '';
    return job;
  }

  const outlineTarget = (el) => el.closest('[class*="select__control"]') || el;
  const tidy = (q) => clean(q).replace(/[*✱]\s*$/, '').slice(0, 300);

  /** Claude may answer this only if it isn't about legal status, demographics, money or consent. */
  function canAsk(question) {
    if (!DRAFTS || !question) return false;
    const key = ruleFor(norm(question));
    // Sensitive questions: Claude may only translate an answer you set in your profile onto this form's wording
    if ((key && NEVER_ASK.has(key)) || NEVER_ASK_TEXT.test(question)) return !!(key && NEVER_ASK.has(key) && P[key]) && !/acknowledg|consent|certif|attest|\bagree|signature/i.test(question);
    return true;
  }

  /** Your own profile answer for a question, passed to Claude so it maps rather than guesses. */
  const HINT_LABELS = {
    workAuth: 'authorized to work', sponsorship: 'needs visa sponsorship', over18: '18 or older', relocate: 'willing to relocate',
    sanctioned: 'citizen of a sanctioned country', usCitizen: 'U.S. citizen', clearance: 'holds a security clearance',
    government: 'has worked for a government or been a public official',
    inOffice: 'OK working in office', startDate: 'earliest start date', gradDate: 'graduation date', gradMonth: 'graduation month',
    gradYear: 'graduation year', degree: 'degree', major: 'major', school: 'school', gender: 'gender', race: 'race',
    hispanic: 'Hispanic or Latino', veteran: 'veteran status', disability: 'disability status', pronouns: 'pronouns', salary: 'salary expectation'
  };
  const hintFor = (question) => {
    const key = ruleFor(norm(question));
    return key && P[key] ? `${HINT_LABELS[key] || key}: ${P[key]}` : undefined;
  };

  function pending(el) {
    const t = outlineTarget(el);
    t.style.outline = `2px dashed ${COLORS.draft}`;
    t.style.outlineOffset = '1px';
  }

  function askText(el, q, { short = false, type = '', required = true } = {}) {
    el.setAttribute('data-applylog-drafting', el.placeholder || '');
    el.placeholder = short ? 'ApplyLog: asking Claude…' : 'ApplyLog: drafting an answer with Claude…';
    pending(el);
    report.asks.push({ el, q: tidy(q), short, type, required, hint: hintFor(q), maxLength: el.maxLength > 0 ? el.maxLength : undefined });
  }

  function askChoice(el, q, options, apply, stillEmpty, { multi = false, required = true } = {}) {
    pending(el);
    report.asks.push({ el, q: tidy(q), options, apply, stillEmpty, multi, required, hint: hintFor(q) });
  }

  // ---------- A resume and cover letter written for this role ----------

  const uploadBox = (input) => uploadTrigger(input) || input.closest('div') || up(input) || input;
  // Greenhouse offers "Enter manually" beside the upload; the letter is typed into that box instead
  const canTypeInstead = (input) => {
    const group = input.closest('[role=group], .field-wrapper, fieldset');
    return !!group && (!!group.querySelector('textarea') || all('button', group).some((b) => /^enter manually$/i.test(textOf(b))));
  };

  function askDoc(input, kind) {
    pending(uploadBox(input));
    report.docs.push({ el: input, kind });
  }

  /**
   * Asks Claude for the files these upload fields need and attaches them. If the tailored resume
   * can't be made, your saved one goes in. Resolves true when there's something of Claude's to read.
   */
  async function attachDocs(docs) {
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: 'documents', kinds: [...new Set(docs.map((d) => d.kind))], job: jobForClaude() });
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    const why = (res && res.error) || 'no file came back';
    let wait = false;
    for (const { el, kind } of docs) {
      const box = uploadBox(el);
      // Greenhouse swaps the upload buttons for the file's name once it's attached; the question's group stays
      const group = el.closest('[role=group], .field-wrapper, fieldset');
      const finish = (color, title) => {
        box.style.outline = '';
        const target = box.isConnected || !group ? box : group;
        target.style.outline = color ? `2px solid ${color}` : '';
        target.style.outlineOffset = '3px';
        target.title = title || '';
      };
      if (!el.isConnected || el.files.length) { finish(''); continue; } // you attached one meanwhile
      const made = res && res[kind];
      const doc = made || (kind === 'resume' ? RESUME : null);
      if (!doc) {
        if (isRequired(el, questionFor(el))) { finish(COLORS.missing, `ApplyLog couldn't write a cover letter: ${why}`); wait = true; } else finish('');
        continue;
      }
      await attach(el, doc);
      await settle();
      if (made) {
        wait = true;
        finish(COLORS.draft, `Written by Claude for this role from your resume${kind === 'resume' ? '' : ' and the job description'}. Open ApplyLog to read it before submitting.`);
      } else finish(COLORS.profile, `Your saved resume. ApplyLog couldn't tailor it: ${why}`);
    }
    return wait;
  }

  /** Everything Claude is doing for this step, as one promise that resolves true if the step should wait for you. */
  function claudeWork(rep) {
    const jobs = [];
    if (rep.asks.length) jobs.push(draftAnswers(rep.asks));
    if (rep.docs.length) jobs.push(attachDocs(rep.docs));
    return jobs.length ? Promise.all(jobs).then((waits) => waits.some(Boolean)) : null;
  }

  // The posting as this frame sees it, or the top page's when this form is embedded
  const jobForClaude = () => {
    const job = jobContext();
    return PAGE_JOB && PAGE_JOB.description.length > job.description.length ? PAGE_JOB : job;
  };

  /**
   * Sends written and multiple-choice questions to Claude in one batch, then fills what comes back.
   * Resolves true if the step should wait for you: a required question went unanswered, or Claude wrote something to read.
   */
  async function draftAnswers(asks) {
    let wait = false;
    const questions = asks.map((a, i) => {
      a.id = `q${i + 1}`;
      return a.options
        ? { id: a.id, q: a.q, options: a.options, multi: a.multi || undefined, hint: a.hint }
        : { id: a.id, q: a.q, maxLength: a.maxLength, short: a.short || undefined, type: a.type || undefined, hint: a.hint };
    });
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: 'draft', questions, job: jobForClaude() });
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    const byId = new Map(((res && res.answers) || []).map((a) => [a.id, clean(a.text) ? a.text : '']));
    const why = (res && res.ok) ? 'Claude couldn\'t tell from your profile and resume' : `ApplyLog couldn't ask Claude: ${(res && res.error) || 'no answer returned'}`;
    const done = (el, color, title) => { outlineTarget(el).style.outline = color ? `2px solid ${color}` : ''; el.title = title || ''; };
    for (const a of asks) {
      const text = byId.get(a.id);
      const unanswered = () => { done(a.el, COLORS.missing, why); if (a.required) wait = true; };
      if (a.options) {
        const wanted = text ? (a.multi ? text.split(/\s*\|\s*/) : [text]) : [];
        const picks = [...new Set(wanted.map((w) => a.options.findIndex((o) => norm(o) === norm(w))).filter((i) => i >= 0))];
        if (picks.length && a.stillEmpty()) {
          for (const i of a.multi ? picks : picks.slice(0, 1)) { await a.apply(i); await settle(); }
          done(a.el, COLORS.draft, 'Picked by Claude from your profile and resume. Check it before submitting.');
        } else if (a.stillEmpty()) unanswered();
        else done(a.el, '');
        continue;
      }
      const el = a.el;
      el.placeholder = el.getAttribute('data-applylog-drafting') || '';
      el.removeAttribute('data-applylog-drafting');
      const value = text && (['date', 'month'].includes(a.type) ? dateValue(text, a.type) : text);
      if (value && !el.value.trim()) { // don't overwrite anything you typed meanwhile
        setValue(el, el.maxLength > 0 ? value.slice(0, el.maxLength) : value);
        await settle();
        if (!a.short) wait = true;
        done(el, COLORS.draft, a.short ? 'Filled by Claude from your profile and resume. Check it before submitting.'
          : 'Drafted by Claude from your resume and the job description. Read and edit before submitting.');
      } else if (!el.value.trim()) unanswered();
      else done(el, ''); // you answered it yourself
    }
    return wait;
  }

  // ---------- Public API ----------

  async function fill({ profile = {}, answers = [], resume = null, drafts = false, tailor = false, job = null, experience = [] }) {
    P = { ...profile };
    P.fullName = [P.firstName, P.lastName].filter(Boolean).join(' ');
    P.preferredName = P.preferredName || P.firstName;
    P.website = P.website || P.github; // no portfolio site: your GitHub stands in
    P.location = [P.city, P.state].filter(Boolean).join(', ');
    P.country = countryName(P.country, P.phone);
    const grad = norm(P.gradDate);
    const gm = MONTHS.findIndex((m) => grad.includes(m) || grad.split(' ').includes(m.slice(0, 3)));
    P.gradMonth = gm >= 0 ? MONTHS[gm][0].toUpperCase() + MONTHS[gm].slice(1) : '';
    P.gradYear = (grad.match(/\b(19|20)\d\d\b/) || [''])[0];
    LIB = answers;
    RESUME = resume && resume.data ? resume : null;
    DRAFTS = drafts;
    TAILOR = drafts && tailor && !!RESUME;
    PAGE_JOB = job && job.description ? job : null;
    EXPERIENCE = (experience || []).filter((j) => j && (j.title || j.company));
    // Forms ask for the highest degree only, so your profile's school is the one entry
    EDUCATION = P.school ? [{ school: P.school, degree: P.degree, major: P.major,
      end: P.gradYear && gm >= 0 ? `${P.gradYear}-${String(gm + 1).padStart(2, '0')}` : P.gradYear }] : [];
    report = { filled: [], saved: [], missing: [], asks: [], docs: [] };
    seen = new WeakSet();
    grown = new WeakSet();
    steps = 0;
    const found = await pass();
    const result = { ...report, drafting: report.asks.map((a) => a.q.slice(0, 120)), docs: report.docs.map((d) => d.kind) };
    delete result.asks;
    advance(report, found, claudeWork(report));
    trackSteps();

    // Multi-step forms (Workday, LinkedIn Easy Apply) swap in new fields without
    // reloading. Keep filling fields we haven't seen for the next 30 minutes.
    if (observer) observer.disconnect();
    let timer = null;
    let running = false;
    observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (running) return;
        running = true;
        report = { filled: [], saved: [], missing: [], asks: [], docs: [] };
        try {
          const found = await pass();
          advance(report, found, claudeWork(report));
        } finally { running = false; }
      }, 800);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => observer && observer.disconnect(), 30 * 60 * 1000);

    return result;
  }

  /** Every visible answer on this page, labelled by its question; blank fields have answer ''. */
  function answersOnPage() {
    const labelFor = (el) => {
      const labels = el.labels ? [...el.labels].map(textOf) : [];
      return clean(el.getAttribute('aria-label') || labels[0] || el.name || el.id || 'Unlabeled field');
    };
    const values = new Map();
    for (const el of all('input,select,textarea')) {
      if (el.type === 'hidden' || el.type === 'file' || el.type === 'submit' || el.type === 'button' || el.disabled) continue;
      if (!visible(el)) continue;
      let value = '';
      if (el.type === 'radio') {
        if (!el.checked) continue;
        value = el.labels && el.labels[0] ? textOf(el.labels[0]) : el.value;
      } else if (el.type === 'checkbox') value = el.checked ? 'Yes' : 'No';
      else if (el.tagName === 'SELECT') value = [...el.selectedOptions].map(textOf).join(', ');
      else value = clean(el.value);
      const question = labelFor(el);
      if (!values.get(question)) values.set(question, value);
    }
    return [...values].map(([question, answer]) => ({ question, answer }));
  }

  // Multi-step forms unmount each step once you move on, so "Save what I submitted"
  // on the last step would only see that step. Hand each step's answers to the
  // background worker as you go; it keeps them per tab until you save.
  let stepPending = new Map();
  let stepTimer = null;
  function sendStep() {
    clearTimeout(stepTimer);
    if (!stepPending.size) return;
    const answers = [...stepPending].map(([question, answer]) => ({ question, answer }));
    stepPending = new Map();
    chrome.runtime.sendMessage({ type: 'stepAnswers', answers }).catch(() => {});
  }
  function noteStep() {
    // Read now, before a "Next" click swaps the step out; send a moment later
    for (const { question, answer } of answersOnPage()) stepPending.set(question, answer);
    clearTimeout(stepTimer);
    stepTimer = setTimeout(sendStep, 300);
  }
  let trackingSteps = false;
  function trackSteps() {
    if (trackingSteps) return;
    trackingSteps = true;
    for (const type of ['input', 'change', 'click']) document.addEventListener(type, noteStep, true);
    window.addEventListener('pagehide', () => { noteStep(); sendStep(); });
    noteStep();
  }

  /** Collects answers you typed on this page, for questions the profile doesn't cover. */
  function capture() {
    const out = new Map();
    const add = (q, a) => {
      q = clean(q).replace(/[*✱]\s*$/, '').trim();
      a = clean(a);
      if (!q || !a || a.length > 200 || PLACEHOLDER_TEXT.test(a)) return;
      if (ruleFor(norm(q)) || /\bwhy\b|tell us|describe|cover letter|explain/i.test(q)) return;
      out.set(norm(q), { q, a });
    };
    for (const el of all(COMBO)) {
      const s = bridge(el, { op: 'read' });
      add(questionFor(el), s ? s.value.join(', ') : el.value);
    }
    for (const el of all('input:not([type]), input[type=text], input[type=number], input[type=email], input[type=tel], input[type=url]')) {
      if (!el.matches(COMBO) && visible(el)) add(questionFor(el), el.value);
    }
    for (const el of all('select')) {
      if (el.selectedIndex > 0 && visible(el)) add(questionFor(el), el.options[el.selectedIndex].text);
    }
    for (const r of all('input[type=radio]:checked')) {
      add(questionFor(r, true), [...(r.labels || [])].map(textOf).join(' ') || r.value);
    }
    for (const r of customRadios()) {
      const g = radioGroupOf(r);
      if (g && isChecked(r)) add(radioQuestion(g, [r]), radioText(r));
    }
    for (const b of all('button[aria-pressed=true]')) {
      if (/^(yes|no)$/i.test(textOf(b))) add(questionFor(b, true), textOf(b));
    }
    for (const b of all('button[aria-haspopup=listbox]')) {
      if (!PLACEHOLDER_TEXT.test(textOf(b))) add(questionFor(b, true), textOf(b));
    }
    return [...out.values()];
  }

  window.__applylog = { fill, capture, answers: answersOnPage, job: jobContext };
})();
