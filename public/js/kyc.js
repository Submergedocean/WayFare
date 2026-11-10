const KYCModule = {
  init() {
    const form = document.getElementById('form-kyc-upload');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submit();
    });

    document.getElementById('kyc-body-content').addEventListener('click', (e) => {
      if (e.target.closest('[data-action="upload-kyc"]')) this.openUploadModal();
      if (e.target.closest('[data-action="sign-in"]')) AuthState.openAuthModal('login');
    });
  },

  openUploadModal() {
    document.getElementById('form-kyc-upload').reset();
    Modal.open('kyc-upload-modal');
  },

  async submit() {
    const submitBtn = document.getElementById('btn-submit-kyc');
    const files = ['kyc-front-file', 'kyc-back-file', 'kyc-license-file'].map(id => document.getElementById(id).files[0]);
    if (files.some(f => !f)) {
      showToast('Please choose all three files: CNIC front, CNIC back and driving licence.', 'error');
      return;
    }
    const tooBig = files.find(f => f.size > 5 * 1024 * 1024);
    if (tooBig) {
      showToast(`"${tooBig.name}" is larger than 5 MB. Please use a smaller photo or scan.`, 'error');
      return;
    }

    const formData = new FormData();
    formData.append('cnic_number', document.getElementById('kyc-cnic-input').value.trim());
    formData.append('license_number', document.getElementById('kyc-license-input').value.trim());
    formData.append('cnic_front', files[0]);
    formData.append('cnic_back', files[1]);
    formData.append('license_doc', files[2]);

    submitBtn.disabled = true;
    submitBtn.textContent = 'Uploading…';
    try {
      await API.post('/kyc/upload', formData);
      Modal.close('kyc-upload-modal');
      showToast('Documents submitted. You will be notified when the review is done.', 'success');
      await AuthState.refreshUser();
      this.fetchStatus();
    } catch (err) {
      showToast(`Upload failed: ${err.message}`, 'error');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit for review';
    }
  },

  async fetchStatus() {
    const container = document.getElementById('kyc-body-content');

    if (!AuthState.isSignedIn()) {
      container.innerHTML = `
        <p class="muted">Sign in to verify your CNIC and driving licence.</p>
        <button type="button" class="btn btn-primary btn-sm" data-action="sign-in">Sign in</button>`;
      return;
    }

    try {
      const res = await API.get('/kyc/status');
      const status = res.kyc_status;
      const doc = res.document;
      const details = doc ? `
        <div class="kyc-details-list">
          <div class="kyc-row"><span class="kyc-row-label">CNIC</span><span class="kyc-row-val">${escapeHTML(maskCNIC(doc.cnic_number))}</span></div>
          <div class="kyc-row"><span class="kyc-row-label">Driving licence</span><span class="kyc-row-val">${escapeHTML(doc.license_number)}</span></div>
          <div class="kyc-row"><span class="kyc-row-label">Submitted</span><span class="kyc-row-val">${escapeHTML(formatDateTime(doc.created_at))}</span></div>
        </div>` : '';

      if (status === 'verified') {
        container.innerHTML = `
          <div class="kyc-status-badge status-verified">Identity verified</div>
          ${details}
          <p class="muted">You can book any available car. Bring your original CNIC and licence at pickup.</p>`;
      } else if (status === 'pending') {
        container.innerHTML = `
          <div class="kyc-status-badge status-pending">Under review</div>
          ${details}
          <p class="muted">A WayFare admin is checking your documents. You'll get a notification (the bell at the top) when it's done.</p>
          ${AuthState.demoMode ? '<p class="demo-hint">Demo tip: switch to the <strong>Admin</strong> persona at the top to review and approve these documents.</p>' : ''}`;
      } else if (status === 'rejected') {
        container.innerHTML = `
          <div class="kyc-status-badge status-rejected">Not approved</div>
          <div class="notice-banner">
            <strong>Reason</strong>
            <p>${escapeHTML((doc && doc.rejection_reason) || 'The documents could not be verified.')}</p>
          </div>
          <p class="muted">Please upload clear, complete photos or scans of your documents.</p>
          <button type="button" class="btn btn-primary" data-action="upload-kyc">Upload again</button>`;
      } else {
        container.innerHTML = `
          <div class="kyc-status-badge status-not_submitted">ID not verified yet</div>
          <p class="muted">To rent a car, upload your CNIC (front and back) and your driving licence. You only need to do this once.</p>
          <button type="button" class="btn btn-primary" data-action="upload-kyc">Upload documents</button>`;
      }
    } catch (err) {
      container.innerHTML = `<div class="empty-state">Could not load your verification status: ${escapeHTML(err.message)}</div>`;
    }
  }
};
