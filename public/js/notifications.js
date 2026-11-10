// Bell menu with the signed-in user's notifications (booking confirmations, ID and partner decisions).
// "Unread" is tracked per user in this browser by the time the panel was last opened.
const NotificationsModule = {
  items: [],

  init() {
    const bell = document.getElementById('btn-notifications');
    const panel = document.getElementById('notif-panel');

    bell.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = panel.hidden;
      panel.hidden = !opening;
      bell.setAttribute('aria-expanded', String(opening));
      if (opening) this.markAllSeen();
    });
    document.addEventListener('click', (e) => {
      if (!panel.hidden && !e.target.closest('#notif-wrapper')) this.closePanel();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.closePanel();
    });
  },

  closePanel() {
    document.getElementById('notif-panel').hidden = true;
    document.getElementById('btn-notifications').setAttribute('aria-expanded', 'false');
  },

  seenKey() {
    return `wayfare_notifs_seen_${AuthState.currentUser ? AuthState.currentUser.id : 'anon'}`;
  },

  markAllSeen() {
    if (this.items.length) localStorage.setItem(this.seenKey(), this.items[0].sent_at);
    this.renderCount();
  },

  renderCount() {
    const lastSeen = localStorage.getItem(this.seenKey()) || '';
    const unread = this.items.filter(n => n.sent_at > lastSeen).length;
    const badge = document.getElementById('notif-count');
    badge.textContent = unread > 9 ? '9+' : String(unread);
    badge.hidden = unread === 0;
  },

  async refresh() {
    if (!AuthState.isSignedIn()) {
      this.items = [];
      this.closePanel();
      return;
    }
    try {
      const res = await API.get('/notifications/my');
      this.items = res.notifications || [];
    } catch (err) {
      return;
    }

    const list = document.getElementById('notif-list');
    list.innerHTML = this.items.length
      ? this.items.map(n => `
          <div class="notif-item">
            <div class="notif-title">${escapeHTML(n.title)}</div>
            <div class="notif-body">${escapeHTML(n.body)}</div>
            <div class="notif-time">${n.channel === 'sns_sms' ? 'SMS' : 'Email'} • ${escapeHTML(formatDateTime(n.sent_at))}</div>
          </div>`).join('')
      : '<div class="notif-empty">No notifications yet.</div>';
    this.renderCount();
  }
};
