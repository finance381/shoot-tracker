import { supabase } from './supabase.js';
import { initAuth, getUser, getMember, login, logout, isAdmin } from './auth.js';
import { render as renderDashboard } from './dashboard.js';
import { render as renderCalendar } from './calendar.js';
import { render as renderShoots, setFilters, resetFilters } from './shoots.js';
import { render as renderYouTube } from './youtube.js';
import { render as renderTeam } from './team.js';
import { render as renderReports } from './reports.js';
import { render as renderRequests } from './requests.js';
import { syncShoot } from './sheets-sync.js';
import { assigneeIds, assigneeLabel } from './assignees.js';
import { getRequester, loginRequester, logoutRequester, renderRequesterApp } from './requester-view.js';
import { getDeptStatuses, getOverallStatus } from './shoot-status.js';

// Timeout wrapper for any async operation
function withTimeout(promise, ms = 8000) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('Request timed out')), ms))
  ]);
}

export { withTimeout };

window.addEventListener('error', (e) => {
  alert('ERROR: ' + e.message + ' at ' + e.filename + ':' + e.lineno);
});
window.addEventListener('unhandledrejection', (e) => {
  alert('PROMISE: ' + (e.reason?.message || e.reason));
});
// Proactive session refresh after idle/tab switch
async function refreshAuth() {
  try {
    const { data, error } = await supabase.auth.refreshSession();
    if (error || !data.session) {
      const { data: fallback } = await supabase.auth.getSession();
      if (!fallback.session) location.reload();
    }
  } catch {
    location.reload();
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshAuth();
});
// Keep session alive every 4 minutes while visible
setInterval(() => {
  if (document.visibilityState === 'visible') refreshAuth();
}, 4 * 60000);
const VAPID_PUBLIC_KEY = 'BPKiw8ndsho2x0VV-j920x49cPM4Z9CkQ7GR77k3_BYd-0Xhc0CWTyvYxSmMi964QAVlF0c64khXpEvCC5BV79k';

const pages = {
  dashboard: renderDashboard,
  calendar:  renderCalendar,
  shoots:    renderShoots,
  youtube:   renderYouTube,
  team:      renderTeam,
  reports:   renderReports,
  requests:  renderRequests,
};
let currentPage = 'dashboard';
let renderGeneration = 0;
let appSetupDone = false;

// Redirect Calendar → Home when crossing into desktop breakpoint — the
// sidebar has no Calendar tab at that width, so the page would otherwise
// be stranded with no way to navigate off it.
const desktopMQ = window.matchMedia('(min-width: 1024px)');
function handleDesktopSwitch(e) {
  if (!e.matches) return; // only care about entering desktop
  if (currentPage === 'calendar') {
    document.querySelector('.nav-tab[data-page="dashboard"]')?.click();
  }
}
desktopMQ.addEventListener('change', handleDesktopSwitch);

// Team and Reports are admin-only, full stop — they cannot be handed out.
// YouTube is hidden too, but an admin can grant it per member
// (team_members.tab_access). Admins always see everything.
const ADMIN_ONLY_TABS = ['team', 'reports'];
const GRANTABLE_TABS  = ['youtube'];
const RESTRICTED_TABS = [...ADMIN_ONLY_TABS, ...GRANTABLE_TABS];

export function canSeeTab(page) {
  if (!RESTRICTED_TABS.includes(page)) return true;
  if (isAdmin()) return true;
  if (ADMIN_ONLY_TABS.includes(page)) return false;
  const access = getMember()?.tab_access;
  return Array.isArray(access) && access.includes(page);
}

function applyTabVisibility() {
  RESTRICTED_TABS.forEach(page => {
    const show = canSeeTab(page) ? '' : 'none';
    document.querySelectorAll(
      `.nav-tab[data-page="${page}"], .sidebar-tab[data-page="${page}"]`
    ).forEach(tab => { tab.style.display = show; });
  });
}

// ===== INIT =====
async function init() {
  // Check requester login first
  const req = getRequester();
  if (req) {
    showRequesterApp();
    return;
  }

  const user = await initAuth();

  if (user && getMember()) {
    showApp();
  } else if (user && !getMember()) {
    await logout();
    showAuth();
  } else {
    showAuth();
  }
}

