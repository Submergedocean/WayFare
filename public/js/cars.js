// features is user-supplied and not guaranteed to be an array
function carFeatures(car) {
  return Array.isArray(car.features) ? car.features : [];
}

const CarsModule = {
  cars: [],
  activeCategory: 'All',

  init() {
    document.querySelectorAll('.filter-pills .pill').forEach(pill => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('.filter-pills .pill').forEach(p => p.classList.toggle('active', p === pill));
        this.activeCategory = pill.getAttribute('data-filter-cat');
        this.fetchCars();
      });
    });

    const start = document.getElementById('filter-start-date');
    const end = document.getElementById('filter-end-date');
    start.min = karachiDate(0);
    start.max = karachiDate(BOOKING_RULES.maxAdvanceDays);
    end.min = karachiDate(0);
    // Keep the return date picker from offering days before the chosen pickup or beyond the longest rental
    start.addEventListener('change', () => {
      end.min = start.value || karachiDate(0);
      end.max = isISODate(start.value) ? lastReturnDate(start.value) : '';
      if (end.value && start.value && end.value < start.value) end.value = start.value;
      if (end.value && end.max && end.value > end.max) end.value = end.max;
    });

    document.getElementById('search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.fetchCars();
    });
    document.getElementById('filter-pickup-area').addEventListener('change', () => this.fetchCars());

    // The whole card opens the booking form (a full-card button sits on top of it)
    document.getElementById('cars-grid-container').addEventListener('click', (e) => {
      const btn = e.target.closest('.btn-book-car');
      if (btn) BookingModule.openBookingModal(btn.getAttribute('data-car-id'));
    });
  },

  // Hub options come from the cars' real locations, so every car can be found
  async loadHubs() {
    try {
      const res = await API.get('/cars');
      const hubs = [...new Set((res.cars || []).map(c => c.location_area))].sort();
      const options = hubs.map(h => `<option value="${escapeHTML(h)}">${escapeHTML(shortHub(h))}</option>`).join('');
      const fill = (id, firstOption) => {
        const select = document.getElementById(id);
        const current = select.value;
        select.innerHTML = firstOption + options;
        if ([...select.options].some(o => o.value === current)) select.value = current;
      };
      fill('filter-pickup-area', '<option value="All">Any hub</option>');
      fill('filter-return-area', '<option value="">Same as pickup</option>');
    } catch (err) {
      // The catalog itself will show the error
    }
  },

  // Where the customer wants to return the car, if they chose a different hub in the search sign
  getReturnHub() {
    return document.getElementById('filter-return-area').value || null;
  },

  // Returns { start, end } when the search bar holds a valid range, null when empty; throws a message when invalid
  readSearchDates() {
    const start = document.getElementById('filter-start-date').value;
    const end = document.getElementById('filter-end-date').value;
    if (!start && !end) return null;
    if (!start || !end) throw new Error('Choose both a pickup date and a return date, or clear both to see all cars.');
    const problem = bookingDatesProblem(start, end);
    if (problem) throw new Error(problem);
    return { start, end };
  },

  // Used by the booking modal to start from the dates the customer searched for
  getSearchDates() {
    try {
      return this.readSearchDates();
    } catch (err) {
      return null;
    }
  },

  showSearchError(message) {
    const el = document.getElementById('search-error');
    el.textContent = message || '';
    el.hidden = !message;
  },

  async fetchCars() {
    const container = document.getElementById('cars-grid-container');
    const countDesc = document.getElementById('fleet-count-desc');

    let dates;
    try {
      dates = this.readSearchDates();
      this.showSearchError('');
    } catch (err) {
      this.showSearchError(err.message);
      return;
    }

    const params = new URLSearchParams({ category: this.activeCategory });
    const area = document.getElementById('filter-pickup-area').value;
    if (area && area !== 'All') params.set('location_area', area);
    if (dates) {
      params.set('start_date', dates.start);
      params.set('end_date', dates.end);
    }

    container.innerHTML = '<div class="empty-state">Loading cars…</div>';
    try {
      const res = await API.get(`/cars?${params}`);
      this.cars = res.cars || [];
      this.renderCars(this.cars, dates);
      const noun = this.cars.length === 1 ? 'car' : 'cars';
      countDesc.textContent = dates
        ? `${this.cars.length} ${noun} free from ${formatDate(dates.start)} to ${formatDate(dates.end)}`
        : `${this.cars.length} ${noun} listed. Choose dates above to see which are free.`;
    } catch (err) {
      if (err.status === 400) this.showSearchError(err.message);
      container.innerHTML = `<div class="empty-state">Could not load cars: ${escapeHTML(err.message)}</div>`;
      countDesc.textContent = '';
    }
  },

  renderCars(carsList, dates) {
    const container = document.getElementById('cars-grid-container');

    if (!carsList.length) {
      container.innerHTML = `
        <div class="empty-state grid-span">
          <p class="empty-title">${dates ? 'No cars are free for those dates here.' : 'No cars match this filter.'}</p>
          <p>Try other dates, another pickup hub or a different class.</p>
        </div>`;
      return;
    }

    container.innerHTML = carsList.map(car => {
      const trips = Number(car.total_trips) || 0;
      const carClass = car.category === 'Luxury' ? 'executive' : String(car.category).toLowerCase();
      return `
        <article class="car-card">
          <div class="car-photo">
            <img src="${escapeHTML(safeImageURL(car.image_url))}" alt="" class="car-image" loading="lazy" referrerpolicy="no-referrer" data-car-photo>
          </div>
          <div class="car-body">
            <div class="car-head">
              <h3 class="car-title">${escapeHTML(car.title)}</h3>
              <span class="plate">${escapeHTML(car.plate_number)}</span>
            </div>
            <p class="car-meta">${escapeHTML(car.year)} · ${escapeHTML(carClass)} · ${Number(car.seats) || 0} seats · ${escapeHTML(shortHub(car.location_area))}</p>
            <p class="car-extra">${escapeHTML(car.transmission)} · ${escapeHTML(car.fuel_type)}${trips > 0 ? ` · ${trips} completed ${trips === 1 ? 'trip' : 'trips'}` : ''}</p>
            <div class="car-price-row">
              <p class="car-price"><span class="price-num">${formatPKR(car.daily_rate)}</span><span class="price-unit"> / day</span></p>
              <p class="car-deposit">+ ${formatPKR(car.security_deposit)} deposit</p>
            </div>
          </div>
          <button type="button" class="btn-book-car card-cover" data-car-id="${escapeHTML(car.id)}" aria-label="Reserve ${escapeHTML(car.title)}"></button>
        </article>`;
    }).join('');

    // Broken photo links fall back to a generic car photo (no inline handlers: the CSP blocks them)
    container.querySelectorAll('img.car-image').forEach(img => {
      img.addEventListener('error', () => { img.src = FALLBACK_CAR_IMAGE; }, { once: true });
    });
  }
};
