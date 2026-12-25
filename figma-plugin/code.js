// Основной поток плагина (доступ к Figma API).
// Раскладка считается в ui.html и приходит сюда в виде «примитивов» в абсолютных координатах.
// Здесь: рисование, «призраки» предпросмотра, сборка группы, хранилище стилей и команда «Обновить масштаб».

const IS_REFIT = figma.command === 'refit';
if (IS_REFIT) figma.showUI(__html__, { visible: false });
else figma.showUI(__html__, { width: 960, height: 680, themeColors: true });

let mapBytes = null;
let mapImage = null;
const ghosts = {}; // key -> node

// ---------- выделение ----------
function selectionInfo() {
  const sel = figma.currentPage.selection;
  if (!sel.length) return null;
  const n = sel[0];
  if (n.getPluginData('ghost') === '1') return null;
  const b = n.absoluteBoundingBox;
  if (!b) return null;
  return { name: n.name, type: n.type, x: b.x, y: b.y, w: b.width, h: b.height, count: sel.length };
}
figma.on('selectionchange', () => { if (!IS_REFIT) figma.ui.postMessage({ type: 'selection', info: selectionInfo() }); });

// ---------- шрифты ----------
async function sendFonts() {
  try {
    const list = await figma.listAvailableFontsAsync();
    const styles = {};
    for (const f of list) (styles[f.fontName.family] = styles[f.fontName.family] || []).push(f.fontName.style);
    figma.ui.postMessage({ type: 'fonts', styles });
  } catch (e) { /* ignore */ }
}
const fontCache = {};
async function loadFont(family, style, warns) {
  const key = family + '|' + style;
  if (fontCache[key]) return fontCache[key];
  const tries = [
    { family, style },
    { family, style: 'Regular' },
    { family: 'Inter', style: /bold/i.test(style) ? 'Bold' : 'Regular' },
  ];
  for (let i = 0; i < tries.length; i++) {
    try {
      await figma.loadFontAsync(tries[i]);
      if (i > 0) warns.push('Шрифт «' + family + ' ' + style + '» недоступен, использован ' + tries[i].family + ' ' + tries[i].style);
      fontCache[key] = tries[i];
      return tries[i];
    } catch (e) { /* пробуем дальше */ }
  }
  throw new Error('Не удалось загрузить шрифт');
}

// ---------- рисование ----------
function rgb(hex) {
  const h = (hex || '#000000').replace('#', '');
  return { r: parseInt(h.substr(0, 2), 16) / 255, g: parseInt(h.substr(2, 2), 16) / 255, b: parseInt(h.substr(4, 2), 16) / 255 };
}
function solid(hex, op) { return { type: 'SOLID', color: rgb(hex), opacity: op == null ? 1 : op }; }
function applyPaint(node, p) {
  node.fills = p.fill ? [solid(p.fill, p.fillOp)] : [];
  if (p.stroke && p.sw > 0) {
    node.strokes = [solid(p.stroke, 1)];
    node.strokeWeight = p.sw;
    if (p.dash) node.dashPattern = p.dash;
  } else {
    node.strokes = [];
  }
}

async function drawPrim(p, parent, warns) {
  let n;
  switch (p.t) {
    case 'rect':
      n = figma.createRectangle(); parent.appendChild(n);
      n.resize(Math.max(p.w, 0.01), Math.max(p.h, 0.01));
      if (p.rx) n.cornerRadius = p.rx;
      applyPaint(n, p);
      break;
    case 'ellipse':
      n = figma.createEllipse(); parent.appendChild(n);
      n.resize(Math.max(p.w, 0.01), Math.max(p.h, 0.01));
      applyPaint(n, p);
      break;
    case 'tri':
      n = figma.createPolygon(); parent.appendChild(n);
      n.pointCount = 3;
      n.resize(Math.max(p.w, 0.01), Math.max(p.h, 0.01));
      applyPaint(n, p);
      break;
    case 'line':
      n = figma.createLine(); parent.appendChild(n);
      n.resize(Math.max(p.x2 - p.x1, 0.01), 0);
      n.strokes = [solid(p.stroke, 1)];
      n.strokeWeight = p.sw;
      if (p.dash) n.dashPattern = p.dash;
      n.x = p.x1; n.y = p.y1;
      return n;
    case 'text': {
      const font = await loadFont(p.family, p.style, warns);
      n = figma.createText(); parent.appendChild(n);
      n.fontName = font;
      n.characters = p.text;
      n.fontSize = Math.max(p.size, 1);
      n.lineHeight = { unit: 'PIXELS', value: p.size * 1.25 };
      n.fills = [solid(p.fill, 1)];
      n.textAutoResize = 'WIDTH_AND_HEIGHT';
      break;
    }
    case 'svg':
      n = figma.createNodeFromSvg(
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + p.w + '" height="' + p.h +
        '" viewBox="0 0 ' + p.w + ' ' + p.h + '">' + p.inner + '</svg>');
      parent.appendChild(n);
      n.clipsContent = false;
      break;
    default:
      return null;
  }
  n.x = p.x; n.y = p.y;
  return n;
}

