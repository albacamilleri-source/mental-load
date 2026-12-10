import { createPortal } from 'react-dom';
import './MealPlanner.css';
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import { parseTags, recipeKey, matchesCategory, mealValidation } from "./mealPlanning";
import { BREAKFAST_SLOTS, PLANNER_CONFIG } from './plannerConfig';
import { extractionErrorMessage } from "./extractionError";
import { chooseQueueDay, frontQueuePosition, nextQueuePosition, queueForDay, queueInsertionBeforeTail, recipeTagsFor } from "./mealQueue";
import { buildSmartGroceryRecipes, smartGroceryText } from './smartGrocery';
import { loadMealPlanTasks, mealTaskKey, MEAL_LIBRARY_SOURCES, sundayWeekRange } from './mealTasks';


const SUPABASE_URL = "https://qvibdnrfywisvfsqgqux.supabase.co";
const SUPABASE_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InF2aWJkbnJmeXdpc3Zmc3FncXV4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg4OTE5MTcsImV4cCI6MjA5NDQ2NzkxN30.qPNjcpQpHPV5_SVz3U-JC18CcZ6vxio9vImA3CKg5jk";
const sb = createClient(SUPABASE_URL, SUPABASE_ANON);
const LEFTOVERS_KEY = '__leftovers__';
const LEFTOVERS_RECIPE = { title: 'Leftovers', source_ref: 'Leftovers', ingredients: [], method: '', servings: null, recipe_key: LEFTOVERS_KEY };

const emptyMeal = (meal_number) => ({
  id: null,
  meal_number,
  title: "",
  source_ref: "",
  ingredients: null,
  method: "",
  servings: null,
  extracted_at: null,
  rating: null,
  notes: "",
  queue_item_id: null,
  is_override: false,
  override_type: null,
  scheduled_for: null,
  completed_at: null,
});

function queueMealPayload(item, week, day, scheduledFor = null) {
  return {
    week_of: week, meal_number: day, title: item.title.trim(), source_ref: item.source_ref.trim(),
    ingredients: item.ingredients, method: item.method || '', servings: item.servings ?? null, extracted_at: item.extracted_at, rating: item.rating, notes: item.notes || '',
    queue_item_id: item.id, is_override: false, override_type: null,
    ...(scheduledFor ? { scheduled_for: scheduledFor } : {}),
  };
}

function recipeDays(rows, recipe, dayField) {
  return [...new Set(rows.filter(row => !row.completed_at && sameRecipe(row, recipe)).map(row => row[dayField]).filter(Boolean))].sort((a, b) => a - b);
}

function normalizedSourceRef(value) {
  const source = String(value || '').trim();
  if (!source) return '';
  try {
    const url = new URL(source);
    if (!['http:', 'https:'].includes(url.protocol)) return source.toLowerCase().replace(/\s+/g, ' ');
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$)/i.test(key)) url.searchParams.delete(key);
    }
    url.hostname = url.hostname.toLowerCase();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString();
  } catch {
    return source.toLowerCase().replace(/\s+/g, ' ');
  }
}

function sameRecipe(left, right) {
  const leftSource = normalizedSourceRef(left?.source_ref);
  const rightSource = normalizedSourceRef(right?.source_ref);
  if (leftSource && rightSource) return leftSource === rightSource;
  const leftTitle = String(left?.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const rightTitle = String(right?.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return !!leftTitle && leftTitle === rightTitle;
}

function findStoredLibraryRecipe(records, recipe) {
  const key = recipeKey(recipe);
  return records.find(row => row.recipe_key === key) || records.find(row => sameRecipe(row, recipe));
}

function supportsNativeRecipeDrag() {
  return typeof window.matchMedia !== 'function' || !window.matchMedia('(pointer: coarse)').matches;
}

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function mondayForISOWeek(weekString) {
  const [yearStr, weekStr] = weekString.split("-W");
  const year = Number(yearStr), week = Number(weekStr);
  const jan4 = new Date(year, 0, 4);
  const jan4Day = jan4.getDay() || 7;
  const monday = new Date(year, 0, 4 - jan4Day + 1);
  monday.setDate(monday.getDate() + (week - 1) * 7);
  monday.setHours(0,0,0,0);
  return monday;
}

function shiftWeek(weekString, delta) {
  const d = mondayForISOWeek(weekString);
  d.setDate(d.getDate() + delta * 7);
  return isoWeek(d);
}

function formatWeekLabel(weekString) {
  const start = mondayForISOWeek(weekString);
  const end = new Date(start); end.setDate(end.getDate() + 6);
  const fmt = (d, withMonth = true) => d.toLocaleDateString("en-GB", withMonth ? { month:"short", day:"numeric" } : { day:"numeric" });
  const sameMonth = start.getMonth() === end.getMonth();
  return `Week of ${fmt(start)}–${sameMonth ? fmt(end,false) : fmt(end)}`;
}

function formatSundayWeekLabel(startValue) {
  const start = localDate(startValue);
  if (!start) return '';
  const end = new Date(start); end.setDate(end.getDate() + 6);
  const fmt = (date, withMonth = true) => date.toLocaleDateString('en-GB', withMonth ? { month: 'short', day: 'numeric' } : { day: 'numeric' });
  return `Week of ${fmt(start)}–${start.getMonth() === end.getMonth() ? fmt(end, false) : fmt(end)}`;
}

function localISODate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function localDate(value) {
  const [year, month, day] = String(value || '').split('-').map(Number);
  return year && month && day ? new Date(year, month - 1, day, 12) : null;
}

function addDays(value, amount) {
  const date = typeof value === 'string' ? localDate(value) : new Date(value);
  if (!date || Number.isNaN(date.getTime())) return '';
  date.setDate(date.getDate() + amount);
  return localISODate(date);
}

function dateForWeekDay(weekString, dayNumber) {
  return addDays(mondayForISOWeek(weekString), Number(dayNumber) - 1);
}

function dateForWeekdayName(weekString, dayName) {
  const dayNumber = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].indexOf(dayName) + 1;
  return dayNumber > 0 ? dateForWeekDay(weekString, dayNumber) : '';
}

function nextDateForWeekday(dayName, from = new Date()) {
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const target = weekdays.indexOf(dayName);
  if (target < 0) return '';
  const date = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 12);
  const distance = ((target - date.getDay() + 6) % 7) + 1;
  date.setDate(date.getDate() + distance);
  return localISODate(date);
}

function formatMealDate(value, options = {}) {
  const date = typeof value === 'string' ? localDate(value) : value;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...options });
}

function formatCompletedDate(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function normalizeName(name) {
  return String(name || "").toLowerCase().trim().replace(/\s+/g, " ").replace(/^(fresh|frozen|boneless|skinless)\s+/g, "");
}

function canonicalHint(name) {
  const n = normalizeName(name);
  if (/\b(chicken|poultry)\b/.test(n)) return "chicken";
  if (/\bscallions?\b|\bspring onions?\b/.test(n)) return "spring onion";
  if (/\bcoriander\b|\bcilantro\b/.test(n)) return "coriander";
  if (/\bgarlic cloves?\b/.test(n)) return "garlic";
  return n;
}

function buildMergeSuggestions(ingredients) {
  const names = [...new Set(ingredients.map(i => normalizeName(i.name)).filter(Boolean))];
  const groups = new Map();
  for (const n of names) {
    const hint = canonicalHint(n);
    if (!groups.has(hint)) groups.set(hint, []);
    groups.get(hint).push(n);
  }
  for (let i=0;i<names.length;i++) for (let j=i+1;j<names.length;j++) {
    const a=names[i], b=names[j];
    if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
      const key = a.length < b.length ? a : b;
      const arr = groups.get(key) || [];
      for (const n of [a,b]) if (!arr.includes(n)) arr.push(n);
      groups.set(key, arr);
    }
  }
  return [...groups.entries()].filter(([, variants]) => variants.length > 1).map(([canonical, variants], idx) => ({ id:`m${idx}`, canonical, variants, enabled:true }));
}

function convertQty(qty, unit) {
  if (qty == null || qty === '') return { qty:null, unit:String(unit||'').trim() };
  const q = Number(qty);
  if (!Number.isFinite(q)) return { qty:null, unit:String(unit||"").trim() };
  const u = String(unit||"").trim().toLowerCase();
  if (["kg","kilogram","kilograms"].includes(u)) return { qty:q*1000, unit:"g" };
  if (["g","gram","grams"].includes(u)) return { qty:q, unit:"g" };
  if (["l","litre","litres","liter","liters"].includes(u)) return { qty:q*1000, unit:"ml" };
  if (["ml","millilitre","millilitres","milliliter","milliliters"].includes(u)) return { qty:q, unit:"ml" };
  if (["tbsp","tablespoon","tablespoons"].includes(u)) return { qty:q, unit:"tbsp" };
  if (["tsp","teaspoon","teaspoons"].includes(u)) return { qty:q, unit:"tsp" };
  if (["item","items","","piece","pieces"].includes(u)) return { qty:q, unit:"item" };
  return { qty:q, unit:u };
}

function fmtNumber(n) {
  if (n == null) return "";
  const rounded = Math.round(n * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded).replace(/0+$/,'').replace(/\.$/,'');
}

function displayQty(qty, unit) {
  if (qty == null) return unit || "as needed";
  if (unit === "g" && qty >= 1000) return `${fmtNumber(qty/1000)} kg`;
  if (unit === "ml" && qty >= 1000) return `${fmtNumber(qty/1000)} L`;
  if (unit === "item") return `${fmtNumber(qty)}`;
  return `${fmtNumber(qty)} ${unit}`.trim();
}

function normalizeServings(value) {
  if (value === '' || value == null) return null;
  const servings = Number(value);
  return Number.isInteger(servings) && servings > 0 ? servings : null;
}

function aggregateIngredients(ingredients, suggestions) {
  const enabled = suggestions.filter(s => s.enabled);
  const alias = new Map();
  enabled.forEach(s => s.variants.forEach(v => alias.set(v, s.canonical)));
  const map = new Map();
  for (const ing of ingredients) {
    const raw = normalizeName(ing.name);
    const name = alias.get(raw) || raw;
    const { qty, unit } = convertQty(ing.qty, ing.unit);
    const key = `${name}|||${unit}`;
    if (!map.has(key)) map.set(key, { name, qty: qty == null ? null : 0, unit, textUnits: [] });
    const item = map.get(key);
    if (qty == null) item.textUnits.push(unit || "as needed"); else item.qty += qty;
  }
  const groupedByName = new Map();
  for (const item of map.values()) {
    if (!groupedByName.has(item.name)) groupedByName.set(item.name, []);
    groupedByName.get(item.name).push(item);
  }
  return [...groupedByName.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([name, parts]) => {
    const amounts = parts.map(p => p.qty == null ? [...new Set(p.textUnits)].join(" / ") : displayQty(p.qty,p.unit)).filter(Boolean);
    return `${name}, ${amounts.join(" + ")}`;
  });
}

function ExtractionModal({ meal, onClose, onSaved, category, tags, weeklyMealsTable }) {
  const [tab, setTab] = useState("photo");
  const [file, setFile] = useState(null);
  const [url, setUrl] = useState(meal.source_ref?.startsWith("http") ? meal.source_ref : "");
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [ingredients, setIngredients] = useState(Array.isArray(meal.ingredients) ? meal.ingredients : null);
  const [servings, setServings] = useState(meal.servings ?? '');
  const [rawJson, setRawJson] = useState(Array.isArray(meal.ingredients) ? JSON.stringify(meal.ingredients, null, 2) : "");

  useEffect(() => { if (ingredients) setRawJson(JSON.stringify(ingredients,null,2)); }, [ingredients]);

  async function extract() {
    setError(""); setLoading(true);
    try {
      let body;
      if (tab === "photo") {
        if (!file) throw new Error("Choose a recipe photo first.");
        const dataUrl = await new Promise((resolve,reject)=>{ const r=new FileReader(); r.onload=()=>resolve(r.result); r.onerror=reject; r.readAsDataURL(file); });
        body = { mode:"photo", dataUrl };
      } else if (tab === "url") {
        if (!url.trim()) throw new Error("Paste a recipe URL first.");
        body = { mode:"url", url:url.trim() };
      } else {
        if (!text.trim()) throw new Error("Paste recipe text first.");
        body = { mode:"text", text:text.trim() };
      }
      const { data, error: fnError } = await sb.functions.invoke("meal-ingredients", { body });
      if (fnError) throw new Error(await extractionErrorMessage(fnError));
      if (data?.error) throw new Error(data.error);
      if (!Array.isArray(data?.ingredients)) throw new Error("The AI returned an unexpected response.");
      setIngredients(data.ingredients);
      if (normalizeServings(data.servings)) setServings(normalizeServings(data.servings));
    } catch (e) {
      const msg = e?.message || String(e);
      setError(msg);
    } finally { setLoading(false); }
  }

  function updateRow(idx, field, value) {
    setIngredients(prev => prev.map((x,i)=>i===idx ? { ...x, [field]: field === "qty" ? (value === "" ? null : Number(value)) : value } : x));
  }
  function syncRaw() {
    try {
      const parsed = JSON.parse(rawJson);
      if (!Array.isArray(parsed)) throw new Error();
      setIngredients(parsed.map(x=>({ name:String(x.name||""), qty:x.qty==null?null:Number(x.qty), unit:String(x.unit||"") })));
      setError("");
    } catch { setError("That JSON isn't a valid ingredient array yet."); }
  }
  async function save() {
    setError("");
    const validation = mealValidation(meal, tags, category);
    if (validation) { setError(validation); return; }
    if (!meal.title.trim() || !meal.source_ref.trim()) { setError("Add the meal title and source before saving ingredients."); return; }
    if (!Array.isArray(ingredients) || !ingredients.length) { setError("There are no ingredients to save."); return; }
    const clean = ingredients.map(x=>({ name:String(x.name||"").trim(), qty:x.qty==null?null:Number(x.qty), unit:String(x.unit||"").trim() })).filter(x=>x.name);
    const payload = {
      week_of: meal.week_of,
      meal_number: meal.meal_number,
      title: meal.title.trim(),
      source_ref: meal.source_ref.trim(),
      ingredients: clean,
      servings: normalizeServings(servings),
      extracted_at: new Date().toISOString(),
    };
    const { data, error: dbError } = await sb.from(weeklyMealsTable).upsert(payload, { onConflict:"week_of,meal_number" }).select().single();
    if (dbError) { setError(dbError.message); return; }
    onSaved(data); onClose();
  }

  return <div className="modalBack" onMouseDown={e=>{if(e.target===e.currentTarget)onClose()}}>
    <div className="modal">
      <div className="modalHead"><div><h3 className="sectionTitle" style={{fontSize:22}}>Load ingredients</h3><div className="small">Day {meal.meal_number}: {meal.title || "Untitled"}</div></div><button className="iconBtn" aria-label="Close ingredients" onClick={onClose}>×</button></div>
      <div className="tabs">
        {[["photo","Photo"],["url","URL"],["text","Text"]].map(([id,label])=><button key={id} className={`tab ${tab===id?"active":""}`} onClick={()=>{setTab(id);setError("")}}>{label}</button>)}
      </div>
      {!ingredients && <>
        {tab === "photo" && <label className="upload">{file ? `✓ ${file.name}` : "Tap to choose or take a photo of the recipe page"}<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" capture="environment" onChange={e=>setFile(e.target.files?.[0]||null)} /></label>}
        {tab === "url" && <><input className="input" value={url} onChange={e=>setUrl(e.target.value)} placeholder="https://..."/><div className="hint">The backend fetches the page server-side, so browser CORS usually won't matter. Paywalled/private Raindrop pages may still fail.</div></>}
        {tab === "text" && <textarea className="textarea" value={text} onChange={e=>setText(e.target.value)} placeholder="Paste the recipe or ingredient list here…"/>}
        {error && <div className="status error" style={{marginLeft:0}}>{error}</div>}
        <div className="actions"><button className="btn secondary" onClick={onClose}>Cancel</button><button className="btn" onClick={extract} disabled={loading}>{loading&&<span className="spinner"/>}{loading?"Extracting…":"Extract ingredients"}</button></div>
      </>}
      {ingredients && <>
        <label className="tagField">Servings needed<input className="input" type="number" min="1" step="1" aria-label="Servings needed for scheduled meal" value={servings} onChange={e=>setServings(e.target.value)} placeholder="Not specified"/></label>
        <div className="reviewTable">
          {ingredients.map((ing,idx)=><div className="ingredientRow" key={idx}>
            <input className="input" value={ing.name} onChange={e=>updateRow(idx,"name",e.target.value)} placeholder="ingredient"/>
            <input className="input" type="number" step="any" value={ing.qty ?? ""} onChange={e=>updateRow(idx,"qty",e.target.value)} placeholder="qty"/>
            <input className="input" value={ing.unit} onChange={e=>updateRow(idx,"unit",e.target.value)} placeholder="unit"/>
            <button className="dangerBtn" onClick={()=>setIngredients(prev=>prev.filter((_,i)=>i!==idx))}>×</button>
          </div>)}
          <button className="btn ghost" onClick={()=>setIngredients(prev=>[...prev,{name:"",qty:null,unit:""}])}>+ Add ingredient</button>
        </div>
        <details className="jsonBox"><summary>Advanced: edit raw JSON</summary><textarea className="textarea jsonText" value={rawJson} onChange={e=>setRawJson(e.target.value)} onBlur={syncRaw}/></details>
        {error && <div className="status error" style={{marginLeft:0}}>{error}</div>}
        <div className="actions"><button className="btn secondary" onClick={()=>{setIngredients(null);setError("")}}>Start over</button><button className="btn" onClick={save}>Save ingredients</button></div>
      </>}
    </div>
  </div>;
}
function CategoryEditor({ categories, onSave, busy, dayNames }) {
  const [draft, setDraft] = useState(() => categories.map(c => ({ ...c, tagsText: c.accepted_tags.join(', ') })));
  const [error, setError] = useState('');
  async function submit(e) {
    e.preventDefault();
    const next = draft.map(({ tagsText, ...c }) => ({ ...c, name: c.name.trim(), accepted_tags: parseTags(tagsText) }));
    const message = await onSave(next);
    setError(message || '');
  }
  return <form onSubmit={submit}>
    <p className="categoryIntro">Name any day and add its required recipe tags, separated by commas. A recipe must match at least one accepted tag. Leave tags empty to allow any recipe. {dayNames ? 'These categories stay in place as the queue rotates.' : 'These categories repeat every week.'}</p>
    <div className="categoryGrid">{draft.map((c, i) => <div className="categoryCard" key={c.day_number}>
      <h3>{dayNames?.[c.day_number - 1] || `Day ${c.day_number}`}</h3>
      <label className="tagField">Category name<input className="input" aria-label={`Day ${c.day_number} category name`} value={c.name} disabled={busy} placeholder="e.g. Soup Sunday" onChange={e => setDraft(prev => prev.map((x, j) => i === j ? { ...x, name: e.target.value } : x))}/></label>
      <label className="tagField">Accepted tags (any one)<input className="input" aria-label={`Day ${c.day_number} accepted tags`} value={c.tagsText} disabled={busy} placeholder="e.g. instant pot, slow cooker" onChange={e => setDraft(prev => prev.map((x, j) => i === j ? { ...x, tagsText: e.target.value } : x))}/></label>
    </div>)}</div>
    {error && <div className="saveError" role="alert">{error}</div>}
    <div className="actions"><button className="btn" disabled={busy}>Save day categories</button></div>
  </form>;
}

function SideOptionsEditor({ options, onSave, busy }) {
  const [draft, setDraft] = useState(() => options.map(option => ({ ...option, side_type: option.side_type || 'optional' })));
  const [error, setError] = useState('');
  function addSide() {
    const id = globalThis.crypto?.randomUUID?.() || `side-${Date.now()}-${draft.length}`;
    setDraft(current => [...current, { id, name: '', side_type: 'optional', sort_order: current.length + 1 }]);
  }
  async function submit(event) {
    event.preventDefault();
    const next = draft.map((option, index) => ({ ...option, name: option.name.trim(), sort_order: index + 1 })).filter(option => option.name);
    if (new Set(next.map(option => option.name.toLowerCase())).size !== next.length) { setError('Each side needs a different name.'); return; }
    setError(await onSave(next) || '');
  }
  return <form onSubmit={submit}>
    <p className="categoryIntro">Choose whether each item belongs in the Fruit, Savory, or Optional dropdown.</p>
    <div className="sideOptionList">{draft.map((option, index) => <div className="sideOptionRow" key={option.id}>
      <input className="input" aria-label={`Side option ${index + 1}`} value={option.name} disabled={busy} placeholder="e.g. cucumber sticks" onChange={event => setDraft(current => current.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))}/>
      <select className="input" aria-label={`Side option ${index + 1} type`} value={option.side_type || 'optional'} disabled={busy} onChange={event => setDraft(current => current.map((item, itemIndex) => itemIndex === index ? { ...item, side_type: event.target.value } : item))}>
        <option value="fruit">Fruit</option><option value="savory">Savory</option><option value="optional">Optional</option>
      </select>
      <button type="button" className="dangerBtn" aria-label={`Remove side option ${index + 1}`} disabled={busy} onClick={() => setDraft(current => current.filter((_, itemIndex) => itemIndex !== index))}>×</button>
    </div>)}</div>
    <button type="button" className="btn ghost" disabled={busy} onClick={addSide}>+ Add side</button>
    {error && <div className="saveError" role="alert">{error}</div>}
    <div className="actions"><button className="btn" disabled={busy}>Save side choices</button></div>
  </form>;
}

const SIDE_SLOT_TYPES = {
  side_one_id: 'fruit',
  side_two_id: 'savory',
  side_three_id: 'optional',
};

function validDaySides(row, options) {
  const optionTypes = new Map(options.map(option => [String(option.id), option.side_type || 'optional']));
  const next = { ...(row.week_of ? { week_of: row.week_of } : {}), day_number: Number(row.day_number) };
  Object.entries(SIDE_SLOT_TYPES).forEach(([field, expectedType]) => {
    const optionId = row[field];
    next[field] = optionId && optionTypes.get(String(optionId)) === expectedType ? optionId : null;
  });
  return next;
}

function daySidesChanged(previous, next) {
  return Object.keys(SIDE_SLOT_TYPES).some(field => (previous?.[field] || null) !== next[field]);
}

function RecipeImporter({ categories = [], onImport, onManual, busy, dayNames, autoQueue = false, libraryOnly = false }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  async function importTo(destination) {
    setError('');
    const message = await onImport(url.trim(), destination);
    if (message) setError(message); else setUrl('');
  }
  return <form className="importForm" onSubmit={e => { e.preventDefault(); importTo(libraryOnly ? 'library' : 'queue'); }}>
    <div className="rowBetween"><div><h2 className="sectionTitle">Add a recipe</h2><div className="small">Paste a recipe URL to extract its details, or enter a recipe yourself.</div></div><button type="button" className="btn ghost" disabled={busy} onClick={onManual}>Add manually</button></div>
    <div className="importRow"><input className="input" aria-label="Recipe URL to import" type="url" value={url} disabled={busy} required placeholder="https://…" onChange={e => setUrl(e.target.value)}/><div className="importActions">{!autoQueue && !libraryOnly && <button type="button" className="btn secondary" disabled={busy || !url.trim()} onClick={() => importTo('library')}>{busy ? 'Importing…' : 'Save to library'}</button>}<button className="btn" disabled={busy || !url.trim()}>{busy ? 'Importing…' : libraryOnly ? 'Import recipe' : autoQueue ? 'Import recipe' : 'Import & queue'}</button></div></div>
    {error && <div className="saveError" role="alert">{error}</div>}
    {!autoQueue && !libraryOnly && <div className="hint">Queue choices follow your day categories: {categories.filter(c => c.accepted_tags?.length).map(c => `${dayNames?.[c.day_number - 1] || `Day ${c.day_number}`} · ${c.name || c.accepted_tags.join(' or ')}`).join('; ') || 'all days currently accept any recipe'}.</div>}
  </form>;
}

function ManualRecipeModal({ busy, onClose, onSave, autoQueue = false, libraryOnly = false }) {
  const [title, setTitle] = useState('');
  const [source, setSource] = useState('');
  const [ingredientsText, setIngredientsText] = useState('');
  const [method, setMethod] = useState('');
  const [servings, setServings] = useState('');
  const [tagsText, setTagsText] = useState('');
  const [requiresPrep, setRequiresPrep] = useState(false);
  const [error, setError] = useState('');
  async function save(destination) {
    setError('');
    const ingredients = ingredientsText.split('\n').map(line => line.trim()).filter(Boolean).map(name => ({ name, qty: null, unit: '' }));
    if (!title.trim()) { setError('Add a recipe title.'); return; }
    if (!source.trim()) { setError('Add a recipe URL or source.'); return; }
    if (!ingredients.length) { setError('Add at least one ingredient.'); return; }
    if (servings !== '' && !normalizeServings(servings)) { setError('Servings must be a positive whole number.'); return; }
    const message = await onSave({ title: title.trim(), source_ref: source.trim(), ingredients, method: method.trim(), servings: normalizeServings(servings), tags: parseTags(tagsText), requires_prep: requiresPrep }, destination);
    if (message) setError(message);
  }
  return <div className="modalBack" role="dialog" aria-modal="true" aria-label="Add a recipe manually" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}><div className="modal recipeDetailsModal">
    <div className="modalHead"><div><h2 className="sectionTitle">Add a recipe</h2><div className="small">Enter recipe details manually</div></div><button type="button" className="iconBtn" aria-label="Close manual recipe" disabled={busy} onClick={onClose}>×</button></div>
    <label className="tagField">Recipe title<input className="input" aria-label="Manual recipe title" value={title} disabled={busy} onChange={event => setTitle(event.target.value)} placeholder="Recipe name"/></label>
    <label className="tagField">Recipe URL or source<input className="input" aria-label="Manual recipe URL or source" value={source} disabled={busy} onChange={event => setSource(event.target.value)} placeholder="Recipe URL, cookbook and page, or note"/></label>
    <label className="tagField">Recipe tags<input className="input" aria-label="Manual recipe tags" value={tagsText} disabled={busy} onChange={event => setTagsText(event.target.value)} placeholder="e.g. soup, vegetarian"/></label>
    <label className="tagField">Servings yielded<input className="input" type="number" min="1" step="1" aria-label="Manual recipe servings" value={servings} disabled={busy} onChange={event => setServings(event.target.value)} placeholder="Not specified"/></label>
    <label className="prepTick recipeRequiresPrep"><input type="checkbox" checked={requiresPrep} disabled={busy} onChange={event => setRequiresPrep(event.target.checked)}/><span>Requires advance prep</span></label>
    <label className="tagField recipeMethod">Ingredients<textarea className="input" aria-label="Manual recipe ingredients" value={ingredientsText} disabled={busy} onChange={event => setIngredientsText(event.target.value)} rows="8" placeholder={'Enter one ingredient per line\ne.g. 2 carrots\n1 tbsp olive oil'}/></label>
    <label className="tagField recipeMethod">Method<textarea className="input" aria-label="Manual recipe method" value={method} disabled={busy} onChange={event => setMethod(event.target.value)} rows="10" placeholder="Type or paste the cooking method here…"/></label>
    {error && <div className="saveError" role="alert">{error}</div>}
    <div className="actions"><button type="button" className="btn secondary" disabled={busy} onClick={onClose}>Cancel</button>{!autoQueue && !libraryOnly && <button type="button" className="btn secondary" disabled={busy} onClick={() => save('library')}>{busy ? 'Saving…' : 'Save to library'}</button>}<button type="button" className="btn" disabled={busy} onClick={() => save(libraryOnly ? 'library' : 'queue')}>{busy ? 'Saving…' : libraryOnly || autoQueue ? 'Save recipe' : 'Save & queue'}</button></div>
  </div></div>;
}

