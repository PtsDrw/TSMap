import { db } from './firebase-config.js';
import { doc, getDoc, setDoc, collection, getDocs } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { toast, resourceImgHtml } from './utils.js';
import {
  FALLBACK_VIEWBOX, LABELS_STATE_KEY, UNASSIGNED_ICONS_KEY, LEGEND_COLLAPSED_KEY,
  LEGEND_MOBILE_QUERY,
  TRADE_STROKE_WIDTH, SVG_NS, TERRITORY_TYPES, LEVEL_BY_TYPE,
  ICON_SIZE, ICON_HALF, ICON_GAP, ICON_COLORS, ICON_TEXT_COLORS,
  LEGEND_ICON_POINTS, LABEL_OVERFLOW_STROKE, LABEL_TEMPLATE_STROKE,
  DEFAULT_RESOURCE_NAMES, EXPORT_THEMES,
  ARCADIA_ID, TEMPLATE_TAG,
  MAX_TERRITORY_LEVELS, LEGACY_CATEGORY_BY_LETTER,
} from './constants.js';
import {
  getMap, getActiveMapId, defaultCategories, sanitizeCategories,
  sanitizeTerritoryMeta, BONUS_TYPES, repairTerritoryPaths,
  SIDE_ZONES, sanitizeSides,
} from './maps-store.js';

// Проброс типов бонусов для UI (common-ui.js)
export { BONUS_TYPES };

let panZoom = null;
let svgRoot = null;
let originalSvgText = '';
let originalSvgViewBox = null;

// ═══ Активный вариант карты ═══
// null — работает старая встроенная карта (assets/map.svg), где тип и уровень
// территории зашиты в id. Иначе — карта из Firestore (коллекция «maps»).
let activeMap = null;
let categoryList = defaultCategories();
let territoryMeta = {};
// Разметка сторон света карты (9 секций): { enabled, zones: {tid: zoneId} }
// или null у обычных карт. activeSide — текущий выбранный сектор ('all' —
// вся карта сезона). Управляется панелью .side-picker у карты.
let sidesInfo = null;
let activeSide = 'all';
let sidePickerEl = null;
let labelSettings = {};
let allianceMap = {};
let territoryAssignments = {};
let selectedTerritories = new Set();
let showUnassignedIcons = false;
let showHiddenLabels = false;
let resourceNames = { ...DEFAULT_RESOURCE_NAMES };

let isDragMode = false;
let isDragging = false;
let dragTargetId = null;
let dragStartSettings = null;
let dragStartPoint = null;
// Таймер мигающей обводки территорий союза (страница гостя)
let flashTimer = null;
// Мигание рисуем вручную: CSS-анимация stroke-width не перерисовывается
// на части мобильных браузеров (iOS/Safari) и отключается системной
// настройкой «уменьшить движение», из-за чего подсветка выглядела статичной.
let flashBlinkTimer = null;
let flashBlinkOn = false;
// Исходные позиции подсвеченных территорий — для восстановления порядка
let flashOrder = [];
// Номер текущей анимации фокуса: новый вызов отменяет предыдущий
let focusGeneration = 0;

// Перекраска состояния pan/zoom после смены режима (заполняется в addMapControls)
let refreshPanState = null;
// Перерисовка кнопок управления картой (ставится в addMapControls)
let renderControlsRef = null;

/**
 * Состояние режима редактирования карты. Живёт на уровне модуля, а не внутри
 * addMapControls: хуки _getEditMode/_setEditMode должны работать даже если
 * svg-pan-zoom не инициализировался (иначе тап по территории падал бы).
 */
const editModeState = { value: false };

/**
 * Включает/выключает режим редактирования карты извне (переключатель в FS-панели).
 */
export function setMapEditMode(val) {
  svgRoot?.parentElement?._setEditMode?.(!!val);
}

/** Текущее состояние режима редактирования (для перерисовки переключателя). */
export function isMapEditMode() {
  return !!svgRoot?.parentElement?._getEditMode?.();
}

/** Тач-устройство (телефон/планшет) — там жесты идут через touch-события. */
export function isTouchDevice() {
  return 'ontouchstart' in window || navigator.maxTouchPoints > 0;
}

/** Карта открыта на весь экран (нативный fullscreen или CSS-fallback). */
export function isMapFullscreen() {
  const c = svgRoot?.parentElement;
  if (!c) return false;
  return c.classList.contains('is-fullscreen') || c.classList.contains('fullscreen-fallback');
}

/**
 * Сообщает подписчикам о смене полноэкранного режима. Нужен потому, что при
 * CSS-fallback (iPhone, где у div нет requestFullscreen) браузер не присылает
 * fullscreenchange, и панели не узнали бы о переключении.
 */
function notifyFullscreenLayout() {
  window.dispatchEvent(new Event('map-fullscreenchange'));
}

/**
 * Принудительно задаёт видимость «скрытого текста» (подписи, не влезающие
 * в территорию). Возвращает актуальное состояние.
 */
export function setHiddenLabelsVisible(val) {
  const next = !!val;
  if (showHiddenLabels === next) return next;
  showHiddenLabels = next;
  buildLabelsLayer();
  return next;
}
// Режим размещения надписей: тап по территории должен её выделять даже при
// выключенном общем редактировании карты (актуально для полноэкранной панели).
// Включается вместе с режимом надписей в setLabelEditMode().
let labelPickMode = false;

/**
 * На телефоне в полноэкранном режиме подпись двигают тачпадом в нижней панели,
 * поэтому перетаскивание пальцем по карте отключается, а тап — выделяет.
 */
function touchLabelPicking() {
  return labelPickMode && isTouchDevice() && isMapFullscreen();
}

/**
 * Сдвигает подписи территорий на delta в экранных пикселях.
 * Нужен тачпаду в нижней панели: палец двигается по площадке, а подписи
 * смещаются относительно текущих значений — сам текст пальцем не закрыт.
 * @param {string|string[]} ids одна территория или список
 * @returns {number} сколько подписей сдвинуто
 */
export function nudgeLabelByScreen(ids, dxPx, dyPx) {
  if (!svgRoot) return 0;
  const list = Array.isArray(ids) ? ids : [ids];
  const ctm = svgRoot.getScreenCTM();
  const sx = ctm && ctm.a ? Math.abs(ctm.a) : 1;
  const sy = ctm && ctm.d ? Math.abs(ctm.d) : 1;
  let count = 0;
  list.forEach((id) => {
    if (!id || !svgRoot.getElementById(id)) return;
    if (!labelSettings[id]) labelSettings[id] = {};
    const cfg = labelSettings[id];
    cfg.dx = (cfg.dx || 0) + dxPx / sx;
    cfg.dy = (cfg.dy || 0) + dyPx / sy;
    count++;
  });
  if (count) buildLabelsLayer();
  return count;
}

/** Сохраняет настройки подписей территорий (после жеста тачпада). */
export async function commitLabelSettings(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter((id) => id && labelSettings[id]);
  if (!list.length) return;
  const payload = {};
  list.forEach((id) => { payload[id] = labelSettings[id]; });
  await saveLabelSettings(payload);
  if (typeof window.updateSlidersFromSelection === 'function') window.updateSlidersFromSelection();
}

/** Прерывает перетаскивание подписи, не сохраняя результат. */
function cancelLabelDrag() {
  isDragging = false;
  dragTargetId = null;
  dragStartSettings = null;
  dragStartPoint = null;
}

/**
 * Включает/выключает режим перетаскивания подписей.
 * Пока режим включён, панорамирование карты отключено — иначе при движении
 * подписи вместе с ней уезжает и карта.
 */
export function setDragMode(val) {
  isDragMode = !!val;
  if (!isDragMode) cancelLabelDrag();
  refreshPanState?.();
}

// Режим редактирования надписей живёт в модулях страниц; здесь только перерисовка.
// Заодно включаем «режим выбора»: пока размещаются подписи, тап по территории
// должен её выделять, даже если общее редактирование карты выключено.
export function setLabelEditMode(val = true) {
  labelPickMode = !!val;
  buildLabelsLayer();
}

export async function loadResourceNames() {
  try {
    const snap = await getDoc(doc(db, 'meta', 'resources'));
    if (snap.exists()) {
      const data = snap.data();
      resourceNames.city = data.city || 'Медь';
      resourceNames.bastion = data.bastion || 'Кварц';
    }
  } catch (e) { console.warn('Error loading resources:', e); }
  return { ...resourceNames };
}

export async function saveResourceNames({ city, bastion }) {
  resourceNames.city = city || 'Медь';
  resourceNames.bastion = bastion || 'Кварц';
  await setDoc(doc(db, 'meta', 'resources'), resourceNames, { merge: true });
}

export function getResourceNames() { return { ...resourceNames }; }

/**
 * Добыча категории на своём уровне: берётся из таблицы, которую задал админ
 * (category.income[уровень]). Категории без добычи (торговые посты) — 0.
 */
export function getTerritoryIncome(id) {
  const cat = getCategory(getTerritoryCategory(id));
  if (!cat || cat.noIncome) return 0;
  const lvl = getTerritoryLevel(id);
  return cat.income?.[lvl] || 0;
}

/**
 * Бонус территории на её уровне: { id, name, value } или null, если бонуса нет.
 * У каждого уровня свой вид бонуса (category.bonusType[уровень]) и свой %
 * (category.bonus[уровень]).
 */
export function getTerritoryBonus(id) {
  const cat = getCategory(getTerritoryCategory(id));
  if (!cat) return null;
  const lvl = getTerritoryLevel(id);
  const typeId = cat.bonusType?.[lvl] || '';
  const value = cat.bonus?.[lvl] || 0;
  if (!typeId || !(value > 0)) return null;
  const type = BONUS_TYPES.find((b) => b.id === typeId);
  if (!type) return null;
  return { id: type.id, name: type.name, value };
}

/**
 * Название территории её уровня: levelNames[уровень] из настроек категории,
 * иначе имя категории. У старых карт levelNames нет — возвращается имя категории.
 */
export function getTerritoryLevelName(id) {
  const cat = getCategory(getTerritoryCategory(id));
  if (!cat) return null;
  const lvl = getTerritoryLevel(id);
  return cat.levelNames?.[lvl] || cat.name;
}

/** Доход союза по категориям: { [aid]: { [categoryId]: amount } }. */
export function computeAllianceIncomes(assignments) {
  const incomes = {};
  for (const [tid, aid] of Object.entries(assignments || {})) {
    if (!aid) continue;
    const catId = getTerritoryCategory(tid);
    if (!catId) continue;
    const amount = getTerritoryIncome(tid);
    if (!incomes[aid]) incomes[aid] = {};
    incomes[aid][catId] = (incomes[aid][catId] || 0) + amount;
  }
  return incomes;
}

/**
 * Суммарные бонусы (%) союза по его территориям:
 * { [aid]: { [bonusTypeId]: сумма% } }.
 */
export function computeAllianceBonuses(assignments) {
  const bonuses = {};
  for (const [tid, aid] of Object.entries(assignments || {})) {
    if (!aid) continue;
    const info = getTerritoryBonus(tid);
    if (!info) continue;
    if (!bonuses[aid]) bonuses[aid] = {};
    bonuses[aid][info.id] = (bonuses[aid][info.id] || 0) + info.value;
  }
  return bonuses;
}

