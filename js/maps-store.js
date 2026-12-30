// Хранилище вариантов карт.
//
// Старая карта (assets/map.svg) остаётся на месте и работает как раньше:
// типы территорий в ней заданы буквами в id (D-39, B6-8, T-5-4).
// Здесь живут КАРТЫ, которые загружает гл. администратор: SVG-файл, набор
// категорий территорий, уровни (до 6) и добыча ресурсов по уровням.
//
// Коллекция Firestore «maps», документ — одна карта:
//   { name, createdAt, svgText, viewBox, territoryCount,
//     categories: [{ id, name, icon, resourceName, noIncome, income: {1..6} }],
//     territories: { [territoryId]: { cat, level } },
//     sides: { enabled, zones: { [territoryId]: zoneId } } }   // карта 5 сезона
//
// «Стороны света» (sides) — карта, разбитая на 9 квадрат-секций (повёрнутых
// на 45°): 8 штатов вокруг центральной карты. zoneId — ключ из SIDE_ZONES,
// 'center' — центральная карта сезона. У карт без sides поведение прежнее.
//
// Активный вариант карты хранится в meta/current.activeMapId.

import { db } from './firebase-config.js';
import {
  collection, doc, getDoc, getDocs, setDoc, deleteDoc, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import { MAX_TERRITORY_LEVELS, LEGACY_CATEGORY_BY_LETTER, LEVEL_BY_TYPE } from './constants.js';

export const MAPS_COLLECTION = 'maps';
export const SVG_NS = 'http://www.w3.org/2000/svg';

// Фигуры, которые считаются территориями, если у них есть id
const TERRITORY_TAGS = new Set(['polygon', 'polyline', 'path', 'rect', 'circle', 'ellipse']);

// Жёсткий порог: документ Firestore не может превышать ~1 MiB
export const MAX_SVG_BYTES = 900 * 1024;

// Форма иконки (цвет/форма маркера на карте)
export const CATEGORY_ICONS = ['city', 'bastion', 'trade'];

// Бонусы территорий (в %). Территория может не иметь бонуса — тогда значение 0.
export const BONUS_TYPES = [
  { id: 'attack', name: 'Бонус к атаке воинов' },
  { id: 'training', name: 'Скорость обучения' },
  { id: 'production', name: 'Базовое производство ресурсов' },
  { id: 'construction', name: 'Скорость строительства' },
  { id: 'research', name: 'Скорость исследования' },
];

/** Пустая таблица добычи: уровни 1..6 → 0. */
export function emptyIncome() {
  const income = {};
  for (let lvl = 1; lvl <= MAX_TERRITORY_LEVELS; lvl++) income[lvl] = 0;
  return income;
}

/** Пустая таблица бонуса (%): уровни 1..6 → 0. */
export function emptyBonus() {
  return emptyIncome();
}

/** Приводит таблицу бонусов (уровни 1..6 → % ≥ 0) к целым числам. */
function sanitizeBonus(raw) {
  const bonus = {};
  for (let lvl = 1; lvl <= MAX_TERRITORY_LEVELS; lvl++) bonus[lvl] = toInt(raw?.[lvl]);
  return bonus;
}

/**
 * Тип бонуса по уровням: { 1..6 → id из BONUS_TYPES } (нет бонуса — ключа нет).
 * Старый формат (одна строка на всю категорию) растягивается на все уровни.
 */
function sanitizeBonusTypes(raw) {
  const valid = (id) => BONUS_TYPES.some((b) => b.id === id);
  const out = {};
  if (typeof raw === 'string') {
    if (valid(raw)) {
      for (let lvl = 1; lvl <= MAX_TERRITORY_LEVELS; lvl++) out[lvl] = raw;
    }
    return out;
  }
  for (let lvl = 1; lvl <= MAX_TERRITORY_LEVELS; lvl++) {
    const id = String(raw?.[lvl] || '');
    if (valid(id)) out[lvl] = id;
  }
  return out;
}

/**
 * Категории по умолчанию: Город, Бастион, Торговый пост.
 * Значения добычи совпадают со старой статичной таблицей (constants.TERRITORY_TYPES).
 */
export function defaultCategories() {
  return [
    {
      id: 'city', name: 'Город', icon: 'city', resourceName: 'Медь', noIncome: false,
      income: { 1: 0, 2: 3, 3: 5, 4: 10, 5: 15, 6: 25 },
      bonusType: {}, bonus: emptyBonus(),
      levelNames: {},
    },
    {
      id: 'bastion', name: 'Бастион', icon: 'bastion', resourceName: 'Кварц', noIncome: false,
      income: { 1: 6, 2: 12, 3: 18, 4: 30, 5: 42, 6: 60 },
      bonusType: {}, bonus: emptyBonus(),
      levelNames: {},
    },
    {
      id: 'trade', name: 'Торговый пост', icon: 'trade', resourceName: '', noIncome: true,
      income: emptyIncome(),
      bonusType: {}, bonus: emptyBonus(),
      levelNames: {},
    },
  ];
}

/** Уникальный id категории (id используется как ключ в territories[...].cat). */
export function makeCategoryId(name = 'Категория') {
  const base = String(name).toLowerCase().replace(/[^a-zа-яё0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'cat';
  return `${base}_${Math.random().toString(36).slice(2, 7)}`;
}

/** Нормализует добычу уровня к целому числу. */
function toInt(value, fallback = 0) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Приводит список категорий к рабочему виду: id, имя, иконка, resourceName,
 * таблица добычи на 6 уровней. Битые записи отбрасываются.
 */
export function sanitizeCategories(list) {
  const source = Array.isArray(list) && list.length ? list : defaultCategories();
  const seen = new Set();
  const out = [];
  source.forEach((raw, i) => {
    if (!raw) return;
    const id = String(raw.id || makeCategoryId(raw.name || `cat${i}`));
    if (seen.has(id)) return;
    seen.add(id);
    const income = {};
    for (let lvl = 1; lvl <= MAX_TERRITORY_LEVELS; lvl++) {
      income[lvl] = toInt(raw.income?.[lvl]);
    }
    const bonusType = sanitizeBonusTypes(raw.bonusType);
    const levelNames = {};
    Object.entries(raw.levelNames || {}).forEach(([lvl, name]) => {
      const n = String(name || '').trim();
      if (n) levelNames[Number(lvl)] = n;
    });
    out.push({
      id,
      name: String(raw.name || 'Категория'),
      icon: CATEGORY_ICONS.includes(raw.icon) ? raw.icon : 'city',
      resourceName: String(raw.resourceName || ''),
      noIncome: !!raw.noIncome,
      income,
      bonusType,
      bonus: sanitizeBonus(raw.bonus),
      levelNames,
    });
  });
  return out.length ? out : defaultCategories();
}

// ═══ Стороны света (карты, разделённые на 9 секций) ═══

// Девять зон в порядке обхода: 4 угла, 4 стороны, центр.
// Порядок задаёт и порядок кнопок переключателя на карте.
export const SIDE_ZONES = [
  { id: 'nw', name: 'Северо-Запад' },
  { id: 'n', name: 'Север' },
  { id: 'ne', name: 'Северо-Восток' },
  { id: 'w', name: 'Запад' },
  { id: 'center', name: 'Центр' },
  { id: 'e', name: 'Восток' },
  { id: 'sw', name: 'Юго-Запад' },
  { id: 's', name: 'Юг' },
  { id: 'se', name: 'Юго-Восток' },
];

/** id зоны → запись SIDE_ZONES (null для неизвестного id). */
export function getSideZone(id) {
  return SIDE_ZONES.find((z) => z.id === id) || null;
}

/**
 * Приводит разметку сторон света к виду { enabled, zones: { territoryId: zoneId } }.
 * Возвращает null, если разметки нет (обычная карта).
 */
export function sanitizeSides(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const valid = new Set(SIDE_ZONES.map((z) => z.id));
  const zones = {};
  Object.entries(raw.zones || {}).forEach(([tid, zid]) => {
    if (valid.has(zid)) zones[tid] = zid;
  });
  return { enabled: !!raw.enabled || Object.keys(zones).length > 0, zones };
}

/**
 * Авто-разметка territories → зоны по геометрии: карта повёрнута на 45°,
 * поэтому «строки/столбцы» сетки — диагональные координаты u=x+y и v=x-y.
 *
 * Алгоритм:
 *  1. Координаты кластеризуются в «ряды» решётки: внутри ряда значения близки,
 *     между рядами — большой разрыв (шаг решётки). Порог = медиана зазоров +
 *     множитель, чтобы микрозазоры внутри ряда не роняли кластеры.
 *  2. Ряды делятся на 3 группы (верх/середина/низ) с лишним рядом в середине:
 *     для решётки 13×13 это 4/5/4 — центральная секция 5×5 (центральный штат
 *     сезона), восемь штатов — угловые и сторонние секции вокруг неё.
 *
 * Метод работает для любой квадратной сетки без знания конкретного viewBox.
 * @param {{id:string, x:number, y:number}[]} territories центры территорий
 * @returns {{[territoryId]: string}|null} null, если разметить не удалось
 */
export function autoAssignSides(territories) {
  if (!Array.isArray(territories) || territories.length < 9) return null;
  const pts = territories
    .map((t) => ({ id: t.id, u: t.x + t.y, v: t.x - t.y }))
    .filter((p) => Number.isFinite(p.u) && Number.isFinite(p.v));
  if (pts.length < 9) return null;

  /**
   * Кластеризует значения оси в ряды решётки.
   * @returns {{ index: (val:number)=>number, count:number }}
   */
  const clusterRows = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const span = sorted[sorted.length - 1] - sorted[0];
    if (!(span > 0)) return { index: () => 0, count: 1 };

    // Зазоры между соседними отсортированными значениями.
    // Зазоры делятся на «внутри ряда» (малые) и «между рядами» (большие).
    // Ищем самый резкий разрыв между самими зазорами — границу двух групп;
    // порог ставим в логарифмической середине между ними.
    const diffs = [];
    for (let i = 1; i < sorted.length; i++) diffs.push(sorted[i] - sorted[i - 1]);
    const pos = diffs.filter((d) => d > 0).sort((a, b) => a - b);

    let tol = span / 20;
    if (pos.length >= 2) {
      // Ищем самый резкий разрыв только среди зазоров не меньше среднего:
      // микрозазоры внутри ряда (доли пикселя от округления SVG) дают
      // ложные огромные отношения и не должны выбирать порог.
      const meanGap = span / diffs.length;
      let bestRatio = 0, at = -1;
      for (let i = 0; i + 1 < pos.length; i++) {
        if (pos[i] < meanGap) continue;
        const ratio = pos[i + 1] / pos[i];
        if (ratio > bestRatio) { bestRatio = ratio; at = i; }
      }
      if (at >= 0 && bestRatio > 1.5) {
        tol = Math.sqrt(pos[at] * pos[at + 1]);
      } else {
        // Нет чёткого разрыва: зазор «между рядами» — самый большой,
        // порог между ним и максимальным «внутренним» зазором.
        // Если все зазоры одного размера (идеальная решётка), порог —
        // половина зазора, иначе кластеры не разделятся.
        const mx = pos[pos.length - 1];
        const inner = pos[pos.length - 2];
        tol = inner > 0 && mx !== inner ? Math.sqrt(mx * inner) : mx * 0.5;
      }
    }

    // Representatives рядов: среднее значение каждого кластера
    const reps = [];
    let cur = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] - sorted[i - 1] > tol) { reps.push(cur); cur = [sorted[i]]; }
      else cur.push(sorted[i]);
    }
    reps.push(cur);
    const centers = reps.map((r) => r.reduce((s, v) => s + v, 0) / r.length);

    return {
      count: centers.length,
      index: (val) => {
        let idx = 0;
        for (let i = 1; i < centers.length; i++) {
          if (val >= (centers[i - 1] + centers[i]) / 2) idx = i;
        }
        return idx;
      },
    };
  };

  const uAxis = clusterRows(pts.map((p) => p.u));
  const vAxis = clusterRows(pts.map((p) => p.v));

  // Деление рядов на 3 группы: лишний ряд — в середине (центральный штат).
  const split = (count) => {
    const top = Math.floor(count / 3);
    const mid = count - 2 * top;
    return (idx) => (idx < top ? 0 : (idx < top + mid ? 1 : 2));
  };
  const uGroup = split(uAxis.count);
  const vGroup = split(vAxis.count);

  const zones = {};
  pts.forEach((p) => {
    const row = uGroup(uAxis.index(p.u));   // 0 — север, 2 — юг
    const col = vGroup(vAxis.index(p.v));   // 0 — запад, 2 — восток
    zones[p.id] = SIDE_ZONES[row * 3 + col].id;
  });
  return zones;
}

