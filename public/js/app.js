// Hash routes (#/explore, #/bookings, #/owner, #/admin) so refresh, links and the back button work
const ROUTES = {
  explore: { allowed: () => true, load: () => {} },
  bookings: { allowed: () => true, load: () => { BookingModule.fetchMyBookings(); KYCModule.fetchStatus(); } },
  owner: { allowed: () => ['owner', 'admin'].includes(AuthState.activeRole), load: () => OwnerDashboardModule.loadDashboard() },
  admin: { allowed: () => AuthState.activeRole === 'admin', load: () => AdminDashboardModule.loadDashboard() }
};

const Router = {
  current: null,

  routeFromHash() {
    const match = location.hash.match(/^#\/?([a-z]+)/);
    // Object.hasOwn, not ROUTES[name]: "#/constructor" or "#/toString" would otherwise match built-in object properties
    return match && Object.hasOwn(ROUTES, match[1]) ? match[1] : 'explore';
  },

  render({ scroll = true } = {}) {
    let route = this.routeFromHash();
    if (!ROUTES[route].allowed()) {
      route = 'explore';
      history.replaceState(null, '', '#/explore');
    }

    document.querySelectorAll('[data-route-pane]').forEach(pane => {
      pane.classList.toggle('active', pane.getAttribute('data-route-pane') === route);
    });
    document.querySelectorAll('.nav-tab').forEach(tab => {
      const isActive = tab.getAttribute('data-route') === route;
      tab.classList.toggle('active', isActive);
      if (isActive) {
        tab.setAttribute('aria-current', 'page');
        // On phones the tab strip scrolls sideways; keep the current tab visible
        const strip = tab.parentElement;
        if (strip.scrollWidth > strip.clientWidth) {
          strip.scrollLeft = tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2;
        }
      } else {
        tab.removeAttribute('aria-current');
      }
    });

    // The hero and search only belong to Browse Fleet; elsewhere they would push the content off-screen
    document.getElementById('hero-banner').hidden = route !== 'explore';

    if (scroll && route !== this.current) window.scrollTo({ top: 0 });
    this.current = route;
    ROUTES[route].load();
  }
};

document.addEventListener('DOMContentLoaded', async () => {
  Modal.init();
  AuthState.init();
  CarsModule.init();
  BookingModule.init();
  KYCModule.init();
  NotificationsModule.init();
  OwnerDashboardModule.init();
  AdminDashboardModule.init();
  AIChatModule.init();

  window.addEventListener('hashchange', () => Router.render());

  // Sign-in, sign-out and persona switches change which tabs are allowed and what they show
  window.addEventListener('auth:changed', () => {
    NotificationsModule.refresh();
    CarsModule.fetchCars();
    Router.current = null;
    Router.render();
  });

  await AuthState.loadConfig();
  await AuthState.checkCurrentSession();
  await CarsModule.loadHubs();
  Router.render({ scroll: false });
  CarsModule.fetchCars();
  NotificationsModule.refresh();

  // Keep status badges (ID check, owner approval, notifications) fresh without reloading
  setInterval(async () => {
    // A stored token without a loaded user means the session check failed temporarily (server restarting, network
    // blip); keep trying so the user is signed back in without reloading.
    if (!API.getToken() || document.hidden) return;
    const wasSignedIn = AuthState.isSignedIn();
    await AuthState.refreshUser();
    if (!wasSignedIn && AuthState.isSignedIn()) {
      window.dispatchEvent(new CustomEvent('auth:changed', { detail: AuthState.currentUser }));
      return; // the auth:changed handler refreshes notifications
    }
    NotificationsModule.refresh();
  }, 60 * 1000);
});