function createIconShape(kind, ns = SVG_NS) {
  const c = ICON_COLORS[kind] || ICON_COLORS.city;
  const points = kind === 'bastion'
    ? `${ICON_HALF},0 ${ICON_SIZE},0 ${ICON_SIZE},${ICON_HALF + 3} ${ICON_HALF},${ICON_SIZE} 0,${ICON_HALF + 3} 0,0`
    : kind === 'trade'
      ? `${ICON_HALF},0 ${ICON_SIZE},${ICON_HALF} ${ICON_HALF},${ICON_SIZE} 0,${ICON_HALF}`
      : `0,${ICON_HALF - 1} ${ICON_HALF},0 ${ICON_SIZE},${ICON_HALF - 1} ${ICON_SIZE},${ICON_SIZE} 0,${ICON_SIZE}`;

  const shape = document.createElementNS(ns, 'polygon');
  shape.setAttribute('points', points);
  shape.setAttribute('fill', c.fill);
  shape.setAttribute('stroke', c.stroke);
  shape.setAttribute('stroke-width', '0.6');
  shape.setAttribute('stroke-linejoin', 'round');
  return shape;
}

function getIconTextColor(kind) {
  return ICON_TEXT_COLORS[kind] || '#ffffff';
}

function createIconNumber(level, textColor = '#ffffff', ns = SVG_NS) {
  const t = document.createElementNS(ns, 'text');
  t.setAttribute('x', String(ICON_HALF));
  t.setAttribute('y', String(ICON_HALF + 0.5));
  t.setAttribute('text-anchor', 'middle');
  t.setAttribute('dominant-baseline', 'central');
  t.setAttribute('font-family', 'Arial, sans-serif');
  t.setAttribute('font-size', '6.5');
  t.setAttribute('font-weight', 'bold');
  t.setAttribute('fill', textColor);
  t.textContent = String(level);
  return t;
}

function getLabelStyleColors() {
  const isDark = document.documentElement.classList.contains('dark');
  return { fill: isDark ? '#ffffff' : '#000000', stroke: isDark ? '#000000' : '#ffffff' };
}

/**
 * Собирает SVG-группу подписи (иконка + клан-тег).
 * Используется и при живом рендере, и при экспорте PNG — чтобы стили не разъезжались.
 * @param {{ns:string, labelFill:string, labelStroke:string}} opts
 * @returns {Element|null} null, если рисовать нечего
 */
function buildLabelGroup(id, info, alliance, cfg, ox, oy, colors, opts = {}) {
  const ns = opts.ns || SVG_NS;
  const labelFill = opts.labelFill || colors.fill;
  const labelStroke = opts.labelStroke || colors.stroke;

  let tag = '';
  let showTag = false;
  let isOverflowing = false;
  let isTemplate = false;

  if (alliance) {
    tag = alliance.tag;
    const fits = doesTextFit(id, tag, ox, oy, cfg);
    // Показываем, если влезает ИЛИ включен «показать скрытый текст»
    showTag = fits || showHiddenLabels;
    isOverflowing = !fits && showHiddenLabels;
  } else if (showHiddenLabels) {
    tag = TEMPLATE_TAG;
    showTag = true;
    isTemplate = true;
    isOverflowing = !doesTextFit(id, tag, ox, oy, cfg);
  }

  // Иконку рисуем всегда (в т.ч. для showUnassignedIcons без текста)
  const tagWidth = showTag ? measureTextWidth(tag) : 0;
  const finalWidth = showTag ? (ICON_SIZE + ICON_GAP + tagWidth) : ICON_SIZE;
  const startX = -finalWidth / 2;

  const group = document.createElementNS(ns, 'g');
  group.setAttribute('transform', `translate(${ox + (cfg.dx || 0)} ${oy + (cfg.dy || 0)}) rotate(${cfg.rotation || 0}) scale(${cfg.scale || 1})`);

  const iconG = document.createElementNS(ns, 'g');
  iconG.setAttribute('transform', `translate(${startX} -${ICON_HALF})`);
  iconG.appendChild(createIconShape(info.kind, ns));
  iconG.appendChild(createIconNumber(info.level, getIconTextColor(info.kind), ns));
  group.appendChild(iconG);

  if (showTag) {
    const txt = document.createElementNS(ns, 'text');
    txt.setAttribute('x', String(startX + ICON_SIZE + ICON_GAP));
    txt.setAttribute('y', '0');
    txt.setAttribute('text-anchor', 'start');
    txt.setAttribute('dominant-baseline', 'central');
    txt.setAttribute('font-family', 'Arial, sans-serif');
    txt.setAttribute('font-size', '9');
    txt.setAttribute('font-weight', 'bold');
    txt.setAttribute('fill', cfg.fill || labelFill);

    if (isOverflowing) {
      txt.setAttribute('stroke', LABEL_OVERFLOW_STROKE);
      txt.setAttribute('stroke-width', '2');
    } else if (isTemplate) {
      txt.setAttribute('stroke', LABEL_TEMPLATE_STROKE);
      txt.setAttribute('stroke-width', '1.5');
      txt.setAttribute('stroke-dasharray', '2, 2');
    } else {
      txt.setAttribute('stroke', labelStroke);
      txt.setAttribute('stroke-width', '1');
    }

    txt.setAttribute('stroke-linejoin', 'round');
    txt.setAttribute('paint-order', 'stroke');
    txt.textContent = tag;
    group.appendChild(txt);
  }
  return group;
}

const textMeasureCanvas = document.createElement('canvas');
const textMeasureCtx = textMeasureCanvas.getContext('2d');

function measureTextWidth(text, fontSize = 9, fontWeight = 'bold') {
  textMeasureCtx.font = `${fontWeight} ${fontSize}px Arial, sans-serif`;
  return textMeasureCtx.measureText(text).width;
}

function parsePoints(str) {
  if (!str) return [];
  const arr = str.trim().split(/[\s,]+/).map(Number);
  const out = [];
  for (let i = 0; i + 1 < arr.length; i += 2) out.push([arr[i], arr[i + 1]]);
  return out;
}

function isPointInPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1];
    const xj = pts[j][0], yj = pts[j][1];
    const intersect = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function doesTextFit(id, tag, ox, oy, cfg) {
  if (!tag) return false;
  const dx = cfg.dx || 0, dy = cfg.dy || 0;
  const rot = cfg.rotation || 0, scale = cfg.scale || 1;
  const tagWidth = measureTextWidth(tag);
  const totalWidthWithTag = ICON_SIZE + ICON_GAP + tagWidth;
  const totalHeight = Math.max(ICON_SIZE, 9);
  const localW = totalWidthWithTag;
  const localH = totalHeight;
  const startX = -localW / 2;
  const corners = [
    { x: startX, y: -localH / 2 }, { x: startX + localW, y: -localH / 2 },
    { x: startX + localW, y: localH / 2 }, { x: startX, y: localH / 2 }
  ];
  const rad = rot * Math.PI / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const finalCorners = corners.map(c => ({
    x: ox + dx + scale * (c.x * cos - c.y * sin),
    y: oy + dy + scale * (c.x * sin + c.y * cos)
  }));
  const el = svgRoot.getElementById(id);
  if (!el) return true;
  const polyPts = parsePoints(el.getAttribute('points'));
  if (polyPts.length === 0) return true;
  for (const pt of finalCorners) {
    if (!isPointInPolygon(pt.x, pt.y, polyPts)) return false;
  }
  return true;
}

function buildLabelsLayer() {
  if (!svgRoot) return;
  const labelsLayer = svgRoot.getElementById('labels');
  if (!labelsLayer) return;
  labelsLayer.querySelectorAll('.label-group').forEach(el => el.remove());
  labelsLayer.querySelectorAll('.label').forEach(txt => { txt.style.display = 'none'; });

  const colors = getLabelStyleColors();
  // Подписи рисуем на всей карте: выбранная сторона света — это вид камеры,
  // а не ограничение данных (карта сезона остаётся видимой при панораме).
  getAllTerritoryIds().forEach(id => {
    const allianceId = territoryAssignments[id];
    const info = getTerritoryLevelLabel(id);
    if (!info) return;

    const alliance = allianceId ? allianceMap[allianceId] : null;
    // Нераспределённую рисуем только если включены иконки или скрытый текст
    if (!alliance && !showUnassignedIcons && !showHiddenLabels) return;

    const cfg = labelSettings[id] || {};
    const srcTxt = labelsLayer.querySelector(`.label[data-id="${id}"]`);
    if (!srcTxt) return;
    const ox = parseFloat(srcTxt.getAttribute('x')) || 0;
    const oy = parseFloat(srcTxt.getAttribute('y')) || 0;

    const group = buildLabelGroup(id, info, alliance, cfg, ox, oy, colors);
    if (!group) return;
    group.setAttribute('class', 'label-group');
    group.setAttribute('data-id', id);
    group.setAttribute('pointer-events', 'none');
    labelsLayer.appendChild(group);
  });
}

// ═══ Категории территорий активного варианта карты ═══

/** Категории текущего варианта карты (Город / Бастион / Торговый пост + свои). */
export function getCategories() { return categoryList.slice(); }
export function getCategory(id) { return categoryList.find((c) => c.id === id) || null; }
export function getActiveMap() { return activeMap; }
export function getMaxLevels() { return MAX_TERRITORY_LEVELS; }

/**
 * Id категории территории. Приоритет — настройка карты, которую задал админ.
 * Иначе категория выводится из буквы id старой карты (D/Z/G/M/C/V → город,
 * B → бастион, T → торговый пост). У загруженной карты без настройки
 * возвращается null: категория там ещё не задана.
 */
export function getTerritoryCategory(id) {
  const meta = territoryMeta[id];
  if (meta?.cat) return meta.cat;
  if (activeMap) return null;
  const m = String(id || '').match(/^([A-Z])/);
  return m ? (LEGACY_CATEGORY_BY_LETTER[m[1]] || null) : null;
}

/** Форма и цвет маркера категории: 'city' | 'bastion' | 'trade'. */
export function getTerritoryIcon(id) {
  const cat = getCategory(getTerritoryCategory(id));
  return cat ? cat.icon : null;
}

export function getTerritoryType(id) {
  if (activeMap) return getTerritoryCategory(id);
  const m = String(id || '').match(/^([A-Z])/);
  return m ? m[1] : null;
}

export function getTerritoryLevel(id) {
  const meta = territoryMeta[id];
  if (meta?.level) return meta.level;

  // Старая карта: уровень у бастионов/торговых постов в id (B6-8 → 6, T-5-4 → 5),
  // у городов — по типу (деревня — 1, завод — 2, …)
  const s = String(id || '');
  const letter = (s.match(/^([A-Z])/) || [])[1] || null;
  if (letter === 'B' || letter === 'T') {
    const m = s.match(/^[A-Z](\d+)?-/);
    if (!m) return null;
    if (m[1]) return parseInt(m[1]);
    const parts = s.split('-');
    return (parts.length >= 2 && /^\d+$/.test(parts[1])) ? parseInt(parts[1]) : null;
  }
  return LEVEL_BY_TYPE[letter] || null;
}

export function getTerritoryLevelLabel(id) {
  const icon = getTerritoryIcon(id);
  if (!icon) return null;
  const prefix = icon === 'bastion' ? 'B' : icon === 'trade' ? 'T' : 'G';
  return { prefix, level: getTerritoryLevel(id), kind: icon };
}

// ═══ Стороны света (карты, разделённые на 9 секций) ═══

/** Разметка сторон света активного варианта карты (null — обычная карта). */
export function getSidesInfo() { return sidesInfo; }

/** Текущая выбранная сторона света: id зоны или 'all' (полная карта сезона). */
export function getActiveSide() { return activeSide; }

/** Id территорий, относящихся к зоне (null — все территории карты). */
export function getSideTerritoryIds(sideId = activeSide) {
  const all = getAllTerritoryIds();
  // Размноженные карты: стороны света задаются копиями (g[data-side]),
  // разметка зон не нужна — территориями стороны считается вся копия.
  if (sideId !== 'all' && svgRoot) {
    const g = svgRoot.querySelector(`g[data-side="${sideId}"]`);
    if (g) {
      const ids = [];
      g.querySelectorAll('.territory').forEach((t) => { if (t.id) ids.push(t.id); });
      return ids;
    }
  }
  if (!sidesInfo?.enabled || !sidesInfo?.zones || sideId === 'all') return all;
  return all.filter((id) => sidesInfo.zones[id] === sideId);
}

