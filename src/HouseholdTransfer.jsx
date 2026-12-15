import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { connectHousehold, disconnectHousehold, draftFromTask, finishHouseholdConnection, householdRequest } from './householdApi';
import './HouseholdTransfer.css';

const RETURN_TASK = 'ml_household_return_task';

function reviewItem(task, connection) {
  const record = connection.transfers?.find(t => t.source_id === task.id);
  return { sourceId: task.id, draft: draftFromTask(task), state: 'draft', ...record };
}

export function useHouseholdTransfers(tasks, onTransferred) {
  const [connection, setConnection] = useState({ loading: true, connected: false });
  const [reviewId, setReviewId] = useState(null);
  const [items, setItems] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const callback = useRef(onTransferred);
  callback.current = onTransferred;
  const refresh = useCallback(async () => {
    try { setConnection({ ...await householdRequest('status'), loading: false }); }
    catch (error) { setConnection({ connected: false, loading: false, configured: error.configured, error: error.status === 401 ? '' : error.message }); }
  }, []);
  useEffect(() => {
    let active = true;
    (async () => {
      let returning;
      try {
        returning = await finishHouseholdConnection();
        if (returning && active) await householdRequest('destination');
      } catch (error) {
        if (!active) return;
        returning = true;
        setMessage(error.message);
      }
      if (!active) return;
      if (returning) {
        setReviewId(sessionStorage.getItem(RETURN_TASK) || '');
        sessionStorage.removeItem(RETURN_TASK);
      }
      await refresh();
    })();
    return () => { active = false; };
  }, [refresh]);

  // Wait for both the task list and any saved transfer receipts before editing.
  useEffect(() => {
    if (reviewId === null || items || !tasks || connection.loading) return;
    const task = tasks.find(t => t.id === reviewId);
    setItems(task ? [reviewItem(task, connection)] : []);
  }, [reviewId, items, tasks, connection]);

  async function connect() {
    try {
      setBusy(true);
      sessionStorage.setItem(RETURN_TASK, reviewId);
      await connectHousehold();
    } catch (error) {
      sessionStorage.removeItem(RETURN_TASK);
      setMessage(error.message);
      setBusy(false);
    }
  }
  async function resolveDestination(choices) {
    if (running.current) return;
    running.current = true; setBusy(true); setMessage('');
    try {
      const result = await householdRequest('destination', { choices });
      setConnection(current => ({ ...current, approvals: undefined, error: '', ...result }));
    } catch (error) { setMessage(error.message); }
    finally { running.current = false; setBusy(false); }
  }
  async function submit(index, choices) {
    if (running.current) return;
    running.current = true; setBusy(true);
    const indices = index === undefined ? items.map((_, i) => i) : [index];
    let succeeded = 0;
    try {
      for (const i of indices) {
        const item = items[i];
        if (item.state === 'transferred' || (index === undefined && item.id)) continue;
        setItems(current => current.map((value, j) => j === i ? { ...value, state: 'working', error: '' } : value));
        let result;
        try {
          result = item.id && item.state !== 'ready'
            ? await householdRequest('retry', { id: item.id, choices })
            : await householdRequest('transfer', { sourceId: item.sourceId, draft: item.draft });
        } catch (error) {
          // A lost HTTP response may hide a successful external creation. Recover
          // the durable record before offering another attempt.
          result = { state: 'interrupted', error: `${error.message} Check the transfer before trying again.` };
          try {
            const status = await householdRequest('status');
            const receipt = status.transfers?.find(t => t.source_id === item.sourceId);
            if (receipt) result = { ...receipt, error: result.error };
          } catch { /* Leave the task present and the recovery action visible. */ }
        }
        if (result.state === 'transferred') { succeeded++; callback.current(item.sourceId); }
        setItems(current => current.map((value, j) => j === i ? { ...value, ...result } : value));
      }
      if (succeeded) setMessage(`${succeeded} ${succeeded === 1 ? 'task moved' : 'tasks moved'} to Household. Google Tasks now manages ${succeeded === 1 ? 'it' : 'them'}.`);
      await refresh();
    } finally { running.current = false; setBusy(false); }
  }
  function review(id) {
    setMessage('');
    setReviewId(id);
  }
  return { connection, items, setItems, message, busy, review, submit, connect, resolveDestination, open: reviewId !== null,
    close: () => { if (!running.current) { setReviewId(null); setItems(null); } },
    disconnect: async () => {
      setBusy(true); setMessage('');
      try { await disconnectHousehold(); await refresh(); }
      catch (error) { setMessage(error.message); }
      finally { setBusy(false); }
    },
  };
}

