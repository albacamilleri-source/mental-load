import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { TasksScreen } from './App';
import { draftFromTask, householdRequest } from './householdApi';

jest.mock('./MealPlanner', () => ({ __esModule: true, default: () => null }));
jest.mock('./householdApi', () => ({
  ...jest.requireActual('./householdApi'), householdRequest: jest.fn(),
  finishHouseholdConnection: async () => false, connectHousehold: jest.fn(), disconnectHousehold: jest.fn(),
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
afterEach(async () => { await act(async () => root.unmount()); container.remove(); jest.clearAllMocks(); });

test('individual transfer previews task fields and removes only verified successes without completion writes', async () => {
  await act(async () => root.render(<TasksScreen who="alba"/>));
  await click(container.querySelector('[aria-label="Move Water plants to Household"]'));
  expect(modal().querySelector('input').value).toBe('Water plants');
  expect(modal().querySelector('textarea').value).toBe('Kitchen');
  expect(modal().querySelector('input[type=date]').value).toBe('2027-01-15');
  expect(modal().querySelector('input[type=time]').value).toBe('');
  await click(byText('Move task to Household', modal()));
  expect(householdRequest).toHaveBeenCalledWith('transfer', { sourceId: 'one', draft: { title: 'Water plants', notes: 'Kitchen', scheduledDate: '2027-01-15', scheduledTime: '' } });
  expect(container.querySelector('[aria-label="Complete Water plants"]')).toBeNull();
  expect(container.querySelector('[aria-label="Complete Take out bins"]')).not.toBeNull();
  expect(writes).toEqual([]);
});

test('bulk transfers keep failed tasks active and show an independent recovery action', async () => {
  householdRequest.mockImplementation(async (action, data) => {
    if (action === 'status') return { connected: true, transfers: [] };
    return data.sourceId === 'one' ? { state: 'transferred', id: 'a' } : { state: 'uncertain', id: 'b', error: 'Connection interrupted' };
  });
  await act(async () => root.render(<TasksScreen who="alba"/>));
  await click(byText('Select tasks'));
  for (const checkbox of container.querySelectorAll('.household-select')) await click(checkbox);
  await click(byText('Move selected (2)'));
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
