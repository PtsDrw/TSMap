import { db } from './firebase-config.js';
import {
  collection, getDocs, doc, setDoc, deleteDoc, updateDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import {
  initTheme, generateKey, toast, customConfirm, customPrompt,
  openModal, closeModal, on, escapeHtml, createAllianceId, validateTag,
  renumberRanks, setControlsEnabled,
} from './utils.js';
import {
  initMap, exportMapPNG, getLabelSettings, saveLabelSettings,
  selectTerritory, getSelected, clearSelection, selectAllFiltered, getAllTerritoryIds,
  setLabelSettings, setPreviewData, setupLabelsToggle, setupUnassignedIconsToggle,
  computeAllianceStats, computeAllianceIncomes, computeAllianceBonuses,
  isLabelsVisible, isUnassignedIconsVisible,
  isHiddenLabelsVisible, toggleHiddenLabelsExternal,
  setLabelEditMode as setLabelEditModeCore, setDragMode,
  setMapEditMode, isMapEditMode,
  getActiveMap, getCategories, getTerritoryMeta, refreshMapMeta,
  getTerritoryCategory, getTerritoryLevel,
  getSidesInfo,
} from './map-core.js';
import {
  listMaps, getMap, deleteMap, createMap, saveMap, setActiveMapId, getActiveMapId,
  normalizeMapSvg, defaultCategories, sanitizeCategories, emptyIncome, emptyBonus,
  makeCategoryId, legacyTerritories, CATEGORY_ICONS, BONUS_TYPES,
  SIDE_ZONES, sanitizeSides, autoAssignSides, territoryCenters, tileMapSvg,
} from './maps-store.js';
import { requireAuth, logout } from './auth.js?v=20261227';
import { pickUniqueColor } from './palette.js';
import {
  renderAlliancesRanking, renderAllianceSelect, syncLabelSliders,
  patchSelectedLabels, resetLabelCfg, shuffleAllianceColors, paintToolButton,
} from './common-ui.js';
import { createFsPanel, setFsPanelVisible, syncFsMode, syncFsAdjacency } from './fs-panel.js';
import {
  DEFAULT_LABEL_CFG, ICONS, MODES, ARCADIA_ID, MAX_TERRITORY_LEVELS,
  LEGACY_CATEGORY_BY_LETTER, LEVEL_BY_TYPE,
} from './constants.js';

let currentKeyId = null;
let workingAlliances = [];
let workingAssignments = {};
let selectedAllianceId = null;
let mode = MODES.territoryToAlliance;
let hasUnsavedChanges = false;
let labelEditMode = false;
let isMultiSelect = true;

/* ═══════════════════════════════════════════════════════════════
   ИНИЦИАЛИЗАЦИЯ
   ═══════════════════════════════════════════════════════════════ */

document.addEventListener('DOMContentLoaded', async () => {
  if (!requireAuth(['admin'])) return;
  initTheme();

  on('btn-logout', 'click', logout);

  const map = await initMap({
    containerId: 'map-container',
    interactive: true,
    clickHandler: onTerritoryClick,
    onFullscreenEditToggle: (active) => setFsPanelVisible(active, { onShown: updateSlidersFromSelection }),
  });

  if (!map) {
    toast('Карта не загружена — проверьте assets/map.svg', 'error');
  } else {
    initFsPanel();
  }

  try {
    await loadMapData();
  } catch (e) {
    console.error('[admin] loadMapData failed:', e);
    toast('Ошибка данных: ' + e.message, 'error');
  }

  try { await renderKeysList(); } catch (e) { console.error('[admin] renderKeysList:', e); }
  renderAll();

  initKeyModal();
  initAllianceModal();
  initMapDataControls();
  initLabelControls();
  initToolbar();
  initMapManager();
  try { await initMapManager(); } catch (e) { console.error('[admin] initMapManager:', e); }

  window.addEventListener('beforeunload', (e) => {
    if (hasUnsavedChanges) { e.preventDefault(); e.returnValue = ''; }
  });
});

async function loadMapData() {
  const al = await getDocs(collection(db, 'alliances'));
  workingAlliances = [];
  al.forEach((d) => workingAlliances.push({ id: d.id, ...d.data() }));
  workingAlliances.sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));

  const tt = await getDocs(collection(db, 'territories'));
  workingAssignments = {};
  tt.forEach((d) => { workingAssignments[d.id] = d.data().allianceId; });

  applyWorking();
}

function applyWorking() {
  setPreviewData(
    Object.fromEntries(workingAlliances.map((a) => [a.id, a])),
    workingAssignments
  );
}

function renderAll() {
  renderAlliances();
  renderAllianceSelect(workingAlliances, selectedAllianceId);
}

/* ═══════════════════════════════════════════════════════════════
   КЛИК ПО ТЕРРИТОРИИ
   ═══════════════════════════════════════════════════════════════ */

function onTerritoryClick(id, el) {
  if (id === ARCADIA_ID) return;

  if (labelEditMode) {
    const isSel = el.classList.contains('selected');
    if (!isMultiSelect) clearSelection();
    selectTerritory(id, !isSel);
    updateSlidersFromSelection();
    return;
  }

  if (mode === MODES.territoryToAlliance) {
    selectTerritory(id, !el.classList.contains('selected'));
    updateSlidersFromSelection();
  } else {
    if (!selectedAllianceId) { toast('Сначала выберите союз', 'error'); return; }
    if (workingAssignments[id] === selectedAllianceId) delete workingAssignments[id];
    else workingAssignments[id] = selectedAllianceId;
    hasUnsavedChanges = true;
    applyWorking();
    renderAlliances();
  }
}

function applyAllianceToSelected(silent = false) {
  if (!selectedAllianceId) {
    if (!silent) toast('Выберите союз из списка', 'error');
    return;
  }
  const sel = getSelected();
  if (!sel.length) {
    if (!silent) toast('Сначала выберите территории на карте', 'error');
    return;
  }
  const alliance = workingAlliances.find((a) => a.id === selectedAllianceId);
  if (!alliance) { if (!silent) toast('Союз не найден', 'error'); return; }

  sel.forEach((id) => { workingAssignments[id] = selectedAllianceId; });
  clearSelection();
  hasUnsavedChanges = true;
  applyWorking();
  renderAlliances();
  toast(`Назначено: ${sel.length} → ${alliance.tag}`, 'success');
}

function setEditMode(newMode) {
  if (labelEditMode) return toast('Выключите режим надписей', 'error');
  mode = newMode;
  syncFsMode(newMode);
  clearSelection();
  return true;
}

/* ═══════════════════════════════════════════════════════════════
   СОХРАНЕНИЕ КАРТЫ
   ═══════════════════════════════════════════════════════════════ */

