import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
jest.mock('./MealPlanner', () => ({ __esModule: true, default: ({ onDirtyChange }) => <section data-testid="planner">Meal planner content<button onClick={() => onDirtyChange(true)}>Edit recipe draft</button></section> }));
jest.mock('@supabase/supabase-js', () => ({ createClient: () => {
  const chain = new Proxy({}, { get: (_, key) => key === 'then' ? resolve => Promise.resolve({data: [], error: null}).then(resolve) : () => chain });
  return { from: () => chain, channel: () => chain, removeChannel: jest.fn() };
}}));
let container, root;
const sidebarButton = name => [...container.querySelectorAll('.app-sidebar button')].find(b => b.querySelector('span:last-child')?.textContent === name);
beforeEach(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem('hb_who', 'alba');
  window.history.replaceState({}, '', '/mental-load/#meal-planner');
  window.scrollTo = jest.fn(); window.matchMedia = () => ({matches: false});
  global.fetch = jest.fn().mockRejectedValue(new Error('Offline test'));
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); localStorage.clear(); jest.restoreAllMocks(); });
test('deep link renders inside the app sidebar and menu navigation keeps the same shell', async () => {
  await act(async () => root.render(<App/>));
  const sidebar = container.querySelector('.app-sidebar');
  expect(container.querySelector('[data-testid="planner"]')).not.toBeNull();
  expect(sidebarButton('Meal Planner')).toBeDefined();
  const legalLink = sidebar.querySelector('a');
  expect(legalLink.textContent).toBe('Privacy · Terms');
  expect(legalLink.href).toBe('https://mental-load.app/terms/');
  await act(async () => sidebarButton('Plan').click());
  expect(container.querySelector('.app-sidebar')).toBe(sidebar);
  expect(container.querySelector('[data-testid="planner"]')).toBeNull();
  expect(window.location.hash).toBe('');
  await act(async () => sidebarButton('Meal Planner').click());
  expect(container.querySelector('.app-sidebar')).toBe(sidebar);
  expect(container.querySelector('[data-testid="planner"]')).not.toBeNull();
  expect(window.location.hash).toBe('#meal-planner');
});
test('declining to discard a recipe draft keeps the planner open', async () => {
  jest.spyOn(window, 'confirm').mockReturnValue(false);
  await act(async () => root.render(<App/>));
  await act(async () => container.querySelector('[data-testid="planner"] button').click());
  await act(async () => sidebarButton('Plan').click());
  expect(window.confirm).toHaveBeenCalled();
  expect(container.querySelector('[data-testid="planner"]')).not.toBeNull();
  expect(window.location.hash).toBe('#meal-planner');
});

test('a Breakfasts deep link keeps the shared sidebar and returns to the planner menu', async () => {
  window.history.replaceState({}, '', '/mental-load/#meal-planner/breakfasts');
  await act(async () => root.render(<App/>));
  expect(container.querySelector('[data-testid="planner"]')).not.toBeNull();
  await act(async () => sidebarButton('Plan').click());
  expect(window.location.hash).toBe('');
  await act(async () => sidebarButton('Meal Planner').click());
  expect(window.location.hash).toBe('#meal-planner');
});

test('a saved Kitchen link opens Today in the normal app and keeps planner navigation available', async () => {
  window.history.replaceState({}, '', '/#kitchen');
  sessionStorage.setItem('gcal_kitchen_return', '1');
  await act(async () => root.render(<App />));
  expect(container.querySelector('.app-sidebar')).not.toBeNull();
  expect(container.querySelector('.kitchen-dashboard')).toBeNull();
  expect(sidebarButton('Kitchen')).toBeUndefined();
  expect(sidebarButton('Today')).toBeDefined();
  expect(window.location.hash).toBe('');
  expect(sessionStorage.getItem('gcal_kitchen_return')).toBeNull();
  await act(async () => sidebarButton('Meal Planner').click());
  expect(container.querySelector('[data-testid="planner"]')).not.toBeNull();
  expect(window.location.hash).toBe('#meal-planner');
});

test.each(['alba', 'josh'])('Today for %s keeps the meeting agenda without daily routines', async who => {
  window.history.replaceState({}, '', '/');
  localStorage.setItem('hb_who', who);
  localStorage.setItem('hb_meeting_date', new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Malta' }));
  global.fetch.mockResolvedValue({ json: async () => ({}) });

  await act(async () => root.render(<App />));
  const text = container.textContent;
  expect(text).toContain('Alba & Josh Weekly');
  expect(text).not.toMatch(/☀ Morning|◷ Post-work|☾ Evening|Morning Routine|Evening Shutdown|Nothing assigned yet/);
  expect(text).not.toContain('Get notified when Alba assigns you tasks');
  expect(text.includes('Connect Google Calendar')).toBe(who === 'alba');
});

test('Edit Lists retains weekly, monthly and planning sections without daily routines', async () => {
  await act(async () => root.render(<App />));
  await act(async () => sidebarButton('Edit Lists').click());

  expect(container.textContent).not.toMatch(/Morning Routine|Post-work Routine|After Dinner/);
  for (const section of ['History', 'Weekly Admin', 'Weekly Rooms', 'Monthly Tasks', 'Plan Events', 'Josh Meeting Agenda']) {
    expect(container.textContent).toContain(section);
  }
});
