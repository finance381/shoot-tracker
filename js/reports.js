import { supabase } from './supabase.js';
import { isAssigned } from './assignees.js';
import { getMember } from './auth.js';
import { STATUS_ORDER, getTypeStatus, getOverallStatus } from './shoot-status.js';

// Some older rows store the value "Editing"; the app writes 'edited' and shows
// it as "Edited". Anything that
// is not one of STATUS_ORDER was being dropped silently: the donut skipped it
// but still counted it in the total, so the segments never added up.
const STATUS_ALIASES = { Editing: 'edited', Edited: 'edited' };
const normStatus = (v) => STATUS_ALIASES[v] ?? v;

// A shoot's stage is the least-advanced of its deliverables, across every
// department — the same rule the Shoots page uses. Deriving it here keeps the
// two pages from disagreeing when the stored status column has gone stale.
function overallStatus(s) {
  return getOverallStatus(s);
}

function normaliseShoot(s) {
  let ts = s.type_statuses;
  if (ts && typeof ts === 'object') {
    ts = Object.fromEntries(Object.entries(ts).map(([k, v]) => [
      k,
      (v && typeof v === 'object')
        ? Object.fromEntries(Object.entries(v).map(([d, st]) => [d, normStatus(st)]))
        : normStatus(v)
    ]));
  }
  const out = { ...s, type_statuses: ts, status: normStatus(s.status) };
  out.status = overallStatus(out);
  return out;
}

const normaliseLog = (l) => ({
  ...l,
  from_status: normStatus(l.from_status),
  to_status: normStatus(l.to_status)
});
const REPORTS_MEMBER_FILTER_EXCLUDE = ['Pratik', 'Pratiksha', 'Harsh', 'Kanishk'];
let renderGen = 0;

// Default to current month
let dateFrom = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10);
let dateTo = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).toISOString().slice(0, 10);
let filterMemberId = 'All';
let showInactiveMembers = false;
let breakdownDeptFilter = '';
let breakdownTypeFilter = '';

const container = () => document.getElementById('page-reports');

function getPreviousPeriod(from, to) {
  const fromDate = new Date(from + 'T00:00:00');
  const toDate = new Date(to + 'T00:00:00');
  const durationMs = toDate - fromDate;
  const prevTo = new Date(fromDate.getTime() - 86400000);
  const prevFrom = new Date(prevTo.getTime() - durationMs);
  return { prevFrom: prevFrom.toISOString().slice(0, 10), prevTo: prevTo.toISOString().slice(0, 10) };
}

// A member can be relevant to a shoot either as the assigned photographer or as
// whoever actually performed a status change on it (e.g. an editor) — reports should
// reflect both, otherwise picking an editor in the filter zeroes out the whole page.
function filterShootsForMember(shoots, logs, memberId) {
  if (memberId === 'All') return shoots;
  const touchedIds = new Set(logs.filter(l => l.member_id === memberId).map(l => l.shoot_id));
  return shoots.filter(s => isAssigned(s, memberId) || touchedIds.has(s.id));
}

function trendBadge(current, previous) {
  if (!previous) return current > 0 ? `<span class="trend-badge trend-up">New</span>` : '';
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return `<span class="trend-badge trend-flat">No change</span>`;
  const cls = pct > 0 ? 'trend-up' : 'trend-down';
  const arrow = pct > 0 ? '↑' : '↓';
  return `<span class="trend-badge ${cls}">${arrow} ${Math.abs(pct)}% vs last period</span>`;
}

