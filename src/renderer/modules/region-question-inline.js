// Trusted chrome overlays the existing viewer; document frames never receive
// question text, source identities or access to the host bridge.
(function () {
  'use strict';
  let fieldSequence = 0;
  const GEOMETRY_INTERVAL = 80, DRAFT_INTERVAL = 3000;
  window.mountRegionQuestionInline = async function (host, options, api) {
    const { call, tt, node, button, errorText, goSource } = api;
    const frame = host.querySelector('iframe[name="orkas-region-document"],iframe[name="orkas-region-preview"]') || host;
    let disposed = false, source = options.source, draft, executionAllowed = false;
    let geometry = null, selecting = true, busy = false, selection = null, editId = null, selectionPage = null;
    let drag = null, hiddenEdit = false, timer, refreshAt = 0, polling = false, generation = 0;
    let pollStarted = false, pollEpoch = 0, restoreQuestionFocus = false;
    let selectionHash = null, verification = null, verifying = false;
    let locationReady = !options.location;
    let pending = [], lastDrawKey = '';
    let pendingPointer = null, confirmingDiscard = false;
    let textGesture = null, selectedText = null, textCapability = null;
    // Capability belongs to the actual trusted reading surface, not a suffix.
    function textRoot() {
      if(source?.format!=='preview'||host.querySelector('iframe,textarea.ctx-viewer-editor,.delimited-preview'))return null;
      const content=host.querySelector('.ctx-viewer-md,.chat-file-viewer-md,.chat-file-viewer-text');
      if(content&&textCapability?.root!==content){
        const walker=document.createTreeWalker(content,NodeFilter.SHOW_TEXT);let n,count=0,total=0,capable=true;
        while(n=walker.nextNode())if(++count>20000||(total+=n.length)>500000){capable=false;break;}
        textCapability={root:content,capable};
      }
      return textCapability?.root===content&&textCapability.capable?content:null;
    }
    const root = node('div', 'region-inline-root');
    const overlay = node('div', 'region-inline-overlay');
    const marks = node('div', 'region-inline-marks');
    const form = node('div', 'region-question-form region-inline-form'); form.hidden = true;
    form.setAttribute('role', 'group'); form.setAttribute('aria-label', tt('title'));
    const field = node('div', 'form-row');
    const heading = node('div', 'region-inline-heading');
    const question = node('textarea', 'form-control'); question.rows = 3;
    question.id = 'region-inline-question-' + (++fieldSequence);
    const message = node('div', 'region-question-message'); message.setAttribute('role', 'status');
    const cancel = button(t('common.cancel'), () => clearEdit());
    const remove = button(t('common.delete'), async () => {
      if (!editId || busy) return;
      await perform(async () => { draft = (await call('delete', { source, revision: draft.revision, regionId: editId })).draft; clearEdit(); });
    });
    const add = button(tt('add_batch'), () => save(false));
    const submit = button(tt('submit'), () => save(true), true);
    heading.append(remove);
    question.setAttribute('aria-label', t('chat.cli_question.title'));
    field.append(heading, question);
    const actions = node('div', 'modal-actions'); actions.append(cancel, add, submit);
    form.append(field, message, actions);
    const bar = node('div', 'region-question-toolbar region-inline-bar');
    const count = node('div', 'region-inline-count');
    count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite'); count.setAttribute('aria-atomic', 'true');
    const countLabel = node('span'), countValue = node('span', 'region-inline-count-value');
    count.append(countLabel, document.createTextNode(' '), countValue);
    let statusText = '', statusOwner = null;
    function setStatus(text, owner = 'action') {
      // Keep failure feedback out of the action-only toolbar. Deduplicate the
      // geometry poll's recurring failure rather than flooding toast surfaces.
      if (text && text !== statusText) uiToast(text, { variant: 'warning' });
      statusText = text; statusOwner = text ? owner : null;
    }
    const send = button(tt('submit_all'), async () => {
      if (selection || !draft?.items.length || busy) return;
      await perform(() => goSource(source, draft.revision));
    }, true);
    const exit = button(tt('exit_select'), () => leaveSelection());
    const enter = button(tt('title'), () => controller.enter());
    const discard = button(tt('discard_all'), async () => {
      if (busy || !draft || draft.sealed || (!draft.items.length && !selection)) return;
      confirmingDiscard = true;
      try {
        await perform(() => uiConfirmDanger({
          title: tt('discard_all'), message: tt('discard_all_hint'), dangerLabel: tt('discard_all'),
          errorMessage: tt('unavailable'),
          onConfirm: async () => {
            if (disposed) return;
            // The revision and sealed guard are checked again at the owning store.
            if (draft.items.length) {
              await call('discard', { source, revision: draft.revision });
              draft = { ...draft, revision: draft.revision + 1, items: [] };
            }
            clearEdit();
          },
        }));
      } finally { confirmingDiscard = false; }
    });
    discard.classList.add('region-inline-discard');
    const batchActions = node('div', 'region-inline-batch-actions');
    batchActions.append(discard, send);
    const modeActions = node('div', 'region-inline-mode-actions');
    modeActions.append(enter, exit);
    bar.append(count, batchActions, modeActions);
    root.append(overlay, marks, form, bar); host.append(root);
    host.closest('.chat-file-viewer')?.classList.add('has-inline-regions');
    const editing = () => !!selection;
    const controller = { host, isEditing: () => !root.hidden && editing(), hasUnsavedEdit: editing, async confirmDiscard() {
      if (busy || confirmingDiscard || !source) return false;
      if (!editing()) return true;
      confirmingDiscard = true;
      try {
        return await uiConfirmDanger({
          message: tt('discard_edit_hint'), dangerLabel: tt('discard_exit'), cancelLabel: tt('continue_edit'),
          onConfirm: () => { clearEdit(); },
        });
      } finally { confirmingDiscard = false; }
    }, enter() {
      if (busy) return;
      const reopening = root.hidden;
      root.hidden = false; selecting = true; hiddenEdit = false;
      host.closest('.chat-file-viewer')?.classList.add('has-inline-regions');
      if (reopening) {
        // Do not paint or accept gestures using coordinates from before browsing.
        geometry = null; marks.replaceChildren(); form.hidden = true;
        restoreQuestionFocus = !!selection;
      }
      lastDrawKey = ''; draw(); refresh(); if (selection && !reopening) question.focus();
      if (reopening) restartPoll();
    }, destroy() {
      disposed = true; generation++; clearTimeout(timer); root.remove();
      if (selectedText || textGesture) window.getSelection()?.removeAllRanges();
      stopPointer();
      host.style.cursor='';
      host.removeEventListener('pointerdown',onTextDown,true);
      host.removeEventListener('pointermove',onTextMove,true);
      window.removeEventListener('pointerup',onTextUp,true);
      window.removeEventListener('pointercancel',cancelText,true);
      window.removeEventListener('keydown', onKey, true); window.removeEventListener('i18n-change', relabel);
      host.closest('.chat-file-viewer')?.classList.remove('has-inline-regions');
      options.onEditing?.(false); api.unregister(controller);
    } };
    api.register(controller);
    refresh();
    function visiblePages() {
      if (!geometry) return [];
      const clip = geometry.clip;
      return geometry.pages.filter(p => p.x+p.width>clip.x && p.x<clip.x+clip.width && p.y+p.height>clip.y && p.y<clip.y+clip.height);
    }
    function pageRect(n) {
      const p = geometry?.pages.find(p => p.page === n); if (!p) return null;
      const r = geometry?.format === 'preview' ? {x:0,y:0} : frame.getBoundingClientRect();
      return {x:r.x+p.x,y:r.y+p.y,width:p.width,height:p.height};
    }
    function clipRect() {
      if (!geometry) return null;
      const r = geometry?.format === 'preview' ? {x:0,y:0} : frame.getBoundingClientRect(), c = geometry.clip;
      return {x:r.x+c.x,y:r.y+c.y,width:c.width,height:c.height};
    }
    function transform(rect, turns) {
      let r={...rect}; for(let i=0;i<(turns+4)%4;i++) r={x:1-r.y-r.height,y:r.x,width:r.height,height:r.width}; return r;
    }
    const displayRect = rect => transform(rect, geometry?.format === 'pdf' ? geometry.rotation : 0);
    function within(rect) { return rect && [rect.x,rect.y,rect.width,rect.height].every(Number.isFinite)
      && rect.x>=0 && rect.y>=0 && rect.width>0 && rect.height>0 && rect.x+rect.width<=1.000001 && rect.y+rect.height<=1.000001; }
    function position(el, r) { Object.assign(el.style,{left:r.x+'px',top:r.y+'px',width:r.width+'px',height:r.height+'px'}); }
    function clearEdit() {
      stopPointer();
      selectedText=null;window.getSelection()?.removeAllRanges();
      generation++; selectionHash = null; verification = null; verifying = false;
      selection = null; selectionPage = null; editId = null; hiddenEdit = false; question.value = ''; form.hidden = true;
      options.onEditing?.(false); setStatus(''); draw(); refresh(); (selecting ? exit : enter).focus();
    }
    function stopPointer() {
      const id = drag?.id ?? pendingPointer?.id;
      pendingPointer = null; drag = null;
      textGesture=null;
      if (id !== undefined && overlay.hasPointerCapture(id)) overlay.releasePointerCapture(id);
    }
    function leaveSelection() {
      if (busy) return;
      selecting = false; restoreQuestionFocus = false;
      // A live gesture has not been validated. A completed edit can still be
      // resumed from the original header without retaining any browsing overlay.
      if (drag || pendingPointer || textGesture) clearEdit();
      stopPointer();
      host.style.cursor='';
      hiddenEdit = !!selection; form.hidden = true; root.hidden = true;
      host.closest('.chat-file-viewer')?.classList.remove('has-inline-regions');
      refresh();
      (host.closest('.chat-file-viewer') || host).querySelector('.region-question-open')?.focus({preventScroll:true});
      restartPoll();
    }
    function begin(n, rect, region) {
      selectedText=null;
      selectionPage = n; selection = {...rect}; editId = region?.id || null; hiddenEdit = false;
      question.value = region?.question || ''; message.textContent = '';
      options.onEditing?.(true); selecting = true; draw(); refresh(); question.focus();
      const epoch = ++generation; verifying = true; selectionHash = null; refresh();
      verification = call('view_page', {source,page:n}).then(result => {
        if (!disposed && epoch === generation) selectionHash = result.page.pageHash;
      }).catch(error => { if (!disposed && epoch === generation) message.textContent = errorText(error); })
        .finally(() => { if (!disposed && epoch === generation) { verifying = false; refresh(); } });
    }
    async function perform(fn) {
      if (busy) return false; busy = true; refresh();
      try { await fn(); return true; }
      catch(error) { if (!disposed) { if (selection) message.textContent = errorText(error); else setStatus(errorText(error)); } return false; }
      finally { busy = false; if (!disposed) refresh(); }
    }
    async function save(andSubmit) {
      if (busy || !selection || !within(selection)) { message.textContent=tt('invalid'); return; }
      if (!question.value.trim() || Array.from(question.value).length>1000) { message.textContent=tt('limit'); question.focus(); return; }
      await perform(async () => {
        await verification;
        if (!selectionHash) throw new Error('region_unlocatable');
        const result = await call('view_page', {source,page:selectionPage});
        if (disposed) return;
        if(selectedText){
          geometry=result.geometry;
          if(!syncTextSelection())throw new Error('region_unlocatable');
        }else if (result.page.pageHash !== selectionHash) throw new Error('region_unlocatable');
        // A scroll is harmless; a reflow/rotation during the pointer gesture is
        // not. Word layout was independently compared in the main owner.
        draft = (await call(editId ? 'edit' : 'save', {source,revision:draft.revision,question:question.value,
          ...(editId ? {regionId:editId} : {page:selectionPage,pageHash:result.page.pageHash,rect:selection,
            ...(selectedText?{textRange:{start:selectedText.start,end:selectedText.end}}:{})})})).draft;
        if (disposed) return;
        clearEdit();
        if (andSubmit) await goSource(source,draft.revision);
      });
    }
    function refresh() {
      const pendingCount = draft && !draft.sealed ? draft.items.length : 0;
      const nextLabel = tt('pending_count');
      if (countLabel.textContent !== nextLabel) countLabel.textContent = nextLabel;
      const nextCount = draft ? String(pendingCount) : '—';
      if (countValue.textContent !== nextCount) countValue.textContent = nextCount;
      count.classList.toggle('is-empty', !pendingCount);
      discard.disabled = busy || !draft || !!draft.sealed || (!pendingCount && !selection);
      send.disabled = busy || !draft?.items.length || !!selection || !executionAllowed || (!!pending.length && !draft?.sealed);
      submit.disabled = busy || verifying || !selectionHash || !executionAllowed || !!pending.length || !question.value.trim();
      add.disabled = busy || verifying || !selectionHash || !question.value.trim(); cancel.disabled = busy; remove.hidden = !editId; remove.disabled = busy;
      heading.hidden = !editId;
      exit.disabled = busy; exit.hidden = !selecting;
      enter.disabled = busy; enter.hidden = selecting;
      marks.classList.toggle('is-browsing',!selecting);
      overlay.style.pointerEvents = drag || pendingPointer || (selecting && geometry && !busy && !selection && !textRoot()) ? 'auto' : 'none';
      overlay.style.cursor = 'crosshair';
    }
    function draw() {
      const clip=clipRect(); if (!clip || disposed) return;
      if(selectedText&&!syncTextSelection()){form.hidden=true;marks.replaceChildren();return;}
      const key=JSON.stringify([clip,geometry,draft?.revision,selection,selectionPage,editId,hiddenEdit,locationReady,!!drag,form.offsetHeight,message.textContent]);
      if(key===lastDrawKey)return;lastDrawKey=key;
      const focusedRegion=document.activeElement?.dataset?.regionId;
      position(overlay,clip); position(marks,clip); marks.replaceChildren();
      const items=(draft?.items||[]).map((region,i)=>({region,text:String(i+1)}));
      if (options.location && locationReady) items.push({region:options.location,text:'✓',target:true});
      if (selection) items.push({region:{page:selectionPage,rect:selection},text:'',active:true});
      for(const [index,item] of items.entries()) {
        const p=pageRect(item.region.page); if (!p) continue;
        const r=displayRect(item.region.rect);
        const box={x:p.x+r.x*p.width,y:p.y+r.y*p.height,width:r.width*p.width,height:r.height*p.height};
        const mark=node('div','region-question-highlight'+(item.target?' is-target':'')+(item.active?' is-active'+(editId?' is-fixed':''):''));
        position(mark,{...box,x:box.x-clip.x,y:box.y-clip.y});
        if (!item.active && item.region.id) {
          const label=button(item.text,()=>{if(!selection&&!busy)begin(item.region.page,item.region.rect,item.region);});
          label.dataset.regionId=item.region.id;
          const overlap=items.slice(0,index).filter(other=>other.region.page===item.region.page
            && Math.abs(other.region.rect.x-item.region.rect.x)*p.width<28
            && Math.abs(other.region.rect.y-item.region.rect.y)*p.height<24).length;
          label.style.transform=`translate(${(overlap%6)*28}px,${Math.floor(overlap/6)*24}px)`;
          label.setAttribute('aria-label',t('common.edit')+' '+item.text); mark.append(label);
        } else if (item.text) mark.textContent=item.text;
        if (item.active && !editId && !selectedText) {
          mark.addEventListener('pointerdown',e=>startDrag(e,'move'));
          const handle=node('span','region-inline-resize');handle.setAttribute('aria-hidden','true');
          handle.addEventListener('pointerdown',e=>{e.stopPropagation();startDrag(e,'resize');});mark.append(handle);
        }
        if (item.active && selectedText?.boxes) {
          for (const b of selectedText.boxes) {
            const fragment = node('div','region-question-highlight is-active is-text');
            position(fragment,{x:b.x-clip.x,y:b.y-clip.y,width:b.width,height:b.height});
            marks.append(fragment);
          }
        } else marks.append(mark);
        if (item.active) {
          const visible=box.x+box.width>clip.x && box.x<clip.x+clip.width && box.y+box.height>clip.y && box.y<clip.y+clip.height;
          form.hidden=!!drag||hiddenEdit||!visible;
          if (!form.hidden) {
            const width=Math.min(360,window.innerWidth-16);
            form.style.width=width+'px';
            // The persistent toolbar is not free viewport space. A
            // large lower-page selection must not put Submit underneath them.
            const bottom=Math.min(window.innerHeight-8,bar.getBoundingClientRect().top-8);
            form.style.maxHeight=Math.max(48,bottom-8)+'px';
            const height=form.offsetHeight||220;
            form.style.left=Math.max(8,Math.min(box.x,window.innerWidth-width-8))+'px';
            const below=box.y+box.height+8;
            form.style.top=Math.max(8,Math.min(below+height<=Math.min(clip.y+clip.height,bottom) ? below : box.y-height-8,bottom-height))+'px';
          }
        }
      }
      if(focusedRegion) Array.from(marks.querySelectorAll('button')).find(b=>b.dataset.regionId===focusedRegion)?.focus({preventScroll:true});
    }
    function pointerPoint(e,n) { const p=pageRect(n);return {x:(e.clientX-p.x)/p.width,y:(e.clientY-p.y)/p.height}; }
    function syncTextSelection() {
      const root=textRoot(),p=pageRect(1);
      if(!root||!p||!selectedText)return false;
      const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT),range=document.createRange();
      let n,total=0,start=false,end=false,count=0;
      while(n=walker.nextNode()){
        if(++count>20000||total+n.length>500000)return false;
        if(!start&&selectedText.start>=total&&selectedText.start<total+n.length){
          range.setStart(n,selectedText.start-total);start=true;
        }
        if(selectedText.end>total&&selectedText.end<=total+n.length){
          range.setEnd(n,selectedText.end-total);end=true;break;
        }
        total+=n.length;
      }
      if(!start||!end||range.toString()!==selectedText.text)return false;
      const b=range.getBoundingClientRect();
      selectedText.boxes=Array.from(range.getClientRects()).filter(r=>r.width>0&&r.height>0)
        .map(r=>({x:r.x,y:r.y,width:r.width,height:r.height}));
      selection={x:(b.x-p.x)/p.width,y:(b.y-p.y)/p.height,width:b.width/p.width,height:b.height/p.height};
      return within(selection);
    }
    function textHit(root,x,y) {
      const caret=document.caretRangeFromPoint?.(x,y),n=caret?.startContainer;
      if(!n||n.nodeType!==Node.TEXT_NODE||!root.contains(n)||!n.textContent)return false;
      if(getComputedStyle(n.parentElement).userSelect==='none'||n.parentElement.closest('button,input,textarea,[contenteditable="true"]'))return false;
      // Carets snap across margins/lines: require a painted glyph rectangle.
      for(const i of [caret.startOffset-1,caret.startOffset]){
        if(i<0||i>=n.length)continue;
        if(/\s/u.test(n.textContent[i])){
          const before=n.textContent.slice(Math.max(0,i-256),i).split(/[\r\n]/).pop();
          const after=n.textContent.slice(i+1,i+257).split(/[\r\n]/)[0];
          if(!before.trim()||!after.trim())continue;
        }
        const r=document.createRange();r.setStart(n,i);r.setEnd(n,i+1);
        if(Array.from(r.getClientRects()).some(b=>b.width>0&&x>=b.left&&x<=b.right&&y>=b.top&&y<=b.bottom))return true;
      }
      return false;
    }
    function onTextDown(e) {
      const root=textRoot();
      if(!root||!selecting||busy||selection||e.button!==0||e.target.closest?.('.region-inline-root,button,input,textarea'))return;
      // A zoom or resize can expose part of the text surface before the next
      // geometry poll. A hit on that live surface already belongs to the viewer.
      if(!geometry)return;
      if(!root.contains(e.target)){
        const clip=clipRect();
        if(!clip||e.clientX<clip.x||e.clientX>clip.x+clip.width||e.clientY<clip.y||e.clientY>clip.y+clip.height)return;
      }
      if(textHit(root,e.clientX,e.clientY)){
        if(draft?.sealed||draft?.items.length>=20){e.preventDefault();setStatus(tt('limit'));return;}
        e.preventDefault();
        window.getSelection()?.removeAllRanges();
        // Chromium carries double/triple-click granularity into a subsequent
        // native drag. Keep native scrolling/copy, but own the exact endpoints.
        const caret=document.caretRangeFromPoint(e.clientX,e.clientY);
        const anchor=caret?{node:caret.startContainer,offset:caret.startOffset}:null;
        textGesture={id:e.pointerId,x:e.clientX,y:e.clientY,root,moved:false,anchor};
      }else void startDrag(e,'new');
    }
    function onTextMove(e) {
      if(textGesture&&textGesture.id===e.pointerId){
        if(Math.hypot(e.clientX-textGesture.x,e.clientY-textGesture.y)>=5)textGesture.moved=true;
        if(textGesture.moved){
          const focus=document.caretRangeFromPoint(e.clientX,e.clientY),a=textGesture.anchor;
          if(a&&focus&&textGesture.root.contains(focus.startContainer))
            window.getSelection()?.setBaseAndExtent(a.node,a.offset,focus.startContainer,focus.startOffset);
        }
        return;
      }
      const root=textRoot();
      if(root&&!selection&&!drag&&!pendingPointer&&!e.target.closest?.('.region-inline-root'))
        host.style.cursor=selecting&&textHit(root,e.clientX,e.clientY)?'text':'';
    }
    function cancelText(){textGesture=null;}
    function onTextUp(e) {
      if(!textGesture||textGesture.id!==e.pointerId)return;
      const g=textGesture,epoch=generation;textGesture=null;
      if(!g.moved)return;
      const focus=document.caretRangeFromPoint(e.clientX,e.clientY),range=document.createRange();
      if(!g.anchor||!focus||!g.root.contains(focus.startContainer))return;
      const anchor=document.createRange();anchor.setStart(g.anchor.node,g.anchor.offset);anchor.collapse(true);
      if(anchor.compareBoundaryPoints(Range.START_TO_START,focus)<=0){
        range.setStart(g.anchor.node,g.anchor.offset);
        range.setEnd(focus.startContainer,focus.startOffset);
      }else{
        range.setStart(focus.startContainer,focus.startOffset);
        range.setEnd(g.anchor.node,g.anchor.offset);
      }
      requestAnimationFrame(async ()=>{
        if(range.collapsed||disposed||epoch!==generation||!selecting||busy||selection)return;
        try {
          const latest=await call('view_geometry');
          if(disposed||epoch!==generation||!selecting||busy||selection||textRoot()!==g.root)return;
          geometry=latest.geometry;
        } catch(error) {
          if(!disposed&&epoch===generation)setStatus(errorText(error));
          return;
        }
        const s=window.getSelection();s?.removeAllRanges();s?.addRange(range);
        const root=g.root;
        if(!root.contains(range.startContainer)||!root.contains(range.endContainer))return;
        const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);let n,total=0,start,end,count=0;
        while(n=walker.nextNode()){
          if(++count>20000||total+n.length>500000){setStatus(tt('invalid'));return;}
          if(n===range.startContainer)start=total+range.startOffset;
          if(n===range.endContainer)end=total+range.endOffset;
          total+=n.length;
        }
        const text=range.toString(),b=range.getBoundingClientRect(),p=pageRect(1);
        if(start===undefined||end===undefined||end<=start||!text.trim()||text.length>20000||!p)return;
        const rect={x:(b.x-p.x)/p.width,y:(b.y-p.y)/p.height,width:b.width/p.width,height:b.height/p.height};
        if(!within(rect))return;
        begin(1,rect);
        selectedText={start,end,text};
        lastDrawKey='';draw();
      });
    }
    host.addEventListener('pointerdown',onTextDown,true);
    host.addEventListener('pointermove',onTextMove,true);
    window.addEventListener('pointerup',onTextUp,true);
    window.addEventListener('pointercancel',cancelText,true);
    async function startDrag(e,kind) {
      if(e.button!==0||!selecting||busy||!geometry||pendingPointer)return;
      if(editId&&kind!=='new')return;
      e.preventDefault();
      const token={move:null,up:null,id:e.pointerId};pendingPointer=token;
      overlay.setPointerCapture(e.pointerId);refresh();
      try{
        const latest=await call('view_geometry');
        if(disposed||pendingPointer!==token)return;
        geometry=latest.geometry;
      }catch(error){if(!disposed&&pendingPointer===token){setStatus(errorText(error));stopPointer();refresh();}return;}
      pendingPointer=null;
      if(kind==='new') {
        if(selection||draft?.sealed||draft?.items.length>=20) {setStatus(tt('limit'));refresh();return;}
        const n=visiblePages().find(p=>{const r=pageRect(p.page);return e.clientX>=r.x&&e.clientX<=r.x+r.width&&e.clientY>=r.y&&e.clientY<=r.y+r.height;})?.page;
        if(!n){refresh();return;} selectionPage=n;
      }
      drag={kind,n:selectionPage,start:pointerPoint(e,selectionPage),screen:pageRect(selectionPage),rect:selection?displayRect(selection):null,rotation:geometry.rotation,id:e.pointerId};
      overlay.style.pointerEvents='auto';
      if(token.move)moveDrag(token.move);if(token.up)endDrag(token.up);
    }
    overlay.addEventListener('pointerdown',e=>startDrag(e,'new'));
    function moveDrag(e){
      if(pendingPointer){pendingPointer.move=e;return;}
      if(!drag||drag.id!==e.pointerId)return;
      const p=pointerPoint(e,drag.n), d=drag;
      let r;
      if(d.kind==='new')r={x:Math.min(d.start.x,p.x),y:Math.min(d.start.y,p.y),width:Math.abs(p.x-d.start.x),height:Math.abs(p.y-d.start.y)};
      else if(d.kind==='move')r={...d.rect,x:d.rect.x+p.x-d.start.x,y:d.rect.y+p.y-d.start.y};
      else r={...d.rect,width:p.x-d.rect.x,height:p.y-d.rect.y};
      selection=transform(r,-geometry.rotation);draw();
    }
    function endDrag(e){
      if(pendingPointer){pendingPointer.up=e;return;}
      if(!drag||drag.id!==e.pointerId)return;
      const d=drag;drag=null;if(overlay.hasPointerCapture(e.pointerId))overlay.releasePointerCapture(e.pointerId);
      const p=pageRect(d.n);
      if(d.kind==='new'&&Math.hypot((pointerPoint(e,d.n).x-d.start.x)*p.width,(pointerPoint(e,d.n).y-d.start.y)*p.height)<5){
        selection=null;selectionPage=null;draw();refresh();return;
      }
      if(d.rotation!==geometry.rotation||['x','y','width','height'].some(k=>Math.abs(d.screen[k]-p[k])>.5)
        ||!within(selection)||selection.width*p.width<2||selection.height*p.height<2) {
        if(d.kind==='new'){selection=null;selectionPage=null;}else selection=transform(d.rect,-d.rotation);
        setStatus(tt('invalid'));draw();refresh();return;
      }
      if(d.kind==='new')begin(d.n,selection);else{draw();refresh();}
    }
    overlay.addEventListener('pointermove',moveDrag);
    overlay.addEventListener('pointerup',endDrag);
    overlay.addEventListener('pointercancel',()=>{pendingPointer=null;drag=null; if(form.hidden)selection=null;draw();refresh();});
    overlay.addEventListener('wheel',async e=>{
      e.preventDefault();
      try {await call('view_wheel',{dx:e.deltaX,dy:e.deltaY,ctrl:e.ctrlKey,meta:e.metaKey});}
      catch(_) {setStatus(tt('unavailable'));}
      if(!disposed){refresh();void poll();}
    },{passive:false});
    question.addEventListener('input',refresh);
    question.addEventListener('keydown',e=>{if(!e.isComposing&&e.keyCode!==229&&e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();void save(true);}});
    function onKey(e) {
      if(disposed||confirmingDiscard||e.isComposing||e.keyCode===229||e.key!=='Escape')return;
      // Escape cancels only this transient selection/edit. Saved regions stay
      // in the draft, and an in-flight save/submit remains owned by its action.
      if (!selecting && !selection && !drag && !pendingPointer) return;
      if (root.hidden) return;
      if (!busy) { leaveSelection(); }
      e.preventDefault();e.stopImmediatePropagation();
    }
    window.addEventListener('keydown',onKey,true);
    function relabel() {
      question.setAttribute('aria-label', t('chat.cli_question.title'));
      cancel.textContent=t('common.cancel');remove.textContent=t('common.delete');add.textContent=tt('add_batch');submit.textContent=tt('submit');
      form.setAttribute('aria-label',tt('title'));
      send.textContent=tt('submit_all');enter.textContent=tt('title');exit.textContent=tt('exit_select');discard.textContent=tt('discard_all');refresh();draw();
    }
    window.addEventListener('i18n-change',relabel);
    async function loadDraft() {
      const result=await call('draft',{source});if(disposed)return;
      if(!busy&&!selection&&(!draft||result.draft.revision>=draft.revision))draft=result.draft;executionAllowed=result.executionAllowed===true;pending=result.state?.pending||[];
      if(frame.style.visibility==='hidden'){frame.style.visibility='';frame.removeAttribute('aria-hidden');if(statusOwner==='geometry')setStatus('');}
      refresh();if(!root.hidden)draw();
    }
    function restartPoll() {
      pollEpoch++;
      clearTimeout(timer);
      if(pollStarted&&!polling&&!disposed)void poll();
    }
    async function poll() {
      clearTimeout(timer);if(disposed||polling)return;polling=true;
      const epoch=pollEpoch;
      let readingGeometry=false;
      try {
        if(document.visibilityState!=='hidden') {
          // Historical references have visible marks even outside selection mode.
          // Only a hidden overlay can skip geometry probes entirely.
          if(!root.hidden&&frame.style.visibility!=='hidden') {
            readingGeometry=true;
            const result=await call('view_geometry');
            if(disposed||epoch!==pollEpoch)return;
            readingGeometry=false;
            geometry=result.geometry;
            // A temporarily unready native viewer is not a permanent source
            // failure. Clear only this poller's own recovered status, never an
            // action failure or the notice for an authorization-hidden frame.
            if(statusOwner==='geometry'&&frame.style.visibility!=='hidden')setStatus('');
            draw();refresh();
            if(restoreQuestionFocus){restoreQuestionFocus=false;if(selection&&!form.hidden)question.focus();}
          }
          // Keep source authorization and draft freshness checks while reading
          // normally, including a preserved unsaved question. Do not replace
          // that edit: loadDraft still guards its draft assignment.
          if(source && Date.now()-refreshAt>=DRAFT_INTERVAL && !busy && (!selection||root.hidden||frame.style.visibility==='hidden')){
            refreshAt=Date.now();await loadDraft();
          }
        }
      } catch(error){if(!disposed&&(!readingGeometry||epoch===pollEpoch)){
        geometry=null;form.hidden=true;overlay.style.pointerEvents='none';marks.replaceChildren();lastDrawKey='';
        if(!statusOwner||statusOwner==='geometry')setStatus(errorText(error),'geometry');
        if(['permission_denied','source_unavailable','source_changed'].includes(error?.code)){
          frame.style.visibility='hidden';frame.setAttribute('aria-hidden','true');executionAllowed=false;
        }
      }}
      finally {
        polling=false;
        if(!disposed) {
          const delay=epoch!==pollEpoch?0:!root.hidden&&frame.style.visibility!=='hidden'?GEOMETRY_INTERVAL:
            (busy||document.visibilityState==='hidden'?DRAFT_INTERVAL:Math.max(1,DRAFT_INTERVAL-(Date.now()-refreshAt)));
          timer=setTimeout(poll,delay);
        }
      }
    }
    try {
      if(!source){const opened=await call('open',{cid:options.cid,path:options.path});source=opened.source;draft=opened.draft;executionAllowed=opened.executionAllowed===true;}
      else{const opened=await call('draft',{source});draft=opened.draft;executionAllowed=opened.executionAllowed===true;}
      if(disposed)return controller;
      if(options.location){
        // The PDF iframe load event precedes its out-of-process viewer's first
        // dimensions. Wait only for read-only readiness; never replay submits.
        const deadline=Date.now()+10000;
        while(!disposed){
          try{await call('view_geometry');break;}
          catch(error){if(Date.now()>=deadline)throw error;await new Promise(resolve=>setTimeout(resolve,100));}
        }
        if(disposed)return controller;
        await call('view_scroll',{page:options.location.page});
        await call('view_page',{source,page:options.location.page});
        if(source.format==='preview')await call('view_verify',{cid:source.conversationId,batchId:options.location.batchId,regionId:options.location.regionId});
        locationReady=true;selecting=false;
      }
      pollStarted=true;await poll();
    }catch(error){setStatus(errorText(error));refresh();}
    return controller;
  };
})();