/**
 * Переключает выбранную сторону света. Скрывает территории других зон,
 * снимает выделение с ушедших за пределы выбранной зоны и центрирует
 * выбранную сторону света в кадре.
 * @param {string} sideId id зоны из SIDE_ZONES или 'all'
 */
export function setActiveSide(sideId) {
  // Разрешаем переключение и для размноженных карт без разметки зон:
  // стороны света в них задаются самими копиями (g[data-side]).
  const hasTiledCopies = !!svgRoot?.querySelector('g[data-side]');
  if (!sidesInfo?.enabled && !hasTiledCopies) { activeSide = 'all'; return; }
  activeSide = (sideId === 'all' || SIDE_ZONES.some((z) => z.id === sideId)) ? sideId : 'all';
  applySideVisibility();
  // Снять выделение с территорий вне выбранной зоны
  const allowed = new Set(getSideTerritoryIds(activeSide));
  Array.from(selectedTerritories).forEach((id) => {
    if (!allowed.has(id)) selectTerritory(id, false);
  });
  renderSidePicker();
  // Центрировать выбранную сторону света.
  // На размноженных картах (есть g[data-side]) зоны разметки могут отсутствовать —
  // тогда центрируем по видимой группе-копии.
  const sideEls = activeSide === 'all' ? [] : [...svgRoot.querySelectorAll(`g[data-side="${activeSide}"]`)];
  if (activeSide === 'all') {
    try { panZoom?.resize(); panZoom?.fit(); panZoom?.center(); } catch (e) {}
  } else if (sideEls.length) {
    const ids = [];
    sideEls.forEach((g) => g.querySelectorAll('.territory').forEach((t) => { if (t.id) ids.push(t.id); }));
    if (ids.length) focusTerritories(ids);
  } else {
    focusTerritories(getSideTerritoryIds(activeSide));
  }
}

/**
 * Показывает/скрывает целые ромбы-копии карты (data-side у <g> копии).
 * Это основной механизм сторон света для размноженных карт: выбранная
 * сторона — это ЦЕЛАЯ копия-ромб, остальные скрываются полностью.
 * Для карт без data-side (обычные, не размноженные) — фолбэк по разметке зон.
 */
function applySideVisibility() {
  if (!svgRoot) return;
  // Размноженные карты: стороны света задаются самими копиями (g[data-side]),
  // разметка зон не нужна — скрываем целые ромбы-копии.
  const groups = [...svgRoot.querySelectorAll('g[data-side]')];
  const hideOthers = groups.length
    ? activeSide !== 'all'
    : !!(sidesInfo?.enabled && activeSide !== 'all');

  // 1) Размноженные карты: скрываем целые группы-копии по data-side
  if (groups.length) {
    groups.forEach((g) => {
      const show = !hideOthers || g.getAttribute('data-side') === activeSide;
      g.style.display = show ? '' : 'none';
    });
    return;
  }

  // 2) Обычные карты: скрываем территории и подписи по разметке зон
  const allowed = hideOthers ? new Set(getSideTerritoryIds(activeSide)) : null;
  svgRoot.querySelectorAll('.territory').forEach((el) => {
    if (!el.id) return;
    const show = !hideOthers || allowed.has(el.id);
    el.style.display = show ? '' : 'none';
  });
  const labelsLayer = svgRoot.querySelector('#labels');
  if (labelsLayer) {
    labelsLayer.querySelectorAll('.label-group, .label').forEach((el) => {
      const tid = el.getAttribute('data-id');
      if (!tid) return;
      const show = !hideOthers || (allowed && allowed.has(tid));
      el.style.display = show ? '' : 'none';
    });
  }
}

/** Перерисовка панели выбора сторон света (кнопки + активное состояние). */
function renderSidePicker() {
  if (!sidePickerEl) return;
  const zoneName = activeSide === 'all'
    ? 'Полная карта сезона'
    : (SIDE_ZONES.find((z) => z.id === activeSide)?.name || '');
  sidePickerEl.querySelectorAll('[data-side]').forEach((btn) => {
    const on = btn.dataset.side === activeSide;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  const label = sidePickerEl.querySelector('.side-picker-label');
  if (label) label.textContent = zoneName;
}

/**
 * Панель выбора стороны света у карты. Показывается только если у активного
 * варианта карты включены «части света» (sides.enabled). Кнопка-компас
 * раскрывает сетку 3×3: углы/стороны + «Полная карта сезона» по центру.
 */
function addSidePicker(container) {
  // Компас показываем, если включена разметка сторон ИЛИ карта размножена
  // (у копий есть data-side) — для размноженных сторон света задаются сами.
  const hasTiledCopies = !!svgRoot?.querySelector('g[data-side]');
  const sidesOn = !!sidesInfo?.enabled && Object.keys(sidesInfo.zones || {}).length > 0;
  if (!sidesOn && !hasTiledCopies) return;
  if (sidePickerEl) sidePickerEl.remove();

  const el = document.createElement('div');
  el.className = 'side-picker';
  // Раскладка кнопок повторяет карту: квадрат повёрнут на 45°, поэтому
  // сетка 3×3 в тех же «диагональных» координатах.
  const cells = SIDE_ZONES.map((z) => ({ id: z.id, name: z.name }));
  el.innerHTML = `
    <button type="button" class="side-picker-toggle" title="Стороны света карты">
      <i class="fas fa-compass"></i>
    </button>
    <div class="side-picker-menu hidden">
      <div class="side-picker-grid">
        ${cells.map((z) => `
          <button type="button" data-side="${z.id}" title="${z.name}"
                  class="${z.id === 'center' ? 'side-picker-center' : ''}">${z.name}</button>
        `).join('')}
      </div>
      <button type="button" data-side="all" class="side-picker-all active">
        <i class="fas fa-expand mr-1"></i>Полная карта сезона
      </button>
      <div class="side-picker-label">Полная карта сезона</div>
    </div>`;

  const toggle = el.querySelector('.side-picker-toggle');
  const menu = el.querySelector('.side-picker-menu');
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.classList.toggle('hidden');
  });
  el.addEventListener('click', (e) => e.stopPropagation());
  el.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
  menu.querySelectorAll('[data-side]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setActiveSide(btn.dataset.side);
      menu.classList.add('hidden');
    });
  });
  // Клик мимо панели закрывает меню
  document.addEventListener('click', () => menu.classList.add('hidden'));

  sidePickerEl = el;
  container.appendChild(el);
  renderSidePicker();
}

/** Типы территорий для панели фильтров управляющего (зависят от варианта карты). */
export function getFilterTypes() {
  if (!activeMap) return TERRITORY_TYPES;
  const types = {};
  categoryList.forEach((cat) => {
    types[cat.id] = {
      label: cat.name,
      labelSingular: cat.name,
      subs: true,
      levels: Array.from({ length: MAX_TERRITORY_LEVELS }, (_, i) => i + 1),
      // Свои названия уровней категории (задаёт админ), если заданы
      levelNames: cat.levelNames || {},
    };
  });
  return types;
}

function safeParseViewBox(str) {
  if (typeof str !== 'string' || !str) return null;
  try {
    const parts = str.trim().split(/[\s,]+/).map(Number).filter(n => Number.isFinite(n));
    if (parts.length !== 4 || parts[2] <= 0 || parts[3] <= 0) return null;
    return parts;
  } catch { return null; }
}

function pointOnSegment(px, py, x1, y1, x2, y2, eps = 1.5) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.abs(px - x1) < eps && Math.abs(py - y1) < eps;
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const nx = x1 + t * dx;
  const ny = y1 + t * dy;
  return Math.sqrt((px - nx) ** 2 + (py - ny) ** 2) < eps;
}

function isAdjacent(pts1, pts2, eps = 1.5) {
  for (const [x1, y1] of pts1) {
    for (const [x2, y2] of pts2) {
      if (Math.abs(x1 - x2) < eps && Math.abs(y1 - y2) < eps) return true;
    }
  }
  for (let i = 0; i < pts1.length; i++) {
    const [px, py] = pts1[i];
    for (let j = 0; j < pts2.length; j++) {
      const [x1, y1] = pts2[j];
      const [x2, y2] = pts2[(j + 1) % pts2.length];
      if (pointOnSegment(px, py, x1, y1, x2, y2, eps)) return true;
    }
  }
  for (let i = 0; i < pts2.length; i++) {
    const [px, py] = pts2[i];
    for (let j = 0; j < pts1.length; j++) {
      const [x1, y1] = pts1[j];
      const [x2, y2] = pts1[(j + 1) % pts1.length];
      if (pointOnSegment(px, py, x1, y1, x2, y2, eps)) return true;
    }
  }
  return false;
}

export function getNeighbors(id) {
  if (!svgRoot) return new Set();
  const el = svgRoot.getElementById(id);
  if (!el) return new Set();
  const pts = parsePoints(el.getAttribute('points'));
  const neighbors = new Set();
  svgRoot.querySelectorAll('.territory').forEach(other => {
    if (other.id === id || other.id === 'A') return;
    const otherPts = parsePoints(other.getAttribute('points'));
    if (isAdjacent(pts, otherPts)) neighbors.add(other.id);
  });
  return neighbors;
}

export function canSelectWithAdjacency(territoryId, selectedIds, adjacencyMode) {
  if (!adjacencyMode) return true;
  if (!selectedIds.length) return true;
  const neighbors = getNeighbors(territoryId);
  return selectedIds.some(sid => neighbors.has(sid));
}

function legendRow(kind, label) {
  const c = ICON_COLORS[kind] || ICON_COLORS.city;
  return `
    <div class="map-trade-legend-row">
      <svg width="12" height="12" viewBox="0 0 12 12"><polygon points="${LEGEND_ICON_POINTS[kind] || LEGEND_ICON_POINTS.city}" fill="${c.fill}" stroke="${c.stroke}" stroke-width="0.8"/></svg>
      <span>${label}</span>
    </div>`;
}

/**
 * Иконки категорий, которые реально встречаются на карте.
 * На загруженной карте — категории хотя бы одной настроенной территории
 * (назначенных союзу или нет), на старой — все типы из id территорий.
 */
function presentIcons() {
  const icons = new Set();
  getAllTerritoryIds().forEach((id) => {
    if (activeMap) {
      const cat = getTerritoryCategory(id);
      if (!cat) return;
      const icon = getCategory(cat)?.icon;
      if (icon) icons.add(icon);
      return;
    }
    const icon = getTerritoryIcon(id);
    if (icon) icons.add(icon);
  });
  return icons;
}

/** Строки легенды из категорий активного варианта карты. */
function legendRowsHtml() {
  const icons = presentIcons();
  const seen = new Set();
  return categoryList
    .filter((cat) => icons.has(cat.icon) && !seen.has(cat.icon) && seen.add(cat.icon))
    .map((cat) => legendRow(cat.icon, cat.name))
    .join('');
}

/**
 * Легенда в левом нижнем углу. Сворачивается кликом по заголовку;
 * на мобильных по умолчанию свёрнута, чтобы не закрывать карту.
 */