export async function render() {
  const myGen = ++renderGen;
  const el = container();
  if (!el) return;

  if (!el.querySelector('.reports-filters')) {
    el.innerHTML = '<div class="page-loader"><div class="skeleton-card short"></div><div class="skeleton-card" style="height:200px"></div><div class="skeleton-card" style="height:300px"></div></div>';
  }

  const [shootsRes, teamRes, logsRes] = await Promise.all([
    supabase.from('shoots').select('*'),
    supabase.from('team_members').select('id, name'),
    supabase.from('audit_log').select('*').order('created_at', { ascending: true })
  ]);

  if (myGen !== renderGen) return;

  const allShoots = (shootsRes.data || []).map(normaliseShoot);
  const team = teamRes.data || [];
  const allLogs = (logsRes.data || []).map(normaliseLog);

  // Filter shoots by date range
  const shoots = allShoots.filter(s => s.date >= dateFrom && s.date <= dateTo);
  const logs = allLogs.filter(l => {
    const shootDate = allShoots.find(s => s.id === l.shoot_id)?.date;
    return shootDate && shootDate >= dateFrom && shootDate <= dateTo;
  });

  // Previous equivalent period, for trend comparison — reuses allShoots, no new fetch
  const { prevFrom, prevTo } = getPreviousPeriod(dateFrom, dateTo);
  const prevShoots = allShoots.filter(s => s.date >= prevFrom && s.date <= prevTo);
  const prevLogs = allLogs.filter(l => {
    const shootDate = allShoots.find(s => s.id === l.shoot_id)?.date;
    return shootDate && shootDate >= prevFrom && shootDate <= prevTo;
  });

  // Quarterly presets
  const year = new Date().getFullYear();
  const quarters = [
    { label: 'Q1', from: `${year}-01-01`, to: `${year}-03-31` },
    { label: 'Q2', from: `${year}-04-01`, to: `${year}-06-30` },
    { label: 'Q3', from: `${year}-07-01`, to: `${year}-09-30` },
    { label: 'Q4', from: `${year}-10-01`, to: `${year}-12-31` },
  ];

  el.innerHTML = `
    <div class="reports-filters">
      <div class="reports-presets-wrap">
        <button type="button" class="preset-scroll-btn preset-scroll-left" id="preset-scroll-left" aria-label="Scroll left">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
        </button>
        <div class="reports-presets" id="reports-presets-scroll">
          <button class="preset-btn" data-preset="this-month">This Month</button>
          <button class="preset-btn" data-preset="last-month">Last Month</button>
          ${quarters.map(q => `<button class="preset-btn" data-from="${q.from}" data-to="${q.to}">${q.label} ${year}</button>`).join('')}
        </div>
        <button type="button" class="preset-scroll-btn preset-scroll-right" id="preset-scroll-right" aria-label="Scroll right">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
        </button>
      </div>
      <div class="reports-date-row">
        <div class="form-group" style="margin-bottom:0;flex:1">
          <label>From</label>
          <input type="date" id="r-from" value="${dateFrom}">
        </div>
        <div class="form-group" style="margin-bottom:0;flex:1">
          <label>To</label>
          <input type="date" id="r-to" value="${dateTo}">
        </div>
      </div>
      <div class="form-group" style="margin-bottom:0">
        <label>Member</label>
        <select id="r-member">
          <option value="All">All Members</option>
          ${team.filter(m => !REPORTS_MEMBER_FILTER_EXCLUDE.includes(m.name)).map(m => `<option value="${m.id}" ${filterMemberId === m.id ? 'selected' : ''}>${m.name}</option>`).join('')}
        </select>
      </div>
    </div>

    ${renderSummaryCards(shoots, prevShoots, logs, prevLogs, filterMemberId)}
    ${renderTypeOverviewGrid(shoots, logs, filterMemberId)}
    ${renderDepartmentBreakdown(shoots, logs, filterMemberId)}
    ${renderMemberTable(shoots, team, logs, filterMemberId)}
    ${renderActivityByPerson(logs, filterMemberId)}
    ${renderTurnaroundSection(allShoots, logs, team, filterMemberId)}
    ${renderBreakdownSection(shoots, allShoots, logs, filterMemberId)}
  `;

  // Date change handlers
  el.querySelector('#r-from').addEventListener('change', (e) => { dateFrom = e.target.value; render(); });
  el.querySelector('#r-to').addEventListener('change', (e) => { dateTo = e.target.value; render(); });
  el.querySelector('#r-member').addEventListener('change', (e) => { filterMemberId = e.target.value; render(); });
  el.querySelector('#show-inactive-btn')?.addEventListener('click', () => { showInactiveMembers = !showInactiveMembers; render(); });
  wireBreakdownControls(shoots, allShoots, logs, filterMemberId);

  // Preset buttons
  el.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.preset === 'this-month') {
        const now = new Date();
        dateFrom = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
        dateTo = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().slice(0, 10);
      } else if (btn.dataset.preset === 'last-month') {
        const now = new Date();
        dateFrom = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 10);
        dateTo = new Date(now.getFullYear(), now.getMonth(), 0).toISOString().slice(0, 10);
      } else {
        dateFrom = btn.dataset.from;
        dateTo = btn.dataset.to;
      }
      render();
    });
  });

  // Preset row scroll arrows — the row already swipe-scrolls, but on mobile there's
  // no visual hint that it does, so add explicit prev/next buttons too.
  const presetsTrack = el.querySelector('#reports-presets-scroll');
  const scrollLeftBtn = el.querySelector('#preset-scroll-left');
  const scrollRightBtn = el.querySelector('#preset-scroll-right');
  const updatePresetArrows = () => {
    scrollLeftBtn.classList.toggle('is-disabled', presetsTrack.scrollLeft <= 4);
    scrollRightBtn.classList.toggle('is-disabled', presetsTrack.scrollLeft + presetsTrack.clientWidth >= presetsTrack.scrollWidth - 4);
  };
  scrollLeftBtn.addEventListener('click', () => presetsTrack.scrollBy({ left: -160, behavior: 'smooth' }));
  scrollRightBtn.addEventListener('click', () => presetsTrack.scrollBy({ left: 160, behavior: 'smooth' }));
  presetsTrack.addEventListener('scroll', updatePresetArrows);
  updatePresetArrows();
}

const PHASE_WEIGHT = { Planned: 0, Shot: 40, edited: 75, Posted: 100 };

function getShootCompletion(s) {
  const types = Object.keys(s.type_statuses || {});
  const statuses = (types.length > 0 ? types.map(t => getTypeStatus(s, t)) : [s.status]).map(normStatus);
  const total = statuses.reduce((sum, st) => sum + (PHASE_WEIGHT[st] || 0), 0);
  return Math.round(total / statuses.length);
}