// ===== AUTH UI =====
function showAuth() {
  document.getElementById('auth-screen').classList.remove('hidden');
  document.getElementById('app').classList.add('hidden');

  const submitBtn  = document.getElementById('auth-submit');
  const errorEl    = document.getElementById('auth-error');
  const setupLink  = document.getElementById('auth-setup-link');
  if (!submitBtn || !errorEl) return;

  // Prevent duplicate listeners
  const newBtn = submitBtn.cloneNode(true);
  submitBtn.parentNode.replaceChild(newBtn, submitBtn);

  if (setupLink) {
    const newLink = setupLink.cloneNode(true);
    setupLink.parentNode.replaceChild(newLink, setupLink);

    newLink.addEventListener('click', async () => {
      const phone = document.getElementById('auth-phone').value.trim();
      const pass  = document.getElementById('auth-pass').value;
      errorEl.classList.add('hidden');

      if (!phone || !pass) {
        errorEl.textContent = 'Enter your phone number and choose a password first';
        errorEl.classList.remove('hidden');
        return;
      }
      if (pass.length < 6) {
        errorEl.textContent = 'Password must be at least 6 characters';
        errorEl.classList.remove('hidden');
        return;
      }

      newBtn.disabled = true;
      newBtn.textContent = 'Setting up…';

      try {
        const { phoneToEmail } = await import('./auth.js');
        const fakeEmail = phoneToEmail(phone);
        // Can't read team_members.email directly as anon — RLS column grants
        // only expose (id, name, role, is_admin). Use the SECURITY DEFINER RPC
        // that checks phone + derived-email internally and returns a bool.
        const { data: exists } = await supabase.rpc('check_team_phone', { p_phone: phone });

        if (!exists) {
          errorEl.textContent = 'This phone number hasn\'t been added to the team yet. Ask your admin.';
          errorEl.classList.remove('hidden');
          newBtn.disabled = false;
          newBtn.textContent = 'Log in';
          return;
        }

        const { data: signUpData, error: signUpErr } = await supabase.auth.signUp({
          email: fakeEmail, password: pass,
          options: { data: { phone } }
        });
        if (signUpErr) throw signUpErr;

        await login(phone, pass);

        const { data: { user: authUser } } = await supabase.auth.getUser();
        if (authUser) {
          await supabase.rpc('link_auth_id', {
            p_email: fakeEmail,
            p_auth_id: authUser.id
          });
        }

        await initAuth();
        if (getMember()) {
          showApp();
        } else {
          errorEl.textContent = 'Account created but login failed. Try logging in.';
          errorEl.classList.remove('hidden');
          newBtn.disabled = false;
          newBtn.textContent = 'Log in';
        }
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.classList.remove('hidden');
        newBtn.disabled = false;
        newBtn.textContent = 'Log in';
      }
    });
  }

  document.getElementById('auth-phone').addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 10);
  });

  newBtn.addEventListener('click', async () => {
    const phone = document.getElementById('auth-phone').value.trim();
    const pass  = document.getElementById('auth-pass').value;
    errorEl.classList.add('hidden');

    if (!phone || !pass) {
      errorEl.textContent = 'Phone number and password are required';
      errorEl.classList.remove('hidden');
      return;
    }
    if (!/^\d{10}$/.test(phone)) {
      errorEl.textContent = 'Enter a valid 10-digit phone number';
      errorEl.classList.remove('hidden');
      return;
    }

    newBtn.disabled = true;
    newBtn.textContent = 'Please wait…';

    // Must request notification permission before any await, while the click gesture is still fresh (iOS Safari requires this)
    if ('Notification' in window && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch {}
    }

    try {
      await login(phone, pass);
      await initAuth();
      if (getMember()) {
        showApp();
      } else {
        await logout();
        errorEl.textContent = 'This phone number hasn\'t been added to the team yet. Ask your admin to add you first.';
        errorEl.classList.remove('hidden');
        newBtn.disabled = false;
        newBtn.textContent = 'Log in';
      }
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
      newBtn.disabled = false;
      newBtn.textContent = 'Log in';
    }
  });
  // Requester toggle
  const passToggle = document.getElementById('auth-pass-toggle');
  if (passToggle) {
    passToggle.addEventListener('click', () => {
      const inp = document.getElementById('auth-pass');
      const isHidden = inp.type === 'password';
      inp.type = isHidden ? 'text' : 'password';
      passToggle.innerHTML = isHidden
        ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'
        : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    });
  }

  const reqToggle = document.getElementById('auth-requester-toggle');
  if (reqToggle) {
    const newToggle = reqToggle.cloneNode(true);
    reqToggle.parentNode.replaceChild(newToggle, reqToggle);
    newToggle.addEventListener('click', () => {
      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('requester-login').classList.remove('hidden');
    });
  }

  const reqBack = document.getElementById('req-back-toggle');
  if (reqBack) {
    const newBack = reqBack.cloneNode(true);
    reqBack.parentNode.replaceChild(newBack, reqBack);
    newBack.addEventListener('click', () => {
      document.getElementById('requester-login').classList.add('hidden');
      document.getElementById('auth-screen').classList.remove('hidden');
    });
  }

  document.getElementById('req-username')?.addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/[^a-zA-Z0-9_]/g, '');
  });

  const reqLoginBtn = document.getElementById('req-login-btn');
  if (reqLoginBtn) {
    const newReqBtn = reqLoginBtn.cloneNode(true);
    reqLoginBtn.parentNode.replaceChild(newReqBtn, reqLoginBtn);
    newReqBtn.addEventListener('click', async () => {
      const username = document.getElementById('req-username').value.trim();
      const password = document.getElementById('req-password').value;
      const errEl = document.getElementById('req-auth-error');
      errEl.classList.add('hidden');

      if (!username || !password) {
        errEl.textContent = 'Enter username and password';
        errEl.classList.remove('hidden');
        return;
      }
      if (/[^a-zA-Z0-9_]/.test(username)) {
        errEl.textContent = 'Username can only contain letters, numbers, and underscores';
        errEl.classList.remove('hidden');
        return;
      }

      newReqBtn.disabled = true;
      newReqBtn.textContent = 'Logging in…';

      // Must request notification permission before any await, while the click gesture is still fresh (iOS Safari requires this)
      if ('Notification' in window && Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch {}
      }

      try {
        await loginRequester(username, password);
        showRequesterApp();
      } catch (err) {
        errEl.textContent = err.message || 'Login failed';
        errEl.classList.remove('hidden');
        newReqBtn.disabled = false;
        newReqBtn.textContent = 'Log in';
      }
    });
  }
}

// ===== REQUESTER APP =====
function showRequesterApp() {
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('requester-login').classList.add('hidden');
  document.getElementById('app').classList.add('hidden');
  const reqApp = document.getElementById('requester-app');
  reqApp.classList.remove('hidden');
  renderRequesterApp(reqApp);
  registerSW();
}
// ===== MAIN APP =====
function showApp() {
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('app').classList.remove('hidden');

  const member = getMember();
  document.getElementById('user-greeting').textContent = `Hi, ${member?.name || 'there'}`;

  // Same member object drives the avatar and the menu header — no extra fetch.
  const initial = (member?.name || '?').trim().charAt(0).toUpperCase() || '?';
  const avatar = document.getElementById('user-avatar');
  if (avatar) avatar.textContent = initial;
  const menuName = document.getElementById('user-menu-name');
  if (menuName) menuName.textContent = member?.name || '—';
  const menuRole = document.getElementById('user-menu-role');
  if (menuRole) menuRole.textContent = isAdmin() ? 'Admin' : (member?.role || 'Member');

  applyTabVisibility();

  if (!appSetupDone) {
    appSetupDone = true;
    setupNav();
    setupSidebarNav();
    setupChrome();
    setupBackButton();
    setupThemeToggle();
    setupFab();
    setupLogout();
    setupChangePassword();
    setupShootModal();
    setupToast();
    registerSW();
    setupPullToRefresh();
    subscribePush();
    setupNotifBanner();
    setupDashboardNav();
    document.getElementById('title-home').addEventListener('click', () => navigate('dashboard'));
  }

  const savedPage = sessionStorage.getItem('st_page');
  const startPage = savedPage && pages[savedPage] && canSeeTab(savedPage) ? savedPage : 'dashboard';
  navigate(startPage);

  // Also run once on load in case the user reloads on desktop while last-page was calendar
  handleDesktopSwitch(desktopMQ);
}

// ===== MULTI-PICK DROPDOWN =====
function openMultiSelect(wrap) {
  wrap.classList.add('is-open');
  wrap.querySelector('.ms-menu')?.classList.remove('hidden');
  wrap.querySelector('.ms-trigger')?.setAttribute('aria-expanded', 'true');
}

function closeMultiSelect(wrap) {
  wrap.classList.remove('is-open');
  wrap.querySelector('.ms-menu')?.classList.add('hidden');
  wrap.querySelector('.ms-trigger')?.setAttribute('aria-expanded', 'false');
}

function closeOpenMultiSelect(exceptInside) {
  const wrap = document.querySelector('.ms-wrap.is-open');
  if (!wrap || (exceptInside && wrap.contains(exceptInside))) return false;
  closeMultiSelect(wrap);
  return true;
}

// Registered once, so reopening the shoot modal cannot stack these up.
document.addEventListener('click', (e) => closeOpenMultiSelect(e.target));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeOpenMultiSelect(); });