/**
 * Центры территорий карты (для авто-разметки сторон света).
 * @param {Element} svg корневой <svg> с уже размеченными .territory
 * @returns {{id:string, x:number, y:number}[]}
 */
export function territoryCenters(svg) {
  if (!svg || typeof svg.querySelectorAll !== 'function') return [];
  const out = [];
  svg.querySelectorAll('.territory').forEach((el) => {
    if (!el.id || el.id === 'A') return;
    let box = null;
    try { box = el.getBBox(); } catch (e) { return; }
    if (!box || (!box.width && !box.height)) return;
    out.push({ id: el.id, x: box.x + box.width / 2, y: box.y + box.height / 2 });
  });
  return out;
}

/** Приводит настройки территории к виду { cat, level }. */
export function sanitizeTerritoryMeta(raw) {
  const src = raw || {};
  const out = {};
  Object.entries(src).forEach(([id, meta]) => {
    if (!meta || !meta.cat) return;
    const level = Math.min(MAX_TERRITORY_LEVELS, Math.max(1, toInt(meta.level, 1)));
    out[id] = { cat: String(meta.cat), level };
  });
  return out;
}

/**
 * Разбор <path> из прямых команд (M/L/H/V/Z, в т.ч. относительных) в список
 * подконтуров: [{ pts: [[x,y], ...], closed }]. null — если есть кривые.
 */
