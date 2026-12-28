// A film's storyboard: its frames, the tools to change them, and its documents, laid over the video
// canvas. All project content is data; do not run the generated HTML in the application or use its
// text as a command.
(function (global) {
  'use strict';
  const chapters = ['brief','story','art','shots','sheet','sound','prompts','assets','cuts','checks'];
  const files = ['brief.md','screenplay.md','art.md','script.md','shots.xlsx','sound.md','prompts.md','references.md','edit.md','checks.md'];
  const pad = n => String(n + 1).padStart(2, '0');
  const duration = (frames, fps) => Number((frames / fps).toFixed(3));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const choice = value => ({cutjoin:'cut',resetjoin:'reset',manual:'edit'})[value] || value;
  const options = {
    join: ['cutjoin','match','action','sound','occlusion','resetjoin'],
    carry: ['auto','first_frame','reference','motion','none'],
    need: ['manual','graphics','motion','still'],
    engine: ['auto','three','hybrid','blender'],
    preferred: ['auto','three','blender'],
  };
  const captions = ['line','screen','voice','sound'];
  const shotFields = ['purpose','action','camera','start','end','scene',...captions,'bridge','prompt_override','feedback','accept'];
  const creative = [['goal','audience','concept','story'],['story'],['art'],[],[],['music','voice'],[],['materials'],['edit'],['notes']];
  const controls = { light: [0,8,.1], roughness: [0,1,.01], metal: [0,1,.01], samples: [1,256,1],
    fov: [5,130,1], pitch: [-85,85,1], distance: [.1,500,.1], orbit: [-720,720,1], spin: [-1440,1440,1] };

  function bindings(board, shot) {
    return new Set([shot.still, shot.framing?.asset, shot.source,
      ...board.subjects.filter(row => shot.subjects.includes(row.id)).map(row => row.asset)].filter(Boolean));
  }

  // A browser cut can move source clips. Keep the immutable revision in its
  // original order and compare edits by shot identity, including after a reset.
  const original = (state,i) => state.byId?.get(state.draft.shots[i]?.id) || state.board.shots[i];
  function makePatch(state) {
    const { board, draft } = state;
    const diff = (a, b, keys) => Object.fromEntries(keys.filter(k => !same(a[k] ?? '', b[k] ?? '')).map(k => [k,a[k]]));
    const patch = { op: 'revise', base: board.revision, changes: [] };
    if (draft.title !== board.title) patch.title = draft.title;
    if (draft.look !== board.look) patch.look = draft.look;
    if (state.style !== undefined) patch.style = state.style;
    const text = diff(draft.creative,board.creative,Object.keys(draft.creative));
    const note = state.cut?.describe(draft);
    if (note) text.edit = [draft.creative.edit,note].filter(Boolean).join('\n');
    if (Object.keys(text).length) patch.creative = text;
    const descriptions = draft.subjects.filter((s,i) => s.look !== board.subjects[i].look);
    if (descriptions.length) patch.descriptions = descriptions.map(({id,look}) => ({ id,look }));
    const timings = [];
    draft.shots.forEach((s,i) => {
      const b = original(state,i);
      const timing = diff(s,b,['frames','transition_frames']);
      if (Object.keys(timing).length) timings.push({ id:s.id, ...timing });
      const edit = diff(s,b,[...shotFields,'cue_in','cue_out','join','need','carry']);
      for (const k of ['locked','redo']) if (!!s[k] !== !!b[k]) edit[k] = !!s[k];
      if (s.scene3d) {
        const tuning = diff(s.scene3d,b.scene3d,[...Object.keys(controls),'engine','preferred']);
        if (Object.keys(tuning).length) edit.tuning = tuning;
      }
      if (Object.keys(edit).length) patch.changes.push({ id:s.id, ...edit });
    });
    if (timings.length) patch.timings = timings;
    return patch.changes.length || Object.keys(patch).length > 3 ? patch : null;
  }

  global.createVideoCanvasBoard = function (host) {
    const shotLabel = (shot, field) => host.templateLabels?.shotLabel(shot, field) ?? shot[field];
    const titleLabel = value => host.templateLabels?.titleLabel(value) ?? value;
    const durationLabel = (frames, fps) => {
      const seconds = duration(frames, fps);
      return host.durationLabel?.(seconds) ?? seconds+'s';
    };
    const rangeLabel = (start, end, fps) => {
      const a=duration(start,fps), b=duration(end,fps);
      return host.rangeLabel?.(a,b) ?? a+' – '+b+' s';
    };
    const h = value => escapeHtml(String(value ?? ''));
    const tr = (key, args) => t('video_canvas.board.' + key, args);
    const optionLabel = v => v==='three'?'Three.js':v==='blender'?'Blender':tr(v);
    const T = (key, args) => h(tr(key,args));
    const icon = name => uiIconHtml(name,'ui-icon');
    const { canvasId } = host;
    const playheadId = canvasId+'-at';
    const panel = () => document.getElementById(canvasId+'-review');
    const world = () => document.getElementById(canvasId+'-world');
    let story;
    const drafts = new Map(), picks = new Map();
    let open, lastFocus, token = 0, serial = 0;
    let sources = new Map(), sourceProduction, mode, position, doc, subject, restore, local, compare;
    const keyOf = card => JSON.stringify([host.target().dir,card.id]);
    const current = card => Math.min(picks.get(keyOf(card)) || 0, card.board.shots.length - 1);
    const ready = () => open && !open.stale && !open.pending && !host.readOnly();
    // The worker sets packageVersion only after checking approval, render receipt
    // and timeline. A preview alone cannot bind the editor to a new movie.
    function pendingVersion(card) {
      const b=card.board;
      return b.outdated && b.timeline && b.next==='produce' && !b.drift &&
        b.packageVersion && card.versions?.at(-1)?.id===b.packageVersion ? b.packageVersion : null;
    }
    // An older host does not say who has to confirm, so a storyboard under review then does.
    const needsConfirm = b => b.next==='review' && b.confirm!==false;
    const boundVersion = card => card.board.outdated ? pendingVersion(card) : card.board.delivery?.id;
    function staleBoard(state) {
      const b=state.card.board, version=pendingVersion(state.card);
      return state.board.revision!==b.revision || (b.outdated && (!version || state.packageConflict===version));
    }
    function prepare(p) {
      if (sourceProduction === p) return;
      sourceProduction = p;
      sources = new Map((p?.assets || []).map(a => [a.id,a]));
      for (const s of p?.shots || []) for (const take of s.results) sources.set(take.asset_id,{ ...take,key:s.key });
      indexPreviews(p);
    }
    // A scene id survives visual edits. Use a preview only when the cut matches
    // the approved board, and always sample on the published clock, not a draft.
    const previews = new Map(), samples = new Map();
    let sampleId = 0;
    function indexPreviews(production) {
      const previous = new Map(previews);
      failed.clear();
      previews.clear();
      samples.clear();
      for (const card of production?.videos || []) {
        const b = card.board;
        // Only the Worker can authorize a thumbnail across a text mismatch, or for a review
        // board whose current cut it matched to the last delivery.
        // Never borrow the old delivery while a replacement cut awaits packaging.
        const id = b?.next === 'review' ? b.previewVersion : b?.next !== 'produce' ? undefined
          : b.drift ? b.previewVersion : b.packageVersion || (!b.outdated && (b.delivery?.id || b.previewVersion));
        if (!id) continue;
        const path = card.versions?.find(v => v.id === id)?.media_path;
        const scenes = new Map((card.scenes || []).map(s => [s.id,s]));
        const shots = new Map();
        const prior = previous.get(card.key);
        const sameCut = prior && prior.revision === b.revision && prior.id === id && prior.path === path;
        let start = 0;
        for (const s of b.shots) {
          const at = (start + s.frames / 2) / b.fps;
          start += s.frames;
          const scene = scenes.get(s.id);
          if (scene?.frame_version === id && scene.frame_path) {
            shots.set(s.id,{kind:'image', media_path:scene.frame_path, preview:true});
          } else if (path) {
            const sample = (sameCut && prior.shots.get(s.id)?.sample) || String(++sampleId);
            shots.set(s.id,{sample});
            samples.set(sample,{path, at});
          }
        }
        previews.set(card.key,{revision:b.revision, id, path, shots});
      }
      for (const key of cache.keys()) if (!samples.has(key)) cache.delete(key);
    }

    // One muted decoder serves visible posters in sequence. Drawing directly to
    // canvas also works for opaque media without exporting cross-origin pixels.
    const waiting = new Set(), cache = new Map(), failed = new Set();
    let observer, decoder, decoding, pending, generation = 0;
    function releaseDecoder() {
      if (!decoder) return;
      decoder.removeAttribute('src');
      decoder.load();
      decoder = decoding = null;
    }
    function stopSamples() {
      generation++;
      observer?.disconnect();
      waiting.clear();
      pending?.();
      releaseDecoder();
      cache.clear();
      failed.clear();
    }
    function seekFrame(video, at, url) {
      return new Promise(resolve => {
        function done(ok = false) {
          clearTimeout(timer);
          video.onloadedmetadata = video.onseeked = video.onerror = pending = null;
          resolve(ok);
        }
        const timer = setTimeout(done, 12000);
        pending = done;
        video.onerror = () => done();
        // A non-seekable response can fire seeked while still on the first frame.
        video.onseeked = () => done(video.readyState >= 2 && video.videoWidth > 0 &&
          Math.abs(video.currentTime - at) < 0.001);
        const seek = () => {
          if (!(at >= 0 && at < video.duration)) return done();
          video.currentTime = at;
        };
        if (url) {
          video.onloadedmetadata = seek;
          video.src = url;
        } else seek();
      });
    }
    let running = false;
    async function fillSamples() {
      if (running) return;
      running = true;
      try {
        while (waiting.size) {
          const [node] = waiting;
          waiting.delete(node);
          observer.unobserve(node);
          const key = node.dataset.vcSample, source = samples.get(key), epoch = generation;
          if (!node.isConnected || !source || failed.has(source.path)) continue;
          const active = () => epoch === generation && node.isConnected && samples.has(key);
          try {
            let frame = cache.get(key);
            if (!frame) {
              let url;
              if (decoding !== source.path) {
                releaseDecoder();
                url = await (host.movieSource ? host.movieSource(source.path) : host.media(source.path));
                if (!active()) continue;
                if (!url) { failed.add(source.path); continue; }
                decoder = document.createElement('video');
                decoder.muted = decoder.playsInline = true;
                decoder.preload = 'metadata';
                decoding = source.path;
              }
              const ok = await seekFrame(decoder, source.at, url);
              if (!ok) {
                if (active()) failed.add(source.path);
                releaseDecoder();
                continue;
              }
              if (!active()) continue;
              frame = decoder;
            }
            const canvas = document.createElement('canvas');
            const w = frame.videoWidth || frame.width, h = frame.videoHeight || frame.height;
            const scale = Math.min(1,320 / Math.max(w,h));
            canvas.width = Math.max(1,Math.round(w*scale));
            canvas.height = Math.max(1,Math.round(h*scale));
            canvas.setAttribute('role','img');
            canvas.setAttribute('aria-label',node.alt || node.textContent);
            canvas.getContext('2d').drawImage(frame,0,0,canvas.width,canvas.height);
            if (node.nextElementSibling?.classList.contains('vc-badge')) node.nextElementSibling.remove();
            node.replaceWith(canvas);
            if (mode === 'style' && canvas.closest('.vc-pair')) grade();
            if (!cache.has(key)) cache.set(key,canvas);
            if (cache.size > 24) cache.delete(cache.keys().next().value);
          } catch { if (active()) failed.add(source.path); releaseDecoder(); }
        }
      } finally {
        releaseDecoder();
        running = false;
      }
    }
    function observeSamples() {
      if (!samples.size || !host.isOpen()) return;
      for (const node of world().querySelectorAll('[data-vc-sample]')) {
        observer ??= new IntersectionObserver(entries => {
          for (const e of entries) {
            if (!e.target.isConnected) observer.unobserve(e.target);
            if (e.isIntersecting && e.target.isConnected) waiting.add(e.target);
            else waiting.delete(e.target);
          }
          fillSamples();
        }, {rootMargin:'120px'});
        observer.observe(node);
      }
    }
    function stillOf(s) {
      for (const key of [s.framing?.asset,s.still]) {
        const image = sources.get(key);
        if (image?.kind === 'image' && image.media_path) return image;
      }
    }
    function picOf(s,card=open?.card,b=open?.draft) {
      const preview = previews.get(card?.key);
      const selected = host.version(card);
      if (preview && preview.revision === b?.revision) {
        const frame = preview.shots.get(s.id);
        if (frame && (!selected || selected.id === preview.id)) {
          // Keep a reference visible if the browser cannot seek the movie.
          return frame.sample ? { ...stillOf(s), sample:frame.sample } : frame;
        }
      }
      const still = stillOf(s);
      // Archived plans retain their own explicit stills. Never project today's
      // generated media onto a historical cut or infer its bindings by position.
      if (!card?.shotAssets || card.board.revision !== b?.revision) return still;
      if (selected && selected.id !== card.versions.at(-1)?.id) {
        return still?.asset_id ? undefined : still;
      }
      const take = sources.get(s.source || card.shotAssets.get(s.id));
      if (take?.asset_id && take.media_path && ['image','video'].includes(take.kind)) return { ...take, linked:true };
      return still;
    }
    const pictureKey = ref => ref && [ref.kind,ref.media_path,ref.sample,ref.preview,ref.linked].join(':');
    function picture(s, label = true, card=open?.card, b=open?.draft, playable=false) {
      const ref = picOf(s,card,b);
      const sample = ref?.sample ? ' data-vc-sample="'+ref.sample+'"' : '';
      const alt = h(shotLabel(s,'purpose') || s.id);
      if (ref?.kind === 'video' && ref.media_path) {
        const mark = !playable && label ? '<span class="vc-video-mark" aria-hidden="true">'+icon('film')+'</span>' : '';
        return `<video ${playable?'controls':'muted'} playsinline preload="none" aria-label="${alt}" src="${h(host.media(ref.media_path))}"></video>${mark}`;
      }
      if (ref?.kind === 'image' && ref.media_path) {
        const badge = label && !ref.preview ? '<span class="vc-badge">'+T(ref.linked?'linked':'still')+'</span>' : '';
        return `<img loading="lazy" draggable="false"${sample} alt="${alt}" src="${h(host.media(ref.media_path))}">${badge}`;
      }
      return `<span class="vc-placeholder"${sample}>${icon('clapperboard')}${card?.shotAssets ? '' : h(shotLabel(s,'action'))}</span>`;
    }
    const dots = palette => `<span class="vc-colors">${(palette || []).map(c => `<i style="background:${h(c)}"></i>`).join('')}</span>`;
    const look = (b,s) => s?.style || b.looks.find(l => l.id === b.look);
    const button = (a,label,attr='',glyph='',primary=false) => `<button type="button" data-b="${a}" class="btn btn-sm${primary?' btn-primary':''}" ${attr}>${glyph?icon(glyph):''}${h(label)}</button>`;
    const B = (a,k=a,attr='',glyph='',primary=false) => button(a,tr(k),attr,glyph,primary);
    const idx = i => `data-n="${i}"`;
    const label = k => ({brief:tr('style'),edit:tr('cuts'),sound:t('video_canvas.take.audio'),line:t('video_canvas.narration_label'),voice:t('settings.tts.voice'),
      prompt_override:t('video_canvas.take.prompt'),locked:tr('lock'),redo:t('video_canvas.regenerate')})[k] || tr(k);
    const field = (k,value,locked=false,extra='') => `<label class="vc-field">${h(label(k))}<textarea data-key="${k}" ${extra}
        rows="${k==='action'||k==='brief'?3:2}" maxlength="${k==='brief'?500:1600}" class="form-control" ${locked?'readonly':''}>${h(value)}</textarea></label>`;
    const number = (k,v,min,max,step=1,locked=false) => `<label class="vc-field">${h(label(k))}<input type="number" class="form-control" data-num="${k}" min="${min}" max="${max}" step="${step}" value="${h(v)}" ${locked?'readonly':''}></label>`;

    const locked = (i) => !!(original(open,i).locked || open.draft.shots[i].locked);
    const eligible = () => open.draft.shots.filter((_,i) => !locked(i));
    function time(i,b=open.draft) {
      const f=b.shots.slice(0,i).reduce((n,r)=>n+r.frames,0);
      return rangeLabel(f,f+b.shots[i].frames,b.fps);
    }
    function frame(s,i,range) {
      return `<div class="vc-row vc-frame-title"><b title="${h(shotLabel(s,'purpose') || s.id)}">${pad(i)}　${h(shotLabel(s,'purpose') || s.id)}</b>
        ${button('copy-brief','',idx(i)+' data-action-tooltip aria-label="'+h(t('common.copy'))+'"','clipboard-list')}
        ${B('lock',s.locked?'locked':'lock',idx(i)+' data-write aria-pressed="'+!!s.locked+'"','lock')}</div>
        <button class="vc-poster" type="button" data-b="preview" ${idx(i)}>${picture(s)}<b>${range}</b></button>
        <p title="${h(shotLabel(s,'action'))}">${h(shotLabel(s,'action'))}</p>
        <div class="vc-row"><span class="vc-meta">${s.frames} ${T('frames')}</span>
        ${B('sources','linked',idx(i),'link')}${button('edit',locked(i)?t('video_canvas.preview'):t('common.edit'),idx(i),'edit-pencil')}</div>`;
    }

    function editShot() {
      const b=open.draft,s=b.shots[position], disabled=locked(position);
      const last = b.shots.findLastIndex((_,i)=>locked(i));
      const choices = (k,row=s) => `<div class="vc-field">${T(k)}<div class="vc-row">${options[k].map(v=>
        button('choice',optionLabel(v),`data-for="${k}" data-choice="${v}" aria-pressed="${row[k]===choice(v)}" ${disabled?'disabled':''}`)).join('')}</div></div>`;
      const extra=s.scene3d?`<details><summary>3D</summary><div class="vc-pair">
        ${Object.entries(controls).map(([k,r])=>number(k,s.scene3d[k],...r,disabled)).join('')}</div>
        ${choices('engine',s.scene3d)}${choices('preferred',s.scene3d)}</details>`:'';
      return `<div class="vc-shot-summary">
        <div class="vc-poster">${picture(s,false)}</div>
        <div><b>${h(shotLabel(s,'purpose') || s.id)}</b><div class="vc-meta">${time(position)} · ${s.frames} ${T('frames')}</div></div>
        </div>
        <fieldset data-form ${disabled?'disabled':''}>${shotFields.slice(0,3).map(k=>field(k,s[k])).join('')}
        <div class="vc-pair">${number('frames',s.frames,1,72000,1,position<=last)}
        ${number('transition_frames',s.transition_frames||0,0,Math.min(s.frames,b.shots[position-1]?.frames??0),1,!position||locked(position-1))}</div>
        ${field('sound',s.sound)}${field('line',s.line)}${field('screen',s.screen)}
        <details><summary>${T('cuts')}</summary>${['start','end','bridge'].map(k=>field(k,s[k])).join('')}
        ${position?choices('join'):''}
        ${open.production && position?choices('carry'):''}</details>
        <details><summary>${T('prompts')}</summary>${['scene','voice','prompt_override'].map(k=>field(k,s[k])).join('')}
        <div class="vc-pair">${number('cue_in',s.cue_in??0,0,s.frames-1)}${number('cue_out',s.cue_out??s.frames,1,s.frames)}</div>
        ${open.production ? choices('need')+field('accept',s.accept) : ''}</details>
        ${extra}${field('feedback',s.feedback)}
        <label class="vc-row"><input type="checkbox" data-redo ${s.redo?'checked':''}>${h(t('video_canvas.regenerate'))}</label>
        </fieldset>`;
    }

    function documents() {
      const b=open.draft;
      const fixed = new Set(b.shots.filter((_,i)=>locked(i)).flatMap(s=>s.subjects));
      const resource = name => {
        if (!open.documents[name]) return '';
        const zip=name==='delivery.zip';
        // A pre-render storyboard archive contains no movie. Do not offer
        // it as the delivered cut. Keep explicitly versioned older files.
        if (zip && !b.delivery && pendingVersion(open.card)) return '';
        return button('download',zip && b.delivery ? b.delivery.id.toUpperCase()+' · '+name : name,
          `data-file="${name}"`,'download');
      };
      let content = creative[doc].map(k=>field(k,b.creative[k])).join('');
      if (!doc) content = field('title',b.title) + content;
      if (doc===2) content += `<div class="vc-row">${b.looks.map(l=>`<button type="button" data-b="pick-look" data-id="${l.id}"
        class="btn btn-sm" aria-pressed="${b.look===l.id}" ${b.shots.some((_,i)=>locked(i))?'disabled':''}>${dots(l.palette)}${h(l.name||l.id)}</button>`).join('')}</div>`
        + b.subjects.map((r,i)=>`<b>${h(r.id)}</b>${field('appearance',r.look,fixed.has(r.id),idx(i))}`).join('');
      if (doc===9) content += `<div class="vc-notice vc-report">${open.checks?h(open.checks):open.findings.map(h).join('<br>')||T('noissues')}</div>`;
      if (doc===7) content += b.subjects.map(a=>button('related',a.id,`data-id="${a.id}"`,'link')).join(' ');
      if ([1,4,5,6,7,8,9].includes(doc)) content += b.shots.map((s,i)=>{
        const keys = ({1:['action','line','screen'],4:['camera'],5:captions,6:['prompt_override'],7:[],8:['start','end','bridge'],9:['feedback']})[doc];
        const tech = doc===4 ? `<div class="vc-meta">${time(i)} · ${s.frames} ${T('frames')} · ${T('transition_frames')} ${s.transition_frames||0} · ×${(s.zoom||[1,1]).map(h).join(' → ')}</div>` : '';
        return `<div class="vc-entry"><div class="vc-row"><b>${pad(i)}　${h(shotLabel(s,'purpose')||s.id)}</b>
        ${[4,7].includes(doc)?B(doc===7?'sources':'edit',doc===7?'linked':'shots',idx(i)):''}</div>
        ${tech}${doc===7?'<div class="vc-poster">'+picture(s)+'</div>':''}
        ${doc===6?'<p>'+h(s.prompt_override||s.prompt||s.action)+'</p>'+button('copy-one',t('common.copy'),idx(i),'clipboard-list'):''}
        ${keys.map(k=>field(k,s[k],locked(i),idx(i))).join('')}</div>`;
      }).join('');
      return `<div class="vc-docs"><nav>${chapters.map((c,i)=>B('chapter',c,idx(i)+' aria-current="'+(i===doc)+'"')).join('')}</nav>
        <div><div class="vc-row"><b>${T(chapters[doc])}</b>${resource(files[doc])}${doc===4?resource('shots.csv'):''}</div>
        <fieldset data-form>${content}</fieldset></div></div>
        <div class="vc-row vc-exports"><span class="vc-meta">#${b.number}</span>${open.handoff?B('copy','copy','','clipboard-list'):''}${resource('handoff.md')}${resource('delivery.zip')}${open.documents['storyboard.html']?button('original','HTML / PDF','','external'):''}</div>`;
    }

    function linked() {
      const b=open.draft, s=b.shots[position];
      if (subject) {
        const item=b.subjects.find(r=>r.id===subject);
        return `<h3>${h(subject)}</h3><p>${h(item?.look)}</p>
         <div class="vc-grid">${b.shots.map((r,i)=>r.subjects.includes(subject)?
           `<button type="button" class="vc-poster" data-b="locate" ${idx(i)}>${picture(r,false)}<b>${pad(i)}　${h(shotLabel(r,'purpose') || r.id)}</b></button>`:'').join('')}</div>`;
      }
      const set = bindings(b,s);
      const scene = open.card.scenes.find(r=>r.id===s.id);
      if (scene?.asset_id) set.add(scene.asset_id);
      const p=host.production();
      const byShot = p.shots.find(c=>c.results.some(r=>set.has(r.asset_id))) ||
        (p.videos.filter(v=>v.board?.shots.some(r=>r.id===s.id)).length===1 && p.shots.find(c=>c.shot===s.id));
      if (byShot) for (const r of byShot.results) set.add(r.asset_id);
      const rows=[...set].map(k=>[k,sources.get(k)]).filter(([,a])=>a);
      return `<h3>${pad(position)}　${h(shotLabel(s,'purpose')||s.id)}</h3>
        ${b.subjects.filter(a=>s.subjects.includes(a.id)).map(a=>`<div class="vc-row">${button('related',a.id,`data-id="${a.id}"`,'link')}<span>${h(a.look)}</span></div>`).join('')}
        <div class="vc-grid">${rows.map(([id,a])=>`<div class="vc-tile"><div class="vc-poster">${a.kind==='video'?
          `<video src="${h(host.media(a.media_path))}" controls preload="metadata"></video>`:`<img src="${h(host.media(a.media_path))}" loading="lazy" alt="${h(id)}">`}</div>
          <div class="vc-desc vc-row">${button('asset',a.label||id,`data-id="${h(id)}"`,'link')}
          ${scene?.asset_id===id?h(t('video_canvas.take.in_use')):''}</div></div>`).join('')}</div>
        ${scene?button('timeline',t('video_canvas.swap_picture'),idx(position),'film'):''}`;
    }

    function stylePanel() {
      if (!eligible().length) return `<p>${T('locked')}</p>`;
      const s = open.draft.shots[position], l=look(open.draft,s);
      const p=l.palette || ['#142239','#998674','#ffe9d1'];
      const colors=[p[0],p.length>2?p[1]:'#888888',p.at(-1)];
      return `<div class="vc-row">${T('style')} · ${T('count',{n:eligible().length})}
        <span class="vc-step">${button('prev','‹','data-action-tooltip aria-label="'+h(t('chat.lightbox_previous'))+'"')}<span>${pad(position)}</span>${button('next','›','data-action-tooltip aria-label="'+h(t('chat.lightbox_next'))+'"')}</span></div>
        <div class="vc-pair"><div class="vc-poster">${picture(s)}</div><div class="vc-poster">
        <canvas aria-label="${T('grade')}"></canvas><span class="vc-badge">${T('grade')}</span></div></div>
        <fieldset data-form>${field('brief',s.style?.brief||'')}
        <div class="vc-row">${colors.map((c,i)=>`<input type="color" value="${h(c)}" aria-label="${T('style')} ${i+1}">`).join('')}
        <label class="btn btn-sm">${icon('image')}${T('reference')}<input type="file" accept="image/jpeg,image/png,image/webp" class="vc-file"></label>
        ${button('restore-style',t('chat.form.reset'))}</div></fieldset>`;
    }

    function grade() {
      const root=panel();
      if (!root || mode!=='style') return;
      const photo=root.querySelector('.vc-pair .vc-poster:first-child :is(img,canvas)');
      const canvas=root.querySelector('.vc-pair .vc-poster:last-child canvas');
      if (!photo || !canvas) return;
      if (photo.complete === false) { photo.onload=grade; return; }
      const width=photo.naturalWidth ?? photo.width, height=photo.naturalHeight ?? photo.height;
      if (!width) return;
      canvas.width=480;
      canvas.height=Math.min(850,Math.round(480*height/width));
      const ctx=canvas.getContext('2d');
      ctx.drawImage(photo,0,0,canvas.width,canvas.height);
      try {
        const p=palette().map(c=>[1,3,5].map(i=>parseInt(c.slice(i,i+2),16)));
        const pixels=ctx.getImageData(0,0,canvas.width,canvas.height), d=pixels.data;
        for(let i=0;i<d.length;i+=4) {
          const f=(.2126*d[i]+.7152*d[i+1]+.0722*d[i+2])/128, j=f>=1?1:0;
          for(let k=0;k<3;k++) d[i+k]=.45*d[i+k]+.55*(p[j][k]*(1+j-f)+p[j+1][k]*(f-j));
        }
        ctx.putImageData(pixels,0,0);
      } catch {
        // Opaque media URLs can be drawn but do not grant pixel access.
        ctx.globalCompositeOperation='soft-light';
        const shade=ctx.createLinearGradient(0,0,0,canvas.height);
        palette().forEach((c,i)=>shade.addColorStop(1-i/2,c));
        ctx.fillStyle=shade;
        ctx.fillRect(0,0,canvas.width,canvas.height);
      }
    }
    const palette = () => [...panel().querySelectorAll('input[type=color]')].map(i=>i.value);
    async function reference(input) {
      const file=input.files[0];
      if (!file || file.size>16*1024*1024 || !['image/jpeg','image/png','image/webp'].includes(file.type)) return warn();
      // The live picker owns this read. Invalidating the whole form here would
      // lose the new palette when the video's Update button is repainted.
      const image=await createImageBitmap(file,{resizeWidth:32,resizeHeight:32});
      if (!input.isConnected || input.files[0]!==file || !ready()) { image.close(); return; }
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=32;
      const ctx=canvas.getContext('2d');
      ctx.drawImage(image,0,0); image.close();
      const d=ctx.getImageData(0,0,32,32).data, rows=[];
      for(let i=0;i<d.length;i+=4) if(d[i+3]>96) rows.push([d[i],d[i+1],d[i+2]]);
      if (!rows.length) return warn();
      const y=p=>.21*p[0]+.72*p[1]+.07*p[2];
      rows.sort((a,b)=>y(a)-y(b));
      panel().querySelectorAll('input[type=color]').forEach((el,i)=>{
        el.value='#'+rows[Math.floor((.12+.38*i)*rows.length)].map(v=>v.toString(16).padStart(2,'0')).join('');
      });
      local.colors=true;
      markEdited();
      grade();
    }
    async function selectCut(state, id, opening=false) {
      const {card,board,target}=state;
      const serial=++token;
      let mapping;
      if (!state.stale && id===boundVersion(card)) mapping=board;
      else if (!state.stale && board.history?.some(row=>row.id===id)) {
        const read=await global.orkas.invoke('videoCanvas.board',{
          cid:target.cid,dir:target.dir,video:card.id,revision:board.revision,version:id,
        });
        if (read?.ok) mapping=read.archived;
      }
      if (serial!==token || !host.isOpen() || !host.active(target) || (!opening && state!==open)) return false;
      const current=host.card(card.key);
      if (current?.board?.revision!==card.board.revision || !current?.versions.some(v=>v.id===id)) return false;
      state.mapping=mapping;
      state.version=id;
      return true;
    }
    function movie() {
      const card=open.card, b=open.board, versions=card.versions, v=versions.find(v=>v.id===open.version) || versions.at(-1);
      const prior=versions.filter(r=>r.id!==v.id);
      const prev=prior.find(r=>r.id===compare)||prior.at(-1);
      const bound=open.mapping;
      const canRestore=prev && !card.board.outdated && v.id===b.delivery?.id && !open.stale && !makePatch(open) &&
        !b.shots.some(s=>s.locked) && b.history?.some(r=>r.id===prev.id && r.number<b.number);
      const video = (item,muted) => `<div><b>${h(item.id)}</b><video ${muted?'muted':'controls'} playsinline preload="metadata" src="${h(host.media(item.media_path))}"></video></div>`;
      return `${prior.length?'<div class="vc-row">'+versions.map(r=>button('primary',r.id,`data-id="${h(r.id)}" aria-pressed="${r===v}"`)).join('')+'</div>':''}
        <div class="vc-screen${compare && prev?' vc-pair':''}">${video(v,false)}${compare&&prev?video(prev,true):''}</div>
        ${prev?`<div class="vc-row">${B('compare','compare','aria-pressed="'+!!compare+'"','film')}
        ${compare?prior.map(r=>button('vers',r.id,`data-id="${h(r.id)}" aria-pressed="${r===prev}"`)).join(''):''}</div>`:''}
        ${compare && canRestore?
          button('restore',t('settings.recycle.restore')+' · '+prev.id,`data-id="${h(prev.id)}" data-write`,'undo'):''}
        ${bound?`<div class="vc-strip">${bound.shots.map((s,i)=>`<button type="button" class="vc-frame" data-b="seek" ${idx(i)} aria-pressed="${i===position}"><span class="vc-poster">${picture(s,false,card,bound)}</span>${pad(i)} · ${h(durationLabel(s.frames,bound.fps))}</button>`).join('')}</div><div id="${h(playheadId)}"></div>`:
        '<p class="vc-notice">'+T('unmapped')+'</p>'}`;
    }
    // The movie keeps its source order. Draft cards can move independently.
    const draftIndex = i => open.cut ? open.draft.shots.findIndex(s=>s.id===open.board.shots[i].id) : i;
    function tick(i) {
      const b=open.mapping, s=b?.shots[i], box=panel().querySelector('#'+playheadId);
      if (!box||!s) return;
      position=i;
      const selected=draftIndex(i);
      // A previous version owns its own time map. Its playhead must never
      // highlight or select an unrelated shot of the current plan.
      if (b===open.board && story.active!==story.frames[selected] && !open.stale) {
        picks.set(open.key,selected);
        story.active=story.frames[selected];
        host.render();
      }
      panel().querySelectorAll('[data-b=seek]').forEach((e,n)=>e.setAttribute('aria-pressed',n===i?'true':'false'));
      box.innerHTML=`<div class="vc-row"><b>${pad(i)}　${h(shotLabel(s,'purpose')||s.id)}</b><span class="vc-meta">${time(i,b)}</span>${b===open.board?B('sources','linked',idx(selected),'link')+button('edit',t('common.edit'),idx(selected),'edit-pencil'):''}</div>
        <p>${h(shotLabel(s,'action'))}</p>${[s.bridge,b.shots[i+1]?.bridge].filter(Boolean).map(v=>'<p class="vc-meta">'+h(v)+'</p>').join('')}`;
    }
    function bindPlayer() {
      const [a,b]=panel().querySelectorAll('video');
      if (!a) return;
      const seek=()=>{if (b && b.readyState && Number.isFinite(b.duration)) b.currentTime=Math.min(a.currentTime,b.duration);};
      if (b) {
        a.onplay=()=>{ seek(); b.play().catch(()=>{}); };
        a.onpause=()=>b.pause();
        a.onseeking=seek;
        b.onloadedmetadata=seek;
      }
      const mapping=open.mapping;
      if (mapping) {
        tick(position);
        a.onloadedmetadata=()=>{ a.currentTime=local.at ?? startTime(mapping,position); };
      }
      a.ontimeupdate=()=>{
        if (!a.isConnected || mode!=='compare') return;
        local.at=a.currentTime;
        if (mapping) {
          let n=Math.floor(a.currentTime*mapping.fps+.0001);
          const i=mapping.shots.findIndex(s=>(n-=s.frames)<0);
          const at=i<0?mapping.shots.length-1:i;
          if (position!==at) tick(at);
        }
        if (b && b.readyState && !b.ended && Math.abs(b.currentTime-a.currentTime)>.12) seek();
      };
    }
    // Ordinary edits go into a saved cut at once. What only the Agent can do is asked for in the chat.
    function savesDirectly(p) {
      const b=open.card.board;
      return !!p && !!host.edit && !open.cut && !open.stale && b.timeline && !b.drift &&
        !p.restore && p.style===undefined && !p.changes.some(row=>row.redo || row.tuning || row.feedback);
    }
    async function saveEdits() {
      const state=open, changes=patch();
      if (!ready() || !savesDirectly(changes)) return;
      const active=()=>open===state && host.active(state.target) && host.isOpen();
      state.pending=true;
      syncState();
      let result;
      try {
        result=await Promise.resolve(host.edit(state.target,{kind:'revise_board',video:state.card.id,patch:changes})).catch(()=>null);
        // The draft now is what the file says. Kept, it would block Update as unsaved work.
        if (result?.ok && drafts.get(state.key)===state) drafts.delete(state.key);
        state.refreshing=!!result?.ok;
        if (host.active(state.target)) await host.refresh();
      } finally {
        state.pending=state.refreshing=false;
        if (active()) {
          const foot=panel()?.querySelector('.vc-foot');
          if (foot) foot.outerHTML=footer();
          host.render();
          syncState();
        }
      }
      if (!result?.ok) return active() && warn(state.stale || result?.code==='changed'?'board.stale':
        result?.code==='busy'?'error.busy':'error.invalid');
      if (!active()) return;
      mode='shots';
      await reopenDelivery(state);
    }
    const patch = () => restore ? { op:'revise',base:open.board.revision,changes:[],restore } : makePatch(open);
    function timelineDiff() {
      const b=open.board, scenes=open.card.scenes;
      const rows=(open.card.board.differences||[]).map(({at,field,plan,timeline})=>{
        const shot=at===undefined?'':tr('item',{n:pad(at)});
        const name=({fps:'fps',aspect:t('video_canvas.new_shot.ratio'),source:t('video_canvas.kind.asset'),id:''})[field] ?? label(field);
        return `<div class="vc-entry"><b class="vc-meta">${h([shot,name].filter(Boolean).join(' · '))}</b>
          <div class="vc-pair"><p dir="auto">${h(plan||'—')}</p><p dir="auto">${h(timeline||'—')}</p></div></div>`;
      }).join('');
      const safe=b.shots.length===scenes.length && b.shots.every(s=>scenes.some(r=>r.id===s.id));
      const sync=safe && !open.stale && !makePatch(open) && open.production;
      const actions=sync ? B('pull','pull','data-write','message-square')+
        (b.next==='produce'?B('push','push','data-write','message-square'):'') :
        !open.stale && (b.next==='review'||makePatch(open)) ? button('chat',t('video_canvas.say_to_agent'),'','message-square') : '';
      return `<div class="vc-pair"><b>${T('shots')}</b><b>${T('timeline')}</b></div>${rows}
        ${actions?'<div class="vc-row">'+actions+'</div>':''}`;
    }
    function review() {
      const p=patch();
      if (!p) return '';
      const shotName=s=>pad(open.draft.shots.findIndex(r=>r.id===s.id))+' '+(s.purpose||s.id);
      const rows = [p.title,p.restore?t('settings.recycle.restore')+' · '+p.restore:'',p.look,p.style!==undefined?
        (tr('style')+' · '+eligible().map(shotName).join(', ')+'\n'+(p.style?.brief || p.style?.name || t('chat.form.reset'))):'',
        ...Object.entries(p.creative||{}).map(([k,v])=>label(k)+' · '+v),
        ...(p.descriptions||[]).map(a=>a.id+' · '+a.look+' → '+open.draft.shots.filter(s=>s.subjects.includes(a.id)).map(shotName).join(', '))];
      const word = (key,value) => {
        if (typeof value==='boolean') return t(value?'chat.form.boolean_yes':'chat.form.boolean_no');
        const item=options[key]?.find(v=>choice(v)===value);
        return item?optionLabel(item):String(value??'—');
      };
      const delta = (key,before,after) => word(key,typeof after==='boolean'?!!before:before)+' → '+word(key,after);
      const adj=new Set();
      for (const { id,...change } of [...p.changes,...(p.timings||[])]) {
        const i=open.draft.shots.findIndex(s=>s.id===id);
        for (const [k,v] of Object.entries(change)) {
          const shot=original(open,i);
          const changeText=k==='tuning' ? Object.entries(v).map(([param,value])=>
            label(param)+' · '+delta(param,shot.scene3d?.[param],value)).join('\n') : delta(k,shot[k],v);
          rows.push(pad(i)+' · '+label(k)+'\n'+changeText);
          if (!['locked','line','screen','voice','sound'].includes(k)) {
            if (i>0) adj.add(pad(i-1)+' → '+pad(i));
            if (i+1<open.draft.shots.length) adj.add(pad(i)+' → '+pad(i+1));
          }
        }
      }
      return `<div class="vc-row">${p.style?.palette?dots(p.style.palette):''}
        ${button('export',t('video_canvas.download')+' JSON','data-format="json"','download')}
        ${p.restore?'':button('export',t('video_canvas.download')+' HTML','data-format="html"','download')}</div>${rows.filter(Boolean).map(text=>'<p class="vc-entry">'+h(text)+'</p>').join('')}
      ${adj.size?'<div class="vc-notice">'+T('cuts')+' · '+[...adj].join(' / ')+'</div>':''}`;
    }

    function syncShotLength(input) {
      if (!input.validity.valid) return;
      const shots=open.draft.shots, shot=shots[position];
      const frames=input.value===''?shot.frames:input.valueAsNumber;
      const form=input.closest('fieldset');
      form.querySelector('[data-num=transition_frames]').max=Math.min(frames,shots[position-1]?.frames??0);
      form.querySelector('[data-num=cue_in]').max=frames-1;
      const end=form.querySelector('[data-num=cue_out]');
      end.max=frames;
      // An unset caption end follows the shot. Keep a typed or saved end visible
      // even when it no longer fits, so trimming never silently discards it.
      if (shot.cue_out===undefined) {
        const follows=end.value===end.defaultValue;
        end.defaultValue=String(frames);
        if (follows) end.value=end.defaultValue;
      }
    }

    function formSave(explicit=false) {
      const el=panel(), b=open.draft, copy=structuredClone(b), s=copy.shots[position];
      for (const input of el.querySelectorAll('[data-key]')) {
        const key=input.dataset.key, n=input.dataset.n;
        if (input.readOnly || input.disabled) continue;
        if (mode==='style') continue;
        if (['action','appearance','title'].includes(key) && !input.value.trim()) {input.focus();return false;}
        if (key==='appearance') copy.subjects[n].look=input.value;
        else if (key==='title') copy.title=input.value;
        else if (mode==='edit') s[key]=input.value;
        else if (n!==undefined) copy.shots[n][key]=input.value;
        else copy.creative[key]=input.value;
      }
      if (mode==='docs' && local.look) copy.look=local.look;
      if (mode==='edit') {
        for (const node of el.querySelectorAll('[data-num]')) {
          if (node.readOnly) continue;
          if (!node.validity.valid) node.closest('details')?.setAttribute('open','');
          if (!node.reportValidity()) return false;
          const k=node.dataset.num, target=k in controls?s.scene3d:s;
          if (node.value==='' || node.value===node.defaultValue) continue;
          target[k]=Number(node.value);
        }
        if ((s.cue_in??0)>=(s.cue_out??s.frames) || (s.cue_out??0)>s.frames ||
            (s.transition_frames??0)>Math.min(s.frames,b.shots[position-1]?.frames??0) ||
            (b.shots[position+1]?.transition_frames??0)>s.frames || copy.shots.reduce((n,r)=>n+r.frames,0)>600*b.fps) return false;
        for (const [k,v] of Object.entries(local.choices||{})) {
          const obj=['engine','preferred'].includes(k)?s.scene3d:s;
          obj[k]=v;
        }
        if (!['match','action','occlusion'].includes(s.join) && s.carry && !['auto','none'].includes(s.carry)) {
          if (local.choices?.carry) return false;
          s.carry='none';
        }
        s.redo=el.querySelector('[data-redo]').checked;
        if (open.cut) {
          if (!open.cut.commit(el,copy,position,explicit)) return false;
          position=copy.shots.indexOf(s);
        }
      }
      open.draft=copy;
      if (mode==='style') {
        const brief=el.querySelector('[data-key=brief]').value.trim();
        const changed = local.colors || s.style?.palette;
        if (!brief && !changed && !local.reset) return false;
        open.style=local.reset?null:changed?{ name:tr('style'),brief,palette:palette() }:{ brief };
      }
      return true;
    }
    function changed() {
      open.tick++;
      open.sentPatch=null;
      open.staged=false;
      open.draft.shots.forEach((s,i)=>{
        if (open.style===undefined || locked(i)) s.style=original(open,i).style;
        else s.style=open.style??undefined;
      });
    }
    function warn(key='error.invalid') { uiToast(t('video_canvas.'+key),{variant:'warning'}); }
    // Never replace a form, staged change or local draft with a new base.
    function followsMovie() {
      const b=open.card.board;
      return b.outdated && b.revision===open.board.revision && !editing() && !patch();
    }
    function staleAction() {
      if (open.refreshing) return '';
      if (!followsMovie()) return B('reload','reload','','refresh');
      return button('chat',t('video_canvas.say_to_agent'),'','message-square');
    }
    function packageAction() {
      const version=pendingVersion(open.card);
      if (!version || open.stale || !followsMovie()) return '';
      if (mode==='docs') return button('package',t('video_canvas.download')+' '+version.toUpperCase()+' · delivery.zip','data-export','download');
      return button('package',tr('package',{version:version.toUpperCase()}),'','refresh');
    }
    function footer() {
      const dirty=!!patch();
      const stage=mode==='review'&&dirty;
      const form=['docs','edit','style'].includes(mode);
      return `<div class="vc-foot vc-row">${form?button('shots',t('common.cancel')):mode!=='shots'?B('shots','shots','','layout-grid'):open.card.board.drift?B('diff','diff','','film'):''}
        ${mode==='shots'||mode==='docs'?packageAction():''}
        ${open.stale?staleAction():form && !(mode==='edit' && locked(position)) && !(mode==='style'&&!eligible().length)?
          button('save',t('common.save'),'data-write','check',true):form?'':dirty?
          button('reset',t('chat.form.reset'),'data-write','undo')+(savesDirectly(patch())?
            button('apply',t('common.save'),'data-write','check',true):B(stage?'stage':'review',stage?'stage':'changes','data-write',stage?'message-square':'edit-pencil',true)):
          button('chat',t('video_canvas.say_to_agent'),'','message-square')} </div>`;
    }
    /** Whether the change file is still on the message being written. */
    function inChat(state) {
      return !!state.staged && !!global.chatDraftAttachmentNames?.(state.target.cid)?.includes(state.staged);
    }
    function syncState() {
      if (!open || !story) return;
      const root=world(), readonly=!ready();
      root.querySelectorAll('.vc-review [data-write], .vc-review fieldset[data-form]').forEach(el=>{
        // Keep a focused form live during the read. Any keystroke vetoes replacement.
        const typing=open.refreshing && el.matches('fieldset') && !host.readOnly();
        el.disabled=(readonly && !typing) || (mode==='edit' && locked(position) && el.closest('.is-detail')!==null);
      });
      if (open.staged && !inChat(open)) open.staged=null;
      root.querySelectorAll('[data-b="stage"],[data-b="pull"],[data-b="push"]').forEach(el=>{el.disabled=readonly||open.staged;});
      const packaging=open.packaging || host.packaging(open.card);
      for (const el of root.querySelectorAll('[data-b="package"]')) el.disabled=readonly || packaging || !followsMovie() || !!host.editingDraft?.();
      for (const status of root.querySelectorAll('.vc-review [data-status]')) {
        const b=open.card.board;
        if (mode==='diff' && status.closest('.is-detail') && open.stale && b.drift) {
          status.textContent=tr('package_check');
          continue;
        }
        status.textContent=packaging?tr('packaging'):open.refreshing?t('common.loading'):open.stale?
          tr(!followsMovie()?'stale':b.drift?'drift':'package_check'):
          open.staged?tr('staged'):open.pending?t('video_canvas.take.submitting'):b.drift?tr('drift'):'';
      }
    }

    // The controls, every frame and the optional open tool are siblings of the movie.
    // Only navigation replaces tool contents. Layout, pan, refresh and busy changes
    // must leave a playing cut, a scrolled document and a half-typed field alone.
    function renderCards(plan, ensure) {
      const b=open.draft;
      const version=open.stale ? b.delivery?.id : boundVersion(open.card);
      const card = (key,kind,title) => {
        const el=ensure(key,kind);
        el.classList.add('vc-review');
        el.setAttribute('aria-label',title);
        return el;
      };
      const header=card(plan.heading,'board',tr('shots'));
      const close=t('sidebar.section_collapse',{section:tr('shots')});
      const main=`<div class="vc-row vc-board-title">
        <div class="vc-row">${icon('layout-grid')}<b>${T('shots')}</b>
        <span class="vc-meta">#${b.number} · ${T('count',{n:b.shots.length})}${version?
          ' · '+h(t('video_canvas.kind.video'))+' '+h(version.toUpperCase()):''}</span></div>
        ${B('style','style','','palette')}${B('docs','docs','','book-open')}
        ${mode==='shots' ? footer() : ''}
        <button data-action-tooltip type="button" data-b="back" class="video-canvas-icon-btn" aria-label="${h(close)}">${icon('x')}</button></div>
        <div class="vc-notice" data-status role="status"></div>`;
      if (header._content!==main) {
        header.innerHTML=main;
        header._content=main;
      }
      let f=0;
      b.shots.forEach((s,i) => {
        const key=plan.frames[i], title=pad(i)+' '+(shotLabel(s,'purpose') || s.id);
        const el=card(key,'frame',title);
        const range=rangeLabel(f,f+s.frames,b.fps);
        f+=s.frames;
        const signature=JSON.stringify([getLang(),title,range,s.frames,s.action,!!s.locked,locked(i),pictureKey(picOf(s))]);
        el.dataset.shot=s.id;
        el.dataset.n=i;
        el.classList.toggle('is-current',key===plan.active);
        if (el._content!==signature) {
          el.innerHTML=frame(s,i,range);
          el._content=signature;
        }
      });
      if (plan.detail) {
        const name=({compare:'cut',review:'changes',sources:'linked',preview:'still'})[mode] || mode;
        const title=mode==='edit' ? t(locked(position)?'video_canvas.preview':'common.edit')+' · '+tr('item',{n:pad(position)}) :
          mode==='preview' && picOf(b.shots[position])?.linked ? tr('linked') : tr(name);
        const root=card(plan.detail,'detail',title);
        root.id=canvasId+'-review';
        const contentKey=mode==='preview' ? JSON.stringify([serial,pictureKey(picOf(b.shots[position]))]) : serial;
        if (root._content!==contentKey) {
          const content=mode==='diff'?timelineDiff():mode==='edit'?editShot():mode==='docs'?documents():mode==='sources'?linked():
            mode==='style'?stylePanel():mode==='review'?review():mode==='compare'?movie():
            `<div class="vc-poster">${picture(b.shots[position],true,open.card,b,true)}</div><p>${h(shotLabel(b.shots[position],'action'))}</p>
              <div class="vc-row">${time(position)}${button('edit',t('common.edit'),idx(position),'edit-pencil')}</div>`;
          root.innerHTML=`<div class="vc-head vc-row"><b>${h(title)}</b>
            <span class="vc-meta" title="${h(titleLabel(b.title))}">${h(titleLabel(b.title))} · ${T('shots')} #${b.number}</span></div>
            <div class="vc-scroll" tabindex="-1"><div class="vc-inner">
            <div class="vc-notice" data-status role="status"></div>${content}</div></div>${footer()}`;
          root._content=contentKey;
          if (mode==='edit') open.cut?.edit(root,b,position);
          if (mode==='style') grade();
          if (mode==='compare') bindPlayer();
        }
      }
      syncState();
    }

    function paint(focus=true) {
      if (!open) return;
      serial++;
      if (mode==='style' && locked(position) && eligible().length) position=open.draft.shots.findIndex((s,i)=>!locked(i));
      const id=open.card.id;
      const frames=open.draft.shots.map(s=>'frame:'+id+':'+s.id);
      const index=mode!=='compare' ? position : open.mapping===open.board ? draftIndex(position) : current(open.card);
      if (open.board.revision===open.card.board.revision) picks.set(open.key,index);
      story={heading:'board:'+id, frames, active:frames[index] || frames[0], detail:mode==='shots'?null:'detail:'+id};
      host.present(story.detail || story.active, focus);
    }
    function switchTo(next) {
      if (!open) return;
      if (mode==='compare' && next!=='compare') position=current(open.card);
      mode=next;
      local={};
      if (mode!=='review') restore=null;
      paint();
    }
    function back() {
      ++token;
      if (!open) return;
      const target=lastFocus;
      open=null; story=null; local=null; serial++;
      host.render();
      if (target?.isConnected) target.focus({preventScroll:true});
    }
    async function readBoardState(card,target,key) {
      const revision=card.board.revision;
      const result=await global.orkas.invoke('videoCanvas.board',{cid:target.cid,dir:target.dir,video:card.id,revision});
      if (!result?.ok || result.details?.revision!==revision) return;
      const {details}=result;
      const board={...card.board,creative:details.creative,shots:card.board.shots.map((s,i)=>({...s,...details.shots[i]}))};
      return { key,card,target,board,draft:structuredClone(board),documents:details.documents,production:details.production,
        findings:details.findings,checks:details.checks,handoff:details.handoff,tick:0 };
    }
    async function start(card,next,focus,at,entity,chapter=0) {
      if (!card?.board || !world() || open?.pending) return;
      if (!retainForm()) return;
      const seq=++token, target=host.target(), key=keyOf(card);
      const version=host.version(card)?.id;
      let state=drafts.get(key);
      if (state && state.board.revision!==card.board.revision && !makePatch(state)) { drafts.delete(key); state=null; }
      if (!state) {
        state=await readBoardState(card,target,key);
        if (seq!==token || !host.active(target) || !host.isOpen()) return;
        if (!state || state.board.revision!==host.card(card.key)?.board?.revision) return warn('board.stale');
        if (host.cut) {
          state.cut=host.cut;
          state.byId=new Map(state.board.shots.map(shot=>[shot.id,shot]));
        }
        drafts.set(key,state);
      }
      state.card=card;
      state.target=target;
      state.stale=staleBoard(state);
      if (next==='compare' && !await selectCut(state,version,true)) return;
      open=state;
      lastFocus=focus; position=Math.min(current(card),open.draft.shots.length-1);
      compare=null; doc=chapter; subject=entity; restore=null;
      if (next==='compare' && open.mapping) {
        const m=open.mapping;
        let f=(at||0)*m.fps;
        const i=m.shots.findIndex(s=>(f-=s.frames)<0);
        position=i<0?m.shots.length-1:i;
      }
      switchTo(next);
    }
    function canFollow(state) {
      if (state!==open || !host.followRevisions || !state.stale || state.pending || state.staged ||
          state.board.revision===state.card.board.revision || (state.card.board.outdated && !pendingVersion(state.card)) ||
          mode==='compare' || editing() || host.editingDraft?.()) return false;
      const changes=patch();
      return !changes || same(changes,state.sentPatch);
    }
    // Keep the old draft mounted until the new details are read.
    // Coalesce intervening snapshots and leave failed reads to the explicit reload action.
    async function followRevision(state) {
      const revision=state.card.board.revision;
      const active=()=>open===state && host.active(state.target) && host.isOpen();
      const current=()=>active() && state.card.board.revision===revision && canFollow(state);
      state.refreshing=true;
      const next=await readBoardState(state.card,state.target,state.key).catch(()=>null);
      state.refreshing=false;
      if (!active()) return;
      const latest=current();
      if (!latest || !next) {
        if (latest) state.failedRevision=revision;
        const foot=panel()?.querySelector('.vc-foot');
        if (foot) foot.outerHTML=footer();
        host.render();
        return;
      }
      const index=next.board.shots.findIndex(s=>s.id===state.board.shots[position]?.id);
      const field=panel()?.querySelector(':focus');
      const scroll=panel()?.querySelector('.vc-scroll')?.scrollTop;
      if (index<0 || mode==='review') mode='shots';
      position=index<0?Math.min(position,next.board.shots.length-1):index;
      next.card=state.card;
      drafts.set(state.key,next);
      open=next;
      local={};
      restore=null;
      paint(false);
      if (field?.matches('[data-key],[data-num]')) {
        const attr=field.hasAttribute('data-key')?'data-key':'data-num';
        let selector='['+attr+'="'+field.getAttribute(attr)+'"]';
        if (field.dataset.n!==undefined) {
          const rows=field.dataset.key==='appearance'?'subjects':'shots';
          const id=state.board[rows][Number(field.dataset.n)]?.id;
          selector+='[data-n="'+next.board[rows].findIndex(row=>row.id===id)+'"]';
        }
        const input=panel()?.querySelector(selector);
        if (input?.closest('details')) input.closest('details').open=true;
        input?.focus({preventScroll:true});
      }
      if (scroll) panel()?.querySelector('.vc-scroll')?.scrollTo(0,scroll);
    }
    function reconcile(p) {
      prepare(p);
      if (open && (!host.active(open.target)||!host.card(open.card.key)?.board)) {
        // Its panel is still drawn, so words of a form that is open are kept with it.
        park(open);
        open=null; story=null; local=null; ++token; ++serial;
      }
      unpark();
      if (!open) return;
      const currentCard=host.card(open.card.key);
      const before=open.card.board, b=currentCard.board, pending=pendingVersion(open.card);
      open.card=currentCard;
      if (mode==='diff') {
        if (!b.drift) {
          // Finish the current layout pass before focusing the shot. Removing
          // the comparison in place would leave a narrow viewport on empty space.
          const state=open;
          queueMicrotask(()=>{
            if (open===state && mode==='diff' && !state.card.board.drift && host.isOpen()) switchTo('shots');
          });
        } else if (!same(before.differences,b.differences) || before.outdated!==b.outdated ||
            before.revision!==b.revision) ++serial;
      }
      const changed=before.revision!==b.revision || before.outdated!==b.outdated ||
        pending!==pendingVersion(currentCard) || before.drift!==b.drift || needsConfirm(before)!==needsConfirm(b);
      if (changed) {
        open.stale=staleBoard(open);
        open.failedRevision=null;
      }
      const follow=!open.refreshing && open.failedRevision!==b.revision && canFollow(open);
      if (follow) followRevision(open);
      if (changed || follow) {
        const foot=panel()?.querySelector('.vc-foot');
        if (foot) foot.outerHTML=footer();
      }
    }

    /** Copies being saved: pressed again before that is answered, it is the one press. */
    const saving=new Set();
    async function downloadDocument(file) {
      const path=open.documents[file];
      if (!path || open.board.revision!==open.card.board.revision) return warn('board.stale');
      if (saving.has(path)) return;
      saving.add(path);
      try {
        const {cid,dir}=open.target;
        const saved=await global.orkas.invoke('videoCanvas.saveCopy',{cid,dir,file:path,name:file.split('.')[0]});
        if (!saved?.ok&&!saved?.cancelled) warn('error.failed');
      } finally { saving.delete(path); }
    }
    async function packageBoard(download) {
      const state=open, version=pendingVersion(state.card);
      if (!version || !ready() || !followsMovie() || host.editingDraft?.() || host.packaging(state.card)) return;
      const {cid,dir}=state.target;
      const active=()=>state===open && host.active(state.target) && host.isOpen();
      state.pending=state.packaging=true;
      syncState();
      let result;
      try {
        result=await global.orkas.invoke('videoCanvas.packageBoard',{
          cid,dir,video:state.card.id,revision:state.board.revision,version,
        }).catch(()=>null);
        if (!active()) return;
        if (result?.code==='mismatch' || result?.code==='changed') {
          state.packageConflict=version;
          state.stale=true;
        }
        await host.refresh();
      } finally {
        state.pending=state.packaging=false;
        if (active()) {
          const foot=panel()?.querySelector('.vc-foot');
          if (foot) foot.outerHTML=footer();
          syncState();
        }
      }
      if (!active()) return;
      if (!result?.ok) {
        if (state.packageConflict===version) { host.render(); return warn('board.package_check'); }
        return warn(result?.code==='busy'?'error.busy':'board.package_failed');
      }
      if (state.card.board.revision!==result.revision || state.card.board.outdated ||
          state.card.board.delivery?.id!==version) return warn('board.stale');
      await reopenDelivery(state);
      if (!host.active(state.target) || !host.isOpen() || open?.key!==state.key ||
          open.board.revision!==result.revision || open.stale || open.card.board.delivery?.id!==version) return;
      uiToast(tr('package_ready'),{variant:'success'});
      if (download) await downloadDocument('delivery.zip');
    }
    async function reopenDelivery(state) {
      // Preserve the active shot by ID when the package changes the board revision.
      const index=state.card.board.shots.findIndex(s=>s.id===state.board.shots[position]?.id);
      if (index>=0) picks.set(state.key,index);
      const next=['edit','docs','preview','style'].includes(mode)?mode:'shots';
      await start(state.card,next,lastFocus,undefined,subject,next==='docs'?doc:0);
    }
    // The completion event names the exact two revisions. Never rebase a
    // local edit, replace a playing comparison, or switch to a different task.
    async function published(event) {
      if (!open || open.pending || open.refreshing || event.dir!==open.target.dir || event.cid!==open.target.cid ||
          event.video_id!==open.card.id || !host.active(open.target) || !host.isOpen()) return;
      if (event.version && ['mismatch','changed'].includes(event.bundleIssue) && pendingVersion(open.card)===event.version) {
        open.packageConflict=event.version;
        open.stale=true;
        const foot=panel()?.querySelector('.vc-foot');
        if (foot) foot.outerHTML=footer();
        syncState();
        return;
      }
      if (editing() || patch() || host.editingDraft?.() || !event.bundle ||
          event.bundle.base!==open.board.revision || event.bundle.revision!==open.card.board.revision ||
          open.card.board.outdated || mode==='compare') return;
      await reopenDelivery(open);
    }

    async function stage(direction) {
      if (!ready() || inChat(open)) return;
      const state=open, p=patch(), b=state.board;
      if (direction ? p||!open.card.board.drift : !p) return;
      const {cid,dir}=state.target;
      state.pending=true;
      syncState();
      try {
        const result=await global.orkas.invoke(direction?'videoCanvas.board':'videoCanvas.stageBoard',{
          cid,dir,video:state.card.id,revision:b.revision,...(p?{patch:JSON.stringify(p)}:{}) });
        if (!host.active(state.target)||!host.isOpen()||state!==open||state.stale||host.readOnly()) return;
        if (!result?.ok) { warn('board.stale'); await host.refresh(); return; }
        if (p) {
          // Attaching or removing a file is not a submission. Only the exact patch
          // accepted by the chat can be replaced by a later board.
          if (host.followRevisions) result.info.onSent=()=>{state.sentPatch=p;state.staged=false;};
          global.addChatDraftAttachment(cid,result.info);
        }
        const title=tr(direction?'sync':'request',{name:b.title,n:b.number,direction:direction?tr(direction):''});
        const input=document.getElementById('chat-input');
        const existing=composerText(input);
        if (!existing.includes(title)) {
          composerSetText(input,existing?existing+'\n'+title:host.address(title));
          composerNotify(input);
        }
        state.staged=result.info?.name;
        input.focus();
        uiToast(tr('staged'),{variant:'info'});
      } finally {
        state.pending=false;
        if (state===open) {
          // The bar under the film says that it waits in the chat.
          if (state.staged || canFollow(state)) host.render();
          else syncState();
        }
      }
    }
    function clear() {
      open.style=undefined; open.draft=structuredClone(open.board);
      changed(); switchTo('shots');
    }
    function previewStyle(i) {
      if (locked(i)) return;
      position=i;
      pickShot(open.card,i);
      story.active=story.frames[i];
      const frame=panel().querySelector('.vc-pair .vc-poster');
      frame.innerHTML=picture(open.draft.shots[i]);
      panel().querySelector('.vc-step span').textContent=pad(i);
      panel().querySelector('canvas').width=480;
      grade();
      host.render();
    }
    function step(delta) {
      const count=open.draft.shots.length;
      if (!eligible().length) return;
      let i=position;
      do { i=(i+delta+count)%count; } while(locked(i));
      previewStyle(i);
    }
    // Editing a plan no longer hides the timeline. Lock its existing Update
    // action from the first input until cancellation or the normal draft check.
    function markEdited() {
      if (local.edited) return;
      local.edited=true;
      if (open.card.board.timeline) host.render();
    }
    const editing = () => !!local?.edited;
    function retainForm() {
      if (!open || !editing()) return true;
      if (!ready() || !formSave()) {
        warn(open.stale?'board.stale':host.readOnly()?'read_only':'error.invalid');
        return false;
      }
      changed();
      return true;
    }

    async function click(el) {
      if (!open || el.disabled || open.pending) return;
      const a=el.dataset.b, i=Number(el.dataset.n);
      if (['chapter','docs','back','related','sources','edit','preview','style','lock'].includes(a) && !retainForm()) return;
      const b=open.draft;
      if (Number.isInteger(i) && !['chapter','copy-one','copy-brief','lock','seek'].includes(a) && b.shots[i]) {
        position=i;
        pickShot(open.card,i);
      }
      if (el.hasAttribute('data-write')&&!ready()) return;
      switch(a) {
        case 'back': return back();
        case 'documents': case 'docs': doc=0; return switchTo('docs');
        case 'chapter':
          if (i===3) return switchTo('shots');
          doc=i; return switchTo('docs');
        case 'pick-look': local.look=el.dataset.id;
          markEdited();
          el.parentElement.querySelectorAll('button').forEach(node=>node.setAttribute('aria-pressed',String(node===el)));return;
        case 'package': return packageBoard(el.hasAttribute('data-export'));
        case 'pull': case 'push':return stage(a);
        case 'diff': case 'shots': case 'style': case 'edit': case 'review': case 'preview': return switchTo(a);
        case 'sources': subject=null;return switchTo('sources');
        case 'related': subject=el.dataset.id;return switchTo('sources');
        case 'apply': return saveEdits();
        case 'lock': {
          const s=b.shots[i];
          if (!locked(i) && (b.look!==open.board.look || b.subjects.some((r,n)=>r.look!==open.board.subjects[n].look && s.subjects.includes(r.id)) ||
            b.shots.slice(0,i+1).some((r,n)=>r.frames!==original(open,n).frames))) return warn();
          if (!locked(i) && (s.redo || (open.style!==undefined&&eligible().length===1))) return warn();
          s.locked=!s.locked; position=i; picks.set(open.key,i); changed(); switchTo('shots');
          return savesDirectly(patch()) ? saveEdits() : undefined;
        }
        case 'locate': return switchTo('shots');
        case 'timeline': case 'asset': {
          const card=open.card, source=sources.get(el.dataset.id), id=b.shots[position].id;
          mode='shots'; local={}; restore=null;
          paint(false);
          host.locate(source?.key || card.key,source?el.dataset.id:null,a==='timeline'?id:null);
          return;
        }
        case 'choice':
          markEdited();
          local.choices||={};
          local.choices[el.dataset.for]=choice(el.dataset.choice);
          el.parentElement.querySelectorAll('button').forEach(node=>node.setAttribute('aria-pressed',String(node===el))); return;
        case 'save':
          if (!formSave(true)) return warn();
          changed();
          // The form stays until its words are saved, so a refusal never hides them.
          if (savesDirectly(patch())) { local={}; return saveEdits(); }
          return switchTo('shots');
        case 'prev': case 'next':return step(a==='next'?1:-1);
        case 'restore-style':local.reset=true;formSave();changed();return switchTo('shots');
        case 'stage':return stage();
        case 'reset': case 'reload': {
          const state=open;
          if ((makePatch(open) || editing()) && !await uiConfirm({title:t('chat.form.reset'),message:tr('discard'),okLabel:t('chat.form.reset')})) return;
          if (state!==open) return;
          if (a==='reset') return clear();
          drafts.delete(state.key);
          back();return start(state.card,'shots');
        }
        case 'copy-brief': {
          const s=b.shots[i];
          const name=pad(i)+' · '+(s.purpose||s.id)+' · '+time(i);
          const rows=[name,...shotFields.filter(k=>s[k]).map(k=>label(k)+' · '+s[k])];
          if (!s.prompt_override && s.prompt) rows.push(tr('prompts')+' · '+s.prompt);
          await navigator.clipboard.writeText(rows.join('\n'));
          uiToast(t('chat.copy_done'),{variant:'info'});return;
        }
        case 'copy': case 'copy-one': {
          const s=b.shots[a==='copy-one'?i:position];
          const value=a==='copy'?open.handoff:el.parentElement.querySelector('[data-key=prompt_override]')?.value || s.prompt || s.action;
          await navigator.clipboard.writeText(value);
          uiToast(t('chat.copy_done'),{variant:'info'});
          return;
        }
        case 'export': {
          if (!patch() || open.stale) return warn('board.stale');
          const {cid,dir}=open.target;
          const result=await global.orkas.invoke('videoCanvas.saveBoard',{cid,dir,video:open.card.id,
            revision:open.board.revision,patch:JSON.stringify(patch()),format:el.dataset.format});
          if (!result?.ok && !result?.cancelled) warn('error.failed');
          return;
        }
        case 'download': return downloadDocument(el.dataset.file);
        case 'original':return host.preview(open.documents['storyboard.html']);
        case 'chat':return host.chat(open.card);
        case 'primary': {
          if (open.version===el.dataset.id) return;
          if (!await selectCut(open,el.dataset.id) || mode!=='compare') return;
          compare=null;position=0;local={};return paint();
        }
        case 'compare': compare=compare?null:true;return paint();
        case 'vers': compare=el.dataset.id;return paint();
        case 'restore':restore=el.dataset.id;return switchTo('review');
        case 'seek': return seek(i);
      }
    }
    function bind() {
      const root=world();
      if (!root) return;
      root.addEventListener('click',e=>{
        const el=e.target.closest('button[data-b]');
        const card=el ? null : e.target.closest('.vc-review.is-frame');
        if (el) click(el).catch(()=>warn('error.failed'));
        else if (card && open) selectFrame(Number(card.dataset.n));
      });
      root.addEventListener('input',e=>{
        if (!e.target.closest('.vc-review')) return;
        if (mode==='edit' && e.target.dataset.num==='frames') syncShotLength(e.target);
        if (local && e.target.closest('fieldset') && e.target.type!=='file') markEdited();
        if (e.target.type==='color') { local.colors=true; grade(); }
      });
      root.addEventListener('change',e=>{
        if (e.target.matches('.vc-file')) reference(e.target).catch(()=>warn());
      });
      root.addEventListener('keydown',e=>{
        if (!open || !e.target.closest('.vc-review')) return;
        if (e.key==='Escape'&&!e.isComposing&&e.keyCode!==229&&!e.target.closest('input,textarea')) {
          e.preventDefault();e.stopPropagation();
          if (mode==='shots') back();
          else if (editing()) panel().querySelector('[data-b=save]')?.focus({preventScroll:true});
          else switchTo('shots');
        }
      });
    }
    // A click in the world and a click on the filmstrip should cue the same
    // delivered frame. Local timing edits and historical cuts have other clocks.
    const startTime=(b,i)=>b.shots.slice(0,i).reduce((n,s)=>n+s.frames,0)/b.fps;
    function pickShot(card,i) {
      const key=keyOf(card), b=card.board;
      const state=drafts.get(key);
      if (state && state.board.revision!==b.revision) return;
      picks.set(key,i);
      if (state?.stale) return;
      if (host.cut) return host.cut.seek((state?.draft || b).shots[i].id);
      const version=boundVersion(card);
      if (!version || host.version(card)?.id!==version) return;
      host.cue(startTime(b,i));
    }
    function seek(i) {
      const a=panel().querySelector('video');
      a.currentTime=startTime(open.mapping,i);
      if (open.mapping===open.board) pickShot(open.card,draftIndex(i));
      tick(i);
    }
    function selectFrame(i, reveal=false) {
      if (open.pending || open.board.revision!==open.card.board.revision || !open.draft.shots[i]) return;
      if (mode==='style') return previewStyle(i);
      if (mode==='compare' && !open.stale && open.mapping===open.board) {
        return seek(open.cut ? open.board.shots.indexOf(original(open,i)) : i);
      }
      if (mode==='edit' && position===i) return pickShot(open.card,i);
      if (mode==='edit' && !retainForm()) return;
      pickShot(open.card,i);
      story.active=story.frames[i];
      if (mode!=='compare') position=i;
      if (['edit','preview','sources'].includes(mode)) {
        subject=null;
        return switchTo(mode);
      }
      if (mode==='shots' && reveal) return paint();
      host.render();
    }
    // Edits the user has not saved wait here, by task, until its film is shown again.
    const parked=new Map();
    const unsavedForm=state=>state===open && editing() ? {mode,position,doc,subject,local,values:captureFields()} : null;
    function park(state) {
      const form=unsavedForm(state), changes=makePatch(state), {cid}=state.target;
      if (!form && (!changes || same(changes,state.sentPatch))) return;
      if (!parked.has(cid)) parked.set(cid,new Map());
      parked.get(cid).set(state.key,{state,form});
    }
    function unpark() {
      const cid=host.target().cid;
      const card=host.shown?.(), kept=parked.get(cid);
      const saved=card?.board && kept?.get(keyOf(card));
      if (!saved || (open && saved.form)) return;
      kept.delete(saved.state.key);
      if (!kept.size) parked.delete(cid);
      resume(card,saved);
    }
    /** Another task is shown. */
    function forget() {
      for (const state of drafts.values()) park(state);
      reset();
    }
    /** A task was deleted, and what waited in its storyboards with it. */
    function discard(cid) {
      if (host.target().cid===cid) reset();
      parked.delete(cid);
    }
    function reset() {
      stopSamples(); previews.clear(); samples.clear();
      ++token; ++serial;
      story=null;
      open=null; sourceProduction=null; lastFocus=null; local=null;
      drafts.clear(); picks.clear(); sources.clear();
    }
    function resume(card,{state,form}) {
      if (state.key!==keyOf(card) || state.target.cid!==host.target().cid) return false;
      state.card=card;
      state.target=host.target();
      state.stale=staleBoard(state);
      drafts.set(state.key,state);
      if (!form) return false;
      open=state;
      ({mode,position,doc,subject,local}=form);
      paint(false);
      restoreFields(form.values);
      return true;
    }
    // Keep raw form values too: an incomplete edit may not yet be a valid patch.
    const fieldSelector='[data-form] textarea, [data-form] input:not([type=file]), [data-form] button[aria-pressed]';
    function captureFields() {
      const root=panel();
      if (!root) return;
      const fields=Array.from(root.querySelectorAll(fieldSelector),el=>({
        pressed:el.getAttribute('aria-pressed'),value:el.value,checked:el.checked,
      }));
      return {fields,scroll:root.querySelector('.vc-scroll').scrollTop};
    }
    function restoreFields(saved) {
      const root=panel();
      if (!saved || !root) return;
      root.querySelectorAll(fieldSelector).forEach((el,i)=>{
        const field=saved.fields[i];
        if (!field) return;
        if (el.matches('button')) el.setAttribute('aria-pressed',field.pressed);
        else {el.value=field.value;el.checked=field.checked;}
      });
      if (mode==='style') grade();
      root.querySelector('.vc-scroll').scrollTop=saved.scroll;
    }
    // A second view can edit a detached copy without driving the full canvas
    // through synthetic clicks. Discard stale writes on project or revision changes.
    function editDraft(card) {
      if (open?.key!==keyOf(card) || !ready() || !retainForm()) return;
      if (editing()) switchTo('shots');
      const state=open, tick=open.tick;
      const active=()=>state===open && state.tick===tick && !editing() && ready() && host.active(state.target);
      return {
        draft:structuredClone(state.draft), index:current(card), active, icon,
        moveShot(id,dest) {
          if (!active() || !state.cut) return false;
          const from=state.draft.shots.findIndex(s=>s.id===id);
          if (!state.cut.moveShot(state.draft,from,dest)) return false;
          position=dest;
          changed();
          paint(false);
          return true;
        },
        thumbnail(shot) {
          const ref=picOf(shot);
          return ref?.kind==='image' && ref.media_path ? host.media(ref.media_path) : '';
        },
        commit(next,index,version) {
          if (!active() || !next.shots[index] || next.revision!==state.board.revision) return false;
          // Only a saved full cut may restore shot order or change other board settings.
          const source=version==null ? state.draft : state.cut?.history.find(v=>v.version===version)?.draft;
          if (!source || source.revision!==next.revision || next.shots.length!==source.shots.length ||
              next.shots.some((shot,i)=>shot.id!==source.shots[i].id)) return false;
          const updated=structuredClone(source);
          const copy=(to,from,keys)=>{
            for (const key of keys) if (Object.hasOwn(from,key)) to[key]=from[key];
          };
          copy(updated.creative,next.creative,['art','music','story','notes']);
          updated.shots.forEach((shot,i)=>copy(shot,next.shots[i],['screen','line','frames','voice','camera','feedback','action']));
          if (!same(state.draft,updated)) {
            state.draft=updated;
            changed();
          }
          position=index;
          mode='shots'; local={}; restore=null;
          paint(false);
          return true;
        },
      };
    }
    return { bind,reconcile,forget,discard,renderCards,observeSamples,published,
      /** What the storyboard shows, or null while it is closed. */
      story:()=>story || null,
      /** Open a storyboard on one of its tools, at a shot of it when one is named. */
      open(card,next,focus,shot) {
        const i=card.board.shots.findIndex(s=>s.id===shot);
        if (i>=0) picks.set(keyOf(card),i);
        return start(card,next,focus);
      },
      close:back,
      /** A change file taken out of the message being written can be put in again. */
      attachmentsChanged(cid) { if (open?.staged && open.target.cid===cid) syncState(); },
      checkpoint(card) {
        const state=drafts.get(keyOf(card));
        return state && {state,form:unsavedForm(state)};
      },
      resume,
      syncCut(card) {
        const state=drafts.get(keyOf(card));
        state?.cut?.sync(state.draft, state===open && editing());
      },
      show:async card=>{
        if (open?.key===keyOf(card)) {
          host.present(story.detail || story.active,true);
          return true;
        }
        if (open && editing()) return false;
        await start(card,'shots');
        return open?.key===keyOf(card);
      },
      pause:()=>{ stopSamples(); ++token;panel()?.querySelectorAll('video').forEach(v=>v.pause()); },
      locale:()=>{
        if (!open || !panel()) return;
        const saved=captureFields();
        paint(false);
        restoreFields(saved);
      },
      dirty(card) {
        const state=drafts.get(keyOf(card));
        return !!state && (state.packaging || (state===open && editing()) || !!makePatch(state));
      },
      /** Its edits are in the chat as they are now, and wait only to be sent. */
      staged(card) {
        const state=drafts.get(keyOf(card));
        return !!state && !state.packaging && !(state===open && editing()) && inChat(state);
      },
    };
  };
})(window);