// ===== NAVIGATION =====
function navigate(page, fromHistory = false) {
  const prev = currentPage;
  currentPage = page;
  try { sessionStorage.setItem('st_page', page); } catch {}
  // The trail lives here, not in history: history only ever holds the root
  // plus one guard entry, so back from Home really does leave the app.
  if (page === 'dashboard') navStack = [];   // Home is the root; the trail restarts
  else if (!fromHistory && prev !== page) {
    navStack.push(prev);
    if (navStack.length > 20) navStack.shift();
  }
  exitArmed = false;
  clearTimeout(exitTimer);
  ensureGuard();
  // Home is the root — nothing to go back to from there — so the button is
  // hidden there and shown on every other tab.
  document.getElementById('back-btn')?.classList.toggle('hidden', page === 'dashboard');
  renderGeneration++;
  const gen = renderGeneration;
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.getElementById(`page-${page}`)?.classList.add('active');
  document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
  document.querySelector(`.nav-tab[data-page="${page}"]`)?.classList.add('active');
  document.getElementById('sidebar-status-legend')?.classList.toggle('hidden', page !== 'shoots');

  let done = false;

  const raceTimeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('timeout')), 5000)
  );

  Promise.race([pages[page](), raceTimeout])
    .then(() => { done = true; })
    .catch(err => {
      if (done || renderGeneration !== gen) return;
      console.error('Page load failed:', err);
      const el = document.getElementById(`page-${page}`);
      if (el) {
        el.innerHTML = '<div style="text-align:center;padding:40px;color:var(--stone)"><p>Taking too long to load</p><button class="btn-primary" onclick="location.reload()">Reload app</button></div>';
      }
    });
}

function setupNav() {
  document.querySelectorAll('.nav-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      if (tab.dataset.page === 'shoots') resetFilters();
      navigate(tab.dataset.page);
    });
  });
}

// Desktop sidebar mirrors the bottom nav — forwards clicks to the real
// nav-tab buttons so navigation logic lives in exactly one place.
function setupSidebarNav() {
  const sidebar = document.getElementById('desktop-sidebar');
  if (!sidebar) return;

  sidebar.querySelectorAll('.sidebar-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelector(`.nav-tab[data-page="${tab.dataset.page}"]`)?.click();
    });
  });

  const syncActive = () => {
    const active = document.querySelector('.nav-tab.active');
    sidebar.querySelectorAll('.sidebar-tab').forEach(t => {
      t.classList.toggle('active', !!active && t.dataset.page === active.dataset.page);
    });
  };
  new MutationObserver(syncActive).observe(document.getElementById('bottom-nav'), {
    subtree: true, attributes: true, attributeFilter: ['class']
  });
  syncActive();
}

// Dashboard card clicks → navigate to shoots with filters
function setupDashboardNav() {
  window.addEventListener('navigate-shoots', (e) => {
    const filters = e.detail || {};
    resetFilters();
    setFilters(filters);
    navigate('shoots');
  });
}

// ===== FAB =====
function setupFab() {
  document.getElementById('fab').addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('new-shoot', { detail: {} }));
  });
}

// ===== BACK BUTTON =====
// Android treats back as "leave the app", which closed the PWA from any page.
// Back now closes whatever is open, else walks back through visited pages, and
// only leaves from Home after a second press.
let navStack = [];      // pages visited before the current one, newest last
let exitArmed = false;
let exitTimer = null;

// Add ?backdebug=1 to the URL to see what back is actually doing on the
// device. Off by default and draws nothing, so normal use is untouched.
const BACK_DEBUG = (() => {
  try { return new URLSearchParams(location.search).get('backdebug') === '1'; }
  catch { return false; }
})();
let backLogEl = null;

function backLog(what, detail) {
  if (!BACK_DEBUG) return;
  if (!backLogEl) {
    backLogEl = document.createElement('pre');
    backLogEl.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:9999;margin:0;max-height:38vh;overflow:auto;background:#000;color:#0f0;font:11px/1.35 monospace;padding:6px;white-space:pre-wrap';
    document.body.appendChild(backLogEl);
    backLogEl.textContent = `ua=${navigator.userAgent}\nstandalone=${matchMedia('(display-mode: standalone)').matches}\n`;
  }
  backLogEl.textContent += `${what}: ${detail}\n`;
  backLogEl.scrollTop = backLogEl.scrollHeight;
}

// One spare entry above the root gives back something to land on, so a press
// reaches us instead of closing the app outright. It has to exist from the
// very first press — waiting for a tap meant back taken straight after launch
// found nothing and left the app.
function ensureGuard() {
  try {
    if (history.state?.stGuard) return;
    history.pushState({ stGuard: true }, '');
    backLog('guard', history.state?.stGuard ? 'placed' : 'FAILED TO PLACE');
  } catch (e) { backLog('guard threw', e.message); }
}

// Every release re-places a guard a back press consumed, and a tap means the
// user is not trying to leave, so it clears a pending exit prompt.
function onInteraction() {
  exitArmed = false;
  clearTimeout(exitTimer);
  ensureGuard();
}

function closeTopmostLayer() {
  if (closeOpenMultiSelect()) return true;
  const modal = [...document.querySelectorAll('.modal-overlay')].find(m => !m.classList.contains('hidden'));
  if (modal) {
    // Prefer the modal's own close button so its cleanup still runs; fall back
    // to hiding the markup-level modal or discarding a generated one.
    const closer = modal.querySelector('[id$="-close"], [id$="-cancel"], #yt-x, #modal-close');
    if (closer) closer.click();
    else if (modal.id) modal.classList.add('hidden');
    else modal.remove();
    return true;
  }
  const drawer = document.getElementById('bottom-nav');
  if (drawer?.classList.contains('is-open')) {
    document.getElementById('nav-close')?.click();
    return true;
  }
  const menu = document.getElementById('user-menu');
  if (menu && !menu.classList.contains('hidden')) {
    menu.classList.add('hidden');
    return true;
  }
  return false;
}

// Walk one step back: close any open overlay first, else pop the trail, else
// land on Home. Shared by the top-bar button and the device back press so
// both do exactly the same thing.
function goBack(fromDeviceBack = false) {
  if (closeTopmostLayer()) {
    if (fromDeviceBack) ensureGuard();
    return 'layer';
  }
  if (currentPage !== 'dashboard') {
    const page = navStack.pop();
    if (page && pages[page] && canSeeTab(page)) navigate(page, true);
    else navigate('dashboard', true);
    return 'back';
  }
  return 'home';   // already at Home; caller decides whether to prompt exit
}