async function saveMapData() {
  toast('Сохранение...', 'info');
  try {
    const oldTt = await getDocs(collection(db, 'territories'));
    for (const d of oldTt.docs) await deleteDoc(doc(db, 'territories', d.id));
    for (const [tid, aid] of Object.entries(workingAssignments)) {
      await setDoc(doc(db, 'territories', tid), { allianceId: aid });
    }

    const oldAl = await getDocs(collection(db, 'alliances'));
    for (const d of oldAl.docs) await deleteDoc(doc(db, 'alliances', d.id));
    for (let i = 0; i < workingAlliances.length; i++) {
      const a = workingAlliances[i];
      await setDoc(doc(db, 'alliances', a.id), { tag: a.tag, name: a.name || '', color: a.color, rank: i + 1 });
    }

    hasUnsavedChanges = false;
    toast('Карта сохранена', 'success');
  } catch (e) {
    console.error(e);
    toast('Ошибка сохранения: ' + e.message, 'error');
  }
}

/* ═══════════════════════════════════════════════════════════════
   КЛЮЧИ ДОСТУПА
   ═══════════════════════════════════════════════════════════════ */

async function renderKeysList() {
  const list = document.getElementById('keys-list');
  if (!list) return;
  const snap = await getDocs(collection(db, 'access_keys'));
  const keys = [];
  snap.forEach((d) => keys.push({ id: d.id, ...d.data() }));
  keys.sort((a, b) => (b.createdAt?.toDate?.() || 0) - (a.createdAt?.toDate?.() || 0));

  if (!keys.length) {
    list.innerHTML = '<p class="text-center text-gray-500 py-3 text-xs">Нет ключей</p>';
    return;
  }

  list.innerHTML = keys.map((k, i) => `
    <div class="flex items-center gap-1.5 py-1.5 border-b dark:border-gray-700 text-xs">
      <span class="text-gray-400 w-4 text-center">${i + 1}.</span>
      <div class="flex-1 min-w-0">
        <div class="font-medium truncate flex items-center gap-1">
          ${escapeHtml(k.name)}
          ${k.isMainManager ? '<span class="text-purple-500" title="Главный">★</span>' : ''}
          ${k.isRevoked ? '<span class="text-red-500 text-[10px]">(отозван)</span>' : ''}
        </div>
        <div class="font-mono text-gray-500 truncate text-[11px]">${escapeHtml(k.key)}</div>
      </div>
      <button class="copy-key text-blue-500 hover:text-blue-700 px-0.5" data-key="${escapeHtml(k.key)}" title="Копировать"><i class="fas fa-copy"></i></button>
      <button class="toggle-key text-${k.isRevoked ? 'green' : 'yellow'}-500 hover:opacity-80 px-0.5" data-id="${k.id}" data-revoked="${k.isRevoked}" title="${k.isRevoked ? 'Восстановить' : 'Отозвать'}">
        <i class="fas fa-${k.isRevoked ? 'check-circle' : 'ban'}"></i>
      </button>
      <button class="delete-key text-red-500 hover:text-red-700 px-0.5" data-id="${k.id}" title="Удалить"><i class="fas fa-trash"></i></button>
    </div>
  `).join('');

  list.querySelectorAll('.copy-key').forEach((b) => b.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(b.dataset.key);
      toast('Ключ скопирован', 'success');
    } catch { toast('Не удалось скопировать', 'error'); }
  }));

  list.querySelectorAll('.toggle-key').forEach((b) => b.addEventListener('click', async () => {
    await updateDoc(doc(db, 'access_keys', b.dataset.id), { isRevoked: b.dataset.revoked !== 'true' });
    await renderKeysList();
  }));

  list.querySelectorAll('.delete-key').forEach((b) => b.addEventListener('click', async () => {
    if (await customConfirm('Удалить ключ?')) {
      await deleteDoc(doc(db, 'access_keys', b.dataset.id));
      await renderKeysList();
    }
  }));
}

function initKeyModal() {
  const gen = document.getElementById('key-gen');
  const nameInput = document.getElementById('key-name');
  const mainCheck = document.getElementById('key-main');

  on('btn-create-key', 'click', (e) => {
    e.stopPropagation();
    currentKeyId = null;
    gen.value = generateKey();
    nameInput.value = '';
    mainCheck.checked = false;
    openModal('modal-key');
  });
  on('btn-regen-key', 'click', () => { gen.value = generateKey(); });
  on('btn-close-key', 'click', () => closeModal('modal-key'));

  on('btn-save-key', 'click', async () => {
    const name = nameInput.value.trim();
    if (!name) return toast('Введите имя', 'error');
    try {
      if (currentKeyId) {
        await updateDoc(doc(db, 'access_keys', currentKeyId), {
          name, isMainManager: mainCheck.checked, key: gen.value,
        });
      } else {
        await setDoc(doc(db, 'access_keys', Date.now().toString()), {
          key: gen.value,
          name,
          isMainManager: mainCheck.checked,
          isRevoked: false,
          createdAt: serverTimestamp(),
        });
      }
      closeModal('modal-key');
      toast('Сохранено', 'success');
      await renderKeysList();
    } catch (e) { toast(e.message, 'error'); }
  });
}

/* ═══════════════════════════════════════════════════════════════
   ВАРИАНТЫ КАРТ (загрузка SVG, категории, уровни, добыча)
   ═══════════════════════════════════════════════════════════════ */

let currentMap = null;        // запись карты из Firestore (null — встроенная карта)
let workingCategories = [];   // категории открытого варианта карты
let workingTerritories = {};  // { territoryId: { cat, level } }
let workingSides = null;      // разметка сторон света { enabled, zones } или null

const ICON_LABELS = { city: 'Город', bastion: 'Бастион', trade: 'Торговый пост' };
// Короткие подписи бонусов для узких селектов в таблице уровней
const BONUS_SHORT = {
  attack: 'Бонус к атаке',
  training: 'Обучение',
  production: 'Производство',
  construction: 'Строительство',
  research: 'Исследование',
};

function initMapManager() {
  currentMap = getActiveMap();
  workingCategories = getCategories();
  workingTerritories = getTerritoryMeta();
  workingSides = getSidesInfo();

  renderCategorySelect();
  renderLevelSelect();
  renderMapInfo();
  // Один раз превращаем встроенную карту в вариант «Season 3», затем список
  ensureSeason3().then(renderMapsList).catch(() => renderMapsList());

  const fileInput = document.getElementById('input-map-svg');
  on('btn-upload-map', 'click', () => fileInput?.click());
  on('input-map-svg', 'change', handleMapUpload);

  on('btn-manage-categories', 'click', openCategoriesModal);
  on('btn-close-categories', 'click', () => closeModal('modal-categories'));
  on('btn-add-category', 'click', addCategoryRow);
  on('btn-save-categories', 'click', saveCategoriesFromModal);

  on('btn-manage-sides', 'click', openSidesModal);
  on('btn-close-sides', 'click', () => closeModal('modal-sides'));
  on('btn-sides-auto', 'click', autoAssignSidesManual);
  on('btn-save-sides', 'click', saveSidesFromModal);

  on('btn-tile-map', 'click', openTileModal);
  on('btn-close-tile', 'click', () => closeModal('modal-tile'));
  on('btn-tile-reset', 'click', resetTileRots);
  on('btn-tile-create', 'click', createTiledMap);

  on('maps-list', 'click', handleMapsListClick);
  on('cat-select', 'change', updateCategoryHint);
  on('btn-apply-category', 'click', applyCategoryToSelected);
  on('btn-clear-category', 'click', clearCategoryFromSelected);

  const list = document.getElementById('categories-list');
  if (list) {
    list.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action="del-cat"]');
      if (!btn) return;
      readCategoriesModal();
      workingCategories.splice(parseInt(btn.dataset.delIdx, 10), 1);
      renderCategoriesModal();
    });
  }
}

