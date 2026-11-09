#!/usr/bin/env node
/**
 * ApplyLog native messaging host. Chrome starts this when the extension asks for
 * drafts, passes one JSON message on stdin, and reads one reply on stdout
 * (each framed by a 4-byte little-endian length).
 *
 * It runs the official `claude` CLI in print mode, so drafts use the Claude
 * subscription you're logged in with. Claude only gets the Read tool, confined
 * to a temporary folder holding your resume.
 *
 * Messages in:  { type: 'ping' }
 *               { type: 'draft', questions: [{ id, q, maxLength?, short?, type?, hint? } | { id, q, options, multi?, hint? }],
 *                 job: { title, company, url, description },
 *                 profile: {...}, resume: { name, type, data } }
 *               { type: 'documents', kinds: ['resume', 'cover'], job, profile, resume }
 * Messages out: { ok: true, version, claude } | { ok: true, answers: [{ id, text }] }
 *               | { ok: true, resume?: { name, type, size, data }, cover?: { name, type, size, data } } | { ok: false, error }
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resumePdf, coverPdf } = require('./pdf.js');

const CLAUDE = process.env.APPLYLOG_CLAUDE || 'claude';
const MODEL = process.env.APPLYLOG_MODEL || ''; // empty = your Claude Code default
const TIMEOUT_MS = 4 * 60 * 1000;

function readMessage() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => {
      chunks.push(c);
      const buf = Buffer.concat(chunks);
      if (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length >= 4 + len) resolve(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')));
      }
    });
    process.stdin.on('end', () => reject(new Error('No message from Chrome')));
  });
}

function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]), () => process.exit(0));
}

function run(args, cwd, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Claude took too long (over 4 minutes).')); }, TIMEOUT_MS);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? `Can't find the claude CLI (${CLAUDE}). Re-run native/install.sh.` : e.message));
    });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    if (input) child.stdin.end(input); else child.stdin.end();
  });
}

const SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    answers: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] }
    }
  },
  required: ['answers']
});

const SYSTEM = `You draft answers to open-ended questions on job applications, written as the candidate in the first person.

Ground every claim in the candidate's resume and profile. Never invent employers, projects, numbers, dates or skills. If the resume doesn't support a point, leave it out rather than guess.

Tailor each answer to this company and role using the job description: connect specific things the candidate has done to specific things the role needs, and name the company. Avoid generic praise, clichés ("I am passionate about", "fast-paced environment"), and restating the question.

Write plain text with no markdown, headings, bullet points or sign-off placeholders. Short answers run 80 to 180 words unless the question implies otherwise; a cover letter runs 200 to 350 words in three or four paragraphs. Never exceed a field's character limit when one is given.

Some questions are multiple choice and list their options. Answer with one option's exact text, copied character for character; for "select all that apply" questions (marked multi) give every option that applies, separated by " | ". Work the answer out from the profile and resume: compare the graduation date and degree against "will you graduate by…", the earliest start date against "can you start between…", the city against a preferred office, the resume's experience against a team, specialty or years-of-experience range, and pick the closest fit for preference questions.

Some questions are short-answer fields (marked short): reply with just the value, such as a GPA, a URL, a number of years, a month and year, or a few words. Copy facts from the resume or profile; for a date field give the month and year.

When a question includes "candidate's profile", that is a fact the candidate already told us (for example "authorized to work: Yes" or "graduation date: May 2027"): use it, choose the option or write the value that means the same thing, and never contradict it.

If the profile and resume don't support an answer, return an empty string for that id rather than guess. Never invent contact details, usernames, IDs or numbers.

The candidate reviews and edits every answer before submitting, so make written answers specific and ready to use.`;

const PROFILE_LABELS = {
  firstName: 'First name', lastName: 'Last name', pronouns: 'Pronouns', city: 'City', state: 'State', country: 'Country',
  school: 'School', degree: 'Degree', major: 'Major', gradDate: 'Graduation', currentCompany: 'Current company',
  currentTitle: 'Current title', linkedin: 'LinkedIn', github: 'GitHub', website: 'Website', startDate: 'Earliest start',
  relocate: 'Willing to relocate', inOffice: 'OK in office/hybrid'
};

const describe = (x) => {
  const hint = x.hint ? ` [candidate's profile, ${x.hint}]` : '';
  if (x.options) {
    return `- id ${x.id} (${x.multi ? 'multi, choose any of' : 'multiple choice'}: ${x.options.slice(0, 300).map((o) => JSON.stringify(o)).join(' | ')}): ${x.q}${hint}`;
  }
  const kind = x.short ? `short${x.type && x.type !== 'text' ? `, ${x.type}` : ''}` : 'written';
  return `- id ${x.id} (${kind}${x.maxLength ? `, limit ${x.maxLength} characters` : ''}): ${x.q}${hint}`;
};

const profileLines = (profile) => Object.entries(PROFILE_LABELS)
  .filter(([k]) => profile && profile[k])
  .map(([k, label]) => `${label}: ${profile[k]}`).join('\n') || '(empty)';

const jobBlock = (job) => [
  `<job title="${job.title || ''}" company="${job.company || ''}" url="${job.url || ''}">`,
  job.description || '(No job description found on the page.)',
  '</job>'
];

function buildPrompt({ questions, job, profile }, resumeFile) {
  return [
    resumeFile
      ? `The candidate's resume is in ${resumeFile}. Read it first.`
      : 'No resume is available; rely on the profile only and keep claims modest.',
    '',
    '<profile>', profileLines(profile), '</profile>',
    '',
    ...jobBlock(job),
    '',
    'Answer each of these application questions:',
    questions.map(describe).join('\n'),
    '',
    'Return one answer per id through the structured output.'
  ].join('\n');
}

function saveResume(resume, dir) {
  if (!resume || !resume.data) return null;
  const ext = (path.extname(resume.name || '') || '.pdf').toLowerCase();
  const file = path.join(dir, `resume${ext}`);
  fs.writeFileSync(file, Buffer.from(resume.data, 'base64'));
  if (['.doc', '.docx', '.rtf'].includes(ext)) {
    // The Read tool handles PDF and text; convert Word and RTF with macOS textutil
    try {
      execFileSync('/usr/bin/textutil', ['-convert', 'txt', file, '-output', path.join(dir, 'resume.txt')]);
      return 'resume.txt';
    } catch (e) { return null; }
  }
  return path.basename(file);
}

/** One `claude -p` run in `dir`, with only the Read tool. Returns the structured output. */
async function askClaude({ system, schema, prompt, dir }) {
  const args = [
    '-p', '--output-format', 'json', '--json-schema', schema,
    '--system-prompt', system,
    '--tools', 'Read', '--allowedTools', 'Read', '--permission-mode', 'dontAsk',
    '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence'
  ];
  if (MODEL) args.push('--model', MODEL);
  const { code, out, err } = await run(args, dir, prompt);
  let res;
  try { res = JSON.parse(out); } catch (e) {
    throw new Error((err || out || `claude exited with code ${code}`).trim().slice(0, 300));
  }
  if (res.is_error) {
    const text = String(res.result || 'Claude returned an error');
    if (/authenticat|log ?in|oauth/i.test(text)) throw new Error('The claude CLI isn\'t logged in. Run `claude` in Terminal and log in with your Claude account.');
    throw new Error(text.slice(0, 300));
  }
  if (res.structured_output) return res.structured_output;
  // Fall back to JSON written into the plain result text
  try { return JSON.parse(String(res.result).match(/\{[\s\S]*\}/)[0]); } catch (e) { return {}; }
}