function setupBackButton() {
  try { history.replaceState({ stRoot: true }, ''); } catch {}
  backLog('setup', 'len=' + history.length);
  ensureGuard();
  // Capture phase, so we still see the tap even if a handler stops it.
  document.addEventListener('click', onInteraction, true);
  document.addEventListener('touchend', onInteraction, { capture: true, passive: true });
  document.addEventListener('pointerup', onInteraction, true);
  document.addEventListener('keyup', onInteraction, true);

  // Top-bar back button — the only reliable path on an iOS installed PWA,
  // where the OS gives no device back and swipe-from-edge does nothing in
  // standalone mode.
  document.getElementById('back-btn')?.addEventListener('click', () => {
    backLog('back-btn', 'page=' + currentPage + ' trail=' + navStack.join(','));
    goBack(false);
  });

  window.addEventListener('popstate', () => {
    backLog('back', 'page=' + currentPage + ' state=' + JSON.stringify(history.state) + ' trail=' + navStack.join(','));
    const result = goBack(true);
    if (result !== 'home') return;

    if (exitArmed) return;   // already prompted; let this press through

    // On Home, so this press would close the app.
    // Deliberately skip ensureGuard: we now sit on the root, and the next
    // press falls off the end and lets the app close.
    exitArmed = true;
    backLog('toast', 'armed');
    window.dispatchEvent(new CustomEvent('toast', { detail: { message: 'Press back again to exit', priority: true } }));
    clearTimeout(exitTimer);
    // Once the toast is gone (setupToast hides it at 2500ms), put the guard
    // back so a later press is caught again instead of exiting silently.
    exitTimer = setTimeout(() => { exitArmed = false; ensureGuard(); }, 2500);
  });
}

// ===== NAV DRAWER + USER MENU =====
function setupChrome() {
  const drawer   = document.getElementById('bottom-nav');
  const backdrop = document.getElementById('nav-backdrop');
  const toggle   = document.getElementById('nav-toggle');
  const menuBtn  = document.getElementById('user-menu-btn');
  const menu     = document.getElementById('user-menu');
  if (!drawer || !menu) return;

  const openDrawer = (open) => {
    drawer.classList.toggle('is-open', open);
    backdrop?.classList.toggle('hidden', !open);
    toggle?.setAttribute('aria-expanded', String(open));
  };
  const openMenu = (open) => {
    menu.classList.toggle('hidden', !open);
    menuBtn?.setAttribute('aria-expanded', String(open));
  };

  toggle?.addEventListener('click', (e) => {
    e.stopPropagation();
    openDrawer(!drawer.classList.contains('is-open'));
  });
  document.getElementById('nav-close')?.addEventListener('click', () => openDrawer(false));
  backdrop?.addEventListener('click', () => openDrawer(false));
  // Picking a page should close the menu, not leave it covering the page.
  drawer.querySelectorAll('.nav-tab').forEach(t => t.addEventListener('click', () => openDrawer(false)));

  menuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(menu.classList.contains('hidden'));
  });
  // Theme stays open so the change is visible; the rest navigate away.
  menu.querySelectorAll('.user-menu-item').forEach(item => {
    if (item.id === 'theme-toggle-btn') return;
    item.addEventListener('click', () => openMenu(false));
  });

  document.addEventListener('click', (e) => {
    if (!menu.classList.contains('hidden') && !e.target.closest('#user-menu, #user-menu-btn')) openMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    openDrawer(false);
    openMenu(false);
  });
}

function syncThemeLabel() {
  const el = document.getElementById('theme-state-label');
  if (el) el.textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? 'Dark' : 'Light';
}

// ===== LOGOUT =====
function setupLogout() {
  document.getElementById('btn-logout').addEventListener('click', async () => {
    await logout();
    try { sessionStorage.removeItem('st_page'); sessionStorage.removeItem('st_filters'); } catch {}
    location.reload();
  });
}

// ===== THEME TOGGLE =====
function setupThemeToggle() {
  const btn = document.getElementById('theme-toggle-btn');
  const moonIcon = document.getElementById('theme-icon-moon');
  const sunIcon = document.getElementById('theme-icon-sun');
  if (!btn) return;

  const syncIcons = () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    moonIcon?.classList.toggle('hidden', isDark);
    sunIcon?.classList.toggle('hidden', !isDark);
    syncThemeLabel();
  };
  syncIcons();

  btn.addEventListener('click', () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    if (isDark) {
      document.documentElement.removeAttribute('data-theme');
      try { localStorage.setItem('st_theme', 'light'); } catch {}
    } else {
      document.documentElement.setAttribute('data-theme', 'dark');
      try { localStorage.setItem('st_theme', 'dark'); } catch {}
    }
    syncIcons();
  });
}

function setupChangePassword() {
  const btn = document.getElementById('btn-change-pw');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal" style="border-radius:20px 20px 0 0;">
        <div class="modal-header">
          <h2>Change Password</h2>
          <button class="btn-icon" id="pw-close">✕</button>
        </div>
        <div class="modal-body">
          <div class="form-group">
            <label>New password</label>
            <input type="password" id="pw-new" placeholder="Min 6 characters">
          </div>
          <div class="form-group">
            <label>Confirm password</label>
            <input type="password" id="pw-confirm" placeholder="Re-enter password">
          </div>
          <div id="pw-error" class="auth-error hidden"></div>
        </div>
        <div class="modal-footer">
          <span class="spacer"></span>
          <button class="btn-secondary" id="pw-cancel">Cancel</button>
          <button class="btn-primary" id="pw-save">Update</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector('#pw-close').addEventListener('click', close);
    overlay.querySelector('#pw-cancel').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    overlay.querySelector('#pw-save').addEventListener('click', async () => {
      const newPw = overlay.querySelector('#pw-new').value;
      const confirmPw = overlay.querySelector('#pw-confirm').value;
      const errEl = overlay.querySelector('#pw-error');

      if (!newPw || newPw.length < 6) {
        errEl.textContent = 'Password must be at least 6 characters';
        errEl.classList.remove('hidden');
        return;
      }
      if (newPw !== confirmPw) {
        errEl.textContent = 'Passwords don\'t match';
        errEl.classList.remove('hidden');
        return;
      }

      try {
        const { error } = await supabase.auth.updateUser({ password: newPw });
        if (error) throw error;
        close();
        window.dispatchEvent(new CustomEvent('toast', { detail: 'Password updated' }));
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });
  });
}

