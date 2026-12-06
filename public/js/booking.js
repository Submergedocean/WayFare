const PAYMENT_LABELS = { jazzcash: 'JazzCash', easypaisa: 'Easypaisa', card: 'Debit/credit card' };

const BookingModule = {
  currentCar: null,
  bookings: [],
  availabilityTimer: null,
  availabilityState: { checked: false, available: false },

  init() {
    document.getElementById('btn-print-receipt').addEventListener('click', () => window.print());

    const list = document.getElementById('my-bookings-container');
    list.addEventListener('click', async (e) => {
      const receiptBtn = e.target.closest('.btn-view-receipt');
      if (receiptBtn) {
        const booking = this.bookings.find(b => b.id === receiptBtn.getAttribute('data-booking-id'));
        if (booking) this.showReceipt(booking);
        return;
      }
      const cancelBtn = e.target.closest('.btn-cancel-booking');
      if (cancelBtn) this.cancelBooking(cancelBtn.getAttribute('data-booking-id'));
      const signInBtn = e.target.closest('.btn-sign-in-prompt');
      if (signInBtn) AuthState.openAuthModal('login');
    });
  },

  // presetDates ({ start, end }) wins over the search bar; otherwise the searched dates, otherwise tomorrow + 3 days
  async openBookingModal(carId, presetDates = null) {
    try {
      const res = await API.get(`/cars/${encodeURIComponent(carId)}`);
      this.currentCar = res.car;
    } catch (err) {
      showToast(`Could not open this car: ${err.message}`, 'error');
      return;
    }

    const car = this.currentCar;
    const user = AuthState.currentUser;
    const isOwnCar = Boolean(user && car.owner_id === user.id);
    const canBook = user && !isOwnCar && (user.kyc_status === 'verified' || user.role === 'admin');
    document.getElementById('booking-modal-title').textContent = `Reserve ${car.title}`;

    const summary = `
      <div class="booking-car-summary">
        <img src="${escapeHTML(safeImageURL(car.image_url))}" alt="" referrerpolicy="no-referrer" data-car-photo>
        <div>
          <div class="car-head">
            <h4>${escapeHTML(car.title)}</h4>
            <span class="plate">${escapeHTML(car.plate_number)}</span>
          </div>
          <div class="muted">${Number(car.seats)} seats · ${escapeHTML(car.transmission.toLowerCase())} · ${escapeHTML(car.fuel_type.toLowerCase())} · ${escapeHTML(shortHub(car.location_area))}</div>
          <div class="price-line"><strong>${formatPKR(car.daily_rate)}</strong> / day <span class="muted">+ ${formatPKR(car.security_deposit)} refundable deposit</span></div>
        </div>
      </div>`;

    const body = document.getElementById('booking-modal-body');
    if (!canBook) {
      body.innerHTML = summary + (isOwnCar
        ? `<div class="notice-banner"><strong>This is your own vehicle</strong><p>Fleet partners cannot book their own listings. Manage availability from the Owner hub instead.</p></div>`
        : this.blockedNotice(user));
      body.querySelector('[data-action="sign-in"]')?.addEventListener('click', () => {
        Modal.close('booking-modal');
        AuthState.openAuthModal('login');
      });
      body.querySelector('[data-action="sign-up"]')?.addEventListener('click', () => {
        Modal.close('booking-modal');
        AuthState.openAuthModal('register');
      });
      body.querySelector('[data-action="upload-kyc"]')?.addEventListener('click', () => {
        Modal.close('booking-modal');
        KYCModule.openUploadModal();
      });
      Modal.open('booking-modal');
      return;
    }

    // One key per booking form: if "Confirm" is sent twice (a double click, or a retry after the connection
    // dropped) the server returns the first booking instead of making another
    this.requestKey = newRequestKey();

    const searched = presetDates || CarsModule.getSearchDates();
    const start = searched ? searched.start : karachiDate(1);
    const end = searched ? searched.end : karachiDate(4);

    body.innerHTML = summary + `
      <form id="form-confirm-booking" class="form-grid" novalidate>
        <div class="form-row">
          <div class="form-group">
            <label for="booking-start-date">Pickup date</label>
            <input type="date" id="booking-start-date" value="${start}" min="${karachiDate(0)}" max="${karachiDate(BOOKING_RULES.maxAdvanceDays)}" required>
          </div>
          <div class="form-group">
            <label for="booking-end-date">Return date</label>
            <input type="date" id="booking-end-date" value="${end}" min="${start}" max="${lastReturnDate(start)}" required>
          </div>
        </div>
        <p class="availability-line" id="booking-availability" aria-live="polite"></p>

        <div class="form-row">
          <div class="form-group">
            <label for="booking-pickup-loc">Pickup</label>
            <input type="text" id="booking-pickup-loc" value="${escapeHTML(car.location_area)}" maxlength="150" readonly>
          </div>
          <div class="form-group">
            <label for="booking-dropoff-loc">Drop-off</label>
            <input type="text" id="booking-dropoff-loc" value="${escapeHTML(CarsModule.getReturnHub() || car.location_area)}" maxlength="150" required>
          </div>
        </div>

        <div class="price-breakdown">
          <div class="price-row"><span>Rental</span><span id="calc-days"></span></div>
          <div class="price-row"><span>Rental fee</span><strong id="calc-rental-fee"></strong></div>
          <div class="price-row"><span>Refundable security deposit</span><strong class="deposit" id="calc-deposit">${formatPKR(car.security_deposit)}</strong></div>
          <div class="price-row total"><span>Total paid now</span><strong id="calc-grand-total"></strong></div>
          <small class="muted">Every calendar day counts, pickup and return day included (10 to 12 Oct is 3 days), and the car is yours until the end of the return day. ${Number(car.mileage_limit_km) ? `Includes ${Number(car.mileage_limit_km)} km a day; extra kilometres are ${formatPKR(car.excess_km_rate)} each. ` : ''}The deposit comes back when the car is returned, less any late days, extra kilometres or damage, or in full if you cancel before the pickup day.</small>
        </div>

        <fieldset class="form-group payment-fieldset">
          <legend>Payment method</legend>
          <div class="payment-options">
            <label class="payment-option"><input type="radio" name="payment_method" value="jazzcash" checked><span class="pay-name jazz">JazzCash</span><small>Mobile wallet</small></label>
            <label class="payment-option"><input type="radio" name="payment_method" value="easypaisa"><span class="pay-name easy">Easypaisa</span><small>Mobile account</small></label>
            <label class="payment-option"><input type="radio" name="payment_method" value="card"><span class="pay-name card">Card</span><small>Debit / credit</small></label>
          </div>
        </fieldset>

        <div class="form-group">
          <label for="booking-acc-num" id="booking-acc-label">Wallet mobile number</label>
          <input type="text" id="booking-acc-num" inputmode="numeric" autocomplete="off" placeholder="03XX XXXXXXX" required>
          <small class="form-hint">Payments are simulated in this version; nothing is charged. Only the last 4 digits are stored.</small>
        </div>

        <div class="form-group">
          <label for="booking-special-req">Special requests (optional)</label>
          <textarea id="booking-special-req" rows="2" maxlength="500" placeholder="e.g. child seat, flight PK-302 arrival"></textarea>
        </div>

        <p class="form-error" id="booking-form-error" role="alert" hidden></p>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-close-modal>Cancel</button>
          <button type="submit" class="btn btn-primary" id="btn-submit-booking-confirm">Confirm booking</button>
        </div>
      </form>`;

    const form = document.getElementById('form-confirm-booking');
    const startInp = document.getElementById('booking-start-date');
    const endInp = document.getElementById('booking-end-date');
    startInp.addEventListener('change', () => {
      endInp.min = startInp.value || karachiDate(0);
      endInp.max = isISODate(startInp.value) ? lastReturnDate(startInp.value) : '';
      if (endInp.value && startInp.value && endInp.value < startInp.value) endInp.value = startInp.value;
      if (endInp.value && endInp.max && endInp.value > endInp.max) endInp.value = endInp.max;
      this.onDatesChanged();
    });
    endInp.addEventListener('change', () => this.onDatesChanged());
    form.querySelectorAll('input[name="payment_method"]').forEach(r => r.addEventListener('change', () => this.updatePaymentField()));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitBooking();
    });

    this.updatePaymentField();
    this.onDatesChanged();
    Modal.open('booking-modal');
  },

  blockedNotice(user) {
    if (!user) {
      return `
        <div class="notice-banner">
          <strong>Sign in to reserve</strong>
          <p>Create a free account, verify your CNIC and licence once, then book any free car.</p>
          <div class="notice-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="sign-up">Create account</button>
            <button type="button" class="btn btn-secondary btn-sm" data-action="sign-in">Sign in</button>
          </div>
        </div>`;
    }
    if (user.kyc_status === 'pending') {
      return `
        <div class="notice-banner">
          <strong>Your ID check is in progress</strong>
          <p>A WayFare admin is reviewing your documents. You'll get a notification here as soon as you're verified, and then you can book.</p>
        </div>`;
    }
    const rejected = user.kyc_status === 'rejected';
    return `
      <div class="notice-banner">
        <strong>${rejected ? 'Your ID check was not approved' : 'Verify your identity to book'}</strong>
        <p>${rejected ? 'Please upload clearer copies of your documents.' : 'Upload your CNIC and driving licence once; an admin checks them and then you can book any free car.'}</p>
        <div class="notice-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="upload-kyc">${rejected ? 'Upload again' : 'Upload documents'}</button>
        </div>
      </div>`;
  },

  // Validates dates, refreshes the price summary and asks the server whether the car is free
  onDatesChanged() {
    const start = document.getElementById('booking-start-date').value;
    const end = document.getElementById('booking-end-date').value;
    const line = document.getElementById('booking-availability');
    const car = this.currentCar;
    this.availabilityState = { checked: false, available: false };

    let error = null;
    if (!isISODate(start) || !isISODate(end)) error = 'Choose a pickup and a return date.';
    else error = bookingDatesProblem(start, end);

    if (error) {
      line.className = 'availability-line bad';
      line.textContent = error;
      document.getElementById('calc-days').textContent = '—';
      document.getElementById('calc-rental-fee').textContent = '—';
      document.getElementById('calc-grand-total').textContent = '—';
      this.updateSubmitState();
      return;
    }

    const days = rentalDays(start, end);
    const rental = days * Number(car.daily_rate);
    document.getElementById('calc-days').textContent = `${days} ${days === 1 ? 'day' : 'days'} × ${formatPKR(car.daily_rate)}`;
    document.getElementById('calc-rental-fee').textContent = formatPKR(rental);
    document.getElementById('calc-grand-total').textContent = formatPKR(rental + Number(car.security_deposit));

    line.className = 'availability-line';
    line.textContent = 'Checking availability…';
    this.updateSubmitState();

    clearTimeout(this.availabilityTimer);
    this.availabilityTimer = setTimeout(async () => {
      try {
        const res = await API.get(`/cars/${encodeURIComponent(car.id)}/availability?start_date=${start}&end_date=${end}`);
        // Ignore answers for dates the user has since changed
        if (document.getElementById('booking-start-date')?.value !== start || document.getElementById('booking-end-date')?.value !== end) return;
        this.availabilityState = { checked: true, available: res.available };
        line.className = `availability-line ${res.available ? 'good' : 'bad'}`;
        line.textContent = res.available ? 'Free for these dates' : `${res.reason || 'Not available for these dates.'}`;
      } catch (err) {
        line.className = 'availability-line bad';
        line.textContent = err.message;
      }
      this.updateSubmitState();
    }, 250);
  },

  updatePaymentField() {
    const method = document.querySelector('input[name="payment_method"]:checked').value;
    const input = document.getElementById('booking-acc-num');
    const label = document.getElementById('booking-acc-label');
    if (method === 'card') {
      label.textContent = 'Card number';
      input.placeholder = '16-digit card number';
    } else {
      label.textContent = `${PAYMENT_LABELS[method]} mobile number`;
      input.placeholder = '03XX XXXXXXX';
    }
  },

  // Returns the last 4 digits when the account number looks valid, or throws a message
  readAccountLast4() {
    const method = document.querySelector('input[name="payment_method"]:checked').value;
    const digits = document.getElementById('booking-acc-num').value.replace(/[\s-]/g, '');
    if (method === 'card') {
      if (!/^\d{13,19}$/.test(digits)) throw new Error('Enter a valid card number (13-19 digits).');
    } else if (!/^03\d{9}$/.test(digits)) {
      throw new Error(`Enter your ${PAYMENT_LABELS[method]} number as 03XXXXXXXXX (11 digits).`);
    }
    return digits.slice(-4);
  },

  updateSubmitState() {
    const btn = document.getElementById('btn-submit-booking-confirm');
    if (btn) btn.disabled = !(this.availabilityState.checked && this.availabilityState.available);
  },

  async submitBooking() {
    const errorEl = document.getElementById('booking-form-error');
    const submitBtn = document.getElementById('btn-submit-booking-confirm');
    let last4;
    try {
      last4 = this.readAccountLast4();
      errorEl.hidden = true;
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Confirming…';
    try {
      const res = await API.post('/bookings', {
        car_id: this.currentCar.id,
        start_date: document.getElementById('booking-start-date').value,
        end_date: document.getElementById('booking-end-date').value,
        pickup_location: document.getElementById('booking-pickup-loc').value,
        dropoff_location: document.getElementById('booking-dropoff-loc').value.trim(),
        special_requests: document.getElementById('booking-special-req').value.trim(),
        payment_method: document.querySelector('input[name="payment_method"]:checked').value,
        account_last4: last4
      }, { 'Idempotency-Key': this.requestKey });

      Modal.close('booking-modal');
      showToast(`Booking confirmed. Reference ${res.booking.id}.`, 'success');
      CarsModule.fetchCars();
      NotificationsModule.refresh();
      location.hash = '#/bookings';
      await this.fetchMyBookings();
      const created = this.bookings.find(b => b.id === res.booking.id);
      if (created) this.showReceipt(created);
    } catch (err) {
      // The server answered "no" (dates taken, invalid input), so nothing was booked: the next try is a new request.
      // Without an answer (connection lost) or on a server error the key is kept, so a retry can't book twice.
      if (err.status && err.status < 500) this.requestKey = newRequestKey();
      errorEl.textContent = err.status ? err.message : 'Could not reach WayFare. Check your connection and press Confirm again; you will not be charged twice.';
      errorEl.hidden = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Confirm booking';
      if (err.status === 409) this.onDatesChanged();
    }
  },

  async fetchMyBookings() {
    const container = document.getElementById('my-bookings-container');

    if (!AuthState.isSignedIn()) {
      this.bookings = [];
      container.innerHTML = `
        <div class="empty-state">
          <p class="empty-title">Sign in to see your bookings.</p>
          <button type="button" class="btn btn-primary btn-sm btn-sign-in-prompt">Sign in</button>
        </div>`;
      return;
    }

    try {
      const res = await API.get('/bookings/my');
      this.bookings = res.bookings || [];

      if (!this.bookings.length) {
        container.innerHTML = `
          <div class="empty-state">
            <p class="empty-title">No bookings yet.</p>
            <p><a href="#/explore">Browse the fleet</a> to reserve your first car.</p>
          </div>`;
        return;
      }

      const today = karachiDate(0);
      container.innerHTML = this.bookings.map(b => {
        const payment = (b.payments || [])[0];
        const canCancel = (b.status === 'confirmed' && (b.start_date > today || b.handover_delayed)) ||
          (b.status === 'pending_payment' && b.start_date > today);
        const days = Number(b.days) || 0;
        // "Refunded" means the whole payment went back (a cancelled booking). After a completed trip only the
        // deposit goes back; the rental fee stays paid.
        const refunded = b.payment_status === 'refunded';
        const charges = settlementLines(b);
        return `
          <div class="booking-item">
            <div class="booking-top">
              <span class="booking-ref">${escapeHTML(b.id)}</span>
              ${bookingStatusBadge(b)}
            </div>
            <div class="car-head">
              <h4 class="booking-car-name">${escapeHTML(b.car ? b.car.title : 'Vehicle')}</h4>
              ${b.car ? `<span class="plate">${escapeHTML(b.car.plate_number)}</span>` : ''}
            </div>
            ${routeHTML(b.pickup_location, b.start_date, b.dropoff_location, b.end_date)}
            <div class="money-lines">
              <div><span>Rental, ${days} ${days === 1 ? 'day' : 'days'}</span><span>${formatPKR(b.total_price)}</span></div>
              <div><span>Deposit, ${escapeHTML(depositStatusText(b))}</span><span>${formatPKR(b.security_deposit)}</span></div>
              ${charges.map(([label, amount]) => `<div class="charge-line"><span>${escapeHTML(label)}</span><span>− ${formatPKR(amount)}</span></div>`).join('')}
              ${charges.length ? `<div><span>Deposit returned</span><span>${formatPKR(b.deposit_refund_amount)}</span></div>` : ''}
              ${Number(b.amount_due) > 0 ? `<div class="charge-line"><span>Still to pay</span><span>${formatPKR(b.amount_due)}</span></div>` : ''}
            </div>
            ${b.overdue ? `<p class="booking-note overdue-note">The return date has passed. Please bring the car back to ${escapeHTML(shortHub(b.dropoff_location))}; each late day is charged at the daily rate from your deposit.</p>` : ''}
            ${b.handover_delayed ? `<p class="booking-note overdue-note">This vehicle has not been returned from its previous trip or is temporarily unavailable. You can cancel online for a full refund.</p>` : ''}
            ${b.special_requests ? `<p class="booking-note">Requests: ${escapeHTML(b.special_requests)}</p>` : ''}
            <div class="booking-footer">
              <span class="muted">${payment ? `${escapeHTML(PAYMENT_LABELS[payment.payment_method] || payment.payment_method)} ···· ${escapeHTML(payment.account_or_card_last4)} · ` : ''}${escapeHTML(refunded ? 'Refunded' : b.payment_status === 'paid' ? 'Paid' : String(b.payment_status))}</span>
              <div class="booking-actions">
                <button type="button" class="btn btn-sm btn-secondary btn-view-receipt" data-booking-id="${escapeHTML(b.id)}">Receipt</button>
                ${canCancel ? `<button type="button" class="btn btn-sm btn-danger btn-cancel-booking" data-booking-id="${escapeHTML(b.id)}">Cancel</button>` : ''}
              </div>
            </div>
          </div>`;
      }).join('');
    } catch (err) {
      container.innerHTML = `<div class="empty-state">Could not load bookings: ${escapeHTML(err.message)}</div>`;
    }
  },

  async cancelBooking(bookingId) {
    if (!confirm(`Cancel booking ${bookingId}? The rental fee and the security deposit will be refunded.`)) return;
    try {
      await API.post(`/bookings/${encodeURIComponent(bookingId)}/cancel`);
      showToast('Booking cancelled. Your payment and deposit are marked for refund.', 'info');
      this.fetchMyBookings();
      CarsModule.fetchCars();
    } catch (err) {
      showToast(`Could not cancel: ${err.message}`, 'error');
    }
  },

  showReceipt(b) {
    const payment = (b.payments || [])[0];
    const user = AuthState.currentUser || {};
    const row = (label, value) => `<div class="receipt-row"><span>${escapeHTML(label)}</span><span>${value}</span></div>`;
    document.getElementById('receipt-body').innerHTML = `
      <div class="receipt-head">
        <div>
          <div class="receipt-brand"><img src="/assets/images/wayfare-mark.svg" alt=""><span>Way<span class="brand-accent">Fare</span></span></div>
          <div class="muted">Car rental · Karachi</div>
        </div>
        ${bookingStatusBadge(b)}
      </div>
      ${row('Booking reference', `<strong>${escapeHTML(b.id)}</strong>`)}
      ${row('Booked on', escapeHTML(formatDateTime(b.created_at)))}
      ${row('Customer', escapeHTML(user.name || ''))}
      ${row('Vehicle', escapeHTML(b.car ? `${b.car.title} (${b.car.plate_number})` : b.car_id))}
      <hr>
      ${routeHTML(b.pickup_location, b.start_date, b.dropoff_location, b.end_date)}
      ${b.special_requests ? row('Special requests', escapeHTML(b.special_requests)) : ''}
      <hr>
      ${row(`Rental (${Number(b.days)} × ${formatPKR(b.daily_rate)})`, formatPKR(b.total_price))}
      ${row('Refundable security deposit', formatPKR(b.security_deposit))}
      ${row('Total paid', `<strong>${formatPKR(Number(b.total_price) + Number(b.security_deposit))}</strong>`)}
      ${payment ? row('Paid with', `${escapeHTML(PAYMENT_LABELS[payment.payment_method] || payment.payment_method)} ···· ${escapeHTML(payment.account_or_card_last4)}`) : ''}
      ${payment ? row('Transaction reference', escapeHTML(payment.transaction_reference)) : ''}
      ${row('Payment status', escapeHTML(String(b.payment_status).toUpperCase()))}
      ${row('Security deposit', escapeHTML(depositStatusText(b).toUpperCase()))}
      ${b.returned_on ? `
        <hr>
        ${row('Car returned', escapeHTML(formatDate(b.returned_on)))}
        ${b.km_driven !== null && b.km_driven !== undefined ? row('Kilometres driven', `${Number(b.km_driven)} km <span class="muted">(${Number(b.allowance_km)} km included)</span>`) : ''}
        ${settlementLines(b).map(([label, amount]) => row(label, `− ${formatPKR(amount)}`)).join('')}
        ${row('Deposit returned to you', `<strong>${formatPKR(b.deposit_refund_amount)}</strong>`)}
        ${Number(b.amount_due) > 0 ? row('Still to pay', `<strong>${formatPKR(b.amount_due)}</strong>`) : ''}
        ${b.return_notes ? row('Return notes', escapeHTML(b.return_notes)) : ''}` : ''}
      <p class="muted receipt-foot">Payments in this version are simulated; no money was charged.</p>`;
    Modal.open('receipt-modal');
  }
};
