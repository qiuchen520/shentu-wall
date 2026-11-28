'use strict';

/* 神图君作品集 · 前端 */

const $ = (s) => document.querySelector(s);
const grid = $('#grid');
const emptyBox = $('#empty');
const authorsBox = $('#authors');
const typesBox = $('#types');
const sentinel = $('#sentinel');

const state = {
  aid: '',
  type: '',
  page: 1,
  limit: 60,
  loading: false,
  done: false,
  total: 0
};

/* ---------------- 懒加载观察器 ---------------- */

const io = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const el = e.target;
    const src = el.getAttribute('data-src');
    if (!src) continue;
    if (el.tagName === 'IMG') {
      el.src = src;
      el.onload = () => el.removeAttribute('data-src');
    }
    io.unobserve(el);
  }
}, { rootMargin: '400px' });

/* ---------------- 工具 ---------------- */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtDate(d) {
  if (!d) return '';
  return String(d).slice(5);          // 2026-03-04 -> 03-04
}

async function getJson(url) {
  const r = await fetch(url, { headers: { 'Accept': 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

/* ---------------- 统计 ---------------- */

async function loadStats() {
  try {
    const s = await getJson('/api/stats');
    $('#stats').textContent = `${s.items} 件 · ${s.authors} 位作者`;
  } catch (e) {
    $('#stats').textContent = '';
  }
}

/* ---------------- 作者筛选 ---------------- */

async function loadAuthors() {
  let data;
  try {
    data = await getJson('/api/authors');
  } catch (e) {
    return;
  }
  const list = data.authors || [];
  if (!list.length) {
    authorsBox.hidden = true;
    return;
  }
  const all = document.createElement('button');
  all.className = 'chip on';
  all.dataset.aid = '';
  all.innerHTML = '全部<span class="n">' + state.total + '</span>';
  authorsBox.appendChild(all);

  for (const a of list) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.dataset.aid = a.aid;
    b.innerHTML = esc(a.name || a.aid) + '<span class="n">' + a.count + '</span>';
    authorsBox.appendChild(b);
  }

  authorsBox.onclick = (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    for (const c of authorsBox.children) c.classList.remove('on');
    btn.classList.add('on');
    state.aid = btn.dataset.aid || '';
    reset();
  };
}

typesBox.onclick = (e) => {
  const btn = e.target.closest('.chip');
  if (!btn) return;
  for (const c of typesBox.children) c.classList.remove('on');
  btn.classList.add('on');
  state.type = btn.dataset.type || '';
  reset();
};

/* ---------------- 列表 ---------------- */

function reset() {
  state.page = 1;
  state.done = false;
  grid.innerHTML = '';
  emptyBox.hidden = true;
  loadPage();
}

async function loadPage() {
  if (state.loading || state.done) return;
  state.loading = true;
  showLoading(true);

  const qs = new URLSearchParams({
    page: state.page, limit: state.limit,
    author: state.aid, type: state.type
  });

  try {
    const data = await getJson('/api/list?' + qs);
    state.total = data.total;
    render(data.items);
    if (grid.children.length >= data.total || !data.items.length) {
      state.done = true;
    } else {
      state.page++;
    }
    emptyBox.hidden = data.total !== 0;
  } catch (e) {
    console.error(e);
    state.done = true;
  } finally {
    state.loading = false;
    showLoading(false);
  }
}

let loadingEl = null;

function showLoading(on) {
  if (on) {
    if (!loadingEl) {
      loadingEl = document.createElement('div');
      loadingEl.className = 'loading';
      loadingEl.textContent = '加载中…';
      document.body.appendChild(loadingEl);
    }
  } else if (loadingEl) {
    loadingEl.remove();
    loadingEl = null;
  }
}

function render(items) {
  const frag = document.createDocumentFragment();

  for (const it of items) {
    const card = document.createElement('div');
    card.className = 'card';
    card.dataset.id = it.id;

    if (it.thumbUrl) {
      const img = document.createElement('img');
      img.setAttribute('data-src', it.thumbUrl);
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => {
        img.remove();
        card.insertBefore(makePlaceholder(), card.firstChild);
      };
      io.observe(img);
      card.appendChild(img);
    } else {
      card.appendChild(makePlaceholder());
    }

    const badge = document.createElement('span');
    badge.className = 'badge' + (it.type === 'video' ? ' video' : '');
    badge.textContent = it.type === 'video' ? '视频' : '图片';
    card.appendChild(badge);

    if (it.date) {
      const d = document.createElement('span');
      d.className = 'date';
      d.textContent = fmtDate(it.date);
      card.appendChild(d);
    }

    frag.appendChild(card);
  }

  grid.appendChild(frag);
}

function makePlaceholder() {
  const p = document.createElement('div');
  p.className = 'ph';
  return p;
}

/* ---------------- 无限滚动 ---------------- */

const pageIo = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (e.isIntersecting) loadPage();
  }
}, { rootMargin: '600px' });

pageIo.observe(sentinel);

/* ---------------- 查看器 ---------------- */

const viewer = $('#viewer');
const viewerMedia = $('#viewerMedia');

grid.onclick = async (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  openItem(card.dataset.id);
};

async function openItem(id) {
  // 从列表里找
  let item = null;
  try {
    const qs = new URLSearchParams({ page: 1, limit: 1000, author: state.aid, type: state.type });
    const data = await getJson('/api/list?' + qs);
    item = (data.items || []).find((x) => x.id === id);
  } catch (err) { }

  if (!item) return;

  viewerMedia.innerHTML = '';
  if (item.type === 'video') {
    const v = document.createElement('video');
    v.src = item.url;
    v.controls = true;
    v.autoplay = true;
    v.playsInline = true;
    v.setAttribute('webkit-playsinline', '');
    viewerMedia.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = item.url;
    img.alt = '';
    viewerMedia.appendChild(img);
  }

  $('#viewerTitle').textContent = item.title || ('作品 ' + item.id);
  $('#viewerMeta').textContent = [item.author || '', item.date || '', item.type === 'video' ? '视频' : '图片']
    .filter(Boolean).join(' · ');
  $('#viewerDl').href = '/d/' + encodeURIComponent(item.id);
  $('#viewerOpen').href = item.url;

  viewer.hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeViewer() {
  viewer.hidden = true;
  viewerMedia.innerHTML = '';
  document.body.style.overflow = '';
}

viewer.onclick = (e) => {
  if (e.target.hasAttribute('data-close')) closeViewer();
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !viewer.hidden) closeViewer();
});

/* ---------------- 启动 ---------------- */

(async function boot() {
  await loadStats();
  await loadAuthors();
  reset();
})();
