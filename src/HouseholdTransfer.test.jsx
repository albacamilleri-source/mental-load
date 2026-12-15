import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { TasksScreen } from './App';
import { connectHousehold, draftFromTask, finishHouseholdConnection, householdRequest } from './householdApi';

jest.mock('./MealPlanner', () => ({ __esModule: true, default: () => null }));
jest.mock('./householdApi', () => ({
  ...jest.requireActual('./householdApi'), householdRequest: jest.fn(),
  finishHouseholdConnection: jest.fn(async () => false), connectHousehold: jest.fn(), disconnectHousehold: jest.fn(),
}));
const mockFrom = jest.fn();
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (...args) => mockFrom(...args),
  channel: () => { const c = { on: () => c, subscribe: () => c }; return c; }, removeChannel: jest.fn(),
}) }));

let root, container, rows, writes;
const byText = (text, parent = document.body) => [...parent.querySelectorAll('button')].find(button => button.textContent === text);
const modal = () => document.querySelector('[role="dialog"]');
const click = async element => act(async () => { element.click(); });
beforeEach(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  rows = [{ id: 'one', text: 'Water plants', notes: 'Kitchen', due_date: '15/01/2027', done: false },
    { id: 'two', text: 'Take out bins', notes: '', due_date: null, done: false }]; writes = [];
  mockFrom.mockImplementation(table => {
    const q = { select: () => q, eq: () => q, order: () => q,
      update: value => { writes.push(value); return q; }, insert: value => { writes.push(value); return q; }, delete: () => { writes.push('delete'); return q; },
      then: resolve => Promise.resolve({ data: table === 'next_actions' ? rows : [], error: null }).then(resolve),
    }; return q;
  });
  householdRequest.mockImplementation(async action => action === 'status' ? { connected: true, email: 'owner@example.test', transfers: [] } : { state: 'transferred', id: 'receipt' });
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); sessionStorage.clear(); jest.clearAllMocks(); });

test('only the task actions appear on the list and scheduler, with account controls inside the dialog', async () => {
  await act(async () => root.render(<TasksScreen who="alba"/>));
  expect(container.querySelectorAll('.household-move')).toHaveLength(2);
  expect(container.textContent).not.toMatch(/owner@example|Select tasks|Reconnect|Sign out/);
  expect(container.querySelector('[aria-label="Household transfers"]')).toBeNull();
  await click(byText('Scheduler'));
  expect(container.textContent).not.toMatch(/owner@example|Select tasks|Reconnect|Sign out/);
  await click(byText('Move to Household'));
  expect(modal().querySelector('.household-account').open).toBe(false);
  await click(modal().querySelector('.household-account summary'));
  expect(byText('Reconnect', modal())).toBeDefined();
  expect(byText('Sign out', modal())).toBeDefined();
  await click(byText('Close', modal()));
  expect(modal()).toBeNull();
  expect(container.textContent).not.toContain('owner@example');
});

test('connecting from a task returns to that task after Google sign-in without moving it', async () => {
  householdRequest.mockRejectedValueOnce(Object.assign(new Error('Connect Household'), { status: 401 }));
  await act(async () => root.render(<TasksScreen who="alba"/>));
  expect(byText('Connect Household')).toBeUndefined();
  await click(container.querySelector('[aria-label="Move Take out bins to Household"]'));
  await click(byText('Connect Household', modal()));
  expect(connectHousehold).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  finishHouseholdConnection.mockResolvedValueOnce(true);
  await act(async () => root.render(<TasksScreen who="alba"/>));
  expect(householdRequest).toHaveBeenCalledWith('destination');
  expect(modal().querySelector('.household-task-form input').value).toBe('Take out bins');
  expect(householdRequest.mock.calls.some(([action]) => action === 'transfer')).toBe(false);
});

test('an unfinished connection can find the list from the task dialog', async () => {
  householdRequest.mockResolvedValueOnce({ connected: false, email: 'owner@example.test' })
    .mockResolvedValueOnce({ connected: true, email: 'owner@example.test' });
  await act(async () => root.render(<TasksScreen who="alba"/>));
  await click(container.querySelector('[aria-label="Move Water plants to Household"]'));
  await click(byText('Find Household list', modal()));
  expect(byText('Move task to Household', modal()).disabled).toBe(false);
});

test('opening a task during connection loading restores its pending transfer before any new move is offered', async () => {
  let resolveStatus;
  householdRequest.mockImplementationOnce(() => new Promise(resolve => { resolveStatus = resolve; }));
  await act(async () => root.render(<TasksScreen who="alba"/>));
  await click(container.querySelector('[aria-label="Move Water plants to Household"]'));
  expect(byText('Move task to Household', modal())).toBeUndefined();
  await act(async () => resolveStatus({ connected: true, transfers: [
    { source_id: 'one', id: 'existing', state: 'uncertain', draft: { ...draftFromTask(rows[0]), title: 'Water herbs' } },
  ] }));
  expect(modal().querySelector('.household-task-form input').value).toBe('Water herbs');
  await click(byText('Check task 1 transfer', modal()));
  expect(householdRequest).toHaveBeenCalledWith('retry', { id: 'existing', choices: undefined });
  expect(householdRequest.mock.calls.some(([action]) => action === 'transfer')).toBe(false);
});