// Which stages a shoot has actually been through.
//
// Only 3 deliverables sit at "edited" at any moment while 144 are Posted —
// editing is a stage work passes THROUGH, so a snapshot of the current stage
// will always read as almost zero. The history lives in audit_log, which
// records every transition and who made it.
//
// Nothing here is inferred. The stepper lets you jump straight from Shot to
// Posted, so "it is Posted, therefore it was edited" would invent work that
// never happened. A stage counts only if the log says it was set, or a
// deliverable is sitting at it right now.
function buildStageHistory(logs) {
  const byShoot = {};
  (logs || []).forEach(l => {
    const to = normStatus(l.to_status);
    if (!STATUS_ORDER.includes(to) || !l.shoot_id) return;
    (byShoot[l.shoot_id] ||= new Set()).add(to);
  });
  return byShoot;
}

function getReachedCounts(shoots, history = {}) {
  const reached = { Planned: 0, Shot: 0, edited: 0, Posted: 0 };
  shoots.forEach(s => {
    const stages = new Set(history[s.id] || []);
    // Whatever a deliverable sits at now is a stage it has reached, logged or not.
    Object.keys(s.type_statuses || {}).forEach(t => {
      const st = normStatus(getTypeStatus(s, t));
      if (STATUS_ORDER.includes(st)) stages.add(st);
    });
    // Every shoot is created at Planned by both creation paths, so that one is
    // a fact about the record rather than a guess about its history.
    stages.add('Planned');
    if (stages.size === 1) {
      const st = normStatus(s.status);
      if (STATUS_ORDER.includes(st)) stages.add(st);
    }
    stages.forEach(st => reached[st]++);
  });
  return reached;
}

function getStatusCounts(shoots) {
  const counts = { Planned: 0, Shot: 0, edited: 0, Posted: 0, total: 0, avgCompletion: 0, unknown: 0 };
  shoots.forEach(s => {
    const st = normStatus(s.status);
    if (STATUS_ORDER.includes(st)) counts[st]++;
    else counts.unknown++;   // surfaced rather than silently lost
    counts.total++;
  });
  if (counts.total > 0) {
    counts.avgCompletion = Math.round(shoots.reduce((sum, s) => sum + getShootCompletion(s), 0) / counts.total);
  }
  return counts;
}

const ICONS = {
  grid: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
  percent: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="19" y1="5" x2="5" y2="19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/></svg>',
  edit: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4Z"/></svg>',
  check: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>'
};

