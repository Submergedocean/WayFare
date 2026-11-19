const CAR_CLASS_LABELS = { Sedan: 'Sedan', SUV: 'SUV', Hatchback: 'Hatchback', Luxury: 'Executive' };

const OwnerDashboardModule = {
  cars: [],
  bookings: [],
  editingCarId: null,
  returnBookingId: null,
  returnPreviewTimer: null,

  init() {
    document.getElementById('btn-open-add-car-modal').addEventListener('click', () => this.openCarModal(null));
    document.getElementById('form-car').addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitCar();
    });

    document.getElementById('btn-open-add-maint-modal').addEventListener('click', () => {
      const select = document.getElementById('maint-car-select');
      select.innerHTML = this.cars.map(c =>
        `<option value="${escapeHTML(c.id)}">${escapeHTML(c.title)} (${escapeHTML(c.plate_number)})</option>`).join('');
      document.getElementById('form-add-maint').reset();
      document.getElementById('maint-date').value = karachiDate(0);
      document.getElementById('maint-date').max = karachiDate(0);
      Modal.open('add-maint-modal');
    });
    document.getElementById('form-add-maint').addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitMaintenance();
    });

    document.getElementById('owner-bookings-table-body').addEventListener('click', (e) => {
      const returnBtn = e.target.closest('.btn-record-return');
      if (returnBtn) this.openReturnModal(returnBtn.getAttribute('data-booking-id'));
    });
    const returnForm = document.getElementById('form-return');
    returnForm.addEventListener('input', () => this.scheduleReturnPreview());
    returnForm.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitReturn();
    });

    const carsTable = document.getElementById('owner-cars-table-body');
    carsTable.addEventListener('change', (e) => {
      const select = e.target.closest('.car-status-select');
      if (select) this.updateStatus(select.getAttribute('data-car-id'), select.value);
    });
    carsTable.addEventListener('click', (e) => {
      const editBtn = e.target.closest('.btn-edit-car');
      if (editBtn) this.openCarModal(this.cars.find(c => c.id === editBtn.getAttribute('data-car-id')));
      const deleteBtn = e.target.closest('.btn-delete-car');
      if (deleteBtn) this.deleteCar(deleteBtn.getAttribute('data-car-id'));
    });
  },

  isApproved() {
    const user = AuthState.currentUser;
    return Boolean(user) && (user.role === 'admin' || user.owner_status === 'approved');
  },

  // Owners that an admin hasn't approved yet can look around but not list vehicles or log services
  renderApprovalState() {
    const user = AuthState.currentUser;
    const status = user && user.role === 'owner' ? user.owner_status : 'approved';
    const banner = document.getElementById('owner-approval-banner');
    banner.hidden = status === 'approved';
    document.getElementById('owner-approval-title').textContent = status === 'rejected'
      ? 'Fleet partner application not approved'
      : 'Fleet partner application pending';
    document.getElementById('owner-approval-text').textContent = status === 'rejected'
      ? 'Your application was not approved, so you cannot list vehicles. Contact WayFare support for details.'
      : 'An admin needs to approve your fleet partner account before you can list vehicles or log services. You will get a notification when it is done.';

    const approved = this.isApproved();
    document.getElementById('btn-open-add-car-modal').disabled = !approved;
    document.getElementById('btn-open-add-maint-modal').disabled = !approved || this.cars.length === 0;

    document.getElementById('owner-vehicles-title').textContent =
      user && user.role === 'admin' ? 'All vehicles (platform-wide admin view)' : 'My vehicles';
  },

  async loadDashboard() {
    // A pending owner may have been approved since sign-in, so re-check first
    const user = AuthState.currentUser;
    if (user && user.role === 'owner' && user.owner_status !== 'approved') {
      await AuthState.refreshUser();
    }
    this.renderApprovalState();
    await Promise.all([this.fetchAnalytics(), this.fetchCars(), this.fetchBookings(), this.fetchMaintenance()]);
    this.renderApprovalState();
  },

  async fetchAnalytics() {
    try {
      const a = (await API.get('/fleet/analytics')).analytics;
      const set = (id, text) => { document.getElementById(id).textContent = text; };
      set('owner-stat-revenue', formatPKR(a.total_revenue_pkr));
      set('owner-stat-revenue-sub', `${a.active_trips} on trip now${a.overdue_trips ? ` (${a.overdue_trips} overdue)` : ''} • ${a.completed_trips} completed`);
      set('owner-stat-upcoming', formatPKR(a.upcoming_revenue_pkr));
      set('owner-stat-upcoming-sub', `${a.upcoming_trips} confirmed ${a.upcoming_trips === 1 ? 'trip' : 'trips'} ahead`);
      set('owner-stat-vehicles', `${a.total_vehicles} ${a.total_vehicles === 1 ? 'car' : 'cars'}`);
      set('owner-stat-available', `${a.available_vehicles} available • ${a.maintenance_vehicles} in maintenance`);
      set('owner-stat-utilization', `${a.fleet_utilization_percent}%`);
      set('owner-stat-profit', formatPKR(a.net_profit_pkr));
      set('owner-stat-maintenance', `${formatPKR(a.total_maintenance_expense_pkr)} spent on servicing${a.extra_charges_pkr ? ` • ${formatPKR(a.extra_charges_pkr)} in return charges` : ''}`);
    } catch (err) {
      showToast(`Could not load fleet figures: ${err.message}`, 'error');
    }
  },

  async fetchCars() {
    const tbody = document.getElementById('owner-cars-table-body');
    try {
      this.cars = (await API.get('/fleet/my-cars')).cars || [];
      if (!this.cars.length) {
        tbody.innerHTML = '<tr><td colspan="8" class="text-center muted">No vehicles yet. Use "+ Add vehicle" to list your first car.</td></tr>';
        return;
      }
      const approved = this.isApproved();
      tbody.innerHTML = this.cars.map(c => `
        <tr>
          <td>
            <div class="cell-strong">${escapeHTML(c.title)}</div>
            <small class="muted">${escapeHTML(c.make)} ${escapeHTML(c.model)} • ${escapeHTML(c.year)} • ${Number(c.seats)} seats • ${escapeHTML(c.fuel_type)}</small>
          </td>
          <td><span class="font-mono">${escapeHTML(c.plate_number)}</span></td>
          <td>${escapeHTML(CAR_CLASS_LABELS[c.category] || c.category)}</td>
          <td>${formatPKR(c.daily_rate)}</td>
          <td>${escapeHTML(c.location_area)}</td>
          <td>
            <select class="car-status-select" data-car-id="${escapeHTML(c.id)}" aria-label="Status of ${escapeHTML(c.title)}" ${approved ? '' : 'disabled'}>
              <option value="available" ${c.status === 'available' ? 'selected' : ''}>Available</option>
              <option value="maintenance" ${c.status === 'maintenance' ? 'selected' : ''}>In maintenance</option>
              <option value="rented" ${c.status === 'rented' ? 'selected' : ''}>Unavailable</option>
            </select>
          </td>
          <td>${Number(c.total_trips) || 0}</td>
          <td class="cell-actions">
            <button type="button" class="btn btn-sm btn-secondary btn-edit-car" data-car-id="${escapeHTML(c.id)}" ${approved ? '' : 'disabled'}>Edit</button>
            <button type="button" class="btn btn-sm btn-danger btn-delete-car" data-car-id="${escapeHTML(c.id)}" ${approved ? '' : 'disabled'}>Remove</button>
          </td>
        </tr>`).join('');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="8" class="text-center">Could not load vehicles: ${escapeHTML(err.message)}</td></tr>`;
    }
  },

  async fetchBookings() {
    const tbody = document.getElementById('owner-bookings-table-body');
    const countEl = document.getElementById('owner-bookings-count');
    try {
      const bookings = (await API.get('/fleet/bookings')).bookings || [];
      this.bookings = bookings;
      const upcoming = bookings.filter(b => b.status === 'confirmed').length;
      const overdue = bookings.filter(b => b.overdue).length;
      countEl.textContent = `${bookings.length} total • ${upcoming} upcoming${overdue ? ` • ${overdue} overdue` : ''}`;
      if (!bookings.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="text-center muted">No bookings yet.</td></tr>';
        return;
      }
      const approved = this.isApproved();
      tbody.innerHTML = bookings.map(b => `
        <tr>
          <td><span class="font-mono">${escapeHTML(b.id)}</span></td>
          <td><div class="cell-strong">${escapeHTML(b.car_title)}</div><small class="muted font-mono">${escapeHTML(b.car_plate)}</small></td>
          <td><div>${escapeHTML(b.customer_name)}</div><small class="muted">${escapeHTML(b.customer_phone)}</small></td>
          <td>${escapeHTML(formatDate(b.start_date))}<br><small class="muted">to ${escapeHTML(formatDate(b.end_date))}</small></td>
          <td>${formatPKR(b.total_price)}</td>
          <td>${bookingStatusBadge(b)}${b.returned_on ? `<span class="cell-sub">Back ${escapeHTML(formatDayMonth(b.returned_on))} • deposit ${escapeHTML(depositStatusText(b))}</span>` : ''}</td>
          <td class="cell-actions">${b.status === 'active'
            ? `<button type="button" class="btn btn-sm ${b.overdue ? 'btn-primary' : 'btn-secondary'} btn-record-return" data-booking-id="${escapeHTML(b.id)}" ${approved ? '' : 'disabled'}>Record return</button>`
            : ''}</td>
        </tr>`).join('');
    } catch (err) {
      countEl.textContent = '';
      tbody.innerHTML = `<tr><td colspan="7" class="text-center">Could not load bookings: ${escapeHTML(err.message)}</td></tr>`;
    }
  },

  // ---- Recording a car's return: the trip completes and the deposit is settled ----
  openReturnModal(bookingId) {
    const b = this.bookings.find(x => x.id === bookingId);
    if (!b) return;
    this.returnBookingId = b.id;
    const perDay = Number(b.mileage_limit_km) || 0;
    document.getElementById('return-trip-summary').innerHTML = `
      <div class="car-head">
        <h4>${escapeHTML(b.car_title)}</h4>
        <span class="plate">${escapeHTML(b.car_plate)}</span>
      </div>
      <p class="muted">${escapeHTML(b.customer_name)} • ${escapeHTML(b.id)}</p>
      ${routeHTML(b.pickup_location, b.start_date, b.dropoff_location, b.end_date)}
      <p class="muted">${Number(b.days)} ${Number(b.days) === 1 ? 'day' : 'days'} paid • deposit ${formatPKR(b.security_deposit)}${perDay ? ` • ${perDay} km a day included, then ${formatPKR(b.excess_km_rate)} per km` : ''}</p>`;

    const form = document.getElementById('form-return');
    form.reset();
    const dateInput = document.getElementById('return-date');
    dateInput.min = b.start_date;
    dateInput.max = karachiDate(0);
    dateInput.value = karachiDate(0);
    document.getElementById('return-damage').value = '0';
    document.getElementById('return-form-error').hidden = true;
    const submit = document.getElementById('btn-submit-return');
    submit.disabled = false;
    submit.textContent = 'Record return';
    Modal.open('return-modal');
    this.updateReturnPreview();
  },

  readReturnForm() {
    return {
      returned_on: document.getElementById('return-date').value,
      km_driven: document.getElementById('return-km').value.trim(),
      damage_charge: document.getElementById('return-damage').value.trim() || '0',
      notes: document.getElementById('return-notes').value.trim()
    };
  },

  scheduleReturnPreview() {
    clearTimeout(this.returnPreviewTimer);
    this.returnPreviewTimer = setTimeout(() => this.updateReturnPreview(), 250);
  },

  // Asks the server what this return would settle, so the owner sees the deposit outcome before saving
  async updateReturnPreview() {
    const bookingId = this.returnBookingId;
    const input = this.readReturnForm();
    const preview = document.getElementById('return-preview');
    const params = new URLSearchParams();
    for (const key of ['returned_on', 'km_driven', 'damage_charge']) {
      if (input[key] !== '') params.set(key, input[key]);
    }
    try {
      const s = (await API.get(`/fleet/bookings/${encodeURIComponent(bookingId)}/return-preview?${params}`)).settlement;
      // Ignore answers for a form that has since changed
      if (bookingId !== this.returnBookingId || JSON.stringify(this.readReturnForm()) !== JSON.stringify(input)) return;
      const row = (label, value, cls = '') => `<div class="price-row ${cls}"><span>${escapeHTML(label)}</span><span>${value}</span></div>`;
      const lines = [];
      if (s.late_fee > 0) lines.push(row(`Late return, ${s.late_days} ${s.late_days === 1 ? 'day' : 'days'}`, `− ${formatPKR(s.late_fee)}`));
      if (s.excess_km > 0) lines.push(row(`${s.excess_km} km over the ${s.allowance_km} km included`, `− ${formatPKR(s.excess_km_charge)}`));
      if (s.damage_charge > 0) lines.push(row('Damage', `− ${formatPKR(s.damage_charge)}`));
      preview.innerHTML = `
        ${lines.join('') || `<p class="muted">On time${s.km_driven !== null ? ` and within the ${s.allowance_km} km included` : ''}: nothing is taken from the deposit.</p>`}
        ${row('Deposit back to the customer', `<strong>${formatPKR(s.deposit_refund_amount)}</strong>`, 'total')}
        ${s.amount_due > 0 ? row('Customer still owes', `<strong>${formatPKR(s.amount_due)}</strong>`) : ''}`;
      document.getElementById('btn-submit-return').disabled = false;
    } catch (err) {
      if (bookingId !== this.returnBookingId) return;
      preview.innerHTML = `<p class="availability-line bad">${escapeHTML(err.message)}</p>`;
      document.getElementById('btn-submit-return').disabled = true;
    }
  },

  async submitReturn() {
    const errorEl = document.getElementById('return-form-error');
    const submit = document.getElementById('btn-submit-return');
    const input = this.readReturnForm();
    const body = { returned_on: input.returned_on, damage_charge: input.damage_charge, notes: input.notes };
    if (input.km_driven !== '') body.km_driven = input.km_driven;

    submit.disabled = true;
    submit.textContent = 'Saving…';
    try {
      const res = await API.post(`/fleet/bookings/${encodeURIComponent(this.returnBookingId)}/return`, body);
      Modal.close('return-modal');
      showToast(res.message, 'success');
      this.returnBookingId = null;
      await Promise.all([this.fetchAnalytics(), this.fetchCars(), this.fetchBookings()]);
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      submit.disabled = false;
      submit.textContent = 'Record return';
    }
  },

  async fetchMaintenance() {
    const tbody = document.getElementById('owner-maintenance-table-body');
    try {
      const records = ((await API.get('/fleet/maintenance')).records || [])
        .sort((a, b) => (a.service_date < b.service_date ? 1 : -1));
      if (!records.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="text-center muted">No services logged yet.</td></tr>';
        return;
      }
      tbody.innerHTML = records.map(r => `
        <tr>
          <td><div class="cell-strong">${escapeHTML(r.car_title)}</div><small class="muted font-mono">${escapeHTML(r.car_plate)}</small></td>
          <td>${escapeHTML(r.service_type)}</td>
          <td class="money-warn">${formatPKR(r.cost)}</td>
          <td>${escapeHTML(formatDate(r.service_date))}</td>
          <td><small class="muted">${escapeHTML(r.notes || '—')}</small></td>
        </tr>`).join('');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center">Could not load the service log: ${escapeHTML(err.message)}</td></tr>`;
    }
  },

  // One form for adding and editing. Make, model, year and plate identify the car and can't change later.
  openCarModal(car) {
    const form = document.getElementById('form-car');
    form.reset();
    this.editingCarId = car ? car.id : null;
    document.getElementById('car-modal-title').textContent = car ? `Edit ${car.title}` : 'Add vehicle';
    document.getElementById('btn-submit-car').textContent = car ? 'Save changes' : 'Publish vehicle';
    document.getElementById('car-form-error').hidden = true;
    document.getElementById('car-year').max = new Date().getFullYear() + 1;

    const fields = {
      'car-title': 'title', 'car-make': 'make', 'car-model': 'model', 'car-year': 'year', 'car-category': 'category',
      'car-transmission': 'transmission', 'car-fuel': 'fuel_type', 'car-seats': 'seats', 'car-luggage': 'luggage_capacity',
      'car-plate': 'plate_number', 'car-daily-rate': 'daily_rate', 'car-security-deposit': 'security_deposit',
      'car-mileage': 'mileage_limit_km', 'car-excess': 'excess_km_rate', 'car-location': 'location_area', 'car-image-url': 'image_url'
    };
    for (const [id, key] of Object.entries(fields)) {
      if (car && car[key] !== undefined && car[key] !== null) document.getElementById(id).value = car[key];
    }
    // Uploaded photos and the placeholder live on this site; the link field is only for https:// photos
    const imageInput = document.getElementById('car-image-url');
    if (imageInput.value.startsWith('/')) imageInput.value = '';
    document.getElementById('car-photo-hint').textContent = car && car.photo_file
      ? 'A photo is uploaded. Choose a file to replace it (JPG, PNG or WEBP, up to 5 MB).'
      : 'JPG, PNG or WEBP, up to 5 MB.';
    document.getElementById('car-features-input').value = car ? carFeatures(car).join(', ') : '';
    ['car-make', 'car-model', 'car-year', 'car-plate'].forEach(id => { document.getElementById(id).disabled = Boolean(car); });
    Modal.open('car-modal');
  },

  async submitCar() {
    const errorEl = document.getElementById('car-form-error');
    const form = document.getElementById('form-car');
    if (!form.checkValidity()) {
      const firstInvalid = form.querySelector(':invalid');
      const label = firstInvalid && form.querySelector(`label[for="${firstInvalid.id}"]`);
      errorEl.textContent = `Please check "${label ? label.textContent : 'the highlighted field'}": ${firstInvalid.validationMessage}`;
      errorEl.hidden = false;
      firstInvalid.focus();
      return;
    }

    const photo = document.getElementById('car-photo-file').files[0] || null;
    if (photo && photo.size > 5 * 1024 * 1024) {
      errorEl.textContent = 'The photo must be 5 MB or smaller.';
      errorEl.hidden = false;
      return;
    }

    const val = id => document.getElementById(id).value.trim();
    const body = {
      title: val('car-title'),
      category: val('car-category'),
      transmission: val('car-transmission'),
      fuel_type: val('car-fuel'),
      seats: val('car-seats'),
      luggage_capacity: val('car-luggage'),
      daily_rate: val('car-daily-rate'),
      security_deposit: val('car-security-deposit'),
      mileage_limit_km: val('car-mileage'),
      excess_km_rate: val('car-excess'),
      location_area: val('car-location'),
      features: val('car-features-input')
    };
    if (val('car-image-url')) body.image_url = val('car-image-url');
    if (!this.editingCarId) {
      Object.assign(body, { make: val('car-make'), model: val('car-model'), year: val('car-year'), plate_number: val('car-plate') });
    }

    const submitBtn = document.getElementById('btn-submit-car');
    submitBtn.disabled = true;
    try {
      let carId = this.editingCarId;
      if (carId) {
        await API.put(`/fleet/cars/${encodeURIComponent(carId)}`, body);
      } else {
        carId = (await API.post('/fleet/cars', body)).car.id;
        this.editingCarId = carId; // if the photo fails below, saving again edits this car instead of adding a copy
      }
      if (photo) {
        const form = new FormData();
        form.append('photo', photo);
        try {
          await API.post(`/fleet/cars/${encodeURIComponent(carId)}/photo`, form);
        } catch (err) {
          // The vehicle itself is saved: show it in the table now, even if the form is closed without retrying
          this.loadDashboard();
          throw new Error(`The vehicle was saved, but the photo was not: ${err.message}`);
        }
      }
      showToast(body.make ? 'Vehicle published to the fleet.' : 'Vehicle updated.', 'success');
      Modal.close('car-modal');
      this.loadDashboard();
      CarsModule.loadHubs();
      CarsModule.fetchCars();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  },

  async updateStatus(carId, status) {
    try {
      const res = await API.put(`/fleet/cars/${encodeURIComponent(carId)}`, { status });
      const standing = Number(res.upcoming_bookings) || 0;
      showToast(
        status === 'available' ? 'Car is bookable again.'
          : standing > 0 ? `Car hidden from new bookings. ${standing} existing ${standing === 1 ? 'booking still stands' : 'bookings still stand'}.`
            : 'Car hidden from new bookings.',
        'info'
      );
      this.fetchAnalytics();
      CarsModule.fetchCars();
    } catch (err) {
      showToast(`Could not update status: ${err.message}`, 'error');
      this.fetchCars();
    }
  },

  async deleteCar(carId) {
    const car = this.cars.find(c => c.id === carId);
    if (!confirm(`Remove ${car ? car.title : 'this vehicle'} from the fleet? Its booking history is kept.`)) return;
    try {
      const res = await API.delete(`/fleet/cars/${encodeURIComponent(carId)}`);
      showToast(res.message || 'Vehicle removed.', 'info');
      this.loadDashboard();
      CarsModule.loadHubs();
      CarsModule.fetchCars();
    } catch (err) {
      showToast(`Could not remove: ${err.message}`, 'error');
    }
  },

  async submitMaintenance() {
    try {
      await API.post('/fleet/maintenance', {
        car_id: document.getElementById('maint-car-select').value,
        service_type: document.getElementById('maint-service-type').value.trim(),
        cost: document.getElementById('maint-cost').value,
        service_date: document.getElementById('maint-date').value,
        notes: document.getElementById('maint-notes').value.trim()
      });
      Modal.close('add-maint-modal');
      showToast('Service logged.', 'success');
      this.fetchAnalytics();
      this.fetchMaintenance();
    } catch (err) {
      showToast(`Could not save: ${err.message}`, 'error');
    }
  }
};
