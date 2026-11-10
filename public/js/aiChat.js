const AIChatModule = {
  chatHistory: [],

  init() {
    this.bindEvents();
  },

  bindEvents() {
    const toggleBtn = document.getElementById('btn-toggle-ai-chat');
    const minimizeBtn = document.getElementById('btn-minimize-ai');
    const chatWindow = document.getElementById('ai-chat-window');
    const form = document.getElementById('ai-chat-form');
    const input = document.getElementById('ai-chat-input');

    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        chatWindow.classList.toggle('active');
        if (chatWindow.classList.contains('active') && input) {
          input.focus();
        }
      });
    }

    if (minimizeBtn) {
      minimizeBtn.addEventListener('click', () => {
        chatWindow.classList.remove('active');
      });
    }

    // Quick chip prompts
    document.querySelectorAll('.chip-prompt').forEach(chip => {
      chip.addEventListener('click', () => {
        const prompt = chip.getAttribute('data-prompt');
        this.sendMessage(prompt);
      });
    });

    if (form) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (text) {
          this.sendMessage(text);
          input.value = '';
        }
      });
    }
  },

  async sendMessage(userText) {
    const messagesContainer = document.getElementById('ai-chat-messages');
    if (!messagesContainer) return;

    // Append user message
    const userMsgEl = document.createElement('div');
    userMsgEl.className = 'ai-msg ai-msg-user';
    userMsgEl.innerHTML = `<div class="ai-msg-content">${escapeHTML(userText)}</div>`;
    messagesContainer.appendChild(userMsgEl);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;

    // Show bot typing indicator
    const typingEl = document.createElement('div');
    typingEl.className = 'ai-msg ai-msg-bot';
    typingEl.id = 'ai-typing-indicator';
    typingEl.innerHTML = `
      <div class="ai-msg-avatar" aria-hidden="true">W</div>
      <div class="ai-msg-content ai-typing">Checking the fleet…</div>
    `;
    messagesContainer.appendChild(typingEl);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;

    try {
      const res = await API.post('/ai/chat', {
        message: userText,
        history: this.chatHistory.slice(-10) // keep requests small (100 KB body limit)
      });

      typingEl.remove();

      if (res.success && res.data) {
        const botData = res.data;
        const botMsgEl = document.createElement('div');
        botMsgEl.className = 'ai-msg ai-msg-bot';

        // Escape first, then format markdown (bold, lists, breaks), so model output can never inject HTML
        const formatted = this.formatMarkdown(escapeHTML(botData.message));

        // Add recommended car mini-cards if returned
        let carsHtml = '';
        if (botData.recommendedCars && botData.recommendedCars.length > 0) {
          carsHtml = `
            <div class="ai-recs">
              ${botData.recommendedCars.map(c => `
                <div class="ai-rec">
                  <div>
                    <div class="ai-rec-title">${escapeHTML(c.title)}</div>
                    <div class="ai-rec-meta">${formatPKR(c.daily_rate)} / day · ${Number(c.seats)} seats</div>
                  </div>
                  <button type="button" class="btn btn-sm btn-primary btn-ai-pick-car" data-car-id="${escapeHTML(c.id)}" data-start="${escapeHTML(botData.dates ? botData.dates.start : '')}" data-end="${escapeHTML(botData.dates ? botData.dates.end : '')}">Book</button>
                </div>
              `).join('')}
            </div>
          `;
        }

        botMsgEl.innerHTML = `
          <div class="ai-msg-avatar" aria-hidden="true">W</div>
          <div class="ai-msg-content">
            ${formatted}
            ${carsHtml}
          </div>
        `;

        messagesContainer.appendChild(botMsgEl);

        // Attach listener to instant book buttons
        botMsgEl.querySelectorAll('.btn-ai-pick-car').forEach(btn => {
          btn.addEventListener('click', (e) => {
            const btnEl = e.currentTarget;
            const start = btnEl.getAttribute('data-start');
            const end = btnEl.getAttribute('data-end');
            document.getElementById('ai-chat-window').classList.remove('active');
            // Book for the dates the assistant just checked, if it checked any
            BookingModule.openBookingModal(btnEl.getAttribute('data-car-id'), start && end ? { start, end } : null);
          });
        });

        messagesContainer.scrollTop = messagesContainer.scrollHeight;
        this.chatHistory.push({ role: 'user', content: userText }, { role: 'assistant', content: botData.message });
      }
    } catch (err) {
      typingEl.remove();
      const errEl = document.createElement('div');
      errEl.className = 'ai-msg ai-msg-bot';
      errEl.innerHTML = `
        <div class="ai-msg-avatar" aria-hidden="true">W</div>
        <div class="ai-msg-content ai-error">The assistant is unavailable: ${escapeHTML(err.message)}</div>
      `;
      messagesContainer.appendChild(errEl);
    }
  },

  formatMarkdown(text) {
    if (!text) return '';
    let html = text
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.*?)\*/g, '<em>$1</em>')
      .replace(/(^|\s)_(.+?)_(?=\s|$)/g, '$1<em>$2</em>')
      .replace(/\n\n/g, '<br><br>')
      .replace(/\n- /g, '<br>• ')
      .replace(/\n/g, '<br>');
    return html;
  }
};