function QueueRecipe({ item, index, count, tags, categories, busy, onTagsSaved, onMove, onBump, dayNames, current }) {
  const [draft, setDraft] = useState(tags.join(', '));
  const [error, setError] = useState('');
  useEffect(() => setDraft(tags.join(', ')), [tags]);
  const changed = JSON.stringify(parseTags(draft)) !== JSON.stringify(parseTags(tags));
  return <div className="queueRecipe">
    <div className="queuePosition">{index + 1}</div>
    <div className="queueRecipeBody"><h4>{item.title}{current ? ' · Current' : ''}</h4><div className="small">{item.source_ref}</div>
      <label className="tagField">Recipe tags<input className="input" aria-label={`Queue tags for ${item.title}`} value={draft} disabled={busy} onChange={e => setDraft(e.target.value)}/></label>
      <div className="queueActions">
        <button className="btn ghost" disabled={busy || !changed} onClick={async () => setError(await onTagsSaved(item, parseTags(draft)) || '')}>Save tags</button>
        <label className="queueAssign">Assign to<select className="input" aria-label={`Queue day for ${item.title}`} value={item.day_number} disabled={busy || changed || current} onChange={e => onMove(item.id, Number(e.target.value))}>{categories.map(c => <option key={c.day_number} value={c.day_number} disabled={c.day_number !== item.day_number && !matchesCategory(tags, c)}>{dayNames?.[c.day_number - 1] || `Day ${c.day_number}`}{c.name ? ` · ${c.name}` : ''}</option>)}</select></label>
        <button className="iconQueueBtn" aria-label={`Move ${item.title} earlier`} disabled={busy || changed || current || index === 0} onClick={() => onBump(item.id, -1)}>↑</button>
        <button className="iconQueueBtn" aria-label={`Move ${item.title} later`} disabled={busy || changed || current || index === count - 1} onClick={() => onBump(item.id, 1)}>↓</button>
      </div>
      {error && <div className="saveError" role="alert">{error}</div>}
    </div>
  </div>;
}

function QueueManager({ queue, categories, tagMap, busy, onClose, onTagsSaved, onMove, onBump, dayNames, meals, rotating, mealLabel = 'meal' }) {
  const currentIds = new Set(meals.map(meal => meal.queue_item_id).filter(Boolean));
  return <div className="modalBack" role="dialog" aria-modal="true" aria-label="Manage recipe queues"><div className="modal queueModal">
    <div className="modalHead"><div><h2 className="sectionTitle">Recipe queues</h2><div className="small">{rotating ? `The current ${mealLabel} stays scheduled until you mark it made. It then moves to the back and the first waiting recipe takes its place.` : 'The first recipe in each queue fills that day. Reorder recipes or move them to another day.'}</div></div><button className="iconBtn" aria-label="Close recipe queues" onClick={onClose}>×</button></div>
    <div className="queueColumns">{categories.map(category => { const rows = queueForDay(queue, category.day_number); return <section className="queueDay" key={category.day_number}>
      <h3>{dayNames?.[category.day_number - 1] || `Day ${category.day_number}`}{category.name ? ` · ${category.name}` : ''}</h3><div className="small">{category.accepted_tags?.length ? `Accepts ${category.accepted_tags.join(' or ')}` : 'No required tag'}</div>
      {rows.length ? rows.map((item, index) => <QueueRecipe key={item.id} item={item} index={index} count={rows.length} tags={recipeTagsFor(item, tagMap)} categories={categories} busy={busy} onTagsSaved={onTagsSaved} onMove={onMove} onBump={onBump} dayNames={dayNames} current={rotating && currentIds.has(item.id)}/>) : <div className="empty queueEmpty">Queue empty</div>}
    </section>; })}</div>
  </div></div>;
}

function SwitchMealModal({ day, library, busy, onClose, onSave, rotating = false }) {
  const [libraryKey, setLibraryKey] = useState('');
  const [error, setError] = useState('');
  async function submit(e) {
    e.preventDefault();
    const recipe = library.find(row => row.switch_key === libraryKey);
    if (!recipe) { setError('Choose a recipe first.'); return; }
    const message = await onSave(recipe, `library:${recipe.library_key}`, recipe.switch_tags || []);
    if (message) setError(message); else onClose();
  }
  async function useLeftovers() {
    const message = await onSave(LEFTOVERS_RECIPE, 'leftovers', []);
    if (message) setError(message); else onClose();
  }
  return <div className="modalBack" role="dialog" aria-modal="true" aria-label={`Switch Day ${day}`}><form className="modal switchModal" onSubmit={submit}>
    <div className="modalHead"><div><h2 className="sectionTitle">Switch Day {day}</h2><div className="small">Choose from any recipe library. The queued recipe stays first in line until this temporary meal is {rotating ? 'marked made' : 'cooked'}.</div></div><button type="button" className="iconBtn" aria-label="Close switch meal" onClick={onClose}>×</button></div>
    <label className="tagField">Recipe<select className="input" aria-label="Library recipe for switch" value={libraryKey} onChange={e => setLibraryKey(e.target.value)}><option value="">Choose a recipe…</option>{MEAL_LIBRARY_SOURCES.map(source => { const rows = library.filter(row => row.library_key === source.key); return rows.length ? <optgroup key={source.key} label={source.label}>{rows.map(row => <option key={row.switch_key} value={row.switch_key}>{row.title}</option>)}</optgroup> : null; })}</select></label>
    {error && <div className="saveError" role="alert">{error}</div>}
    <div className="actions"><button type="button" className="btn secondary" onClick={onClose}>Cancel</button><button type="button" className="btn secondary" disabled={busy} onClick={useLeftovers}>Use leftovers</button><button className="btn" disabled={busy || !libraryKey}>Switch meal</button></div>
  </form></div>;
}

function RecipeDetailsModal({ recipe, tags, scheduledDays, queuedDays, busy, cookedBusy, prepBusy = false, onTagsSaved, onToggleCooked, onTogglePrep, onClose, onSave, showCookedStatus = true, showPrepStatus = false, statusMode = 'cooked', readOnly = false }) {
  const [title, setTitle] = useState(recipe.title || '');
  const [source, setSource] = useState(recipe.source_ref || '');
  const [method, setMethod] = useState(recipe.method || '');
  const [servings, setServings] = useState(recipe.servings ?? '');
  const [ingredients, setIngredients] = useState(() => Array.isArray(recipe.ingredients) ? recipe.ingredients.map(ingredient => ({ ...ingredient })) : []);
  const [tagsText, setTagsText] = useState(tags.join(', '));
  const [tagSaveState, setTagSaveState] = useState('idle');
  const [error, setError] = useState('');
  const onTagsSavedRef = useRef(onTagsSaved);
  const recipeRef = useRef(recipe);
  useEffect(() => { onTagsSavedRef.current = onTagsSaved; }, [onTagsSaved]);
  useEffect(() => { recipeRef.current = recipe; }, [recipe]);
  useEffect(() => setTagsText(tags.join(', ')), [tags]);
  const tagsChanged = !readOnly && JSON.stringify(parseTags(tagsText)) !== JSON.stringify(parseTags(tags));
  useEffect(() => {
    if (!tagsChanged) {
      setTagSaveState(current => current === 'pending' ? 'idle' : current);
      return;
    }
    setTagSaveState('pending'); setError('');
    const timer = window.setTimeout(async () => {
      setTagSaveState('saving');
      const message = await onTagsSavedRef.current(recipeRef.current, parseTags(tagsText), { quiet: true });
      if (message) { setError(message); setTagSaveState('error'); }
      else setTagSaveState('saved');
    }, 650);
    return () => window.clearTimeout(timer);
  }, [tagsText, tagsChanged]);
  useEffect(() => {
    if (tagSaveState !== 'saved') return;
    const timer = window.setTimeout(() => setTagSaveState('idle'), 1600);
    return () => window.clearTimeout(timer);
  }, [tagSaveState]);
  const tagsSaving = (tagsChanged && tagSaveState !== 'error') || tagSaveState === 'saving';
  const changed = title.trim() !== String(recipe.title || '').trim() || source.trim() !== String(recipe.source_ref || '').trim() || method !== (recipe.method || '') || normalizeServings(servings) !== (recipe.servings ?? null) || JSON.stringify(ingredients) !== JSON.stringify(recipe.ingredients || []);
  function updateIngredient(index, field, value) {
    setIngredients(current => current.map((ingredient, ingredientIndex) => ingredientIndex === index
      ? { ...ingredient, [field]: field === 'qty' ? (value === '' ? null : Number(value)) : value }
      : ingredient));
  }
  async function submit(event) {
    event.preventDefault(); setError('');
    if (tagsChanged || tagSaveState === 'saving') { setError('Wait for recipe tags to save before saving other changes.'); return; }
    if (!title.trim()) { setError('Add a recipe title.'); return; }
    if (!source.trim()) { setError('Add a recipe URL or source.'); return; }
    if (servings !== '' && !normalizeServings(servings)) { setError('Servings must be a positive whole number.'); return; }
    const cleanIngredients = ingredients
      .map(ingredient => ({ name: String(ingredient.name || '').trim(), qty: ingredient.qty == null ? null : Number(ingredient.qty), unit: String(ingredient.unit || '').trim() }))
      .filter(ingredient => ingredient.name);
    const message = await onSave(recipe, { title: title.trim(), source_ref: source.trim(), method, servings: normalizeServings(servings), ingredients: cleanIngredients });
    if (message) setError(message);
  }
  return <div className="modalBack" role="dialog" aria-modal="true" aria-label={`Recipe details for ${recipe.title}`} onMouseDown={event => { if (event.target === event.currentTarget && !busy && !tagsSaving) onClose(); }}><form className="modal recipeDetailsModal" onSubmit={submit}>
    <div className="modalHead"><div><h2 className="sectionTitle">{recipe.title}</h2><div className="small">Recipe details</div></div><button type="button" className="iconBtn" aria-label="Close recipe details" disabled={busy || tagsSaving} onClick={onClose}>×</button></div>
    <div className="recipeDetailStatuses">{recipe.servings && <span className="recipeStatus">Yields {recipe.servings} servings</span>}{showCookedStatus && <button type="button" className={`recipeStatus statusButton ${recipe.has_been_cooked ? 'isCooked' : ''}`} disabled={busy || cookedBusy} aria-label={`${recipe.has_been_cooked ? `Mark as not ${statusMode === 'tried' ? 'tried' : 'cooked yet'}` : `Mark as ${statusMode === 'tried' ? 'tried' : 'cooked'}`}: ${recipe.title}`} onClick={async () => { const message = await onToggleCooked(recipe); if (message) setError(message); else setError(''); }}>{cookedBusy ? 'Updating…' : recipe.has_been_cooked ? statusMode === 'tried' ? '✓ Tried' : '✓ Cooked' : statusMode === 'tried' ? 'Not tried yet' : 'Not cooked yet'}</button>}{showPrepStatus && <button type="button" className={`recipeStatus statusButton ${recipe.requires_prep ? 'isPrep' : ''}`} disabled={busy || prepBusy} aria-label={`${recipe.requires_prep ? 'Remove requires prep from' : 'Mark as requires prep'}: ${recipe.title}`} onClick={async () => { const message = await onTogglePrep(recipe); if (message) setError(message); else setError(''); }}>{prepBusy ? 'Updating…' : recipe.requires_prep ? '✓ Requires prep' : 'Mark as requires prep'}</button>}{scheduledDays.length > 0 && <span className="recipeStatus isScheduled">Scheduled · {scheduledDays.length === 1 ? 'Day' : 'Days'} {scheduledDays.join(', ')}</span>}{queuedDays.length > 0 && <span className="recipeStatus isQueued">Queued · {queuedDays.length === 1 ? 'Day' : 'Days'} {queuedDays.join(', ')}</span>}</div>
    <label className="tagField">Recipe title<input className="input" aria-label={`Title for ${recipe.title}`} value={title} disabled={busy || readOnly} onChange={event => setTitle(event.target.value)} placeholder="Recipe name"/></label>
    {(!readOnly || tags.length > 0) && <label className="tagField recipeDetailTags">Recipe tags<input className="input" aria-label={`Tags for ${recipe.title} in details`} value={tagsText} disabled={busy || readOnly || tagSaveState === 'saving'} onChange={event => setTagsText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} placeholder="e.g. soup, vegetarian"/></label>}
    {tagSaveState !== 'idle' && <div className={`tagSaveState ${tagSaveState}`} role="status">{tagSaveState === 'pending' ? 'Saving soon…' : tagSaveState === 'saving' ? 'Saving…' : tagSaveState === 'saved' ? '✓ Tags saved' : 'Tag save failed'}</div>}
    <label className="tagField">Recipe URL or source<input className="input" aria-label={`URL or source for ${recipe.title}`} value={source} disabled={busy || readOnly} onChange={event => setSource(event.target.value)} placeholder="Recipe URL, cookbook and page, or note"/></label>
    <label className="tagField">Recipe yield<input className="input" type="number" min="1" step="1" aria-label={`Recipe yield for ${recipe.title}`} value={servings} disabled={busy || readOnly} onChange={event => setServings(event.target.value)} placeholder="Not specified"/></label>
    <div className="recipeDetailSection"><h3>Ingredients</h3><div className="reviewTable recipeIngredientEditor">
      {ingredients.map((ingredient, index) => <div className="ingredientRow" key={index}>
        <input className="input" aria-label={`Ingredient ${index + 1} name for ${recipe.title}`} value={ingredient.name || ''} disabled={busy || readOnly} onChange={event => updateIngredient(index, 'name', event.target.value)} placeholder="Ingredient"/>
        <input className="input" type="number" step="any" aria-label={`Ingredient ${index + 1} quantity for ${recipe.title}`} value={ingredient.qty ?? ''} disabled={busy || readOnly} onChange={event => updateIngredient(index, 'qty', event.target.value)} placeholder="Qty"/>
        <input className="input" aria-label={`Ingredient ${index + 1} unit for ${recipe.title}`} value={ingredient.unit || ''} disabled={busy || readOnly} onChange={event => updateIngredient(index, 'unit', event.target.value)} placeholder="Unit"/>
        {!readOnly && <button type="button" className="dangerBtn" aria-label={`Delete ingredient ${index + 1} from ${recipe.title}`} disabled={busy} onClick={() => setIngredients(current => current.filter((_, ingredientIndex) => ingredientIndex !== index))}>×</button>}
      </div>)}
      {!readOnly && <button type="button" className="btn ghost" disabled={busy} onClick={() => setIngredients(current => [...current, { name: '', qty: null, unit: '' }])}>+ Add ingredient</button>}
    </div></div>
    <label className="tagField recipeMethod">Method<textarea className="input" aria-label={`Method for ${recipe.title}`} value={method} disabled={busy || readOnly} onChange={event => setMethod(event.target.value)} rows="10" placeholder="Type or paste the cooking method here…"/></label>
    {error && <div className="saveError" role="alert">{error}</div>}
    <div className="actions"><button type="button" className="btn secondary" disabled={busy || tagsSaving} onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>{!readOnly && <button className="btn" disabled={busy || tagsChanged || tagSaveState === 'saving' || !changed}>{busy ? 'Saving…' : 'Save changes'}</button>}</div>
  </form></div>;
}