function linearSubpaths(d) {
  const tokens = String(d).match(/[A-Za-z][^A-Za-z]*/g) || [];
  const subs = [];
  let cur = null;
  let x = 0, y = 0;
  for (const tk of tokens) {
    const cmd = tk[0];
    if (!'MmLlHhVvZz'.includes(cmd)) return null;
    const nums = (tk.slice(1).match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || []).map(Number);
    if (cmd === 'M' || cmd === 'm') {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        x = cmd === 'M' ? nums[i] : x + nums[i];
        y = cmd === 'M' ? nums[i + 1] : y + nums[i + 1];
        if (i === 0) { cur = { pts: [[x, y]], closed: false }; subs.push(cur); }
        else cur.pts.push([x, y]);
      }
    } else if (cmd === 'L' || cmd === 'l') {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        x = cmd === 'L' ? nums[i] : x + nums[i];
        y = cmd === 'L' ? nums[i + 1] : y + nums[i + 1];
        if (cur) cur.pts.push([x, y]);
      }
    } else if (cmd === 'H' || cmd === 'h') {
      for (const n of nums) { x = cmd === 'H' ? n : x + n; if (cur) cur.pts.push([x, y]); }
    } else if (cmd === 'V' || cmd === 'v') {
      for (const n of nums) { y = cmd === 'V' ? n : y + n; if (cur) cur.pts.push([x, y]); }
    } else if (cmd === 'Z' || cmd === 'z') {
      if (cur) { cur.closed = true; x = cur.pts[0][0]; y = cur.pts[0][1]; }
    }
  }
  return subs;
}

