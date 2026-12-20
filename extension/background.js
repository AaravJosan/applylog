// Relays draft requests from autofill.js to the native helper (native/host.js),
// which runs the claude CLI. Lives here rather than in the popup so drafting
// keeps going after the popup closes; an open native port keeps this worker alive.
const HOST = 'com.applylog.claude';

// Keep the worker self-contained: a failure to fetch an imported extension
// script prevents the service worker from starting at all.
async function getActiveResume() {
  const store = await chrome.storage.local.get(['resumes', 'resumeId', 'resume']);
  let { resumes = [], resumeId = '' } = store;
  if (store.resume && !resumes.length) {
    resumes = [{ id: Date.now().toString(36), label: 'My resume', ...store.resume }];
    resumeId = resumes[0].id;
    await chrome.storage.local.set({ resumes, resumeId });
    await chrome.storage.local.remove('resume');
  }
  if (resumes.length && !resumes.some((r) => r.id === resumeId)) resumeId = resumes[0].id;
  return resumes.find((r) => r.id === resumeId) || null;
}

function ask(message) {
  return new Promise((resolve) => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); } catch (e) { resolve({ ok: false, error: e.message }); return; }
    let done = false;
    port.onMessage.addListener((reply) => { done = true; resolve(reply); port.disconnect(); });
    port.onDisconnect.addListener(() => {
      if (done) return;
      const err = chrome.runtime.lastError && chrome.runtime.lastError.message;
      resolve({
        ok: false,
        error: /not found/i.test(err || '')
          ? 'The drafting helper isn’t installed. Run native/install.sh (see README).'
          : (err || 'The drafting helper stopped unexpectedly.')
      });
    });
    port.postMessage(message);
  });
}

// Answers from each step of a multi-page application, per tab, so the popup can
// save the whole thing from the last step. The popup reads and clears them.
const STEPS_MAX_AGE = 3 * 60 * 60 * 1000;
let stepWrites = Promise.resolve();

function rememberStep(sender, answers) {
  if (!sender.tab) return;
  let origin = sender.origin;
  try { origin = new URL(sender.tab.url).origin; } catch (e) { /* no tab URL; use the frame's */ }
  const key = `steps_${sender.tab.id}`;
  // One write at a time, or two frames' steps would overwrite each other
  stepWrites = stepWrites.then(async () => {
    const { [key]: prev } = await chrome.storage.session.get(key);
    // Another site, or an application from hours ago, starts over
    const same = prev && prev.origin === origin && Date.now() - prev.updated < STEPS_MAX_AGE;
    const merged = new Map(same ? prev.answers : []);
    for (const { question, answer } of answers) {
      if (answer) merged.set(question, answer); else merged.delete(question);
    }
    await chrome.storage.session.set({ [key]: { origin, updated: Date.now(), answers: [...merged] } });
  }).catch(() => {});
}

// The resume and cover letter Claude wrote for the job in each tab, as
//   docs_<tabId>: { sig, origin, updated, title, company, base, resume?, cover? }   (files are { name, type, size, data })
// kept so each step of a form, each frame and each click of Autofill gets the same files without
// asking Claude again. The popup reads them to show you the files and to save what you submitted.
let docWork = Promise.resolve();

function documentsFor(sender, msg) {
  const job = msg.job || {};
  // One request at a time: a second frame asking for the same files waits, then finds them here
  const run = docWork.then(async () => {
    const { profile = {}, tailorResume = true } = await chrome.storage.local.get(['profile', 'tailorResume']);
    const base = await getActiveResume();
    const kinds = [...new Set(msg.kinds || [])].filter((k) => k === 'cover' || (k === 'resume' && tailorResume && base));
    const key = `docs_${sender.tab.id}`;
    let origin = sender.origin;
    try { origin = new URL(sender.tab.url).origin; } catch (e) { /* no tab URL; use the frame's */ }
    const sig = [job.title, job.company, base ? base.id : ''].join('|');
    const { [key]: prev } = await chrome.storage.session.get(key);
    const docs = prev && prev.sig === sig && prev.origin === origin ? prev : { sig, origin };
    const need = kinds.filter((k) => !docs[k]);
    let error = '';
    if (need.length) {
      const res = await ask({ type: 'documents', kinds: need, job, profile, resume: base });
      if (res.ok) {
        for (const k of need) if (res[k]) docs[k] = res[k];
      } else {
        error = /unknown message type/i.test(res.error || '') ? 'The drafting helper is out of date. Run native/install.sh again.'
          : (res.error || 'The drafting helper returned nothing.');
      }
      Object.assign(docs, { updated: Date.now(), title: job.title || '', company: job.company || '', base: base ? base.label : '' });
      if (docs.resume || docs.cover) await chrome.storage.session.set({ [key]: docs });
    }
    const reply = { ok: !error, error, resume: kinds.includes('resume') ? docs.resume : undefined, cover: kinds.includes('cover') ? docs.cover : undefined };
    if (need.length) {
      // Let an open popup show the files, or why there aren't any
      chrome.runtime.sendMessage({ type: 'docsDone', tabId: sender.tab.id, ok: reply.ok, error }).catch(() => {});
    }
    return reply;
  });
  docWork = run.catch(() => {});
  return run.catch((e) => ({ ok: false, error: e.message }));
}

chrome.tabs.onRemoved.addListener((tabId) => { chrome.storage.session.remove([`steps_${tabId}`, `docs_${tabId}`]); });

// Sheet requests from the job search app on this computer, passed on by jobsearch.js.
const APP_ORIGIN = 'http://localhost:4321';
const APP_ACTIONS = ['list', 'sync'];

async function sheetFor(sender, payload) {
  let origin = '';
  try { origin = new URL(sender.url).origin; } catch (e) { /* no URL: refused below */ }
  if (origin !== APP_ORIGIN || !payload || !APP_ACTIONS.includes(payload.action)) return { error: 'ApplyLog doesn’t allow that.' };
  const { webAppUrl, secret } = await chrome.storage.sync.get({ webAppUrl: '', secret: '' });
  if (!webAppUrl) return { error: 'Connect ApplyLog to your Google Sheet in its settings first.' };
  let text;
  try {
    const res = await fetch(webAppUrl, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, secret })
    });
    text = await res.text();
  } catch (e) { return { error: 'ApplyLog couldn’t reach Google. Check your connection.' }; }
  try { return { data: JSON.parse(text) }; }
  catch (e) { return { error: 'Google didn’t answer as expected. Check that you’re signed in to the account that owns the sheet.' }; }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'sheet') {
    sheetFor(sender, msg.payload).then(reply);
    return true;
  }
  if (msg.type === 'stepAnswers') {
    rememberStep(sender, msg.answers || []);
    return false;
  }
  if (msg.type === 'ping') {
    ask({ type: 'ping' }).then(reply);
    return true;
  }
  if (msg.type === 'documents') {
    if (!sender.tab) return false;
    documentsFor(sender, msg).then(reply);
    return true;
  }
  if (msg.type === 'draft') {
    (async () => {
      const { profile = {} } = await chrome.storage.local.get('profile');
      const resume = await getActiveResume();
      const res = await ask({ type: 'draft', questions: msg.questions, job: msg.job, profile, resume });
      reply(res);
      // Let an open popup update its status line
      chrome.runtime.sendMessage({ type: 'draftDone', ok: res.ok, count: (res.answers || []).length, error: res.error })
        .catch(() => {});
    })();
    return true;
  }
  return false;
});