function RecipeCard({ meal, tags, scheduledDays = [], queuedDays = [], onTagsSaved, onToggleCooked, cookedBusy, onTogglePrep, prepBusy = false, onOpenDetails, onUse, onQueue, onDelete, busy, draggable = false, onDragStart, onDragEnd, showCookedStatus = true, showPrepStatus = false, statusMode = 'cooked' }) {
  const [draft, setDraft] = useState(tags.join(', '));
  const [error, setError] = useState('');
  const [using, setUsing] = useState(false);
  const [saveState, setSaveState] = useState('idle');
  const onTagsSavedRef = useRef(onTagsSaved);
  const mealRef = useRef(meal);
  useEffect(() => { onTagsSavedRef.current = onTagsSaved; }, [onTagsSaved]);
  useEffect(() => { mealRef.current = meal; }, [meal]);
  useEffect(() => setDraft(tags.join(', ')), [tags]);
  const draftTags = parseTags(draft);
  const changed = JSON.stringify(draftTags) !== JSON.stringify(parseTags(tags));
  useEffect(() => {
    if (!changed) {
      setSaveState(current => current === 'pending' ? 'idle' : current);
      return;
    }
    setSaveState('pending'); setError('');
    const timer = window.setTimeout(async () => {
      setSaveState('saving');
      const message = await onTagsSavedRef.current(mealRef.current, parseTags(draft), { quiet: true });
      if (message) { setError(message); setSaveState('error'); }
      else setSaveState('saved');
    }, 650);
    return () => window.clearTimeout(timer);
  }, [draft, changed]);
  useEffect(() => {
    if (saveState !== 'saved') return;
    const timer = window.setTimeout(() => setSaveState('idle'), 1600);
    return () => window.clearTimeout(timer);
  }, [saveState]);
  const tagsSaving = changed || saveState === 'saving';
  const canDrag = draggable && supportsNativeRecipeDrag();
  return <div className={`recipeCard${canDrag ? ' draggableRecipe' : ''}`} draggable={canDrag && !busy && !changed} onDragStart={e => canDrag && onDragStart?.(e, meal)} onDragEnd={onDragEnd}>
    <div className="recipeCardHead"><div><h4>{meal.title}</h4><div className="small">{meal.source_ref}</div></div><div className="recipeCardMeta">{meal.servings && <span className="recipeStatus">Yields {meal.servings} servings</span>}{showCookedStatus && <button type="button" className={`recipeStatus statusButton ${meal.has_been_cooked ? 'isCooked' : ''}`} disabled={busy || cookedBusy || using} aria-label={`${meal.has_been_cooked ? `Mark as not ${statusMode === 'tried' ? 'tried' : 'cooked yet'}` : `Mark as ${statusMode === 'tried' ? 'tried' : 'cooked'}`}: ${meal.title}`} onClick={async () => setError(await onToggleCooked(meal) || '')}>{cookedBusy ? 'Updating…' : meal.has_been_cooked ? statusMode === 'tried' ? '✓ Tried' : '✓ Cooked' : statusMode === 'tried' ? 'Not tried yet' : 'Not cooked yet'}</button>}{showPrepStatus && <button type="button" className={`recipeStatus statusButton ${meal.requires_prep ? 'isPrep' : ''}`} disabled={busy || prepBusy || using} aria-label={`${meal.requires_prep ? 'Remove requires prep from' : 'Mark as requires prep'}: ${meal.title}`} onClick={async () => setError(await onTogglePrep(meal) || '')}>{prepBusy ? 'Updating…' : meal.requires_prep ? '✓ Requires prep' : 'Mark as requires prep'}</button>}{scheduledDays.length > 0 && <span className="recipeStatus isScheduled">Scheduled · {scheduledDays.length === 1 ? 'Day' : 'Days'} {scheduledDays.join(', ')}</span>}{queuedDays.length > 0 && <span className="recipeStatus isQueued">Queued · {queuedDays.length === 1 ? 'Day' : 'Days'} {queuedDays.join(', ')}</span>}{canDrag && <span className="dragHint" aria-hidden="true">Drag to a day</span>}</div></div>
    <label className="tagField">Recipe tags<input className="input" aria-label={`Tags for ${meal.title}`} value={draft} disabled={busy || saveState === 'saving'} onChange={e => setDraft(e.target.value)} placeholder="e.g. soup, vegetarian"/></label>
    <div className="dayActions">
      {saveState !== 'idle' && <span className={`tagSaveState ${saveState}`}>{saveState === 'pending' ? 'Saving soon…' : saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? '✓ Tags saved' : 'Save failed'}</span>}
      <button className="btn" disabled={busy || tagsSaving || using || cookedBusy} onClick={async () => { setUsing(true); try { setError(await onUse(meal) || ''); } finally { setUsing(false); } }}>{using ? 'Adding…' : 'Use recipe'}</button>
      <button className={`btn secondary${queuedDays.length > 0 ? ' isQueuedAction' : ''}`} disabled={busy || tagsSaving || using} onClick={async () => setError(await onQueue(meal) || '')}>{queuedDays.length > 0 ? 'Remove from queue' : 'Send to queue'}</button>
      <button type="button" className="btn secondary" disabled={busy || tagsSaving || using} onClick={() => onOpenDetails(meal)}>View recipe</button>
      {onDelete && <button className="btn dangerOutline" disabled={busy || tagsSaving || using} onClick={() => onDelete(meal)}>Delete</button>}
    </div>
    {error && <div className="saveError" role="alert">{error}</div>}
  </div>;
}

