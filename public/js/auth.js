// Remembers an explicit "Log out" so demo mode doesn't silently sign the user back in on refresh
const LOGGED_OUT_FLAG = 'wayfare_logged_out';

const AuthState = {
  currentUser: null,
  activeRole: null,
  demoMode: false,
  demoPersonas: {},

  init() {
    this.bindEvents();
  },

  bindEvents() {
    const loginForm = document.getElementById('form-login');
    const registerForm = document.getElementById('form-register');

    document.getElementById('btn-open-auth-modal').addEventListener('click', () => this.openAuthModal('login'));
    document.getElementById('btn-logout').addEventListener('click', async () => {
      await this.logout();
      showToast('You have been logged out.', 'info');
    });
    document.getElementById('user-pill').addEventListener('click', () => this.openAccountModal());
    document.getElementById('form-profile').addEventListener('submit', (e) => {
      e.preventDefault();
      this.saveProfile();
    });
    document.getElementById('form-password').addEventListener('submit', (e) => {
      e.preventDefault();
      this.changePassword();
    });

    document.querySelectorAll('[data-auth-view]').forEach(btn => {
      btn.addEventListener('click', () => this.openAuthModal(btn.getAttribute('data-auth-view')));
    });

    document.querySelectorAll('.btn-persona').forEach(btn => {
      btn.addEventListener('click', async () => {
        const role = btn.getAttribute('data-role');
        await this.loginPersona(role);
        location.hash = role === 'owner' ? '#/owner' : role === 'admin' ? '#/admin' : '#/explore';
      });
    });

    // Keep open browser tabs in sync when another tab signs out, signs in or switches demo personas
    window.addEventListener('storage', async (e) => {
      if (e.key !== 'wayfare_token') return;
      if (!e.newValue) {
        this.currentUser = null;
        this.activeRole = null;
        this.updateUI();
        window.dispatchEvent(new CustomEvent('auth:changed', { detail: null }));
        return;
      }
      await this.refreshUser();
      window.dispatchEvent(new CustomEvent('auth:changed', { detail: this.currentUser }));
    });

    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = document.getElementById('btn-submit-login');
      submitBtn.disabled = true;
      try {
        const res = await API.post('/auth/login', {
          email: document.getElementById('login-email').value.trim(),
          password: document.getElementById('login-password').value
        });
        this.setSession(res.token, res.user);
        loginForm.reset();
        Modal.close('auth-modal');
        showToast(`Welcome back, ${res.user.name}!`, 'success');
      } catch (err) {
        showToast(`Sign in failed: ${err.message}`, 'error');
      } finally {
        submitBtn.disabled = false;
      }
    });

    registerForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = document.getElementById('btn-submit-register');
      submitBtn.disabled = true;
      try {
        const res = await API.post('/auth/register', {
          name: document.getElementById('register-name').value.trim(),
          email: document.getElementById('register-email').value.trim(),
          phone: document.getElementById('register-phone').value.trim(),
          password: document.getElementById('register-password').value,
          role: document.getElementById('register-role').value
        });
        this.setSession(res.token, res.user);
        registerForm.reset();
        Modal.close('auth-modal');
        if (res.user.role === 'owner') {
          showToast('Account created. An admin will review your fleet partner application.', 'success');
          location.hash = '#/owner';
        } else {
          showToast('Account created. Next step: verify your CNIC and licence to start booking.', 'success');
          location.hash = '#/bookings';
        }
      } catch (err) {
        showToast(`Sign up failed: ${err.message}`, 'error');
      } finally {
        submitBtn.disabled = false;
      }
    });
  },

  openAuthModal(view = 'login') {
    const isLogin = view === 'login';
    document.getElementById('form-login').hidden = !isLogin;
    document.getElementById('form-register').hidden = isLogin;
    document.getElementById('auth-modal-title').textContent = isLogin ? 'Sign in to WayFare' : 'Create your WayFare account';
    document.querySelectorAll('[data-auth-view]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-auth-view') === view);
    });
    Modal.open('auth-modal');
  },

  // Ask the server whether the 1-click demo persona switcher is enabled (DEMO_MODE)
  async loadConfig() {
    try {
      const res = await API.get('/auth/config');
      this.demoMode = Boolean(res.demo_mode);
      this.demoPersonas = res.demo_personas || {};
    } catch (err) {
      this.demoMode = false;
    }
    document.getElementById('persona-bar').hidden = !this.demoMode;
  },

  isSignedIn() {
    return Boolean(this.currentUser);
  },

  setSession(token, user) {
    API.setToken(token);
    localStorage.removeItem(LOGGED_OUT_FLAG);
    this.currentUser = user;
    this.activeRole = user.role;
    this.updateUI();
    window.dispatchEvent(new CustomEvent('auth:changed', { detail: user }));
  },

  // Demo personas log in server-side by role; no credentials are shipped to the browser
  async loginPersona(roleKey) {
    try {
      const res = await API.post('/auth/demo-login', { role: roleKey });
      this.setSession(res.token, res.user);
      showToast(`Signed in as ${res.user.name}`, 'success');
    } catch (err) {
      showToast(`Login failed: ${err.message}`, 'error');
    }
  },

  // Ends the session on the server too (best effort: signing out locally must work even when offline)
  async logout() {
    if (API.getToken()) {
      try {
        await API.post('/auth/logout');
      } catch (err) {
        // the token is dropped below either way
      }
    }
    API.setToken(null);
    localStorage.setItem(LOGGED_OUT_FLAG, '1');
    this.currentUser = null;
    this.activeRole = null;
    this.updateUI();
    window.dispatchEvent(new CustomEvent('auth:changed', { detail: null }));
  },

  openAccountModal() {
    const user = this.currentUser;
    if (!user) return;
    document.getElementById('account-email').value = user.email;
    document.getElementById('account-name').value = user.name;
    document.getElementById('account-phone').value = user.phone || '';
    document.getElementById('form-password').reset();
    document.getElementById('profile-form-error').hidden = true;
    document.getElementById('password-form-error').hidden = true;
    Modal.open('account-modal');
  },

  async saveProfile() {
    const errorEl = document.getElementById('profile-form-error');
    const btn = document.getElementById('btn-save-profile');
    btn.disabled = true;
    try {
      const res = await API.put('/auth/profile', {
        name: document.getElementById('account-name').value.trim(),
        phone: document.getElementById('account-phone').value.trim()
      });
      errorEl.hidden = true;
      this.currentUser = { ...this.currentUser, ...res.user };
      this.updateUI();
      showToast('Your details have been saved.', 'success');
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  },

  async changePassword() {
    const errorEl = document.getElementById('password-form-error');
    const current = document.getElementById('account-current-password').value;
    const next = document.getElementById('account-new-password').value;
    const repeat = document.getElementById('account-confirm-password').value;
    const showError = (message) => {
      errorEl.textContent = message;
      errorEl.hidden = false;
    };
    if (!current) return showError('Enter your current password.');
    if (next.length < 8) return showError('The new password must be at least 8 characters.');
    if (next !== repeat) return showError('The two new passwords do not match.');

    const btn = document.getElementById('btn-change-password');
    btn.disabled = true;
    try {
      const res = await API.post('/auth/change-password', { current_password: current, new_password: next });
      // The old token stopped working; keep this device signed in with the new one
      API.setToken(res.token);
      this.currentUser = { ...this.currentUser, ...res.user };
      document.getElementById('form-password').reset();
      errorEl.hidden = true;
      Modal.close('account-modal');
      showToast(res.message, 'success');
    } catch (err) {
      showError(err.message);
    } finally {
      btn.disabled = false;
    }
  },

  // Re-reads the signed-in user (e.g. after KYC approval or owner approval). Returns true if signed in.
  async refreshUser() {
    if (!API.getToken()) return false;
    try {
      const res = await API.get('/auth/me');
      const changed = JSON.stringify(res.user) !== JSON.stringify(this.currentUser);
      this.currentUser = res.user;
      this.activeRole = res.user.role;
      if (changed) this.updateUI();
      return true;
    } catch (err) {
      // Only a rejected token ends the session: expired, forged, signed with an old secret, or the account is gone.
      // Anything else (no connection, rate limit, server error) is temporary, so the token is kept.
      if (err.status === 401 || err.status === 403) {
        API.setToken(null);
        this.currentUser = null;
        this.activeRole = null;
        this.updateUI();
        return false;
      }
      return this.isSignedIn();
    }
  },

  async checkCurrentSession() {
    if (await this.refreshUser()) return;

    // The session could not be checked but the token was not rejected: don't replace it with a demo login
    if (API.getToken()) {
      this.updateUI();
      return;
    }

    // Demo mode: land evaluators in a working session on their first visit, but respect an explicit logout
    if (this.demoMode && !localStorage.getItem(LOGGED_OUT_FLAG)) {
      await this.loginPersona('customer');
      return;
    }
    this.updateUI();
  },

  roleLabel(user) {
    if (user.role === 'admin') return 'Platform admin';
    if (user.role === 'owner') return user.owner_status === 'approved' ? 'Fleet partner' : 'Fleet partner (pending approval)';
    if (user.kyc_status === 'verified') return 'Verified customer';
    if (user.kyc_status === 'pending') return 'ID check pending';
    if (user.kyc_status === 'rejected') return 'ID check failed';
    return 'ID not verified';
  },

  updateUI() {
    const user = this.currentUser;

    document.getElementById('btn-open-auth-modal').hidden = Boolean(user);
    document.getElementById('user-pill').hidden = !user;
    document.getElementById('btn-logout').hidden = !user;
    document.getElementById('notif-wrapper').hidden = !user;

    if (user) {
      document.getElementById('user-display-name').textContent = user.name;
      const roleEl = document.getElementById('user-display-role');
      roleEl.textContent = this.roleLabel(user);
      roleEl.className = `user-role-badge badge-${user.role}`;
      document.getElementById('user-avatar').textContent =
        user.name.split(' ').filter(Boolean).map(n => n[0]).join('').slice(0, 2).toUpperCase();
    }

    // Highlight a persona only when that exact demo account is the one signed in
    const signedInEmail = user ? user.email : null;
    document.querySelectorAll('.btn-persona').forEach(btn => {
      btn.classList.toggle('active', Boolean(signedInEmail) && this.demoPersonas[btn.getAttribute('data-role')] === signedInEmail);
    });

    // Role-specific tabs
    document.getElementById('nav-owner-tab').hidden = !(this.activeRole === 'owner' || this.activeRole === 'admin');
    document.getElementById('nav-admin-tab').hidden = this.activeRole !== 'admin';
  }
};