function ensureImage() {
  if (!mapImage && mapBytes) mapImage = figma.createImage(mapBytes);
  return mapImage;
}

async function drawJob(job, ghost, warns) {
  let node;
  if (job.key === 'map' && job.segments && !ghost) {
    // карта по слоям: внутри фрейма снизу вверх идут растровые куски и векторные слои
    node = figma.createFrame();
    node.name = job.name || 'Карта';
    node.x = job.x; node.y = job.y;
    node.resize(job.w, job.h);
    node.clipsContent = true;
    node.fills = job.bg ? [solid(job.bg, job.bgAlpha == null ? 1 : job.bgAlpha)] : [];
    for (const sg of job.segments) {
      let child;
      if (sg.kind === 'vector') {
        child = figma.createNodeFromSvg(sg.svg);
        node.appendChild(child);
      } else {
        const im = figma.createImage(sg.bytes);
        child = figma.createRectangle();
        node.appendChild(child);
        child.resize(job.w, job.h);
        child.fills = [{ type: 'IMAGE', imageHash: im.hash, scaleMode: 'FILL' }];
      }
      child.x = 0; child.y = 0;
      child.name = sg.name;
      if (sg.blend) child.blendMode = sg.blend;
    }
  } else if (job.key === 'map') {
    const img = ensureImage();
    if (!img) throw new Error('Изображение карты не загружено');
    node = figma.createRectangle();
    node.name = job.name || 'Карта';
    node.x = job.x; node.y = job.y;
    node.resize(job.w, job.h);
    node.fills = [{ type: 'IMAGE', imageHash: img.hash, scaleMode: 'FILL' }];
  } else {
    node = figma.createFrame();
    node.name = job.name;
    node.x = job.x; node.y = job.y;
    node.resize(Math.max(job.w, 1), Math.max(job.h, 1));
    node.fills = [];
    node.clipsContent = false;
    for (const p of job.prims) await drawPrim(p, node, warns);
  }
  if (ghost) {
    node.opacity = 0.5;
    node.setPluginData('ghost', '1');
    node.name = '[предпросмотр] ' + node.name;
    node.locked = true;
  } else {
    node.setPluginData('mapfigRole', job.key);
  }
  return node;
}

function clearGhosts(keys) {
  for (const k of (keys || Object.keys(ghosts))) {
    if (ghosts[k]) { try { ghosts[k].remove(); } catch (e) { /* уже удалён */ } delete ghosts[k]; }
  }
}

// ---------- обновление масштаба ----------
let refitCtx = null;

function findMapfigGroup() {
  const sel = figma.currentPage.selection;
  for (let n = sel[0]; n && n.type !== 'PAGE' && n.type !== 'DOCUMENT'; n = n.parent) {
    if (n.getPluginData('mapfigState')) return n;
  }
  return null;
}
function moveAbs(node, ax, ay) {
  const b = node.absoluteBoundingBox;
  node.x += ax - b.x; node.y += ay - b.y;
}
function finishRefit() {
  refitCtx.g.setPluginData('mapfigState', JSON.stringify(refitCtx.st));
  figma.closePlugin('Масштаб карты обновлён');
}