function addTradeLegend(container) {
  if (!container || container.querySelector('.map-trade-legend')) return;

  const isMobile = window.matchMedia(LEGEND_MOBILE_QUERY).matches;
  const saved = localStorage.getItem(LEGEND_COLLAPSED_KEY);
  let collapsed = saved === null ? isMobile : saved === 'true';

  const el = document.createElement('div');
  el.className = 'map-trade-legend';
  el.innerHTML = `
    <button type="button" class="map-trade-legend-toggle" aria-expanded="false">
      <i class="fas fa-chevron-up map-trade-legend-chevron"></i>
      <span>Обозначения</span>
    </button>
    <div class="map-trade-legend-body">
      ${legendRowsHtml()}
    </div>`;

  const toggle = el.querySelector('.map-trade-legend-toggle');
  const apply = () => {
    el.classList.toggle('is-collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.title = collapsed ? 'Развернуть обозначения' : 'Свернуть обозначения';
  };

  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    collapsed = !collapsed;
    localStorage.setItem(LEGEND_COLLAPSED_KEY, String(collapsed));
    apply();
  });
  // Клик по легенде не должен доходить до карты (выделение/перетаскивание)
  el.addEventListener('click', (e) => e.stopPropagation());
  el.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });

  apply();
  container.appendChild(el);
}

function showTerritoryInfo(id) {
  const type = getTerritoryType(id);
  if (!type || type === 'A') return;

  // На тач-устройствах после touchend приходит парный click. Карточка
  // модальная, но защищаемся и здесь: вторая копия не должна открыться
  // поверх первой. Окно в процессе закрытия не блокирует новое.
  if (document.querySelector('.territory-info-overlay:not([data-closing])')) return;

  const cat = getCategory(getTerritoryCategory(id));
  if (!cat) return;

  const isBastion = cat.icon === 'bastion';
  const isTrade = cat.icon === 'trade';

  // Уровень: из настройки карты, а для старой карты — из id/типа территории.
  const lvl = getTerritoryLevel(id);
  if (!lvl) return;

  // Название конкретного уровня (админ может задавать своё на каждый уровень)
  const typeLabel = cat.levelNames?.[lvl] || cat.name;

  const allianceId = territoryAssignments[id];
  const alliance = allianceId ? allianceMap[allianceId] : null;
  const iconKey = cat.icon;
  const iconPts = LEGEND_ICON_POINTS[iconKey];
  const iconC = ICON_COLORS[iconKey];
  const iconTextY = isBastion ? '7' : isTrade ? '8' : '8';

  const iconHtml = `<svg width="16" height="16" viewBox="0 0 12 12"><polygon points="${iconPts}" fill="${iconC.fill}" stroke="${iconC.stroke}" stroke-width="0.8"/><text x="6" y="${iconTextY}" text-anchor="middle" fill="${ICON_TEXT_COLORS[iconKey] || '#fff'}" font-size="6" font-weight="bold">${lvl}</text></svg>`;

  let title = `${iconHtml} <span class="font-bold text-lg ml-1">${typeLabel}</span>`;

  let ownerHtml = '';
  if (alliance) {
    ownerHtml = `<div class="mt-2 text-gray-700 dark:text-gray-300">
      Занимает <span class="font-bold font-mono px-1 rounded" style="background:${alliance.color}22; color:${alliance.color}">${alliance.tag}</span>
      ${alliance.name ? `<span class="text-gray-500 ml-1">(${alliance.name})</span>` : ''}
    </div>`;
  } else {
    ownerHtml = `<div class="mt-2 text-gray-500 italic">Свободная территория</div>`;
  }

  const income = getTerritoryIncome(id);
  let incomeHtml = '';
  if (cat.noIncome) {
    // У торговых постов нет фиксированного дохода — они дают налог с продаж.
    incomeHtml = `<div class="mt-3 flex items-center gap-2 text-sm bg-gray-50 dark:bg-gray-700/50 p-2 rounded">
      <span class="text-gray-500 dark:text-gray-400">Доход:</span>
      <span class="font-bold text-base">Налог с продаж</span>
    </div>`;
  } else if (income > 0) {
    const resName = cat.resourceName || resourceNames[cat.icon === 'bastion' ? 'bastion' : 'city'];
    incomeHtml = `<div class="mt-3 flex items-center gap-2 text-sm bg-gray-50 dark:bg-gray-700/50 p-2 rounded">
      <span class="text-gray-500 dark:text-gray-400">Доход:</span>
      ${resourceImgHtml(resName, 'w-6 h-6 inline align-middle')}
      <span class="font-bold text-base">${income} ${resName}/ч</span>
    </div>`;
  }
  // Доход не задан — строку не показываем

  // Бонус территории на её уровне (%): может быть и ресурс, и бонус, и ничего
  const bonusInfo = getTerritoryBonus(id);
  let bonusHtml = '';
  if (bonusInfo) {
    bonusHtml = `<div class="mt-2 flex items-center gap-2 text-sm bg-gray-50 dark:bg-gray-700/50 p-2 rounded">
      <span class="text-gray-500 dark:text-gray-400">${bonusInfo.name}:</span>
      <span class="font-bold text-base text-emerald-600 dark:text-emerald-400">+${bonusInfo.value}%</span>
    </div>`;
  }

  const overlay = document.createElement('div');
  overlay.className = 'territory-info-overlay fixed inset-0 bg-black/60 z-[100] flex items-center justify-center p-4 opacity-0 transition-opacity duration-200';
  overlay.innerHTML = `
    <div class="bg-white dark:bg-gray-800 rounded-lg shadow-xl w-full max-w-xs overflow-hidden transform scale-95 transition-transform duration-200">
      <div class="p-4">
        <div class="flex items-center mb-1">${title}</div>
        ${ownerHtml}
        ${incomeHtml}
        ${bonusHtml}
        <button id="ti-close" class="w-full mt-4 bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-gray-200 py-1.5 rounded text-sm hover:bg-gray-300 dark:hover:bg-gray-600">Закрыть</button>
      </div>
    </div>
  `;
  
  const container = document.fullscreenElement || document.webkitFullscreenElement || document.body;
  container.appendChild(overlay);
  
  overlay.offsetHeight;
  overlay.classList.remove('opacity-0');
  overlay.querySelector('.transform').classList.remove('scale-95');

  const close = () => {
    // Помечаем окно закрывающимся, чтобы тап по другой территории во время
    // анимации закрытия мог открыть новую карточку, а не был заблокирован.
    overlay.dataset.closing = '1';
    overlay.classList.add('opacity-0');
    overlay.querySelector('.transform').classList.add('scale-95');
    setTimeout(() => overlay.remove(), 200);
  };

  overlay.querySelector('#ti-close').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
}

/**
 * Заглушка svg-pan-zoom: используется, если библиотека не смогла обработать
 * карту. Нужна, чтобы кнопки управления и обработка тапа по территориям
 * работали на любой карте, а не только на «правильной».
 */
function createPanZoomStub() {
  const noop = () => {};
  return {
    enableZoom: noop, enablePan: noop, disablePan: noop,
    zoomIn: noop, zoomOut: noop, resize: noop, fit: noop, center: noop,
    getZoom: () => 1, panBy: noop, zoomAtPointBy: noop,
  };
}

