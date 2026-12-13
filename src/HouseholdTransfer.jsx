import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { connectHousehold, disconnectHousehold, draftFromTask, finishHouseholdConnection, householdRequest } from './householdApi';
import './HouseholdTransfer.css';

export function useHouseholdTransfers(onTransferred) {
  const [connection, setConnection] = useState({ loading: true, connected: false });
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
      try {
        if (await finishHouseholdConnection()) {
          const result = await householdRequest('destination');
          if (active) setConnection({ ...result, loading: false });
        }
        if (active) await refresh();
      } catch (error) { if (active) { setMessage(error.message); await refresh(); } }
    })();
    return () => { active = false; };
  }, [refresh]);

  async function connect() {
    try { setBusy(true); await connectHousehold(); }
    catch (error) { setMessage(error.message); setBusy(false); }
  }
  async function resolveDestination(choices) {
    if (running.current) return;
    running.current = true; setBusy(true); setMessage('');
    try { setConnection({ ...await householdRequest('destination', { choices }), loading: false }); }
    catch (error) { setMessage(error.message); }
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
  function review(tasks) {
    setMessage('');
    setItems(tasks.map(task => {
      const record = connection.transfers?.find(t => t.source_id === task.id);
      return { sourceId: task.id, draft: draftFromTask(task), state: 'draft', ...record };
    }));
  }
  return { connection, items, setItems, message, busy, review, submit, connect, resolveDestination,
    close: () => { if (!running.current) setItems(null); },
    disconnect: async () => { try { await disconnectHousehold(); await refresh(); } catch (error) { setMessage(error.message); } },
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

export function HouseholdToolbar({ household, selecting, onSelectMode, selectedCount, onBulk }) {
  const { connection, busy, message } = household;
  return <section className="household-toolbar" aria-label="Household transfers">
    <div className="household-toolbar-line">
      <div><strong>Household</strong><span>{connection.connected ? `Connected · ${connection.email}` : 'Move responsibilities to Google Tasks.'}</span></div>
      <div className="household-buttons">
        {connection.connected ? <>
          <button className="secondary" onClick={onSelectMode}>{selecting ? 'Cancel selection' : 'Select tasks'}</button>
          {selecting && <button disabled={!selectedCount || busy} onClick={onBulk}>Move selected ({selectedCount})</button>}
          <button className="household-link" disabled={busy} onClick={household.connect}>Reconnect</button>
          <button className="household-link" disabled={busy} onClick={household.disconnect}>Sign out</button>
        </> : <button disabled={busy || connection.loading || connection.configured === false} onClick={household.connect}>Connect Household</button>}
      </div>
    </div>
    {connection.email && !connection.connected && !connection.approvals && <button className="secondary" disabled={busy} onClick={() => household.resolveDestination()}>Find Household list</button>}
    {connection.error && <p role="alert">{connection.error}</p>}
    {connection.approvals && <GoogleApproval approvals={connection.approvals} busy={busy} onChoose={household.resolveDestination}/>}
    {message && <p role="status">{message}</p>}
  </section>;
}

export function HouseholdModal({ household }) {
  const { items, setItems, busy } = household;
  const dialog = useRef(null);
  useEffect(() => {
    if (!items) return;
    const previous = document.activeElement;
    dialog.current?.focus();
    return () => previous?.focus?.();
  }, [!!items]); // Focus once when opening, not on each edit.
  if (!items) return null;
  const editable = item => ['draft', 'ready'].includes(item.state) || (!item.id && item.state !== 'working' && item.state !== 'transferred');
  function update(index, field, value) {
    setItems(current => current.map((item, i) => i === index ? { ...item, draft: { ...item.draft, [field]: value,
      ...(field === 'scheduledDate' && !value ? { scheduledTime: '' } : {}) } } : item));
  }
  function keys(event) {
    if (event.key === 'Escape' && !busy) household.close();
    if (event.key === 'Tab') {
      const focusable = [...dialog.current.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]')];
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  }
  return createPortal(<div className="household-overlay"><section className="household-dialog" role="dialog" aria-modal="true" aria-labelledby="household-title" ref={dialog} tabIndex={-1} onKeyDown={keys}>
    <div className="household-modal-head"><h2 id="household-title">Move to Household</h2><button className="secondary" disabled={busy} onClick={household.close} aria-label="Close Household transfer">×</button></div>
    <p>Review the tasks below. Once moved, they leave Mental Load and are managed in Google Tasks. All times use Europe/Malta, including summer time.</p>
    {!household.connection.connected && <p role="status">Connect Household from Next Actions before moving tasks. {household.connection.error}</p>}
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
  </section></div>, document.body);
}
