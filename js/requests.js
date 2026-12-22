import { supabase } from './supabase.js';
import { assigneeLabel } from './assignees.js';
import { getMember, isAdmin } from './auth.js';
import { getDeptStatuses } from './shoot-status.js';

// filterSearch is user-typed and goes back into an attribute, so escape it.
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

const STATUS_ORDER = ['Planned', 'Shot', 'edited', 'Posted'];
let renderGen = 0;
let filterTab = 'pending';
let filterSearch = '';
let filterDepts = [];
let filterVenues = [];
let filterDateFrom = '';
let filterDateTo = '';
let deptDropdownOpen = false;
let venueDropdownOpen = false;
let outsideClickBound = false;

const container = () => document.getElementById('page-requests');

// Accepting a request sets deliverable statuses, so those changes belong in the
// same log the Shoots stepper writes to — otherwise Reports cannot tell that a
// stage was ever reached.
// oldShoot is the pre-merge shoot (for normalizing legacy flat type_statuses
// against its departments) or null for a brand-new shoot.
async function logStatusChanges(shootId, oldShoot, newTS, me) {
  const rows = [];
  Object.keys(newTS || {}).forEach(t => {
    const oldDeptStatuses = oldShoot ? getDeptStatuses(oldShoot, t) : {};
    const newDeptStatuses = newTS[t] || {};
    Object.keys(newDeptStatuses).forEach(d => {
      if (oldDeptStatuses[d] !== newDeptStatuses[d]) {
        rows.push({
          shoot_id: shootId,
          member_id: me?.id,
          member_name: me?.name || 'Unknown',
          type_name: t,
          department: d,
          from_status: oldDeptStatuses[d] || null,
          to_status: newDeptStatuses[d]
        });
      }
    });
  });
  if (!rows.length) return [];
  const { data, error } = await supabase.from('audit_log').insert(rows).select('id');
  if (error) {
    console.error('logStatusChanges insert failed:', error);
    return [];
  }
  return (data || []).map(r => r.id);
}

function resetReqFilters() {
  filterSearch = '';
  filterDepts = [];
  filterVenues = [];
  filterDateFrom = '';
  filterDateTo = '';
}

function multiSelectLabel(values, singularAll) {
  if (values.length === 0) return singularAll;
  if (values.length === 1) return values[0];
  return `${values.length} selected`;
}

const REQ_DEPARTMENTS = ['Decor', 'Catering', 'Entertainment', 'Venue'];

function getReqFilterOptions(requests) {
  const extraDepts = new Set();
  const venueSet = new Set();
  requests.forEach(r => {
    (r.department || '').split(',').map(d => d.trim()).filter(Boolean).forEach(d => {
      if (!REQ_DEPARTMENTS.includes(d)) extraDepts.add(d);
    });
    if (r.location) venueSet.add(r.location.trim());
  });
  return { depts: [...REQ_DEPARTMENTS, ...Array.from(extraDepts).sort()], venues: Array.from(venueSet).sort() };
}