function addMapControls(container, pz, interactive, handleTerritoryClick, onFullscreenEditToggle) {
  const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  let panEnabled = isTouch ? true : !interactive;
  let isFullscreen = false;
  let fullscreenEditPanel = false;
  let savedEdit = editModeState.value;
  let savedPan = panEnabled;
  const controls = document.createElement('div');
  controls.className = 'map-controls';
  container.style.position = 'relative';
  container.appendChild(controls);

  const render = () => {
    let html = `
      <button data-action="zoomIn" title="Увеличить"><i class="fas fa-search-plus"></i></button>
      <button data-action="zoomOut" title="Уменьшить"><i class="fas fa-search-minus"></i></button>
      <button data-action="reset" title="Сбросить вид"><i class="fas fa-compress-arrows-alt"></i></button>
      <button data-action="fullscreen" title="${isFullscreen ? 'Выйти из полного экрана' : 'Во весь экран'}">
        <i class="fas fa-${isFullscreen ? 'compress' : 'expand'}"></i>
      </button>
    `;
    if (interactive) {
      if (isFullscreen) {
        html += `<button data-action="toggleFullscreenEdit" class="${fullscreenEditPanel ? 'active' : ''}" title="${fullscreenEditPanel ? 'Скрыть инструменты' : 'Инструменты редактирования'}"><i class="fas fa-tools"></i></button>`;
      } else {
        const editTitle = editModeState.value ? 'Редактирование включено' : 'Редактирование выключено';
        html += `<button data-action="toggleEdit" class="${editModeState.value ? 'active' : ''}" title="${editTitle}"><i class="fas fa-pen"></i></button>`;
      }
    }
    if (!isFullscreen) {
      // В режиме перетаскивания подписей карта не двигается — кнопка это показывает
      const panActive = panEnabled && !isDragMode;
      const panTitle = isDragMode
        ? 'Перемещение отключено: включён режим размещения подписей'
        : (panEnabled ? 'Перемещение включено' : 'Перемещение выключено');
      html += `<button data-action="togglePan" class="${panActive ? 'active' : ''}" title="${panTitle}"><i class="fas fa-arrows-alt"></i></button>`;
    }
    controls.innerHTML = html;
  };

  const applyInteraction = () => {
    container.style.touchAction = 'none';
    const svg = container.querySelector('svg');
    if (svg) {
      svg.style.touchAction = 'none';
      svg.querySelectorAll('*').forEach(el => { el.style.touchAction = 'none'; });
    }
    // В режиме перетаскивания подписей карта не должна двигаться под пальцем/курсором.
    // Исключение — тач-устройства в полноэкранном режиме: там подпись двигают
    // тачпадом, а тап по карте выделяет территорию — pan остаётся доступным.
    const allowPan = panEnabled && (!isDragMode || touchLabelPicking());
    if (allowPan) { pz.enablePan(); } else { pz.disablePan(); }
    pz.enableZoom();
  };
  // setDragMode() из страницы перекрашивает взаимодействие через этот хук
  refreshPanState = () => { applyInteraction(); render(); };

  render();
  applyInteraction();

  let tapData = null, scrollTouchY = null, scrollMoved = false;
  const TAP_THRESHOLD = 10, SCROLL_THRESHOLD = 5, TAP_TIME_LIMIT = 600;

  const onPointerDown = (e) => {
    if (!interactive || !isDragMode) return;
    // На телефоне подпись двигают тачпадом в нижней панели, а тап по карте
    // должен выделять территорию — перетаскивание пальцем по карте отключено.
    if (touchLabelPicking() && e.touches) return;
    // Двумя пальцами — это пинч-зум, а не перетаскивание подписи
    if (e.touches && e.touches.length > 1) { cancelLabelDrag(); return; }
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    let el = document.elementFromPoint(clientX, clientY);
    if (el && el.closest && el.closest('#labels')) el = null;
    const territory = el && el.closest ? el.closest('.territory') : null;
    
    if (territory && territory.id !== 'A' && territory.classList.contains('selected')) {
      dragTargetId = territory.id;
      const settings = labelSettings[dragTargetId] || {};
      dragStartSettings = { 
        dx: settings.dx || 0, 
        dy: settings.dy || 0,
        rotation: settings.rotation || 0,
        scale: settings.scale || 1
      };
      
      const svgPoint = svgRoot.createSVGPoint();
      svgPoint.x = clientX;
      svgPoint.y = clientY;
      const ctm = svgRoot.getScreenCTM().inverse();
      const localPt = svgPoint.matrixTransform(ctm);
      dragStartPoint = { x: localPt.x, y: localPt.y };
      
      isDragging = true;
      if (e.cancelable) e.preventDefault();
    }
  };

  const onPointerMove = (e) => {
    if (!isDragging || !dragTargetId) return;
    if (e.touches && e.touches.length > 1) { cancelLabelDrag(); return; }
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    
    const svgPoint = svgRoot.createSVGPoint();
    svgPoint.x = clientX;
    svgPoint.y = clientY;
    const ctm = svgRoot.getScreenCTM().inverse();
    const localPt = svgPoint.matrixTransform(ctm);
    
    const deltaX = localPt.x - dragStartPoint.x;
    const deltaY = localPt.y - dragStartPoint.y;
    
    if (!labelSettings[dragTargetId]) labelSettings[dragTargetId] = { rotation: 0, scale: 1 };
    labelSettings[dragTargetId].dx = (dragStartSettings.dx || 0) + deltaX;
    labelSettings[dragTargetId].dy = (dragStartSettings.dy || 0) + deltaY;
    
    buildLabelsLayer();
    if (e.cancelable) e.preventDefault();
  };

  const onPointerUp = () => {
    if (isDragging && dragTargetId) {
      const finalSettings = labelSettings[dragTargetId];
      saveLabelSettings({ [dragTargetId]: finalSettings });
      if (typeof window.updateSlidersFromSelection === 'function') window.updateSlidersFromSelection();
    }
    isDragging = false;
    dragTargetId = null;
    dragStartSettings = null;
    dragStartPoint = null;
  };

  container.addEventListener('mousedown', onPointerDown);
  container.addEventListener('mousemove', onPointerMove);
  container.addEventListener('mouseup', onPointerUp);
  container.addEventListener('mouseleave', onPointerUp);
  container.addEventListener('touchstart', onPointerDown, { passive: false });
  container.addEventListener('touchmove', onPointerMove, { passive: false });
  container.addEventListener('touchend', onPointerUp);
  container.addEventListener('touchcancel', onPointerUp);

  // ─── Пинч-зум двумя пальцами ───
  // svg-pan-zoom 3.6.1 не умеет масштабировать двумя пальцами: он всегда читает
  // только touches[0] (touchZoomEnabled/enableTouchZoom в этой версии отсутствуют).
  // Поэтому жест обрабатываем сами и зовём публичный zoomAtPointBy.
  //
  // Масштаб считаем НЕ накопительно (каждый кадр × отношение к предыдущему), а
  // от старта жеста: zoom = startZoom * (dist / startDist). Накопительный вариант
  // копит ошибку округления и, если жест упирается в minZoom/maxZoom, «залипает»
  // на границе — из-за этого при повторном сведении карта сначала прыгала в
  // обратную сторону.
  let pinchStartDist = 0;
  let pinchStartZoom = null;
  let pinchStartCenter = null;

  const touchDistance = (t1, t2) => Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);

  /** Переводит экранную точку в координаты SVG (их ждёт zoomAtPointBy). */
  const toSvgPoint = (clientX, clientY) => {
    const ctm = svgRoot.getScreenCTM();
    if (!ctm) return null;
    const pt = svgRoot.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    return pt.matrixTransform(ctm.inverse());
  };

  const onPinchStart = (e) => {
    if (e.touches.length !== 2) { pinchStartDist = 0; pinchStartZoom = null; return; }
    cancelLabelDrag();
    tapData = null;              // пинч — не тап по территории
    // Библиотека начнёт панорамирование по первому пальцу — на время жеста
    // гасим pan, иначе карта «уползает» под масштабированием.
    pz.disablePan();
    pinchStartDist = touchDistance(e.touches[0], e.touches[1]);
    pinchStartZoom = pz.getZoom();
    pinchStartCenter = toSvgPoint(
      (e.touches[0].clientX + e.touches[1].clientX) / 2,
      (e.touches[0].clientY + e.touches[1].clientY) / 2,
    );
    if (e.cancelable) e.preventDefault();
  };

  const onPinchMove = (e) => {
    if (e.touches.length !== 2 || !pinchStartDist || !pinchStartZoom) return;
    if (e.cancelable) e.preventDefault();

    const dist = touchDistance(e.touches[0], e.touches[1]);
    if (!dist) return;

    // Точка масштабирования фиксируется на старте жеста: если брать текущую
    // середину, карта «плывёт» вслед за пальцами и жест кажется рывковым.
    // getZoom() возвращает относительный зум, поэтому целевой масштаб
    // пересчитываем в коэффициент к текущему — так границы minZoom/maxZoom
    // не накапливают ошибку и обратный жест начинается без «отскока».
    const targetZoom = pinchStartZoom * (dist / pinchStartDist);
    const currentZoom = pz.getZoom();
    if (!currentZoom || !pinchStartCenter) return;
    const factor = targetZoom / currentZoom;
    if (factor !== 1) pz.zoomAtPointBy(factor, pinchStartCenter);

    container._suppressClick = true;
  };

  const onPinchEnd = (e) => {
    if (e.touches.length >= 2) return;
    if (pinchStartDist) {
      pinchStartDist = 0;
      pinchStartZoom = null;
      pinchStartCenter = null;
      applyInteraction();        // возвращаем pan согласно текущим режимам
      setTimeout(() => { container._suppressClick = false; }, 250);
    }
  };

  container.addEventListener('touchstart', onPinchStart, { passive: false });
  container.addEventListener('touchmove', onPinchMove, { passive: false });
  container.addEventListener('touchend', onPinchEnd, { passive: true });
  container.addEventListener('touchcancel', onPinchEnd, { passive: true });

  const onTouchStart = (e) => {
    // Новый жест — снимаем подавление click от предыдущего тапа.
    // Само подавление ставится на touchend и живёт до 700 мс: iOS присылает
    // парный click с задержкой до 300 мс, и при 250 мс окно информации
    // успевало открыться второй раз.
    container._suppressClick = false;
    if (isDragMode && !touchLabelPicking()) return;
    if (e.touches.length !== 1) { tapData = null; return; }
    const t = e.touches[0];
    tapData = { x: t.clientX, y: t.clientY, time: Date.now(), moved: false };
    if (!panEnabled) scrollTouchY = t.clientY;
  };

  const onTouchMove = (e) => {
    if (isDragMode && !touchLabelPicking()) return;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (tapData && !tapData.moved) {
      const dx = Math.abs(t.clientX - tapData.x);
      const dy = Math.abs(t.clientY - tapData.y);
      if (dx > TAP_THRESHOLD || dy > TAP_THRESHOLD) tapData.moved = true;
    }
    if (!panEnabled && scrollTouchY !== null) {
      const dy = scrollTouchY - t.clientY;
      if (Math.abs(dy) > SCROLL_THRESHOLD) { scrollMoved = true; window.scrollBy(0, dy); scrollTouchY = t.clientY; }
    }
  };

  /**
   * Территория под точкой касания. Берём весь стек элементов (elementsFromPoint),
   * а не верхний: на загруженных картах территорию может перекрывать обводка
   * соседней, слой подписей или собственная группа — верхний элемент при этом
   * не является территорией, и тап терялся.
   */
  const territoryAtPoint = (x, y) => {
    let stack = [];
    try { stack = document.elementsFromPoint(x, y) || []; } catch (e) { stack = []; }
    if (!stack.length) {
      const one = document.elementFromPoint(x, y);
      stack = one ? [one] : [];
    }
    for (const el of stack) {
      if (!el || !el.closest) continue;
      if (el.closest('#labels')) continue;
      const t = el.closest('.territory');
      if (t) return t;
    }
    return null;
  };

  const onTouchEnd = (e) => {
    if (isDragMode && !touchLabelPicking()) return;
    let handled = false;
    if (tapData && !tapData.moved && !scrollMoved) {
      const dt = Date.now() - tapData.time;
      if (dt < TAP_TIME_LIMIT) {
        const touch = e.changedTouches && e.changedTouches[0];
        if (touch) {
          const territory = territoryAtPoint(touch.clientX, touch.clientY);
          if (territory) {
            // Решение «показать информацию или выделить» принимает
            // handleTerritoryClick: он учитывает interactive и режим редактирования.
            // Раньше здесь стояло `interactive && editMode`, из-за чего тап не
            // работал у гостя и при выключенном редактировании.
            handled = true;
            try { handleTerritoryClick(territory.id, territory); } catch (err) { console.error(err); }
          }
        }
      }
    }
    if (handled || scrollMoved || (tapData && tapData.moved)) {
      // Гасим парный click после тапа, иначе обработчик сработает дважды.
      // Флаг снимается на следующем touchstart, таймер — страховка:
      // iOS присылает click с задержкой до 300 мс.
      container._suppressClick = true;
      setTimeout(() => { container._suppressClick = false; }, 700);
    }
    tapData = null; scrollTouchY = null; scrollMoved = false;
  };

  const onTouchCancel = () => { tapData = null; scrollTouchY = null; scrollMoved = false; };
  
  container.addEventListener('touchstart', onTouchStart, { passive: true });
  container.addEventListener('touchmove', onTouchMove, { passive: false });
  container.addEventListener('touchend', onTouchEnd, { passive: true });
  container.addEventListener('touchcancel', onTouchCancel, { passive: true });

  const enterFullscreen = async () => {
    savedEdit = editModeState.value; savedPan = panEnabled;
    // На тач-устройствах режим редактирования не выключаем: панель инструментов
    // и выделение территорий должны работать одновременно.
    if (!isTouch) editModeState.value = false;
    panEnabled = true; isFullscreen = true; fullscreenEditPanel = false;
    container.classList.add('is-fullscreen');
    // applyInteraction() читает isMapFullscreen(): класс уже должен быть на месте,
    // иначе режим тачпада (D&D на телефоне) не учтётся и pan останется выключенным.
    render(); applyInteraction();
    try {
      if (container.requestFullscreen) await container.requestFullscreen();
      else if (container.webkitRequestFullscreen) await container.webkitRequestFullscreen();
      else if (container.msRequestFullscreen) await container.msRequestFullscreen();
      else { container.classList.add('fullscreen-fallback'); document.body.classList.add('no-scroll'); }
    } catch (e) { container.classList.add('fullscreen-fallback'); document.body.classList.add('no-scroll'); }
    // На iPhone у div нет requestFullscreen, а при CSS-fallback событие
    // fullscreenchange не приходит вовсе. Будим слушателей, которые
    // пересчитывают раскладку панелей по факту смены режима.
    notifyFullscreenLayout();
    setTimeout(() => { pz.resize(); pz.fit(); pz.center(); }, 200);
  };

  const exitFullscreen = async () => {
    isFullscreen = false; fullscreenEditPanel = false; container.classList.remove('is-fullscreen', 'fullscreen-fallback'); document.body.classList.remove('no-scroll');
    editModeState.value = savedEdit; panEnabled = savedPan; render(); applyInteraction();
    if (onFullscreenEditToggle) onFullscreenEditToggle(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.webkitFullscreenElement) await document.webkitExitFullscreen();
    } catch (e) {}
    notifyFullscreenLayout();
    setTimeout(() => { pz.resize(); pz.fit(); pz.center(); }, 200);
  };

  const onFsChange = () => {
    const active = !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (!active && isFullscreen) exitFullscreen();
  };
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);

  controls.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'zoomIn') pz.zoomIn();
    else if (action === 'zoomOut') pz.zoomOut();
    else if (action === 'reset') { pz.resize(); pz.fit(); pz.center(); }
    else if (action === 'toggleEdit') { if (isFullscreen) return; editModeState.value = !editModeState.value; render(); }
    else if (action === 'toggleFullscreenEdit') {
      if (!isFullscreen) return;
      fullscreenEditPanel = !fullscreenEditPanel;
      // На десктопе панель инструментов по-прежнему сразу включает редактирование.
      // На тач-устройствах режим не трогаем: он включён по умолчанию, а случайный
      // тап по карте не должен менять раскладку.
      if (!isTouch) editModeState.value = fullscreenEditPanel;
      render();
      if (onFullscreenEditToggle) onFullscreenEditToggle(fullscreenEditPanel);
    }
    else if (action === 'togglePan') { if (isFullscreen) return; panEnabled = !panEnabled; render(); applyInteraction(); }
    else if (action === 'fullscreen') { if (isFullscreen) await exitFullscreen(); else await enterFullscreen(); }
  });
  // Перерисовку кнопок отдаём наружу: _setEditMode живёт в initMap
  renderControlsRef = render;
}

