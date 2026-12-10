import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
jest.mock('./MealPlanner', () => ({ __esModule: true, TodayAtGlance: () => <h2>Today’s meals</h2>, default: ({ onDirtyChange }) => <section data-testid="planner">Meal planner content<button onClick={() => onDirtyChange(true)}>Edit recipe draft</button></section> }));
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

test('Kitchen deep link shows the current week and remembers selected calendars', async () => {
  window.history.replaceState({}, '', '/#kitchen');
  localStorage.setItem('gcal_token', 'calendar-test-token');
  localStorage.setItem('gcal_expiry', String(Date.now() + 3600000));
  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(part => String(part).padStart(2, '0')).join('-');
  global.fetch = jest.fn(async url => ({
    ok: true,
    json: async () => ({
      items: url.includes('calendarList') ? [
        { id: 'school', summary: 'School', selected: true },
        { id: 'family', summary: 'Family', selected: true },
      ] : [
        { id: 'event', summary: url.includes('/school/') ? 'School concert' : 'Family lunch', start: { date } },
      ],
    }),
  }));
  const button = label => [...container.querySelectorAll('button')].find(item => item.textContent === label);

  await act(async () => root.render(<App />));
  expect(container.querySelector('.app-sidebar')).toBeNull();
  expect(container.textContent).toContain('Today’s meals');
  expect(container.textContent).toContain('School concert');
  expect(container.textContent).toContain('Family lunch');

  await act(async () => button('Week').click());
  expect(container.querySelectorAll('.kitchen-day')).toHaveLength(7);
  const familyCheckbox = container.querySelectorAll('.kitchen-calendar-picker input')[1];
  await act(async () => familyCheckbox.click());
  expect(container.textContent).not.toContain('Family lunch');
  expect(JSON.parse(localStorage.getItem('kitchen_calendar_selection'))).toEqual(['school']);

  await act(async () => button('Meal Planner').click());
  expect(window.location.hash).toBe('#meal-planner');
  expect(container.querySelector('[data-testid="planner"]')).not.toBeNull();
  await act(async () => sidebarButton('Kitchen').click());
  expect(window.location.hash).toBe('#kitchen');
  expect(container.textContent).toContain('School concert');
  expect(container.textContent).not.toContain('Family lunch');
});