function applyReqFilters(list) {
  return list.filter(r => {
    if (filterDepts.length > 0) {
      const rDepts = (r.department || '').split(',').map(d => d.trim());
      if (!filterDepts.some(d => rDepts.includes(d))) return false;
    }
    if (filterVenues.length > 0) {
      if (!filterVenues.includes((r.location || '').trim())) return false;
    }
    if (filterDateFrom && r.date < filterDateFrom) return false;
    if (filterDateTo && r.date > filterDateTo) return false;
    if (filterSearch) {
      const q = filterSearch.toLowerCase();
      const haystack = [r.requested_by, r.function_name, r.location, r.notes, r.shoot_type, r.department].filter(Boolean).join(' ').toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

function bindReqOutsideClick() {
  if (outsideClickBound) return;
  outsideClickBound = true;
  document.addEventListener('click', (e) => {
    let changed = false;
    if (deptDropdownOpen && !e.target.closest('.req-dept-multiselect')) { deptDropdownOpen = false; changed = true; }
    if (venueDropdownOpen && !e.target.closest('.req-venue-multiselect')) { venueDropdownOpen = false; changed = true; }
    if (changed) render();
  });
}

export async function render() {
  const myGen = ++renderGen;
  const el = container();
  if (!el) return;

  if (!el.querySelector('.requests-tabs')) {
    el.innerHTML = '<div class="page-loader"><div class="skeleton-card short"></div><div class="skeleton-card"></div><div class="skeleton-card"></div></div>';
  }

  const [reqRes, teamRes] = await Promise.all([
    supabase.from('shoot_requests').select('*').order('created_at', { ascending: false }),
    supabase.from('team_members').select('id, name')
  ]);

  if (myGen !== renderGen && el.querySelector('.requests-tabs')) return;

  const requests = reqRes.data || [];
  const team = teamRes.data || [];

  const pending = requests.filter(r => r.status === 'pending');
  const accepted = requests.filter(r => r.status === 'accepted');
  const rejected = requests.filter(r => r.status === 'rejected');

  const counts = { pending: pending.length, accepted: accepted.length, rejected: rejected.length };
  const byTab = filterTab === 'all' ? requests : filterTab === 'pending' ? pending : filterTab === 'accepted' ? accepted : rejected;
  const filtered = applyReqFilters(byTab);

  const { depts: deptOptions, venues: venueOptions } = getReqFilterOptions(requests);
  const activeFilterCount = [
    filterSearch, filterDepts.length > 0, filterVenues.length > 0, filterDateFrom || filterDateTo
  ].filter(Boolean).length;

  const requestFormURL = window.location.origin + window.location.pathname.replace(/\/[^/]*$/, '/') + 'request.html';

  el.innerHTML = `
    <div class="req-share-bar">
      <span class="req-share-label">Share request form</span>
      <button class="req-copy-btn" id="copy-req-link">📋 Copy Link</button>
    </div>
    <div class="shoots-filter-row">
      <div class="search-bar-wrap">
        <svg class="search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        <input type="text" id="req-search" class="shoot-search" placeholder="Search function, requester, venue…" value="${esc(filterSearch)}">
      </div>
      <div class="venue-multiselect req-dept-multiselect">
        <button type="button" id="req-dept-btn" class="filter-select venue-select-btn">
          <span class="venue-select-label">${multiSelectLabel(filterDepts, 'All Departments')}</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        ${deptDropdownOpen ? `
          <div class="venue-dropdown-panel">
            ${deptOptions.map(d => `
              <label class="venue-option">
                <input type="checkbox" value="${d}" ${filterDepts.includes(d) ? 'checked' : ''}>
                <span>${d}</span>
              </label>
            `).join('') || '<div style="padding:8px;font-size:12px;color:var(--stone)">No departments yet</div>'}
            ${filterDepts.length > 0 ? '<button type="button" class="venue-clear-btn" id="req-dept-clear-btn">Clear selection</button>' : ''}
          </div>
        ` : ''}
      </div>
      <div class="venue-multiselect req-venue-multiselect">
        <button type="button" id="req-venue-btn" class="filter-select venue-select-btn">
          <span class="venue-select-label">${multiSelectLabel(filterVenues, 'All Venues')}</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        ${venueDropdownOpen ? `
          <div class="venue-dropdown-panel">
            ${venueOptions.map(v => `
              <label class="venue-option">
                <input type="checkbox" value="${v}" ${filterVenues.includes(v) ? 'checked' : ''}>
                <span>${v}</span>
              </label>
            `).join('') || '<div style="padding:8px;font-size:12px;color:var(--stone)">No venues yet</div>'}
            ${filterVenues.length > 0 ? '<button type="button" class="venue-clear-btn" id="req-venue-clear-btn">Clear selection</button>' : ''}
          </div>
        ` : ''}
      </div>
      <div class="filter-date-field">
        <label>From</label>
        <input type="date" id="req-date-from" class="filter-date" value="${filterDateFrom}">
      </div>
      <div class="filter-date-field">
        <label>To</label>
        <input type="date" id="req-date-to" class="filter-date" value="${filterDateTo}">
      </div>
      <button type="button" id="req-clear-filters" class="filter-funnel-btn ${activeFilterCount > 0 ? 'has-active' : ''}" title="${activeFilterCount > 0 ? `Clear ${activeFilterCount} filter${activeFilterCount === 1 ? '' : 's'}` : 'Filters'}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>
        ${activeFilterCount > 0 ? `<span class="filter-funnel-badge">${activeFilterCount}</span>` : ''}
      </button>
    </div>
    <div class="requests-tabs">
      <button class="req-tab ${filterTab === 'all' ? 'active' : ''}" data-tab="all">All</button>
      <button class="req-tab ${filterTab === 'pending' ? 'active' : ''}" data-tab="pending">
        Pending ${counts.pending > 0 ? `<span class="req-badge">${counts.pending}</span>` : ''}
      </button>
      <button class="req-tab ${filterTab === 'accepted' ? 'active' : ''}" data-tab="accepted">Accepted</button>
      <button class="req-tab ${filterTab === 'rejected' ? 'active' : ''}" data-tab="rejected">Rejected</button>
    </div>

    ${filtered.length === 0
      ? `<div class="empty-state"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><div style="font-weight:700;color:var(--text)">No ${filterTab === 'all' ? '' : filterTab + ' '}requests found</div><div style="font-size:13px;margin-top:4px">New requests will show up here</div></div>`
      : filtered.map(r => renderRequestCard(r, team)).join('')
    }
  `;

  el.querySelector('#req-search').addEventListener('input', (e) => {
    clearTimeout(el._searchTimeout);
    el._searchTimeout = setTimeout(() => { filterSearch = e.target.value.trim(); render(); }, 300);
  });
  el.querySelector('#req-dept-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    deptDropdownOpen = !deptDropdownOpen;
    render();
  });
  el.querySelector('#req-venue-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    venueDropdownOpen = !venueDropdownOpen;
    render();
  });
  el.querySelectorAll('.req-dept-multiselect .venue-option input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const val = e.target.value;
      filterDepts = e.target.checked ? [...filterDepts, val] : filterDepts.filter(d => d !== val);
      render();
    });
  });
  el.querySelectorAll('.req-venue-multiselect .venue-option input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const val = e.target.value;
      filterVenues = e.target.checked ? [...filterVenues, val] : filterVenues.filter(v => v !== val);
      render();
    });
  });
  el.querySelector('#req-dept-clear-btn')?.addEventListener('click', (e) => { e.stopPropagation(); filterDepts = []; render(); });
  el.querySelector('#req-venue-clear-btn')?.addEventListener('click', (e) => { e.stopPropagation(); filterVenues = []; render(); });
  el.querySelector('#req-date-from').addEventListener('change', (e) => { filterDateFrom = e.target.value; render(); });
  el.querySelector('#req-date-to').addEventListener('change', (e) => { filterDateTo = e.target.value; render(); });
  el.querySelector('#req-clear-filters').addEventListener('click', () => { resetReqFilters(); render(); });
  bindReqOutsideClick();

  // Single delegated click handler — survives re-renders
  if (el._delegatedClick) el.removeEventListener('click', el._delegatedClick);

  el._delegatedClick = async (e) => {
    const tabBtn = e.target.closest('.req-tab');
    if (tabBtn) { filterTab = tabBtn.dataset.tab; render(); return; }

    const copyBtn = e.target.closest('#copy-req-link');
    if (copyBtn) {
      try {
        await navigator.clipboard.writeText(requestFormURL);
        copyBtn.textContent = '✓ Copied!';
        setTimeout(() => { copyBtn.textContent = '📋 Copy Link'; }, 2000);
      } catch {
        window.dispatchEvent(new CustomEvent('toast', { detail: 'Could not copy — long press the link instead' }));
      }
      return;
    }

    const acceptBtn = e.target.closest('.req-accept-btn');
    if (acceptBtn) {
      e.stopPropagation();
      if (!isAdmin()) return;
      openAcceptModal(requests.find(r => r.id === acceptBtn.dataset.rid), team);
      return;
    }

    const rejectBtn = e.target.closest('.req-reject-btn');
    if (rejectBtn) {
      e.stopPropagation();
      if (!isAdmin()) return;
      const rid = rejectBtn.dataset.rid;
      const reason = prompt('Reason for rejecting (optional):') || '';
      const me = getMember();
      const { data: rejected, error: rejectErr } = await supabase.from('shoot_requests').update({
        status: 'rejected',
        reject_reason: reason,
        reviewed_by: me?.id,
        reviewed_at: new Date().toISOString()
      }).eq('id', rid).select('id');
      if (rejectErr || !rejected?.length) {
        console.error('Reject error:', rejectErr);
        window.dispatchEvent(new CustomEvent('toast', { detail: 'Failed to reject: ' + (rejectErr?.message || 'no row updated') }));
        return;
      }
      window.dispatchEvent(new CustomEvent('toast', { detail: 'Request rejected' }));
      render();
      return;
    }

    const card = e.target.closest('.req-card');
    if (card) {
      const req = requests.find(r => r.id === card.dataset.rid);
      if (req) openDetailModal(req, team);
    }
  };

  el.addEventListener('click', el._delegatedClick);
}