/**
 * Активный вариант карты: ?map=<id> (предпросмотр админа) либо
 * meta/current.activeMapId. null — работает старая встроенная карта.
 */
async function loadActiveMap() {
  try {
    const forced = new URLSearchParams(window.location.search).get('map');
    const id = forced || (await getActiveMapId());
    if (!id) return null;
    const map = await getMap(id);
    if (map && map.svgText) return map;
    console.warn('[map] Вариант карты не найден или пуст:', id);
  } catch (e) {
    console.warn('[map] Не удалось загрузить вариант карты:', e);
  }
  return null;
}

/** Слой подписей обязателен: без него подписи не рисуются вовсе. */
function ensureLabelsLayer() {
  if (!svgRoot || svgRoot.getElementById('labels')) return;
  const g = document.createElementNS(SVG_NS, 'g');
  g.setAttribute('id', 'labels');
  svgRoot.appendChild(g);
}

/**
 * Для карт, загруженных админом, в SVG нет готовых позиций подписей —
 * ставим их в геометрический центр каждой территории.
 */
function buildMissingLabels() {
  if (!svgRoot) return;
  const layer = svgRoot.getElementById('labels');
  if (!layer) return;
  const existing = new Set();
  layer.querySelectorAll('.label[data-id]').forEach((el) => existing.add(el.dataset.id));

  svgRoot.querySelectorAll('.territory').forEach((el) => {
    if (!el.id || el.id === ARCADIA_ID || existing.has(el.id)) return;
    let box = null;
    try { box = el.getBBox(); } catch (e) { /* часть фигур bbox не отдаёт */ }
    if (!box || (!box.width && !box.height)) return;
    const txt = document.createElementNS(SVG_NS, 'text');
    txt.setAttribute('class', 'label');
    txt.setAttribute('data-id', el.id);
    txt.setAttribute('x', String(Math.round(box.x + box.width / 2)));
    txt.setAttribute('y', String(Math.round(box.y + box.height / 2)));
    layer.appendChild(txt);
  });
}

/** Помечает территории классом формы маркера (для обводки торговых постов). */
function applyTerritoryClasses() {
  if (!svgRoot) return;
  svgRoot.querySelectorAll('.territory').forEach((el) => {
    const icon = getTerritoryIcon(el.id);
    if (icon) el.classList.add(`icon-${icon}`);
  });
}