async function draft(msg) {
  if (!Array.isArray(msg.questions) || !msg.questions.length) return { ok: true, answers: [] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'applylog-'));
  try {
    const resumeFile = saveResume(msg.resume, dir);
    const out = await askClaude({ system: SYSTEM, schema: SCHEMA, prompt: buildPrompt({ ...msg, job: msg.job || {} }, resumeFile), dir });
    const answers = out.answers || [];
    if (!answers.length) throw new Error('Claude didn\'t return any drafts.');
    return { ok: true, answers };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- A resume and cover letter written for one role, as files for upload-only fields ----------

const str = { type: 'string' };
const strs = { type: 'array', items: str };
const DOC_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    name: str,
    contact: strs,
    summary: str,
    sections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          heading: str,
          items: {
            type: 'array',
            items: { type: 'object', properties: { title: str, org: str, location: str, dates: str, bullets: strs }, required: ['title'] }
          },
          lines: strs
        },
        required: ['heading']
      }
    },
    coverLetter: strs
  },
  required: ['name', 'contact']
});

const DOC_SYSTEM = `You prepare a candidate's application documents for one specific job: a version of their resume tailored to the role, and a cover letter. You return the content as structured data; a program typesets it.

Always return "name" (the candidate's name as written on the resume) and "contact" (each contact item on the resume as its own string, copied exactly: email, phone, city, links).

THE TAILORED RESUME ("summary" and "sections")

The resume must stay true. Every employer, job title, school, degree, date, number, tool and skill in your version must already be in the candidate's resume. Never add a skill, technology, keyword, metric or responsibility the resume doesn't show, even when the job asks for it, and never change a title, a date or a number. The candidate has to be able to defend every line in an interview.

What you may change is emphasis:
- Order sections, entries, bullets and skills so what matters most to this job comes first. Keep jobs within a section in the order the resume has them.
- Reword a bullet to lead with the part this job cares about, using the job description's own terms where they honestly describe the same work.
- Drop bullets, projects or activities that don't help for this role when space is short. Keep every job and every degree.
- List the skills this job asks for first, among the ones the resume has.

Aim for one page: roughly 350 to 550 words in all, bullets of one or two lines. Give "summary" only if the resume has a summary or objective; otherwise leave it empty.

Each section has a "heading" and either "items" or "lines", or both:
- "items" are dated entries (jobs, degrees, projects): "title" is the job title, degree or project name; "org" the employer or school; "location" and "dates" as the resume writes them; "bullets" the accomplishments, without bullet characters.
- "lines" are plain lines such as skills, written "Languages: Python, C++" with the label first.

THE COVER LETTER ("coverLetter")

One string per paragraph, three or four paragraphs, 220 to 330 words in all, in the first person. Give only the body: no date, address, greeting or sign-off, which are added for you. Connect specific things the candidate has done to specific things this role needs, and name the company. Ground every claim in the resume and profile; never invent experience. Avoid generic praise, clichés ("I am passionate about", "fast-paced environment") and restating the resume line by line.

Plain text everywhere: no markdown, no placeholders like [Company]. Return only the documents you're asked for. The candidate reads both before submitting.`;