function renderRequestCard(r, team) {
  const dateObj = new Date(r.date + 'T00:00:00');
  const dateStr = dateObj.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  const timeStr = r.time ? fmtTime(r.time) : '';
  const reviewer = r.reviewed_by ? team.find(t => t.id === r.reviewed_by)?.name : '';
  const ago = timeAgo(r.created_at);

  return `
    <div class="req-card req-${r.status}" data-rid="${r.id}">
      <div class="req-card-top">
        <div>
          <div class="req-card-name">${r.requested_by}</div>
          <div class="req-card-meta">${dateStr}${timeStr ? ' at ' + timeStr : ''} · ${ago}</div>
        </div>
        ${r.status === 'pending' && isAdmin() ? `
          <div class="req-card-actions">
            <button class="req-accept-btn" data-rid="${r.id}">✓ Accept</button>
            <button class="req-reject-btn" data-rid="${r.id}">✗ Reject</button>
          </div>
        ` : ''}
      </div>
      <div class="req-card-details">
        ${r.shoot_type ? `<span class="tag tag-type">${r.shoot_type.replace(/,/g, ', ')}</span>` : ''}
        ${r.department ? r.department.split(',').map(d => `<span class="tag tag-dept">${d.trim()}</span>`).join('') : ''}
      </div>
      <div class="req-card-function">${r.function_name || ''}</div>
      ${r.location ? `<div class="req-card-loc">📍 ${r.location}</div>` : ''}
      ${r.notes ? `<div class="req-card-notes">${r.notes}</div>` : ''}
      ${r.status === 'rejected' && r.reject_reason ? `<div class="req-card-reject">Rejected: ${r.reject_reason}</div>` : ''}
      ${r.status === 'accepted' && reviewer ? `<div class="req-card-accepted">Accepted by ${reviewer}</div>` : ''}
    </div>
  `;
}