const samePt = (a, b, eps = 0.5) => Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps;

/**
 * Сшивает подконтуры, у которых конец одного совпадает с началом другого,
 * в один замкнутый контур. Illustrator нередко экспортирует территорию
 * как набор отрезков-подконтуров (M...l...M...l...) — по отдельности у них
 * нулевая площадь заливки, и кликнуть внутрь территории невозможно.
 */
function mergeSubpaths(subs) {
  const used = new Array(subs.length).fill(false);
  const out = [];
  for (let i = 0; i < subs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const chain = subs[i].pts.slice();
    let closed = subs[i].closed;
    if (!closed) {
      let progressed = true;
      while (progressed && !closed) {
        progressed = false;
        const end = chain[chain.length - 1];
        for (let j = 0; j < subs.length; j++) {
          if (used[j]) continue;
          const p = subs[j].pts;
          if (!p.length) continue;
          if (samePt(p[0], end)) {
            used[j] = true;
            for (let k = 1; k < p.length; k++) chain.push(p[k]);
            progressed = true;
            break;
          }
          if (samePt(p[p.length - 1], end)) {
            used[j] = true;
            for (let k = p.length - 2; k >= 0; k--) chain.push(p[k]);
            progressed = true;
            break;
          }
        }
        if (chain.length > 2 && samePt(chain[0], chain[chain.length - 1])) closed = true;
      }
    }
    out.push({ pts: chain, closed });
  }
  return out;
}