function GoogleApproval({ approvals, busy, onChoose }) {
  const [choices, setChoices] = useState({});
  const formId = useId();
  return <section className="household-approval" aria-label="Google Tasks approval">
    <strong>Google Tasks needs your approval</strong>
    {approvals.map(card => <fieldset key={card.key}>
      <legend>{card.question || 'Allow this action?'}</legend>
      <p className="household-google-message">{card.message}</p>
      {card.options.map(option => <label className="household-choice" key={option.value}>
        <input type="radio" name={`${formId}-${card.key}`} disabled={busy} checked={choices[card.key] === option.value}
          onChange={() => setChoices(current => ({ ...current, [card.key]: option.value }))}/>{option.label}
      </label>)}
    </fieldset>)}
    <div className="household-buttons">
      <button disabled={busy || approvals.some(card => !choices[card.key])} onClick={() => onChoose(choices)}>Submit choice</button>
      <button className="secondary" disabled={busy} onClick={() => onChoose(Object.fromEntries(approvals.map(card => [card.key, null])))}>Cancel request</button>
    </div>
  </section>;
}

function HouseholdAccount({ household }) {
  const { connection, busy } = household;
  if (connection.connected) return <details className="household-account">
    <summary>Google account</summary>
    <div className="household-buttons">
      <span>{connection.email}</span>
      <button className="household-link" disabled={busy} onClick={household.connect}>Reconnect</button>
      <button className="household-link" disabled={busy} onClick={household.disconnect}>Sign out</button>
    </div>
  </details>;
  return <>
    {connection.error && <p role="alert">{connection.error}</p>}
    {connection.approvals ? <GoogleApproval approvals={connection.approvals} busy={busy} onChoose={household.resolveDestination}/> :
      <div className="household-buttons">
        {connection.email && <button disabled={busy} onClick={() => household.resolveDestination()}>Find Household list</button>}
        <button className={connection.email ? 'secondary' : ''} disabled={busy || connection.configured === false} onClick={household.connect}>
          {connection.email ? 'Reconnect' : 'Connect Household'}
        </button>
      </div>}
  </>;
}

function MoreTasks({ tasks, household }) {
  const { items, setItems, connection, busy } = household;
  const pending = new Set(connection.transfers?.map(transfer => transfer.source_id));
  const others = tasks.filter(task => task.id !== items[0].sourceId && !pending.has(task.id));
  if (!others.length || items.some(item => item.state !== 'draft')) return null;
  function toggle(task, checked) {
    setItems(current => checked ? [...current, reviewItem(task, connection)] : current.filter(item => item.sourceId !== task.id));
  }
  return <details className="household-more">
    <summary>Add more tasks</summary>
    <div>
      {others.map(task => <label key={task.id} className="household-choice">
        <input type="checkbox" disabled={busy} checked={items.some(item => item.sourceId === task.id)}
          onChange={event => toggle(task, event.target.checked)}/>{task.text}
      </label>)}
    </div>
  </details>;
}