async function openAcceptModal(req, team) {
  if (!req) return;
  document.getElementById('accept-modal')?.remove();

  // Fetch masters for dropdowns
  const { data: masters } = await supabase.from('masters').select('*').order('sort_order');
  const items = masters || [];
  const shootTypes = items.filter(m => m.type === 'shoot_type');
  const departments = items.filter(m => m.type === 'department');
  const locations = items.filter(m => m.type === 'location');

  const dateStr = new Date(req.date + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

  const overlay = document.createElement('div');
  overlay.id = 'accept-modal';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal" style="border-radius:20px 20px 0 0;">
      <div class="modal-header">
        <h2>Accept & Create Shoot</h2>
        <button class="btn-icon" id="acc-close">✕</button>
      </div>
      <div class="modal-body">
        <div class="req-summary">
          <strong>${req.requested_by}</strong> requested a shoot
          on <strong>${dateStr}</strong>
          ${req.time ? ' at <strong>' + fmtTime(req.time) + '</strong>' : ''}
          ${req.function_name ? ' — <strong>' + req.function_name + '</strong>' : ''}
          ${req.location ? ' · 📍 ' + req.location : ''}
          ${req.notes ? '<br><span style="font-size:12px;color:var(--stone)">' + req.notes + '</span>' : ''}
        </div>

        <div class="form-row-2">
          <div class="form-group">
            <label>Date *</label>
            <input type="date" id="acc-date" value="${req.date}">
          </div>
          <div class="form-group">
            <label>Time</label>
            <input type="time" id="acc-time" value="${req.time || ''}">
          </div>
        </div>

        <div class="form-group">
          <label>Session</label>
          <select id="acc-session">
            <option value="">— Select session —</option>
            <option value="Morning" ${req.session === 'Morning' ? 'selected' : ''}>Morning</option>
            <option value="Lunch" ${req.session === 'Lunch' ? 'selected' : ''}>Lunch</option>
            <option value="Sundowner" ${req.session === 'Sundowner' ? 'selected' : ''}>Sundowner</option>
            <option value="Night" ${req.session === 'Night' ? 'selected' : ''}>Night</option>
          </select>
        </div>

        <div class="form-group">
          <label>Type of Shoot *</label>
          <div id="acc-type-checks" class="checkbox-group">
            ${shootTypes.map(t => `
              <label class="check-label">
                <input type="checkbox" value="${t.label}">
                <span>${t.label}</span>
              </label>
            `).join('')}
          </div>
        </div>

        <div class="form-group">
          <label>Assign Photographer *</label>
          <select id="acc-assignee">
            ${team.map(m => `<option value="${m.id}">${m.name}</option>`).join('')}
            <option value="__external">📷 External</option>
          </select>
        </div>
        <div class="form-group hidden" id="acc-ext-group">
          <label id="acc-ext-label">External Person Name</label>
          <input type="text" id="acc-ext-name" list="acc-ext-suggestions" placeholder="e.g. Rahul (freelancer)" autocomplete="off">
          <datalist id="acc-ext-suggestions"></datalist>
        </div>

        <div class="form-group">
          <label>Function</label>
          <input type="text" id="acc-function" value="${req.function_name || ''}">
        </div>

        <div class="form-group">
          <label>Requested By</label>
          <input type="text" id="acc-requested-by" value="${req.requested_by || ''}">
        </div>

        <div class="form-group">
          <label>For Department *</label>
          <div id="acc-dept-checks" class="checkbox-group">
            ${departments.map(d => `
              <label class="check-label">
                <input type="checkbox" value="${d.label}">
                <span>${d.label}</span>
              </label>
            `).join('')}
          </div>
        </div>

        <div class="form-group">
          <label>Location</label>
          <select id="acc-location">
            ${locations.map(l => `<option value="${l.label}" ${req.location === l.label ? 'selected' : ''}>${l.label}</option>`).join('')}
            <option value="__outdoor">🌳 Outdoor (other)</option>
          </select>
        </div>
        <div class="form-group hidden" id="acc-outdoor-group">
          <label>Outdoor Venue</label>
          <input type="text" id="acc-outdoor" placeholder="e.g. Central Park, Mall Road">
        </div>

        <div class="form-group">
          <label>Notes</label>
          <textarea id="acc-notes" rows="2">${req.notes || ''}</textarea>
        </div>

        <div id="acc-error" class="auth-error hidden"></div>
      </div>
      <div class="modal-footer">
        <span class="spacer"></span>
        <button class="btn-secondary" id="acc-cancel">Cancel</button>
        <button class="btn-primary" id="acc-confirm">Create Shoot</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('#acc-close').addEventListener('click', close);
  overlay.querySelector('#acc-cancel').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  // Outdoor toggle
  const locSel = overlay.querySelector('#acc-location');
  const outdoorGrp = overlay.querySelector('#acc-outdoor-group');
  locSel.addEventListener('change', () => {
    outdoorGrp.classList.toggle('hidden', locSel.value !== '__outdoor');
  });

  // External/Outdoor assignee toggle
  const accAssignee = overlay.querySelector('#acc-assignee');
  const accExtGrp = overlay.querySelector('#acc-ext-group');
  const accExtInput = overlay.querySelector('#acc-ext-name');
  const accExtLabel = overlay.querySelector('#acc-ext-label');
  accAssignee.addEventListener('change', () => {
    const v = accAssignee.value;
    accExtGrp.classList.toggle('hidden', v !== '__external');
  });

  // Populate name suggestions
  const { data: pastNames } = await supabase
    .from('shoots')
    .select('external_assignee')
    .or('assignee_id.eq.__external,assignee_id.eq.__outdoor')
    .not('external_assignee', 'eq', '');
  const uniqueNames = [...new Set((pastNames || []).map(s => s.external_assignee).filter(Boolean))].sort();
  overlay.querySelector('#acc-ext-suggestions').innerHTML = uniqueNames.map(n => `<option value="${n}">`).join('');
  // Auto-check department — parse from requested_by "(Entertainment)" or from req.department
  const deptMatch = req.requested_by?.match(/\(([^)]+)\)$/);
  const reqDept = req.department || (deptMatch ? deptMatch[1] : '');
  if (reqDept) {
    reqDept.split(',').forEach(d => {
      const cb = overlay.querySelector(`#acc-dept-checks input[value="${d.trim()}"]`);
      if (cb) cb.checked = true;
    });
  }

  // Auto-select location — map "outdoor" to "__outdoor"
  if (req.location === 'outdoor') {
    locSel.value = '__outdoor';
    locSel.dispatchEvent(new Event('change'));
    // Try to pre-fill outdoor venue from notes
    if (req.notes) overlay.querySelector('#acc-outdoor').value = req.notes;
  } else if (req.location) {
    locSel.value = req.location;
  }

  // Check for existing shoot on same date + location + session (merge candidate).
  // Session is part of the match now so a Morning Haldi and a Night Wedding at
  // the same venue on the same day stay as separate shoots.
  const mergeDate = overlay.querySelector('#acc-date').value;
  const mergeLoc = locSel.value;
  const mergeSession = overlay.querySelector('#acc-session').value || null;
  if (mergeDate && mergeLoc && mergeLoc !== '__outdoor') {
    const { data: existing } = await supabase.from('shoots').select('*')
      .eq('date', mergeDate)
      .ilike('location', mergeLoc)
      .not('status', 'eq', 'Posted');

    const match = (existing || []).find(s => (s.session || null) === mergeSession);
    if (match) {
      const assignee = assigneeLabel(match, team, 'Unassigned');
      const banner = document.createElement('div');
      banner.style.cssText = 'background:var(--cream);border:1px solid var(--accent);border-radius:12px;padding:12px;margin-bottom:12px;font-size:14px;';
      banner.innerHTML = `
        <strong>🔗 Existing shoot found on this date & venue</strong><br>
        Assigned to: <strong>${assignee}</strong> · Types: ${match.type || 'none'}<br>
        <span style="color:var(--stone);font-size:12px;">This request will merge into the existing shoot on save.</span>
      `;
      overlay.querySelector('.modal-body').insertBefore(banner, overlay.querySelector('.form-row-2'));

      // Pre-select the existing assignee
      const accAssignee = overlay.querySelector('#acc-assignee');
      if (match.assignee_id && accAssignee) accAssignee.value = match.assignee_id;
    }
  } else if (mergeDate && mergeLoc === '__outdoor') {
    const outdoorVal = overlay.querySelector('#acc-outdoor').value.trim();
    if (outdoorVal) {
      const { data: existing } = await supabase.from('shoots').select('*')
        .eq('date', mergeDate)
        .ilike('outdoor_venue', outdoorVal)
        .not('status', 'eq', 'Posted');

      const match = (existing || []).find(s => (s.session || null) === mergeSession);
      if (match) {
        const assignee = assigneeLabel(match, team, 'Unassigned');
        const banner = document.createElement('div');
        banner.style.cssText = 'background:var(--cream);border:1px solid var(--accent);border-radius:12px;padding:12px;margin-bottom:12px;font-size:14px;';
        banner.innerHTML = `
          <strong>🔗 Existing shoot found on this date & venue</strong><br>
          Assigned to: <strong>${assignee}</strong> · Types: ${match.type || 'none'}<br>
          <span style="color:var(--stone);font-size:12px;">This request will merge into the existing shoot on save.</span>
        `;
        overlay.querySelector('.modal-body').insertBefore(banner, overlay.querySelector('.form-row-2'));

        const accAssignee = overlay.querySelector('#acc-assignee');
        if (match.assignee_id && accAssignee) accAssignee.value = match.assignee_id;
      }
    }
  }

  overlay.querySelector('#acc-confirm').addEventListener('click', async () => {
    const date = overlay.querySelector('#acc-date').value;
    const time = overlay.querySelector('#acc-time').value || null;
    const session = overlay.querySelector('#acc-session').value || null;
    const assigneeId = overlay.querySelector('#acc-assignee').value;
    const client = overlay.querySelector('#acc-function').value.trim();
    const requested_by = overlay.querySelector('#acc-requested-by').value.trim();
    const notes = overlay.querySelector('#acc-notes').value.trim();
    const errEl = overlay.querySelector('#acc-error');

    const typeChecks = overlay.querySelectorAll('#acc-type-checks input:checked');
    const typeStr = Array.from(typeChecks).map(c => c.value).join(',');
    if (!typeStr) { errEl.textContent = 'Select at least one shoot type'; errEl.classList.remove('hidden'); return; }

    const deptChecks = overlay.querySelectorAll('#acc-dept-checks input:checked');
    const depts = Array.from(deptChecks).map(c => c.value);
    if (!depts.length) {
      errEl.textContent = 'Select at least one department';
      errEl.classList.remove('hidden');
      return;
    }

    const locVal = locSel.value;
    const location_type = locVal === '__outdoor' ? 'outdoor' : 'indoor';
    const location = location_type === 'outdoor' ? '' : locVal;
    const outdoor_venue = location_type === 'outdoor' ? overlay.querySelector('#acc-outdoor').value.trim() : '';

    const btn = overlay.querySelector('#acc-confirm');
    btn.disabled = true;
    btn.textContent = 'Creating…';

    try {
      const me = getMember();
      const types = typeStr.split(',').map(t => t.trim()).filter(Boolean);
      const type_statuses = {};
      types.forEach(t => { type_statuses[t] = Object.fromEntries(depts.map(d => [d, 'Planned'])); });

      // Check for existing shoot on same date + location to merge
      let matchQuery = supabase.from('shoots').select('*')
        .eq('date', date);
      
      if (location_type === 'outdoor') {
        matchQuery = matchQuery.eq('outdoor_venue', outdoor_venue);
      } else {
        matchQuery = matchQuery.eq('location', location);
      }

      const { data: existing, error: matchErr } = await matchQuery;
      if (matchErr) throw matchErr;
      // Session is part of the match now, so a Morning Haldi and a Night
      // Wedding at the same venue on the same day stay separate.
      const match = (existing || []).find(s =>
        s.status !== 'Posted' && (s.session || null) === (session || null)
      );

      let shoot;
      let createdShootId = null;
      let mergeSnapshot = null;
      let mergeAuditIds = [];

      if (match) {
        // Merge: add new types + departments into existing shoot
        const existingTypes = (match.type || '').split(',').map(t => t.trim()).filter(Boolean);
        const existingDepts = Array.isArray(match.departments) ? match.departments : [];
        const newDepts = Array.isArray(depts) ? depts : [];
        const mergedDepts = [...new Set([...existingDepts, ...newDepts])];

        // Start from the match's existing map; normalize any legacy flat-string
        // value into the explicit per-dept form so later edits stay consistent.
        const mergedTS = {};
        existingTypes.forEach(t => {
          const existingForType = getDeptStatuses(match, t);
          if (Object.keys(existingForType).length === 0) {
            // Legacy CSV type with no type_statuses entry — hydrate against the
            // existing departments (or the merged set if the old shoot had none)
            // at Planned so the deliverable survives the merge and
            // logStatusChanges records the null→Planned transitions.
            const seedDepts = existingDepts.length > 0 ? existingDepts : mergedDepts;
            mergedTS[t] = Object.fromEntries(seedDepts.map(d => [d, 'Planned']));
          } else {
            mergedTS[t] = { ...existingForType };
          }
        });

        // Add only the (type, dept) pairs the incoming request asked for. Existing
        // cells are untouched; new depts on existing types are NOT added unless the
        // request's own `depts` lists them for this type.
        types.forEach(t => {
          mergedTS[t] = mergedTS[t] || {};
          depts.forEach(d => {
            if (!(d in mergedTS[t])) {
              mergedTS[t][d] = 'Planned';
            }
          });
        });

        // Drop any type whose cell set ended up empty (e.g. legacy CSV type with no
        // type_statuses entry and the incoming request didn't add it either).
        Object.keys(mergedTS).forEach(t => {
          if (Object.keys(mergedTS[t]).length === 0) delete mergedTS[t];
        });
        const mergedTypes = Object.keys(mergedTS).join(', ');

        const mergedNotes = [match.notes, notes].filter(Boolean).join(' | ');
        const mergedRequestedBy = [match.requested_by, requested_by].filter(Boolean).join(' | ');
        // Admin's pick in the Accept modal wins; otherwise keep the existing
        // shoot's session, falling back to whatever the requester picked.
        const mergedSession = session || match.session || req.session || null;
        const mergedTime = match.time && time ? (match.time < time ? match.time : time) : match.time || time;

        mergeSnapshot = {
          id: match.id,
          type: match.type,
          type_statuses: match.type_statuses,
          departments: match.departments,
          notes: match.notes,
          requested_by: match.requested_by,
          time: match.time,
          session: match.session
        };
        const { data: updated, error: upErr } = await supabase.from('shoots').update({
          type: mergedTypes,
          type_statuses: mergedTS,
          departments: mergedDepts,
          notes: mergedNotes,
          requested_by: mergedRequestedBy,
          time: mergedTime,
          session: mergedSession
        }).eq('id', match.id).select().single();

        if (upErr) throw upErr;
        if (!updated?.id) throw new Error('Merge failed: shoot not updated');
        shoot = updated;
        mergeAuditIds = await logStatusChanges(match.id, match, mergedTS, me);

        window.dispatchEvent(new CustomEvent('toast', { detail: 'Merged into existing shoot on same date & venue!' }));
      } else {
        // No match — create new shoot
        const { data: newShoot, error: shootErr } = await supabase.from('shoots').insert({
          date, time,
          session: session || req.session || null,
          type: typeStr,
          client,
          requested_by,
          location, location_type, outdoor_venue,
          assignee_id: assigneeId === '__external' ? null : assigneeId,
          assignee_ids: assigneeId === '__external' ? [] : [assigneeId],
          external_assignee: assigneeId === '__external' ? overlay.querySelector('#acc-ext-name').value.trim() : '',
          status: 'Planned',
          type_statuses,
          departments: depts,
          notes,
          is_impromptu: false,
          created_by: me?.id
        }).select().single();

        if (shootErr) throw shootErr;
        if (!newShoot?.id) throw new Error('Shoot was not created');
        shoot = newShoot;
        createdShootId = newShoot.id;
        await logStatusChanges(newShoot.id, null, type_statuses, me);

        window.dispatchEvent(new CustomEvent('toast', { detail: 'Shoot created from request!' }));
      }

      if (!shoot?.id) throw new Error('No shoot to link to request');

      const { data: linked, error: linkErr } = await supabase.from('shoot_requests').update({
        status: 'accepted',
        reviewed_by: me?.id,
        reviewed_at: new Date().toISOString(),
        shoot_id: shoot.id
      }).eq('id', req.id).select('id');

      if (linkErr || !linked?.length) {
        console.error('Accept link error:', linkErr);
        if (createdShootId) {
          const { data: rbData, error: rbErr } = await supabase.from('shoots').delete().eq('id', createdShootId).select('id');
          if (rbErr || !rbData?.length) {
            console.error('Rollback failed, orphan shoot:', createdShootId, rbErr);
            window.dispatchEvent(new CustomEvent('toast', { detail: `⚠️ Orphan shoot ${createdShootId.slice(0,8)} — tell admin to delete it` }));
          }
        } else if (mergeSnapshot) {
          const { data: rbData, error: rbErr } = await supabase.from('shoots').update({
            type: mergeSnapshot.type,
            type_statuses: mergeSnapshot.type_statuses,
            departments: mergeSnapshot.departments,
            notes: mergeSnapshot.notes,
            requested_by: mergeSnapshot.requested_by,
            time: mergeSnapshot.time,
            session: mergeSnapshot.session
          }).eq('id', mergeSnapshot.id).select('id');
          if (rbErr || !rbData?.length) {
            console.error('Merge rollback failed:', mergeSnapshot.id, rbErr);
            window.dispatchEvent(new CustomEvent('toast', { detail: `⚠️ Merge revert failed on shoot ${mergeSnapshot.id.slice(0,8)} — do NOT retry Accept, tell admin` }));
          }
          if (mergeAuditIds && mergeAuditIds.length) {
            await supabase.from('audit_log').delete().in('id', mergeAuditIds);
          }
        }
        throw linkErr || new Error('Could not link request to shoot');
      }

      if (shoot) {
        shoot.assignee_name = assigneeLabel(shoot, team, '');
        import('./sheets-sync.js').then(({ syncShoot }) => syncShoot(shoot, 'upsert'));
      }

      close();
      render();
      window.dispatchEvent(new CustomEvent('toast', { detail: 'Shoot created from request!' }));
      render();
    } catch (err) {
      errEl.textContent = err.message || 'Failed to create shoot';
      errEl.classList.remove('hidden');
      btn.disabled = false;
      btn.textContent = 'Create Shoot';
    }
  });
}