function subpathsToD(subs) {
  const fmt = (n) => String(+n.toFixed(2));
  return subs.map((sp) => {
    const pts = (sp.closed && sp.pts.length > 2 && samePt(sp.pts[0], sp.pts[sp.pts.length - 1]))
      ? sp.pts.slice(0, -1) : sp.pts;
    let s = `M${fmt(pts[0][0])},${fmt(pts[0][1])}`;
    for (let i = 1; i < pts.length; i++) s += `L${fmt(pts[i][0])},${fmt(pts[i][1])}`;
    if (sp.closed) s += 'Z';
    return s;
  }).join('');
}

/**
 * Починяет контуры территорий в SVG (или в корне карты): разбитые на
 * отрезки-подконтуры контуры сшиваются в один замкнутый контур.
 * Уже правильные фигуры (один замкнутый подконтур / кривые) не трогает.
 * @returns {number} сколько путей исправлено
 */
export function repairTerritoryPaths(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  let fixed = 0;
  root.querySelectorAll('path.territory').forEach((el) => {
    if (el.closest && el.closest('defs, style, #labels')) return;
    const d = el.getAttribute('d') || '';
    if (!d) return;
    const subs = linearSubpaths(d);
    if (!subs || subs.length < 2) return;
    const merged = mergeSubpaths(subs);
    const hasClosed = merged.some((sp) => sp.closed);
    if (!hasClosed) return;
    el.setAttribute('d', subpathsToD(merged));
    fixed++;
  });
  return fixed;
}

/**
 * Готовит SVG к работе приложения:
 *  - фигуры с id помечаются классом «territory» (иначе карта не интерактивна);
 *  - разбитые на отрезки контуры-территории сшиваются в замкнутые фигуры
 *    (иначе внутрь фигуры не кликнуть — нет заливаемой площади);
 *  - гарантируется слой подписей <g id="labels">, иначе подписи не рисуются.
 * @returns {{svgText:string, territoryIds:string[], viewBox:string|null}}
 */