function renderSummaryCards(shoots, prevShoots, logs, prevLogs, memberId) {
  const filtered = filterShootsForMember(shoots, logs, memberId);
  const prevFiltered = filterShootsForMember(prevShoots, prevLogs, memberId);
  const c = getStatusCounts(filtered);
  const p = getStatusCounts(prevFiltered);
  const cr = getReachedCounts(filtered, buildStageHistory(logs));
  const pr = getReachedCounts(prevFiltered, buildStageHistory(prevLogs));

  const cards = [
    { icon: ICONS.grid,    cls: 'stat-icon-terracotta', value: c.total,           label: 'Total Shoots',    trend: trendBadge(c.total, p.total) },
    { icon: ICONS.percent, cls: 'stat-icon-blue',        value: c.avgCompletion + '%', label: 'Avg Completion', trend: trendBadge(c.avgCompletion, p.avgCompletion) },
    { icon: ICONS.edit,    cls: 'stat-icon-plum',        value: cr.edited,         label: 'Edited',     trend: trendBadge(cr.edited, pr.edited) },
    { icon: ICONS.check,   cls: 'stat-icon-sage',        value: c.Posted || 0,     label: 'Fully Posted',    trend: trendBadge(c.Posted || 0, p.Posted || 0) }
  ];

  return `
    <div class="stats-grid" style="margin-top:16px">
      ${cards.map(cd => `
        <div class="stat-card">
          <div class="stat-icon ${cd.cls}">${cd.icon}</div>
          <div class="stat-body">
            <div class="stat-value">${cd.value}</div>
            <div class="stat-label">${cd.label}</div>
            ${cd.trend}
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

// One donut per deliverable type. The old single donut sliced shoots by their
// overall stage, which is the least-advanced deliverable — so a function whose
// Photo was posted but whose Reel was still Shot showed up only as "Shot" and
// the Photo's progress was invisible. Splitting by type shows the real counts.
const TYPE_OVERVIEW_META = [
  { key: 'Photo',       label: 'Photo',       unit: 'photos' },
  { key: 'Sales Video', label: 'Sales Video', unit: 'videos' },
  { key: 'Reel',        label: 'Reel',        unit: 'reels'  }
];

const OVERVIEW_STATUS_META = [
  { key: 'Posted',  label: 'Posted',  color: 'var(--sage)' },
  { key: 'edited',  label: 'Edited',  color: 'var(--plum)' },
  { key: 'Shot',    label: 'Shot',    color: 'var(--amber)' },
  { key: 'Planned', label: 'Planned', color: 'var(--blue)' }
];

function countByTypeAndStatus(shoots) {
  const per = {};
  TYPE_OVERVIEW_META.forEach(t => {
    per[t.key] = { Planned: 0, Shot: 0, edited: 0, Posted: 0, total: 0 };
  });
  shoots.forEach(s => {
    Object.keys(s.type_statuses || {}).forEach(type => {
      const st = normStatus(getTypeStatus(s, type));
      if (!per[type] || !STATUS_ORDER.includes(st)) return;
      per[type][st]++;
      per[type].total++;
    });
  });
  return per;
}

function renderTypeOverviewGrid(shoots, logs, memberId) {
  const filtered = filterShootsForMember(shoots, logs, memberId);
  const per = countByTypeAndStatus(filtered);
  const r = 42, C = 2 * Math.PI * r;

  const cards = TYPE_OVERVIEW_META.map(t => {
    const c = per[t.key];
    let offset = 0;
    const segments = c.total > 0 ? OVERVIEW_STATUS_META.map(m => {
      const dash = (c[m.key] / c.total) * C;
      const seg = `<circle cx="50" cy="50" r="${r}" fill="none" stroke="${m.color}" stroke-width="13" stroke-dasharray="${dash} ${C - dash}" stroke-dashoffset="${-offset}" transform="rotate(-90 50 50)"/>`;
      offset += dash;
      return seg;
    }).join('') : '';

    return `
      <div class="type-overview-card">
        <p class="section-title" style="margin-bottom:12px">${t.label}</p>
        <div class="type-overview-body">
          <svg class="type-overview-svg" viewBox="0 0 100 100" width="96" height="96">
            <circle cx="50" cy="50" r="${r}" fill="none" stroke="var(--sand)" stroke-width="13"/>
            ${segments}
            <text x="50" y="48" text-anchor="middle" class="dept-pie-value">${c.total}</text>
            <text x="50" y="63" text-anchor="middle" class="donut-center-label">${t.unit}</text>
          </svg>
          <div class="type-overview-legend">
            ${OVERVIEW_STATUS_META.map(m => {
              const n = c[m.key];
              const pct = c.total > 0 ? Math.round((n / c.total) * 100) : 0;
              return `
                <div class="donut-legend-row">
                  <span class="donut-dot" style="background:${m.color}"></span>
                  <span class="donut-legend-label">${m.label}</span>
                  <span class="donut-legend-value">${n} (${pct}%)</span>
                </div>`;
            }).join('')}
          </div>
        </div>
      </div>`;
  }).join('');

  const shootCount = filtered.length;
  const deliverables = TYPE_OVERVIEW_META.reduce((n, t) => n + per[t.key].total, 0);

  return `
    <div class="type-overview-head">
      <p class="section-title" style="margin:0">Deliverable Overview</p>
      <span class="type-overview-sub">${deliverables} deliverables across ${shootCount} shoot${shootCount === 1 ? '' : 's'} — a function with a photo, a reel and a sales video is one shoot, three deliverables</span>
    </div>
    <div class="type-overview-grid">${cards}</div>
  `;
}

const DEPARTMENTS = ['Decor', 'Catering', 'Entertainment', 'Venue'];
const SHOOT_TYPE_META = [
  { key: 'Photo', color: 'var(--sage-ink)' },
  { key: 'Reel', color: 'var(--plum-ink)' },
  { key: 'Sales Video', color: 'var(--blue-ink)' }
];
const SHOOT_TYPES = SHOOT_TYPE_META.map(t => t.key);

function computeDeptTypeCounts(shoots, logs, memberId) {
  const filtered = filterShootsForMember(shoots, logs, memberId);
  const counts = {};
  DEPARTMENTS.forEach(d => { counts[d] = { Photo: 0, Reel: 0, 'Sales Video': 0, total: 0, shootCount: 0 }; });

  filtered.forEach(s => {
    const depts = (s.departments || []).map(raw => DEPARTMENTS.find(d => d.toLowerCase() === String(raw).toLowerCase())).filter(Boolean);
    const ts = s.type_statuses || {};
    const tsKeys = Object.keys(ts);

    if (!tsKeys.length) {
      // Legacy shoot: credit every dept with every CSV type.
      const legacyTypes = (s.type || '').split(',').map(t => t.trim()).filter(Boolean);
      legacyTypes.forEach(t => {
        if (!SHOOT_TYPES.includes(t)) return;
        depts.forEach(d => { counts[d][t]++; counts[d].total++; });
      });
      depts.forEach(d => { counts[d].shootCount++; });
      return;
    }

    const touchedDepts = new Set();
    tsKeys.forEach(t => {
      if (!SHOOT_TYPES.includes(t)) return;
      depts.forEach(d => {
        if (getTypeStatus(s, t, d) === undefined) return;
        counts[d][t]++;
        counts[d].total++;
        touchedDepts.add(d);
      });
    });
    touchedDepts.forEach(d => { counts[d].shootCount++; });
  });

  const columnTotals = { Photo: 0, Reel: 0, 'Sales Video': 0, total: 0, shootCount: 0 };
  DEPARTMENTS.forEach(d => {
    SHOOT_TYPES.forEach(t => { columnTotals[t] += counts[d][t]; });
    columnTotals.total += counts[d].total;
    columnTotals.shootCount += counts[d].shootCount;
  });

  return { counts, columnTotals };
}

function renderDepartmentPieGrid(counts) {
  const r = 42, C = 2 * Math.PI * r;

  return `
    <div class="dept-pie-grid">
      ${DEPARTMENTS.map(d => {
        const c = counts[d];
        let offset = 0;
        const segments = c.total > 0 ? SHOOT_TYPE_META.map(t => {
          const count = c[t.key] || 0;
          if (count === 0) return '';
          const dash = (count / c.total) * C;
          const seg = `<circle cx="50" cy="50" r="${r}" fill="none" stroke="${t.color}" stroke-width="14" stroke-dasharray="${dash} ${C - dash}" stroke-dashoffset="${-offset}" transform="rotate(-90 50 50)"/>`;
          offset += dash;
          return seg;
        }).join('') : '';

        return `
          <div class="dept-pie-card">
            <svg viewBox="0 0 100 100" width="104" height="104" class="dept-pie-svg">
              <circle cx="50" cy="50" r="${r}" fill="none" stroke="var(--sand)" stroke-width="14"/>
              ${segments}
              <text x="50" y="48" text-anchor="middle" class="dept-pie-value">${c.shootCount}</text>
              <text x="50" y="63" text-anchor="middle" class="donut-center-label">shoots</text>
            </svg>
            <p class="dept-pie-name">${d}</p>
            <p class="dept-pie-sub">${c.total} deliverable${c.total === 1 ? '' : 's'}</p>
            <div class="dept-pie-legend">
              ${SHOOT_TYPE_META.map(t => `
                <div class="dept-pie-legend-row">
                  <span class="donut-dot" style="background:${t.color}"></span>
                  <span class="dept-pie-legend-label">${t.key}</span>
                  <span class="dept-pie-legend-value">${c[t.key]}</span>
                </div>
              `).join('')}
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function renderDepartmentBreakdown(shoots, logs, memberId) {
  const { counts } = computeDeptTypeCounts(shoots, logs, memberId);
  return `
    <p class="section-title" style="margin-top:20px">By Department</p>
    ${renderDepartmentPieGrid(counts)}
  `;
}

function renderMemberTable(shoots, team, logs, memberId) {
  const members = memberId === 'All' ? team : team.filter(m => m.id === memberId);
  const history = buildStageHistory(logs);

  const memberRows = members.map(m => {
    const memberShoots = filterShootsForMember(shoots, logs, m.id);
    const counts = getStatusCounts(memberShoots);
    const reached = getReachedCounts(memberShoots, history);

    // Turnaround: average days from shoot date to Posted (using audit_log)
    const postedLogs = logs.filter(l =>
      l.to_status === 'Posted' &&
      memberShoots.some(s => s.id === l.shoot_id)
    );
    let avgTurnaround = '—';
    if (postedLogs.length > 0) {
      const days = postedLogs.map(l => {
        const shoot = memberShoots.find(s => s.id === l.shoot_id);
        if (!shoot) return null;
        const shootDate = new Date(shoot.date + 'T00:00:00');
        const postedDate = new Date(l.created_at);
        return (postedDate - shootDate) / (1000 * 60 * 60 * 24);
      }).filter(d => d !== null && d >= 0);

      if (days.length > 0) {
        const avg = days.reduce((a, b) => a + b, 0) / days.length;
        avgTurnaround = avg < 1 ? '<1 day' : `${Math.round(avg)}d`;
      }
    }

    const completionRate = counts.total > 0
      ? Math.round(memberShoots.reduce((sum, s) => sum + getShootCompletion(s), 0) / counts.total) + '%'
      : '—';

    const html = `
      <tr>
        <td class="report-name-cell">${m.name}</td>
        <td>${counts.total}</td>
        <td>${reached.Shot}</td>
        <td>${reached.edited}</td>
        <td>${reached.Posted}</td>
        <td>${completionRate}</td>
        <td>${avgTurnaround}</td>
      </tr>
    `;
    return { total: counts.total, html };
  });

  const active = memberRows.filter(r => r.total > 0);
  const inactive = memberRows.filter(r => r.total === 0);
  const rows = active.map(r => r.html).concat(showInactiveMembers ? inactive.map(r => r.html) : []);

  // Totals row
  const allFiltered = filterShootsForMember(shoots, logs, memberId);
  // Must be the same measure as the member rows above, otherwise the footer
  // reports current-stage counts under history-based column headings.
  const totals = getReachedCounts(allFiltered, history);
  totals.total = allFiltered.length;

  return `
    <p class="section-title" style="margin-top:20px">Member Breakdown</p>
    <p class="section-subtitle">Which stages each member's shoots have actually been through, taken from the status-change log — a shoot counts under Edited only if something on it really was marked Edited</p>
    <div class="report-table-wrap">
      <table class="report-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Total</th>
            <th>Shot</th>
            <th>Edited</th>
            <th>Posted</th>
            <th>Done %</th>
            <th>Avg TAT</th>
          </tr>
        </thead>
        <tbody>
          ${rows.join('')}
        </tbody>
        ${members.length > 1 ? `
          <tfoot>
            <tr>
              <td><strong>Total</strong></td>
              <td><strong>${totals.total}</strong></td>
              <td><strong>${totals.Shot || 0}</strong></td>
              <td><strong>${totals.edited || 0}</strong></td>
              <td><strong>${totals.Posted || 0}</strong></td>
              <td><strong>${totals.total > 0 ? Math.round((totals.Posted / totals.total) * 100) + '%' : '—'}</strong></td>
              <td>—</td>
            </tr>
          </tfoot>
        ` : ''}
      </table>
    </div>
    ${inactive.length > 0 ? `<button class="show-inactive-btn" id="show-inactive-btn">${showInactiveMembers ? 'Hide' : 'Show'} ${inactive.length} inactive member${inactive.length === 1 ? '' : 's'}</button>` : ''}
  `;
}

function renderActivityByPerson(logs, memberId) {
  const relevantLogs = memberId === 'All' ? logs : logs.filter(l => l.member_id === memberId);

  const byMember = {};
  relevantLogs.forEach(l => {
    const key = l.member_id || l.member_name;
    if (!key) return;
    if (!byMember[key]) byMember[key] = { name: l.member_name, Shot: 0, edited: 0, Posted: 0, shootIds: new Set() };
    if (byMember[key][l.to_status] !== undefined) byMember[key][l.to_status]++;
    if (l.shoot_id) byMember[key].shootIds.add(l.shoot_id);
  });

  const rows = Object.values(byMember)
    .map(r => ({ ...r, total: r.shootIds.size }))
    .sort((a, b) => (b.Shot + b.edited + b.Posted) - (a.Shot + a.edited + a.Posted));

  return `
    <p class="section-title" style="margin-top:20px">Activity by Person</p>
    <p class="section-subtitle">Who actually made the change — counts every status update this person performed, including on shoots assigned to someone else, and across every type in a multi-type shoot</p>
    ${rows.length === 0
      ? '<div class="empty-state" style="padding:20px 0"><div class="emoji">🎬</div>No status changes in this period</div>'
      : `
        <div class="report-table-wrap">
          <table class="report-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Shoots Updated</th>
                <th>Marked Shot</th>
                <th>Marked Edited</th>
                <th>Marked Posted</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map(r => `
                <tr>
                  <td class="report-name-cell">${r.name}</td>
                  <td>${r.total}</td>
                  <td>${r.Shot}</td>
                  <td>${r.edited}</td>
                  <td>${r.Posted}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
  `;
}

function renderTurnaroundSection(allShoots, logs, team, memberId) {
  // Phase transitions turnaround
  const transitions = [
    { from: 'Planned', to: 'Shot', label: 'Planned → Shot' },
    { from: 'Shot', to: 'edited', label: 'Shot → Edited' },
    { from: 'edited', to: 'Posted', label: 'Edited → Posted' },
  ];

  const filteredShoots = filterShootsForMember(allShoots, logs, memberId);
  const shootIds = new Set(filteredShoots.filter(s => s.date >= dateFrom && s.date <= dateTo).map(s => s.id));
  const relevantLogs = logs.filter(l => shootIds.has(l.shoot_id));

  const fmtDays = (d) => d < 1 ? '<1d' : `${Math.round(d)}d`;

  const data = transitions.map(t => {
    // Find pairs: for each shoot, find the log entry for this transition
    const transLogs = relevantLogs.filter(l => l.from_status === t.from && l.to_status === t.to);
    if (transLogs.length === 0) return { label: t.label, avg: null, fastest: null, count: 0 };

    // For each transition, find the previous status log to calculate duration
    const durations = [];
    transLogs.forEach(log => {
      // Find when it entered the 'from' status
      const shoot = filteredShoots.find(s => s.id === log.shoot_id);
      if (!shoot) return;

      let enteredFrom;
      if (t.from === 'Planned') {
        // Entered "Planned" at shoot creation
        enteredFrom = new Date(shoot.date + 'T00:00:00');
      } else {
        // Find the log where it transitioned TO the from-status
        const prevLog = relevantLogs.find(l =>
          l.shoot_id === log.shoot_id &&
          l.to_status === t.from &&
          l.type_name === log.type_name &&
          new Date(l.created_at) < new Date(log.created_at)
        );
        if (prevLog) enteredFrom = new Date(prevLog.created_at);
        else enteredFrom = new Date(shoot.date + 'T00:00:00');
      }

      const exitedAt = new Date(log.created_at);
      const days = (exitedAt - enteredFrom) / (1000 * 60 * 60 * 24);
      if (days >= 0) durations.push(days);
    });

    if (durations.length === 0) return { label: t.label, avg: null, fastest: null, count: transLogs.length };

    const avg = durations.reduce((a, b) => a + b, 0) / durations.length;
    const fastest = Math.min(...durations);
    return { label: t.label, avg, fastest, count: transLogs.length };
  });

  const maxAvg = Math.max(0.001, ...data.map(d => d.avg || 0));

  const rows = data.map(d => `
    <tr>
      <td>${d.label}</td>
      <td>
        <div class="tat-cell">
          <span>${d.avg != null ? fmtDays(d.avg) : '—'}</span>
          <div class="tat-bar-track"><div class="tat-bar-fill" style="width:${d.avg != null ? (d.avg / maxAvg) * 100 : 0}%"></div></div>
        </div>
      </td>
      <td>${d.fastest != null ? fmtDays(d.fastest) : '—'}</td>
      <td>${d.count}</td>
    </tr>
  `);

  return `
    <p class="section-title" style="margin-top:24px">Turnaround Times</p>
    <div class="report-table-wrap">
      <table class="report-table">
        <thead>
          <tr>
            <th>Phase</th>
            <th>Avg</th>
            <th>Fastest</th>
            <th>Count</th>
          </tr>
        </thead>
        <tbody>${rows.join('')}</tbody>
      </table>
    </div>
  `;
}

// ========== SHOOT BREAKDOWN (department × type matrix) ==========

const BREAKDOWN_STATUSES = ['Planned', 'Shot', 'edited', 'Posted'];
const BREAKDOWN_STATUS_META = [
  { key: 'Planned', label: 'Planned', color: 'var(--blue-ink)' },
  { key: 'Shot', label: 'Shot', color: 'var(--amber-ink)' },
  { key: 'edited', label: 'Edited', color: 'var(--plum-ink)' },
  { key: 'Posted', label: 'Posted', color: 'var(--sage-ink)' }
];
const NO_DEPT_LABEL = '(No dept)';

function emptyBreakdownCounts() {
  return { Planned: 0, Shot: 0, edited: 0, Posted: 0, total: 0 };
}

// Discover the full set of department/type values from the whole dataset (not just the
// current filtered slice) so the local dropdowns stay stable as the date/member filters change.
function getBreakdownOptions(allShoots) {
  const deptSet = new Set();
  const typeSet = new Set();
  allShoots.forEach(s => {
    const depts = Array.isArray(s.departments) && s.departments.length ? s.departments : [NO_DEPT_LABEL];
    depts.forEach(d => deptSet.add(d));
    (s.type || '').split(',').map(t => t.trim()).filter(Boolean).forEach(t => typeSet.add(t));
  });
  return { depts: Array.from(deptSet).sort(), types: Array.from(typeSet).sort() };
}

function computeBreakdownMatrix(filteredShoots) {
  const matrix = {};
  const columnTotals = {};
  const grandTotals = emptyBreakdownCounts();
  // Cells count deliverables, so track the functions separately: one shoot with
  // a photo, a reel and a sales video is one shoot, not three.
  const shootIds = new Set();

  filteredShoots.forEach(s => {
    const depts = Array.isArray(s.departments) && s.departments.length ? s.departments : [NO_DEPT_LABEL];
    const noDept = depts.length === 1 && depts[0] === NO_DEPT_LABEL;
    const tsKeys = Object.keys(s.type_statuses || {});
    // Legacy shoots with no type_statuses fall back to the type CSV and default to Planned;
    // otherwise only cells that genuinely exist on the shoot are counted.
    const legacy = !tsKeys.length;
    const types = legacy ? (s.type || '').split(',').map(t => t.trim()).filter(Boolean) : tsKeys;
    types.forEach(t => {
      depts.forEach(d => {
        let status = noDept ? getTypeStatus(s, t) : getTypeStatus(s, t, d);
        if (status === undefined) {
          if (!legacy) return; // (t, d) does not apply to this shoot
          status = 'Planned';
        }
        if (!BREAKDOWN_STATUSES.includes(status)) return;
        if (!matrix[d]) matrix[d] = {};
        if (!matrix[d][t]) matrix[d][t] = emptyBreakdownCounts();
        matrix[d][t][status]++;
        matrix[d][t].total++;

        if (!columnTotals[t]) columnTotals[t] = emptyBreakdownCounts();
        columnTotals[t][status]++;
        columnTotals[t].total++;

        grandTotals[status]++;
        grandTotals.total++;
      });
      shootIds.add(s.id);
    });
  });

  grandTotals.shootCount = shootIds.size;
  return { matrix, columnTotals, grandTotals };
}

function renderBreakdownBar(cell, dept, type) {
  const c = cell || emptyBreakdownCounts();
  if (c.total === 0) {
    return `<div class="breakdown-bar-wrap"><div class="breakdown-bar breakdown-bar-empty"></div><span class="breakdown-bar-count breakdown-bar-count-zero">0</span></div>`;
  }
  const segs = BREAKDOWN_STATUS_META.map(m => c[m.key] > 0
    ? `<div class="breakdown-bar-seg" style="width:${(c[m.key] / c.total) * 100}%;background:${m.color}"></div>`
    : ''
  ).join('');
  const tooltip = `${type} · ${dept} · ${c.total} slots — ${c.Planned} Planned, ${c.Shot} Shot, ${c.edited} Edited, ${c.Posted} Posted`;
  return `<div class="breakdown-bar-wrap" title="${tooltip}"><div class="breakdown-bar">${segs}</div><span class="breakdown-bar-count">${c.total}</span></div>`;
}

function renderBreakdownHeader(grandTotals) {
  return `
    <div class="breakdown-header-row">
      <p class="section-title" style="margin:0">Shoot Breakdown</p>
      <span class="breakdown-totals-line"><strong>${grandTotals.shootCount ?? 0} shoot${grandTotals.shootCount === 1 ? '' : 's'}</strong> · ${grandTotals.total} deliverables · ${grandTotals.Planned} Planned · ${grandTotals.Shot} Shot · ${grandTotals.edited} Edited · ${grandTotals.Posted} Posted</span>
    </div>
  `;
}

function renderBreakdownControls(allDepts, allTypes) {
  return `
    <div class="breakdown-controls-row">
      <select id="breakdown-dept-select" class="filter-select">
        <option value="">All Departments</option>
        ${allDepts.map(d => `<option value="${d}" ${breakdownDeptFilter === d ? 'selected' : ''}>${d}</option>`).join('')}
      </select>
      <select id="breakdown-type-select" class="filter-select">
        <option value="">All Types</option>
        ${allTypes.map(t => `<option value="${t}" ${breakdownTypeFilter === t ? 'selected' : ''}>${t}</option>`).join('')}
      </select>
      <div class="breakdown-legend">
        ${BREAKDOWN_STATUS_META.map(m => `<span class="breakdown-legend-item"><span class="donut-dot" style="background:${m.color}"></span>${m.label}</span>`).join('')}
      </div>
    </div>
  `;
}

function renderBreakdownMatrixTable(rowDepts, colTypes, matrix, columnTotals, grandTotals) {
  return `
    <div class="breakdown-matrix-wrap">
      <table class="breakdown-matrix-table">
        <thead>
          <tr>
            <th></th>
            ${colTypes.map(t => `<th>${t}</th>`).join('')}
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          ${rowDepts.map(d => {
            const rowTotal = colTypes.reduce((sum, t) => sum + ((matrix[d] && matrix[d][t]?.total) || 0), 0);
            return `
              <tr>
                <td class="breakdown-dept-name">${d}</td>
                ${colTypes.map(t => `<td>${renderBreakdownBar(matrix[d] && matrix[d][t], d, t)}</td>`).join('')}
                <td class="breakdown-row-total">${rowTotal}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
        <tfoot>
          <tr>
            <td>Column total</td>
            ${colTypes.map(t => `<td>${(columnTotals[t] && columnTotals[t].total) || 0}</td>`).join('')}
            <td>${grandTotals.total}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  `;
}

function renderBreakdownStackedList(rowDepts, colTypes, matrix) {
  return `
    <div class="breakdown-stacked">
      ${rowDepts.map(d => {
        const rowTotal = colTypes.reduce((sum, t) => sum + ((matrix[d] && matrix[d][t]?.total) || 0), 0);
        return `
          <div class="breakdown-stacked-dept">
            <p class="breakdown-stacked-dept-name">${d} <span>(${rowTotal} slot${rowTotal === 1 ? '' : 's'})</span></p>
            ${colTypes.map(t => `
              <div class="breakdown-stacked-row">
                <span class="breakdown-stacked-type-label">${t}</span>
                ${renderBreakdownBar(matrix[d] && matrix[d][t], d, t)}
              </div>
            `).join('')}
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function renderBreakdownInner(filteredShoots, allShoots) {
  const { depts: allDepts, types: allTypes } = getBreakdownOptions(allShoots);
  const { matrix, columnTotals, grandTotals } = computeBreakdownMatrix(filteredShoots);

  if (filteredShoots.length === 0) {
    return `
      <div class="breakdown-card">
        ${renderBreakdownHeader(grandTotals)}
        ${renderBreakdownControls(allDepts, allTypes)}
        <div class="empty-state" style="padding:30px 0"><div class="emoji">📊</div>No shoots in the selected filters.</div>
      </div>
    `;
  }

  // "(No dept)" only earns a row when something is actually in it — an empty
  // placeholder row is just noise. Shoots without a department are still
  // counted in the totals, so nothing goes missing.
  const rowDepts = (breakdownDeptFilter ? [breakdownDeptFilter] : allDepts)
    .filter(d => d !== NO_DEPT_LABEL || (matrix[d] && Object.values(matrix[d]).some(c => c.total > 0)));
  const colTypes = breakdownTypeFilter ? [breakdownTypeFilter] : allTypes;

  return `
    <div class="breakdown-card">
      ${renderBreakdownHeader(grandTotals)}
      ${renderBreakdownControls(allDepts, allTypes)}
      ${renderBreakdownMatrixTable(rowDepts, colTypes, matrix, columnTotals, grandTotals)}
      ${renderBreakdownStackedList(rowDepts, colTypes, matrix)}
    </div>
  `;
}

function renderBreakdownSection(shoots, allShoots, logs, memberId) {
  const filtered = filterShootsForMember(shoots, logs, memberId);
  return `<div id="reports-breakdown">${renderBreakdownInner(filtered, allShoots)}</div>`;
}

function updateBreakdown(shoots, allShoots, logs, memberId) {
  const wrap = document.getElementById('reports-breakdown');
  if (!wrap) return;
  const filtered = filterShootsForMember(shoots, logs, memberId);
  wrap.innerHTML = renderBreakdownInner(filtered, allShoots);
  wireBreakdownControls(shoots, allShoots, logs, memberId);
}

function wireBreakdownControls(shoots, allShoots, logs, memberId) {
  const wrap = document.getElementById('reports-breakdown');
  if (!wrap) return;
  wrap.querySelector('#breakdown-dept-select')?.addEventListener('change', (e) => {
    breakdownDeptFilter = e.target.value;
    updateBreakdown(shoots, allShoots, logs, memberId);
  });
  wrap.querySelector('#breakdown-type-select')?.addEventListener('change', (e) => {
    breakdownTypeFilter = e.target.value;
    updateBreakdown(shoots, allShoots, logs, memberId);
  });
}
