// Shows a resume or cover letter Claude wrote for one job: doc.html?tab=<tab id>&kind=resume|cover
// The files live in session storage under docs_<tab id> (see background.js).
(async () => {
  const params = new URLSearchParams(location.search);
  const kind = params.get('kind') === 'cover' ? 'cover' : 'resume';
  const key = `docs_${params.get('tab')}`;
  const { [key]: docs } = await chrome.storage.session.get(key);
  const file = docs && docs[kind];
  const about = document.getElementById('about');
  if (!file) {
    about.textContent = 'This file is no longer available. Click Autofill on the application again to have it rewritten.';
    return;
  }
  const what = kind === 'cover' ? 'Cover letter' : 'Resume';
  const role = [docs.title, docs.company].filter(Boolean).join(' at ');
  document.title = `${what}${docs.company ? ` for ${docs.company}` : ''} · ApplyLog`;
  const lead = document.createElement('strong');
  lead.textContent = `${what}${role ? ` for ${role}` : ''}. `;
  about.replaceChildren(lead, kind === 'cover'
    ? 'Claude wrote this from your resume and the job description. Read it before you submit.'
    : `Claude reordered and reworded your ${docs.base ? `"${docs.base}" ` : ''}resume for this role. Check every line is still true before you submit.`);
  const bytes = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: file.type || 'application/pdf' }));
  document.getElementById('view').src = url;
  const download = document.getElementById('download');
  download.href = url;
  download.download = file.name;
  download.hidden = false;
})();