// ===== SHOOT MODAL =====
function setupShootModal() {
  const overlay = document.getElementById('shoot-modal');
  const titleEl = document.getElementById('modal-title');
  const statusGroup = document.getElementById('status-group');
  const statusBar = document.getElementById('s-status-bar');
  const deleteBtn = document.getElementById('modal-delete');
  let editedShoot = null;

  let openedAt = 0;
  const close = () => { overlay.classList.add('hidden'); editedShoot = null; isOpening = false; };

  document.getElementById('modal-close').addEventListener('click', close);
  document.getElementById('modal-back')?.addEventListener('click', close);
  document.getElementById('modal-cancel').addEventListener('click', close);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && Date.now() - openedAt > 300) close();
  });

  let isOpening = false;

  async function open(shoot = null, defaults = {}) {
    if (isOpening) return;
    isOpening = true;
    editedShoot = shoot;
    const isEdit = !!shoot;

    try {
    titleEl.textContent = isEdit ? 'Edit Shoot' : 'New Shoot';
    statusGroup.style.display = isEdit ? 'block' : 'none';
    // Only the edit branch fills this, so clear it or New Shoot shows the last shoot's log.
    document.getElementById('s-audit-log').innerHTML = '';
    deleteBtn.classList.toggle('hidden', !isEdit || !isAdmin());

    document.getElementById('s-date').value  = shoot?.date || defaults.date || new Date().toISOString().slice(0, 10);
    document.getElementById('s-time').value  = shoot?.time || '';
    document.getElementById('s-session').value = shoot?.session || '';
    document.getElementById('s-client').value = shoot?.client || '';
    document.getElementById('s-requested-by').value = shoot?.requested_by || '';
    document.getElementById('s-notes').value = shoot?.notes || '';

    const [mastersRes, teamRes] = await Promise.all([
      supabase.from('masters').select('*').order('sort_order'),
      supabase.from('team_members').select('id, name')
    ]);
    const masters = mastersRes.data || [];
    const team = teamRes.data || [];

    // Assignee — still a dropdown, but each name carries a checkbox so a shoot
    // can have several people on it.
    const assigneeBox  = document.getElementById('s-assignee-checks');
    const assigneeWrap = assigneeBox.closest('.ms-wrap');
    const assigneeBtn  = document.getElementById('s-assignee-trigger');
    const assigneeText = document.getElementById('s-assignee-text');
    const selectedAssignees = assigneeIds(shoot || {});
    const isExternal = !!shoot?.external_assignee;

    assigneeBox.innerHTML = team.map(m => `
      <label class="ms-option">
        <input type="checkbox" value="${m.id}" ${selectedAssignees.includes(m.id) ? 'checked' : ''}>
        <span>${m.name}</span>
      </label>
    `).join('') + `
      <label class="ms-option">
        <input type="checkbox" value="__external" ${isExternal ? 'checked' : ''}>
        <span>📷 External</span>
      </label>`;

    const extGroup = document.getElementById('s-external-group');
    const extInput = document.getElementById('s-external');
    extInput.value = shoot?.external_assignee || '';

    // The closed dropdown has to say who is on the shoot, since the ticks are
    // out of sight once the menu shuts.
    const syncAssignee = () => {
      const checked = Array.from(assigneeBox.querySelectorAll('input:checked'));
      const names = checked.map(c => c.nextElementSibling.textContent);
      assigneeText.textContent = names.length ? names.join(', ') : 'Select assignee…';
      assigneeBtn.classList.toggle('is-empty', names.length === 0);
      extGroup.classList.toggle('hidden', !checked.some(c => c.value === '__external'));
    };
    syncAssignee();
    closeMultiSelect(assigneeWrap);

    assigneeBtn.onclick = () => {
      const open = !assigneeWrap.classList.contains('is-open');
      if (open) openMultiSelect(assigneeWrap); else closeMultiSelect(assigneeWrap);
    };
    assigneeBox.onchange = syncAssignee;

    // Populate name suggestions from past shoots
    const { data: pastNames } = await supabase
      .from('shoots')
      .select('external_assignee, assignee_id')
      .or('assignee_id.eq.__external,assignee_id.eq.__outdoor');
    const uniqueNames = [...new Set((pastNames || []).map(s => s.external_assignee).filter(Boolean))].sort();
    const datalist = document.getElementById('s-external-suggestions');
    datalist.innerHTML = uniqueNames.map(n => `<option value="${n}">`).join('');

    // Department checkboxes
    const shootTypes = masters.filter(m => m.type === 'shoot_type');
    const departments = masters.filter(m => m.type === 'department');
    const selectedDepts = shoot?.departments || [];
    document.getElementById('s-dept-checks').innerHTML = departments.map(d => `
      <label class="check-label">
        <input type="checkbox" value="${d.label}" ${selectedDepts.includes(d.label) ? 'checked' : ''}>
        <span>${d.label}</span>
      </label>
    `).join('');

    // Per-department deliverable chips. `ticked` maps dept -> array of checked type labels.
    const perDeptHost = document.getElementById('s-type-per-dept');
    const perDeptCache = {};
    const renderPerDeptTypes = (depts, ticked) => {
      // Cache reflects the latest intent for every dept ever shown.
      Object.keys(ticked).forEach(d => { perDeptCache[d] = ticked[d]; });
      perDeptHost.innerHTML = depts.map(d => `
        <div class="per-dept-type-block" data-dept="${d}">
          <div class="per-dept-type-heading">${d}</div>
          <div class="checkbox-group" data-dept-types="${d}">
            ${shootTypes.map(t => `
              <label class="check-label">
                <input type="checkbox" value="${t.label}" data-dept="${d}" ${(ticked[d] || []).includes(t.label) ? 'checked' : ''}>
                <span>${t.label}</span>
              </label>
            `).join('')}
          </div>
        </div>
      `).join('');
    };

    // Initial ticks: per-cell where type_statuses is an object, else legacy CSV.
    const csvTypes = (shoot?.type || '').split(',').map(t => t.trim()).filter(Boolean);
    const initialTicked = {};
    selectedDepts.forEach(d => {
      initialTicked[d] = shootTypes.map(t => t.label).filter(tl => {
        const cell = shoot?.type_statuses?.[tl];
        if (cell && typeof cell === 'object') return cell[d] !== undefined;
        return csvTypes.includes(tl);
      });
    });
    renderPerDeptTypes(selectedDepts, initialTicked);

    document.querySelectorAll('#s-dept-checks input').forEach(cb => {
      cb.addEventListener('change', () => {
        const nowDepts = Array.from(document.querySelectorAll('#s-dept-checks input:checked')).map(c => c.value);
        const fromDom = {};
        perDeptHost.querySelectorAll('.per-dept-type-block').forEach(block => {
          fromDom[block.dataset.dept] = Array.from(block.querySelectorAll('input:checked')).map(c => c.value);
        });
        Object.keys(fromDom).forEach(d => { perDeptCache[d] = fromDom[d]; });
        const next = {};
        nowDepts.forEach(d => {
          if (d in fromDom) next[d] = fromDom[d];
          else if (d in perDeptCache) next[d] = perDeptCache[d];
          else next[d] = shootTypes.map(t => t.label);
        });
        renderPerDeptTypes(nowDepts, next);
      });
    });

    // Location
    const locations = masters.filter(m => m.type === 'location');
    const locationSel = document.getElementById('s-location');
    const currentLoc = shoot?.location || '';
    const locType = shoot?.location_type || 'indoor';
    locationSel.innerHTML =
      (!isEdit ? '<option value="">Select location…</option>' : '') +
      locations.map(l =>
        `<option value="${l.label}" ${locType === 'indoor' && currentLoc === l.label ? 'selected' : ''}>${l.label}</option>`
      ).join('') +
      `<option value="__outdoor" ${locType === 'outdoor' ? 'selected' : ''}>🌳 Outdoor (other)</option>`;

    const outdoorGroup = document.getElementById('s-outdoor-group');
    document.getElementById('s-outdoor').value = shoot?.outdoor_venue || '';
    outdoorGroup.classList.toggle('hidden', locType !== 'outdoor');
    locationSel.onchange = () => {
      outdoorGroup.classList.toggle('hidden', locationSel.value !== '__outdoor');
    };

    // Impromptu toggle
    const plannedBtn = document.getElementById('s-planned');
    const impromptuBtn = document.getElementById('s-impromptu');
    const isImpromptu = shoot?.is_impromptu || false;
    plannedBtn.classList.toggle('active', !isImpromptu);
    impromptuBtn.classList.toggle('active', isImpromptu);
    plannedBtn.onclick = () => { plannedBtn.classList.add('active'); impromptuBtn.classList.remove('active'); };
    impromptuBtn.onclick = () => { impromptuBtn.classList.add('active'); plannedBtn.classList.remove('active'); };

    // Status bar (edit only) — uses "edited" instead of "Edited"
    if (isEdit) {
      const statuses = ['Planned', 'Shot', 'edited', 'Posted'];
      statusBar.innerHTML = statuses.map(s =>
        `<button data-status="${s}" class="${shoot.status === s ? 'active-' + s : ''}">${s}</button>`
      ).join('');
      statusBar.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
          statusBar.querySelectorAll('button').forEach(b => b.className = '');
          btn.className = `active-${btn.dataset.status}`;
        });
      });
    }

    // Audit log
    if (isEdit) {
      const { data: logs } = await supabase
        .from('audit_log')
        .select('*')
        .eq('shoot_id', shoot.id)
        .order('created_at', { ascending: false })
        .limit(20);

      const logContainer = document.getElementById('s-audit-log');
      if (logContainer && logs?.length) {
        logContainer.innerHTML = `
          <label>Activity Log</label>
          <div class="audit-log-list">
            ${logs.map(l => {
              const time = new Date(l.created_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
              return `<div class="audit-row">
                <span class="audit-who">${l.member_name}</span>
                <span class="audit-what">${l.type_name}${l.department ? ' · ' + l.department : ''}: ${l.from_status} → ${l.to_status}</span>
                <span class="audit-when">${time}</span>
              </div>`;
            }).join('')}
          </div>
        `;
      } else if (logContainer) {
        logContainer.innerHTML = '';
      }
    }

    overlay.classList.remove('hidden');
    openedAt = Date.now();
    } catch (err) {
      console.error('Modal open error:', err);
      overlay.classList.add('hidden');
      window.dispatchEvent(new CustomEvent('toast', { detail: 'Error loading shoot details' }));
    } finally {
      isOpening = false;
    }
  }

  // Save
  document.getElementById('modal-save').addEventListener('click', async () => {
    const saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    try {
    const date     = document.getElementById('s-date').value;
    const time     = document.getElementById('s-time').value || null;
    const session  = document.getElementById('s-session').value || null;
    const client   = document.getElementById('s-client').value.trim();
    const requested_by = document.getElementById('s-requested-by').value.trim();
    const notes    = document.getElementById('s-notes').value.trim();
    const picked = Array.from(document.querySelectorAll('#s-assignee-checks input:checked')).map(c => c.value);
    const wantsExternal = picked.includes('__external');
    // assignee_id trails the list as the first person, so the Sheets sync and
    // anything else still reading the single column keeps working.
    const assignee_ids = picked.filter(v => v !== '__external');
    const assignee_id = assignee_ids[0] || null;
    const external_assignee = wantsExternal ? document.getElementById('s-external').value.trim() : '';

    if (!date) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }
    if (!client) { alert('Please enter a function name'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }

    if (!requested_by) { alert('Please enter Requested By (Sales Person)'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }
    if (!picked.length) { alert('Please select at least one assignee'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }
    if (wantsExternal && !external_assignee) { alert('Please enter the external person\'s name'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }

    const deptChecks = document.querySelectorAll('#s-dept-checks input:checked');
    const departments = Array.from(deptChecks).map(c => c.value);
    if (departments.length === 0) { alert('Please select at least one department'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }

    // Per-dept: { [dept]: [typeNames...] } from the ticked boxes in each block
    const perDeptTypes = {};
    departments.forEach(d => {
      const block = document.querySelector(`#s-type-per-dept .per-dept-type-block[data-dept="${d}"]`);
      perDeptTypes[d] = block ? Array.from(block.querySelectorAll('input:checked')).map(c => c.value) : [];
    });
    for (const d of departments) {
      if (!perDeptTypes[d].length) { alert(`Select at least one deliverable for ${d}`); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }
    }
    // Union across depts -> legacy shoot-wide `type` CSV
    const types = [...new Set(departments.flatMap(d => perDeptTypes[d]))];
    const type = types.join(',');

    const locationSel = document.getElementById('s-location');
    const locVal = locationSel.value;
    if (!locVal) { alert('Please select a location'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }
    const location_type = locVal === '__outdoor' ? 'outdoor' : 'indoor';
    const location = location_type === 'outdoor' ? '' : locVal;
    const outdoor_venue = location_type === 'outdoor' ? document.getElementById('s-outdoor').value.trim() : '';
    if (location_type === 'outdoor' && !outdoor_venue) { alert('Please enter the outdoor venue name'); saveBtn.disabled = false; saveBtn.textContent = 'Save'; return; }

    const is_impromptu = document.getElementById('s-impromptu').classList.contains('active');

    let status = 'Planned';
    let userChangedStatus = false;
    if (editedShoot) {
      const activeStatus = statusBar.querySelector('button[class^="active-"]');
      status = activeStatus?.dataset.status || editedShoot.status;
      userChangedStatus = status !== editedShoot.status;
    }

    // Only (type, dept) cells that are ticked get written; the rest are not applicable.
    let type_statuses = {};
    types.forEach(t => {
      type_statuses[t] = {};
      departments.forEach(d => {
        if (!perDeptTypes[d].includes(t)) return;
        if (editedShoot && editedShoot.type_statuses) {
          if (userChangedStatus) {
            type_statuses[t][d] = status;
          } else {
            const existing = getDeptStatuses(editedShoot, t);
            type_statuses[t][d] = existing[d] || status;
          }
        } else {
          type_statuses[t][d] = status;
        }
      });
    });

    const overallStatus = editedShoot
      ? getOverallStatus({ type_statuses, departments })
      : 'Planned';

    const row = { date, time, session, type, client, requested_by, location, notes, assignee_id, assignee_ids, external_assignee, status: overallStatus, departments, location_type, outdoor_venue, is_impromptu, type_statuses };

    if (editedShoot) {
      const { data: updated } = await supabase.from('shoots').update(row).eq('id', editedShoot.id).select().single();

      // Log status changes per (type, department) pair
      const newTS = type_statuses || {};
      const me = getMember();
      for (const t of Object.keys(newTS)) {
        const oldDeptStatuses = getDeptStatuses(editedShoot, t);
        const newDeptStatuses = newTS[t];
        for (const d of Object.keys(newDeptStatuses)) {
          // A newly added deliverable/department has no old status; its first
          // status is still a real change and belongs in the log.
          if (oldDeptStatuses[d] !== newDeptStatuses[d]) {
            await supabase.from('audit_log').insert({
              shoot_id: editedShoot.id,
              member_id: me?.id,
              member_name: me?.name || 'Unknown',
              type_name: t,
              department: d,
              from_status: oldDeptStatuses[d] || null,
              to_status: newDeptStatuses[d]
            });
          }
        }
      }

      // Cells that existed before but were unticked now are logged as removed
      {
        const oldTS = editedShoot.type_statuses || {};
        for (const t of Object.keys(oldTS)) {
          const oldDeptStatuses = getDeptStatuses(editedShoot, t);
          const newDeptStatuses = (type_statuses || {})[t] || {};
          for (const d of Object.keys(oldDeptStatuses)) {
            if (d === 'undefined') continue;
            if (oldDeptStatuses[d] && !(d in newDeptStatuses)) {
              await supabase.from('audit_log').insert({
                shoot_id: editedShoot.id,
                member_id: me?.id,
                member_name: me?.name || 'Unknown',
                type_name: t,
                department: d,
                from_status: oldDeptStatuses[d],
                to_status: 'removed'
              });
            }
          }
        }
      }

      // Sync to Google Sheets
      if (updated) {
        const teamRes = await supabase.from('team_members').select('id, name');
        const team = teamRes.data || [];
        updated.assignee_name = assigneeLabel(updated, team, '');
        syncShoot(updated, 'upsert');
      }

      window.dispatchEvent(new CustomEvent('toast', { detail: 'Shoot updated' }));
    } else {
      row.created_by = getMember()?.id || null;
      const { data: inserted } = await supabase.from('shoots').insert(row).select().single();

      // Sync to Google Sheets
      if (inserted) {
        const teamRes = await supabase.from('team_members').select('id, name');
        const team = teamRes.data || [];
        inserted.assignee_name = assigneeLabel(inserted, team, '');
        syncShoot(inserted, 'upsert');
      }

      window.dispatchEvent(new CustomEvent('toast', { detail: 'Shoot added' }));
    }

    saveBtn.disabled = false;
    saveBtn.textContent = 'Save';
    close();
    pages[currentPage]();
    } catch (err) {
      console.error('Save error:', err);
      window.dispatchEvent(new CustomEvent('toast', { detail: 'Error saving: ' + (err.message || 'unknown') }));
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save';
    }
  });

  // Delete
  deleteBtn.addEventListener('click', async () => {
    if (!editedShoot || !isAdmin()) return;
    try {
      const { data: linked, error: linkedErr } = await supabase.from('shoot_requests')
        .select('id, requested_by, status').eq('shoot_id', editedShoot.id);
      if (linkedErr) throw linkedErr;
      const n = linked?.length || 0;
      const linkedIds = (linked || []).map(r => r.id);
      const msg = n ? `Delete this shoot?\n\n⚠️ ${n} linked request(s) will be re-opened to Pending.` : 'Delete this shoot?';
      if (!confirm(msg)) return;
      let warned = false;

      const me = getMember();
      // Delete the shoot FIRST so RLS blocks (non-admin, stale cached is_admin)
      // surface before we touch audit_log or reopen requests. Requires FK
      // audit_log.shoot_id ON DELETE SET NULL so the shoot_deleted row survives.
      const { data: deleted, error: delErr } = await supabase.from('shoots')
        .delete().eq('id', editedShoot.id).select('id');
      if (delErr) throw delErr;
      if (!deleted?.length) throw new Error('Delete blocked (RLS). You may not have admin rights.');

      const { error: auditErr } = await supabase.from('audit_log').insert({
        shoot_id: null,
        member_id: me?.id,
        member_name: me?.name,
        type_name: `[deleted shoot ${editedShoot.id.slice(0,8)}]`,
        department: null,
        from_status: editedShoot.status || null,
        to_status: 'Deleted'
      });
      if (auditErr) {
        console.error('Audit log for delete failed:', auditErr);
        window.dispatchEvent(new CustomEvent('toast', { detail: `⚠️ Shoot deleted but audit entry failed: ${auditErr.message}` }));
        warned = true;
      }

      let reopenOk = true;
      if (n) {
        const { error: reopenErr } = await supabase.from('shoot_requests')
          .update({ status: 'pending', shoot_id: null, reviewed_by: null, reviewed_at: null })
          .in('id', linkedIds);
        if (reopenErr) {
          console.error('Reopen requests failed:', reopenErr);
          window.dispatchEvent(new CustomEvent('toast', { detail: `⚠️ Shoot deleted but ${n} linked request(s) NOT re-opened: ${reopenErr.message}` }));
          reopenOk = false;
          warned = true;
        }
      }
      syncShoot(editedShoot, 'delete');
      close();
      pages[currentPage]();
      if (!warned) {
        window.dispatchEvent(new CustomEvent('toast', { detail: n && reopenOk ? `Shoot deleted. ${n} request(s) re-opened.` : 'Shoot deleted.' }));
      }
    } catch (err) {
      console.error('Delete error:', err);
      window.dispatchEvent(new CustomEvent('toast', { detail: 'Error deleting: ' + (err.message || 'unknown') }));
    }
  });

  // Custom events
  window.addEventListener('open-shoot', (e) => open(e.detail));
  window.addEventListener('new-shoot', (e) => open(null, e.detail));
}

// ===== TOAST =====
function setupToast() {
  const queue = [];
  let showing = false;
  let hideTimer = null;
  let gapTimer = null;
  const el = document.getElementById('toast');

  const unpack = (detail) => {
    if (typeof detail === 'string') return { message: detail, priority: false };
    return { message: detail?.message || '', priority: !!detail?.priority };
  };

  const show = (message) => {
    showing = true;
    el.textContent = message;
    el.classList.remove('hidden');
    hideTimer = setTimeout(() => {
      hideTimer = null;
      el.classList.add('hidden');
      gapTimer = setTimeout(() => {
        gapTimer = null;
        showNext();
      }, 250);
    }, 2500);
  };

  const showNext = () => {
    if (!queue.length) { showing = false; return; }
    show(queue.shift());
  };

  window.addEventListener('toast', (e) => {
    const { message, priority } = unpack(e.detail);
    if (!message) return;
    if (priority) {
      queue.length = 0;
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      if (gapTimer) { clearTimeout(gapTimer); gapTimer = null; }
      show(message);
      return;
    }
    queue.push(message);
    if (!showing) showNext();
  });
}

// ===== SERVICE WORKER =====
function registerSW() {
  if (!('serviceWorker' in navigator)) return;

  navigator.serviceWorker.register('./service-worker.js').then(reg => {
    setInterval(() => reg.update(), 2 * 60000);

    reg.addEventListener('updatefound', () => {
      const newWorker = reg.installing;
      if (!newWorker) return;

      newWorker.addEventListener('statechange', () => {
        if (newWorker.state === 'activated' && navigator.serviceWorker.controller) {
          window.dispatchEvent(new CustomEvent('toast', { detail: 'App updated — reloading…' }));
          setTimeout(() => location.reload(), 800);
        }
      });
    });
  }).catch(console.error);
}

function setupPullToRefresh() {
  const main = document.getElementById('main-content');
  if (!main) return;

  let startY = 0;
  let pulling = false;
  let refreshing = false;

  main.addEventListener('touchstart', (e) => {
    if (main.scrollTop === 0 && !refreshing) {
      startY = e.touches[0].clientY;
      pulling = true;
    }
  }, { passive: true });

  main.addEventListener('touchmove', (e) => {
    if (!pulling || refreshing) return;
    const indicator = document.getElementById('pull-refresh');
    if (!indicator) return;
    const diff = e.touches[0].clientY - startY;
    if (diff > 30 && main.scrollTop === 0) {
      indicator.classList.add('visible');
      e.preventDefault();
    } else {
      indicator.classList.remove('visible');
    }
  }, { passive: false });

  main.addEventListener('touchend', async () => {
    if (!pulling || refreshing) return;
    pulling = false;
    const indicator = document.getElementById('pull-refresh');
    if (!indicator) return;
    if (indicator.classList.contains('visible')) {
      refreshing = true;
      indicator.classList.remove('visible');
      indicator.classList.add('refreshing');
      indicator.querySelector('span').textContent = '';
      navigator.serviceWorker?.getRegistration().then(reg => reg?.update()).catch(() => {});
      try {
        const raceTimeout = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000));
        await Promise.race([pages[currentPage](), raceTimeout]);
      } catch (err) {
        console.error('Refresh error:', err);
        window.dispatchEvent(new CustomEvent('toast', { detail: 'Refresh timed out — try again' }));
      }
      setTimeout(() => {
        indicator.classList.remove('refreshing');
        indicator.querySelector('span').textContent = '↻ Release to refresh';
        refreshing = false;
      }, 500);
    }
  });
}

// ===== PUSH NOTIFICATIONS =====
// iOS only exposes Notification/PushManager inside a Home-Screen-installed PWA,
// and only ever shows the permission prompt from a real user gesture.
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.navigator.standalone === true
  || window.matchMedia('(display-mode: standalone)').matches;
const pushSupported = () => 'serviceWorker' in navigator
  && 'PushManager' in window && 'Notification' in window;

async function subscribePush({ interactive = false } = {}) {
  if (!pushSupported()) return 'unsupported';

  try {
    let permission = Notification.permission;

    // Never prompt outside a user gesture: iOS silently refuses and the
    // permission is stuck on 'default' forever after.
    if (permission === 'default') {
      if (!interactive) return 'default';
      permission = await Notification.requestPermission();
    }
    if (permission !== 'granted') return permission;

    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();

    if (!sub) {
      const key = Uint8Array.from(atob(VAPID_PUBLIC_KEY.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key
      });
    }

    const member = getMember();
    if (!member) return 'granted';

    const json = sub.toJSON();
    // Check the error: a rejected write (e.g. RLS) would otherwise fail silently
    // and the device would simply never receive anything.
    const { error } = await supabase.from('push_subscriptions').upsert({
      member_id: member.id,
      endpoint: json.endpoint,
      p256dh: json.keys.p256dh,
      auth: json.keys.auth
    }, { onConflict: 'endpoint' });
    if (error) {
      console.error('Push subscription could not be saved:', error);
      return 'save-failed';
    }
    return 'granted';
  } catch (err) {
    console.warn('Push subscription failed:', err);
    return 'error';
  }
}

// Banner that turns notifications on from a real tap, and tells iOS users in a
// Safari tab why push can't work until the app is on the Home Screen.
function setupNotifBanner() {
  const banner = document.getElementById('notif-banner');
  if (!banner) return;

  const textEl = banner.querySelector('.notif-banner-text');
  const actionBtn = banner.querySelector('.notif-banner-btn');
  const dismissBtn = banner.querySelector('.notif-banner-dismiss');

  const hide = () => banner.classList.add('hidden');
  const show = (text, btnLabel) => {
    if (!textEl || !actionBtn) return;
    textEl.textContent = text;
    actionBtn.textContent = btnLabel || '';
    actionBtn.classList.toggle('hidden', !btnLabel);
    banner.classList.remove('hidden');
  };

  dismissBtn?.addEventListener('click', () => {
    hide();
    try { sessionStorage.setItem('st_notif_dismissed', '1'); } catch {}
  });

  const refresh = () => {
    try { if (sessionStorage.getItem('st_notif_dismissed')) return hide(); } catch {}

    // iOS: push exists only inside an installed Home Screen app.
    if (isIOS() && !isStandalone()) {
      return show('To get notifications on iPhone, tap Share → "Add to Home Screen", then open the app from there.', '');
    }
    if (!pushSupported()) return hide();
    if (Notification.permission === 'granted') return hide();
    if (Notification.permission === 'denied') {
      return show(isIOS()
        ? 'Notifications are blocked. Turn them on in Settings → Notifications → Shoot Tracker.'
        : 'Notifications are blocked in your browser settings.', '');
    }
    show('Turn on notifications to get shoot reminders.', 'Enable');
  };

  actionBtn.addEventListener('click', async () => {
    actionBtn.disabled = true;
    const result = await subscribePush({ interactive: true });
    actionBtn.disabled = false;
    if (result === 'granted') {
      hide();
      window.dispatchEvent(new CustomEvent('toast', { detail: 'Notifications enabled' }));
    } else if (result === 'save-failed') {
      show('Could not save your device for notifications. Please tell an admin.', 'Retry');
    } else {
      refresh();
    }
  });

  refresh();
}

// ===== BOOT =====
init();
