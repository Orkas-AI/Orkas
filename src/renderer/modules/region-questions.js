// Trusted PC chrome only. The model, documents and application iframes never
// supply draft identities, receipts, answer associations or filesystem grants.
(function () {
  'use strict';
  let editor = null;
  let sourceOpenEpoch = 0, referenceEpoch = 0;
  const tt = key => t('region_questions.' + key);
  const statusKeys = { queued: 'chat.task_status_queued', running: 'chat.task_status_running',
    waiting_input: 'chat.task_status_waiting_input', completed: 'chat.task_status_done',
    failed: 'chat.task_status_failed', stopped: 'chat.task_status_stopped', cancelled: 'chat.task_status_cancelled' };
  async function call(action, payload = {}) {
    const response = await window.orkas.invoke('regionQuestions.call', { action, ...payload });
    if (!response?.ok) throw Object.assign(new Error('region_unavailable'), { code: response?.code });
    return response;
  }
  function errorText(error) {
    if (['batch_limit', 'invalid_question', 'region_text_limit'].includes(error?.code)) return tt('limit');
    if (error?.code === 'invalid_region') return tt('invalid');
    if (error?.code === 'unsupported_source') return tt('unsupported_source');
    if (error?.code === 'stale_draft') return tt('stale');
    if (error?.code === 'draft_history_limit') return tt('drafts_limit');
    if (['render_timeout', 'renderer_busy'].includes(error?.code)) return tt('busy');
    if (['document_limit', 'page_limit', 'file_too_large'].includes(error?.code)) return tt('document_limit');
    if (['unsupported_document', 'unsupported_format', 'encrypted_document'].includes(error?.code)) return tt('unsupported_file');
    return tt('unavailable');
  }
  function node(tag, cls, text) {
    const el = document.createElement(tag); if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text; return el;
  }
  function button(label, fn, primary) {
    const el = node('button', 'btn btn-sm' + (primary ? ' btn-primary' : ''), label);
    el.type = 'button'; el.addEventListener('click', fn); return el;
  }
  async function hasSavedQuestions(cid) {
    try { return (await call('has_drafts', { cid })).hasDrafts === true; }
    catch (_) { return false; }
  }
  async function manageDrafts(cid, source, isCurrent = () => true) {
    const originCid = typeof currentCid === 'undefined' ? null : currentCid;
    const history = document.getElementById('chat-history');
    const current = () => isCurrent() && (typeof currentCid === 'undefined' ? null : currentCid) === originCid
      && document.getElementById('chat-history') === history;
    try {
      const info = await call('manage', { cid, ...(source ? { source } : {}) });
      if (!current()) return;
      if (!info.drafts.length) { await uiAlert(tt('no_drafts')); return; }
      const labels = info.drafts.map((d, i) => [
        d.kind === 'batch' ? (d.cancelled ? t('chat.task_status_cancelled') : tt('pending'))
          : d.batchId && !d.cancelled ? tt('pending') : tt('draft'),
        d.fileName || tt('title'), `${i + 1} (${d.items.length})`,
      ].join(' · '));
      const chosen = await uiChoice({ title: tt('manage'), message: info.conversationTitle,
        choices: labels.map((label, i) => ({ id: String(i), label })), cancelLabel: t('common.close') });
      if (!current() || chosen === null || chosen === undefined) return;
      const d = info.drafts[Number(chosen)]; if (!d) return;
      const choices = [{ id: 'copy', label: t('memory.copy_content') }];
      if (d.kind === 'draft' && (!d.batchId || d.cancelled)) choices.push({ id: 'discard', label: t('common.delete'), style: 'danger' });
      if (d.canResume) choices.push({ id: 'resume', label: t('chat.retry_btn') });
      if (d.canAbandon) choices.push({ id: 'abandon', label: t('chat.stop_reply') });
      const questions = d.items.map((q, i) => `${i + 1}. [${q.page}] ${q.question}`).join('\n\n');
      const action = await uiChoice({ title: labels[Number(chosen)],
        message: [info.conversationTitle, questions, tt('recover_hint')].filter(Boolean).join('\n\n'),
        choices, cancelLabel: t('common.close') });
      if (!current() || !action) return;
      if (action === 'copy') {
        try { await navigator.clipboard.writeText(questions); }
        catch (_) { if (current()) await uiAlert(t('memory.copy_failed')); return; }
        if (current()) await uiAlert(t('memory.copied_inline'));
      } else if (action === 'resume') {
        const result = await call('resume', { cid, batchId: d.batchId });
        if (!current()) return;
        if (result.batch.cancelled) { await uiAlert(t('chat.task_status_cancelled')); return; }
        if (window.OrkasPreviewHost) {
          await uiAlert(result.batch.acceptance.status === 'accepted' ? t('chat.task_status_queued') : tt('unknown'));
          return;
        }
        await goSource(d.source);
        submitToConversation(d.source, undefined, d.batchId);
      } else {
        const ok = await uiConfirm({ title: labels[Number(chosen)],
          message: [info.conversationTitle, tt(action === 'discard' ? 'discard_hint' : 'stop_hint')].filter(Boolean).join('\n\n'),
          danger: action === 'discard' });
        if (!ok || !current()) return;
        if (action === 'discard') await call('discard', { source: d.source, revision: d.revision });
        else if (action === 'abandon') await call('abandon', { cid, batchId: d.batchId });
      }
    } catch (error) { if (current()) await uiAlert(errorText(error)); }
  }
  async function goSource(source, submitRevision) {
    const origin = editor;
    await call('return', { cid: source.conversationId });
    if (window.OrkasPreviewHost) {
      const result = await window.orkas.invoke('previewWindows.requestOwner', {
        kind: submitRevision === undefined ? 'region-source' : 'region-submit',
        ...(submitRevision === undefined ? {} : { regionSource: source, revision: submitRevision }),
      });
      if (!result?.ok) throw Object.assign(new Error('source_unavailable'), { code: result?.code });
      if (editor !== origin) return;
      await closeChatFileViewer({ force: true });
      await window.OrkasPreviewHost.close();
    } else {
      await setView('conversation', source.conversationId);
      if (currentCid !== source.conversationId) throw new Error('source_unavailable');
      if (editor !== origin) return;
      if (submitRevision !== undefined) submitToConversation(source, submitRevision);
      await closeChatFileViewer({ force: true });
    }
  }
  function submitToConversation(source, revision, observeOnlyBatchId) {
    const host = document.getElementById('chat-history');
    const progress = node('div', 'region-question-progress', t('common.loading'));
    progress.setAttribute('role', 'status'); host?.append(progress);
    // setView starts history loading without awaiting its first paint. Keep
    // this non-message status attached through that replacement, but never
    // resurrect it after navigation or once its canonical message is ready.
    const navigation = typeof _composerNavigationEpoch === 'undefined' ? null : _composerNavigationEpoch;
    let finished = false;
    const keepProgress = () => {
      if (finished || (typeof currentCid !== 'undefined' && currentCid !== source.conversationId)
        || (navigation !== null && _composerNavigationEpoch !== navigation) || !host?.isConnected) {
        observer.disconnect(); progress.remove(); return false;
      }
      if (!progress.isConnected) host.append(progress);
      return true;
    };
    const observer = new MutationObserver(keepProgress);
    if (host) observer.observe(host, { childList: true });
    const finishProgress = () => { finished = true; observer.disconnect(); progress.remove(); };
    let observeTimer;
    async function observe(batchId) {
      clearTimeout(observeTimer);
      if (!keepProgress()) return;
      try {
        const view = await call('batch_status', { cid: source.conversationId, batchId });
        if (!keepProgress()) return;
        if (view.messageReady) {
          finishProgress();
          if (typeof loadConversationHistory === 'function' && currentCid === source.conversationId) void loadConversationHistory(source.conversationId);
          return;
        }
        if (view.batch.cancelled) { progress.textContent = t('chat.task_status_cancelled'); return; }
        progress.replaceChildren(node('span', '', view.batch.acceptance.status === 'rejected'
          ? t('chat.send_failed', { msg: tt('unavailable') })
          : view.batch.acceptance.status === 'unknown' || view.batch.items.some(item => item.status === 'uncertain')
            ? tt('unknown') : t('chat.task_status_queued')));
        if (view.canResume) progress.append(button(t('chat.retry_btn'), async event => {
          event.currentTarget.disabled = true;
          try { await call('resume', { cid: source.conversationId, batchId }); await observe(batchId); }
          catch (error) { progress.textContent = errorText(error); }
        }));
        observeTimer = setTimeout(() => observe(batchId), 1500);
      } catch (error) { if (progress.isConnected) progress.replaceChildren(node('span', '', errorText(error)),
        button(tt('manage'), () => manageDrafts(source.conversationId, source))); }
    }
    if (observeOnlyBatchId) { void observe(observeOnlyBatchId); return; }
    call('submit', { source, revision }).then(({ batch }) => {
      if (!keepProgress()) return;
      if (batch.acceptance.status === 'accepted') {
        void observe(batch.id);
      } else {
        progress.replaceChildren(node('span', '', batch.acceptance.status === 'rejected'
          ? t('chat.send_failed', { msg: tt('unavailable') }) : tt('unknown')),
          button(t('chat.retry_btn'), () => { finishProgress(); submitToConversation(source, revision); }));
      }
    }).catch(error => {
      if (!keepProgress()) return;
      progress.replaceChildren(node('span', '', errorText(error)), button(t('common.back'), () => { finishProgress(); openSource(source); }),
        button(tt('manage'), () => manageDrafts(source.conversationId, source)));
    });
  }
  async function openSource(source, location) {
    const epoch = ++sourceOpenEpoch, initialSeq = _viewerRenderSeq;
    const navigation = typeof _composerNavigationEpoch === 'undefined' ? null : _composerNavigationEpoch;
    const current = () => epoch === sourceOpenEpoch && (navigation === null || navigation === _composerNavigationEpoch);
    try {
      const original = await call('view_source', { source });
      if (!current() || initialSeq !== _viewerRenderSeq) return;
      const kind=_kindOf(original.path);
      if(source.format==='preview' && location && !window.OrkasPreviewHost && window.OrkasPreviewWindows){
        const options={cid:source.conversationId,absPath:original.path,regionReference:{cid:source.conversationId,batchId:location.batchId,regionId:location.regionId,...(location.previewViewport?{viewport:location.previewViewport}:{})}};
        if(kind==='image')await window.OrkasPreviewWindows.image(_chatMediaLocalUrl(original.path),location.fileName||'',options);
        else await window.OrkasPreviewWindows.open({kind:'file',path:original.path,title:location.fileName||'',options:window.OrkasPreviewWindows.options(options)});
        return;
      }
      const activeHost=kind==='image'?_lightboxEl:_viewerBody;
      const activePath=kind==='image'?_lightboxCurrentFile?.absPath:_viewerCurrentPath;
      if(source.format==='preview' && activeHost && activePath===original.path){
        if(kind==='image'&&location?.previewImageState){
          const state=location.previewImageState;
          const transition=_lightboxImg.style.transition;_lightboxImg.style.transition='none';
          _scale=state.scale;_tx=state.tx;_ty=state.ty;_applyTransform();
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          _lightboxImg.style.transition=transition;
        }
        await inlineMount(activeHost,{source,location,onEditing:dirty=>{_viewerDirty=dirty;window.OrkasPreviewHost?.setDirty(dirty);}});return;
      }

      if(kind==='image'){
        openChatImageLightbox(_chatMediaLocalUrl(original.path),location?.fileName||'',{absPath:original.path,cid:source.conversationId});
        await new Promise(r=>setTimeout(r,300));
        await inlineMount(_lightboxEl,{source,location});return;
      }
      const render = source.format === 'pdf' ? _renderPdfBody : kind==='markdown'?_renderMarkdownBody:kind==='text'?_renderTextBody:kind==='html'?_renderHtmlBody:_renderOfficeBody;
      await render(original.path, location?.fileName || original.path.split(/[\\/]/).pop() || tt('title'), source.conversationId);
      const seq=_viewerRenderSeq;
      if (!current()) return;
      const frame = _viewerBody.querySelector('iframe[name="orkas-region-document"],iframe[name="orkas-region-preview"]');
      if (frame && (!frame.contentWindow || frame.classList.contains('chat-file-viewer-loading-resource'))) {
        await new Promise(resolve => { frame.addEventListener('load', resolve, { once: true }); setTimeout(resolve, 5000); });
      }
      if (!current() || seq !== _viewerRenderSeq || (frame && !_viewerBody.contains(frame))) return;
      await inlineMount(_viewerBody, { source, location, onEditing: dirty => {
        _viewerDirty = dirty; window.OrkasPreviewHost?.setDirty(dirty);
      }});
    } catch (error) {
      console.info('[region-questions] source view unavailable', {
        kind: error instanceof TypeError ? 'TypeError' : error instanceof ReferenceError ? 'ReferenceError' : 'unavailable',
      });
      await uiAlert(errorText(error));
    }
  }
  async function reference(cid, batchId, regionId) {
    const epoch = ++referenceEpoch;
    try {
      const { location } = await call('locate', { cid, batchId, regionId });
      if (epoch !== referenceEpoch) return;
      await openSource(location.source, { ...location, batchId });
    } catch (error) { await uiAlert(errorText(error)); }
  }
  // Status belongs to the batch, not to individual message rows. Weak row
  // subscriptions let terminal batches keep their retry actions without
  // retaining removed history DOM or running a cleanup polling loop.
  const batchViews = new Map();
  const rowSubscriptions = new WeakMap();
  let batchScope = '';
  const scopeFor = cid => JSON.stringify([typeof currentUserId === 'undefined' ? null : currentUserId, cid]);
  function batchViewActive(view) {
    return batchViews.get(view.id) === view && view.scope === scopeFor(view.cid)
      && (typeof currentCid === 'undefined' || currentCid === view.cid);
  }
  function liveSubscribers(view) {
    const live = [];
    for (const ref of view.rows) {
      const subscriber = ref.deref();
      if (subscriber?.row.isConnected && rowSubscriptions.get(subscriber.row) === subscriber) live.push(subscriber);
      else view.rows.delete(ref);
    }
    return live;
  }
  function scheduleBatchView(view, delay) {
    if (!batchViewActive(view) || view.timer !== undefined || view.inFlight) return;
    // New chat rows are decorated before they are attached to history.
    // Defer their connection check to the first timer, as before.
    if (delay > 0 && !liveSubscribers(view).length) return;
    view.timer = setTimeout(() => { view.timer = undefined; return refreshBatchView(view); }, delay);
  }
  async function refreshBatchView(view, afterMutation = false) {
    if (!batchViewActive(view)) return;
    if (view.inFlight) {
      if (!afterMutation) return view.inFlight;
      // A retry/resume may finish during a status read. Its receipt needs a
      // fresh read, rather than reusing the pre-mutation response.
      await view.inFlight;
      return refreshBatchView(view);
    }
    clearTimeout(view.timer); view.timer = undefined;
    if (!liveSubscribers(view).length) { batchViews.delete(view.id); return; }
    let pending = false;
    view.inFlight = (async () => {
      try {
        const result = await call('batch_status', { cid: view.cid, batchId: view.id });
        if (!batchViewActive(view)) return;
        for (const subscriber of liveSubscribers(view)) subscriber.render(result);
        pending = !result.batch.cancelled && result.batch.items.some(item => ['queued', 'running', 'uncertain'].includes(item.status));
      } catch (error) {
        if (batchViewActive(view)) for (const subscriber of liveSubscribers(view)) subscriber.error(error);
      } finally {
        view.inFlight = null;
        if (view.refreshRequested) {
          view.refreshRequested = false;
          scheduleBatchView(view, 0);
        } else if (pending) scheduleBatchView(view, 2000);
      }
    })();
    return view.inFlight;
  }
  function taskChanged(cid, task) {
    const view = batchViews.get(task.source_msg_id);
    if (!view || view.cid !== cid || !batchViewActive(view)) return;
    if (view.inFlight) { view.refreshRequested = true; return; }
    clearTimeout(view.timer);
    view.timer = undefined;
    scheduleBatchView(view, 0);
  }
  function decorate(row, message, cid) {
    const batchId = message.region_batch_id || message.region_item?.batchId;
    if (!batchId) return;
    row.dataset.regionBatchId = batchId;
    for (const retry of row.querySelectorAll('.bubble-retry-btn')) retry.remove();
    // A late message for a background conversation must not replace the
    // currently visible conversation's subscriptions.
    if (typeof currentCid !== 'undefined' && currentCid !== cid) return;
    if (row.querySelector('.region-question-links')) return;
    const box = node('div', 'region-question-links'); row.querySelector('.chat-bubble')?.append(box);
    const scope = scopeFor(cid);
    if (batchScope !== scope) {
      for (const view of batchViews.values()) clearTimeout(view.timer);
      batchViews.clear(); batchScope = scope;
    }
    let view = batchViews.get(batchId);
    if (!view) {
      view = { id: batchId, cid, scope, rows: new Set(), timer: undefined, inFlight: null };
      batchViews.set(batchId, view);
    }
    const subscriber = { row, render({ batch, canResume }) {
        box.replaceChildren();
        for (const item of batch.items) {
          if (message.region_item && message.region_item.regionId !== item.region.id) continue;
          const line = node('div', 'region-question-toolbar');
          line.append(button(`${tt('title')} ${batch.items.indexOf(item) + 1} · ${item.region.page}`, () => reference(cid, batchId, item.region.id)),
            node('span', '', item.errorCode === 'unsupported_image' ? t('video_canvas.take.unavailable.no_images')
              : item.errorCode === 'cancelled' ? t('chat.task_status_cancelled')
              : statusKeys[item.status] ? t(statusKeys[item.status]) : tt('unknown')));
          if (!item.region.hasText) line.append(node('span', '', tt('no_text')));
          if (item.status === 'waiting_input' && message.region_item && item.replyMessageId && item.replyMessageId === message.id
            && !message.form && !batch.cancelled) {
            line.append(button(t('new_chat.home.action.reply'), () => _stageRegionQuestionReply(row, message, cid)));
          }
          if (item.status === 'failed' && item.failedAttemptId && !batch.cancelled) line.append(button(t('chat.retry_btn'), async event => {
            const btn = event.currentTarget; btn.disabled = true;
            try {
              await call('retry', { cid, batchId, regionId: item.region.id, failedAttemptId: item.failedAttemptId });
              await refreshBatchView(view, true);
            }
            catch (error) {
              if (['stale_attempt', 'item_not_failed', 'batch_cancelled'].includes(error?.code)) {
                await refreshBatchView(view, true);
              } else await uiAlert(errorText(error));
              btn.disabled = false;
            }
          }));
          box.append(line);
        }
        if (canResume && !message.region_item) box.append(button(t('chat.retry_btn'), async event => {
          event.currentTarget.disabled = true;
          try { await call('resume', { cid, batchId }); await refreshBatchView(view, true); }
          catch (error) { await uiAlert(errorText(error)); }
        }));
      }, error(error) {
        box.replaceChildren(node('span', '', errorText(error)),
          button(t('common.refresh'), async () => { await refreshBatchView(view, true); }));
      } };
    rowSubscriptions.set(row, subscriber);
    view.rows.add(new WeakRef(subscriber));
    scheduleBatchView(view, 0);
  }
  function inlineMount(host, options) {
    if (editor?.host === host) { editor.enter(); return editor; }
    editor?.destroy();
    return window.mountRegionQuestionInline(host, options, { call, tt, node, button, errorText, goSource, manageDrafts,
      register(controller) { editor = controller; if(!_viewerEditController)_viewerEditController = controller; },
      unregister(controller) { if (editor === controller) editor = null; if(_viewerEditController===controller)_viewerEditController=null; } });
  }
  window.RegionQuestions = { mount: inlineMount, decorate, reference, openSource, submitToConversation, hasSavedQuestions, manageDrafts, taskChanged,
    isMounted: host => editor?.host === host,
    isEditing: () => editor?.isEditing() || false,
    hasUnsavedEdit: () => editor?.hasUnsavedEdit() || false,
    confirmDiscard: () => editor?.confirmDiscard() ?? Promise.resolve(true), dispose: () => editor?.destroy() };
})();