test('individual transfer previews task fields and removes only verified successes without completion writes', async () => {
  await act(async () => root.render(<TasksScreen who="alba"/>));
  await click(container.querySelector('[aria-label="Move Water plants to Household"]'));
  expect(modal().querySelector('.household-task-form input').value).toBe('Water plants');
  expect(modal().querySelector('textarea').value).toBe('Kitchen');
  expect(modal().querySelector('input[type=date]').value).toBe('2027-01-15');
  expect(modal().querySelector('input[type=time]').value).toBe('');
  await click(byText('Move task to Household', modal()));
  expect(householdRequest).toHaveBeenCalledWith('transfer', { sourceId: 'one', draft: { title: 'Water plants', notes: 'Kitchen', scheduledDate: '2027-01-15', scheduledTime: '' } });
  expect(container.querySelector('[aria-label="Complete Water plants"]')).toBeNull();
  expect(container.querySelector('[aria-label="Complete Take out bins"]')).not.toBeNull();
  expect(modal().textContent).toContain('1 task moved to Household');
  expect(writes).toEqual([]);
});

test('bulk transfers keep failed tasks active and show an independent recovery action', async () => {
  householdRequest.mockImplementation(async (action, data) => {
    if (action === 'status') return { connected: true, transfers: [] };
    return data.sourceId === 'one' ? { state: 'transferred', id: 'a' } : { state: 'uncertain', id: 'b', error: 'Connection interrupted' };
  });
  await act(async () => root.render(<TasksScreen who="alba"/>));
  await click(container.querySelector('[aria-label="Move Water plants to Household"]'));
  await click(modal().querySelector('.household-more summary'));
  await click(modal().querySelector('input[type=checkbox]'));
  await click(byText('Move tasks to Household', modal()));
  expect(container.querySelector('[aria-label="Complete Water plants"]')).toBeNull();
  expect(container.querySelector('[aria-label="Complete Take out bins"]')).not.toBeNull();
  expect(modal().textContent).toContain('Connection interrupted');
  expect(byText('Check task 2 transfer', modal())).toBeDefined();
});

test('repeated submit clicks send one request while the first is running', async () => {
  let resolve;
  householdRequest.mockImplementation(async action => action === 'status' ? { connected: true, transfers: [] } : new Promise(done => { resolve = done; }));
  await act(async () => root.render(<TasksScreen who="alba"/>));
  await click(container.querySelector('[aria-label="Move Water plants to Household"]'));
  const submit = byText('Move task to Household', modal());
  await act(async () => { submit.click(); submit.click(); });
  expect(householdRequest.mock.calls.filter(([action]) => action === 'transfer')).toHaveLength(1);
  await act(async () => { resolve({ state: 'transferred', id: 'a' }); });
});

test('Google approvals are shown without a preselected consent choice', async () => {
  householdRequest.mockImplementation(async action => action === 'status' ? { connected: true, transfers: [] } : {
    state: 'approval', id: 'approval-id', approvals: [{ key: 'approval_choice', field: 'approval_choice', question: 'Allow task creation?', message: 'Water plants',
      options: [{ value: 'ALLOW_ONCE', label: 'Allow once' }, { value: 'DENY_ONCE', label: 'Do not allow' }] }],
  });
  await act(async () => root.render(<TasksScreen who="alba"/>));
  await click(container.querySelector('[aria-label="Move Water plants to Household"]'));
  await click(byText('Move task to Household', modal()));
  expect(modal().querySelectorAll('input[type=radio]:checked')).toHaveLength(0);
  expect(byText('Submit choice', modal()).disabled).toBe(true);
  await click([...modal().querySelectorAll('input[type=radio]')][1]);
  await click(byText('Submit choice', modal()));
  expect(householdRequest).toHaveBeenCalledWith('retry', { id: 'approval-id', choices: { approval_choice: 'DENY_ONCE' } });
  expect(container.querySelector('[aria-label="Complete Water plants"]')).not.toBeNull();
});

test('date-only and unscheduled prepopulation never invents a reminder time', () => {
  expect(draftFromTask(rows[1])).toEqual({ title: 'Take out bins', notes: '', scheduledDate: '', scheduledTime: '' });
  expect(draftFromTask({ ...rows[0], due_date: '2027-01-15' }).scheduledDate).toBe('2027-01-15');
});