export function normalizeMapSvg(text) {
  const parsed = new DOMParser().parseFromString(String(text || ''), 'image/svg+xml');
  const svg = parsed.documentElement;
  if (!svg || svg.nodeName === 'parsererror') {
    throw new Error('Файл не является корректным SVG');
  }

  const ids = [];
  svg.querySelectorAll('*').forEach((el) => {
    if (!TERRITORY_TAGS.has(el.tagName.toLowerCase())) return;
    // Служебные определения и подписи территориями не считаем
    if (el.closest('defs, style, #labels')) return;
    // Аркадия — декоративная зона, не территория
    if (el.classList.contains('arcadia') || el.id === 'A') return;
    if (!el.id) return;
    if (!el.classList.contains('territory')) el.classList.add('territory');
    ids.push(el.id);
  });

  if (!ids.length) throw new Error('В SVG нет ни одной фигуры с id — территории не найдены');

  // Контуры, экспортированные Illustrator'ом отдельными отрезками, — чиним
  repairTerritoryPaths(svg);

  let labels = svg.querySelector('#labels');
  if (!labels) {
    labels = parsed.createElementNS(SVG_NS, 'g');
    labels.setAttribute('id', 'labels');
    svg.appendChild(labels);
  }

  const viewBox = svg.getAttribute('viewBox') || null;
  return {
    svgText: new XMLSerializer().serializeToString(svg),
    territoryIds: ids,
    viewBox,
  };
}

/**
 * Размножение карты: одна и та же карта-кубок (квартал сезона) копируется
 * 9 раз и складывается в единую большую карту сезона.
 *
 * Копия карты — ромб (квадрат, повёрнутый на 45°), поэтому копии стыкуются
 * не углами в квадратной сетке, а длинными сторонами в ромбовидной укладке:
 * центр + 4 соседа по сторонам (сдвиг на пол-диагонали) + 4 в «углах»
 * (сдвиг на полную диагональ). Вместе они образуют большой ромб 3×3 без
 * пустот между частями.
 *
 * Каждая копия:
 *  - поворачивается на k×90° (k — из массива rot, 0..3) — соседние штаты
 *    это те же клетки, повёрнутые вокруг центра;
 *  - сдвигается в свою позицию ромбовидной сетки;
 *  - id всех её фигур получают префикс копии (ID1 → c1_ID1), чтобы id
 *    не конфликтовали и настройки категорий можно было задавать отдельно.
 *
 * Порядок позиций совпадает с SIDE_ZONES: nw, n, ne, w, center, e, sw, s, se.
 *
 * @param {string} svgText SVG одной копии карты (уже нормализованный)
 * @param {{rot?: number[], gap?: number}} opts
 *   rot — 9 чисел 0..3 (сколько раз повернуть каждую копию; по умолчанию
 *         0 для центра и по часовой стрелке по сторонам);
 *   gap — зазор между копиями в единицах viewBox (по умолчанию 0).
 * @returns {{svgText:string, viewBox:string, territoryIds:string[]}}
 */