function renderMapInfo() {
  const el = document.getElementById('current-map-info');
  if (!el) return;
  const name = currentMap?.name || 'Встроенная карта 217 штата';
  const total = getAllTerritoryIds().length;
  const configured = Object.keys(workingTerritories).length;
  const sidesNote = workingSides?.enabled
    ? `<br><i class="fas fa-compass mr-1 text-amber-500"></i>Стороны света: <b>${Object.keys(workingSides.zones || {}).length}</b> терр. размечено`
    : '';
  el.innerHTML = `<i class="fas fa-map-marked-alt mr-1"></i>Открыта: <b>${escapeHtml(name)}</b><br>
    Настроено территорий: ${configured} из ${total}${currentMap ? '' : ' (встроенная карта не настраивается)'}${sidesNote}`;
  updateCategoryHint();
}

function renderCategorySelect() {
  const sel = document.getElementById('cat-select');
  if (!sel) return;
  sel.innerHTML = workingCategories
    .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`)
    .join('');
}

function renderLevelSelect() {
  const sel = document.getElementById('level-select');
  if (!sel) return;
  sel.innerHTML = Array.from({ length: MAX_TERRITORY_LEVELS }, (_, i) =>
    `<option value="${i + 1}">${i + 1} уровень</option>`).join('');
}

/** Короткая сводка по категории: сколько территорий и сколько даёт каждый уровень. */
function updateCategoryHint() {
  const hint = document.getElementById('category-hint');
  if (!hint) return;
  if (!currentMap) {
    hint.textContent = 'Категории и уровни назначаются у загруженного варианта карты: загрузите SVG кнопкой «Варианты карт».';
    return;
  }
  const catId = document.getElementById('cat-select')?.value;
  const cat = workingCategories.find((c) => c.id === catId);
  if (!cat) { hint.textContent = ''; return; }
  const count = Object.values(workingTerritories).filter((m) => m.cat === cat.id).length;
  const parts = [`${cat.name}: ${count} терр.`];
  if (!cat.noIncome) {
    const levels = [];
    for (let lvl = 1; lvl <= MAX_TERRITORY_LEVELS; lvl++) {
      const v = cat.income?.[lvl] || 0;
      if (v > 0) levels.push(`${lvl} ур. — ${v}`);
    }
    parts.push(`Добыча: ${levels.length ? levels.join(', ') : 'не задана'}`);
  } else {
    parts.push('Добыча не задаётся');
  }
  const bl = [];
  for (let lvl = 1; lvl <= MAX_TERRITORY_LEVELS; lvl++) {
    const v = cat.bonus?.[lvl] || 0;
    if (!(v > 0)) continue;
    const type = BONUS_TYPES.find((b) => b.id === cat.bonusType?.[lvl]);
    bl.push(`${lvl} ур. — ${(BONUS_SHORT[type?.id] || type?.name || 'бонус')} +${v}%`);
  }
  if (bl.length) parts.push(`Бонусы: ${bl.join(', ')}`);
  hint.textContent = parts.join(' · ');
}

/** Выделение на карте меняет подсказку и подставляет категорию первой территории. */
function syncCategorySelects() {
  const ids = getSelected();
  if (!ids.length) return;
  const first = ids[0];
  const cat = getTerritoryCategory(first);
  const lvl = getTerritoryLevel(first);
  const catSel = document.getElementById('cat-select');
  const lvlSel = document.getElementById('level-select');
  if (catSel && cat && [...catSel.options].some((o) => o.value === cat)) catSel.value = cat;
  if (lvlSel && lvl) lvlSel.value = String(lvl);
  updateCategoryHint();
}

/* ─── Список карт ─── */

async function renderMapsList() {
  const list = document.getElementById('maps-list');
  if (!list) return;
  list.innerHTML = '<p class="text-xs text-gray-400">Загрузка...</p>';
  let maps = [];
  let activeId = null;
  try {
    maps = await listMaps();
    activeId = await getActiveMapId();
  } catch (e) {
    list.innerHTML = `<p class="text-xs text-red-500">Ошибка списка карт: ${escapeHtml(e.message)}</p>`;
    return;
  }
  // Встроенная карта 217 штата — она же вариант «Season 3» (создаётся автоматически)
  const hasSeason3 = maps.some((m) => m.name === 'Season 3');
  const builtIn = hasSeason3 ? '' : `
    <div class="border dark:border-gray-700 rounded p-2 mb-1.5 ${activeId === null ? 'ring-2 ring-green-500' : ''}">
      <div class="flex items-center gap-1.5">
        <span class="font-semibold truncate flex-1">Season 3</span>
        ${activeId === null ? '<span class="text-[9px] px-1 py-0.5 rounded bg-green-600 text-white">активна</span>' : ''}
      </div>
      <div class="text-[10px] text-gray-500 mt-0.5">Встроенная карта 217 штата</div>
      <div class="flex gap-1 mt-1.5">
        ${activeId === null ? '' : '<button data-action="activate-legacy" class="flex-1 px-2 py-1 bg-green-600 text-white rounded text-[11px] hover:bg-green-700" title="Сделать активной"><i class="fas fa-star mr-1"></i>Сделать активной</button>'}
      </div>
    </div>`;
  if (!maps.length) {
    list.innerHTML = builtIn + '<p class="text-xs text-gray-500">Загруженных карт пока нет. Нажмите <i class="fas fa-upload"></i> — загрузите SVG.</p>';
    return;
  }
  list.innerHTML = builtIn + maps.map((m) => {
    const isActive = m.id === activeId;
    const isOpen = currentMap?.id === m.id;
    return `
      <div class="border dark:border-gray-700 rounded p-2 mb-1.5 ${isOpen ? 'ring-2 ring-indigo-400' : ''}">
        <div class="flex items-center gap-1.5">
          <span class="font-semibold truncate flex-1">${escapeHtml(m.name)}</span>
          ${isActive ? '<span class="text-[9px] px-1 py-0.5 rounded bg-green-600 text-white">активна</span>' : ''}
        </div>
        <div class="text-[10px] text-gray-500 mt-0.5">Настроено: ${m.configuredCount} из ${m.territoryCount} терр.</div>
        <div class="flex gap-1 mt-1.5">
          <button data-action="open" data-id="${m.id}" class="flex-1 px-2 py-1 bg-indigo-600 text-white rounded text-[11px] hover:bg-indigo-700"><i class="fas fa-pen mr-1"></i>Настроить</button>
          <button data-action="activate" data-id="${m.id}" ${isActive ? 'disabled' : ''} class="px-2 py-1 bg-green-600 text-white rounded text-[11px] hover:bg-green-700 disabled:opacity-40" title="Сделать активной"><i class="fas fa-star"></i></button>
          <button data-action="delete" data-id="${m.id}" class="px-2 py-1 bg-red-600 text-white rounded text-[11px] hover:bg-red-700" title="Удалить карту"><i class="fas fa-trash"></i></button>
        </div>
      </div>`;
  }).join('');
}

async function handleMapsListClick(e) {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  if (action === 'open') {
    window.location.href = 'admin.html?map=' + encodeURIComponent(id);
  } else if (action === 'activate') {
    try {
      await setActiveMapId(id);
      toast('Вариант карты выбран для всех', 'success');
      window.location.href = 'admin.html';
    } catch (err) { toast('Ошибка: ' + err.message, 'error'); }
  } else if (action === 'activate-legacy') {
    try {
      await setActiveMapId(null);
      toast('Активна встроенная карта', 'success');
      window.location.href = 'admin.html';
    } catch (err) { toast('Ошибка: ' + err.message, 'error'); }
  } else if (action === 'delete') {
    if (!await customConfirm('Удалить загруженный вариант карты? Встроенная карта останется.')) return;
    try {
      await deleteMap(id);
      if (currentMap?.id === id) { window.location.href = 'admin.html'; return; }
      renderMapsList();
      toast('Карта удалена', 'success');
    } catch (err) { toast('Ошибка: ' + err.message, 'error'); }
  }
}

/* ─── Встроенная карта → вариант «Season 3» (создаётся один раз) ─── */

const SEASON3_ID = 'season3';

async function ensureSeason3() {
  try {
    const maps = await listMaps();
    const season3 = maps.filter((m) => m.name === 'Season 3');

    // Дубли (например, из-за гонки при двойной загрузке) — оставить одну карту
    if (season3.length > 1) {
      const activeId = await getActiveMapId();
      const keep = season3.find((m) => m.id === activeId) || season3[0];
      for (const m of season3) if (m.id !== keep.id) await deleteMap(m.id);
      toast('Удалён дубль карты «Season 3»', 'success');
      return;
    }
    // Одна карта уже есть — ничего не делаем
    if (season3.length === 1) return;

    // Карты нет — создаём из встроенной map.svg. Фиксированный id гарантирует,
    // что даже при повторном/одновременном запуске не появится дубль.
    const existing = await getMap(SEASON3_ID);
    if (existing) return;
    const res = await fetch('assets/map.svg');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.text();
    const { svgText, territoryIds } = normalizeMapSvg(raw);
    const territories = legacyTerritories(territoryIds);
    const id = await createMap({
      id: SEASON3_ID,
      name: 'Season 3',
      svgText,
      categories: defaultCategories(),
      territories,
    });
    // Если активной была встроенная карта — теперь ей становится Season 3.
    // Ссылка ?map= имеет приоритет над activeMapId, поэтому при открытии
    // другой карты — Season 3 не активна и не включаем её автоматически.
    const forced = new URLSearchParams(window.location.search).get('map');
    const activeId = await getActiveMapId();
    if (!forced && activeId === null) await setActiveMapId(id);
    toast(`Создан вариант «Season 3»: территорий ${Object.keys(territories).length}`, 'success');
  } catch (e) {
    console.warn('[admin] Не удалось создать Season 3:', e);
  }
}

/* ─── Загрузка SVG ─── */

async function handleMapUpload(e) {
  const input = e.target;
  const file = input.files && input.files[0];
  input.value = '';
  if (!file) return;
  if (!/\.svg$/i.test(file.name) && file.type !== 'image/svg+xml') {
    return toast('Нужен файл формата SVG', 'error');
  }
  const name = await customPrompt('Название варианта карты:', file.name.replace(/\.svg$/i, ''));
  if (name === null) return;
  try {
    const raw = await file.text();
    const { svgText, territoryIds } = normalizeMapSvg(raw);
    const id = await createMap({
      name: name.trim() || file.name,
      svgText,
      categories: defaultCategories(),
    });
    toast(`Карта загружена: территорий ${territoryIds.length}`, 'success');
    window.location.href = 'admin.html?map=' + encodeURIComponent(id);
  } catch (err) {
    console.error(err);
    toast('Не удалось загрузить карту: ' + err.message, 'error');
  }
}

/* ─── Категория и уровень выбранных территорий ─── */

async function applyCategoryToSelected() {
  if (!currentMap) return toast('Загрузите вариант карты, чтобы назначать категории', 'error');
  const sel = getSelected();
  if (!sel.length) return toast('Сначала выделите территории на карте', 'error');
  const catId = document.getElementById('cat-select')?.value;
  const level = parseInt(document.getElementById('level-select')?.value, 10) || 1;
  const cat = workingCategories.find((c) => c.id === catId);
  if (!cat) return toast('Выберите категорию', 'error');

  sel.forEach((id) => { workingTerritories[id] = { cat: cat.id, level }; });
  clearSelection();
  await persistMapMeta();
  toast(`Назначено: ${sel.length} → ${cat.name}, ${level} ур.`, 'success');
}

async function clearCategoryFromSelected() {
  if (!currentMap) return toast('Загрузите вариант карты', 'error');
  const sel = getSelected();
  if (!sel.length) return toast('Сначала выделите территории на карте', 'error');
  sel.forEach((id) => { delete workingTerritories[id]; });
  clearSelection();
  await persistMapMeta();
  toast(`Категория снята: ${sel.length}`, 'success');
}

/** Убирает настройки территорий, чья категория была удалена. */
function pruneTerritories() {
  const ids = new Set(workingCategories.map((c) => c.id));
  Object.keys(workingTerritories).forEach((id) => {
    if (!workingTerritories[id]?.cat || !ids.has(workingTerritories[id].cat)) delete workingTerritories[id];
  });
}

/** Сохраняет категории/территории открытого варианта карты в Firestore. */
async function persistMapMeta() {
  if (!currentMap) return;
  pruneTerritories();
  try {
    await saveMap({
      id: currentMap.id,
      name: currentMap.name,
      categories: workingCategories,
      territories: workingTerritories,
      sides: workingSides,
    });
    refreshMapMeta({ categories: workingCategories, territories: workingTerritories, sides: workingSides });
    renderCategorySelect();
    renderMapInfo();
    renderMapsList();
  } catch (err) {
    console.error(err);
    toast('Ошибка сохранения настроек карты: ' + err.message, 'error');
  }
}

/* ─── Модалка категорий и добычи ─── */

function openCategoriesModal() {
  if (!currentMap) return toast('Категории задаются для загруженного варианта карты — загрузите SVG', 'error');
  renderCategoriesModal();
  openModal('modal-categories');
}

/** Одна строка таблицы категории — уровень: название, добыча, вид бонуса и %. */
function levelRowHtml(cat, lvl) {
  const typeId = cat.bonusType?.[lvl] || '';
  return `
    <div class="level-row contents" data-level="${lvl}">
      <span class="text-[10px] text-gray-500 text-center">${lvl}</span>
      <input type="text" class="cat-level-name w-full border rounded p-1 text-xs dark:bg-gray-700 dark:border-gray-600"
             value="${escapeHtml(cat.levelNames?.[lvl] || '')}" placeholder="${escapeHtml(cat.name)}">
      <input type="number" min="0" class="cat-income w-full border rounded p-1 text-xs text-center dark:bg-gray-700 dark:border-gray-600"
             value="${Number(cat.income?.[lvl] || 0)}" ${cat.noIncome ? 'disabled' : ''}>
      <select class="cat-bonus-type w-full border rounded p-1 text-[10px] dark:bg-gray-700 dark:border-gray-600" title="Бонус территории на этом уровне">
        <option value="" ${!typeId ? 'selected' : ''}>— бонуса нет —</option>
        ${BONUS_TYPES.map((b) => `<option value="${b.id}" ${typeId === b.id ? 'selected' : ''} title="${escapeHtml(b.name)}">${escapeHtml(BONUS_SHORT[b.id] || b.name)}</option>`).join('')}
      </select>
      <input type="number" min="0" class="cat-bonus w-full border rounded p-1 text-xs text-center dark:bg-gray-700 dark:border-gray-600"
             value="${Number(cat.bonus?.[lvl] || 0)}" ${typeId ? '' : 'disabled'} title="Бонус в процентах">
    </div>`;
}

function renderCategoriesModal() {
  const list = document.getElementById('categories-list');
  const sub = document.getElementById('categories-subtitle');
  if (sub) {
    sub.textContent = `Вариант карты: «${currentMap?.name || '—'}». Уровней — до ${MAX_TERRITORY_LEVELS}. ` +
      'У каждого уровня своё название территории, добыча ресурса и бонус (вид + %). Ресурс и бонус могут быть ' +
      'вместе, по отдельности или отсутствовать. «Налог» отключает добычу ресурса (как у торгового поста).';
  }
  if (!list) return;
  if (!workingCategories.length) {
    list.innerHTML = '<p class="text-xs text-gray-500">Категорий нет — добавьте хотя бы одну.</p>';
    return;
  }
  list.innerHTML = workingCategories.map((cat, i) => `
    <div class="cat-card border dark:border-gray-700 rounded p-2" data-idx="${i}">
      <div class="flex flex-wrap gap-1.5 items-center mb-1.5">
        <span class="flex-1 min-w-[120px] text-xs font-semibold truncate" title="${escapeHtml(cat.name)}">${escapeHtml(cat.name)}</span>
        <select data-field="icon" class="border rounded p-1.5 text-xs dark:bg-gray-700 dark:border-gray-600" title="Форма маркера на карте">
          ${CATEGORY_ICONS.map((k) => `<option value="${k}" ${cat.icon === k ? 'selected' : ''}>${ICON_LABELS[k]}</option>`).join('')}
        </select>
        <input type="text" data-field="resourceName" value="${escapeHtml(cat.resourceName || '')}" placeholder="Ресурс"
               class="w-24 border rounded p-1.5 text-xs dark:bg-gray-700 dark:border-gray-600">
        <label class="flex items-center gap-1 text-[10px] cursor-pointer" title="Без добычи ресурса">
          <input type="checkbox" data-field="noIncome" ${cat.noIncome ? 'checked' : ''}>налог
        </label>
        <button data-action="del-cat" data-del-idx="${i}" class="px-2 py-1 bg-red-600 text-white rounded text-xs hover:bg-red-700" title="Удалить категорию"><i class="fas fa-trash"></i></button>
      </div>
      <div class="grid grid-cols-[24px_minmax(0,1.4fr)_74px_minmax(0,1.2fr)_56px] gap-1 items-center">
        <span class="text-[9px] text-gray-400 text-center">Ур.</span>
        <span class="text-[9px] text-gray-400">Название</span>
        <span class="text-[9px] text-gray-400 text-center">Добыча</span>
        <span class="text-[9px] text-gray-400">Бонус</span>
        <span class="text-[9px] text-gray-400 text-center">%</span>
        ${Array.from({ length: MAX_TERRITORY_LEVELS }, (_, k) => levelRowHtml(cat, k + 1)).join('')}
      </div>
    </div>`).join('');

  // Вид бонуса включает/выключает поле процентов в своей строке
  list.querySelectorAll('.cat-bonus-type').forEach((sel) => {
    sel.addEventListener('change', () => {
      const row = sel.closest('.level-row');
      const bInput = row?.querySelector('.cat-bonus');
      if (bInput) bInput.disabled = !sel.value;
    });
  });
  // Галочка «налог» выключает поля добычи у всей категории
  list.querySelectorAll('[data-field="noIncome"]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const card = cb.closest('.cat-card');
      card?.querySelectorAll('.cat-income').forEach((inp) => { inp.disabled = cb.checked; });
    });
  });
}

/** Забирает значения формы в workingCategories. */
function readCategoriesModal() {
  const list = document.getElementById('categories-list');
  if (!list) return;
  list.querySelectorAll('.cat-card').forEach((card) => {
    const cat = workingCategories[parseInt(card.dataset.idx, 10)];
    if (!cat) return;
    cat.icon = card.querySelector('[data-field="icon"]')?.value || cat.icon;
    cat.resourceName = (card.querySelector('[data-field="resourceName"]')?.value || '').trim();
    cat.noIncome = !!card.querySelector('[data-field="noIncome"]')?.checked;

    const income = {}, bonus = {}, bonusType = {}, levelNames = {};
    card.querySelectorAll('.level-row').forEach((row) => {
      const lvl = parseInt(row.dataset.level, 10);
      const inc = parseInt(row.querySelector('.cat-income')?.value, 10);
      income[lvl] = Number.isFinite(inc) && inc >= 0 ? inc : 0;
      const b = parseInt(row.querySelector('.cat-bonus')?.value, 10);
      bonus[lvl] = Number.isFinite(b) && b >= 0 ? b : 0;
      const type = row.querySelector('.cat-bonus-type')?.value || '';
      if (type) bonusType[lvl] = type;
      const name = (row.querySelector('.cat-level-name')?.value || '').trim();
      if (name) levelNames[lvl] = name;
    });
    cat.income = income;
    cat.bonus = bonus;
    cat.bonusType = bonusType;
    cat.levelNames = levelNames;
  });
}

async function addCategoryRow() {
  if (!currentMap) return toast('Загрузите вариант карты', 'error');
  readCategoriesModal();
  const name = await customPrompt('Название новой категории:', '');
  if (!name || !name.trim()) return;
  workingCategories.push({
    id: makeCategoryId(name.trim()),
    name: name.trim(),
    icon: 'city',
    resourceName: '',
    noIncome: false,
    income: emptyIncome(),
    bonusType: {},
    bonus: emptyBonus(),
    levelNames: {},
  });
  renderCategoriesModal();
}

async function saveCategoriesFromModal() {
  if (!currentMap) return;
  readCategoriesModal();
  if (!workingCategories.length) return toast('Нужна хотя бы одна категория', 'error');
  workingCategories = sanitizeCategories(workingCategories);
  await persistMapMeta();
  closeModal('modal-categories');
  renderCategoriesModal();
  toast('Категории и добыча сохранены', 'success');
}

/* ─── Стороны света (карты, разделённые на 9 секций) ─── */

function openSidesModal() {
  if (!currentMap) return toast('Разметка задаётся для загруженного варианта карты — загрузите SVG', 'error');
  renderSidesModal();
  openModal('modal-sides');
}

/** Состояние модалки: вкл/выкл + зоны, редактируемые до «Сохранить». */
function sidesDraft() {
  return {
    enabled: !!workingSides?.enabled,
    zones: { ...(workingSides?.zones || {}) },
  };
}

let sidesDraftState = null;

function renderSidesModal() {
  const cb = document.getElementById('sides-enabled');
  const zonesEl = document.getElementById('sides-zones');
  const summaryEl = document.getElementById('sides-summary');
  if (!zonesEl) return;
  if (!sidesDraftState) sidesDraftState = sidesDraft();
  if (cb) cb.checked = sidesDraftState.enabled;

  const allIds = getAllTerritoryIds();
  const zoneOf = (tid) => sidesDraftState.zones[tid] || null;
  const counts = {};
  allIds.forEach((tid) => {
    const z = zoneOf(tid);
    if (z) counts[z] = (counts[z] || 0) + 1;
  });
  const unassigned = allIds.filter((tid) => !zoneOf(tid)).length;

  if (summaryEl) {
    summaryEl.textContent = unassigned
      ? `Без зоны: ${unassigned} из ${allIds.length} терр. — они останутся на «Полной карте сезона».`
      : `Все ${allIds.length} территорий размечены по секциям.`;
  }

  // Карточка на каждую из 9 зон: счётчик + список территорий с селектом зоны
  zonesEl.innerHTML = SIDE_ZONES.map((z) => {
    const inZone = allIds.filter((tid) => zoneOf(tid) === z.id);
    const rows = inZone.map((tid) => `
      <div class="flex items-center gap-1 text-[11px]">
        <span class="flex-1 truncate font-mono" title="${escapeHtml(tid)}">${escapeHtml(tid)}</span>
        <button data-move-zone="${escapeHtml(tid)}" data-from="${z.id}"
                class="px-1.5 py-0.5 bg-gray-200 dark:bg-gray-700 rounded hover:bg-gray-300 dark:hover:bg-gray-600"
                title="Переместить в другую секцию"><i class="fas fa-arrows-alt"></i></button>
      </div>`).join('');
    return `
      <div class="border dark:border-gray-700 rounded p-2 ${z.id === 'center' ? 'ring-1 ring-yellow-500/60' : ''}">
        <div class="flex items-center justify-between mb-1">
          <span class="text-xs font-semibold ${z.id === 'center' ? 'text-yellow-600 dark:text-yellow-400' : ''}">${z.name}</span>
          <span class="text-[10px] text-gray-500">${inZone.length} терр.</span>
        </div>
        <div class="max-h-24 overflow-y-auto space-y-0.5">${rows || '<div class="text-[10px] text-gray-400 italic">пусто</div>'}</div>
      </div>`;
  }).join('');

  zonesEl.querySelectorAll('[data-move-zone]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.moveZone;
      const current = zoneOf(tid);
      const idx = SIDE_ZONES.findIndex((z) => z.id === current);
      const next = SIDE_ZONES[(idx + 1) % SIDE_ZONES.length];
      sidesDraftState.zones[tid] = next.id;
      renderSidesModal();
    });
  });
}

function autoAssignSidesManual() {
  const svg = document.querySelector('#map-container svg');
  const centers = territoryCenters(svg);
  if (!centers.length) return toast('Нет территорий с геометрией для разметки', 'error');
  const zones = autoAssignSides(centers);
  if (!zones) return toast('Не удалось разметить карту автоматически', 'error');
  sidesDraftState = sidesDraftState || sidesDraft();
  sidesDraftState.zones = zones;
  sidesDraftState.enabled = true;
  const cb = document.getElementById('sides-enabled');
  if (cb) cb.checked = true;
  renderSidesModal();
  toast('Разметка выполнена автоматически — проверьте и сохраните', 'success');
}

async function saveSidesFromModal() {
  if (!currentMap) return;
  const cb = document.getElementById('sides-enabled');
  const enabled = !!cb?.checked;
  const zones = enabled ? (sidesDraftState?.zones || {}) : {};
  workingSides = sanitizeSides(enabled ? { enabled, zones } : null);
  await persistMapMeta();
  sidesDraftState = null;
  closeModal('modal-sides');
  toast(enabled ? 'Разметка сторон света сохранена' : 'Разметка сторон света выключена', 'success');
}

/* ─── Размножение карты (кубок сезона → полная карта 3×3) ─── */

// Повороты 9 секций (строки сверху вниз, центр — пятая).
// По умолчанию: центр без поворота, остальные по часовой стрелке.
const TILE_DEFAULT_ROTS = [0, 1, 2, 3, 0, 3, 2, 1, 0];
let tileRots = null;

function openTileModal() {
  if (!currentMap) return toast('Размножается загруженный вариант карты — загрузите SVG', 'error');
  tileRots = TILE_DEFAULT_ROTS.slice();
  const nameEl = document.getElementById('tile-name');
  if (nameEl) nameEl.value = (currentMap?.name || 'Карта') + ' — полная';
  renderTileModal();
  openModal('modal-tile');
}

function resetTileRots() {
  tileRots = TILE_DEFAULT_ROTS.slice();
  renderTileModal();
}

function renderTileModal() {
  const grid = document.getElementById('tile-grid');
  const summary = document.getElementById('tile-summary');
  if (!grid) return;
  const icons = ['0°', '90°', '180°', '270°'];
  grid.innerHTML = SIDE_ZONES.map((z, i) => `
    <button type="button" data-tile-rot="${i}"
            class="px-2 py-2 rounded border text-xs font-semibold transition
                   ${z.id === 'center'
                     ? 'border-yellow-500 bg-yellow-50 dark:bg-yellow-900/20 text-yellow-700 dark:text-yellow-300'
                     : 'border-gray-300 dark:border-gray-600 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600'}">
      ${z.name}<br><span class="text-[10px] font-normal">${icons[tileRots[i]]}</span>
    </button>`).join('');
  grid.querySelectorAll('[data-tile-rot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const i = parseInt(btn.dataset.tileRot, 10);
      tileRots[i] = (tileRots[i] + 1) % 4;
      renderTileModal();
    });
  });
  if (summary) {
    const total = getAllTerritoryIds().length;
    summary.textContent = `Будет создано 9 копий × ${total} = ${total * 9} территорий. `
      + 'После создания категории и уровни настраиваются как обычно.';
  }
}

async function createTiledMap() {
  if (!currentMap) return;
  const name = (document.getElementById('tile-name')?.value || '').trim()
    || (currentMap?.name || 'Карта') + ' — полная';
  try {
    const { svgText, territoryIds } = tileMapSvg(currentMap.svgText, { rot: tileRots });
    const id = await createMap({
      name,
      svgText,
      categories: defaultCategories(),
      territories: {},
    });
    closeModal('modal-tile');
    toast(`Карта «${name}» создана: территорий ${territoryIds.length}`, 'success');
    window.location.href = 'admin.html?map=' + encodeURIComponent(id);
  } catch (err) {
    console.error(err);
    toast('Не удалось размножить карту: ' + err.message, 'error');
  }
}

/* ═══════════════════════════════════════════════════════════════
   СОЮЗЫ
   ═══════════════════════════════════════════════════════════════ */

function renderAlliances() {
  renderAlliancesRanking('alliances-ranking', workingAlliances, {
    layout: 'row',
    emptyText: 'Нет союзов. Нажмите «+».',
    stats: computeAllianceStats(workingAssignments),
    incomes: computeAllianceIncomes(workingAssignments),
    bonuses: computeAllianceBonuses(workingAssignments),
    onMoveRank: moveRank,
    onEdit: editAlliance,
    onDelete: deleteAlliance,
  });
}

function moveRank(id, dir) {
  const idx = workingAlliances.findIndex((a) => a.id === id);
  if (idx < 0) return;
  const newIdx = idx + dir;
  if (newIdx < 0 || newIdx >= workingAlliances.length) return;
  [workingAlliances[idx], workingAlliances[newIdx]] = [workingAlliances[newIdx], workingAlliances[idx]];
  renumberRanks(workingAlliances);
  hasUnsavedChanges = true;
  renderAll();
}

function initAllianceModal() {
  on('btn-add-alliance', 'click', (e) => {
    e.stopPropagation();
    openModal('modal-alliance');
    const tag = document.getElementById('al-tag');
    const name = document.getElementById('al-name');
    if (tag) tag.value = '';
    if (name) name.value = '';
    const color = document.getElementById('al-color');
    if (color) color.value = pickUniqueColor(workingAlliances.map((a) => a.color));
  });
  on('btn-close-alliance', 'click', () => closeModal('modal-alliance'));
  on('btn-save-alliance', 'click', saveNewAlliance);
}

function saveNewAlliance() {
  const rawTag = document.getElementById('al-tag').value.trim().toUpperCase();
  const name = document.getElementById('al-name').value.trim();
  let color = document.getElementById('al-color').value;

  const check = validateTag(rawTag, workingAlliances);
  if (!check.ok) return toast(check.error, 'error');

  if (!color || color === '#000000') color = pickUniqueColor(workingAlliances.map((a) => a.color));

  workingAlliances.push({
    id: createAllianceId(),
    tag: check.tag,
    name,
    color,
    rank: workingAlliances.length + 1,
  });
  hasUnsavedChanges = true;
  closeModal('modal-alliance');
  renderAll();
  toast('Союз добавлен. Не забудьте «Сохранить карту»', 'success');
}

async function editAlliance(id) {
  const a = workingAlliances.find((x) => x.id === id);
  if (!a) return;

  const tagAnswer = await customPrompt('Новый тег (3 символа):', a.tag);
  if (tagAnswer === null) return;
  const check = validateTag(tagAnswer, workingAlliances, id);
  if (!check.ok) return toast(check.error, 'error');

  const nameAnswer = await customPrompt('Название:', a.name || '');
  a.tag = check.tag;
  a.name = nameAnswer ?? a.name;
  hasUnsavedChanges = true;
  renderAll();
}

async function deleteAlliance(id) {
  if (!await customConfirm('Удалить союз? Все его территории освободятся.')) return;
  workingAlliances = workingAlliances.filter((a) => a.id !== id);
  renumberRanks(workingAlliances);
  Object.keys(workingAssignments).forEach((k) => {
    if (workingAssignments[k] === id) delete workingAssignments[k];
  });
  if (selectedAllianceId === id) selectedAllianceId = null;
  hasUnsavedChanges = true;
  applyWorking();
  renderAll();
}

function shuffleColors() {
  if (!workingAlliances.length) return toast('Нет союзов', 'error');
  shuffleAllianceColors(workingAlliances);
  hasUnsavedChanges = true;
  applyWorking();
  renderAll();
  toast('Цвета переназначены', 'success');
}

/* ═══════════════════════════════════════════════════════════════
   УПРАВЛЕНИЕ КАРТОЙ (основная панель)
   ═══════════════════════════════════════════════════════════════ */

function initMapDataControls() {
  document.querySelectorAll('input[name="edit-mode"]').forEach((r) => {
    r.addEventListener('change', (e) => setEditMode(e.target.value));
  });

  on('alliance-select', 'change', (e) => {
    selectedAllianceId = e.target.value || null;
    if (mode === MODES.territoryToAlliance && selectedAllianceId) applyAllianceToSelected(true);
  });
  on('btn-apply-alliance', 'click', () => applyAllianceToSelected(false));

  on('btn-select-all', 'click', () => {
    toast(`Выбрано: ${selectAllFiltered()}`, 'success');
    updateSlidersFromSelection();
  });
  on('btn-clear-selection', 'click', () => {
    clearSelection();
    toast('Выбор сброшен', 'success');
  });

  on('btn-clear-territories', 'click', async () => {
    if (!await customConfirm('Очистить ВСЕ назначения территорий?')) return;
    workingAssignments = {};
    clearSelection();
    hasUnsavedChanges = true;
    applyWorking();
    renderAlliances();
    toast('Назначения очищены', 'success');
  });

  on('btn-save-map', 'click', saveMapData);
  on('btn-shuffle-colors', 'click', async () => {
    if (!await customConfirm('Переназначить случайные цвета всем союзам?')) return;
    shuffleColors();
  });
}

/* ═══════════════════════════════════════════════════════════════
   ПОДПИСИ (основная панель)
   ═══════════════════════════════════════════════════════════════ */

function initLabelControls() {
  const applyToSelected = (mutator) => {
    const patched = patchSelectedLabels(mutator);
    if (!patched) return toast('Сначала выберите территории', 'error');
    setLabelSettings(patched.settings);
  };

  const sliders = [
    { id: 'lbl-dx', key: 'dx' },
    { id: 'lbl-dy', key: 'dy' },
    { id: 'lbl-rot', key: 'rotation' },
    { id: 'lbl-scale', key: 'scale' },
  ];
  sliders.forEach(({ id, key }) => {
    on(id, 'input', (e) => applyToSelected((c) => ({ ...c, [key]: parseFloat(e.target.value) })));
  });

  on('lbl-global-scale', 'input', (e) => {
    const value = parseFloat(e.target.value);
    const settings = getLabelSettings();
    getAllTerritoryIds().forEach((id) => {
      settings[id] = { ...(settings[id] || DEFAULT_LABEL_CFG), scale: value };
    });
    setLabelSettings(settings);
  });

  on('btn-reset-selected', 'click', async () => {
    const ids = getSelected();
    if (!ids.length) return toast('Выберите территории', 'error');
    const updates = resetLabelCfg({}, ids);
    await saveLabelSettings(updates, true);
    updateSlidersFromSelection();
    toast('Сброшено у выбранных', 'success');
  });

  on('btn-reset-all', 'click', async () => {
    if (!await customConfirm('Сбросить все настройки подписей?')) return;
    const all = resetLabelCfg({}, getAllTerritoryIds());
    await saveLabelSettings(all, true);
    updateSlidersFromSelection();
    toast('Сброшено у всех', 'success');
  });

  on('btn-save-labels', 'click', async () => {
    await saveLabelSettings(getLabelSettings());
    toast('Настройки подписей сохранены', 'success');
  });

  on('chk-edit-labels-mode', 'change', (e) => setLabelEditMode(e.target.checked));

  on('chk-drag-drop', 'change', (e) => {
    if (!enableDragDrop(e.target.checked)) {
      e.target.checked = false;
      return;
    }
    toast(e.target.checked ? 'Перетаскивание включено. Зажмите выделенную территорию.' : 'Перетаскивание выключено', 'info');
  });

  // ⭐ Исправлено: раньше обработчик был пустым, чекбокс не действовал
  on('chk-multi-select', 'change', (e) => { isMultiSelect = e.target.checked; });

  on('btn-label-select-all', 'click', () => {
    if (!labelEditMode) return toast('Включите режим надписей', 'error');
    toast(`Выбрано: ${selectAllFiltered()}`, 'success');
    updateSlidersFromSelection();
  });
  on('btn-label-clear-selection', 'click', () => {
    clearSelection();
    toast('Выбор сброшен', 'success');
    updateSlidersFromSelection();
  });
}

/** Включает/выключает перетаскивание; false — если режим надписей не активен. */
function enableDragDrop(val) {
  if (val && !labelEditMode) {
    toast('Сначала включите «Режим редактирования надписей»', 'info');
    return false;
  }
  setDragMode(val);
  const fsDD = document.getElementById('fs-chk-drag-drop');
  if (fsDD) fsDD.checked = val;
  document.getElementById('fullscreen-edit-panel')?.applyTouchpadState?.();
  return true;
}

/** Единая точка синхронизации слайдеров обеих панелей. */
function updateSlidersFromSelection() {
  syncLabelSliders({ panelId: 'label-selection-controls' });
  syncCategorySelects();
}
window.updateSlidersFromSelection = updateSlidersFromSelection;

/** Переключает режим подписей из любого источника (главная или FS-панель). */
function setLabelEditMode(val) {
  labelEditMode = val;
  setLabelEditModeCore(val);

  ['chk-edit-labels-mode', 'fs-chk-edit-labels'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.checked = val;
  });
  setControlsEnabled(document.getElementById('label-selection-controls'), val);
  document.getElementById('fullscreen-edit-panel')?.refreshLabelsMode?.(val);

  if (!val) enableDragDrop(false);
  clearSelection();
  updateSlidersFromSelection();
  toast(val ? 'Режим надписей включен. Выделяйте территории.' : 'Режим надписей выключен', 'info');
}

/* ═══════════════════════════════════════════════════════════════
   ТУЛБАР
   ═══════════════════════════════════════════════════════════════ */

function initToolbar() {
  setupLabelsToggle('btn-toggle-labels');
  setupUnassignedIconsToggle('btn-toggle-icons');

  const btnHidden = document.getElementById('btn-toggle-hidden');
  const updateBtnHidden = () => {
    if (!btnHidden) return;
    const active = isHiddenLabelsVisible();
    paintToolButton(btnHidden, active, { kind: 'hidden' });
    btnHidden.innerHTML = (active ? ICONS.eye : ICONS.eyeSlash) + 'Скрытый текст' + (active ? ' вкл' : '');
  };

  if (btnHidden) {
    btnHidden.addEventListener('click', () => {
      toggleHiddenLabelsExternal();
      updateBtnHidden();
    });
    updateBtnHidden();
  }

  on('btn-download', 'click', () => openModal('modal-download'));
  on('modal-download', 'click', (e) => {
    const btn = e.target.closest('[data-download]');
    if (!btn) return;
    const [theme, kind] = btn.dataset.download.split('-');
    closeModal('modal-download');
    exportMapPNG(kind === 'labels', theme);
  });
  on('btn-close-download', 'click', () => closeModal('modal-download'));
}

/* ═══════════════════════════════════════════════════════════════
   ПОЛНОЭКРАННАЯ ПАНЕЛЬ — единая реализация из fs-panel.js
   ═══════════════════════════════════════════════════════════════ */

function initFsPanel() {
  createFsPanel({
    containerId: 'map-container',
    features: { dragDrop: true, limits: false },
    isVisible: () => ({ labels: isLabelsVisible(), icons: isUnassignedIconsVisible() }),
    isEditMode: () => isMapEditMode(),
    onSetEditMode: (val) => {
      setMapEditMode(val);
      if (!val) clearSelection();
      return true;
    },

    onSetMode: (m) => {
      if (labelEditMode) {
        toast('Выключите режим надписей', 'error');
        syncFsMode(mode);
        return;
      }
      mode = m;
      syncFsMode(m);
      clearSelection();
    },
    onSetAlliance: (id) => {
      selectedAllianceId = id;
      const main = document.getElementById('alliance-select');
      if (main) main.value = id || '';
      if (mode === MODES.territoryToAlliance && id) applyAllianceToSelected(true);
    },
    onApplyAlliance: () => applyAllianceToSelected(false),
    onSetAdjacency: (val) => syncFsAdjacency(val),
    onSelectAll: () => selectAllFiltered(),
    onClearSelection: () => clearSelection(),
    onClearSelected: () => {
      const sel = getSelected();
      if (!sel.length) return toast('Ничего не выбрано', 'error');
      sel.forEach((id) => delete workingAssignments[id]);
      clearSelection();
      hasUnsavedChanges = true;
      applyWorking();
      renderAlliances();
      toast('Очищено выбранное', 'success');
    },
    onClearAll: async () => {
      if (!await customConfirm('Очистить все назначения?')) return;
      workingAssignments = {};
      clearSelection();
      hasUnsavedChanges = true;
      applyWorking();
      renderAlliances();
      toast('Очищено всё', 'success');
    },
    onShuffleColors: async () => {
      if (!workingAlliances.length) return toast('Нет союзов', 'error');
      shuffleColors();
    },
    onSetEditLabels: (val) => setLabelEditMode(val),
    onSetHiddenLabels: (val) => {
      // Как кнопка «Скрытый текст» на тулбаре: в режиме надписей показываем всё
      if (val && !isHiddenLabelsVisible()) document.getElementById('btn-toggle-hidden')?.click();
    },
    onSetDragDrop: (val) => enableDragDrop(val),
    onPatchLabels: (mutator) => {
      const patched = patchSelectedLabels(mutator);
      if (patched) setLabelSettings(patched.settings);
    },
    onResetLabels: async (ids) => {
      await saveLabelSettings(resetLabelCfg(getLabelSettings(), ids));
    },
    onSaveLabels: async () => { await saveLabelSettings(getLabelSettings()); },
    onSyncSliders: () => updateSlidersFromSelection(),
    isLabelEditMode: () => labelEditMode,
  });

  // Панель создаётся скрытой — синхронизируем текущий режим
  syncFsMode(mode);

  // map-core дергает этот хук при клике по кнопкам тулбара, чтобы FS-панель
  // перекрасила свои переключатели «Подписи»/«Иконки» в актуальное состояние.
  window.updateFsVisualToggles = () =>
    document.getElementById('fullscreen-edit-panel')?.refreshVisualToggles?.();
}