const fileSafe = (s) => String(s || '').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
const asFile = (name, buf) => ({ name, type: 'application/pdf', size: buf.length, data: buf.toString('base64') });

async function documents(msg) {
  const kinds = (msg.kinds || []).filter((k) => k === 'cover' || (k === 'resume' && msg.resume && msg.resume.data));
  if (!kinds.length) return { ok: true };
  const job = msg.job || {};
  const profile = msg.profile || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'applylog-'));
  try {
    const resumeFile = saveResume(msg.resume, dir);
    if (kinds.includes('resume') && !resumeFile) throw new Error('Claude can\'t read that resume file. Save it as a PDF or Word document.');
    const wanted = [];
    if (kinds.includes('resume')) wanted.push('- The resume, tailored to this job ("summary" and "sections").');
    if (kinds.includes('cover')) wanted.push('- A cover letter for this job ("coverLetter").');
    const prompt = [
      resumeFile
        ? `The candidate's resume is in ${resumeFile}. Read it first.`
        : 'No resume is available; rely on the profile only and keep claims modest.',
      '',
      '<profile>', profileLines(profile), '</profile>',
      '',
      ...jobBlock(job),
      '',
      'Prepare:',
      ...wanted
    ].join('\n');
    const out = await askClaude({ system: DOC_SYSTEM, schema: DOC_SCHEMA, prompt, dir });
    const name = String(out.name || '').trim() || [profile.firstName, profile.lastName].filter(Boolean).join(' ');
    const contact = Array.isArray(out.contact) && out.contact.length ? out.contact
      : [profile.email, profile.phone, profile.linkedin].filter(Boolean);
    // Jordan_Rivera_Resume_Acme.pdf
    const fileName = (kind) => `${[fileSafe(name), kind, fileSafe(job.company)].filter(Boolean).join('_')}.pdf`;
    const reply = { ok: true };
    if (kinds.includes('resume')) {
      const sections = (out.sections || []).filter((s) => s && ((s.items || []).length || (s.lines || []).length));
      if (sections.length) reply.resume = asFile(fileName('Resume'), resumePdf({ name, contact, summary: out.summary, sections }));
    }
    if (kinds.includes('cover')) {
      // Claude sometimes adds the greeting and sign-off anyway
      const paragraphs = (out.coverLetter || []).flatMap((p) => String(p).split(/\n\s*\n/)).map((p) => p.trim())
        .filter((p) => p && !/^(dear\b.{0,60}|sincerely|best regards|kind regards|regards|best|thank you)[,:.]?$/i.test(p) && p !== name);
      if (paragraphs.length) {
        const date = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
        reply.cover = asFile(fileName('Cover_Letter'),
          coverPdf({ name, contact, date, company: job.company, title: job.title, paragraphs }));
      }
    }
    if (!reply.resume && !reply.cover) throw new Error('Claude didn\'t return the documents.');
    return reply;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  try {
    const msg = await readMessage();
    if (msg.type === 'ping') {
      const { out } = await run(['--version'], os.tmpdir());
      let loggedIn = null;
      try { loggedIn = JSON.parse((await run(['auth', 'status'], os.tmpdir())).out).loggedIn; } catch (e) { /* older CLI */ }
      send({ ok: true, version: 2, claude: out.trim(), loggedIn });
    } else if (msg.type === 'draft') {
      send(await draft(msg));
    } else if (msg.type === 'documents') {
      send(await documents(msg));
    } else {
      send({ ok: false, error: `Unknown message type ${msg.type}` });
    }
  } catch (e) {
    send({ ok: false, error: e.message });
  }
})();
