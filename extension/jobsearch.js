/**
 * Runs only on the job search app (localhost:4321). Carries its sheet requests
 * to background.js, which adds the secret key and calls the web app with your
 * signed-in browser. The page itself never sees the key.
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Something else could be running on this port
  try { if ((await (await fetch('/api/sheet')).json()).app !== 'job-search') return; } catch (e) { return; }

  while (chrome.runtime?.id) { // gone once the extension is reloaded
    try {
      const res = await fetch('/api/relay');
      if (!res.ok) throw new Error();
      const { job } = await res.json();
      if (!job) continue;
      let answer;
      try { answer = await chrome.runtime.sendMessage({ type: 'sheet', payload: job.payload }); }
      catch (e) { answer = { error: 'ApplyLog was reloaded. Refresh this page.' }; }
      await fetch('/api/relay', { method: 'POST', body: JSON.stringify({ id: job.id, ...answer }) });
    } catch (e) { await wait(5000); } // the app is stopped; keep checking
  }
})();