export function HouseholdModal({ household, tasks }) {
  const { busy, open, message } = household;
  const dialog = useRef(null);
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    dialog.current?.focus();
    return () => previous?.focus?.();
  }, [open]);
  if (!open) return null;
  function keys(event) {
    if (event.key === 'Escape' && !busy) household.close();
    if (event.key === 'Tab') {
      const focusable = [...dialog.current.querySelectorAll('summary, button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]')]
        .filter(el => el.tagName === 'SUMMARY' || !el.closest('details:not([open])'));
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  }
  return createPortal(<div className="household-overlay"><section className="household-dialog" role="dialog" aria-modal="true" aria-labelledby="household-title" ref={dialog} tabIndex={-1} onKeyDown={keys}>
    <div className="household-modal-head"><h2 id="household-title">Move to Household</h2><button className="secondary" disabled={busy} onClick={household.close} aria-label="Close Household transfer">×</button></div>
    {message && <p role="status">{message}</p>}
    <TransferReview household={household} tasks={tasks}/>
  </section></div>, document.body);
}

function TransferReview({ household, tasks }) {
  const { items, setItems, busy, connection } = household;
  if (!items) return <p role="status">Checking Household…</p>;
  if (!connection.connected) return <>
    <p>Connect Google Tasks to move tasks to your Household list.</p>
    <HouseholdAccount household={household}/>
  </>;
  if (!items.length) return <>
    <p role="status">Household is connected. Choose a task in Next Actions to start a transfer.</p>
    <button className="secondary" onClick={household.close}>Done</button>
  </>;
  const editable = item => ['draft', 'ready'].includes(item.state) || (!item.id && item.state !== 'working' && item.state !== 'transferred');
  function update(index, field, value) {
    setItems(current => current.map((item, i) => i === index ? { ...item, draft: { ...item.draft, [field]: value,
      ...(field === 'scheduledDate' && !value ? { scheduledTime: '' } : {}) } } : item));
  }
  return <>
    <p>Moved tasks leave Mental Load and are managed in Google Tasks. All reminder times use Malta time.</p>
    <MoreTasks tasks={tasks} household={household}/>
    {items.map((item, index) => <fieldset className="household-task-form" key={item.sourceId} disabled={busy || !editable(item)}>
      <legend>Task {index + 1}{item.state === 'transferred' ? ' · Moved to Household' : ''}</legend>
      <label>Title<input maxLength={1024} value={item.draft.title} onChange={event => update(index, 'title', event.target.value)}/></label>
      <label>Notes<textarea rows={3} maxLength={8050} value={item.draft.notes} onChange={event => update(index, 'notes', event.target.value)}/></label>
      <div className="household-date-row">
        <label>Scheduled date (optional)<input type="date" value={item.draft.scheduledDate} onChange={event => update(index, 'scheduledDate', event.target.value)}/></label>
        <label>Reminder time (optional)<input type="time" value={item.draft.scheduledTime} disabled={busy || !editable(item) || !item.draft.scheduledDate} onChange={event => update(index, 'scheduledTime', event.target.value)}/></label>
      </div>
    </fieldset>)}
    {items.map((item, index) => <div key={item.sourceId} className="household-result">
      {item.error && <p role="alert">Task {index + 1}: {item.error}</p>}
      {item.state === 'working' && <p role="status">Moving task {index + 1}…</p>}
      {item.approvals && item.state === 'approval' ? <GoogleApproval key={JSON.stringify(item.approvals)} approvals={item.approvals} busy={busy} onChoose={choices => household.submit(index, choices)}/> :
        !['draft', 'working', 'transferred'].includes(item.state) && <button className="secondary" disabled={busy} onClick={() => household.submit(index)}>{item.state === 'ready' ? `Retry task ${index + 1} transfer` : `Check task ${index + 1} transfer`}</button>}
    </div>)}
    <div className="household-buttons household-modal-footer">
      {items.some(item => item.state === 'draft') && <button disabled={busy || !household.connection.connected || items.some(item => !item.draft.title.trim())} onClick={() => household.submit()}>{busy ? 'Moving…' : `Move ${items.filter(item => item.state === 'draft').length === 1 ? 'task' : 'tasks'} to Household`}</button>}
      <button className="secondary" disabled={busy} onClick={household.close}>{items.every(item => item.state === 'transferred') ? 'Done' : 'Close'}</button>
    </div>
    <p className="household-hint">Leave both date and time blank for an unscheduled task. Without a time, no exact-time announcement is requested.</p>
    <HouseholdAccount household={household}/>
  </>;
}
