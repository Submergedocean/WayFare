const AdminDashboardModule = {
  queue: [],
  // Object URLs for the documents currently shown; revoked when the viewer closes
  docObjectURLs: [],

  init() {
    const viewer = document.getElementById('admin-doc-viewer-modal');
    viewer.addEventListener('modal:closed', () => {
      const toRevoke = this.docObjectURLs;
      this.docObjectURLs = [];
      // Delay revoking object URLs so a PDF just opened in a separate tab can finish loading/printing
      setTimeout(() => toRevoke.forEach(url => URL.revokeObjectURL(url)), 60 * 1000);
    });

    document.getElementById('admin-kyc-table-body').addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-inspect-doc');
      if (btn) this.openInspectModal(btn.getAttribute('data-kyc-id'));
    });

    document.getElementById('admin-owner-applications-body').addEventListener('click', (e) => {
      const approve = e.target.closest('.btn-approve-owner');
      if (approve) this.reviewOwner(approve.getAttribute('data-user-id'), 'approve');
      const reject = e.target.closest('.btn-reject-owner');
      if (reject) this.showOwnerRejectForm(reject.closest('tr'), reject.getAttribute('data-user-id'));
    });
  },

  async loadDashboard() {
    await Promise.all([this.fetchOverviewStats(), this.fetchOwnerApplications(), this.fetchKYCQueue(), this.fetchAuditLogs()]);
  },

  async fetchOverviewStats() {
    try {
      const s = (await API.get('/admin/overview')).stats;
      const set = (id, text) => { document.getElementById(id).textContent = text; };
      set('admin-stat-volume', formatPKR(s.total_platform_volume_pkr));
      set('admin-stat-volume-sub', `${formatPKR(s.upcoming_volume_pkr)} more in upcoming trips`);
      set('admin-stat-users', s.total_users);
      set('admin-stat-user-breakdown', `${s.customers_count} customers • ${s.owners_count} fleet partners`);
      set('admin-stat-active-trips', s.active_bookings);
      set('admin-stat-upcoming-trips', `${s.upcoming_bookings} upcoming ${s.upcoming_bookings === 1 ? 'trip' : 'trips'}${s.overdue_bookings ? ` • ${s.overdue_bookings} overdue` : ''}`);
      set('admin-stat-kyc-pending', s.pending_kyc_verifications + s.pending_owner_applications);
      set('admin-stat-review-sub', `${s.pending_kyc_verifications} ID checks • ${s.pending_owner_applications} partner applications`);
    } catch (err) {
      showToast(`Could not load platform figures: ${err.message}`, 'error');
    }
  },

  async fetchOwnerApplications() {
    const tbody = document.getElementById('admin-owner-applications-body');
    try {
      const applications = (await API.get('/admin/owner-applications')).applications || [];
      document.getElementById('owner-applications-badge').textContent = `${applications.length} pending`;

      if (!applications.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-center muted">No applications waiting.</td></tr>';
        return;
      }

      tbody.innerHTML = applications.map(a => `
        <tr>
          <td><div class="cell-strong">${escapeHTML(a.name)}</div><small class="muted">${escapeHTML(a.email)}</small></td>
          <td>${escapeHTML(a.phone)}</td>
          <td>${escapeHTML(String(a.kyc_status).replace('_', ' '))}</td>
          <td>${escapeHTML(formatDateTime(a.created_at))}</td>
          <td class="cell-actions">
            <button type="button" class="btn btn-sm btn-primary btn-approve-owner" data-user-id="${escapeHTML(a.id)}">Approve</button>
            <button type="button" class="btn btn-sm btn-danger btn-reject-owner" data-user-id="${escapeHTML(a.id)}">Reject</button>
          </td>
        </tr>`).join('');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center">Could not load applications: ${escapeHTML(err.message)}</td></tr>`;
    }
  },

  // Replaces the action cell with a reason field, so rejections always explain why
  showOwnerRejectForm(row, userId) {
    const cell = row.querySelector('.cell-actions');
    cell.innerHTML = `
      <form class="inline-reason">
        <input type="text" maxlength="300" placeholder="Reason (sent to the applicant)" aria-label="Rejection reason" required>
        <button type="submit" class="btn btn-sm btn-danger">Reject</button>
        <button type="button" class="btn btn-sm btn-secondary" data-cancel>Back</button>
      </form>`;
    const form = cell.querySelector('form');
    form.querySelector('input').focus();
    form.querySelector('[data-cancel]').addEventListener('click', () => this.fetchOwnerApplications());
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.reviewOwner(userId, 'reject', form.querySelector('input').value.trim());
    });
  },

  async reviewOwner(userId, action, reason = '') {
    try {
      const res = await API.post('/admin/owner-review', { user_id: userId, action, reason });
      showToast(res.message, action === 'approve' ? 'success' : 'info');
      this.loadDashboard();
    } catch (err) {
      showToast(`Could not save the decision: ${err.message}`, 'error');
    }
  },

  async fetchKYCQueue() {
    const tbody = document.getElementById('admin-kyc-table-body');
    try {
      this.queue = (await API.get('/admin/kyc-queue')).queue || [];
      document.getElementById('kyc-queue-badge').textContent = `${this.queue.length} pending`;

      if (!this.queue.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-center muted">No documents waiting for review.</td></tr>';
        return;
      }

      tbody.innerHTML = this.queue.map(doc => `
        <tr>
          <td><div class="cell-strong">${escapeHTML(doc.user_name)}</div><small class="muted">${escapeHTML(doc.user_email)} • ${escapeHTML(doc.user_phone)}</small></td>
          <td><span class="font-mono">${escapeHTML(doc.cnic_number)}</span></td>
          <td><span class="font-mono">${escapeHTML(doc.license_number)}</span></td>
          <td>${escapeHTML(formatDateTime(doc.created_at))}</td>
          <td><button type="button" class="btn btn-sm btn-primary btn-inspect-doc" data-kyc-id="${escapeHTML(doc.id)}">Review documents</button></td>
        </tr>`).join('');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center">Could not load the queue: ${escapeHTML(err.message)}</td></tr>`;
    }
  },

  // Loads one document through the authenticated /api/kyc/document route into its preview slot
  async loadDocumentPreview(kycId, fileType, slot) {
    try {
      const result = await API.getFile(`/kyc/document/${encodeURIComponent(kycId)}/${fileType}`);
      if (result.data) {
        slot.innerHTML = '<span>Demo record: no file was uploaded for this seeded account.</span>';
        return;
      }

      const url = URL.createObjectURL(result.blob);
      this.docObjectURLs.push(url);
      if (result.blob.type === 'application/pdf') {
        slot.innerHTML = `
          <div class="doc-pdf">
            <span>PDF document</span>
            <a class="btn btn-sm btn-secondary" href="${escapeHTML(url)}" target="_blank" rel="noopener">Open PDF</a>
          </div>`;
      } else {
        slot.innerHTML = `
          <a href="${escapeHTML(url)}" target="_blank" rel="noopener" title="Open full size">
            <img src="${escapeHTML(url)}" alt="${escapeHTML(fileType)} document" class="doc-image">
          </a>`;
      }
    } catch (err) {
      slot.innerHTML = `<span class="text-danger">Could not load document: ${escapeHTML(err.message)}</span>`;
    }
  },

  openInspectModal(kycId) {
    const doc = this.queue.find(d => d.id === kycId);
    if (!doc) return;

    const documents = [
      { type: 'front', label: 'CNIC front' },
      { type: 'back', label: 'CNIC back' },
      { type: 'license', label: 'Driving licence' }
    ];

    const body = document.getElementById('admin-doc-modal-body');
    body.innerHTML = `
      <div class="doc-applicant">
        <h4>${escapeHTML(doc.user_name)}</h4>
        <div class="muted">CNIC <strong>${escapeHTML(doc.cnic_number)}</strong> • Licence <strong>${escapeHTML(doc.license_number)}</strong></div>
        <div class="muted small">Check that the name, photo and numbers on every document match before approving.</div>
      </div>

      <div class="doc-grid">
        ${documents.map(d => `
          <div class="doc-card">
            <div class="doc-label">${d.label}</div>
            <div class="kyc-doc-slot" data-doc-type="${d.type}">Loading…</div>
          </div>`).join('')}
      </div>

      <form class="reject-form" id="kyc-reject-form" hidden>
        <label for="kyc-reject-reason">Reason for rejection (shown to the customer)</label>
        <textarea id="kyc-reject-reason" rows="2" maxlength="300" required placeholder="e.g. CNIC back photo is blurry; licence has expired"></textarea>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" id="btn-reject-cancel">Back</button>
          <button type="submit" class="btn btn-danger">Reject documents</button>
        </div>
      </form>

      <div class="modal-actions" id="kyc-decision-actions">
        <button type="button" class="btn btn-secondary" data-close-modal>Close</button>
        <button type="button" class="btn btn-danger" id="btn-modal-reject-now">Reject…</button>
        <button type="button" class="btn btn-primary" id="btn-modal-approve-now">Approve identity</button>
      </div>`;

    const rejectForm = document.getElementById('kyc-reject-form');
    const decision = document.getElementById('kyc-decision-actions');
    document.getElementById('btn-modal-approve-now').addEventListener('click', () => this.reviewKYC(doc.id, 'approve'));
    document.getElementById('btn-modal-reject-now').addEventListener('click', () => {
      rejectForm.hidden = false;
      decision.hidden = true;
      document.getElementById('kyc-reject-reason').focus();
    });
    document.getElementById('btn-reject-cancel').addEventListener('click', () => {
      rejectForm.hidden = true;
      decision.hidden = false;
    });
    rejectForm.addEventListener('submit', (e) => {
      e.preventDefault();
      this.reviewKYC(doc.id, 'reject', document.getElementById('kyc-reject-reason').value.trim());
    });

    body.querySelectorAll('.kyc-doc-slot').forEach(slot => {
      this.loadDocumentPreview(doc.id, slot.getAttribute('data-doc-type'), slot);
    });
    Modal.open('admin-doc-viewer-modal');
  },

  async reviewKYC(kycId, action, rejectionReason) {
    try {
      await API.post('/admin/kyc-review', { kyc_id: kycId, action, rejection_reason: rejectionReason });
      Modal.close('admin-doc-viewer-modal');
      showToast(action === 'approve' ? 'Identity approved. The customer can now book.' : 'Documents rejected. The customer has been told why.', action === 'approve' ? 'success' : 'info');
      this.loadDashboard();
    } catch (err) {
      showToast(`Could not save the decision: ${err.message}`, 'error');
    }
  },

  async fetchAuditLogs() {
    const tbody = document.getElementById('admin-notifications-table-body');
    try {
      const logs = (await API.get('/admin/audit-notifications')).notifications || [];
      if (!logs.length) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-center muted">Nothing sent yet.</td></tr>';
        return;
      }
      const shown = logs.slice(0, 25);
      tbody.innerHTML = shown.map(l => `
        <tr>
          <td><span class="pill pill-static">${l.channel === 'sns_sms' ? 'SMS' : 'Email'}</span></td>
          <td>${escapeHTML(l.recipient)}</td>
          <td>${escapeHTML(l.title)}</td>
          <td class="muted">${escapeHTML(formatDateTime(l.sent_at))}</td>
        </tr>`).join('') +
        (logs.length > shown.length ? `<tr><td colspan="4" class="text-center muted">Showing the latest ${shown.length} of ${logs.length}.</td></tr>` : '');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="4" class="text-center">Could not load the log: ${escapeHTML(err.message)}</td></tr>`;
    }
  }
};