export function MealPlannerWorkspace({ mealType = 'dinner', onDirtyChange, onBack, backLabel = 'Meal Planner' } = {}) {
  const config = PLANNER_CONFIG[mealType] || PLANNER_CONFIG.dinner;
  const from = table => sb.from(config.tables[table]);
  const dayName = day => config.dayNames?.[day - 1] || `Day ${day}`;
  function queueDayFor(tags) {
    if (config.capsule && !categories.some(category => matchesCategory(tags, category))) {
      throw new Error(`Add a tag that matches a ${config.singular} category before sending this recipe to a queue.`);
    }
    return chooseQueueDay(tags, categories, meals);
  }
  async function insertQueuedRecipe(payload, day) {
    let baseQueue = queueRows;
    let position = nextQueuePosition(queueRows, day);
    if (config.capsule) {
      const insertion = queueInsertionBeforeTail(queueRows, day);
      position = insertion.position;
      if (insertion.tail) {
        const shiftedPosition = Number(insertion.tail.position) + 1;
        const { error: shiftError } = await from('meal_recipe_queue').update({ position: shiftedPosition }).eq('id', insertion.tail.id);
        if (shiftError) throw shiftError;
        baseQueue = queueRows.map(row => row.id === insertion.tail.id ? { ...row, position: shiftedPosition } : row);
      }
    }
    const { data: queued, error } = await from('meal_recipe_queue').insert({ ...payload, day_number: day, position }).select().single();
    if (error) throw error;
    return { queued, nextQueue: [...baseQueue, queued] };
  }
  const [week, setWeek] = useState(() => isoWeek(new Date()));
  const [calendarWeek, setCalendarWeek] = useState(() => isoWeek(new Date()));
  const activeWeek = config.weekNavigation ? calendarWeek : week;
  const calendarDayFor = day => config.calendarDays?.[day - 1] || config.dayNames?.[day - 1] || '';
  const defaultScheduledFor = day => config.capsule ? dateForWeekdayName(activeWeek, calendarDayFor(day)) : null;
  const queuedMealPayload = (item, day, scheduledFor = null) => queueMealPayload(item, activeWeek, day, config.capsule ? scheduledFor || defaultScheduledFor(day) : null);
  const [meals, setMeals] = useState([]);
  const [loadingWeek, setLoadingWeek] = useState(true);
  const [reload, setReload] = useState(0);
  const [categories, setCategories] = useState(config.defaultCategories);
  const [recipeTags, setRecipeTags] = useState({});
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [mealErrors, setMealErrors] = useState({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [groceryGenerated, setGroceryGenerated] = useState(false);
  const [mergeSuggestions, setMergeSuggestions] = useState([]);
  const [pastRows, setPastRows] = useState([]);
  const [libraryRecords, setLibraryRecords] = useState([]);
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [librarySearch, setLibrarySearch] = useState('');
  const [draggedRecipeKey, setDraggedRecipeKey] = useState('');
  const [dropTarget, setDropTarget] = useState(null);
  const [draggedMealNumber, setDraggedMealNumber] = useState(null);
  const [libraryDropActive, setLibraryDropActive] = useState(false);
  const [queueRows, setQueueRows] = useState([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [switchDay, setSwitchDay] = useState(null);
  const [switchLibraryRecords, setSwitchLibraryRecords] = useState([]);
  const [switchLibraryLoading, setSwitchLibraryLoading] = useState(false);
  const [detailsRecipe, setDetailsRecipe] = useState(null);
  const [cookedUpdatingKey, setCookedUpdatingKey] = useState('');
  const [prepUpdatingKey, setPrepUpdatingKey] = useState('');
  const queueMutationsRef = useRef(new Set());
  const useInFlight = useRef(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [sideOptions, setSideOptions] = useState([]);
  const [daySides, setDaySides] = useState({});
  const [sideOptionsOpen, setSideOptionsOpen] = useState(false);
  const [toast, setToast] = useState('');
  const dirty = meals.some(m => m.dirty);
  useEffect(() => {
    onDirtyChange?.(dirty || busy || settingsOpen || sideOptionsOpen || queueOpen || switchDay !== null || !!detailsRecipe || manualOpen);
    return () => onDirtyChange?.(false);
  }, [dirty, busy, settingsOpen, sideOptionsOpen, queueOpen, switchDay, detailsRecipe, manualOpen, onDirtyChange]);

  useEffect(() => {
    let cancelled = false;
    setLoadingWeek(true); setLoadError(''); setGroceryGenerated(false); setMealErrors({}); setSettingsOpen(false);
    async function load() {
      try {
        const requests = [
          from('weekly_meals').select('*').eq('week_of', activeWeek).order('meal_number'),
          from('weekly_meals').select('*').order('week_of', { ascending: false }).order('meal_number'),
          from('meal_recipe_tags').select('*'),
          from('meal_day_categories').select('*').order('day_number'),
          from('day_pauses').select('*').eq('week_of', activeWeek).order('day_number'),
          from('meal_recipe_library').select('*').order('cooked_at', { ascending: false }),
          from('meal_recipe_queue').select('*').order('day_number').order('position').order('created_at'),
        ];
        if (config.hasSides) requests.push(from('side_options').select('*').order('sort_order'), from('day_sides').select('*').eq('week_of', activeWeek).order('day_number'));
        const responses = await Promise.all(requests);
        if (cancelled) return;
        const failed = responses.find(r => r.error);
        if (failed) throw failed.error;
        const [loadedCurrent, past, tagRows, dayRows, pauseRows, libraryRows, loadedQueueRows, loadedSideOptions = [], loadedDaySides = []] = responses.map(r => r.data || []);
        if (dayRows.length !== config.slotCount) throw new Error('Day categories could not be loaded. Please retry.');
        const pausedDays = new Set(pauseRows.filter(row => row.is_paused).map(row => Number(row.day_number)));
        const resolvedDayRows = dayRows.map(row => ({ ...row, is_paused: pausedDays.has(Number(row.day_number)) }));
        const deletedRecipes = libraryRows.filter(recipe => recipe.is_deleted);
        const deletedQueueRows = loadedQueueRows.filter(row => deletedRecipes.some(recipe => sameRecipe(recipe, row)));
        const deletedCurrentRows = loadedCurrent.filter(row => !row.completed_at && deletedRecipes.some(recipe => sameRecipe(recipe, row)));
        for (const row of deletedQueueRows) {
          const { error } = await from('meal_recipe_queue').delete().eq('id', row.id);
          if (error) throw error;
        }
        for (const row of deletedCurrentRows) {
          const { error } = await from('weekly_meals').delete().eq('id', row.id);
          if (error) throw error;
        }
        const deletedQueueIds = new Set(deletedQueueRows.map(row => row.id));
        const deletedCurrentIds = new Set(deletedCurrentRows.map(row => row.id));
        const queuedRows = loadedQueueRows.filter(row => !deletedQueueIds.has(row.id));
        const current = loadedCurrent.filter(row => !deletedCurrentIds.has(row.id));
        const tags = Object.fromEntries(tagRows.map(r => [r.recipe_key, parseTags(r.tags)]));
        const next = Array.from({ length: config.slotCount }, (_, i) => ({ ...emptyMeal(i + 1), week_of: activeWeek, scheduled_for: defaultScheduledFor(i + 1), tagsText: '', dirty: false }));
        current.forEach(row => {
          if (row.meal_number >= 1 && row.meal_number <= config.slotCount) next[row.meal_number - 1] = { ...row, tagsText: (tags[recipeKey(row)] || []).join(', '), dirty: false };
        });
        if (activeWeek >= isoWeek(new Date())) {
          for (let day = 1; day <= config.slotCount; day += 1) {
            const slot = next[day - 1];
            const front = queueForDay(queuedRows, day)[0];
            if (resolvedDayRows.find(category => Number(category.day_number) === day)?.is_paused) continue;
            if ((!slot.title.trim() && !slot.source_ref.trim()) && front) {
              const { data: saved, error } = await from('weekly_meals').upsert(queuedMealPayload(front, day, slot.scheduled_for), { onConflict: 'week_of,meal_number' }).select().single();
              if (error) throw error;
              next[day - 1] = { ...saved, tagsText: recipeTagsFor(front, tags).join(', '), dirty: false };
            }
          }
        }
        setMeals(next); setPastRows(past); setLibraryRecords(libraryRows); setQueueRows(queuedRows); setRecipeTags(tags); setCategories(resolvedDayRows);
        if (config.hasSides) {
          setSideOptions(loadedSideOptions);
          setDaySides(Object.fromEntries(loadedDaySides.map(row => [row.day_number, row])));
        }
      } catch (e) { if (!cancelled) setLoadError(e.message || 'Could not load the meal planner.'); }
      finally { if (!cancelled) setLoadingWeek(false); }
    }
    load();
    return () => { cancelled = true; };
  }, [activeWeek, reload]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 2800);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (switchDay === null || switchLibraryRecords.length) return;
    let cancelled = false;
    setSwitchLibraryLoading(true);
    Promise.all(MEAL_LIBRARY_SOURCES.flatMap(source => [sb.from(source.table).select('*').eq('is_deleted', false), sb.from(source.tagsTable).select('*')]))
      .then(results => {
        if (cancelled) return;
        const failed = results.find(result => result.error);
        if (failed) throw failed.error;
        const records = MEAL_LIBRARY_SOURCES.flatMap((source, index) => {
          const tags = Object.fromEntries((results[index * 2 + 1].data || []).map(row => [row.recipe_key, parseTags(row.tags)]));
          return (results[index * 2].data || []).filter(row => !row.is_deleted).map(row => ({
            ...row,
            library_key: source.key,
            library_label: source.label,
            switch_key: `${source.key}:${recipeKey(row)}`,
            switch_tags: tags[recipeKey(row)] || [],
          }));
        });
        setSwitchLibraryRecords(records.sort((left, right) => left.library_label.localeCompare(right.library_label) || left.title.localeCompare(right.title)));
      })
      .catch(error => { if (!cancelled) setToast(error.message || 'Could not load all recipe libraries.'); })
      .finally(() => { if (!cancelled) setSwitchLibraryLoading(false); });
    return () => { cancelled = true; };
  }, [switchDay, switchLibraryRecords.length]);
  useEffect(() => {
    const warn = e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const categoryFor = day => categories.find(c => c.day_number === day);
  function changeWeek(delta) {
    if (dirty && !window.confirm('Discard unsaved meal changes and switch weeks?')) return;
    setLoadingWeek(true);
    if (config.weekNavigation) setCalendarWeek(current => shiftWeek(current, delta));
    else setWeek(shiftWeek(week, delta));
  }
  function updateMealField(index, field, value) {
    setMeals(prev => prev.map((m, i) => i === index ? { ...m, [field]: value, dirty: true } : m));
    setMealErrors(prev => ({ ...prev, [index]: '' }));
    setGroceryGenerated(false);
  }
  function applyTags(key, tags, savedIndex = -1) {
    setRecipeTags(prev => ({ ...prev, [key]: tags }));
    setMeals(prev => prev.map((m, i) => recipeKey(m) === key && (i === savedIndex || !m.dirty) ? { ...m, tagsText: tags.join(', ') } : m));
    setGroceryGenerated(false);
  }
  async function persistMeal(meal, tags, allowCategoryOverride = false) {
    const validation = allowCategoryOverride
      ? (!meal.title.trim() || !meal.source_ref.trim() ? 'Add a meal title and source first.' : '')
      : mealValidation(meal, tags, categoryFor(meal.meal_number));
    if (validation) throw new Error(validation);
    if (config.capsule) {
      if (!meal.scheduled_for) throw new Error('Choose the calendar date for this meal.');
      const scheduledDate = localDate(meal.scheduled_for);
      const expectedDay = calendarDayFor(meal.meal_number);
      const actualDay = scheduledDate?.toLocaleDateString('en-GB', { weekday: 'long' });
      if (!scheduledDate || actualDay !== expectedDay) throw new Error(`Choose a ${expectedDay} date for this meal.`);
    }
    const key = recipeKey(meal);
    const { error: tagError } = await from('meal_recipe_tags').upsert({ recipe_key: key, tags });
    if (tagError) throw tagError;
    applyTags(key, tags, meal.meal_number - 1);
    const payload = {
      week_of: activeWeek, meal_number: meal.meal_number, title: meal.title.trim(), source_ref: meal.source_ref.trim(),
      ingredients: meal.ingredients, method: meal.method || '', servings: meal.servings ?? null, extracted_at: meal.extracted_at, rating: meal.rating, notes: meal.notes || '',
      queue_item_id: meal.queue_item_id || null, is_override: !!meal.is_override, override_type: meal.override_type || null,
      ...(config.capsule ? { scheduled_for: meal.scheduled_for } : {}),
    };
    const { data, error } = await from('weekly_meals').upsert(payload, { onConflict: 'week_of,meal_number' }).select().single();
    if (error) throw error;
    const saved = { ...data, tagsText: tags.join(', '), dirty: false };
    setMeals(prev => prev.map(m => m.meal_number === saved.meal_number ? saved : m));
    return saved;
  }
  async function saveMeal(index) {
    if (busy || loadingWeek || loadError) return;
    setBusy(true); setMealErrors(prev => ({ ...prev, [index]: '' }));
    try {
      const saved = await persistMeal(meals[index], parseTags(meals[index].tagsText), meals[index].is_override);
      setToast(`Day ${saved.meal_number} saved`);
    } catch (e) { setMealErrors(prev => ({ ...prev, [index]: e.message || 'Could not save this meal. Please retry.' })); }
    finally { setBusy(false); }
  }
  async function saveCategories(next) {
    setBusy(true);
    try {
      const { error } = await from('meal_day_categories').upsert(next);
      if (error) throw error;
      setCategories(next); setSettingsOpen(false); setGroceryGenerated(false); setToast('Day categories saved');
      return '';
    } catch (e) { return e.message || 'Could not save categories. Please retry.'; }
    finally { setBusy(false); }
  }
  async function saveSideOptions(next) {
    setBusy(true);
    try {
      const removed = sideOptions.filter(option => !next.some(item => item.id === option.id));
      if (next.length) {
        const { error } = await from('side_options').upsert(next);
        if (error) throw error;
      }
      for (const option of removed) {
        const { error } = await from('side_options').delete().eq('id', option.id);
        if (error) throw error;
      }
      const sanitizedRows = Object.values(daySides).map(row => validDaySides({ ...row, week_of: activeWeek }, next));
      const rowsToClear = sanitizedRows.filter(row => daySidesChanged(daySides[row.day_number], row));
      if (rowsToClear.length) {
        const { error } = await from('day_sides').upsert(rowsToClear, { onConflict: 'week_of,day_number' });
        if (error) throw error;
      }
      setSideOptions(next);
      setDaySides(Object.fromEntries(sanitizedRows.map(row => [row.day_number, row])));
      setSideOptionsOpen(false); setToast('Side choices saved');
      return '';
    } catch (error) { return error.message || 'Could not save side choices. Please retry.'; }
    finally { setBusy(false); }
  }
  async function saveDaySide(day, field, optionId) {
    if (busy) return;
    const current = daySides[day] || { week_of: activeWeek, day_number: day, side_one_id: null, side_two_id: null, side_three_id: null };
    const next = validDaySides({ ...current, week_of: activeWeek, [field]: optionId || null }, sideOptions);
    setBusy(true);
    try {
      const { data, error } = await from('day_sides').upsert(next, { onConflict: 'week_of,day_number' }).select().single();
      if (error) throw error;
      setDaySides(previous => ({ ...previous, [day]: data || next }));
      setMealErrors(previous => ({ ...previous, [day - 1]: '' }));
      setToast(`${dayName(day)} sides saved`);
    } catch (error) { setMealErrors(previous => ({ ...previous, [day - 1]: error.message || 'Could not save this side. Please retry.' })); }
    finally { setBusy(false); }
  }
  async function savePastTags(meal, tags, { quiet = false } = {}) {
    if (!quiet) setBusy(true);
    try {
      const key = recipeKey(meal);
      const { error } = await from('meal_recipe_tags').upsert({ recipe_key: key, tags });
      if (error) throw error;
      applyTags(key, tags);
      if (!quiet) setToast('Recipe tags saved');
      return '';
    } catch (e) { return e.message || 'Could not save tags. Please retry.'; }
    finally { if (!quiet) setBusy(false); }
  }
  async function saveRecipeDetails(recipe, details) {
    if (busy) return 'Please wait for the current save.';
    setBusy(true);
    try {
      const oldKey = recipeKey(recipe);
      const title = String(details.title || '').trim();
      const source = String(details.source_ref || '').trim();
      const collision = libraryRecords.find(row => !row.is_deleted && row.recipe_key !== oldKey && String(row.source_ref || '').trim() === source);
      if (collision) throw new Error(`That source is already used by ${collision.title}.`);
      const existing = libraryRecords.find(row => row.recipe_key === oldKey);
      const payload = {
        recipe_key: oldKey, title, source_ref: source, ingredients: details.ingredients,
        method: String(details.method || '').trim(), servings: details.servings ?? null, extracted_at: recipe.extracted_at, rating: recipe.rating, notes: recipe.notes || '',
        cooked_at: existing?.cooked_at || recipe.cooked_at || new Date().toISOString(),
        has_been_cooked: !!(existing?.has_been_cooked || recipe.has_been_cooked),
        requires_prep: !!recipe.requires_prep, is_deleted: false,
      };
      const { data: saved, error } = await from('meal_recipe_library').upsert(payload, { onConflict: 'recipe_key' }).select().single();
      if (error) throw error;
      const { error: queueError } = await from('meal_recipe_queue').update({ title, source_ref: source, ingredients: payload.ingredients, method: payload.method, servings: payload.servings }).eq('source_ref', recipe.source_ref);
      if (queueError) throw queueError;
      const { error: scheduleError } = await from('weekly_meals').update({ title, source_ref: source, ingredients: payload.ingredients, method: payload.method }).eq('source_ref', recipe.source_ref);
      if (scheduleError) throw scheduleError;
      setLibraryRecords(prev => [saved, ...prev.filter(row => row.recipe_key !== oldKey)]);
      setQueueRows(prev => prev.map(row => sameRecipe(row, recipe) ? { ...row, title, source_ref: source, ingredients: payload.ingredients, method: payload.method, servings: payload.servings } : row));
      setMeals(prev => prev.map(row => sameRecipe(row, recipe) ? { ...row, title, source_ref: source, ingredients: payload.ingredients, method: payload.method } : row));
      setGroceryGenerated(false);
      setDetailsRecipe(null);
      setToast('Recipe details saved');
      return '';
    } catch (e) { return e.message || 'Could not save the recipe details. Please retry.'; }
    finally { setBusy(false); }
  }
  async function toggleCookedStatus(recipe) {
    const key = recipeKey(recipe);
    if (busy || cookedUpdatingKey === key) return 'Please wait for the current save.';
    setCookedUpdatingKey(key);
    try {
      const existing = libraryRecords.find(row => row.recipe_key === key);
      const cooked = !recipe.has_been_cooked;
      const payload = {
        recipe_key: key, title: recipe.title.trim(), source_ref: recipe.source_ref.trim(),
        ingredients: recipe.ingredients || [], method: recipe.method || '', servings: recipe.servings ?? null, extracted_at: recipe.extracted_at || null,
        rating: recipe.rating ?? null, notes: recipe.notes || '',
        cooked_at: cooked ? new Date().toISOString() : existing?.cooked_at || recipe.cooked_at || new Date().toISOString(),
        has_been_cooked: cooked, requires_prep: !!(existing?.requires_prep || recipe.requires_prep), is_deleted: false,
      };
      const { data: saved, error } = await from('meal_recipe_library').upsert(payload, { onConflict: 'recipe_key' }).select().single();
      if (error) throw error;
      setLibraryRecords(prev => [saved, ...prev.filter(row => row.recipe_key !== key)]);
      return '';
    } catch (e) { return e.message || 'Could not update the cooked status. Please retry.'; }
    finally { setCookedUpdatingKey(''); }
  }
  async function togglePrepStatus(recipe) {
    const key = recipeKey(recipe);
    if (busy || prepUpdatingKey === key) return 'Please wait for the current save.';
    setPrepUpdatingKey(key);
    try {
      const requiresPrep = !recipe.requires_prep;
      const { data: saved, error } = await from('meal_recipe_library').update({ requires_prep: requiresPrep }).eq('recipe_key', key).select().single();
      if (error) throw error;
      setLibraryRecords(previous => previous.map(row => row.recipe_key === key ? { ...row, ...(saved || {}), requires_prep: requiresPrep } : row));
      setToast(requiresPrep ? `${recipe.title} marked as requiring advance prep` : `${recipe.title} no longer requires advance prep`);
      return '';
    } catch (error) { return error.message || 'Could not update the PREP status. Please retry.'; }
    finally { setPrepUpdatingKey(''); }
  }
  async function reconcileQueues(nextQueue) {
    const nextMeals = [...meals];
    for (let day = 1; day <= config.slotCount; day += 1) {
      const current = nextMeals[day - 1];
      if (categoryFor(day)?.is_paused) continue;
      if (current.completed_at) continue;
      if (current.is_override) continue;
      const front = queueForDay(nextQueue, day)[0];
      const empty = !current.title.trim() && !current.source_ref.trim();
      if (config.capsule && current.queue_item_id && !empty) continue;
      if (!current.queue_item_id && !empty) continue;
      if (current.queue_item_id && current.queue_item_id === front?.id) continue;
      if (front) {
        const { data: saved, error } = await from('weekly_meals').upsert(queuedMealPayload(front, day, current.scheduled_for), { onConflict: 'week_of,meal_number' }).select().single();
        if (error) throw error;
        nextMeals[day - 1] = { ...saved, tagsText: recipeTagsFor(front, recipeTags).join(', '), dirty: false };
      } else if (current.id && current.queue_item_id) {
        const { error } = await from('weekly_meals').delete().eq('id', current.id);
        if (error) throw error;
        nextMeals[day - 1] = { ...emptyMeal(day), week_of: activeWeek, scheduled_for: current.scheduled_for || defaultScheduledFor(day), tagsText: '', dirty: false };
      }
    }
    setQueueRows(nextQueue); setMeals(nextMeals); setGroceryGenerated(false);
  }
  async function importRecipe(url, destination = 'queue') {
    if (busy) return 'Please wait for the current save.';
    setBusy(true);
    try {
      const { data, error: importError } = await sb.functions.invoke('meal-recipe-intake', { body: { url, destination, weekOf: activeWeek, mealType } });
      if (importError) throw new Error(await extractionErrorMessage(importError));
      if (!data?.ok || !data?.recipe?.title) throw new Error(data?.error || 'The importer returned an incomplete response.');
      const title = data.recipe.title;
      setReload(value => value + 1);
      setGroceryGenerated(false);
      if (destination === 'library') {
        setToast(data.updatedExisting ? `${title} updated in your library` : `${title} saved to your library`);
        return '';
      }
      setToast(data.alreadyQueued ? `${title} is already in the ${dayName(data.dayNumber)} queue` : `${title} added to ${dayName(data.dayNumber)} queue`);
      return '';
    } catch (e) { return e.message || 'Could not import this recipe. Please retry.'; }
    finally { setBusy(false); }
  }
  async function saveManualRecipe(recipe, destination) {
    if (busy) return 'Please wait for the current save.';
    setBusy(true);
    try {
      const key = recipeKey(recipe);
      const sourceCollision = libraryRecords.find(row => !row.is_deleted && row.recipe_key !== key && String(row.source_ref || '').trim() === recipe.source_ref);
      if (sourceCollision) throw new Error(`That source is already used by ${sourceCollision.title}.`);
      const existing = libraryRecords.find(row => row.recipe_key === key);
      const now = new Date().toISOString();
      const payload = {
        recipe_key: key, title: recipe.title, source_ref: recipe.source_ref, ingredients: recipe.ingredients, method: recipe.method || '', servings: recipe.servings ?? null,
        extracted_at: existing?.extracted_at || null, rating: existing?.rating ?? null, notes: existing?.notes || '',
        cooked_at: existing?.cooked_at || now, has_been_cooked: !!existing?.has_been_cooked, requires_prep: !!recipe.requires_prep, is_deleted: false,
      };
      const { error: tagError } = await from('meal_recipe_tags').upsert({ recipe_key: key, tags: recipe.tags });
      if (tagError) throw tagError;
      const { data: saved, error: libraryError } = await from('meal_recipe_library').upsert(payload, { onConflict: 'recipe_key' }).select().single();
      if (libraryError) throw libraryError;
      setRecipeTags(prev => ({ ...prev, [key]: recipe.tags }));
      setLibraryRecords(prev => [saved, ...prev.filter(row => row.recipe_key !== key)]);
      if (destination === 'queue') {
        const alreadyQueued = queueRows.find(row => sameRecipe(row, recipe));
        if (!alreadyQueued) {
          const day = queueDayFor(recipe.tags);
          const queuePayload = {
            title: recipe.title, source_ref: recipe.source_ref,
            ingredients: recipe.ingredients, method: recipe.method || '', servings: recipe.servings ?? null, extracted_at: null, rating: null, notes: '',
          };
          const { queued, nextQueue } = await insertQueuedRecipe(queuePayload, day);
          const slot = meals[day - 1];
          if (!categoryFor(day)?.is_paused && !slot.title.trim() && !slot.source_ref.trim() && queueForDay(nextQueue, day)[0]?.id === queued.id) {
            const { data: scheduled, error: scheduleError } = await from('weekly_meals').upsert(queuedMealPayload(queued, day, slot.scheduled_for), { onConflict: 'week_of,meal_number' }).select().single();
            if (scheduleError) throw scheduleError;
            setMeals(prev => prev.map((row, index) => index === day - 1 ? { ...scheduled, tagsText: recipe.tags.join(', '), dirty: false } : row));
          }
          setQueueRows(nextQueue);
          setToast(`${recipe.title} added to ${dayName(day)} queue`);
        } else setToast(`${recipe.title} is already queued`);
      } else setToast(existing ? `${recipe.title} updated in your library` : `${recipe.title} saved to your library`);
      setManualOpen(false); setGroceryGenerated(false);
      return '';
    } catch (e) { return e.message || 'Could not save that recipe. Please retry.'; }
    finally { setBusy(false); }
  }
  async function queueLibraryRecipe(recipe) {
    if (busy) return 'Please wait for the current save.';
    const key = recipeKey(recipe);
    const actionKey = normalizedSourceRef(recipe.source_ref) || key;
    if (queueMutationsRef.current.has(actionKey)) return 'This recipe is already being updated.';
    queueMutationsRef.current.add(actionKey);
    const localQueueItem = queueRows.find(row => sameRecipe(row, recipe));
    if (localQueueItem) {
      setBusy(true);
      try {
        const { error: queueError } = await from('meal_recipe_queue').delete().eq('id', localQueueItem.id);
        if (queueError) throw queueError;
        const scheduled = meals.find(meal => meal.queue_item_id === localQueueItem.id);
        if (scheduled) {
          const { error: scheduleError } = await from('weekly_meals').update({ queue_item_id: null }).eq('id', scheduled.id);
          if (scheduleError) throw scheduleError;
          setMeals(previous => previous.map(meal => meal.id === scheduled.id ? { ...meal, queue_item_id: null } : meal));
        }
        setQueueRows(previous => previous.filter(row => row.id !== localQueueItem.id));
        setGroceryGenerated(false); setToast(`${recipe.title} removed from the queue`);
        return '';
      } catch (e) { return e.message || 'Could not remove this recipe from the queue.'; }
      finally { queueMutationsRef.current.delete(actionKey); setBusy(false); }
    }
    setBusy(true);
    try {
      const { data: storedQueueItem, error: lookupError } = await from('meal_recipe_queue').select('*').eq('source_ref', recipe.source_ref.trim()).maybeSingle();
      if (lookupError) throw lookupError;
      if (storedQueueItem) {
        setQueueRows(previous => previous.some(row => row.id === storedQueueItem.id) ? previous : [...previous, storedQueueItem]);
        setToast(`${recipe.title} is already in the ${dayName(storedQueueItem.day_number)} queue`);
        return '';
      }
      const tags = recipeTags[key] || [];
      const day = queueDayFor(tags);
      const payload = {
        title: recipe.title.trim(), source_ref: recipe.source_ref.trim(),
        ingredients: recipe.ingredients, method: recipe.method || '', servings: recipe.servings ?? null, extracted_at: recipe.extracted_at, rating: recipe.rating, notes: recipe.notes || '',
      };
      const { queued, nextQueue } = await insertQueuedRecipe(payload, day);
      const slot = meals[day - 1];
      if (!categoryFor(day)?.is_paused && !slot.title.trim() && !slot.source_ref.trim() && queueForDay(nextQueue, day)[0]?.id === queued.id) {
        const { data: saved, error } = await from('weekly_meals').upsert(queuedMealPayload(queued, day, slot.scheduled_for), { onConflict: 'week_of,meal_number' }).select().single();
        if (error) throw error;
        setMeals(prev => prev.map((meal, index) => index === day - 1 ? { ...saved, tagsText: tags.join(', '), dirty: false } : meal));
      }
      setQueueRows(nextQueue); setGroceryGenerated(false); setToast(`${recipe.title} added to ${dayName(day)} queue`);
      return '';
    } catch (e) { return e.message || 'Could not queue this recipe. Please retry.'; }
    finally { queueMutationsRef.current.delete(actionKey); setBusy(false); }
  }
  async function moveQueueItem(id, day) {
    if (busy) return;
    const item = queueRows.find(row => row.id === id);
    if (!item || item.day_number === day) return;
    setBusy(true);
    try {
      const moved = { ...item, day_number: day, position: nextQueuePosition(queueRows, day) };
      const { error } = await from('meal_recipe_queue').update({ day_number: day, position: moved.position }).eq('id', id);
      if (error) throw error;
      await reconcileQueues(queueRows.map(row => row.id === id ? moved : row));
      setToast(`${item.title} moved to Day ${day}`);
    } catch (e) { setToast(e.message || 'Could not move that recipe.'); }
    finally { setBusy(false); }
  }
  async function bumpQueueItem(id, delta) {
    if (busy) return;
    const item = queueRows.find(row => row.id === id);
    if (!item) return;
    const rows = queueForDay(queueRows, item.day_number);
    const index = rows.findIndex(row => row.id === id);
    const other = rows[index + delta];
    if (!other) return;
    setBusy(true);
    try {
      const { error: firstError } = await from('meal_recipe_queue').update({ position: other.position }).eq('id', item.id);
      if (firstError) throw firstError;
      const { error: secondError } = await from('meal_recipe_queue').update({ position: item.position }).eq('id', other.id);
      if (secondError) throw secondError;
      await reconcileQueues(queueRows.map(row => row.id === item.id ? { ...row, position: other.position } : row.id === other.id ? { ...row, position: item.position } : row));
    } catch (e) { setToast(e.message || 'Could not reorder that queue.'); }
    finally { setBusy(false); }
  }
  async function switchMeal(recipe, type, tags, selectedDay = switchDay) {
    const day = selectedDay;
    const current = meals[day - 1];
    if (!day || busy || current?.dirty || current?.is_override) return 'Save the current meal before switching.';
    setBusy(true);
    try {
      let nextQueue = queueRows;
      if (current.id && !current.queue_item_id) {
        const currentTags = parseTags(current.tagsText);
        const key = recipeKey(current);
        const storedRecipe = libraryRecords.find(row => !row.is_deleted && sameRecipe(row, current));
        const { error: tagError } = await from('meal_recipe_tags').upsert({ recipe_key: key, tags: currentTags });
        if (tagError) throw tagError;
        const payload = {
          day_number: day, position: frontQueuePosition(queueRows, day), title: current.title.trim(), source_ref: current.source_ref.trim(),
          ingredients: current.ingredients, method: current.method || '', servings: storedRecipe?.servings ?? current.servings ?? null, extracted_at: current.extracted_at, rating: current.rating, notes: current.notes || '',
        };
        let existingQueueItem = queueRows.find(row => sameRecipe(row, current));
        if (!existingQueueItem) {
          const { data, error: lookupError } = await from('meal_recipe_queue').select('*').eq('source_ref', current.source_ref.trim()).maybeSingle();
          if (lookupError) throw lookupError;
          existingQueueItem = data;
        }
        if (existingQueueItem) {
          const { data: preserved, error } = await from('meal_recipe_queue').update(payload).eq('id', existingQueueItem.id).select().single();
          if (error) throw error;
          const updated = preserved || { ...existingQueueItem, ...payload };
          nextQueue = queueRows.some(row => row.id === existingQueueItem.id)
            ? queueRows.map(row => row.id === existingQueueItem.id ? updated : row)
            : [...queueRows, updated];
        } else {
          const { data: preserved, error } = await from('meal_recipe_queue').insert(payload).select().single();
          if (error) throw error;
          nextQueue = [...queueRows, preserved];
        }
      }
      const override = { ...recipe, meal_number: day, scheduled_for: current.scheduled_for || defaultScheduledFor(day), queue_item_id: null, is_override: true, override_type: type };
      await persistMeal(override, tags, true);
      setQueueRows(nextQueue); setGroceryGenerated(false); setToast(`Day ${day} switched temporarily`);
      return '';
    } catch (e) { return e.message || 'Could not switch this meal. Please retry.'; }
    finally { setBusy(false); }
  }
  async function duplicateMeal(pastMeal, day, allowCategoryOverride = false, localOnly = false) {
    if (busy) return 'Please wait for the current save.';
    const slot = meals[day - 1];
    if (!slot || slot.title.trim() || slot.source_ref.trim()) return 'Choose an empty day.';
    if (!localOnly) setBusy(true);
    try {
      await persistMeal({ ...pastMeal, meal_number: day, scheduled_for: slot.scheduled_for || defaultScheduledFor(day), rating: null, is_override: allowCategoryOverride, override_type: allowCategoryOverride ? 'library' : null }, recipeTags[recipeKey(pastMeal)] || [], allowCategoryOverride);
      setToast(`Added ${pastMeal.title} to Day ${day}`); return '';
    } catch (e) { return e.message || 'Could not use this recipe. Please retry.'; }
    finally { if (!localOnly) setBusy(false); }
  }
  async function chooseLibraryRecipeForDay(index, key) {
    if (busy || loadingWeek || loadError || !key) return;
    if (key === LEFTOVERS_KEY) {
      const message = await switchMeal(LEFTOVERS_RECIPE, 'leftovers', [], meals[index]?.meal_number);
      if (message) setMealErrors(previous => ({ ...previous, [index]: message }));
      return;
    }
    const recipe = libraryRecipes.find(row => recipeKey(row) === key);
    const current = meals[index];
    if (!recipe || (current.id && sameRecipe(current, recipe))) return;
    setBusy(true); setMealErrors(previous => ({ ...previous, [index]: '' }));
    try {
      const tags = recipeTags[recipeKey(recipe)] || [];
      await persistMeal({
        ...recipe,
        meal_number: current.meal_number,
        scheduled_for: current.scheduled_for || defaultScheduledFor(current.meal_number),
        servings: current.servings ?? recipe.servings ?? null,
        queue_item_id: null,
        is_override: false,
        override_type: null,
      }, tags);
      setToast(`${recipe.title} scheduled for ${dayName(current.meal_number)}`);
    } catch (error) {
      setMealErrors(previous => ({ ...previous, [index]: error.message || 'Could not schedule that library recipe. Please retry.' }));
    } finally { setBusy(false); }
  }
  async function useLibraryRecipe(recipe) {
    if (useInFlight.current) return 'Please wait for the current recipe to be added.';
    const emptyCategories = categories.filter(category => {
      const slot = meals[category.day_number - 1];
      return !category.is_paused && slot && !slot.title.trim() && !slot.source_ref.trim();
    });
    if (!emptyCategories.length) {
      setToast('All days already have an assigned meal. Clear a day if you want to use this recipe.');
      return '';
    }
    const tags = recipeTags[recipeKey(recipe)] || [];
    const matchingRules = emptyCategories.filter(category => parseTags(category.accepted_tags).length > 0 && matchesCategory(tags, category));
    const noRuleDays = emptyCategories.filter(category => parseTags(category.accepted_tags).length === 0);
    if (config.capsule && !matchingRules.length && !noRuleDays.length) return `No empty ${config.singular} day matches this recipe’s tags. Edit the tags or clear a matching day.`;
    const candidates = matchingRules.length ? matchingRules : noRuleDays.length ? noRuleDays : emptyCategories;
    const category = candidates[Math.floor(Math.random() * candidates.length)];
    useInFlight.current = true;
    try { return await duplicateMeal(recipe, category.day_number, !matchesCategory(tags, category), true); }
    finally { useInFlight.current = false; }
  }
  async function unscheduleMeal(index) {
    if (busy || loadingWeek || loadError) return;
    const meal = meals[index];
    if (!meal?.id || meal.dirty) return;
    setBusy(true); setMealErrors(prev => ({ ...prev, [index]: '' }));
    try {
      const isTemporaryOverride = !!meal.is_override;
      const existing = isTemporaryOverride ? null : findStoredLibraryRecipe(libraryRecords, meal);
      const key = existing?.recipe_key || recipeKey(meal);
      const queuedRecipe = queueRows.find(row => sameRecipe(row, meal));
      const payload = {
        recipe_key: key, title: meal.title.trim(), source_ref: meal.source_ref.trim(), ingredients: meal.ingredients, method: meal.method || '', servings: existing?.servings ?? queuedRecipe?.servings ?? meal.servings ?? null,
        extracted_at: meal.extracted_at, rating: meal.rating, notes: meal.notes || '', cooked_at: existing?.cooked_at || new Date().toISOString(),
        has_been_cooked: !!existing?.has_been_cooked, is_deleted: false,
      };
      let savedToLibrary = null;
      if (!isTemporaryOverride) {
        const { data, error: libraryError } = await from('meal_recipe_library').upsert(payload, { onConflict: 'recipe_key' }).select().single();
        if (libraryError) throw libraryError;
        savedToLibrary = data;
      }
      const { error: deleteError } = await from('weekly_meals').delete().eq('id', meal.id);
      if (deleteError) throw deleteError;
      let nextQueue = queueRows;
      if (meal.queue_item_id) {
        const { error: queueError } = await from('meal_recipe_queue').delete().eq('id', meal.queue_item_id);
        if (queueError) throw queueError;
        nextQueue = queueRows.filter(row => row.id !== meal.queue_item_id);
      }
      const front = queueForDay(nextQueue, meal.meal_number)[0];
      let nextMeal = { ...emptyMeal(meal.meal_number), week_of: activeWeek, scheduled_for: meal.scheduled_for || defaultScheduledFor(meal.meal_number), tagsText: '', dirty: false };
      if (front) {
        const { data: saved, error } = await from('weekly_meals').upsert(queuedMealPayload(front, meal.meal_number, meal.scheduled_for), { onConflict: 'week_of,meal_number' }).select().single();
        if (error) throw error;
        nextMeal = { ...saved, tagsText: recipeTagsFor(front, recipeTags).join(', '), dirty: false };
      }
      if (savedToLibrary) setLibraryRecords(prev => [savedToLibrary, ...prev.filter(row => row.recipe_key !== key)]);
      setQueueRows(nextQueue);
      setMeals(prev => prev.map((row, mealIndex) => mealIndex === index ? nextMeal : row));
      setGroceryGenerated(false); setToast(isTemporaryOverride ? `${meal.title} unscheduled` : `${meal.title} unscheduled and kept in your library`);
    } catch (e) { setMealErrors(prev => ({ ...prev, [index]: e.message || 'Could not unschedule this recipe. Please retry.' })); }
    finally { setBusy(false); }
  }
  async function setQueuePaused(index, paused) {
    if (busy || loadingWeek || loadError) return;
    const meal = meals[index];
    const day = meal.meal_number;
    setBusy(true); setMealErrors(previous => ({ ...previous, [index]: '' }));
    try {
      const { error: pauseError } = await from('day_pauses').upsert({ week_of: activeWeek, day_number: day, is_paused: paused }, { onConflict: 'week_of,day_number' });
      if (pauseError) throw pauseError;
      let nextMeal = { ...emptyMeal(day), week_of: activeWeek, scheduled_for: meal.scheduled_for || defaultScheduledFor(day), tagsText: '', dirty: false };
      if (paused) {
        if (meal.id) {
          const { error } = await from('weekly_meals').delete().eq('id', meal.id);
          if (error) throw error;
        }
      } else {
        const front = queueForDay(queueRows, day)[0];
        if (front) {
          const { data: saved, error } = await from('weekly_meals').upsert(queuedMealPayload(front, day, nextMeal.scheduled_for), { onConflict: 'week_of,meal_number' }).select().single();
          if (error) throw error;
          nextMeal = { ...saved, tagsText: recipeTagsFor(front, recipeTags).join(', '), dirty: false };
        }
      }
      setCategories(previous => previous.map(row => Number(row.day_number) === day ? { ...row, is_paused: paused } : row));
      setMeals(previous => previous.map((row, mealIndex) => mealIndex === index ? nextMeal : row));
      setGroceryGenerated(false);
      setToast(paused ? `${dayName(day)} queue paused` : queueForDay(queueRows, day)[0] ? `${dayName(day)} queue resumed` : `${dayName(day)} queue resumed · no recipes waiting`);
    } catch (error) { setMealErrors(previous => ({ ...previous, [index]: error.message || `Could not ${paused ? 'pause' : 'resume'} this queue. Please retry.` })); }
    finally { setBusy(false); }
  }
  async function markCooked(index, markAsTried = true) {
    if (busy || loadingWeek || loadError) return;
    const meal = meals[index];
    if (!meal?.id || meal.dirty) return;
    setBusy(true); setMealErrors(prev => ({ ...prev, [index]: '' }));
    try {
      const isLeftovers = meal.override_type === 'leftovers';
      const isTemporaryOverride = !!meal.is_override;
      const existing = isTemporaryOverride ? null : findStoredLibraryRecipe(libraryRecords, meal);
      const overrideSource = !isLeftovers && isTemporaryOverride && meal.override_type?.startsWith('library:')
        ? MEAL_LIBRARY_SOURCES.find(item => item.key === meal.override_type.slice('library:'.length))
        : null;
      let overrideStored = overrideSource
        ? switchLibraryRecords.find(row => row.library_key === overrideSource.key && sameRecipe(row, meal))
          || (overrideSource.table === config.tables.meal_recipe_library ? findStoredLibraryRecipe(libraryRecords, meal) : null)
        : null;
      if (overrideSource && !overrideStored) {
        const { data, error: lookupError } = await sb.from(overrideSource.table).select('*').eq('source_ref', meal.source_ref.trim()).maybeSingle();
        if (lookupError) throw lookupError;
        overrideStored = data;
      }
      const key = existing?.recipe_key || overrideStored?.recipe_key || recipeKey(meal);
      const queuedRecipe = queueRows.find(row => sameRecipe(row, meal));
      const payload = {
        recipe_key: key, title: meal.title.trim(), source_ref: meal.source_ref.trim(), ingredients: meal.ingredients, method: meal.method || '', servings: existing?.servings ?? queuedRecipe?.servings ?? meal.servings ?? null,
        extracted_at: meal.extracted_at, rating: meal.rating, notes: meal.notes || '',
        cooked_at: markAsTried ? new Date().toISOString() : existing?.cooked_at || meal.cooked_at || new Date().toISOString(),
        has_been_cooked: config.capsule ? !!existing?.has_been_cooked || markAsTried : true, is_deleted: false,
      };
      let banked = null;
      if (overrideSource) {
        if (!overrideStored) throw new Error(`Could not find ${meal.title} in the ${overrideSource.label} library.`);
        const { data, error: bankError } = await sb.from(overrideSource.table).update({ has_been_cooked: true, cooked_at: payload.cooked_at }).eq('recipe_key', overrideStored.recipe_key).select().maybeSingle();
        if (bankError) throw bankError;
        if (!data) throw new Error(`Could not update ${meal.title} in the ${overrideSource.label} library.`);
        banked = data;
      } else if (!isLeftovers && !isTemporaryOverride) {
        const { data, error: bankError } = await from('meal_recipe_library').upsert(payload, { onConflict: 'recipe_key' }).select().single();
        if (bankError) throw bankError;
        banked = data;
      }
      const completedAt = config.advanceWeekOnCook && markAsTried ? new Date().toISOString() : null;
      if (completedAt) {
        const { error: completedError } = await from('weekly_meals').update({ completed_at: completedAt }).eq('id', meal.id);
        if (completedError) throw completedError;
      } else {
        const { error: deleteError } = await from('weekly_meals').delete().eq('id', meal.id);
        if (deleteError) throw deleteError;
      }
      let nextQueue = queueRows;
      if (config.rotateOnCook && !isTemporaryOverride) {
        const rotationItem = queueRows.find(row => row.id === meal.queue_item_id)
          || queueRows.find(row => Number(row.day_number) === Number(meal.meal_number) && sameRecipe(row, meal))
          || queuedRecipe;
        if (rotationItem) {
          const rotatedPosition = nextQueuePosition(queueRows, meal.meal_number);
          const { error: queueError } = await from('meal_recipe_queue').update({ day_number: meal.meal_number, position: rotatedPosition }).eq('id', rotationItem.id);
          if (queueError) throw queueError;
          nextQueue = queueRows.map(row => row.id === rotationItem.id ? { ...row, day_number: meal.meal_number, position: rotatedPosition } : row);
        } else {
          const queuePayload = {
            title: meal.title.trim(), source_ref: meal.source_ref.trim(), ingredients: meal.ingredients, method: meal.method || '', servings: existing?.servings ?? meal.servings ?? null,
            extracted_at: meal.extracted_at, rating: meal.rating, notes: meal.notes || '',
          };
          const queued = await insertQueuedRecipe(queuePayload, meal.meal_number);
          nextQueue = queued.nextQueue;
        }
      } else if (!isTemporaryOverride && meal.queue_item_id) {
        if (config.capsule) {
          const rotatedPosition = nextQueuePosition(queueRows, meal.meal_number);
          const { error: queueError } = await from('meal_recipe_queue').update({ position: rotatedPosition }).eq('id', meal.queue_item_id);
          if (queueError) throw queueError;
          nextQueue = queueRows.map(row => row.id === meal.queue_item_id ? { ...row, position: rotatedPosition } : row);
        } else {
          const { error: queueError } = await from('meal_recipe_queue').delete().eq('id', meal.queue_item_id);
          if (queueError) throw queueError;
          nextQueue = queueRows.filter(row => row.id !== meal.queue_item_id);
        }
      }
      const front = queueForDay(nextQueue, meal.meal_number)[0];
      const replacementWeek = config.advanceWeekOnCook && markAsTried ? shiftWeek(activeWeek, 1) : activeWeek;
      const replacementDate = config.capsule
        ? (markAsTried ? addDays(meal.scheduled_for || defaultScheduledFor(meal.meal_number), 7) : meal.scheduled_for || defaultScheduledFor(meal.meal_number))
        : null;
      let nextMeal = { ...emptyMeal(meal.meal_number), week_of: replacementWeek, scheduled_for: replacementDate, tagsText: '', dirty: false };
      let keptExistingPlan = false;
      if (front && config.advanceWeekOnCook && markAsTried) {
        const { data: existingPlan, error: existingPlanError } = await from('weekly_meals')
          .select('*')
          .eq('week_of', replacementWeek)
          .eq('meal_number', meal.meal_number)
          .maybeSingle();
        if (existingPlanError) throw existingPlanError;
        keptExistingPlan = !!existingPlan;
      }
      if (front && !keptExistingPlan) {
        const replacementPayload = config.advanceWeekOnCook
          ? { ...queueMealPayload(front, replacementWeek, meal.meal_number, config.capsule ? replacementDate : null), completed_at: null }
          : queuedMealPayload(front, meal.meal_number, replacementDate);
        const { data: saved, error } = await from('weekly_meals').upsert(replacementPayload, { onConflict: 'week_of,meal_number' }).select().single();
        if (error) throw error;
        nextMeal = { ...saved, tagsText: recipeTagsFor(front, recipeTags).join(', '), dirty: false };
      }
      if (banked && (!isTemporaryOverride || overrideStored?.library_key === mealType)) setLibraryRecords(prev => [banked, ...prev.filter(r => r.recipe_key !== key)]);
      setQueueRows(nextQueue);
      setMeals(prev => prev.map((m, i) => i === index ? completedAt ? { ...m, completed_at: completedAt, dirty: false } : nextMeal : m));
      setGroceryGenerated(false);
      setToast(keptExistingPlan
        ? `${meal.title} made · next week’s ${config.singular} kept as planned`
        : config.capsule
          ? markAsTried ? `${meal.title} made · next ${config.singular} scheduled` : `${meal.title} skipped · next ${config.singular} scheduled`
          : config.advanceWeekOnCook ? `${meal.title} made · next dinner scheduled for the following week` : `${meal.title} marked as cooked`);
    } catch (e) { setMealErrors(prev => ({ ...prev, [index]: e.message || 'Could not record and rotate this recipe. Please retry.' })); }
    finally { setBusy(false); }
  }
  function startRecipeDrag(event, meal) {
    const key = recipeKey(meal);
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('application/x-meal-recipe', key);
    event.dataTransfer.setData('text/plain', meal.title);
    setDraggedRecipeKey(key);
  }
  function startScheduledMealDrag(event, meal) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-scheduled-meal', String(meal.meal_number));
    setDraggedMealNumber(meal.meal_number);
  }
  async function dropScheduledMeal(event) {
    event.preventDefault();
    const day = Number(event.dataTransfer.getData('application/x-scheduled-meal') || draggedMealNumber);
    setDraggedMealNumber(null); setLibraryDropActive(false);
    if (day >= 1 && day <= config.slotCount) await unscheduleMeal(day - 1);
  }
  function canDropRecipe(meal, tags, category) {
    return !meal.title.trim() && !meal.source_ref.trim() && matchesCategory(tags, category);
  }
  async function dropRecipe(event, day) {
    event.preventDefault();
    const key = event.dataTransfer.getData('application/x-meal-recipe') || draggedRecipeKey;
    const recipe = libraryRecipes.find(row => recipeKey(row) === key);
    setDraggedRecipeKey(''); setDropTarget(null);
    if (!recipe) return;
    const message = await duplicateMeal(recipe, day);
    if (message) setMealErrors(prev => ({ ...prev, [day - 1]: message }));
  }
  async function deleteLibraryRecipe(recipe) {
    if (busy || !window.confirm(`Delete ${recipe.title} from the recipe library, its queues and the current schedule?`)) return;
    setBusy(true);
    try {
      const stored = findStoredLibraryRecipe(libraryRecords, recipe);
      const source = stored || recipe;
      const key = source.recipe_key || recipeKey(source);
      const queuedCopies = queueRows.filter(row => sameRecipe(row, recipe));
      const scheduledCopies = meals.filter(meal => meal.id && !meal.completed_at && sameRecipe(meal, recipe));

      for (const queued of queuedCopies) {
        const { error } = await from('meal_recipe_queue').delete().eq('id', queued.id);
        if (error) throw error;
      }
      for (const scheduled of scheduledCopies) {
        const { error } = await from('weekly_meals').delete().eq('id', scheduled.id);
        if (error) throw error;
      }

      const queuedIds = new Set(queuedCopies.map(row => row.id));
      const nextQueue = queueRows.filter(row => !queuedIds.has(row.id));
      const replacements = new Map();
      for (const scheduled of scheduledCopies) {
        const day = scheduled.meal_number;
        const scheduledFor = scheduled.scheduled_for || defaultScheduledFor(day);
        let nextMeal = { ...emptyMeal(day), week_of: activeWeek, scheduled_for: scheduledFor, tagsText: '', dirty: false };
        const front = categoryFor(day)?.is_paused ? null : queueForDay(nextQueue, day)[0];
        if (front) {
          const { data: saved, error } = await from('weekly_meals').upsert(queuedMealPayload(front, day, scheduledFor), { onConflict: 'week_of,meal_number' }).select().single();
          if (error) throw error;
          nextMeal = { ...saved, tagsText: recipeTagsFor(front, recipeTags).join(', '), dirty: false };
        }
        replacements.set(day, nextMeal);
      }

      const payload = {
        recipe_key: key, title: source.title.trim(), source_ref: source.source_ref.trim(), ingredients: source.ingredients, method: source.method || '', servings: source.servings ?? null,
        extracted_at: source.extracted_at, rating: source.rating, notes: source.notes || '', cooked_at: source.cooked_at || new Date().toISOString(), has_been_cooked: !!source.has_been_cooked, is_deleted: true,
      };
      const { data: deleted, error } = await from('meal_recipe_library').upsert(payload, { onConflict: 'recipe_key' }).select().single();
      if (error) throw error;
      setLibraryRecords(prev => [deleted, ...prev.filter(row => row.recipe_key !== key)]);
      setQueueRows(nextQueue);
      setMeals(prev => prev.map(meal => replacements.get(meal.meal_number) || meal));
      setPastRows(prev => prev.filter(row => !scheduledCopies.some(meal => meal.id === row.id)));
      if (detailsRecipe && sameRecipe(detailsRecipe, recipe)) setDetailsRecipe(null);
      setGroceryGenerated(false);
      setToast(`${recipe.title} deleted from your library, queues and current schedule`);
    } catch (e) { setToast(e.message || 'Could not delete that recipe.'); }
    finally { setBusy(false); }
  }

  const groceryMeals = useMemo(() => meals.filter(meal => !meal.completed_at && !meal.dirty && (meal.is_override || !mealValidation(meal, parseTags(meal.tagsText), categories.find(category => category.day_number === meal.meal_number))) && Array.isArray(meal.ingredients) && meal.ingredients.length > 0), [meals, categories]);
  const allIngredients = useMemo(() => {
    const mainIngredients = groceryMeals.flatMap(meal => {
      if (!Array.isArray(meal.ingredients)) return [];
      const libraryRecipe = libraryRecords.find(recipe => !recipe.is_deleted && sameRecipe(recipe, meal));
      const queuedRecipe = queueRows.find(recipe => sameRecipe(recipe, meal));
      const recipeYield = normalizeServings(libraryRecipe?.servings) || normalizeServings(queuedRecipe?.servings) || normalizeServings(meal.servings);
      const servingsNeeded = normalizeServings(meal.servings) || recipeYield;
      const scale = recipeYield && servingsNeeded ? servingsNeeded / recipeYield : 1;
      return meal.ingredients.map(ingredient => ({
        ...ingredient,
        qty: ingredient.qty == null || !Number.isFinite(Number(ingredient.qty)) ? ingredient.qty : Number(ingredient.qty) * scale,
      }));
    });
    if (!config.hasSides) return mainIngredients;
    const optionNames = new Map(sideOptions.map(option => [option.id, option.name]));
    const scheduledDays = new Set(meals.filter(meal => !meal.dirty && meal.title?.trim() && (meal.is_override || !mealValidation(meal, parseTags(meal.tagsText), categories.find(category => category.day_number === meal.meal_number)))).map(meal => meal.meal_number));
    const sideIngredients = [...scheduledDays].flatMap(day => {
      const sides = daySides[day];
      return [sides?.side_one_id, sides?.side_two_id, sides?.side_three_id].flatMap(id => {
        const name = optionNames.get(id);
        return name ? [{ name, qty: null, unit: 'as needed' }] : [];
      });
    });
    return [...mainIngredients, ...sideIngredients];
  }, [groceryMeals, libraryRecords, queueRows, config.hasSides, meals, categories, sideOptions, daySides]);
  const ready = !loadingWeek && !loadError && !busy && (config.capsule || groceryMeals.length > 0);
  const groceryLines = useMemo(() => aggregateIngredients(allIngredients, mergeSuggestions), [allIngredients, mergeSuggestions]);
  const groceryText = groceryLines.join('\n');
  function generate() {
    if (!ready) return;
    setMergeSuggestions(buildMergeSuggestions(allIngredients)); setGroceryGenerated(true);
    setTimeout(() => document.getElementById('grocery')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }), 50);
  }
  async function copyList() {
    try { await navigator.clipboard.writeText(groceryText); setToast('Copied to clipboard'); }
    catch { setToast("Couldn't copy automatically"); }
  }
  const libraryRecipes = useMemo(() => {
    const recipes = new Map();
    const deletedRecipes = libraryRecords.filter(recipe => recipe.is_deleted);
    const deletedKeys = new Set(deletedRecipes.map(recipe => recipe.recipe_key));
    const savedMeals = meals.filter(meal => meal.id && !meal.dirty);
    [...pastRows, ...queueRows, ...savedMeals, ...libraryRecords.filter(recipe => !recipe.is_deleted)].forEach(recipe => {
      if (!recipe?.title?.trim() || !recipe?.source_ref?.trim()) return;
      const key = recipeKey(recipe);
      if (deletedKeys.has(key) || deletedRecipes.some(deleted => sameRecipe(deleted, recipe))) return;
      const identity = normalizedSourceRef(recipe.source_ref) || key;
      const matchingEntry = [...recipes.entries()].find(([, stored]) => sameRecipe(stored, recipe));
      const mapKey = matchingEntry?.[0] || identity;
      const previous = matchingEntry?.[1] || recipes.get(identity);
      recipes.set(mapKey, previous ? {
        ...previous,
        ...recipe,
        ingredients: recipe.ingredients?.length ? recipe.ingredients : previous.ingredients,
        method: recipe.method || previous.method || '',
        servings: recipe.servings ?? previous.servings ?? null,
        extracted_at: recipe.extracted_at || previous.extracted_at,
        notes: recipe.notes || previous.notes,
        rating: recipe.rating ?? previous.rating,
        has_been_cooked: recipe.has_been_cooked ?? previous.has_been_cooked ?? false,
        recipe_key: recipe.recipe_key || previous.recipe_key || key,
      } : { ...recipe, method: recipe.method || '', servings: recipe.servings ?? null, recipe_key: recipe.recipe_key || key });
    });
    return [...recipes.values()].sort((a, b) => a.title.localeCompare(b.title));
  }, [pastRows, queueRows, meals, libraryRecords]);
  const filteredLibraryRecipes = useMemo(() => {
    const q = librarySearch.trim().toLowerCase();
    return libraryRecipes.filter(recipe => {
      const tags = recipeTags[recipeKey(recipe)] || [];
      return !q || `${recipe.title} ${recipe.source_ref} ${tags.join(' ')}`.toLowerCase().includes(q);
    });
  }, [libraryRecipes, librarySearch, recipeTags]);
  const currentDetailsRecipe = detailsRecipe && (libraryRecipes.find(row => sameRecipe(row, detailsRecipe)) || detailsRecipe);

  function renderMealCard(meal, index, heading, nested = false) {
    const category = categoryFor(meal.meal_number);
    const completed = !!meal.completed_at;
    const paused = !!category?.is_paused;
    const queuedNext = queueForDay(queueRows, meal.meal_number)[0];
    const tags = parseTags(meal.tagsText);
    const match = meal.is_override || matchesCategory(tags, category);
    const draggedTags = recipeTags[draggedRecipeKey] || EMPTY_TAGS;
    const canDrop = !completed && !paused && !!draggedRecipeKey && canDropRecipe(meal, draggedTags, category);
    const scheduledDate = config.capsule ? meal.scheduled_for || dateForWeekdayName(activeWeek, calendarDayFor(meal.meal_number)) : dateForWeekDay(activeWeek, meal.meal_number);
    const usesLibraryPicker = config.libraryPicker || config.hasSides;
    const selectedLibraryRecipe = usesLibraryPicker ? libraryRecipes.find(recipe => sameRecipe(recipe, meal)) : null;
    const selectedMainValue = meal.override_type === 'leftovers' ? LEFTOVERS_KEY : selectedLibraryRecipe ? recipeKey(selectedLibraryRecipe) : '';
    const matchingLibraryRecipes = usesLibraryPicker ? libraryRecipes.filter(recipe => matchesCategory(recipeTags[recipeKey(recipe)] || [], category)) : EMPTY_TAGS;
    const mainRecipeChoices = selectedLibraryRecipe && !matchingLibraryRecipes.some(recipe => recipeKey(recipe) === recipeKey(selectedLibraryRecipe))
      ? [selectedLibraryRecipe, ...matchingLibraryRecipes]
      : matchingLibraryRecipes;
    return <details key={meal.meal_number} className={`meal${nested ? ' breakfastAudienceMeal' : ''}${completed ? ' isCompleted' : ''}${canDrop ? ' dropReady' : ''}${dropTarget === meal.meal_number ? ' dropActive' : ''}`}
      onDragOver={e => { if (canDrop) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDropTarget(meal.meal_number); } }}
      onDragLeave={() => setDropTarget(target => target === meal.meal_number ? null : target)}
      onDrop={e => canDrop && dropRecipe(e, meal.meal_number)}>
      <summary className="mealSummary"><div><h3 className="dayHeading">{heading || config.dayNames?.[meal.meal_number - 1] || `Day ${meal.meal_number}`}</h3><div className="mealDate">{formatMealDate(scheduledDate)}</div><div className="dayCategory">{completed ? config.completionStatus === 'tried' ? 'Tried record' : 'Cooked record' : paused ? 'Queue paused' : meal.override_type === 'leftovers' ? 'Leftovers' : meal.is_override ? 'Temporary library switch' : category?.name || 'Any recipe'}</div></div><div className={`mealSummaryValue${meal.title.trim() ? '' : ' isEmpty'}`}>{completed ? <><span className="completedLabel">✓ {config.completionStatus === 'tried' ? 'Tried' : 'Cooked'}</span>{meal.title.trim()}</> : paused ? 'Paused' : meal.title.trim() || 'Empty'}<span className="mealChevron" aria-hidden="true">⌄</span></div></summary>
      <div className="mealBody">
      {completed ? <><div className="plannerNotice cookedRecordNotice">{config.completionStatus === 'tried' ? 'Made' : 'Cooked'} on {formatCompletedDate(meal.completed_at)}. This record stays with this week even if the recipe is later removed from your library.</div><div className="dayActions"><button className="btn secondary" disabled={busy} onClick={() => setDetailsRecipe(meal)}>View recipe</button></div></> : paused ? <><div className="plannerNotice">Nothing is scheduled for {dayName(meal.meal_number)}. {queuedNext ? `${queuedNext.title} is still first in this queue.` : 'There are no recipes waiting in this queue.'}</div>{mealErrors[index] && <div className="saveError" role="alert">{mealErrors[index]}</div>}<div className="dayActions"><button className="btn" disabled={busy} onClick={() => setQueuePaused(index, false)}>Resume queue</button></div></> : <>
      {!meal.is_override && category?.accepted_tags.length > 0 && <div className="dayRequirement">Requires {category.accepted_tags.join(' or ')}</div>}
      {usesLibraryPicker && <div className="kidsLunchMainLabel">Main</div>}
      {config.capsule && !config.weekNavigation && <label className="tagField scheduleDateField">Scheduled date<input className="input" type="date" aria-label={`Day ${meal.meal_number} scheduled date`} value={meal.scheduled_for || ''} disabled={busy} onChange={e => updateMealField(index, 'scheduled_for', e.target.value)}/></label>}
      {usesLibraryPicker ? <div className="kidsLunchMainPicker">
        <label className="tagField">Main recipe<select className="input" aria-label={`${dayName(meal.meal_number)} Main recipe`} value={selectedMainValue} disabled={busy} onChange={event => chooseLibraryRecipeForDay(index, event.target.value)}><option value="">Choose from your recipe library…</option><option value={LEFTOVERS_KEY}>Leftovers</option>{mainRecipeChoices.map(recipe => <option key={recipeKey(recipe)} value={recipeKey(recipe)}>{recipe.title}</option>)}</select></label>
        <label className="tagField">Servings needed<input className="input" type="number" min="1" step="1" aria-label={`Day ${meal.meal_number} servings needed`} value={meal.servings ?? ''} disabled={busy} onChange={e => updateMealField(index, 'servings', normalizeServings(e.target.value))} placeholder="Servings needed"/></label>
        {!mainRecipeChoices.length && <div className="hint">Add a matching recipe in the Add a recipe section above.</div>}
      </div> : <div className="fields">
        <input className="input" aria-label={`Day ${meal.meal_number} meal title`} value={meal.title} disabled={busy} onChange={e => updateMealField(index, 'title', e.target.value)} placeholder="Meal title"/>
        <input className="input" aria-label={`Day ${meal.meal_number} source`} value={meal.source_ref} disabled={busy} onChange={e => updateMealField(index, 'source_ref', e.target.value)} placeholder="Source — e.g. Cookish p.47 or URL"/>
        <label className="tagField">Servings needed<input className="input" type="number" min="1" step="1" aria-label={`Day ${meal.meal_number} servings needed`} value={meal.servings ?? ''} disabled={busy} onChange={e => updateMealField(index, 'servings', normalizeServings(e.target.value))} placeholder="Servings needed"/></label>
      </div>}
      {config.hasSides && <div className="kidsLunchSides">
        <label className="tagField">Side 1 · Fruit<select className="input" aria-label={`${dayName(meal.meal_number)} Side 1`} value={daySides[meal.meal_number]?.side_one_id || ''} disabled={busy} onChange={event => saveDaySide(meal.meal_number, 'side_one_id', event.target.value)}><option value="">Choose fruit…</option>{sideOptions.filter(option => option.side_type === 'fruit').map(option => <option key={option.id} value={option.id}>{option.name}</option>)}</select></label>
        <label className="tagField">Side 2 · Savory<select className="input" aria-label={`${dayName(meal.meal_number)} Side 2`} value={daySides[meal.meal_number]?.side_two_id || ''} disabled={busy} onChange={event => saveDaySide(meal.meal_number, 'side_two_id', event.target.value)}><option value="">Choose savory side…</option>{sideOptions.filter(option => option.side_type === 'savory').map(option => <option key={option.id} value={option.id}>{option.name}</option>)}</select></label>
        <label className="tagField">Side 3 · Optional<select className="input" aria-label={`${dayName(meal.meal_number)} Side 3`} value={daySides[meal.meal_number]?.side_three_id || ''} disabled={busy} onChange={event => saveDaySide(meal.meal_number, 'side_three_id', event.target.value)}><option value="">No optional item</option>{sideOptions.filter(option => option.side_type === 'optional').map(option => <option key={option.id} value={option.id}>{option.name}</option>)}</select></label>
      </div>}
      {!usesLibraryPicker && <label className="tagField">Recipe tags (comma-separated)<input className="input" aria-label={`Day ${meal.meal_number} recipe tags`} value={meal.tagsText} disabled={busy} onChange={e => updateMealField(index, 'tagsText', e.target.value)} placeholder="e.g. soup, instant pot, vegetarian"/></label>}
      {!config.hasSides && tags.length > 0 && <div className="tagChips">{tags.map(tag => <span className="tagChip" key={tag}>{tag}</span>)}</div>}
      {!match && <div className="saveError">Add a recipe tagged {category.accepted_tags.join(' or ')} for this day.</div>}
      {mealErrors[index] && <div className="saveError" role="alert">{mealErrors[index]}</div>}
      <div className="dayActions"><span className="small">{meal.dirty ? 'Unsaved changes' : meal.id ? 'Saved' : usesLibraryPicker ? 'Choose a main recipe from your library.' : 'Add a title, source and any required tags.'}{meal.ingredients?.length > 0 && ` · ✓ ${meal.ingredients.length} ingredients loaded`}</span>
        <button className="btn ghost" disabled={busy || !match || !meal.title.trim() || !meal.source_ref.trim() || (!meal.dirty && !!meal.id)} onClick={() => saveMeal(index)}>Save meal</button>
        <button className="btn secondary" disabled={busy || !meal.id || meal.dirty} onClick={() => setDetailsRecipe(libraryRecords.find(recipe => !recipe.is_deleted && sameRecipe(recipe, meal)) || meal)}>View recipe</button>
        {!config.hasSides && <button className="btn secondary" disabled={busy || meal.dirty || meal.is_override} onClick={() => setSwitchDay(meal.meal_number)}>Switch</button>}
        <button className="btn secondary" disabled={busy || !meal.id || meal.dirty} onClick={() => unscheduleMeal(index)}>Unschedule</button>
        <button className="btn secondary" disabled={busy || meal.dirty || meal.is_override} onClick={() => setQueuePaused(index, true)}>Pause queue</button>
        {config.capsule && <button className="btn secondary" disabled={busy || !meal.id || meal.dirty} onClick={() => markCooked(index, false)}>Skip · rotate</button>}
        <button className="btn cookedBtn" disabled={busy || !meal.id || meal.dirty} onClick={() => markCooked(index)}>{config.completionLabel || (config.capsule ? 'Made · rotate' : 'Mark cooked')}</button>
        {meal.id && !meal.dirty && <span className="dragHint scheduledDragHint" draggable={!busy} onDragStart={e => startScheduledMealDrag(e, meal)} onDragEnd={() => { setDraggedMealNumber(null); setLibraryDropActive(false); }}>Drag to library</span>}
      </div>
      </>}
      </div>
    </details>;
  }

  function renderCapsuleDays() {
    return <>{config.dayGroups.map(day => {
      if (day.entries.length === 1 && !day.entries[0].fixed) {
        const entry = day.entries[0];
        return renderMealCard(meals[entry.slot - 1], entry.slot - 1, day.name);
      }
      return <details className="breakfastDayGroup" key={day.name}>
        <summary className="mealSummary"><h3 className="dayHeading">{day.name}</h3><div className="mealDate">{formatMealDate(config.weekNavigation ? dateForWeekdayName(activeWeek, day.name) : meals[day.entries.find(entry => !entry.fixed)?.slot - 1]?.scheduled_for)}</div><div className="breakfastDayPreview">{day.entries.map(entry => {
          const title = entry.fixed ? entry.category : meals[entry.slot - 1].title.trim() || 'Empty';
          return <span key={entry.label}>{entry.label} · {title}</span>;
        })}<span className="mealChevron" aria-hidden="true">⌄</span></div></summary>
        <div className="breakfastDayBody">{day.entries.map(entry => entry.fixed
          ? <details className="meal breakfastAudienceMeal breakfastFixedMeal" key={entry.label}><summary className="mealSummary"><div><h3 className="dayHeading">{entry.label}</h3><div className="dayCategory">{entry.category}</div></div><div className="mealSummaryValue">{entry.summary}<span className="mealChevron" aria-hidden="true">⌄</span></div></summary><div className="mealBody cerealMessage">{entry.message}</div></details>
          : renderMealCard(meals[entry.slot - 1], entry.slot - 1, entry.label, true))}</div>
      </details>;
    })}</>;
  }

  return <div className="meal-planner"><div className="app"><div className="shell">
    <header className="plannerHeader">
      {onBack && <button type="button" className="plannerBack" onClick={onBack} aria-label={`Back to ${backLabel}`}>‹ {backLabel}</button>}
      <div className="plannerMonth">{config.capsule ? `The ${config.singular} rotation` : new Date().toLocaleDateString('en-GB', {month:'long', year:'numeric'})}</div>
      <div className="plannerTitleRow">
        <h1 className="brand">{config.title}<span className="brandDot">.</span></h1>
        <div className="plannerHeaderActions"><button className="categoryToggle" disabled={busy || loadingWeek || !!loadError} aria-expanded={queueOpen} onClick={() => setQueueOpen(true)}>Manage queues{queueRows.length ? ` · ${queueRows.length}` : ''}</button>{config.hasSides && <button className="categoryToggle" disabled={busy || loadingWeek || !!loadError} aria-expanded={sideOptionsOpen} onClick={() => setSideOptionsOpen(true)}>Edit sides</button>}<button className="categoryToggle" disabled={busy || loadingWeek || !!loadError} aria-expanded={settingsOpen} aria-controls="category-editor" onClick={() => setSettingsOpen(true)}>Edit categories</button></div>
      </div>
      {!config.capsule && <div className="sub">Seven dinners, your day categories, one grocery list.</div>}
    </header>
    {loadError && <div className="plannerNotice" role="alert">{loadError} <button className="btn secondary" onClick={() => setReload(n => n + 1)}>Retry</button></div>}
    <section className="card"><RecipeImporter categories={categories} onImport={importRecipe} onManual={() => setManualOpen(true)} busy={busy} dayNames={config.dayNames} autoQueue={config.autoQueue}/></section>
    <section className="card">
      <div className="sectionHead"><h2 className="sectionTitle">{config.weekNavigation ? `This week's ${config.title.toLowerCase()}` : config.capsule ? `Your ${config.singular} rotation` : "This week's meals"}</h2>{(!config.capsule || config.weekNavigation) && <div className="weekNav"><button className="iconBtn" aria-label="Previous week" disabled={busy || loadingWeek} onClick={() => changeWeek(-1)}>‹</button><div className="weekLabel">{formatWeekLabel(activeWeek)}</div><button className="iconBtn" aria-label="Next week" disabled={busy || loadingWeek} onClick={() => changeWeek(1)}>›</button></div>}</div>
      {loadingWeek ? <div className="empty">{config.capsule ? `Loading ${config.title.toLowerCase()}…` : 'Loading week…'}</div> : !loadError && (config.capsule ? renderCapsuleDays() : meals.map((meal, index) => renderMealCard(meal, index)))}
      <button className="btn generate" onClick={generate} disabled={!ready}>Generate grocery list</button>
      {!ready && <div className="hint">Save at least one {config.singular} with ingredients to generate your list.</div>}
    </section>
    {groceryGenerated && ready && <section className="card" id="grocery">
      <div className="rowBetween"><div><h2 className="sectionTitle">Grocery list</h2><div className="small">Plain text, ready for iOS Reminders.</div></div><button className="btn copyBtn" onClick={copyList}>Copy</button></div>
      {mergeSuggestions.length > 0 && <div className="mergeBox"><div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>Suggested merges — confirm these</div>{mergeSuggestions.map(s => <label className="mergeRow" key={s.id}><span><b>{s.variants.join(' + ')}</b> → {s.canonical}</span><input className="toggle" type="checkbox" checked={s.enabled} onChange={() => setMergeSuggestions(prev => prev.map(x => x.id === s.id ? { ...x, enabled: !x.enabled } : x))}/></label>)}</div>}
      <div className="groceryBox">{groceryText || (config.capsule ? `No ingredients are loaded for the scheduled ${config.title.toLowerCase()} yet.` : '')}</div>
    </section>}
    <section className={`card${draggedMealNumber ? ' libraryDropReady' : ''}${libraryDropActive ? ' libraryDropActive' : ''}`} id="recipe-library" onDragOver={event => { if (draggedMealNumber) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setLibraryDropActive(true); } }} onDragLeave={() => setLibraryDropActive(false)} onDrop={event => draggedMealNumber && dropScheduledMeal(event)}>
      <div className="rowBetween"><h2 className="sectionTitle">Recipe library</h2><button className="btn ghost" aria-expanded={libraryOpen} disabled={loadingWeek || !!loadError} onClick={() => setLibraryOpen(v => !v)}>{libraryOpen ? 'Hide library' : 'Browse library'}</button></div>
      {libraryOpen && !loadingWeek && !loadError && <div className="recipeLibrary"><input className="input search" aria-label="Search recipe library" value={librarySearch} onChange={e => setLibrarySearch(e.target.value)} placeholder="Search by recipe, source or tag…"/>{filteredLibraryRecipes.length === 0 ? <div className="empty">{librarySearch ? 'No recipes match your search.' : 'Recipes you save or import will appear here.'}</div> : <div className="pastMeals">{filteredLibraryRecipes.map(recipe => <RecipeCard key={recipe.recipe_key} meal={recipe} tags={recipeTags[recipeKey(recipe)] || EMPTY_TAGS} scheduledDays={recipeDays(meals, recipe, 'meal_number')} queuedDays={recipeDays(queueRows, recipe, 'day_number')} onTagsSaved={savePastTags} onToggleCooked={toggleCookedStatus} cookedBusy={cookedUpdatingKey === recipeKey(recipe)} onTogglePrep={togglePrepStatus} prepBusy={prepUpdatingKey === recipeKey(recipe)} showPrepStatus onOpenDetails={setDetailsRecipe} onUse={useLibraryRecipe} onQueue={queueLibraryRecipe} onDelete={deleteLibraryRecipe} busy={busy} draggable onDragStart={startRecipeDrag} onDragEnd={() => { setDraggedRecipeKey(''); setDropTarget(null); }} statusMode={config.completionStatus || (config.capsule ? 'tried' : 'cooked')}/>)}</div>}</div>}
    </section>
  </div></div>{(toast || queueOpen || settingsOpen || sideOptionsOpen || switchDay !== null || detailsRecipe || manualOpen) && createPortal(<div className="meal-planner">
    {queueOpen && <QueueManager queue={queueRows} categories={categories} tagMap={recipeTags} busy={busy} onClose={() => setQueueOpen(false)} onTagsSaved={savePastTags} onMove={moveQueueItem} onBump={bumpQueueItem} dayNames={config.dayNames} meals={meals} rotating={config.capsule} mealLabel={config.singular}/>}
    {settingsOpen && <div className="modalBack" role="dialog" aria-modal="true" aria-label="Edit day categories"><div className="modal categoryModal" id="category-editor"><div className="modalHead"><h2 className="sectionTitle">Day categories</h2><button type="button" className="iconBtn" aria-label="Close categories" onClick={() => setSettingsOpen(false)}>×</button></div><CategoryEditor categories={categories} onSave={saveCategories} busy={busy} dayNames={config.dayNames}/></div></div>}
    {sideOptionsOpen && <div className="modalBack" role="dialog" aria-modal="true" aria-label="Edit lunch sides"><div className="modal categoryModal"><div className="modalHead"><h2 className="sectionTitle">Kids lunch sides</h2><button type="button" className="iconBtn" aria-label="Close sides" onClick={() => setSideOptionsOpen(false)}>×</button></div><SideOptionsEditor options={sideOptions} onSave={saveSideOptions} busy={busy}/></div></div>}
    {switchDay !== null && <SwitchMealModal day={switchDay} library={switchLibraryRecords} busy={busy || switchLibraryLoading} onClose={() => setSwitchDay(null)} onSave={switchMeal} rotating={config.capsule}/>}
    {currentDetailsRecipe && <RecipeDetailsModal recipe={currentDetailsRecipe} tags={recipeTags[recipeKey(currentDetailsRecipe)] || EMPTY_TAGS} scheduledDays={recipeDays(meals, currentDetailsRecipe, 'meal_number')} queuedDays={recipeDays(queueRows, currentDetailsRecipe, 'day_number')} busy={busy} cookedBusy={cookedUpdatingKey === recipeKey(currentDetailsRecipe)} prepBusy={prepUpdatingKey === recipeKey(currentDetailsRecipe)} onTagsSaved={savePastTags} onToggleCooked={toggleCookedStatus} onTogglePrep={togglePrepStatus} showPrepStatus onClose={() => setDetailsRecipe(null)} onSave={saveRecipeDetails} statusMode={config.completionStatus || (config.capsule ? 'tried' : 'cooked')} readOnly={!!detailsRecipe?.completed_at}/>}
    {manualOpen && <ManualRecipeModal busy={busy} onClose={() => setManualOpen(false)} onSave={saveManualRecipe} autoQueue={config.autoQueue}/>}
    {toast && <div className="toast" role="status">{toast}</div>}
  </div>, document.body)}</div>;
}
export function SelectionPlannerWorkspace({ mealType, onBack, backLabel = 'Meal Planner', onDirtyChange } = {}) {
  const config = PLANNER_CONFIG[mealType];
  const from = table => sb.from(config.tables[table]);
  const [library, setLibrary] = useState([]);
  const [tags, setTags] = useState({});
  const [selectedKeys, setSelectedKeys] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [detailsRecipe, setDetailsRecipe] = useState(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [groceryGenerated, setGroceryGenerated] = useState(false);
  const [mergeSuggestions, setMergeSuggestions] = useState([]);
  const [reload, setReload] = useState(0);
  useEffect(() => { onDirtyChange?.(busy || !!detailsRecipe || manualOpen); return () => onDirtyChange?.(false); }, [busy, detailsRecipe, manualOpen, onDirtyChange]);
  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError('');
    Promise.all([
      from('meal_recipe_library').select('*').order('cooked_at', { ascending: false }),
      from('meal_recipe_tags').select('*'),
      from('prep_selections').select('*').order('selected_at'),
    ]).then(results => {
      if (cancelled) return;
      const failed = results.find(result => result.error);
      if (failed) throw failed.error;
      setLibrary((results[0].data || []).filter(recipe => !recipe.is_deleted));
      setTags(Object.fromEntries((results[1].data || []).map(row => [row.recipe_key, parseTags(row.tags)])));
      setSelectedKeys((results[2].data || []).map(row => row.recipe_key));
    }).catch(reason => { if (!cancelled) setError(reason.message || 'Could not load this recipe library.'); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [reload]);
  const tagOptions = useMemo(() => [...new Set(Object.values(tags).flat())].sort(), [tags]);
  const filtered = useMemo(() => library.filter(recipe => {
    const recipeTags = tags[recipeKey(recipe)] || [];
    const haystack = `${recipe.title} ${recipe.source_ref} ${recipeTags.join(' ')}`.toLowerCase();
    return (!search.trim() || haystack.includes(search.trim().toLowerCase())) && (!tagFilter || recipeTags.includes(tagFilter));
  }).sort((a, b) => a.title.localeCompare(b.title)), [library, tags, search, tagFilter]);
  const selectedRecipes = selectedKeys.map(key => library.find(recipe => recipeKey(recipe) === key)).filter(Boolean);
  const selectedIngredients = selectedRecipes.flatMap(recipe => Array.isArray(recipe.ingredients) ? recipe.ingredients : []);
  const groceryText = aggregateIngredients(selectedIngredients, mergeSuggestions).join('\n');
  async function importRecipe(url) {
    setBusy(true); setError('');
    try {
      const { data, error: importError } = await sb.functions.invoke('meal-recipe-intake', { body: { url, destination: 'library', mealType: config.intakeType } });
      if (importError) throw new Error(await extractionErrorMessage(importError));
      if (!data?.ok) throw new Error(data?.error || 'Could not import this recipe.');
      setReload(value => value + 1); return '';
    } catch (reason) { return reason.message || 'Could not import this recipe.'; }
    finally { setBusy(false); }
  }
  async function saveManual(recipe) {
    setBusy(true);
    try {
      const key = recipeKey(recipe);
      const existing = library.find(row => recipeKey(row) === key);
      const now = new Date().toISOString();
      const { error: tagError } = await from('meal_recipe_tags').upsert({ recipe_key: key, tags: recipe.tags });
      if (tagError) throw tagError;
      const payload = { recipe_key: key, title: recipe.title, source_ref: recipe.source_ref, ingredients: recipe.ingredients, method: recipe.method || '', servings: recipe.servings ?? null, extracted_at: null, rating: existing?.rating ?? null, notes: existing?.notes || '', cooked_at: existing?.cooked_at || now, has_been_cooked: !!existing?.has_been_cooked, requires_prep: !!recipe.requires_prep, is_deleted: false };
      const { data, error: saveError } = await from('meal_recipe_library').upsert(payload, { onConflict: 'recipe_key' }).select().single();
      if (saveError) throw saveError;
      setLibrary(current => [data, ...current.filter(row => recipeKey(row) !== key)]); setTags(current => ({ ...current, [key]: recipe.tags })); setManualOpen(false); return '';
    } catch (reason) { return reason.message || 'Could not save that recipe.'; }
    finally { setBusy(false); }
  }
  async function saveTags(recipe, nextTags) {
    const key = recipeKey(recipe);
    const { error: saveError } = await from('meal_recipe_tags').upsert({ recipe_key: key, tags: nextTags });
    if (saveError) return saveError.message;
    setTags(current => ({ ...current, [key]: nextTags })); return '';
  }
  async function saveDetails(recipe, details) {
    setBusy(true);
    try {
      const oldKey = recipeKey(recipe);
      const title = details.title.trim(); const source = details.source_ref.trim();
      const collision = library.find(row => recipeKey(row) !== oldKey && row.source_ref.trim() === source);
      if (collision) throw new Error(`That source is already used by ${collision.title}.`);
      const payload = { ...recipe, recipe_key: oldKey, title, source_ref: source, ingredients: details.ingredients, method: details.method || '', servings: details.servings ?? null, is_deleted: false };
      const { data, error: saveError } = await from('meal_recipe_library').upsert(payload, { onConflict: 'recipe_key' }).select().single();
      if (saveError) throw saveError;
      setLibrary(current => [data, ...current.filter(row => recipeKey(row) !== oldKey)]); setDetailsRecipe(null); setGroceryGenerated(false); return '';
    } catch (reason) { return reason.message || 'Could not save recipe details.'; }
    finally { setBusy(false); }
  }
  async function toggleSelection(recipe) {
    const key = recipeKey(recipe); setBusy(true);
    try {
      if (selectedKeys.includes(key)) {
        const { error: removeError } = await from('prep_selections').delete().eq('recipe_key', key);
        if (removeError) throw removeError;
        setSelectedKeys(current => current.filter(value => value !== key));
      } else {
        const { error: addError } = await from('prep_selections').upsert({ recipe_key: key, selected_at: new Date().toISOString() }, { onConflict: 'recipe_key' });
        if (addError) throw addError;
        setSelectedKeys(current => [...current, key]);
      }
      setGroceryGenerated(false);
    } catch (reason) { setError(reason.message || 'Could not update the Prep List.'); }
    finally { setBusy(false); }
  }
  async function deleteRecipe(recipe) {
    if (!window.confirm(`Delete ${recipe.title} from this library?`)) return;
    setBusy(true);
    try {
      const key = recipeKey(recipe);
      await from('prep_selections').delete().eq('recipe_key', key);
      const { error: deleteError } = await from('meal_recipe_library').update({ is_deleted: true }).eq('recipe_key', key);
      if (deleteError) throw deleteError;
      setLibrary(current => current.filter(row => recipeKey(row) !== key)); setSelectedKeys(current => current.filter(value => value !== key));
    } catch (reason) { setError(reason.message || 'Could not delete that recipe.'); }
    finally { setBusy(false); }
  }
  function generate() { setMergeSuggestions(buildMergeSuggestions(selectedIngredients)); setGroceryGenerated(true); }
  return <div className="meal-planner"><div className="app"><div className="shell">
    <header className="plannerHeader"><button type="button" className="plannerBack" aria-label={`Back to ${backLabel}`} onClick={onBack}>‹ {backLabel}</button><div className="plannerMonth">Choose what to prepare</div><h1 className="brand">{config.title}<span className="brandDot">.</span></h1></header>
    {error && <div className="plannerNotice" role="alert">{error}</div>}
    <section className="card prepRibbon"><div className="rowBetween"><div><div className="plannerMonth">Prep List</div><h2 className="sectionTitle">Selected recipes</h2></div><button className="btn" disabled={!selectedRecipes.length || busy} onClick={generate}>Generate grocery list</button></div>
      {!selectedRecipes.length ? <div className="empty">Tick recipes in the library to build this Prep List.</div> : <div className="prepSelections">{selectedRecipes.map(recipe => <div className="prepSelection" key={recipeKey(recipe)}><span>{recipe.title}</span><div><button className="btn ghost" onClick={() => setDetailsRecipe(recipe)}>View recipe</button><button className="dangerBtn" aria-label={`Remove ${recipe.title} from Prep List`} onClick={() => toggleSelection(recipe)}>×</button></div></div>)}</div>}
    </section>
    {groceryGenerated && <section className="card" id="grocery"><h2 className="sectionTitle">Grocery list</h2>{mergeSuggestions.length > 0 && <div className="mergeBox">{mergeSuggestions.map(suggestion => <label className="mergeRow" key={suggestion.id}><span><b>{suggestion.variants.join(' + ')}</b> → {suggestion.canonical}</span><input type="checkbox" checked={suggestion.enabled} onChange={() => setMergeSuggestions(current => current.map(item => item.id === suggestion.id ? { ...item, enabled: !item.enabled } : item))}/></label>)}</div>}<div className="groceryBox">{groceryText || 'The selected recipes do not have ingredients yet.'}</div></section>}
    <section className="card"><RecipeImporter onImport={importRecipe} onManual={() => setManualOpen(true)} busy={busy} libraryOnly/></section>
    <section className="card" id="recipe-library"><div className="rowBetween"><h2 className="sectionTitle">Recipe library</h2><div className="libraryFilters"><select className="input" aria-label="Filter library by tag" value={tagFilter} onChange={event => setTagFilter(event.target.value)}><option value="">All tags</option>{tagOptions.map(tag => <option key={tag} value={tag}>{tag}</option>)}</select></div></div>
      <input className="input search" aria-label="Search recipe library" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search by recipe, source or tag…"/>
      {loading ? <div className="empty">Loading recipes…</div> : <div className="pastMeals">{filtered.map(recipe => { const selected = selectedKeys.includes(recipeKey(recipe)); return <div className="recipeCard" key={recipeKey(recipe)}><div className="recipeCardHead"><div><h4>{recipe.title}</h4><div className="small">{recipe.source_ref}</div></div><label className="prepTick"><input type="checkbox" checked={selected} disabled={busy} onChange={() => toggleSelection(recipe)}/><span>{selected ? 'On Prep List' : 'Add to Prep List'}</span></label></div><div className="tagChips">{(tags[recipeKey(recipe)] || []).map(tag => <span className="tagChip" key={tag}>{tag}</span>)}</div><div className="dayActions"><button className="btn secondary" onClick={() => setDetailsRecipe(recipe)}>View recipe</button><button className="btn dangerOutline" onClick={() => deleteRecipe(recipe)}>Delete</button></div></div>; })}</div>}
    </section>
  </div></div>{(detailsRecipe || manualOpen) && createPortal(<div className="meal-planner">{detailsRecipe && <RecipeDetailsModal recipe={detailsRecipe} tags={tags[recipeKey(detailsRecipe)] || []} scheduledDays={[]} queuedDays={[]} busy={busy} cookedBusy={false} onTagsSaved={saveTags} onToggleCooked={async () => ''} onClose={() => setDetailsRecipe(null)} onSave={saveDetails} showCookedStatus={false}/>} {manualOpen && <ManualRecipeModal busy={busy} onClose={() => setManualOpen(false)} onSave={saveManual} libraryOnly/>}</div>, document.body)}</div>;
}

const EMPTY_TAGS = [];

function viewFromHash() {
  if (window.location.hash === '#meal-planner/breakfasts') return 'breakfast';
  if (window.location.hash === '#meal-planner/lunches/kids') return 'kids_lunch';
  if (window.location.hash === '#meal-planner/lunches/adults') return 'lunch';
  if (window.location.hash === '#meal-planner/lunches') return 'lunch-home';
  if (window.location.hash === '#meal-planner/dinners') return 'dinner';
  if (window.location.hash === '#meal-planner/sides') return 'sides';
  if (window.location.hash === '#meal-planner/treats') return 'treats';
  return null;
}

function plannerHash(view) {
  if (view === 'breakfast') return '#meal-planner/breakfasts';
  if (view === 'lunch-home') return '#meal-planner/lunches';
  if (view === 'lunch') return '#meal-planner/lunches/adults';
  if (view === 'kids_lunch') return '#meal-planner/lunches/kids';
  if (view === 'sides') return '#meal-planner/sides';
  if (view === 'treats') return '#meal-planner/treats';
  return '#meal-planner/dinners';
}

export function TodayAtGlance({ displayOnly = false, refresh = 0 } = {}) {
  const [items, setItems] = useState([]);
  const [detailsRecipe, setDetailsRecipe] = useState(null);
  const [status, setStatus] = useState("loading");
  const [selectedDate, setSelectedDate] = useState(() => localISODate(new Date()));
  const displayDate = displayOnly ? localISODate(new Date()) : selectedDate;
  const date = localDate(displayDate) || new Date();
  const dayIndex = date.getDay() || 7;
  const day = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][dayIndex - 1];
  const isToday = selectedDate === localISODate(new Date());
  function moveDate(amount) { setSelectedDate(current => addDays(current, amount)); }
  useEffect(() => {
    let cancelled = false;
    setStatus("loading");
    const breakfastSlots = BREAKFAST_SLOTS.filter(slot => slot.day_name === day).map(slot => slot.day_number);
    Promise.all([
      sb.from('breakfast_weekly_meals').select('*').eq('week_of', isoWeek(date)).eq('scheduled_for', displayDate).order('meal_number'),
      sb.from('kids_lunch_weekly_meals').select('*').eq('week_of', isoWeek(date)).eq('scheduled_for', displayDate).order('meal_number'),
      sb.from('weekly_meals').select('*').eq('week_of', isoWeek(date)).eq('meal_number', dayIndex).order('meal_number'),
      sb.from('breakfast_day_pauses').select('*').eq('week_of', isoWeek(date)).eq('is_paused', true),
      sb.from('kids_lunch_day_pauses').select('*').eq('week_of', isoWeek(date)).eq('is_paused', true),
      sb.from('meal_day_pauses').select('*').eq('week_of', isoWeek(date)).eq('is_paused', true),
    ]).then(results => {
      if (cancelled) return;
      const failed = results.find(result => result.error);
      if (failed) throw failed.error;
      const pausedBreakfastSlots = new Set((results[3].data || []).map(row => Number(row.day_number)));
      const pausedLunchDays = new Set((results[4].data || []).map(row => Number(row.day_number)));
      const pausedDinnerDays = new Set((results[5].data || []).map(row => Number(row.day_number)));
      const breakfast = (results[0].data || []).filter(meal => meal.scheduled_for === displayDate && breakfastSlots.includes(Number(meal.meal_number)) && !pausedBreakfastSlots.has(Number(meal.meal_number))).map(meal => ({ label: BREAKFAST_SLOTS.find(slot => slot.day_number === Number(meal.meal_number))?.audience === 'shared' ? 'Breakfast' : `Breakfast · ${BREAKFAST_SLOTS.find(slot => slot.day_number === Number(meal.meal_number))?.audience}`, title: meal.title, recipe: meal }));
      if (day === 'Friday') breakfast.push({ label: 'Breakfast · kids', title: 'Cereal' });
      const lunch = pausedLunchDays.has(dayIndex) ? [] : (results[1].data || []).filter(meal => meal.scheduled_for === displayDate && Number(meal.meal_number) === dayIndex).map(meal => ({ label: 'Kids lunch', title: meal.title, recipe: meal }));
      const dinner = pausedDinnerDays.has(dayIndex) ? [] : (results[2].data || []).filter(meal => meal.week_of === isoWeek(date) && Number(meal.meal_number) === dayIndex).map(meal => ({ label: 'Dinner', title: meal.title, recipe: meal }));
      setStatus("ready");
      setItems([...breakfast, ...lunch, ...dinner].filter(item => item.title));
    }).catch(() => { if (!cancelled) { setItems([]); setStatus("error"); } });
    return () => { cancelled = true; };
  }, [displayDate, day, dayIndex, refresh]);
  if (displayOnly) return (
    <section className="kitchen-panel">
      <h2>Today’s meals</h2>
      {status === "loading" && !items.length ? <p>Loading meals…</p>
        : status === "error" ? <p>Meals are temporarily unavailable.</p>
        : items.length ? <dl className="kitchen-meals">{items.map(({label, title}, index) => (
          <div key={index}><dt>{label}</dt><dd>{title}</dd></div>
        ))}</dl> : <p>No meals scheduled today.</p>}
    </section>
  );
  return <><section className="card todayFood"><div className="todayFoodHeader"><div><div className="plannerMonth">{day} at a glance · {formatMealDate(selectedDate, { year: 'numeric' })}</div><h2 className="sectionTitle">{isToday ? 'Today’s food' : 'Food for this date'}</h2></div><div className="dayAtGlanceControls"><button type="button" className="iconBtn" aria-label="Previous date" onClick={() => moveDate(-1)}>‹</button><input className="input" type="date" aria-label="Choose date for meal overview" value={selectedDate} onChange={event => event.target.value && setSelectedDate(event.target.value)}/><button type="button" className="iconBtn" aria-label="Next date" onClick={() => moveDate(1)}>›</button>{!isToday && <button type="button" className="btn ghost" onClick={() => setSelectedDate(localISODate(new Date()))}>Today</button>}</div></div>{items.length ? <div className="todayFoodGrid">{items.map((item, index) => item.recipe ? <button type="button" className={`todayFoodItem${item.recipe.completed_at ? ' isCompleted' : ''}`} aria-label={`View recipe: ${item.title}`} onClick={() => setDetailsRecipe(item.recipe)} key={`${item.label}-${index}`}><span>{item.label}</span><strong>{item.title}</strong></button> : <div className="todayFoodItem" key={`${item.label}-${index}`}><span>{item.label}</span><strong>{item.title}</strong></div>)}</div> : <div className="empty">Nothing is assigned for {isToday ? 'today' : 'this date'} yet.</div>}</section>{detailsRecipe && createPortal(<div className="meal-planner"><RecipeDetailsModal recipe={detailsRecipe} tags={EMPTY_TAGS} scheduledDays={EMPTY_TAGS} queuedDays={EMPTY_TAGS} busy={false} cookedBusy={false} onTagsSaved={async () => ''} onToggleCooked={async () => ''} onClose={() => setDetailsRecipe(null)} onSave={async () => ''} showCookedStatus={false} readOnly/></div>, document.body)}</>;
}

function DefrostToday() {
  const targetDate = addDays(localISODate(new Date()), 2);
  const [items, setItems] = useState([]);
  const [completions, setCompletions] = useState([]);
  const [busyKeys, setBusyKeys] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [detailsRecipe, setDetailsRecipe] = useState(null);
  const isCompleted = item => completions.some(row => row.meal_type === item.mealType && row.week_of === item.weekOf && Number(row.meal_number) === item.mealNumber && row.recipe_key === item.recipeKey);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError('');
    Promise.all([
      loadMealPlanTasks(sb, targetDate, targetDate),
      sb.from('weekly_defrost_completions').select('*').eq('scheduled_for', targetDate),
    ]).then(([snapshot, completionResult]) => {
      if (cancelled) return;
      if (completionResult.error) throw completionResult.error;
      setItems(snapshot.defrost); setCompletions(completionResult.data || []);
    }).catch(reason => { if (!cancelled) setError(reason.message || 'Could not load the defrost checklist.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [targetDate]);

  async function toggleCompleted(item) {
    const key = mealTaskKey(item);
    if (busyKeys.has(key)) return;
    setBusyKeys(current => new Set(current).add(key)); setError('');
    try {
      if (isCompleted(item)) {
        const { error: removeError } = await sb.from('weekly_defrost_completions').delete()
          .eq('meal_type', item.mealType).eq('week_of', item.weekOf).eq('meal_number', item.mealNumber).eq('recipe_key', item.recipeKey);
        if (removeError) throw removeError;
        setCompletions(current => current.filter(row => !(row.meal_type === item.mealType && row.week_of === item.weekOf && Number(row.meal_number) === item.mealNumber && row.recipe_key === item.recipeKey)));
      } else {
        const payload = { meal_type: item.mealType, week_of: item.weekOf, meal_number: item.mealNumber, scheduled_for: item.scheduledFor, recipe_key: item.recipeKey, completed_at: new Date().toISOString() };
        const { data, error: saveError } = await sb.from('weekly_defrost_completions').upsert(payload, { onConflict: 'meal_type,week_of,meal_number,recipe_key' }).select().single();
        if (saveError) throw saveError;
        setCompletions(current => [...current.filter(row => !(row.meal_type === item.mealType && row.week_of === item.weekOf && Number(row.meal_number) === item.mealNumber && row.recipe_key === item.recipeKey)), data || payload]);
      }
    } catch (reason) { setError(reason.message || 'Could not update this defrost item. Please retry.'); }
    finally { setBusyKeys(current => { const next = new Set(current); next.delete(key); return next; }); }
  }

  if (!loading && !error && !items.length) return null;
  return <><section className="card weeklyPrep defrostToday" aria-labelledby="defrost-today-title">
    <div className="weeklyPrepHead"><div><div className="plannerMonth">For {formatMealDate(targetDate, { weekday: 'long' })}</div><h2 className="sectionTitle" id="defrost-today-title">Defrost today</h2><p className="small">Meat and fish scheduled in two days appear here automatically.</p></div></div>
    {error && <div className="saveError" role="alert">{error}</div>}
    {loading ? <div className="empty">Checking meals in two days…</div> : <div className="weeklyPrepList">{items.map(item => { const done = isCompleted(item); return <div className={`weeklyPrepItem${done ? ' isDone' : ''}`} key={mealTaskKey(item)}><button type="button" className="weeklyPrepRecipe" aria-label={`View defrost recipe: ${item.recipe.title}`} onClick={() => setDetailsRecipe(item.recipe)}><span><b>{item.label}</b><small>{formatMealDate(item.scheduledFor)}</small></span><strong>{item.recipe.title}</strong></button><label className="prepTick weeklyPrepTick"><input type="checkbox" checked={done} disabled={busyKeys.has(mealTaskKey(item))} onChange={() => toggleCompleted(item)}/><span>{done ? 'Defrosted' : 'To defrost'}</span></label></div>; })}</div>}
  </section>{detailsRecipe && createPortal(<div className="meal-planner"><RecipeDetailsModal recipe={detailsRecipe} tags={EMPTY_TAGS} scheduledDays={EMPTY_TAGS} queuedDays={EMPTY_TAGS} busy={false} cookedBusy={false} onTagsSaved={async () => ''} onToggleCooked={async () => ''} onClose={() => setDetailsRecipe(null)} onSave={async () => ''} showCookedStatus={false} readOnly/></div>, document.body)}</>;
}

function WeeklyMealPrep() {
  const [weekStart, setWeekStart] = useState(() => sundayWeekRange(localISODate(new Date())).start);
  const [items, setItems] = useState([]);
  const [completions, setCompletions] = useState([]);
  const [busyKeys, setBusyKeys] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [detailsRecipe, setDetailsRecipe] = useState(null);
  const weekEnd = addDays(weekStart, 6);
  const itemKey = mealTaskKey;
  const isCompleted = item => completions.some(row => row.meal_type === item.mealType && row.week_of === item.weekOf && Number(row.meal_number) === item.mealNumber && row.recipe_key === item.recipeKey);

  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError('');
    Promise.all([
      loadMealPlanTasks(sb, weekStart, weekEnd),
      sb.from('weekly_prep_completions').select('*').gte('scheduled_for', weekStart).lte('scheduled_for', weekEnd).order('scheduled_for'),
    ]).then(([snapshot, completionResult]) => {
      if (cancelled) return;
      if (completionResult.error) throw completionResult.error;
      setItems(snapshot.prep); setCompletions(completionResult.data || []);
    }).catch(reason => { if (!cancelled) { setItems([]); setCompletions([]); setError(reason.message || 'Could not load this week’s prep recipes.'); } }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [weekStart, weekEnd]);

  async function toggleCompleted(item) {
    const key = itemKey(item);
    if (busyKeys.has(key)) return;
    setBusyKeys(current => new Set(current).add(key)); setError('');
    try {
      if (isCompleted(item)) {
        const { error: removeError } = await sb.from('weekly_prep_completions').delete()
          .eq('meal_type', item.mealType).eq('week_of', item.weekOf).eq('meal_number', item.mealNumber).eq('recipe_key', item.recipeKey);
        if (removeError) throw removeError;
        setCompletions(current => current.filter(row => !(row.meal_type === item.mealType && row.week_of === item.weekOf && Number(row.meal_number) === item.mealNumber && row.recipe_key === item.recipeKey)));
      } else {
        const payload = { meal_type: item.mealType, week_of: item.weekOf, meal_number: item.mealNumber, scheduled_for: item.scheduledFor, recipe_key: item.recipeKey, completed_at: new Date().toISOString() };
        const { data, error: saveError } = await sb.from('weekly_prep_completions').upsert(payload, { onConflict: 'meal_type,week_of,meal_number,recipe_key' }).select().single();
        if (saveError) throw saveError;
        setCompletions(current => [...current.filter(row => !(row.meal_type === item.mealType && row.week_of === item.weekOf && Number(row.meal_number) === item.mealNumber && row.recipe_key === item.recipeKey)), data || payload]);
      }
    } catch (reason) { setError(reason.message || 'Could not update this prep item. Please retry.'); }
    finally { setBusyKeys(current => { const next = new Set(current); next.delete(key); return next; }); }
  }

  return <><section className="card weeklyPrep" aria-labelledby="weekly-prep-title">
    <div className="weeklyPrepHead"><div><div className="plannerMonth">Breakfast · Kids lunch · Dinner</div><h2 className="sectionTitle" id="weekly-prep-title">Prep this week</h2><p className="small">Recipes appear here automatically when they are scheduled and marked as requiring advance prep. Prep weeks run Sunday to Saturday.</p></div><div className="weekNav"><button type="button" className="iconBtn" aria-label="Previous prep week" onClick={() => setWeekStart(current => addDays(current, -7))}>‹</button><span className="weekLabel">{formatSundayWeekLabel(weekStart)}</span><button type="button" className="iconBtn" aria-label="Next prep week" onClick={() => setWeekStart(current => addDays(current, 7))}>›</button></div></div>
    {error && <div className="saveError" role="alert">{error}</div>}
    {loading ? <div className="empty">Loading this week’s prep…</div> : items.length ? <div className="weeklyPrepList">{items.map(item => { const done = isCompleted(item); return <div className={`weeklyPrepItem${done ? ' isDone' : ''}`} key={itemKey(item)}><button type="button" className="weeklyPrepRecipe" aria-label={`View prep recipe: ${item.recipe.title}`} onClick={() => setDetailsRecipe(item.recipe)}><span><b>{formatMealDate(item.meal.scheduled_for, { weekday: 'long' })}</b><small>{item.label} · {formatMealDate(item.meal.scheduled_for)}</small></span><strong>{item.recipe.title}</strong></button><label className="prepTick weeklyPrepTick"><input type="checkbox" checked={done} disabled={busyKeys.has(itemKey(item))} onChange={() => toggleCompleted(item)}/><span>{done ? 'Prepped' : 'To prep'}</span></label></div>; })}</div> : <div className="empty">No recipes requiring advance prep are scheduled for this week.</div>}
  </section>{detailsRecipe && createPortal(<div className="meal-planner"><RecipeDetailsModal recipe={detailsRecipe} tags={EMPTY_TAGS} scheduledDays={EMPTY_TAGS} queuedDays={EMPTY_TAGS} busy={false} cookedBusy={false} onTagsSaved={async () => ''} onToggleCooked={async () => ''} onClose={() => setDetailsRecipe(null)} onSave={async () => ''} showCookedStatus={false} readOnly/></div>, document.body)}</>;
}

function defaultGroceryWeek() {
  const date = new Date();
  if (date.getDay() === 0) date.setDate(date.getDate() + 1);
  return isoWeek(date);
}

function defaultGroceryRange() {
  const start = localISODate(mondayForISOWeek(defaultGroceryWeek()));
  return { start, end: addDays(start, 6) };
}

export function SmartGroceryList() {
  const [{ start, end }, setRange] = useState(defaultGroceryRange);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [copied, setCopied] = useState(false);

  function changeStart(value) {
    if (!localDate(value)) return;
    setRange(current => ({ ...current, start: value })); setError(''); setResult(null); setCopied(false);
  }

  function changeEnd(value) {
    if (!localDate(value)) return;
    setRange(current => ({ ...current, end: value })); setError(''); setResult(null); setCopied(false);
  }

  function shiftWindow(days) {
    setRange(current => ({ start: addDays(current.start, days), end: addDays(current.end, days) }));
    setError(''); setResult(null); setCopied(false);
  }

  async function read(query, label) {
    const response = await query;
    if (response.error) throw new Error(`Could not load ${label}: ${response.error.message}`);
    return response.data || [];
  }

  async function generate() {
    if (busy) return;
    setBusy(true); setError(''); setResult(null); setCopied(false);
    try {
      if (start > end) throw new Error('The end date must be on or after the start date.');
      const [
        dinnerMeals, dinnerLibrary, breakfastMeals, breakfastLibrary, kidsLunchMeals, kidsLunchLibrary,
        kidsLunchSides, sideOptions, adultLunchSelections, adultLunchLibrary,
        sideSelections, sideLibrary, treatSelections, treatLibrary,
      ] = await Promise.all([
        read(sb.from('weekly_meals').select('*').order('week_of').order('meal_number'), 'dinners'),
        read(sb.from('meal_recipe_library').select('*'), 'the Dinner library'),
        read(sb.from('breakfast_weekly_meals').select('*').gte('scheduled_for', start).lte('scheduled_for', end).order('meal_number'), 'breakfasts'),
        read(sb.from('breakfast_recipe_library').select('*'), 'the Breakfast library'),
        read(sb.from('kids_lunch_weekly_meals').select('*').gte('scheduled_for', start).lte('scheduled_for', end).order('meal_number'), 'Kids Lunches'),
        read(sb.from('kids_lunch_recipe_library').select('*'), 'the Kids Lunch library'),
        read(sb.from('kids_lunch_day_sides').select('*'), 'Kids Lunch sides'),
        read(sb.from('kids_lunch_side_options').select('*'), 'Kids Lunch side choices'),
        read(sb.from('lunch_prep_selections').select('*'), 'the Adult Lunch Prep List'),
        read(sb.from('lunch_recipe_library').select('*'), 'the Adult Lunch library'),
        read(sb.from('side_dish_prep_selections').select('*'), 'the Side Dish Prep List'),
        read(sb.from('side_dish_recipe_library').select('*'), 'the Side Dish library'),
        read(sb.from('treat_prep_selections').select('*'), 'the Treats Prep List'),
        read(sb.from('treat_recipe_library').select('*'), 'the Treats library'),
      ]);
      const inRange = meal => meal.scheduled_for >= start && meal.scheduled_for <= end;
      const recipes = buildSmartGroceryRecipes({
        dinnerMeals: dinnerMeals.filter(meal => { const date = dateForWeekDay(meal.week_of, meal.meal_number); return date >= start && date <= end; }), dinnerLibrary,
        dinnerDate: meal => dateForWeekDay(meal.week_of, meal.meal_number),
        breakfastMeals: breakfastMeals.filter(inRange), breakfastLibrary,
        kidsLunchMeals: kidsLunchMeals.filter(inRange), kidsLunchLibrary, kidsLunchSides, sideOptions,
        adultLunchSelections, adultLunchLibrary, sideSelections, sideLibrary, treatSelections, treatLibrary,
      });
      if (!recipes.length) throw new Error('No selected recipes with ingredients were found in this date range. Schedule a meal or add a recipe to a Prep List first.');
      const { data, error: invokeError } = await sb.functions.invoke('meal-grocery-list', { body: { dateFrom: start, dateTo: end, recipes } });
      if (invokeError) throw new Error(invokeError.message || 'The smart grocery service could not be reached.');
      if (data?.error) throw new Error(data.error);
      if (!Array.isArray(data?.sections)) throw new Error('The smart grocery service returned an incomplete list. Please try again.');
      setResult(data);
    } catch (caught) {
      setError(caught.message || 'The grocery list could not be generated. Please try again.');
    } finally { setBusy(false); }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(smartGroceryText(result));
      setCopied(true); setTimeout(() => setCopied(false), 1800);
    } catch { setError("Couldn't copy automatically. Select the list and copy it manually."); }
  }

  const itemCount = (result?.sections || []).reduce((total, section) => total + (section.items?.length || 0), 0);
  return <section className="card smartGrocery" aria-labelledby="smart-grocery-title">
    <div className="smartGroceryHead"><div><div className="plannerMonth">Breakfast · Lunch · Dinner · Sides · Treats</div><h2 className="sectionTitle" id="smart-grocery-title">One smart grocery list</h2><p className="smartGroceryIntro">AI combines, organises and checks every scheduled meal and Prep List selection across the period you choose.</p></div><div className="groceryDateControls"><button type="button" className="iconBtn" aria-label="Move grocery period back one week" onClick={() => shiftWindow(-7)}>‹</button><label>Start<input className="input" type="date" aria-label="Grocery list start date" value={start} onChange={event => changeStart(event.target.value)}/></label><span aria-hidden="true">→</span><label>End<input className="input" type="date" aria-label="Grocery list end date" value={end} onChange={event => changeEnd(event.target.value)}/></label><button type="button" className="iconBtn" aria-label="Move grocery period forward one week" onClick={() => shiftWindow(7)}>›</button></div></div>
    <button type="button" className="btn smartGroceryGenerate" disabled={busy} onClick={generate}>{busy ? <><span className="spinner"/>Organising and checking…</> : 'Generate complete grocery list'}</button>
    {error && <div className="saveError smartGroceryError" role="alert">{error}</div>}
    {result && <div className="smartGroceryResult" aria-live="polite">
      <div className="rowBetween"><div><h3>Your organised list</h3><div className="small">{itemCount} items from {result.recipeCount || 0} recipes · quantities checked by AI</div></div><button type="button" className="btn secondary" onClick={copy}>{copied ? 'Copied ✓' : 'Copy full list'}</button></div>
      <div className="grocerySections">{result.sections.filter(section => section.items?.length).map(section => <section className="grocerySection" key={section.name}><h4>{section.name}</h4>{section.items.map((item, index) => <div className="smartGroceryItem" key={`${item.name}-${index}`}><div><strong>{item.name}</strong>{item.note && <span>{item.note}</span>}</div><b>{item.amount}</b>{item.sources?.length > 0 && <small>{item.sources.join(' · ')}</small>}</div>)}</section>)}</div>
      {result.review?.length > 0 && <section className="groceryReview"><h4>Check these</h4><p>The AI kept these separate so you can make the final call.</p>{result.review.map((item, index) => <div className="groceryReviewItem" key={`${item.issue}-${index}`}><strong>{item.issue}</strong><span>{item.suggestion}</span>{item.sources?.length > 0 && <small>{item.sources.join(' · ')}</small>}</div>)}</section>}
    </div>}
  </section>;
}

export default function MealPlanner({ onDirtyChange, onPathChange } = {}) {
  const [view, setView] = useState(viewFromHash);
  const [dirty, setDirty] = useState(false);
  const reportDirty = useCallback(value => { setDirty(value); onDirtyChange?.(value); }, [onDirtyChange]);
  useEffect(() => {
    const syncView = () => {
      if (!window.location.hash.startsWith('#meal-planner')) return;
      const next = viewFromHash();
      if (next === view) return;
      if (view && dirty && !window.confirm('Leave this plan? Any unsaved changes will be lost.')) {
        const previousHash = plannerHash(view);
        window.history.replaceState(window.history.state, '', previousHash);
        onPathChange?.(previousHash);
        return;
      }
      reportDirty(false); setView(next);
    };
    window.addEventListener('hashchange', syncView);
    window.addEventListener('popstate', syncView);
    return () => { window.removeEventListener('hashchange', syncView); window.removeEventListener('popstate', syncView); };
  }, [view, dirty, onPathChange, reportDirty]);
  function navigate(next) {
    if (view && dirty && !window.confirm('Leave this plan? Any unsaved changes will be lost.')) return;
    const url = new URL(window.location.href);
    url.hash = next ? plannerHash(next) : 'meal-planner';
    window.history.pushState(window.history.state, '', url);
    onPathChange?.(url.hash);
    setDirty(false); reportDirty(false); setView(next);
    window.scrollTo(0, 0);
  }
  if (view === 'lunch-home') return <div className="meal-planner plannerTransition"><div className="app"><div className="shell">
    <header className="plannerHeader plannerHomeHeader"><button type="button" className="plannerBack" onClick={() => navigate(null)} aria-label="Back to Meal Planner">‹ Meal Planner</button><div className="plannerMonth">Choose a lunch plan</div><h1 className="brand">Lunches<span className="brandDot">.</span></h1><p className="plannerHomeIntro">Whose lunches would you like to plan?</p></header>
    <div className="plannerChoices lunchAudienceChoices">
      <button type="button" className="plannerChoice" onClick={() => navigate('kids_lunch')} aria-label="Open Kids Lunches planner"><span className="plannerChoiceNumber">01 / KIDS</span><span className="plannerChoiceTitle">Kids <span aria-hidden="true">↗</span></span><span className="plannerChoiceDescription">A main recipe and two editable sides for every day.</span></button>
      <button type="button" className="plannerChoice" onClick={() => navigate('lunch')} aria-label="Open Adult Lunches planner"><span className="plannerChoiceNumber">02 / ADULTS</span><span className="plannerChoiceTitle">Adults <span aria-hidden="true">↗</span></span><span className="plannerChoiceDescription">A flexible recipe library and Prep List without fixed days.</span></button>
    </div>
  </div></div></div>;
  if (view) {
    const lunchAudience = view === 'lunch' || view === 'kids_lunch';
    const Workspace = PLANNER_CONFIG[view]?.selectionMode ? SelectionPlannerWorkspace : MealPlannerWorkspace;
    return <div className="plannerTransition" key={view}><Workspace mealType={view} onDirtyChange={reportDirty} backLabel={lunchAudience ? 'Lunches' : 'Meal Planner'} onBack={() => navigate(lunchAudience ? 'lunch-home' : null)}/></div>;
  }
  return <div className="meal-planner plannerTransition"><div className="app"><div className="shell">
    <header className="plannerHeader plannerHomeHeader"><div className="plannerMonth">Make space for what matters</div><h1 className="brand">Meal Planner<span className="brandDot">.</span></h1><p className="plannerHomeIntro">What would you like to plan?</p></header>
    <TodayAtGlance/>
    <DefrostToday/>
    <WeeklyMealPrep/>
    <SmartGroceryList/>
    <div className="plannerChoices">
      <button type="button" className="plannerChoice" onClick={() => navigate('breakfast')} aria-label="Open Breakfasts planner"><span className="plannerChoiceNumber">01 / BREAKFASTS</span><span className="plannerChoiceTitle">Breakfasts <span aria-hidden="true">↗</span></span><span className="plannerChoiceDescription">Your ongoing breakfast rotation, recipes and queues.</span></button>
      <button type="button" className="plannerChoice" onClick={() => navigate('lunch-home')} aria-label="Open Lunches planner"><span className="plannerChoiceNumber">02 / LUNCHES</span><span className="plannerChoiceTitle">Lunches <span aria-hidden="true">↗</span></span><span className="plannerChoiceDescription">Separate Kids and Adult lunch rotations.</span></button>
      <button type="button" className="plannerChoice" onClick={() => navigate('dinner')} aria-label="Open Dinners planner"><span className="plannerChoiceNumber">03 / DINNERS</span><span className="plannerChoiceTitle">Dinners <span aria-hidden="true">↗</span></span><span className="plannerChoiceDescription">Your seven-day plan, recipe library and queues.</span></button>
      <button type="button" className="plannerChoice" onClick={() => navigate('sides')} aria-label="Open Side Dishes planner"><span className="plannerChoiceNumber">04 / SIDES</span><span className="plannerChoiceTitle">Side Dishes <span aria-hidden="true">↗</span></span><span className="plannerChoiceDescription">Supporting acts selected into a flexible Prep List.</span></button>
      <button type="button" className="plannerChoice" onClick={() => navigate('treats')} aria-label="Open Treats and Snacks planner"><span className="plannerChoiceNumber">05 / TREATS</span><span className="plannerChoiceTitle">Treats & Snacks <span aria-hidden="true">↗</span></span><span className="plannerChoiceDescription">A searchable library with a pick-and-prepare list.</span></button>
    </div>
  </div></div></div>;
}
