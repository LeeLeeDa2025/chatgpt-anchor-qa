(function() {
  'use strict';

  /* ============================================================
     Constants
     ============================================================ */

  var STREAM_STABLE_MS = 2000;
  var STREAM_TIMEOUT_MS = 90000;
  var STREAM_POLL_MS = 400;
  var STORAGE_KEY = 'chatgpt-anchor-qa';
  var URL_CHECK_INTERVAL = 800;

  /* ============================================================
     State
     ============================================================ */

  var pendingThreadId = null;
  var urlCheckTimer = null;
  var observerHealthTimer = null;
  var mainObserver = null;
  var currentConvId = null;

  /* ============================================================
     Helpers
     ============================================================ */

  function uid() {
    return 'aq_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  }

  function getConvId() {
    var m = location.pathname.match(/\/c\/([a-zA-Z0-9_-]+)/);
    return m ? m[1] : '_new_' + location.pathname.replace(/\//g, '_');
  }

  function htmlEscape(str) {
    var div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function simpleMD(text) {
    return htmlEscape(text)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/`(.+?)`/g, '<code>$1</code>')
      .replace(/\n/g, '<br>');
  }

  /* ============================================================
     Storage
     ============================================================ */

  function loadAllData() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function saveAllData(data) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      // localStorage full or unavailable
    }
  }

  function getConvData(convId) {
    var all = loadAllData();
    return all[convId] || {};
  }

  function saveConvData(convId, data) {
    var all = loadAllData();
    all[convId] = data;
    saveAllData(all);
  }

  /* ============================================================
     Thread Manager
     ============================================================ */

  var Threads = {
    _data: {}, // { threadId: ThreadNode }

    load: function(convId) {
      this._data = {};
      var saved = getConvData(convId);
      for (var key in saved) {
        if (saved.hasOwnProperty(key)) {
          this._data[key] = saved[key];
        }
      }
    },

    save: function(convId) {
      saveConvData(convId, this._data);
    },

    create: function(msgId, paraIdx, paraText, question) {
      var id = uid();
      this._data[id] = {
        id: id,
        msgId: msgId,
        paraIdx: paraIdx,
        paraText: paraText,
        question: question,
        answer: '',
        children: [],
        expanded: true,
        pending: true
      };
      this.save(getConvId());
      return this._data[id];
    },

    updateAnswer: function(id, answer) {
      if (this._data[id]) {
        this._data[id].answer = answer;
        this._data[id].pending = false;
        this.save(getConvId());
      }
    },

    failThread: function(id) {
      if (this._data[id]) {
        this._data[id].answer = '(Failed to get response)';
        this._data[id].pending = false;
        this.save(getConvId());
      }
    },

    addChild: function(parentId, childId) {
      if (this._data[parentId]) {
        this._data[parentId].children.push(childId);
        this.save(getConvId());
      }
    },

    get: function(id) { return this._data[id]; },

    toggle: function(id) {
      if (this._data[id]) {
        this._data[id].expanded = !this._data[id].expanded;
        this.save(getConvId());
      }
    },

    getForMessage: function(msgId) {
      var result = {};
      for (var key in this._data) {
        if (this._data.hasOwnProperty(key) && this._data[key].msgId === msgId) {
          result[this._data[key].paraIdx] = this._data[key];
        }
      }
      return result;
    },

    findByMsgAndPara: function(msgId, paraIdx) {
      for (var key in this._data) {
        if (this._data.hasOwnProperty(key)) {
          var t = this._data[key];
          if (t.msgId === msgId && t.paraIdx === paraIdx) {
            return t;
          }
        }
      }
      return null;
    }
  };

  /* ============================================================
     Chat Controller
     ============================================================ */

  var ChatCtrl = {
    getInput: function() {
      return (
        document.querySelector('#prompt-textarea') ||
        document.querySelector('[data-testid="chat-input"]') ||
        document.querySelector('div.ProseMirror[contenteditable="true"]') ||
        document.querySelector('form textarea') ||
        document.querySelector('form [contenteditable="true"]') ||
        document.querySelector('textarea[placeholder]') ||
        document.querySelector('[contenteditable="true"][data-placeholder]')
      );
    },

    getSendButton: function() {
      var btns = document.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) {
        var label = (btns[i].getAttribute('aria-label') || '').toLowerCase();
        var testid = btns[i].getAttribute('data-testid') || '';
        if (testid === 'send-button' || /send|submit|发送|send message/i.test(label)) {
          return btns[i];
        }
      }
      // Fallback: button inside the same form/container as the input
      var input = this.getInput();
      if (input) {
        var form = input.closest('form');
        if (form) {
          var btn = form.querySelector('button[type="submit"]') || form.querySelector('button');
          if (btn) return btn;
        }
        var parent = input.parentElement;
        while (parent && parent.tagName !== 'BODY') {
          var b = parent.querySelector('button');
          if (b) return b;
          parent = parent.parentElement;
        }
      }
      return null;
    },

    sendMessage: function(text) {
      var input = this.getInput();
      if (!input) {
        console.warn('[AnchorQA] Cannot find ChatGPT input element');
        return false;
      }

      input.focus({ preventScroll: true });

      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        // Use native value setter for React compatibility
        var desc = Object.getOwnPropertyDescriptor(
          input.tagName === 'TEXTAREA'
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype,
          'value'
        );
        if (desc && desc.set) {
          desc.set.call(input, text);
        } else {
          input.value = text;
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        // contenteditable div — clear then insert
        input.textContent = '';
        input.focus({ preventScroll: true });
        try {
          document.execCommand('selectAll', false, null);
          document.execCommand('insertText', false, text);
        } catch (e) {
          input.textContent = text;
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }

      // Verify text was set
      var currentVal = input.tagName === 'TEXTAREA' || input.tagName === 'INPUT'
        ? input.value : (input.textContent || input.innerText || '');
      if (!currentVal || currentVal.trim().length === 0) {
        console.warn('[AnchorQA] Input may not have been filled correctly');
      }

      // Wait for React to process, then click send or press Enter
      var btn = this.getSendButton();
      var self = this;
      var delay = btn ? 250 : 150;

      setTimeout(function() {
        // Re-query the button in case it was just enabled by React
        var sendBtn = self.getSendButton();
        if (sendBtn && !sendBtn.disabled && !sendBtn.hasAttribute('disabled')) {
          sendBtn.click();
        } else {
          // Fallback: dispatch Enter to the input
          input.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
            bubbles: true, cancelable: true
          }));
          // Also try submitting the parent form
          var form = input.closest('form');
          if (form) {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          }
        }
      }, delay);

      return true;
    },

    waitForResponse: function(callback) {
      var startTime = Date.now();
      var lastText = '';
      var stableCount = 0;
      var stableNeeded = Math.ceil(STREAM_STABLE_MS / STREAM_POLL_MS);

      var poll = function() {
        var elapsed = Date.now() - startTime;

        if (elapsed > STREAM_TIMEOUT_MS) {
          callback(new Error('timeout'), null);
          return;
        }

        var msgs = document.querySelectorAll('[data-message-author-role="assistant"]');
        if (msgs.length === 0) {
          setTimeout(poll, STREAM_POLL_MS);
          return;
        }

        var last = msgs[msgs.length - 1];
        var currentText = (last.textContent || '').trim();

        // Check for stop button - if it's gone, streaming might be done
        var stopBtn = document.querySelector('[data-testid="stop-button"], button[aria-label*="Stop"]');

        if (currentText === lastText && currentText.length > 0) {
          stableCount++;
          // If stable and no stop button visible, likely done
          if (stableCount >= stableNeeded && !stopBtn) {
            callback(null, last, currentText);
            return;
          }
        } else {
          lastText = currentText;
          stableCount = 0;
        }

        setTimeout(poll, STREAM_POLL_MS);
      };

      setTimeout(poll, 1000);
    }
  };

  /* ============================================================
     UI Renderer
     ============================================================ */

  var UI = {
    showInputBox: function(paraEl, msgId, paraIdx, quoteText) {
      var fullParaText = (paraEl.textContent || '').trim();
      var isSelection = (quoteText !== fullParaText);

      // Already has an active input?
      var existing = paraEl.querySelector('.aq-input-wrapper');
      if (existing) {
        existing.querySelector('.aq-input-field').focus();
        return;
      }

      // Close any other open inputs
      document.querySelectorAll('.aq-input-wrapper').forEach(function(w) { w.remove(); });

      // Show quote indicator
      var quoteHint = null;
      if (isSelection) {
        quoteHint = document.createElement('div');
        quoteHint.className = 'aq-quote-hint';
        quoteHint.textContent = '"' + (quoteText.length > 80 ? quoteText.slice(0, 80) + '...' : quoteText) + '"';
        if (paraEl.nextSibling) {
          paraEl.parentNode.insertBefore(quoteHint, paraEl.nextSibling);
        } else {
          paraEl.parentNode.appendChild(quoteHint);
        }
      }

      var wrapper = document.createElement('div');
      wrapper.className = 'aq-input-wrapper';

      var textarea = document.createElement('textarea');
      textarea.className = 'aq-input-field';
      textarea.placeholder = isSelection ?
        'Ask about the selected text...' :
        'What would you like to ask about this paragraph?';
      textarea.rows = 2;

      var actions = document.createElement('div');
      actions.className = 'aq-input-actions';

      var sendBtn = document.createElement('button');
      sendBtn.className = 'aq-btn aq-btn-send';
      sendBtn.textContent = 'Ask';

      var cancelBtn = document.createElement('button');
      cancelBtn.className = 'aq-btn aq-btn-cancel';
      cancelBtn.textContent = 'Cancel';

      actions.appendChild(sendBtn);
      actions.appendChild(cancelBtn);
      wrapper.appendChild(textarea);
      wrapper.appendChild(actions);

      if (paraEl.nextSibling) {
        paraEl.parentNode.insertBefore(wrapper, paraEl.nextSibling);
      } else {
        paraEl.parentNode.appendChild(wrapper);
      }

      textarea.focus();

      var cleanup = function() {
        wrapper.remove();
        if (quoteHint) quoteHint.remove();
      };

      var doSubmit = function() {
        var question = textarea.value.trim();
        if (!question) return;
        if (pendingThreadId) return;

        sendBtn.disabled = true;
        textarea.disabled = true;
        sendBtn.textContent = 'Asking...';

        // Create thread with the exact quoted text (selected or full paragraph)
        var thread = Threads.create(msgId, paraIdx, quoteText, question);
        pendingThreadId = thread.id;

        // Build contextualized message
        var fullMsg = 'Regarding this text from your previous answer:\n"""\n' +
          quoteText + '\n"""\n\n' +
          'My follow-up question: ' + question;

        // Replace input wrapper with loading placeholder
        var loadingEl = document.createElement('div');
        loadingEl.className = 'aq-loading';
        loadingEl.innerHTML = '<div class="aq-spinner"></div> Waiting for response...';
        loadingEl.setAttribute('data-aq-thread-id', thread.id);
        wrapper.parentNode.insertBefore(loadingEl, wrapper);
        cleanup();

        var sent = ChatCtrl.sendMessage(fullMsg);
        if (!sent) {
          Threads.failThread(thread.id);
          pendingThreadId = null;
          loadingEl.remove();
          return;
        }

        // Lock scroll position to the anchor paragraph
        var scrollLockPara = paraEl;
        var scrollLockTimer = null;
        function lockScroll() {
          scrollLockPara.scrollIntoView({ behavior: 'instant', block: 'center' });
        }
        // Fight against ChatGPT's auto-scroll-to-bottom
        lockScroll();
        scrollLockTimer = setInterval(lockScroll, 100);

        ChatCtrl.waitForResponse(function(err, msgEl, text) {
          // Release scroll lock
          clearInterval(scrollLockTimer);
          pendingThreadId = null;

          if (err) {
            clearInterval(scrollLockTimer);
            pendingThreadId = null;
            Threads.failThread(thread.id);
            loadingEl.innerHTML = '<span style="color:red">Failed to get response. Please try again.</span>';
            return;
          }

          Threads.updateAnswer(thread.id, text);

          loadingEl.remove();
          var card = UI.createThreadCard(thread, text, 0, msgEl);

          var insertRef = paraEl;
          var next = insertRef.nextSibling;
          while (next && next.classList && next.classList.contains('aq-thread-card')) {
            insertRef = next;
            next = insertRef.nextSibling;
          }
          if (insertRef.nextSibling) {
            insertRef.parentNode.insertBefore(card, insertRef.nextSibling);
          } else {
            insertRef.parentNode.appendChild(card);
          }

          UI.collapseOriginalMessages(msgEl);

          processMessageContent(card.querySelector('.aq-thread-answer-body'), 'thread_' + thread.id, 0);
        });
      };

      sendBtn.addEventListener('click', doSubmit);
      cancelBtn.addEventListener('click', cleanup);
      textarea.addEventListener('keydown', function(e) {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          doSubmit();
        }
        if (e.key === 'Escape') {
          cleanup();
        }
      });
    },

    createThreadCard: function(thread, answer, depth, originalMsgEl) {
      var card = document.createElement('div');
      card.className = 'aq-thread-card aq-expanded';
      card.setAttribute('data-aq-thread-id', thread.id);
      depth = Math.min(depth, 4);

      // Question bar (collapsible header)
      var bar = document.createElement('div');
      bar.className = 'aq-thread-question-bar';
      bar.innerHTML =
        '<span class="aq-toggle-icon">&#9654;</span>' +
        '<span class="aq-question-label">Q:</span>' +
        '<span class="aq-question-preview">' + htmlEscape(thread.question) + '</span>';

      bar.addEventListener('click', function() {
        Threads.toggle(thread.id);
        var t = Threads.get(thread.id);
        if (t && t.expanded) {
          card.classList.add('aq-expanded');
        } else {
          card.classList.remove('aq-expanded');
        }
      });

      // Answer body
      var body = document.createElement('div');
      body.className = 'aq-thread-answer-body';
      // Show the quoted text as a reference block
      var bodyHTML = '';
      if (thread.paraText) {
        bodyHTML += '<blockquote class="aq-quote">' + htmlEscape(thread.paraText) + '</blockquote>';
      }
      bodyHTML += simpleMD(answer);
      body.innerHTML = bodyHTML;
      body.setAttribute('data-aq-thread-answer', thread.id);

      card.appendChild(bar);
      card.appendChild(body);

      return card;
    },

    collapseOriginalMessages: function(assistantMsgEl) {
      if (!assistantMsgEl) return;

      try {
        // Find the user message that preceded this assistant message
        var userMsg = findPrecedingUserMessage(assistantMsgEl);

        // Collapse user message
        if (userMsg && !userMsg.classList.contains('aq-collapsed-msg')) {
          collapseSingleMessage(userMsg, 'anchor question');
        }

        // Collapse assistant message
        if (!assistantMsgEl.classList.contains('aq-collapsed-msg')) {
          collapseSingleMessage(assistantMsgEl, 'anchor answer');
        }
      } catch (e) {
        // Silently fail - collapsing is cosmetic
      }
    },

  };

  /* ============================================================
     Helper: find preceding user message
     ============================================================ */

  function findPrecedingUserMessage(assistantEl) {
    // Find the last user message that appears before this assistant in document order
    var allUserMsgs = document.querySelectorAll('[data-message-author-role="user"]');
    var lastBefore = null;
    for (var i = 0; i < allUserMsgs.length; i++) {
      var pos = allUserMsgs[i].compareDocumentPosition(assistantEl);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
        lastBefore = allUserMsgs[i];
      }
    }
    return lastBefore;
  }

  function collapseSingleMessage(msgEl, label) {
    // Add collapsed class
    msgEl.classList.add('aq-collapsed-msg');

    var labelEl = document.createElement('span');
    labelEl.className = 'aq-collapsed-label';
    labelEl.textContent = 'Anchored: ' + label + ' (click to expand)';
    labelEl.style.cssText = 'display:block;padding:4px 0;';

    // Insert label at top of message
    if (msgEl.firstChild) {
      msgEl.insertBefore(labelEl, msgEl.firstChild);
    } else {
      msgEl.appendChild(labelEl);
    }

    // Click to expand
    msgEl.addEventListener('click', function expandHandler() {
      msgEl.classList.remove('aq-collapsed-msg');
      msgEl.classList.add('aq-uncollapsed');
      var lbl = msgEl.querySelector('.aq-collapsed-label');
      if (lbl) lbl.remove();
      msgEl.removeEventListener('click', expandHandler);
    });
  }

  function insertAfter(refEl, newEl) {
    if (refEl.nextSibling) {
      refEl.parentNode.insertBefore(newEl, refEl.nextSibling);
    } else {
      refEl.parentNode.appendChild(newEl);
    }
  }

  /* ============================================================
     Message Parser
     ============================================================ */

  function getAnchorableElements(container) {
    var candidates = container.querySelectorAll('p, li, h1, h2, h3, h4, td, th, blockquote');
    var result = [];
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      var text = el.textContent.trim();
      // Skip empty elements, very short text, code blocks
      if (text.length < 15) continue;
      if (el.closest('pre, code, .aq-thread-card')) continue;
      result.push(el);
    }
    return result;
  }

  function processMessageContent(container, msgId, baseParaIdx) {
    var elements = getAnchorableElements(container);
    elements.forEach(function(el, idx) {
      el.classList.add('aq-anchorable');

      var paraIdx = baseParaIdx + idx;

      // Restore saved threads for this paragraph
      var existing = Threads.findByMsgAndPara(msgId, paraIdx);
      if (existing && existing.answer && !existing.pending) {
        var card = UI.createThreadCard(existing, existing.answer, 0, null);
        insertAfter(el, card);
        // Process nested threads within the answer body
        var body = card.querySelector('.aq-thread-answer-body');
        if (body) processMessageContent(body, 'thread_' + existing.id, 0);
      }
    });
  }

  function processAssistantMessage(msgEl, idx) {
    var msgId = msgEl.getAttribute('data-message-id') || String(idx);
    // Ensure message ID is preserved
    if (!msgEl.getAttribute('data-message-id')) {
      msgEl.setAttribute('data-message-id', msgId);
    }
    processMessageContent(msgEl, msgId, 0);
  }

  /* ============================================================
     Floating Ask Button (appears on text selection)
     ============================================================ */

  var floatingBtn = null;

  function getFloatingBtn() {
    if (floatingBtn) return floatingBtn;
    floatingBtn = document.createElement('button');
    floatingBtn.className = 'aq-floating-ask-btn';
    floatingBtn.innerHTML = '&#x2795;';
    floatingBtn.title = 'Ask about selected text';
    floatingBtn.style.display = 'none';
    document.body.appendChild(floatingBtn);
    return floatingBtn;
  }

  function findParagraphForNode(node) {
    // Walk up from the selection node to find an anchorable paragraph
    var el = node.nodeType === 1 ? node : node.parentElement;
    while (el && el !== document.body) {
      if (el.classList && el.classList.contains('aq-anchorable')) return el;
      if (el.tagName === 'P' || el.tagName === 'LI' || /^H[1-4]$/.test(el.tagName)) return el;
      el = el.parentElement;
    }
    return null;
  }

  function getSelectionInfo() {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;

    var range = sel.getRangeAt(0);
    var text = sel.toString().trim();
    if (text.length < 3) return null;

    var paraEl = findParagraphForNode(range.commonAncestorContainer);
    if (!paraEl) return null;

    // Check selection is within an assistant message (not our injected UI)
    var assistantMsg = paraEl.closest('[data-message-author-role="assistant"]');
    if (!assistantMsg) return null;
    if (assistantMsg.closest('.aq-thread-card')) return null;

    var msgId = assistantMsg.getAttribute('data-message-id') || '';
    var paras = getAnchorableElements(assistantMsg);
    var paraIdx = 0;
    for (var i = 0; i < paras.length; i++) {
      if (paras[i] === paraEl || paraEl.contains(paras[i]) || paras[i].contains(paraEl)) {
        paraIdx = i; break;
      }
    }

    return { paraEl: paraEl, msgId: msgId, paraIdx: paraIdx, quoteText: text };
  }

  function positionFloatingBtn() {
    var btn = getFloatingBtn();
    var info = getSelectionInfo();
    if (!info) {
      btn.style.display = 'none';
      return;
    }

    var sel = window.getSelection();
    var range = sel.getRangeAt(0);
    var rect = range.getBoundingClientRect();

    btn.style.display = 'flex';
    btn.style.position = 'fixed';
    btn.style.left = Math.min(rect.right + 6, window.innerWidth - 36) + 'px';
    btn.style.top = Math.max(rect.bottom - 18, 8) + 'px';
    btn.style.zIndex = '9999';

    // Store selection info on button for click handler
    btn._aqInfo = info;
  }

  function hideFloatingBtn() {
    if (floatingBtn) floatingBtn.style.display = 'none';
  }

  // Listen for selections
  document.addEventListener('mouseup', function() {
    setTimeout(positionFloatingBtn, 60);
  });

  document.addEventListener('keyup', function(e) {
    if (e.key === 'Shift') {
      setTimeout(positionFloatingBtn, 60);
    }
  });

  document.addEventListener('selectionchange', function() {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      hideFloatingBtn();
    }
  });

  // Click handler for floating button
  getFloatingBtn().addEventListener('click', function(e) {
    e.preventDefault();
    e.stopPropagation();
    var info = floatingBtn._aqInfo;
    if (!info) return;
    hideFloatingBtn();
    UI.showInputBox(info.paraEl, info.msgId, info.paraIdx, info.quoteText);
  });

  // Hide floating button when clicking elsewhere
  document.addEventListener('mousedown', function(e) {
    if (floatingBtn && e.target !== floatingBtn && !floatingBtn.contains(e.target)) {
      hideFloatingBtn();
    }
  });

  /* ============================================================
     DOM Observer
     ============================================================ */

  function findConversationContainer() {
    return (
      document.querySelector('[role="presentation"] .flex.flex-col') ||
      document.querySelector('main') ||
      document.querySelector('[data-testid="conversation-turn"]') ||
      document.querySelector('#__next main') ||
      document.body
    );
  }

  function findAllAssistantMessages() {
    return document.querySelectorAll('[data-message-author-role="assistant"]');
  }

  function processAllExistingMessages() {
    var messages = findAllAssistantMessages();
    messages.forEach(function(msg, idx) {
      if (msg.hasAttribute('data-aq-processed')) return;
      msg.setAttribute('data-aq-processed', '1');
      processAssistantMessage(msg, idx);
    });
  }

  function startObserver() {
    if (mainObserver) mainObserver.disconnect();

    var container = findConversationContainer();
    if (!container) {
      setTimeout(startObserver, 1000);
      return;
    }

    mainObserver = new MutationObserver(function(mutations) {
      var shouldProcess = false;
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        for (var j = 0; j < m.addedNodes.length; j++) {
          var node = m.addedNodes[j];
          if (node.nodeType === 1) {
            if (node.querySelectorAll) {
              var msgs = node.querySelectorAll('[data-message-author-role="assistant"]');
              if (msgs.length > 0) shouldProcess = true;
            }
            if (node.getAttribute && node.getAttribute('data-message-author-role') === 'assistant') {
              shouldProcess = true;
            }
          }
        }
      }
      if (shouldProcess) {
        requestAnimationFrame(function() {
          processAllExistingMessages();
        });
      }
    });

    mainObserver.observe(container, {
      childList: true,
      subtree: true
    });

    // Periodically verify observer is still attached to live DOM
    if (observerHealthTimer) clearInterval(observerHealthTimer);
    observerHealthTimer = setInterval(function() {
      if (!document.contains(container)) {
        // Container was removed from DOM - restart
        startObserver();
      }
    }, 2000);
  }

  /* ============================================================
     URL / Conversation Change Detection
     ============================================================ */

  function checkConvChange() {
    var newId = getConvId();
    if (newId !== currentConvId) {
      // Save current
      if (currentConvId) Threads.save(currentConvId);

      currentConvId = newId;

      // Load new
      Threads.load(currentConvId);

      // Reset processed flags on ALL elements (some may be stale)
      var processed = document.querySelectorAll('[data-aq-processed]');
      processed.forEach(function(el) { el.removeAttribute('data-aq-processed'); });

      // Restart observer (container may have been replaced during SPA nav)
      startObserver();

      // Process messages - retry a few times in case DOM is still loading
      var retries = 0;
      var maxRetries = 5;
      var tryProcess = function() {
        var msgs = findAllAssistantMessages();
        if (msgs.length > 0 || retries >= maxRetries) {
          processAllExistingMessages();
        } else {
          retries++;
          setTimeout(tryProcess, 400);
        }
      };
      setTimeout(tryProcess, 300);
    }
  }

  /* ============================================================
     Init
     ============================================================ */

  function init() {
    currentConvId = getConvId();
    Threads.load(currentConvId);

    // Process existing messages
    setTimeout(function() {
      processAllExistingMessages();
    }, 1000);

    // Start observer
    setTimeout(startObserver, 800);

    // Poll for URL changes (SPA navigation)
    urlCheckTimer = setInterval(checkConvChange, URL_CHECK_INTERVAL);

    // Also observe pushState
    var _pushState = history.pushState;
    history.pushState = function() {
      _pushState.apply(this, arguments);
      setTimeout(checkConvChange, 500);
    };
    var _replaceState = history.replaceState;
    history.replaceState = function() {
      _replaceState.apply(this, arguments);
      setTimeout(checkConvChange, 500);
    };
  }

  // Start when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