function openDetailModal(req, team) {
  document.getElementById('req-detail-modal')?.remove();

  const dateStr = new Date(req.date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' });
  const reviewer = req.reviewed_by ? team.find(t => t.id === req.reviewed_by)?.name : '';
  const reviewedAt = req.reviewed_at ? new Date(req.reviewed_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

  const overlay = document.createElement('div');
  overlay.id = 'req-detail-modal';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal" style="border-radius:20px 20px 0 0;">
      <div class="modal-header">
        <h2>Request Details</h2>
        <button class="btn-icon" id="rd-close">✕</button>
      </div>
      <div class="modal-body">
        <div class="req-detail-hero">
          <span class="req-detail-avatar">${(req.requested_by || '?').charAt(0).toUpperCase()}</span>
          <div class="req-detail-hero-info">
            <p class="req-detail-hero-name">${req.requested_by}</p>
            ${req.phone ? `<p class="req-detail-hero-meta">${req.phone}</p>` : ''}
          </div>
          <span class="req-status-badge req-status-${req.status}">${req.status.charAt(0).toUpperCase() + req.status.slice(1)}</span>
        </div>
        <div class="req-detail-row"><strong>Date</strong><span>${dateStr}</span></div>
        ${req.time ? `<div class="req-detail-row"><strong>Time</strong><span>${fmtTime(req.time)}</span></div>` : ''}
        ${req.session ? `<div class="req-detail-row"><strong>Session</strong><span>${req.session}</span></div>` : ''}
        ${req.shoot_type ? `<div class="req-detail-row"><strong>Type</strong><span>${req.shoot_type.replace(/,/g, ', ')}</span></div>` : ''}
        ${req.function_name ? `<div class="req-detail-row"><strong>Function</strong><span>${req.function_name}</span></div>` : ''}
        ${req.department ? `<div class="req-detail-row"><strong>Department</strong><span class="req-detail-tags">${req.department.split(',').map(d => `<span class="tag tag-dept">${d.trim()}</span>`).join('')}</span></div>` : ''}
        ${req.location ? `<div class="req-detail-row"><strong>Location</strong><span>${req.location}</span></div>` : ''}
        ${req.notes ? `<div class="req-detail-row"><strong>Notes</strong><span>${req.notes}</span></div>` : ''}
        ${reviewer ? `<div class="req-detail-row"><strong>Reviewed By</strong><span>${reviewer} · ${reviewedAt}</span></div>` : ''}
        ${req.reject_reason ? `<div class="req-detail-row"><strong>Reject Reason</strong><span>${req.reject_reason}</span></div>` : ''}
        <p class="req-detail-submitted">Submitted ${new Date(req.created_at).toLocaleString('en-IN')}</p>
      </div>
      <div class="modal-footer">
        <span class="spacer"></span>
        <button class="btn-secondary" id="rd-done">Close</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('#rd-close').addEventListener('click', close);
  overlay.querySelector('#rd-done').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
}

function fmtTime(t) {
  if (!t) return '';
  const [h, m] = t.split(':');
  const hr = parseInt(h);
  return `${hr % 12 || 12}:${m} ${hr >= 12 ? 'PM' : 'AM'}`;
}

function timeAgo(dateStr) {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}