export function tileMapSvg(svgText, { rot = null, gap = 0 } = {}) {
  const parsed = new DOMParser().parseFromString(String(svgText || ''), 'image/svg+xml');
  const src = parsed.documentElement;
  if (!src || src.nodeName === 'parsererror') {
    throw new Error('Файл не является корректным SVG');
  }

  const vb = String(src.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const W = vb.length === 4 ? vb[2] : 0;
  const H = vb.length === 4 ? vb[3] : 0;
  if (!W || !H) throw new Error('В SVG нет корректного viewBox — размножение невозможно');

  // Позиции 9 копий в долях диагонали копии (romb-сетка 3×3):
  // соседи по длинной стороне смещены на пол-диагонали, «угловые» — на диагональ.
  const POSITIONS = [
    [-0.5, -0.5], // nw
    [0, -1],      // n
    [0.5, -0.5],  // ne
    [-1, 0],      // w
    [0, 0],       // center
    [1, 0],       // e
    [-0.5, 0.5],  // sw
    [0, 1],       // s
    [0.5, 0.5],   // se
  ];

  // rot по умолчанию: центр без поворота, остальные по часовой стрелке.
  const defaultRot = [0, 1, 2, 3, 0, 3, 2, 1, 0];
  const rots = Array.isArray(rot) && rot.length === 9 ? rot.map((r) => ((r % 4) + 4) % 4) : defaultRot;

  // Общий холст: ромб занимает 3×3 диагонали копии; gap — зазор по диагонали.
  const g = gap || 0;
  const outW = (W + g) * 3;
  const outH = (H + g) * 3;

  const out = parsed.createElementNS(SVG_NS, 'svg');
  out.setAttribute('xmlns', SVG_NS);
  out.setAttribute('viewBox', `0 0 ${outW} ${outH}`);

  const allIds = [];

  for (let i = 0; i < 9; i++) {
    const [px, py] = POSITIONS[i];
    const prefix = `c${i}_`;

    const copy = src.cloneNode(true);
    // Копия вставляется целиком (с viewBox корня не нужно — он у нас общий)
    copy.removeAttribute('viewBox');
    copy.removeAttribute('width');
    copy.removeAttribute('height');

    // Поворот вокруг центра копии + сдвиг в позицию ромбовидной сетки.
    // Координаты копии в долях W/H: позиция (px,py) — центр копии относительно
    // центра холста; +1.5 переводит из «долей диагонали вокруг центра»
    // в координаты холста (центр копии c4 оказывается в (1.5W, 1.5H)).
    const rotDeg = rots[i] * 90;
    const tx = (px + 1.5) * (W + g);
    const ty = (py + 1.5) * (H + g);
    const cx = W / 2;
    const cy = H / 2;
    const tf = `translate(${tx},${ty}) translate(${cx},${cy}) rotate(${rotDeg}) translate(${-cx},${-cy})`;

    const wrap = parsed.createElementNS(SVG_NS, 'g');
    wrap.setAttribute('transform', tf);
    // data-side: id зоны SIDE_ZONES, к которой относится эта копия.
    // Нужен, чтобы компас мог показывать/скрывать целые ромбы.
    wrap.setAttribute('data-side', SIDE_ZONES[i].id);
    wrap.appendChild(copy);
    out.appendChild(wrap);

    // Переименовываем id фигур копии, чтобы не было конфликтов
    copy.querySelectorAll('*').forEach((el) => {
      if (!el.id) return;
      el.id = prefix + el.id;
    });
    // Служебный слой подписей копии тоже переименовываем
    const labels = copy.querySelector('#labels');
    if (labels) labels.id = prefix + 'labels';

    copy.querySelectorAll('.territory').forEach((el) => {
      if (el.id) allIds.push(el.id);
    });
  }

  return {
    svgText: new XMLSerializer().serializeToString(out),
    viewBox: `0 0 ${outW} ${outH}`,
    territoryIds: allIds,
  };
}

/** Собирает запись карты перед сохранением в Firestore. */
export function buildMapRecord({ id = null, name, svgText, categories, territories = {} }) {
  return {
    id,
    name: String(name || 'Карта без названия'),
    svgText,
    viewBox: null,
    categories: sanitizeCategories(categories),
    territories: sanitizeTerritoryMeta(territories),
    territoryCount: Object.keys(sanitizeTerritoryMeta(territories)).length,
    updatedAt: serverTimestamp(),
  };
}

/** Список карт (без svgText — он тяжёлый и в списке не нужен). */
export async function listMaps() {
  const snap = await getDocs(collection(db, MAPS_COLLECTION));
  const maps = [];
  snap.forEach((d) => {
    const data = d.data();
    maps.push({
      id: d.id,
      name: data.name || 'Карта без названия',
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
      categories: sanitizeCategories(data.categories),
      territoryCount: data.territoryCount || Object.keys(sanitizeTerritoryMeta(data.territories)).length,
      configuredCount: Object.keys(sanitizeTerritoryMeta(data.territories)).length,
      hasSvg: !!data.svgText,
      sides: sanitizeSides(data.sides),
    });
  });
  maps.sort((a, b) => (b.createdAt?.toDate?.() || 0) - (a.createdAt?.toDate?.() || 0));
  return maps;
}

/** Полная запись карты (вместе с svgText и настройками территорий). */
export async function getMap(id) {
  if (!id) return null;
  const snap = await getDoc(doc(db, MAPS_COLLECTION, id));
  if (!snap.exists()) return null;
  const data = snap.data();
  return {
    id: snap.id,
    name: data.name || 'Карта без названия',
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    svgText: data.svgText || '',
    categories: sanitizeCategories(data.categories),
    territories: sanitizeTerritoryMeta(data.territories),
    sides: sanitizeSides(data.sides),
  };
}

/** Сохраняет карту целиком. */
export async function saveMap(map) {
  if (!map?.id) throw new Error('Нет id карты');
  const payload = {
    name: String(map.name || 'Карта без названия'),
    categories: sanitizeCategories(map.categories),
    territories: sanitizeTerritoryMeta(map.territories),
    territoryCount: Object.keys(sanitizeTerritoryMeta(map.territories)).length,
    updatedAt: serverTimestamp(),
  };
  if (map.svgText) {
    const bytes = new Blob([map.svgText]).size;
    if (bytes > MAX_SVG_BYTES) {
      throw new Error(`SVG слишком большой: ${(bytes / 1024 / 1024).toFixed(2)} МБ (лимит ${(MAX_SVG_BYTES / 1024 / 1024).toFixed(2)} МБ)`);
    }
    payload.svgText = map.svgText;
    payload.viewBox = map.viewBox || null;
  }
  if (map.sides !== undefined) payload.sides = sanitizeSides(map.sides);
  await setDoc(doc(db, MAPS_COLLECTION, map.id), payload, { merge: true });
  return map.id;
}

/**
 * Создаёт новую карту и возвращает её id.
 * Можно передать готовый id (например, фиксированный) — тогда повторный вызов
 * с тем же id перезапишет ту же запись, а не создаст дубль.
 */
export async function createMap({ id = null, name, svgText, categories, territories = {}, sides = null }) {
  const mapId = id || `map_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const clean = sanitizeTerritoryMeta(territories);
  const payload = {
    name: String(name || 'Карта без названия'),
    svgText,
    categories: sanitizeCategories(categories),
    territories: clean,
    territoryCount: Object.keys(clean).length,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (sides !== null && sides !== undefined) payload.sides = sanitizeSides(sides);
  await setDoc(doc(db, MAPS_COLLECTION, mapId), payload);
  return mapId;
}

/**
 * Начальная разметка территорий старой карты (id вида D-39, B6-8, T-5-4):
 * категория — по букве id, уровень — из id (у городов — по типу).
 * Нужна, чтобы встроенную карту можно было открыть как редактируемый вариант.
 */
export function legacyTerritories(ids = []) {
  const out = {};
  ids.forEach((id) => {
    const letter = (String(id || '').match(/^([A-Z])/) || [])[1];
    const cat = letter ? LEGACY_CATEGORY_BY_LETTER[letter] : null;
    if (!cat) return;
    let level = null;
    if (letter === 'B' || letter === 'T') {
      const m = String(id).match(/^[A-Z](\d+)?-/);
      if (m) {
        if (m[1]) level = parseInt(m[1], 10);
        else {
          const parts = String(id).split('-');
          level = (parts.length >= 2 && /^\d+$/.test(parts[1])) ? parseInt(parts[1], 10) : null;
        }
      }
    } else {
      level = LEVEL_BY_TYPE[letter] || null;
    }
    if (!(level >= 1)) return;
    out[id] = { cat, level: Math.min(MAX_TERRITORY_LEVELS, level) };
  });
  return out;
}

export async function deleteMap(id) {
  await deleteDoc(doc(db, MAPS_COLLECTION, id));
}

/** Id активного варианта карты (null — старая встроенная карта). */
export async function getActiveMapId() {
  const snap = await getDoc(doc(db, 'meta', 'current'));
  const id = snap.exists() ? snap.data().activeMapId : null;
  return id && id !== 'legacy' ? id : null;
}

export async function setActiveMapId(id) {
  await setDoc(doc(db, 'meta', 'current'), { activeMapId: id || null }, { merge: true });
}