const ENDPOINT = 'https://qvibdnrfywisvfsqgqux.supabase.co/functions/v1/household-transfer';
const SESSION = 'ml_household_session';
const PROOF = 'ml_household_oauth_proof';
let callback = null;
let completion = null;

// Capture our callback before the existing Calendar hook inspects ?code=.
if (typeof window !== 'undefined') {
  const url = new URL(window.location.href);
  if (url.searchParams.get('household_oauth') === '1') {
    callback = Object.fromEntries(url.searchParams);
    for (const key of ['household_oauth', 'code', 'state', 'scope', 'authuser', 'prompt', 'error', 'error_description']) url.searchParams.delete(key);
    url.hash = 'household';
    window.history.replaceState(window.history.state, '', url);
  }
}

export async function householdRequest(action, data = {}) {
  const session = localStorage.getItem(SESSION);
  const response = await fetch(ENDPOINT, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(session ? { Authorization: `Bearer ${session}` } : {}) },
    body: JSON.stringify({ action, ...data }),
  });
  const result = await response.json();
  if (!response.ok && !result.state) {
    const error = new Error(result.error || 'Household is unavailable. Your original tasks are retained.');
    error.status = response.status;
    error.configured = result.configured;
    throw error;
  }
  return result;
}

export async function connectHousehold() {
  const proof = [...crypto.getRandomValues(new Uint8Array(32))].map(x => x.toString(16).padStart(2, '0')).join('');
  sessionStorage.setItem(PROOF, proof);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(proof));
  const challenge = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('');
  const result = await householdRequest('start', { challenge });
  const url = new URL(result.url);
  if (url.origin !== 'https://accounts.google.com') throw new Error('Invalid Google connection URL.');
  window.location.assign(url.href);
}

export function finishHouseholdConnection() {
  if (!callback) return Promise.resolve(false);
  if (!completion) completion = (async () => {
    if (callback.error) throw new Error('Google connection was cancelled. Your tasks have not been moved.');
    const proof = sessionStorage.getItem(PROOF);
    if (!proof) throw new Error('Connect Household again in this browser to finish signing in.');
    const result = await householdRequest('complete', { code: callback.code, state: callback.state, proof });
    localStorage.setItem(SESSION, result.session);
    sessionStorage.removeItem(PROOF);
    return true;
  })().finally(() => { callback = null; });
  return completion;
}

export async function disconnectHousehold() {
  await householdRequest('logout');
  localStorage.removeItem(SESSION);
}

export function draftFromTask(task) {
  const date = task.due_date || '';
  const scheduledDate = /^\d{2}\/\d{2}\/\d{4}$/.test(date) ? `${date.slice(6)}-${date.slice(3, 5)}-${date.slice(0, 2)}` : /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '';
  return { title: task.text, notes: task.notes || '', scheduledDate, scheduledTime: '' };
}