export async function initMap({ containerId, interactive = false, clickHandler = null, onFullscreenEditToggle = null }) {
  const container = document.getElementById(containerId);

  activeMap = await loadActiveMap();
  if (activeMap) {
    categoryList = sanitizeCategories(activeMap.categories);
    territoryMeta = sanitizeTerritoryMeta(activeMap.territories);
    sidesInfo = sanitizeSides(activeMap.sides);
    originalSvgText = activeMap.svgText;
  } else {
    // Старая карта остаётся на месте и работает без изменений
    categoryList = defaultCategories();
    territoryMeta = {};
    sidesInfo = null;
    try {
      const res = await fetch('assets/map.svg');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      originalSvgText = await res.text();
    } catch (e) {
      container.innerHTML = `<div class="p-6 text-center text-red-500"><p class="font-bold">Ошибка карты: ${e.message}</p></div>`;
      return null;
    }
  }

  try {
    container.innerHTML = originalSvgText;
  } catch (e) {
    container.innerHTML = `<div class="p-6 text-center text-red-500"><p class="font-bold">Ошибка карты: ${e.message}</p></div>`;
    return null;
  }
  svgRoot = container.querySelector('svg');
  if (!svgRoot) return null;
  // Карты, загруженные до починки контуров, могут содержать пути, разбитые
  // на отрезки-подконтуры (без них нет заливаемой площади и территории
  // не кликаются) — чиним на месте
  repairTerritoryPaths(svgRoot);
  // Размеры карты задаёт CSS (#game-map — старая карта, .map-svg — загруженные:
  // у них свой id, поэтому без класса svg остаётся размером по умолчанию 300×150)
  svgRoot.classList.add('map-svg');
  originalSvgViewBox = safeParseViewBox(svgRoot.getAttribute('viewBox')) || [...FALLBACK_VIEWBOX];
  svgRoot.removeAttribute('width'); svgRoot.removeAttribute('height');
  ensureLabelsLayer();
  buildMissingLabels();
  applyTerritoryClasses();
  addTradeLegend(container);
  activeSide = 'all';
  addSidePicker(container);

  await loadResourceNames();

  // Режим редактирования включён по умолчанию и на тач-устройствах тоже:
  // иначе тап по территории показывал бы информацию вместо выделения,
  // и в режиме «Территории → Союз» территории не выбирались бы с телефона.
  editModeState.value = !!interactive;
  renderControlsRef = null;

  const handleTerritoryClick = (id, el) => {
    if (container._suppressClick) return;
    if (!interactive) {
      showTerritoryInfo(id);
      return;
    }
    if (container.classList.contains('is-fullscreen') && !container._getEditMode()) {
      if (labelPickMode && clickHandler) { clickHandler(id, el); return; }
      showTerritoryInfo(id);
      return;
    }
    if (!container._getEditMode()) {
      if (labelPickMode && clickHandler) { clickHandler(id, el); return; }
      showTerritoryInfo(id);
      return;
    }
    if (clickHandler) clickHandler(id, el); else toggleSelection(el);
  };

  // Хуки режима редактирования задаём здесь, а не в addMapControls: если
  // svg-pan-zoom не инициализировался (или карта нестандартная), handleTerritoryClick
  // всё равно найдёт _getEditMode и не упадёт на новой карте.
  container._getEditMode = () => editModeState.value;
  container._setEditMode = (val) => {
    editModeState.value = !!val;
    renderControlsRef?.();
  };

  if (typeof svgPanZoom === 'function') {
    try {
      panZoom = svgPanZoom(svgRoot, { 
        zoomEnabled: true, 
        controlIconsEnabled: false, 
        fit: true, 
        center: true, 
        minZoom: 0.4, 
        maxZoom: 12, 
        zoomScaleSensitivity: 0.4, 
        preventClickEventEnabled: false,
        // Двойной тап библиотека определяет по двум touchstart подряд (<250 мс,
        // <10 px) — постановка второго пальца в пинче выглядит для неё точно так же
        // и даёт резкий зум-скачок в начале жеста. Пинч обрабатываем сами.
        dblClickZoomEnabled: false
      });
      
      panZoom.enableZoom();
    } catch (e) {
      //svg-pan-zoom не смог инициализировать нестандартную карту (свой viewBox,
      // группы, отсутствие width/height). Панорамы и зума не будет, но кнопки
      // управления и обработчики тапа по территориям должны появиться всё равно —
      // иначе на такой карте территории нельзя было бы выделять.
      console.warn('[map] svg-pan-zoom не инициализирован, работаем без зума:', e);
      panZoom = createPanZoomStub();
    }
  } else {
    console.warn('[map] svg-pan-zoom не подключён, работаем без зума');
    panZoom = createPanZoomStub();
  }

  if (panZoom) {
    const doFit = () => { try { panZoom.resize(); panZoom.fit(); panZoom.center(); } catch (e) {} };
    doFit(); requestAnimationFrame(doFit); setTimeout(doFit, 150); setTimeout(doFit, 500);
    try {
      let lastW = 0, lastH = 0;
      new ResizeObserver(() => {
        const w = container.clientWidth, h = container.clientHeight;
        if (w > 0 && h > 0 && (w !== lastW || h !== lastH)) { lastW = w; lastH = h; doFit(); }
      }).observe(container);
    } catch (e) {}
    addMapControls(container, panZoom, interactive, handleTerritoryClick, onFullscreenEditToggle);
  }

  await loadAllData();
  svgRoot.querySelectorAll('.territory').forEach(t => {
    t.addEventListener('click', (e) => { e.stopPropagation(); handleTerritoryClick(t.id, t); });
  });

  new MutationObserver(() => { buildLabelsLayer(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  applyAll();
  return { panZoom, svgRoot };
}

export function setupLabelsToggle(buttonId) {
  const btn = document.getElementById(buttonId);
  if (!btn) return;
  let visible = localStorage.getItem(LABELS_STATE_KEY) !== 'false';
  const updateBtn = () => {
    if (visible) { btn.innerHTML = '<i class="fas fa-eye mr-1"></i>Подписи вкл'; btn.classList.add('bg-green-600', 'text-white'); btn.classList.remove('bg-gray-200', 'dark:bg-gray-700'); }
    else { btn.innerHTML = '<i class="fas fa-eye-slash mr-1"></i>Подписи выкл'; btn.classList.remove('bg-green-600', 'text-white'); btn.classList.add('bg-gray-200', 'dark:bg-gray-700'); }
    toggleLabels(visible);
  };
  updateBtn();
  btn.addEventListener('click', () => { 
    visible = !visible; localStorage.setItem(LABELS_STATE_KEY, String(visible)); 
    updateBtn(); 
    if (typeof window.updateFsVisualToggles === 'function') window.updateFsVisualToggles();
  });
}

export function setupUnassignedIconsToggle(buttonId) {
  const btn = document.getElementById(buttonId);
  if (!btn) return;
  let visible = localStorage.getItem(UNASSIGNED_ICONS_KEY) === 'true';
  showUnassignedIcons = visible;
  const updateBtn = () => {
    if (visible) { btn.innerHTML = '<i class="fas fa-layer-group mr-1"></i>Иконки вкл'; btn.classList.add('bg-indigo-600', 'text-white'); btn.classList.remove('bg-gray-200', 'dark:bg-gray-700'); }
    else { btn.innerHTML = '<i class="fas fa-layer-group mr-1"></i>Иконки выкл'; btn.classList.remove('bg-indigo-600', 'text-white'); btn.classList.add('bg-gray-200', 'dark:bg-gray-700'); }
    buildLabelsLayer();
  };
  updateBtn();
  btn.addEventListener('click', () => { visible = !visible; showUnassignedIcons = visible; 
    localStorage.setItem(UNASSIGNED_ICONS_KEY, String(visible)); 
    updateBtn(); 
    if (typeof window.updateFsVisualToggles === 'function') window.updateFsVisualToggles();
  });
}

// setHideUnassignedLabels удалён: он писал в переменную, которая нигде не
// читалась. Свободные территории и так не получают подпись, пока не включены
// «Иконки» (showUnassignedIcons) или «Скрытый текст» (showHiddenLabels).

function toggleSelection(el) {
  if (el.classList.contains('selected')) { el.classList.remove('selected'); selectedTerritories.delete(el.id); }
  else { el.classList.add('selected'); selectedTerritories.add(el.id); }
}

export function clearSelection() {
  if (!svgRoot) return;
  svgRoot.querySelectorAll('.territory.selected').forEach(t => t.classList.remove('selected'));
  selectedTerritories.clear();
  labelSelectionHook?.();
}
export function getSelected() { return Array.from(selectedTerritories); }
export function selectTerritory(id, selected = true) {
  if (!svgRoot) return;
  const el = svgRoot.getElementById(id);
  if (!el) return;
  el.classList.toggle('selected', selected);
  if (selected) selectedTerritories.add(id); else selectedTerritories.delete(id);
  labelSelectionHook?.();
}

// Хук «изменился набор выделенных территорий» — нужен нижней панели подписей,
// чтобы показать тачпад только когда есть что двигать.
let labelSelectionHook = null;
export function setLabelSelectionHook(fn) {
  labelSelectionHook = typeof fn === 'function' ? fn : null;
}

export function selectAllFiltered(filterFn) {
  if (!svgRoot) return 0;
  let count = 0;
  // На картах со сторонами света «выбрать всё» действует в пределах
  // выбранной стороны (как и фильтры/фокус союза).
  getSideTerritoryIds().forEach(id => { if (!filterFn || filterFn(id)) { selectTerritory(id, true); count++; } });
  return count;
}

/**
 * Мигающая обводка территорий союза — для страницы гостя.
 * Карта остаётся доступной: класс только рисует обводку через CSS.
 * @returns {number} сколько территорий подсвечено
 */
export function flashAllianceTerritories(allianceId, durationMs = 5000) {
  if (!svgRoot) return 0;
  clearAllianceFlash();

  // Считаем по фактически подсвеченным элементам: в Firestore могут остаться
  // назначения для территорий, которых нет в текущем SVG.
  const targets = [];
  Object.keys(territoryAssignments).forEach(id => {
    if (territoryAssignments[id] !== allianceId) return;
    const el = svgRoot.getElementById(id);
    if (!el || !el.classList.contains('territory')) return;
    targets.push(el);
  });

  // Обводка рисуется внутри элемента, поэтому соседи, отрисованные позже,
  // перекрывают её половину. На время подсветки поднимаем территории в конец
  // родителя, а после — возвращаем на исходные места.
  flashOrder = targets.map(el => ({
    el,
    parent: el.parentNode,
    next: el.nextSibling,
  }));
  targets.forEach(el => el.parentNode.appendChild(el));
  targets.forEach(el => el.classList.add('flash'));

  if (targets.length) {
    // Класс flash-on переключаем из JS: не зависит от CSS-анимации,
    // поэтому одинаково работает в десктопном и мобильном браузере.
    flashBlinkOn = false;
    const blink = () => {
      flashBlinkOn = !flashBlinkOn;
      targets.forEach(el => el.classList.toggle('flash-on', flashBlinkOn));
    };
    blink();
    flashBlinkTimer = setInterval(blink, 350);
    flashTimer = setTimeout(clearAllianceFlash, durationMs);
  }
  return targets.length;
}

/** Снимает мигающую обводку досрочно и восстанавливает порядок элементов. */
export function clearAllianceFlash() {
  if (flashTimer) { clearTimeout(flashTimer); flashTimer = null; }
  if (flashBlinkTimer) { clearInterval(flashBlinkTimer); flashBlinkTimer = null; }
  flashBlinkOn = false;
  svgRoot?.querySelectorAll('.territory.flash').forEach(el => el.classList.remove('flash', 'flash-on'));
  // Возвращаем элементы на исходные позиции (обход в обратном порядке,
  // чтобы nextSibling каждого был ещё актуален)
  for (let i = flashOrder.length - 1; i >= 0; i--) {
    const { el, parent, next } = flashOrder[i];
    if (!el || !parent) continue;
    if (next && next.parentNode === parent) parent.insertBefore(el, next);
    else parent.appendChild(el);
  }
  flashOrder = [];
}

/** Плавно прокручивает страницу к карте (кнопка в списке союзов). */
export function scrollToMap(containerId = 'map-container') {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/**
 * Плавно вписывает перечисленные территории в кадр карты: подбирает масштаб
 * так, чтобы они заняли видимую область с отступами, и центрирует их.
 *
 * Зум идёт через zoomAtPointBy вокруг центра bbox (точка в SVG-координатах),
 * а положение каждый кадр доводится panBy по фактическому bbox. Такая схема
 * самокорректирующаяся: работает и при одновременной прокрутке страницы,
 * и при изменении размера контейнера.
 *
 * @param {string[]} ids
 * @param {{padding?:number, maxZoom?:number, duration?:number}} opts
 * @returns {boolean} удалось ли сфокусировать
 */
export function focusTerritories(ids, { padding = 0.12, maxZoom = 6, duration = 450 } = {}) {
  if (!panZoom || !svgRoot) return false;
  const container = svgRoot.parentElement;
  if (!container) return false;

  const els = (ids || [])
    .map(id => svgRoot.getElementById(id))
    .filter(el => el && el.classList.contains('territory'));
  if (!els.length) return false;

  // Новый вызов отменяет предыдущую анимацию: иначе два цикла кадров
  // начнут перетягивать карту друг у друга.
  const generation = ++focusGeneration;

  const cRect = container.getBoundingClientRect();
  if (cRect.width < 10 || cRect.height < 10) return false;

  // bbox всех территорий в экранных пикселях
  const measure = () => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    els.forEach(el => {
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      minX = Math.min(minX, r.left); minY = Math.min(minY, r.top);
      maxX = Math.max(maxX, r.right); maxY = Math.max(maxY, r.bottom);
    });
    if (!isFinite(minX)) return null;
    return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
  };

  const start = measure();
  if (!start || !start.w || !start.h) return false;

  const availW = cRect.width * (1 - padding * 2);
  const availH = cRect.height * (1 - padding * 2);
  const fit = Math.min(availW / start.w, availH / start.h);
  const startZoom = panZoom.getZoom() || 1;
  const targetZoom = Math.min(maxZoom, Math.max(0.4, startZoom * fit));

  // Точка вращения — центр bbox в координатах SVG (их ждёт zoomAtPointBy)
  const screenToSvg = (sx, sy) => {
    const m = svgRoot.getScreenCTM();
    if (!m) return null;
    const pt = svgRoot.createSVGPoint();
    pt.x = sx; pt.y = sy;
    return pt.matrixTransform(m.inverse());
  };
  const pivot = screenToSvg((start.minX + start.maxX) / 2, (start.minY + start.maxY) / 2);
  if (!pivot) return false;

  const t0 = performance.now();

  // panBy() принимает смещение в координатах viewBox, а bbox меряется в
  // экранных пикселях — поэтому каждый кадр переводим центры через CTM.
  const panToward = (b, cr, k) => {
    const target = screenToSvg(cr.left + cr.width / 2, cr.top + cr.height / 2);
    const current = screenToSvg((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2);
    if (!target || !current) return;
    const dx = (target.x - current.x) * k;
    const dy = (target.y - current.y) * k;
    if (Math.abs(dx) > 1e-3 || Math.abs(dy) > 1e-3) panZoom.panBy({ x: dx, y: dy });
  };

  const step = (now) => {
    if (generation !== focusGeneration) return;
    const p = Math.min(1, (now - t0) / duration);
    const eased = 1 - Math.pow(1 - p, 3);

    const want = startZoom + (targetZoom - startZoom) * eased;
    const cur = panZoom.getZoom();
    if (cur && Math.abs(want / cur - 1) > 1e-4) panZoom.zoomAtPointBy(want / cur, pivot);

    // Контейнер пересчитываем каждый кадр: страница может одновременно
    // плавно прокручиваться к карте, и центр кадра смещается.
    const cr = container.getBoundingClientRect();
    const b = measure();
    if (b && cr.width > 10 && cr.height > 10) panToward(b, cr, 0.45);

    if (p < 1) { requestAnimationFrame(step); return; }

    // Финальная доводка: убираем остаток смещения без анимации
    const cr2 = container.getBoundingClientRect();
    const b2 = measure();
    if (b2 && cr2.width > 10 && cr2.height > 10) panToward(b2, cr2, 1);
  };
  requestAnimationFrame(step);
  return true;
}

/**
 * Вписывает в кадр все территории союза.
 * @param {string} allianceId
 * @param {{assignments?:Object}} opts assignments — источник истины в кабинете
 */
export function focusAllianceTerritories(allianceId, { assignments = null, ...opts } = {}) {
  const map = assignments || territoryAssignments;
  let ids = Object.keys(map).filter(id => map[id] === allianceId);
  // На картах со сторонами света фокус ограничивается выбранной стороной
  if (sidesInfo?.enabled && activeSide !== 'all') {
    const allowed = new Set(getSideTerritoryIds(activeSide));
    ids = ids.filter(id => allowed.has(id));
  }
  return focusTerritories(ids, opts);
}

/** Выделяет все территории союза (кабинет управляющего). */
export function selectAllianceTerritories(allianceId, { additive = false, assignments = null } = {}) {
  if (!svgRoot) return 0;
  if (!additive) clearSelection();
  const map = assignments || territoryAssignments;
  let count = 0;
  Object.keys(map).forEach(id => {
    if (map[id] !== allianceId) return;
    const el = svgRoot.getElementById(id);
    if (!el || !el.classList.contains('territory')) return;
    selectTerritory(id, true);
    count++;
  });
  return count;
}

async function loadAllData() {
  const ls = await getDocs(collection(db, 'label_settings'));
  labelSettings = {};
  ls.forEach(d => labelSettings[d.id] = d.data());
  const al = await getDocs(collection(db, 'alliances'));
  allianceMap = {};
  al.forEach(d => allianceMap[d.id] = { id: d.id, ...d.data() });
  const tt = await getDocs(collection(db, 'territories'));
  territoryAssignments = {};
  tt.forEach(d => territoryAssignments[d.id] = d.data().allianceId);
}

export function applyAll() { applyTerritoryColors(); buildLabelsLayer(); }

export function applyTerritoryColors(assignments = null, alliances = null) {
  if (!svgRoot) return;
  const a = alliances || allianceMap;
  const as = assignments || territoryAssignments;
  svgRoot.querySelectorAll('.territory').forEach(t => {
    const allianceId = as[t.id];
    if (allianceId && a[allianceId]) t.style.fill = a[allianceId].color;
    else t.style.fill = '';
  });
}

export function applyLabelTexts(assignments = null, alliances = null) {
  if (assignments) territoryAssignments = assignments;
  if (alliances) allianceMap = alliances;
  buildLabelsLayer();
}

export function applyLabelSettings(settings = null) {
  if (settings) labelSettings = settings;
  buildLabelsLayer();
}

export function toggleLabels(show) {
  if (!svgRoot) return;
  const layer = svgRoot.getElementById('labels');
  if (layer) layer.style.display = show ? 'block' : 'none';
}

export function getLabelSettings() { return { ...labelSettings }; }
export function setLabelSettings(s) { labelSettings = s; buildLabelsLayer(); }
export function setPreviewData(alliances, assignments) {
  allianceMap = alliances; territoryAssignments = assignments;
  applyTerritoryColors(assignments, alliances); buildLabelsLayer();
}

export async function saveLabelSettings(newSettings, replace = false) {
  const promises = [];
  for (const [id, cfg] of Object.entries(newSettings)) {
    if (replace) promises.push(setDoc(doc(db, 'label_settings', id), cfg));
    else promises.push(setDoc(doc(db, 'label_settings', id), cfg, { merge: true }));
  }
  await Promise.all(promises);
  labelSettings = { ...labelSettings, ...newSettings };
  buildLabelsLayer();
}

export function getTerritoryAssignments() { return { ...territoryAssignments }; }

// Счётчики считаются по форме маркера категории: бастионы / торговые посты /
// остальные (города и любые добавленные админом категории с иконкой города).
export function computeAllianceStats(assignments) {
  const stats = {};
  for (const [tid, aid] of Object.entries(assignments || {})) {
    if (!aid) continue;
    if (!stats[aid]) stats[aid] = { bastions: 0, general: 0, trade: 0, total: 0 };
    const icon = getTerritoryIcon(tid);
    if (icon === 'bastion') stats[aid].bastions++;
    else if (icon === 'trade') stats[aid].trade++;
    else stats[aid].general++;
    stats[aid].total++;
  }
  return stats;
}

export async function exportMapPNG(withLabels, theme = 'light') {
  try {
    if (!originalSvgText) { toast('Карта ещё не загружена', 'error'); return; }
    const t = EXPORT_THEMES[theme] || EXPORT_THEMES.light;

    const parser = new DOMParser();
    const doc = parser.parseFromString(originalSvgText, 'image/svg+xml');
    const svg = doc.documentElement;
    if (!svg || svg.nodeName === 'parsererror') throw new Error('Не удалось распарсить SVG');
    svg.removeAttribute('style'); svg.removeAttribute('width'); svg.removeAttribute('height');

    const labelsLayer = svg.getElementById('labels');
    if (labelsLayer && !withLabels) labelsLayer.remove();

    svg.querySelectorAll('.territory').forEach(terr => {
      const allianceId = territoryAssignments[terr.id];
      const alliance = allianceId ? allianceMap[allianceId] : null;
      terr.removeAttribute('class'); terr.removeAttribute('style');
      terr.style.fill = alliance ? alliance.color : t.emptyFill;
      const isTrade = getTerritoryType(terr.id) === 'T';
      terr.style.stroke = isTrade ? t.tradeStroke : t.territoryStroke;
      terr.style.strokeWidth = isTrade ? TRADE_STROKE_WIDTH + 'px' : '1px';
      if (terr.id === ARCADIA_ID) terr.style.fill = t.arcadiaFill;
    });

    if (withLabels && labelsLayer) {
      labelsLayer.querySelectorAll('.label-group, .label').forEach(el => el.remove());
      getAllTerritoryIds().forEach(id => {
        const allianceId = territoryAssignments[id];
        const info = getTerritoryLevelLabel(id);
        if (!info) return;

        const alliance = allianceId ? allianceMap[allianceId] : null;
        if (!alliance && !showHiddenLabels) return;

        const srcLabel = svgRoot.querySelector(`#labels .label[data-id="${id}"]`);
        if (!srcLabel) return;
        const ox = parseFloat(srcLabel.getAttribute('x')) || 0;
        const oy = parseFloat(srcLabel.getAttribute('y')) || 0;

        const group = buildLabelGroup(id, info, alliance, labelSettings[id] || {}, ox, oy,
          { fill: t.labelFill, stroke: t.labelStroke },
          { ns: SVG_NS, labelFill: t.labelFill, labelStroke: t.labelStroke });
        if (group) labelsLayer.appendChild(group);
      });
    }

    const vb = originalSvgViewBox || [...FALLBACK_VIEWBOX];
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg'); svg.setAttribute('viewBox', vb.join(' ')); svg.setAttribute('width', String(vb[2])); svg.setAttribute('height', String(vb[3]));
    const svgStr = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(svg);
    const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const width = 2000;
    const mapHeight = Math.round(width * vb[3] / vb[2]);

    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });

    const legend = buildLegend();
    const cols = Math.min(3, Math.max(1, Math.ceil(legend.length / 4)));
    const rows = legend.length ? Math.ceil(legend.length / cols) : 0;
    const L_FONT = 22, L_LINE = 50, L_PAD = 24, L_SWATCH = 20;
    const legendHeight = legend.length ? L_PAD * 2 + rows * L_LINE : 0;

    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = mapHeight + legendHeight;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = t.canvasBg; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, width, mapHeight);
    URL.revokeObjectURL(url);

    drawTypeLegend(ctx, t, width, mapHeight);

    if (legend.length) {
      ctx.strokeStyle = t.legendLine; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(0, mapHeight); ctx.lineTo(width, mapHeight); ctx.stroke();
      const colWidth = width / cols;
      const totalTerr = (item) => item.bastions + item.general + item.trade;
      legend.forEach((item, i) => {
        const col = Math.floor(i / rows), row = i % rows;
        const x = L_PAD + col * colWidth, y = mapHeight + L_PAD + row * L_LINE + L_LINE / 2;
        ctx.fillStyle = item.color; ctx.fillRect(x, y - L_SWATCH / 2, L_SWATCH, L_SWATCH);
        ctx.strokeStyle = t.legendBorder; ctx.lineWidth = 1; ctx.strokeRect(x, y - L_SWATCH / 2, L_SWATCH, L_SWATCH);
        
        ctx.fillStyle = t.legendText; ctx.font = `bold ${L_FONT}px Arial, sans-serif`; ctx.textBaseline = 'middle';
        ctx.fillText(`${item.rank}. ${item.tag} — ${totalTerr(item)}  |  Б:${item.bastions} Г:${item.general} Т:${item.trade}`, x + L_SWATCH + 10, y - 8);
        
        const incStr = item.incomeLines || [];
        if (incStr.length > 0) {
          ctx.font = `${L_FONT - 4}px Arial, sans-serif`;
          ctx.fillText(incStr.join('  |  '), x + L_SWATCH + 10, y + 10);
        }
      });
    }

    const link = document.createElement('a');
    link.download = `map-217-${theme}-${withLabels ? 'labels' : 'plain'}-${Date.now()}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  } catch (err) {
    console.error(err);
    toast('Ошибка экспорта PNG: ' + err.message, 'error');
  }
}

/**
 * Рисует легенду обозначений (иконки типов территорий) в левом нижнем углу
 * готового PNG — так же, как она выглядит в браузере на карте.
 * Иконки рисуются векторно по LEGEND_ICON_POINTS, чтобы совпадать с картой.
 */
function drawTypeLegend(ctx, t, width, mapHeight) {
  const icons = presentIcons();
  const seen = new Set();
  const rows = categoryList
    .filter((cat) => icons.has(cat.icon) && !seen.has(cat.icon) && seen.add(cat.icon))
    .map((cat) => ({ kind: cat.icon, label: cat.name }));
  if (!rows.length) return;

  const ICON = 26;            // размер иконки в px
  const GAP_ICON_TEXT = 12;   // отступ между иконкой и подписью
  const ROW_H = 38;           // высота строки
  const PAD = 20;             // внутренние отступы плашки
  const FONT = 22;
  const MARGIN = 24;          // отступ от края карты

  ctx.font = `${FONT}px Arial, sans-serif`;
  const textWidth = Math.max(...rows.map((r) => ctx.measureText(r.label).width));
  const boxW = PAD * 2 + ICON + GAP_ICON_TEXT + textWidth;
  const boxH = PAD * 2 + rows.length * ROW_H;

  // Плашка в левом нижнем углу карты
  const boxX = MARGIN;
  const boxY = mapHeight - MARGIN - boxH;

  ctx.save();
  ctx.fillStyle = t.legendBg;
  ctx.strokeStyle = t.legendBorder;
  ctx.lineWidth = 2;
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, boxH, 8);
    ctx.fill();
    ctx.stroke();
  } else {
    ctx.fillRect(boxX, boxY, boxW, boxH);
    ctx.strokeRect(boxX, boxY, boxW, boxH);
  }

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  rows.forEach((row, i) => {
    const cx = boxX + PAD + ICON / 2;
    const cy = boxY + PAD + i * ROW_H + ROW_H / 2;
    drawLegendIcon(ctx, row.kind, cx, cy, ICON);

    ctx.fillStyle = t.legendText;
    ctx.font = `${FONT}px Arial, sans-serif`;
    ctx.fillText(row.label, boxX + PAD + ICON + GAP_ICON_TEXT, cy);
  });
  ctx.restore();
}

/** Рисует фигуру типа территории по тем же точкам, что и на карте (viewBox 0 0 12 12). */
function drawLegendIcon(ctx, kind, cx, cy, size) {
  const pts = (LEGEND_ICON_POINTS[kind] || '').trim().split(/\s+/)
    .map((pair) => pair.split(',').map(Number))
    .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  if (!pts.length) return;

  const colors = ICON_COLORS[kind] || ICON_COLORS.city;
  const scale = size / 12;
  const left = cx - size / 2;
  const top = cy - size / 2;

  ctx.save();
  ctx.beginPath();
  pts.forEach(([px, py], i) => {
    const x = left + px * scale;
    const y = top + py * scale;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.closePath();
  ctx.fillStyle = colors.fill;
  ctx.fill();
  ctx.strokeStyle = colors.stroke;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

function buildLegend() {  const stats = computeAllianceStats(territoryAssignments);
  const incomes = computeAllianceIncomes(territoryAssignments);
  const list = Object.values(allianceMap).sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));
  return list.map((a, idx) => {
    const s = stats[a.id] || { bastions: 0, general: 0, trade: 0, total: 0 };
    return {
      id: a.id, tag: a.tag, color: a.color, rank: idx + 1,
      incomeLines: incomeLinesFor(incomes[a.id] || {}),
      ...s,
    };
  }).filter(item => item.total > 0);
}

/** Строки «Ресурс: N/ч» по категориям союза (для подписи под легендой PNG). */
function incomeLinesFor(income) {
  const lines = [];
  categoryList.forEach((cat) => {
    const value = income[cat.id] || 0;
    if (!value || cat.noIncome) return;
    const name = cat.resourceName || resourceNames[cat.icon === 'bastion' ? 'bastion' : 'city'];
    lines.push(`${name}: ${value}/ч`);
  });
  return lines;
}

export function getTerritoryTypes() { return TERRITORY_TYPES; }
export function getAllTerritoryIds() {
  if (!svgRoot) return [];
  return Array.from(svgRoot.querySelectorAll('.territory')).map(t => t.id).filter(id => id !== 'A');
}
export function getFilteredTerritories(filters) {
  const ids = [];
  // Фильтры по территориям действуют в пределах выбранной стороны света
  getSideTerritoryIds().forEach(id => {
    const type = getTerritoryType(id);
    if (!type) return;
    // Тип без уровней (старые города) — фильтр хранит просто true
    if (filters[type] === true) { ids.push(id); return; }
    const level = getTerritoryLevel(id);
    if (filters[type] && filters[type][level]) ids.push(id);
  });
  return ids;
}

// ⭐ Функции для управления состоянием извне
export function isLabelsVisible() {
  return localStorage.getItem(LABELS_STATE_KEY) !== 'false';
}

export function isUnassignedIconsVisible() {
  return localStorage.getItem(UNASSIGNED_ICONS_KEY) === 'true';
}

export function toggleLabelsExternal() {
  const btn = document.getElementById('btn-toggle-labels');
  if (btn) btn.click();
}

export function toggleIconsExternal() {
  const btn = document.getElementById('btn-toggle-icons');
  if (btn) btn.click();
}

// ═══ Настройка варианта карты (администратор) ═══

/**
 * Применяет категории и настройки территорий без перезагрузки страницы:
 * перекрашивает маркеры и пересчитывает подписи.
 */
export function refreshMapMeta({ categories = null, territories = null, sides = undefined } = {}) {
  if (categories) categoryList = sanitizeCategories(categories);
  if (territories) territoryMeta = sanitizeTerritoryMeta(territories);
  if (sides !== undefined) {
    sidesInfo = sanitizeSides(sides);
    // Панель сторон света появляется/исчезает вместе с разметкой
    if (sidePickerEl) { sidePickerEl.remove(); sidePickerEl = null; }
    const container = svgRoot?.parentElement;
    if (container) addSidePicker(container);
  }
  svgRoot?.querySelectorAll('.territory[class*="icon-"]').forEach((el) => {
    ['icon-city', 'icon-bastion', 'icon-trade'].forEach((c) => el.classList.remove(c));
  });
  applyTerritoryClasses();
  applyAll();
}

/** Количество настроенных территорий текущего варианта карты. */
export function getTerritoryMeta() { return { ...territoryMeta }; }

// ⭐ Функции для Скрытого текста (Админка)
export function isHiddenLabelsVisible() {
  return showHiddenLabels;
}

export function toggleHiddenLabelsExternal() {
  showHiddenLabels = !showHiddenLabels;
  buildLabelsLayer();
}