// габариты именно СОДЕРЖИМОГО (а не рамки): рамка может растянуться вместе с группой, а текст и фигуры внутри — нет
function contentBox(node) {
  if (!('children' in node) || !node.children.length) {
    const b = node.absoluteBoundingBox;
    return { x: b.x, y: b.y, w: b.width, h: b.height };
  }
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const c of node.children) {
    const b = c.absoluteBoundingBox;
    if (!b) continue;
    x1 = Math.min(x1, b.x); y1 = Math.min(y1, b.y);
    x2 = Math.max(x2, b.x + b.width); y2 = Math.max(y2, b.y + b.height);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

async function doRefit() {
  const g = findMapfigGroup();
  if (!g) { figma.closePlugin('Выделите группу «Карта из QGIS», созданную плагином.'); return; }
  const st = JSON.parse(g.getPluginData('mapfigState'));
  const find = (role) => g.findOne((n) => n.getPluginData('mapfigRole') === role);
  const map = find('map');
  if (!map) { figma.closePlugin('В группе не найден слой карты.'); return; }
  const mb = map.absoluteBoundingBox;
  const k = mb.width / st.mapW; // во сколько раз карта изменилась с прошлой синхронизации
  st.rel = st.rel || {};

  // карта, собранная по слоям (фрейм): растягиваем содержимое вслед за рамкой
  if (map.type === 'FRAME' && st.mapContentW) {
    const cb = contentBox(map);
    if (Math.abs(cb.w / st.mapContentW / k - 1) > 0.02) {
      const f = st.mapContentW * k / cb.w;
      for (const c of map.children) { c.rescale(f); c.x *= f; c.y *= f; }
    }
    st.mapContentW = contentBox(map).w;
  }

  // легенда, название, стрелка: масштаб по содержимому, положение — относительно карты
  for (const role of ['legend', 'title', 'north']) {
    const node = find(role);
    if (!node || !st.sizes[role]) continue;
    const cb = contentBox(node);
    const ratio = cb.w / st.sizes[role].w;
    const curDx = cb.x - mb.x, curDy = cb.y - mb.y;
    const rel = st.rel[role] || { dx: curDx, dy: curDy };
    const scaled = Math.abs(ratio / k - 1) <= 0.02;                                  // уже промасштабировано (например, инструментом K)
    const placed = Math.abs(curDx - rel.dx * k) <= 1.5 && Math.abs(curDy - rel.dy * k) <= 1.5; // уже стоит на нужном месте
    if (!scaled) node.rescale(st.sizes[role].w * k / cb.w);
    const tdx = placed ? curDx : curDx * k, tdy = placed ? curDy : curDy * k;
    const cb2 = contentBox(node);
    node.x += (mb.x + tdx) - cb2.x;
    node.y += (mb.y + tdy) - cb2.y;
    const cb3 = contentBox(node);
    st.sizes[role] = { w: cb3.w };
    st.rel[role] = { dx: cb3.x - mb.x, dy: cb3.y - mb.y };
  }
  st.mapW = mb.width;
  refitCtx = { g, st, find };

  if (st.hasBar && find('scale')) {
    const r = st.barRel;
    const area = { x: mb.x + r.x * mb.width, y: mb.y + r.y * mb.height, w: r.w * mb.width, h: r.h * mb.height };
    figma.ui.postMessage({ type: 'refit-bar', state: st, area, k0: mb.width / st.mapW0, mapW: mb.width });
  } else {
    finishRefit();
  }
}

// ---------- сообщения из UI ----------
figma.ui.onmessage = async (m) => {
  try {
    if (m.type === 'init') {
      if (IS_REFIT) { await doRefit(); return; }
      figma.ui.postMessage({ type: 'selection', info: selectionInfo() });
      sendFonts();
      figma.ui.postMessage({ type: 'presets', list: (await figma.clientStorage.getAsync('presets')) || [] });
    } else if (m.type === 'presets-set') {
      await figma.clientStorage.setAsync('presets', m.list);
    } else if (m.type === 'set-map') {
      mapBytes = m.bytes; mapImage = null;
    } else if (m.type === 'ghost') {
      clearGhosts([m.job.key]);
      const warns = [];
      ghosts[m.job.key] = await drawJob(m.job, true, warns);
      if (warns.length) figma.ui.postMessage({ type: 'warn', warns });
    } else if (m.type === 'clear-ghosts') {
      clearGhosts(m.keys);
    } else if (m.type === 'build') {
      clearGhosts();
      const warns = [];
      const nodes = [];
      const st = Object.assign({}, m.state, { sizes: {}, rel: {} });
      for (const job of m.jobs) {
        const node = await drawJob(job, false, warns);
        nodes.push(node);
        if (job.key === 'map') { st.mapW = node.absoluteBoundingBox.width; st.mapContentW = contentBox(node).w; }
      }
      const mb0 = nodes[0].absoluteBoundingBox;
      m.jobs.forEach((job, i) => {
        if (job.key === 'map' || job.key === 'scale') return;
        const cb = contentBox(nodes[i]);
        st.sizes[job.key] = { w: cb.w };
        st.rel[job.key] = { dx: cb.x - mb0.x, dy: cb.y - mb0.y };
      });
      const group = figma.group(nodes, figma.currentPage);
      group.name = 'Карта из QGIS';
      group.setPluginData('mapfigState', JSON.stringify(st));
      figma.currentPage.selection = [group];
      figma.viewport.scrollAndZoomIntoView([group]);
      figma.ui.postMessage({ type: 'done', warns });
    } else if (m.type === 'refit-bar-job') {
      const old = refitCtx.find('scale');
      if (old) old.remove();
      const node = await drawJob(m.job, false, []);
      refitCtx.g.appendChild(node);
      moveAbs(node, m.job.x, m.job.y);
      finishRefit();
    } else if (m.type === 'close') {
      figma.closePlugin();
    }
  } catch (e) {
    if (IS_REFIT) figma.closePlugin('Ошибка: ' + (e && e.message || e));
    else figma.ui.postMessage({ type: 'error', text: String(e && e.message || e) });
  }
};

figma.on('close', () => clearGhosts());
