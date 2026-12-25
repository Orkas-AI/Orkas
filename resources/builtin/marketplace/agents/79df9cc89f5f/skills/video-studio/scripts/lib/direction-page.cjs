'use strict';

// Runs in a standalone file with no application bridge or network access.
function interact(archives, handoff, prompt, html, sketch, clock, strategy, reviewPlayer, applyStyle, styleEditor) {
  const $ = selector => document.querySelector(selector);
  const { board: original, review, images, comparison } = JSON.parse($('#snapshot').textContent);
  const saved = $('#draft').textContent;
  const playback = JSON.parse($('#playback').textContent || 'null');
  const takes = JSON.parse($('#local-takes')?.textContent || '[]');
  $('#local-takes')?.remove();
  if (comparison) takes.push(comparison);
  $('#playback').textContent = '';
  $('#draft').textContent = '';
  const template = '<!doctype html>' + document.documentElement.outerHTML;
  const { zip, spreadsheet, previews } = archives();
  const pictures = new Map(images);
  const t = (en, zh) => original.language.split('-')[0] === 'zh' ? zh : en;
  const num = n => String(n).padStart(2, '0');
  const byId = (rows, id) => rows.find(row => row.id === id);
  const fields = ['purpose', 'scene', 'action', 'camera', 'start', 'end', 'line', 'screen', 'sound', 'bridge', 'prompt_override',
    'feedback', 'voice', 'cue_in', 'cue_out', 'join', 'need', 'carry', 'accept'];
  const fixed = new Set(original.shots.filter(s => s.locked).flatMap(s => s.subjects));
  const hasLocks = original.shots.some(s => s.locked);
  const board = structuredClone(original);
  board.creative ||= {};
  let chapter = original.delivery ? -1 : 3, info, dirty = false;
  let pendingStyle;
  function setStyle(style) {
    const count = applyStyle(board, original, style);
    pendingStyle = count && board.shots.some((s, i) => JSON.stringify(s.style) !== JSON.stringify(original.shots[i].style))
      ? style : undefined;
  }
  if (saved) {
    const patch = JSON.parse(saved);
    if (patch.base !== original.revision) throw new Error('Draft revision mismatch');
    for (const { tuning, ...row } of patch.changes) {
      const s = Object.assign(byId(board.shots, row.id), row);
      if (tuning) Object.assign(s.scene3d, tuning);
    }
    for (const row of patch.timings || []) Object.assign(byId(board.shots, row.id), row);
    for (const row of patch.descriptions || []) byId(board.subjects, row.id).look = row.look;
    Object.assign(board.creative, patch.creative);
    if (patch.title !== undefined) board.title = patch.title;
    if (patch.look) board.look = patch.look;
    if (patch.style !== undefined) setStyle(patch.style);
  }
  function changes() {
    const patch = { op: 'revise', base: original.revision, changes: [] };
    const diff = (keys, a, b) => Object.fromEntries(keys.filter(k => (a[k] ?? '') !== (b?.[k] ?? '')).map(k => [k, a[k]]));
    const creative = diff(Object.keys(board.creative), board.creative, original.creative);
    if (Object.keys(creative).length) patch.creative = creative;
    if (original.look !== board.look) patch.look = board.look;
    if (pendingStyle !== undefined) patch.style = pendingStyle;
    if (original.title !== board.title) patch.title = board.title;
    const descriptions = board.subjects.filter((s, i) => s.look !== original.subjects[i].look);
    if (descriptions.length) patch.descriptions = descriptions.map(({ id, look }) => ({ id, look }));
    const timings = [];
    board.shots.forEach((s, i) => {
      const before = original.shots[i];
      const timing = diff(['frames','transition_frames'], s, before);
      if (Object.keys(timing).length) timings.push({ id: s.id, ...timing });
      const edit = diff(fields, s, before);
      if (s.scene3d) {
        const tuning = diff(['engine','preferred','light','roughness','metal','samples','fov','distance','pitch','orbit','spin'],
          s.scene3d, before.scene3d);
        if (Object.keys(tuning).length) edit.tuning = tuning;
      }
      for (const flag of ['locked', 'redo']) if (!!s[flag] !== !!before[flag]) edit[flag] = !!s[flag];
      if (Object.keys(edit).length) patch.changes.push({ id: s.id, ...edit });
    });
    if (timings.length) patch.timings = timings;
    return patch.changes.length || patch.look || patch.creative || patch.descriptions || patch.timings || patch.title !== undefined
      || patch.style !== undefined ? patch : null;
  }

  // Viewer and editor render the same shot. Editing is opt-in on the board,
  // while text documents use fields that read as part of the typeset page.
  const paths = {
    pen: 'M15 5l4 4M4 20l4-1L21 6l-4-4L4 15z',
    print: 'M6 8V3h12v5M6 17H3V8h18v9h-3M6 14h12v7H6zM17 11h1',
    save: 'M4 3h13l4 4v14H3V3zM8 3v6h8V3M7 21v-8h10v8',
    download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
    copy: 'M8 8h12v13H8zM16 5V3H4v13h1',
    view: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
    camera: 'M2 6h13v12H2zM15 10l7-4v12l-7-4',
    audio: 'M3 10v4m4-8v12m5-16v20m5-15v10m4-7v4',
    menu: 'M3 5h18M3 12h18M3 19h18',
    panel: 'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM9 3v18m7-12-3 3 3 3',
    movie: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM10 8l6 4-6 4z',
    brief: 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h3',
    story: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
    art: 'M3 4h18v16H3zM3 16l5-5 4 4 3-3 6 6M16 7a1.5 1.5 0 1 0 .01 0',
    sheet: 'M3 4h18v16H3zM3 9h18M3 14h18M9 9v11',
    assets: 'M3 5h7l2 3h9v12H3ZM3 11h18',
    trim: 'M8 8 20 20M8 16 20 4M5 3a3 3 0 1 0 .01 6A3 3 0 1 0 5 3M5 15a3 3 0 1 0 .01 6A3 3 0 1 0 5 15',
    check: 'M12 2a10 10 0 1 0 .01 0M7.5 12l3 3 6-6',
    grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    clock: 'M12 3a9 9 0 1 0 .01 0M12 7v5l3 2',
    ratio: 'M2 5h20v14H2zM6 12V9h4m4 6h4v-3',
    right: 'M5 12h14m-6-6 6 6-6 6',
    prev: 'M15 5l-7 7 7 7',
    next: 'M9 5l7 7-7 7',
    close: 'M5 5l14 14M19 5 5 19',
    lock: 'M5 11h14v10H5zM8 11V7a4 4 0 1 1 8 0v4M12 15v2',
    caption: 'M2 5h20v14H2zM6 11h4m4 0h4M6 15h12',
    redo: 'M3 4v6h6M3 10a9 9 0 1 1 1 7',
  };
  const icon = name => `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
  const btn = (action, name, cls = '', value = '', glyph = '') =>
    `<button type="button" class="${cls}" data-do="${action}" data-at="${value}" title="${html(name)}">
      ${glyph ? icon(glyph) : ''}<span>${html(name)}</span></button>`;
  const brand = `<div class="brand"><svg viewBox="0 0 34 30" width="32" height="28" aria-hidden="true">
    <path fill="currentColor" d="M0 15 9 0h7L7 15l9 15H9zM11 15 20 0h5l9 15-9 15h-5z"/>
    <path d="M22 10v10l7-5z" fill="var(--paper)"/></svg>Orkas <span>VideoStudio</span></div>`;
  const order = [3,0,1,2,4,5,6,7,8,9];
  if (original.delivery) order.unshift(-1);
  const sec = frames => Number((frames / board.fps).toFixed(3));
  const duration = () => sec(review.frames) + t(' s', ' 秒');
  const timing = i => `${sec(review.shots[i].start)} – ${sec(review.shots[i].end)} s`;
  const selected = () => byId(board.looks, board.look);
  const activeLook = () => styles.available().find(s => s.style?.palette)?.style || selected();
  const colors = look => `<span class="colors">${look.palette.map(hex => `<i style="background:${html(hex)}"></i>`).join('')}</span>`;
  const title = () => `<div class="intro"><div class="name">
    <h1><span>${html(board.title)}</span>${btn('rename',t('Rename','改名'),'square ghost','','pen')}</h1>
    <div class="meta"><span>${icon('clock')}<span class="duration">${duration()}</span></span>
    <span>${icon('ratio')}${board.aspect}</span><span>${board.fps} fps</span>
    <span>${board.shots.length} ${t('shots','个镜头')}</span>
    ${board.production ? '<span>' + ({ off: t('Video generation off','视频生成已关闭'), auto: t('Automatic','自动选用素材'),
      hybrid: t('Hybrid','混合制作') })[board.production.video] + (board.production.limit === undefined ? '' :
      ' · ' + board.production.limit + t(' credits max',' 积分上限')) + '</span>' : ''}
    <span id="state">${html(info.status)}</span></div></div>
    <button type="button" data-do="nav" data-at="2" class="tone" title="${info.titles[2]}">${colors(activeLook())}
      <span>${html(activeLook().name || activeLook().id)}</span>${icon('next')}</button></div>
    <div id="rename" hidden>${field(t('Project title','项目名称'),'title',board.title)}</div>`;
  function field(label, name, value, index = '', frozen = false, hint = '') {
    return `<label class="field field-${name}"><span>${html(label)}</span><textarea rows="1" maxlength="1600" name="${name}"
      data-index="${index}" placeholder="${html(hint || t('Add notes…', '点击填写…'))}" ${frozen ? 'readonly' : ''}>
${html(value)}</textarea><span class="print">${html(value || hint || '—')}</span></label>`;
  }
  const group = (...keys) => `<div class="grid">${keys.map(key => field(info.fields[key], key, board.creative[key])).join('')}</div>`;
  const still = (key, caption) => `<img data-img="${html(key)}" alt="${html(caption)}" loading="lazy">`;
  function frame(s) {
    const choice = byId(takes,s.id);
    const frames = choice && (choice[s.scene3d?.preferred] || choice[choice.active] || choice.blender || choice.three);
    if (frames) return { content: `<img alt="${html(s.action)}" src="${html(frames[1] || frames[0])}">`,
      label: t('Rendered frame','实渲画面'), rendered: true };
    if (s.framing) return { content: still(s.framing.asset, s.action),
      label: t('Framing preview','构图预渲染') + ' · F' + s.framing.frame, rendered: true };
    return s.still ? { content: still(s.still, s.action), label: t('Reference still','参考图') }
      : { content: sketch(board, s), label: t('Framing sketch','构图示意'), sketch: true };
  }
  const styles = styleEditor({ board, original, t, num, html, icon, colors, frame, hydrate, apply: style => {
    setStyle(style);
    dirty = true;
    draw();
    $('[data-do="style"]')?.focus({ preventScroll: true });
  } });
  const figure = s => {
    const source = frame(s);
    if (s.style?.palette && (!source.rendered || s.style === pendingStyle)) {
      const caption = source.sketch ? source.label : t('Colour preview', '配色预览');
      return styles.grade(source.content, s.style, caption + ' · ' + s.style.name);
    }
    return `<figure>${source.content}<figcaption>${source.label}</figcaption></figure>`;
  };
  function picture(i) {
    return `<button type="button" class="picture" data-do="view" data-at="${i}" aria-label="${t('Enlarge shot ','放大镜头 ')}${num(i+1)}">
      ${figure(board.shots[i])}<span class="expand">${icon('view')}</span></button>`;
  }
  const nameOf = i => board.shots[i].purpose || board.shots[i].id;
  function shotName(i) {
    const name = nameOf(i), ordinal = num(i+1);
    // A supplied full-width numbered title already carries the sheet number.
    const label = name.startsWith(ordinal + '　') ? name.slice(ordinal.length+1) : name;
    return `<h3><span>${ordinal}</span>${html(label)}</h3>`;
  }
  const marks = s => (s.locked ? `<span class="mark">${icon('lock')}${t('Locked','已锁定')}</span>` : '') +
    (s.redo ? `<span class="mark">${icon('redo')}${t('Redo','待重做')}</span>` : '');
  const head = i => `<div class="shotbar">${shotName(i)}${marks(board.shots[i])}<time>${timing(i)}</time></div>`;
  const voice = s => s.dialogue ? t('Dialogue','对白') : t('Voiceover','旁白');
  const fact = (glyph, label, value) => value ? `<div class="fact${glyph === 'caption' ? ' caption' : ''}">${icon(glyph)}<span>${html(label)}</span><p>${html(value)}</p></div>` : '';
  const copyShot = i => btn('copy-shot',t('Copy shot brief', '复制单镜任务书'),'square ghost',i,'copy');
  function panel(s, i) {
    return `<article class="panel" data-shot="${s.id}">${picture(i)}
      <div class="description">${head(i)}<p class="action">${html(s.action)}</p>
      ${info.cards[i].route ? '<p class="route">' + html(info.cards[i].route) + '</p>' : ''}
      <div class="notes">${fact('camera',t('Camera','运镜'),s.camera)}${fact('audio',t('Audio','声音'),s.sound)}
      ${fact('pen',t('Acceptance','验收要求'),s.accept)}
      ${fact('pen',t('Revision request','修改要求'),s.feedback)}
      ${fact('audio',t('Voice direction','声音与语气'),s.voice)}
      ${fact('caption',voice(s),s.line)}${fact('caption',t('Title','字幕'),s.screen)}</div></div>
      <div class="panel-foot"><span class="meter">${sec(s.frames)} s <i></i> ${s.frames} ${t('frames','帧')}</span>
      ${copyShot(i)}${btn('edit',t('Edit shot','编辑分镜'),'ghost',i,'pen')}</div></article>`;
  }
  function art() {
    const overrides = board.shots.filter(s => s.style);
    return (overrides.length ? `<div class="style-summary">${overrides.map(s =>
      `<p>${html(s.id)} · ${s.style.palette ? html(s.style.name) + ' ' + colors(s.style) : ''} ${html(s.style.brief)}</p>`).join('')}</div>
      <b>${t('Base look','基础风格')}</b>` : '') +
      `<div class="looks">${board.looks.map(row => `<label><input type="radio" name="look" value="${row.id}"
      ${row.id === board.look ? 'checked' : ''} ${hasLocks ? 'disabled' : ''}>
      ${row.still ? still(row.still, row.id) : ''}<span><b>${html(row.name || row.id)}</b> · ${html(row.light)}
      ${colors(row)}<small>${row.palette.join('　　 ')}</small></span></label>`).join('')}</div>
      ${group('art')}<div class="grid">${board.subjects.map((s, i) => field(s.id + ' · ' +
        ({ character: t('Character','角色'), product: t('Product','产品'), place: t('Location','场景') })[s.kind],
        'description', s.look, i, fixed.has(s.id))).join('')}</div>`;
  }
  const shotFields = i => {
    const s = board.shots[i];
    const a = info.cards[i];
    const frozen = s.locked || original.shots[i].locked;
    const labels = { ...info.labels, scene: t('Scene text', '场景描写'), prompt_override: t('Custom prompt', '自定义提示词') };
    const inputs = (...keys) => keys.map(key => field(labels[key], key, s[key], i, frozen,
      key === 'scene' ? s.action : key === 'prompt_override' ? t('Leave empty to use the automatic prompt.', '留空使用自动提示词。') : '')).join('');
    let content;
    if (chapter === 1) content = `${inputs('scene')}<div class="lines">${inputs('line','screen')}</div>`;
    if (chapter === 5) content = `<div class="grid">${inputs('line','sound')}
      ${s.voice !== undefined ? field(t('Voice direction','声音与语气'),'voice',s.voice,i,frozen) : ''}
      ${s.cue_in !== undefined || s.cue_out !== undefined ? `<p class="mono">${t('Caption and voice','字幕与配音')} ·
        ${sec(review.shots[i].start+(s.cue_in??0))} – ${sec(review.shots[i].start+(s.cue_out??s.frames))} s</p>` : ''}</div>`;
    if (chapter === 6) content = `<div class="treatment">${picture(i)}<div><small>${html(a.binding)}</small>
      <p class="words">${html(a.words)}</p>${inputs('prompt_override')}
      ${btn('copy-prompt', t('Copy prompt', '复制提示词'), '', i,'copy')} ${copyShot(i)}</div></div>`;
    if (chapter === 8) content = `<div class="transition">${i ? picture(i-1)+icon('right') : ''}${picture(i)}
      <div><b>${html(a.range)}</b><p class="mono">${html(a.timing)}</p></div></div>
      ${i ? `<p class="mono">${html(a.join)}</p>${inputs('bridge')}` : ''}
      <div class="grid">${inputs('start','end')}</div>${a.evidence.map(value => `<p class="mono">${html(value)}</p>`).join('')}
      ${a.warning ? `<p class="flag">${html(a.warning)}</p>` : ''}`;
    return `<article data-shot="${s.id}">${head(i)}${content}</article>`;
  };
  // Only the selected shot gets an editor. Keep the other shots visible as
  // read-only panels and avoid a long grid of live form controls.
  function sceneControls(s, i, frozen) {
    const scene = s.scene3d;
    if (!scene) return '';
    const { engine, carry } = strategy(board, s);
    const linked = carry === 'motion' && board.shots[i-1]?.scene3d;
    const choices = (k, title, entries) => `<div><strong>${title}</strong><div class="rig-options">${Object.entries(entries).map(([v, label]) =>
      `<label><input type="radio" name="rig-${i}-${k}" data-knob="${k}" value="${v}"
        ${(scene[k] || 'auto') === v ? 'checked' : ''}>${label}</label>`).join('')}</div></div>`;
    const slider = (k, title, fallback, min, max, step = 1) => {
      const val = scene[k] ?? fallback;
      const shown = scene[k] == null && ['metal','roughness'].includes(k) ? t('Original','原材质') : val;
      return `<label><span>${title} <output>${shown}</output></span>
        <input type="range" data-knob="${k}" value="${val}" min="${min}" max="${Math.max(val, max)}" step="${step}"></label>`;
    };
    const auto = t('Auto','自动');
    return `<fieldset class="rig" data-index="${i}" ${frozen ? 'disabled' : ''}>
      <legend>3D · ${html(scene.model || scene.primitive)}</legend>
      ${choices('engine',t('Renderer','渲染方式'),{ auto,three:'Three.js',hybrid:t('Preview + refine','预览后精渲'),blender:'Blender' })}
      ${engine !== 'hybrid' ? '' : choices('preferred',t('Use in edit','剪辑使用'),{ auto,three:t('Preview','预览版'),blender:t('Refined','精渲版') })}
      ${linked ? `<small>${t('Motion and camera follow the previous shot.','运镜和动作沿用上一镜。')}</small>`
        : (scene.camera === 'asset' ? `<small>${t('Embedded camera','沿用模型内置相机')}</small>`
          : slider('fov',t('Field of view (°)','视角 (°)'),35,5,130) + slider('distance',t('Distance (m)','相机距离 (m)'),5,0.1,24,0.1)
          + slider('pitch',t('Elevation (°)','仰角 (°)'),8,-85,85) + slider('orbit',t('Orbit (°/s)','环绕 (°/秒)'),0,-720,720))
          + slider('spin',t('Spin (°/s)','自转 (°/秒)'),0,-1440,1440)}
      ${slider('light',t('Light','灯光强度'),1,0,8,0.05)}
      ${slider('roughness',t('Roughness','粗糙度'),0.32,0,1,0.01)}
      ${slider('metal',t('Metalness','金属度'),0,0,1,0.01)}
      ${btn('material',t('Restore source materials','恢复原材质'),'ghost',i)}
      ${engine === 'three' ? '' : slider('samples',t('Cycles samples','精渲采样数'),16,1,256)}
      <small>${t('Apply the change request to update the render.','回传修改单后更新画面。')}</small></fieldset>`;
  }
  let sample = 1;
  function compareTakes(comparison = takes[0]) {
    if (!comparison) return '';
    const i = board.shots.findIndex(s => s.id === comparison.id);
    const s = board.shots[i];
    const names = { three: t('Three.js preview','Three.js 预览'), blender: t('Blender render','Blender 精渲') };
    const engines = Object.keys(names).filter(key => comparison[key]);
    const count = comparison[engines[0]].length;
    const marks = [...new Set([0, Math.floor(original.shots[i].frames/2), original.shots[i].frames-1])];
    sample = Math.min(sample, count - 1);
    return `<div class="takes" data-index="${i}"><div class="take-head"><strong>${num(i+1)} · ${t('Rendered frames','实渲对比')}</strong>
      ${marks.slice(0,count).map((frame, k) => btn('sample', t('Frame ','第 ') + (frame+1) + t('',' 帧'),sample === k ? 'primary' : 'ghost',k)).join('')}
      ${chapter === -1 ? '' : btn('edit',t('Adjust 3D','调整 3D'),'',i,'pen')}</div>
      <div class="take-grid">${engines.map(key => `<div><img src="${html(comparison[key][sample])}" alt="${names[key]}">
        <div class="take-head"><strong>${names[key]}${comparison.active === key ? t(' · In cut',' · 成片使用') : ''}</strong>${engines.length > 1 && !s.locked && !original.shots[i].locked && strategy(board,s).engine === 'hybrid'
          ? btn('choose-take',s.scene3d.preferred === key ? t('Selected','已选') : t('Use this take','选用此版'),
            s.scene3d.preferred === key ? 'primary' : '',key) : ''}</div></div>`).join('')}</div></div>`;
  }
  function productionEditor(s, i, frozen) {
    if (!board.production) return '';
    const pick = (key, label, choices, fallback) => `<label>${label}<select name="${key}" data-index="${i}" ${frozen ? 'disabled' : ''}>
      ${Object.entries(choices).map(([value, name]) => `<option value="${value}" ${(s[key] || fallback) === value ? 'selected' : ''}>${name}</option>`).join('')}</select></label>`;
    const method = s.scene3d ? sceneControls(s,i,frozen)
      : s.source ? html(s.source) + ' · ' + t('Reuse footage','复用素材') : pick('need', t('Production method','制作方式'), {
      still: t('Still or layout','静态图或版式'), graphics: t('Code animation','代码动画'),
      motion: board.production.video === 'off' ? t('Motion with local assets','用本地素材表现运动') : t('New motion','生成新动作'),
      edit: t('Use existing footage','使用已有视频'),
    }, 'still');
    const carry = i && ['match','action','occlusion'].includes(s.join) ? pick('carry', t('Continuity','镜头衔接'), {
      auto: t('Follow transition','按转场自动判断'), first_frame: t('Use tail as first frame','用上镜尾帧起镜'),
      reference: t('Reference only','仅作画面参考'), motion: t('Continue motion','只延续运动'), none: t('Independent shot','独立起镜'),
    }, 'auto') : '';
    return `<div class="production">${method}${carry}${field(t('Acceptance','验收要求'),'accept',s.accept,i,frozen)}</div>`;
  }
  function editor(i) {
    const s = board.shots[i], frozen = original.shots[i].locked || s.locked;
    const flags = ['locked','redo'].map((key,j) =>
      `<label><input type="checkbox" name="${key}" data-index="${i}" ${s[key] ? 'checked' : ''}
      ${(j ? frozen : s.redo) ? 'disabled' : ''}>${j ? t('Request redo','申请重做') : t('Lock shot','锁定镜头')}</label>`).join('');
    const notes = info.findings.filter(f => f.id === s.id).map(f => `<p class="flag">${html(f.message)}</p>`).join('');
    return `<div class="editor"><div>${figure(s)}<p class="mono">${html(info.cards[i].timing)}</p>
      <div class="flags">${flags}</div>${original.shots[i].locked ? `<p>${t('Return an unlock separately before editing.', '请先单独导出解锁请求，回传后再编辑。')}</p>` : ''}
      ${productionEditor(s, i, frozen)}${notes}</div><div class="fields">${['purpose','action','camera','start','end','line','screen','sound',...(i ? ['bridge'] : [])]
        .map(key => field(info.labels[key],key,s[key],i,frozen)).join('')}</div></div>`;
  }
  function openShot(action, i) {
    const modal = $('dialog');
    const edit = action === 'edit';
    modal.className = edit ? 'editing' : 'viewer';
    modal.dataset.index = i;
    modal.innerHTML = `<div class="dialog-head">${shotName(i)}
      ${btn('close',t('Close','关闭'),'ghost square','','close')}</div>
      ${edit ? editor(i) : figure(board.shots[i])}
      <div class="dialog-actions">${edit ? btn('copy-shot',t('Copy shot brief','复制单镜任务书'),'ghost',i,'copy') + '<span class="notice" role="status"></span>' :
        `${btn('view',t('Previous shot','上一镜'),'square ghost',(i+board.shots.length-1)%board.shots.length,'prev')}
        <time>${num(i+1)} / ${num(board.shots.length)}</time>
        ${btn('view',t('Next shot','下一镜'),'square ghost',(i+1)%board.shots.length,'next')}`}
        ${btn(edit ? 'done' : 'edit',edit ? t('Done','完成') : t('Edit shot','编辑分镜'),'primary',i)}</div>`;
    hydrate(modal);
    if (!modal.open) modal.showModal();
    modal.querySelector('[data-do="close"]').focus({preventScroll:true});
  }
  function schedule() {
    let frame = 0;
    board.shots.forEach((s, i) => {
      const plan = review.shots[i];
      const { window, inspect_frames, ...timing } = clock(s, board.shots[i-1], frame, board.fps, board.automatic);
      Object.assign(plan, timing);
      if (plan.join) Object.assign(plan.join, { window, inspect_frames, via: s.join, cue: s.bridge });
      frame = plan.end;
    });
    review.frames = frame;
  }
  const lastLock = original.shots.findLastIndex(s => s.locked);
  function numberCell(i, name, value, readonly) {
    const label = name === 'frames' ? t('Frames','帧数') : t('Transition frames','转场帧数');
    return `<td><input type="number" name="${name}" aria-label="${board.shots[i].id} · ${label}" data-index="${i}"
      value="${value}" min="${name === 'frames' ? 1 : 0}" step="1" required ${readonly || board.shots[i].locked ? 'readonly' : ''}>
      <span class="print">${value}</span></td>`;
  }
  function body() {
    switch (chapter) {
      case 0: return `<div class="brief"><div>${picture(board.shots.length-1)}</div>
        <div>${group('concept','story','goal','audience')}</div></div>`;
      case 1: return `<div class="script"><h2>${html(board.title)}</h2>${group('story')}
        ${board.shots.map((_,i) => shotFields(i)).join('')}</div>`;
      case 3: return `${comparison ? compareTakes() : ''}<div class="gallery count-${board.shots.length}">${board.shots.map(panel).join('')}</div>`;
      case 2: return art();
      case 4: return `<p>${t('Out frames are exclusive. Changing a planned length moves later cuts. Blends fit inside both shots.', '帧区间不含结束帧。修改帧数会移动后续切点，转场不得长于相邻任一镜头。')}</p>
        <div class="table"><table><thead><tr>${[t('Shot','镜号'),t('Frames','帧区间'),t('Length','帧数'),t('Blend','转场帧'),t('Zoom','缩放'),info.labels.camera].map(k => '<th>'+k+'</th>').join('')}</tr></thead><tbody>
        ${review.shots.map((r,i) => `<tr><td>${r.id}</td><td data-range>[${r.start}, ${r.end})</td>
        ${numberCell(i,'frames',r.frames,i <= lastLock)}
        ${numberCell(i,'transition_frames',r.transition_frames,!i || original.shots[i].locked || original.shots[i-1]?.locked)}
        <td>${r.zoom.join(' → ')}</td><td>${field(info.labels.camera, 'camera', board.shots[i].camera, i, original.shots[i].locked || board.shots[i].locked)}</td></tr>`).join('')}</tbody></table></div>`;
      case 8: return group('edit') + `<div class="cuts">${board.shots.map((_, i) => shotFields(i)).join('')}</div>`;
      case 7: return group('materials') + `<p>${t('Only shared previews are included. Identity sources stay local.', '只打包已选预览图。身份参考原图保留在工程内。')}</p>
        <div class="assets">${board.previews.map(([key, file]) => `<div>${still(key,key)}<b>${key}　·　${file}</b>
        <p>${board.shots.filter(s => s.still === key || s.framing?.asset === key).map(s => s.id).join(' · ')}</p></div>`).join('')}</div>
        ${board.subjects.map(s => `<p>${s.id} · ${html(s.look)} → ${html(s.asset || '—')}</p>`).join('')}`;
      case 9: return group('notes') + info.result.map(r => `<p>${html(r)}</p>`).join('') +
        board.shots.filter(s => s.redo).map(s => `<p>${s.id} · ${t('Redo pending', '待重做')}</p>`).join('') +
        `<p>${info.reviewNote}</p>` + (info.findings.map(f => `<p class="flag">${html(f.message)}</p>`).join('') ||
          `<p>${t('No planning flags.', '未发现分镜规则问题。')}</p>`);
      default: return (chapter === 5 ? group('music','voice') : chapter === 6
        ? `<p>${t('Custom prompts take priority. Clear to follow the storyboard again.', '自定义提示词优先使用，清空后恢复跟随分镜。')}</p>` : '')
        + board.shots.map((_, i) => shotFields(i)).join('');
    }
  }
  function refresh() {
    schedule();
    info = handoff(board, review, !!changes(), prompt, strategy);
    const palette = byId(board.looks, board.look).palette;
    document.documentElement.style.setProperty('--ratio', board.aspect.replace(':', '/'));
    document.documentElement.style.setProperty('--key', palette[0]);
    document.documentElement.style.setProperty('--fill', palette.at(-1));
  }
  function hydrate(root) {
    for (const image of root.querySelectorAll('img[data-img]')) {
      if (root.id === 'paper') image.loading = 'eager';
      image.src = pictures.get(image.dataset.img);
    }
  }
  let port, pending, submitted = false;
  function send(patch) {
    if (!patch || pending || submitted) return;
    if (!port) {
      download('changes-' + board.number + '.json', JSON.stringify(patch), 'application/json');
      return status(t('Send the JSON file back in chat.', '请把下载的 JSON 修改单发回对话。'));
    }
    pending = JSON.stringify(patch);
    port.postMessage({ type: 'revise', patch: pending });
    status();
  }
  if (playback && window.parent !== window) window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data !== 'orkas-video-review' || !event.ports[0] || port) return;
    port = event.ports[0];
    $('[data-do="patch"]').className = 'ghost';
    port.onmessage = ({ data }) => {
      if (!pending) return;
      if (data?.ok === true) {
        submitted = true;
        if (pending === JSON.stringify(changes())) dirty = false;
      }
      pending = null;
      status(data?.cancelled || submitted ? '' : t('Could not send. Reopen the latest cut or export your edits.',
        '未能提交，请打开最新版本或导出修改单。'));
    };
    status();
  });
  const cut = original.delivery ? reviewPlayer({ board, original, review, playback, t, html, num, icon, field, figure,
    hydrate, sceneControls, compare: s => byId(takes,s.id) ? compareTakes(byId(takes,s.id)) : '',
    changes, update: () => { dirty = true; status(); }, status, schedule, send, $ }) : null;
  function valid() {
    return board.title.trim() && board.subjects.every(s => s.look.trim()) && board.shots.every(s => s.action.trim());
  }
  function status(message) {
    const patch = changes();
    const eligible = valid();
    const large = patch && new Blob([JSON.stringify(patch)]).size > 1024 * 1024;
    $('[data-do="patch"]').disabled = !patch || !eligible || large;
    $('[data-do="reset"]').disabled = !patch || !!pending;
    const submit = $('[data-do="submit"]');
    if (submit) {
      submit.hidden = !port;
      submit.disabled = !!pending || submitted || $('[data-do="patch"]').disabled;
      submit.textContent = pending ? t('Sending…','提交中…') : submitted ? t('Sent','已提交') : t('Send to Agent','提交给 Agent');
    }
    $('#state').textContent = submitted ? t('Submitted', '已提交') : patch ? t('Local draft · pending import','本地草稿 · 待回传') : info.savedStatus;
    $('footer').hidden = !patch && !message && !pending && !submitted;
    if (message) {
      clearTimeout(notice);
      notice = setTimeout(() => status(), 3600);
    }
    const feedback = $('dialog[open] .notice');
    if (feedback) feedback.textContent = message || '';
    $('output').textContent = message || (!eligible ? t('Complete the title, shot actions and subject descriptions.', '请填齐项目名称、画面动作和主体外观。')
      : large ? t('Return changes in smaller batches.', '修改量较大，请分批回传。')
      : submitted ? t('Submitted. Continue in the original conversation.', '已提交，请回原对话确认。后续修改请打开新版本。')
      : port && patch ? t('Review in chat before production.', '提交到原对话，确认后再制作。')
      : patch ? t('Send the change file in chat to update the project. Checks reflect the original.', '导出修改单并发回对话后更新工程。检查项沿用原版。')
      : t('Edits stay on this device. Approval happens in chat.', '本页仅在本地编辑，确认与制作在对话中进行。'));
  }
  let notice;
  const contents = t('Chapters','交付目录');
  const symbols = ['brief','story','art','grid','sheet','audio','camera','assets','trim','check'];
  const narrow = window.matchMedia('(max-width: 790px)');
  narrow.addEventListener('change', () => {
    const drawer = $('#drawer');
    if (drawer.open) drawer.close();
    syncSidebar();
  });
  function sidebar() {
    const links = order.map(i => {
      const label = i === -1 ? t('Review cut','成片工作台') : info.titles[i];
      const count = i === 9 && info.findings.length;
      const name = label + (count ? ` (${count})` : '');
      return `<button type="button" data-do="nav" data-at="${i}" aria-current="${chapter === i}"
        aria-label="${html(name)}" title="${html(name)}">${icon(i === -1 ? 'movie' : symbols[i])}<span>${html(label)}</span>
        ${count ? `<em>${count}</em>` : ''}</button>`;
    });
    return `<aside class="sidebar"><div class="side-head"><span>${contents}</span>
      <button type="button" class="square ghost" data-do="fold" aria-controls="chapters">${icon('panel')}</button></div>
      <nav id="chapters" aria-label="${contents}">${links.join('')}</nav></aside>`;
  }
  function syncSidebar() {
    const folded = $('#app').classList.contains('folded');
    const button = $('[data-do="fold"]');
    button.title = folded ? t('Expand sidebar','展开目录') : t('Collapse sidebar','收起目录');
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-expanded', String(!folded));
    const nav = $('#chapters');
    const current = nav.querySelector('[aria-current="true"]');
    if (nav.clientHeight) nav.scrollTop = Math.max(0, current.offsetTop + current.offsetHeight - nav.clientHeight);
  }
  function draw() {
    cut?.dispose();
    refresh();
    document.title = board.title + ' · Orkas VideoStudio';
    const label = chapter === -1 ? t('Review cut','成片工作台') : info.titles[chapter];
    const concept = board.creative.concept || board.creative.story;
    $('#app').innerHTML = `<header><div class="bar"><div class="identity">
      <button class="ghost square" data-do="menu" aria-haspopup="dialog" aria-controls="drawer"
        aria-label="${contents} · ${html(label)}" title="${contents}">${icon('menu')}</button>${brand}</div>
      <div class="actions">${btn('print',t('Print / PDF','打印 / PDF'),'ghost','','print')}
      ${btn('save',t('Save a copy','保存副本'),'ghost','','save')}
      ${btn('bundle',t('Download documents','下载资料包'),'primary','','download')}</div>
      </div></header><div class="workspace">${sidebar()}<main>${title()}
      ${chapter === -1 ? cut.render() : `<section class="part-${chapter}">
        <div class="chapter">${chapter === 3 ? `<div class="concept">${concept ? html(concept) : html(info.titles[3])}</div>` :
          `<h2>${html(info.titles[chapter])}</h2>`}
        <div class="actions">${chapter === 3 || chapter === 2 ? btn('style',t('Edit overall style','编辑整体风格'),'','','art') : ''}
        ${chapter === 3 || chapter === 6 ? btn('copy',t('Copy all briefs','复制全部任务书'),'ghost','','copy') : ''}
        ${chapter === 4 ? btn('csv','CSV','ghost','','download') : ''}
        ${btn('download', chapter === 4 ? 'XLSX' : 'MD','ghost','','download')}</div></div>
        ${chapter === 3 || chapter === 2 ? '<p class="style-state"></p>' : ''}${body()}
      </section>`}
      <div class="colophon"><span>${board.delivery ? t('Document downloads exclude video. ','下载资料包不含视频。') : ''}
      ${t('Local edits only. Confirm in chat.', '本地编辑，回到对话确认。')}</span>
      <small>ORKAS　/　${board.delivery ? t('BOARD ','分镜 ') : 'V'}${num(board.number)}</small></div></main></div>
      <footer hidden><div class="bar"><output aria-live="polite"></output>
      <div class="actions">${btn('reset',t('Reset','还原'),'ghost') + btn('patch',t('Export changes','导出修改单'),port ? 'ghost' : 'primary','','download')}
        ${playback ? btn('submit',t('Send to Agent','提交给 Agent'),'primary') : ''}</div></div></footer>
      <dialog aria-label="${t('Shot details','镜头详情')}"></dialog>
      <dialog id="drawer" aria-label="${contents}"><div class="side-head"><span>${contents}</span>
        ${btn('dismiss-menu',t('Close','关闭'),'square ghost','','close')}</div></dialog>`;
    const drawer = $('#drawer');
    drawer.onclose = () => {
      if (!drawer.isConnected || drawer.open) return;
      $('.sidebar').append($('#chapters'));
      syncSidebar();
    };
    drawer.onclick = event => { if (event.target === drawer) drawer.close(); };
    hydrate($('#app'));
    updateStyleState();
    if (chapter === -1) cut.mount();
    if (chapter === 4) {
      const columns = [...$('thead tr').cells].map(cell => cell.textContent);
      for (const cell of document.querySelectorAll('tbody td')) cell.dataset.label = columns[cell.cellIndex];
    }
    status();
    syncSidebar();
  }
  function updateStyleState() {
    const button = $('[data-do="style"]');
    if (!button) return;
    const shots = styles.available();
    button.disabled = !shots.length;
    const style = shots.find(s => s.style)?.style;
    $('.style-state').textContent = !shots.length ? t('Unlock a shot first to edit the style.', '请先解锁镜头，再编辑整体风格。')
      : !style || chapter !== 3 ? '' : [style.name, style.brief].filter(Boolean).join(' · ');
  }
  function download(name, data, type) {
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob(Array.isArray(data) ? data : [data], { type }));
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  function copyPage() {
    const patch = changes();
    const slot = '<div id="draft" hidden=""></div>';
    if (!template.includes(slot)) throw new Error('Missing draft slot');
    return template.replace(slot, () => '<div id="draft" hidden>' + (patch ? html(JSON.stringify(patch)) : '') + '</div>');
  }
  function bundle() {
    const files = { ...info.output, 'shots.xlsx': spreadsheet(info.sheets), 'storyboard.html': copyPage() };
    const patch = changes();
    if (patch && !$('[data-do="patch"]').disabled) files['changes.json'] = JSON.stringify(patch);
    Object.assign(files, previews(board.previews.map(([key, path]) => [path, pictures.get(key)])));
    return [...zip(files)];
  }
  async function copy(value) {
    try {
      await navigator.clipboard.writeText(value);
      status(t('Copied.', '已复制。'));
    } catch {
      const box = document.createElement('textarea');
      box.value = value;
      ($('dialog[open]') || $('#app')).append(box);
      box.select();
      const ok = document.execCommand('copy');
      box.remove();
      if (!ok) return download('brief.txt', value, 'text/plain');
      status(t('Copied.', '已复制。'));
    }
  }

  // Commit numeric fields on blur so typing an intermediate digit cannot move
  // a cut. Keep the previous valid value on failure and explain the correction.
  $('#app').addEventListener('change', event => {
    const el = event.target;
    if (el.type !== 'number') return;
    const i = Number(el.dataset.index);
    const shot = board.shots[i];
    const value = el.valueAsNumber;
    const prior = shot[el.name];
    const oldBlend = review.shots[i].transition_frames;
    shot[el.name] = value;
    schedule();
    const invalid = !el.validity.valid || !Number.isSafeInteger(value) || review.frames > board.fps * 600 ||
      board.shots.some(s => (s.cue_out ?? s.frames) > s.frames || (s.cue_in ?? 0) >= (s.cue_out ?? s.frames)) ||
      review.shots.some((row, j) => j && row.transition_frames > Math.min(row.frames, review.shots[j-1].frames));
    if (invalid || (original.shots[i-1]?.locked && oldBlend !== review.shots[i].transition_frames)) {
      if (prior === undefined) delete shot[el.name];
      else shot[el.name] = prior;
      schedule();
      el.value = review.shots[i][el.name];
      return status(t('Restored the last value. Check whole frames, both shot lengths, locks and the 10-minute limit.',
        '已还原。请检查整数帧、两侧镜头长度、锁定状态和十分钟上限。'));
    }
    dirty = true;
    document.querySelectorAll('td[data-range]').forEach((cell, j) => {
      const row = review.shots[j];
      cell.textContent = '[' + row.start + ', ' + row.end + ')';
      cell.parentElement.querySelector('[name="transition_frames"]').value = row.transition_frames;
    });
    $('.duration').textContent = duration();
    status();
  });
  // Both the delivered cut and the offline storyboard use the same narrow revision fields.
  $('#app').addEventListener('input', event => {
    const el = event.target, key = el.dataset.knob;
    if (!key) return;
    event.stopPropagation();
    const box = el.closest('.rig'), i = Number(box.dataset.index), s = board.shots[i];
    if (box.disabled || original.shots[i].locked || s.locked) return;
    const cfg = s.scene3d;
    if (el.type === 'radio') {
      cfg[key] = el.value;
      if (key === 'engine' && cfg.preferred && strategy(board,s).engine !== 'hybrid') cfg.preferred = 'auto';
      box.outerHTML = sceneControls(s,i,false);
    } else {
      cfg[key] = el.valueAsNumber;
      el.closest('label').querySelector('output').textContent = el.value;
    }
    dirty = true;
    status();
  }, true);
  $('#app').addEventListener('input', event => {
    const el = event.target;
    if (el.type === 'number') return;
    const i = el.dataset.index;
    if (el.name === 'title') {
      board.title = el.value;
      $('h1 span').textContent = board.title;
      document.title = board.title + ' · Orkas VideoStudio';
    } else if (el.name === 'look') {
      board.look = el.value;
      setStyle(null);
    } else if (el.name === 'description') board.subjects[i].look = el.value;
    else if (i === '') board.creative[el.name] = el.value;
    else board.shots[i][el.name] = el.type === 'checkbox' ? el.checked : el.value;
    dirty = true;
    if (el.type === 'radio') return draw();
    if (el.type === 'checkbox') {
      const modal = $('dialog');
      const shot = board.shots[i];
      if (el.name === 'locked') {
        setStyle(pendingStyle);
        updateStyleState();
        const current = modal.querySelector('.editor figure');
        if (current) { current.outerHTML = figure(shot); hydrate(modal); }
      }
      const frozen = original.shots[i].locked || shot.locked;
      modal.querySelector('[name="locked"]').disabled = shot.redo;
      modal.querySelector('[name="redo"]').disabled = frozen;
      for (const input of modal.querySelectorAll('textarea')) input.readOnly = frozen;
      for (const input of modal.querySelectorAll('select,fieldset')) input.disabled = frozen;
    }
    if (el.name === 'prompt_override') {
      const s = board.shots[i];
      el.closest('article').querySelector('.words').textContent = prompt(board, s, s.subjects.map(id => byId(board.subjects,id)),
        byId(board.looks, board.look).light);
    }
    status();
  });
  $('#app').addEventListener('click', async event => {
    const target = event.target.closest('[data-do]');
    if (!target) return;
    const { do: action, at } = target.dataset;
    try {
      if (action === 'material') {
        const s = board.shots[at];
        if (s.locked || original.shots[at].locked) return;
        s.scene3d.metal = s.scene3d.roughness = null;
        target.closest('.rig').outerHTML = sceneControls(s,at,false);
        dirty = true;
        return status();
      }
      if (action === 'sample' || action === 'choose-take') {
        const panel = target.closest('.takes');
        const s = board.shots[panel.dataset.index];
        if (action === 'sample') sample = Number(at);
        else {
          if (s.locked || original.shots[panel.dataset.index].locked || strategy(board,s).engine !== 'hybrid') return;
          s.scene3d.preferred = at;
          const box = $('#inspector .rig');
          if (box) box.outerHTML = sceneControls(s,panel.dataset.index,false);
          dirty = true;
          status();
        }
        panel.outerHTML = compareTakes(byId(takes,s.id));
        return;
      }
      if (action === 'rename') {
        const row = $('#rename');
        row.hidden = !row.hidden;
        target.outerHTML = row.hidden ? btn('rename',t('Rename','改名'),'square ghost','','pen')
          : btn('rename',t('Done','完成'),'ghost');
        if (!row.hidden) row.querySelector('textarea').select();
        return;
      }
      if (action === 'fold') {
        $('#app').classList.toggle('folded');
        return syncSidebar();
      }
      if (action === 'menu') {
        const drawer = $('#drawer');
        drawer.append($('#chapters'));
        drawer.showModal();
        syncSidebar();
        return $('#chapters [aria-current="true"]').focus({ preventScroll: true });
      }
      if (action === 'dismiss-menu') return $('#drawer').close();
      if (action === 'nav') {
        if ($('#drawer').open) $('#drawer').close();
        if (chapter !== Number(at)) {
          chapter = Number(at);
          draw();
        }
        window.scrollTo(0,0);
        $(narrow.matches ? '[data-do="menu"]' : '#chapters [aria-current="true"]').focus({preventScroll:true});
        return;
      }
      if (action === 'style') return styles.open();
      if (action === 'edit' || action === 'view') return openShot(action, Number(at));
      if (action === 'done' || action === 'close') return dismiss();
      if (action === 'reset') {
        if (!window.confirm(t('Discard edits and return to the original revision?', '放弃本地修改并还原到工程原版？'))) return;
        Object.assign(board, structuredClone(original), { creative: { ...original.creative } });
        pendingStyle = undefined;
        dirty = false;
        return draw();
      }
      if (!valid() && action !== 'save') return status();
      refresh();
      switch (action) {
        case 'save':
          download('storyboard-v' + board.number + '.html', copyPage(), 'text/html');
          dirty = false;
          return status(t('Reopen the downloaded copy to continue.', '重新打开下载的副本即可继续编辑。'));
        case 'bundle':
          download('documents-v' + board.number + '.zip', bundle(), 'application/zip');
          dirty = false;
          return status(t('Includes the current editable page and documents.', '资料包包含当前可编辑页面与配套文档。'));
        case 'submit': return send(changes());
        case 'patch':
          download('changes-' + board.number + '.json', JSON.stringify(changes()), 'application/json');
          return status(t('Send the JSON file back in chat.', '请把下载的 JSON 修改单发回对话。'));
        case 'download':
          return chapter === 4 ? download('shots.xlsx', spreadsheet(info.sheets), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
            : download(info.files[chapter], info.output[info.files[chapter]], 'text/markdown');
        case 'csv': return download('shots.csv', info.output['shots.csv'], 'text/csv');
        case 'print': return window.print();
        case 'copy': return await copy(info.copy);
        case 'copy-shot': return await copy(info.cards[at].copy);
        case 'copy-prompt': return await copy(info.cards[at].words);
      }
    } catch {
      status(t('Export failed. Keep this page open and try again.', '导出失败，请保留当前页面并重试。'));
    }
  });
  $('#app').addEventListener('keydown', event => {
    const modal = $('dialog.viewer[open]');
    if (!modal || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const count = board.shots.length;
    openShot('view', (Number(modal.dataset.index) + (event.key === 'ArrowLeft' ? -1 : 1) + count) % count);
  });
  $('#app').addEventListener('cancel', event => {
    if (!event.target.matches('dialog') || event.target.id === 'drawer') return;
    event.preventDefault();
    dismiss();
  }, true);
  function dismiss() {
    const modal = $('dialog');
    const i = Number(modal.dataset.index);
    modal.close();
    if (modal.classList.contains('editing')) {
      refresh();
      const card = document.querySelectorAll('.gallery article')[i];
      if (card) {
        card.outerHTML = panel(board.shots[i],i);
        const next = document.querySelectorAll('.gallery article')[i];
        hydrate(next);
        next.querySelector('[data-do="edit"]').focus({preventScroll:true});
      } else draw();
      status();
    }
    modal.replaceChildren();
  }

  window.addEventListener('beforeprint', () => {
    refresh();
    const active = chapter;
    const parts = info.titles.map((name,i) => {
      chapter = i;
      return `<section class="part-${i}"><div class="imprint">${brand}<small>${html(board.title)}　 /　V${num(board.number)}</small></div>
        ${i===0 ? `<h1>${html(board.title)}</h1><p>${html(info.stamp)}　·　${html(info.status)}</p>` : ''}
        <h2><span>${num(i+1)}</span>${html(name)}</h2>${body()}</section>`;
    });
    chapter = active;
    $('#paper').innerHTML = parts.join('');
    hydrate($('#paper'));
  });
  window.addEventListener('afterprint', () => $('#paper').replaceChildren());
  window.addEventListener('beforeunload', event => {
    if (dirty && changes()) { event.preventDefault(); event.returnValue = true; }
  });
  draw();
  if (playback && window.parent !== window) window.parent.postMessage('orkas-video-ready', '*');
}

const css = `
*{box-sizing:border-box}
:root{--paper:#faf8f3;--ink:#241f1b;--accent:#ae4827;--warm:#bc5234;--muted:#736b62;--line:#e1dbd1;
 --serif:Georgia,"Songti SC","STSong","SimSun",serif;--mono:ui-monospace,Consolas,monospace}
body{margin:0;color:var(--ink);background:var(--paper);font:15px/1.65 "Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;overflow-wrap:anywhere}
h1,h2,h3,p,figure{margin:0}h1,h2,h3{line-height:1.25;text-wrap:pretty}
button,textarea,input,select{font:inherit;color:inherit}
.route{color:var(--accent);font-size:13px;font-weight:600;margin-top:8px}
.production{display:grid;gap:10px;margin:14px 0;font-size:14px}
.production label{display:grid;gap:4px;min-width:0}
.rig{min-width:0;display:grid;gap:11px;border:1px solid var(--line);margin:4px 0;padding:14px;border-radius:8px;font-size:14px}
.rig legend{font-weight:650;color:var(--accent);padding:0 5px;overflow-wrap:anywhere}
.rig small{font-size:13px;color:var(--muted)}.rig output{float:right;font-variant-numeric:tabular-nums;color:var(--accent)}
.rig input{accent-color:var(--accent)}.rig input[type=range]{display:block;width:100%;margin:4px 0 0;min-width:0}
.rig-options,.take-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.rig-options{margin-top:5px}
.rig-options label{display:flex;align-items:center;gap:4px;cursor:pointer}.rig-options input{margin:0}
.takes{margin-bottom:28px}.take-head{font-size:14px;margin:10px 0}.take-head strong{margin-right:auto}
.take-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:14px}
.take-grid img{width:100%;max-height:48vh;object-fit:contain;background:var(--ink);display:block;border-radius:7px}
.production select{background:white;border:1px solid var(--line);border-radius:6px;width:100%;min-width:0;padding:7px}
.production select:focus-visible{outline:2px solid var(--warm);outline-offset:2px}
button{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid var(--line);border-radius:7px;background:white;
 padding:9px 14px;font-size:14px;line-height:1.45;font-weight:550;cursor:pointer;transition:color .15s,background .15s,border-color .15s}
button:hover:enabled{background:#f0e9df;color:var(--accent);border-color:#e3d7ca}
button[hidden]{display:none}button:disabled{opacity:.45;cursor:default}button.ghost{background:none;border-color:transparent;color:#524c44}
button.primary{background:var(--ink);color:white;border-color:var(--ink)}button.primary:hover:enabled{color:white;background:var(--accent);border-color:var(--accent)}
.icon{width:17px;height:17px;flex:none}button.square{padding:8px}
.square>span,.field-scene>span:first-child,td .field>span:first-child{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
:focus-visible{outline:3px solid #c45c32;outline-offset:2px}button:active:enabled{transform:translateY(1px)}
header{border-bottom:1px solid var(--line)}.bar,.workspace{width:min(1510px,94%);margin:auto}
main{min-width:0;container-type:inline-size}
.bar,.intro,.brand,.actions,.meta,.meta>span,.tone,.chapter,.shotbar,.panel-foot,.dialog-head,.dialog-actions,.flags,.imprint,.colophon{display:flex;align-items:center;gap:12px}
.bar,.intro,.chapter,.dialog-head,.imprint,.colophon{justify-content:space-between}
.bar{padding:15px 0}.brand{font-size:21px;font-weight:760;letter-spacing:-.7px;gap:6px}.brand svg{color:var(--warm);margin-right:4px}
.brand span{font-weight:450;font-size:19px}.actions{gap:5px;flex:none}.actions button{white-space:nowrap}
.intro{padding:26px 0 22px;gap:26px;border-bottom:1px solid var(--line)}.name{min-width:0}
h1{font:600 clamp(30px,3vw,46px)/1.24 var(--serif);letter-spacing:-.035em;text-wrap:balance}
h1>span{word-break:keep-all}h1>button{vertical-align:middle;margin-left:8px}h1 .square{color:#86796e}h1 .square .icon{width:16px}
.meta{color:var(--muted);gap:0;flex-wrap:wrap;margin-top:14px;font:500 14px/1.3 "Segoe UI","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
.meta>span{gap:7px;padding:0 15px;border-left:1px solid #dcd4c8}.meta>span:first-child{padding-left:0;border:0}
.meta .icon{width:16px;height:16px}#state{color:var(--accent);font-size:13px;font-weight:600}
#state:before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.tone{flex:none;gap:8px;border:none;background:none;padding:8px;color:#51483e;max-width:30%}
.tone .icon{width:14px}.colors{display:flex;overflow:hidden;border-radius:4px;flex:none}
.colors i{display:block;width:28px;height:25px;box-shadow:inset 0 0 0 1px #00000008}
.identity,.side-head{display:flex;align-items:center;gap:10px}
.workspace{display:grid;grid-template-columns:clamp(168px,14.6vw,210px) minmax(0,1fr);column-gap:clamp(18px,2.2vw,36px)}
.sidebar{position:sticky;top:0;align-self:start;display:flex;flex-direction:column;border-right:1px solid var(--line);
 height:calc(100dvh - 74px);padding:21px clamp(12px,1.25vw,21px) 12px 0;min-width:0}
.side-head{justify-content:space-between;color:var(--muted);font-size:13px;font-weight:600;letter-spacing:.04em;
 flex:none;min-height:36px;margin-bottom:12px;padding-left:12px}
.side-head .square{color:var(--muted)}.side-head .icon{width:18px;height:18px}
[data-do=menu]{display:none}
nav{display:flex;flex-direction:column;gap:4px;position:relative;overflow-y:auto;overflow-x:hidden;scrollbar-width:thin;scrollbar-color:#d9d0c5 transparent}
nav button{position:relative;justify-content:flex-start;flex:none;padding:10px 12px;min-height:42px;gap:12px;line-height:1.4;
 text-align:left;font-size:15px;font-weight:500;color:#5f574e;background:none;border:0}
nav .icon{width:18px;height:18px;color:#827565}
nav button:hover:enabled .icon,nav button[aria-current=true] .icon{color:var(--warm)}
nav button[aria-current=true]{color:var(--accent);font-weight:650;background:#f6e7dc}
nav button[data-at="0"],nav button[data-at="6"]{margin-top:18px}
nav button[data-at="0"]:before,nav button[data-at="6"]:before{content:"";position:absolute;left:10px;right:10px;top:-11px;border-top:1px solid var(--line)}
nav button:focus-visible{outline-offset:-3px}
nav em{margin-left:auto;text-align:center;font:600 12px/20px var(--mono);background:#f3e6db;color:var(--accent);min-width:20px;border-radius:20px}
nav [aria-current=true] em{background:#fff8f1}
#app:has(footer:not([hidden])) .sidebar{height:calc(100dvh - 140px)}
.folded .workspace{grid-template-columns:61px minmax(0,1fr)}
.folded .sidebar{padding-right:13px}
.folded .sidebar :is(.side-head,button){padding-left:0;padding-right:0;justify-content:center}
.folded .sidebar .side-head svg{transform:scaleX(-1)}
.folded .sidebar span{display:none}
.folded .sidebar em{position:absolute;right:0;top:0;font-size:10px;line-height:15px;min-width:15px}
#drawer{position:fixed;inset:0 auto 0 0;width:min(294px,86vw);height:100dvh;max-height:100dvh;max-width:none;
 margin:0;border-radius:0;padding:0 16px 16px;box-shadow:6px 0 36px #21180e26}
#drawer::backdrop{background:#221c1557;backdrop-filter:none}
#drawer .side-head{padding:16px 0 12px 12px;margin-bottom:8px;font-size:15px;color:var(--ink)}
#drawer nav button{font-size:16px;min-height:45px}
.chapter{margin:24px 0 18px;gap:20px}.chapter h2{font-size:23px}.chapter button{padding:6px 9px;font-size:13px}
.chapter .icon{width:15px;height:15px}.concept{font:500 18px/1.6 var(--serif);border-left:3px solid var(--warm);padding-left:14px;color:#55443a;white-space:pre-line}
main{padding-bottom:95px}.colophon{margin-top:36px;border-top:1px solid var(--line);padding:18px 0;font-size:13px;color:var(--muted)}
.colophon small{letter-spacing:.09em;flex:none}
.gallery{display:grid;gap:22px;grid-template-columns:repeat(3,minmax(0,1fr))}
.gallery.count-1{max-width:700px;margin:auto;grid-template-columns:minmax(0,1fr)}
.gallery.count-2{grid-template-columns:repeat(2,minmax(0,1fr))}
article,.looks label,.table,.script,.brief,.assets>div,.grid>.field,.part-7 .field{background:#fffefa;border:1px solid var(--line);border-radius:10px}
article{min-width:0;margin-bottom:16px;padding:20px 24px}
.panel{display:flex;flex-direction:column;padding:0;overflow:hidden;margin:0;box-shadow:0 2px 5px #301c0a07,0 8px 26px #301c0a03}
figure{position:relative;display:grid;place-items:center;background:#211e1a;aspect-ratio:var(--ratio,16/9);overflow:hidden;max-height:480px;width:100%}
figure img,figure>svg{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
figcaption,.expand{position:absolute;bottom:12px;left:12px;font-size:12px;color:white;background:#201c18b8;padding:4px 8px;border-radius:4px;line-height:1.3}
.picture{display:block;position:relative;width:100%;padding:0;border:none;overflow:hidden;cursor:zoom-in;border-radius:7px}
.panel .picture{border-radius:0}.picture:focus-visible{outline-offset:-3px;z-index:1}
.expand{background:#17110dc4;left:auto;right:12px;padding:7px;display:flex;opacity:0;transition:opacity .15s}
.picture:hover .expand,.picture:focus-visible .expand{opacity:1}
figure:has(img) figcaption{opacity:0}.picture:is(:hover,:focus-visible) figcaption,.viewer figcaption{opacity:1}
.description{flex:1;display:flex;flex-direction:column;padding:20px 21px 14px}
.shotbar{flex-wrap:wrap;gap:6px 10px;margin-bottom:14px}.panel .shotbar{margin-bottom:11px}
h3{font-size:18px;font-weight:630;flex:1;min-width:120px}h3>span,h2>span{color:var(--accent);font:600 .9em/1.2 var(--mono);margin-right:12px}
time,small,.mono,.meter{font:500 13px/1.6 var(--mono);color:var(--muted)}
time{white-space:nowrap;font-variant-numeric:tabular-nums}.mark{color:var(--accent);display:inline-flex;align-items:center;gap:4px;font-size:12px}
.action{white-space:pre-line;color:#403a35;line-height:1.75;margin-bottom:17px}
.notes{display:grid;gap:9px;padding-top:14px;border-top:1px solid #ece7de}
.fact{display:flex;align-items:flex-start;gap:8px;font-size:13px;line-height:1.65;color:#574f48}
.fact>span{flex:none;color:#766e66;margin-right:4px}.fact .icon{width:15px;height:15px;margin-top:3px;color:#817266}
.fact p{white-space:pre-wrap}.fact.caption{background:#faf0df;color:#714728;padding:6px 8px;border-left:2px solid #da9860;border-radius:0 4px 4px 0}
.panel-foot{border-top:1px solid #eee9e1;padding:8px 12px 8px 20px;gap:3px;background:#fdfbf7}
.panel-foot .ghost{font-size:13px;padding:7px 8px;gap:6px}.panel-foot .ghost:last-child{color:var(--accent)}
.panel-foot .icon{width:15px;height:15px}.meter{margin-right:auto;display:flex;align-items:center;gap:8px;font-size:12px}
.meter i{width:3px;height:3px;border-radius:100%;background:#b6a899}
footer{position:fixed;bottom:0;width:100%;background:#fffefa;z-index:3;border-top:1px solid var(--line);box-shadow:0 -5px 30px #38251408}
output{font-size:14px;color:#60584f}footer .bar{padding:10px 0}
.grid,.assets{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.grid>.field,.part-7 .field{padding:18px 21px}.grid,.looks,.assets,.part-7 .field{margin:16px 0}
.grid>.field:only-child{grid-column:1/-1}
.field{display:block;font-size:13px;font-weight:600;min-width:0}
.field>span:first-child{display:block;margin-bottom:5px;color:var(--accent)}
textarea{display:block;width:100%;min-height:2.25em;resize:vertical;padding:5px 7px;font:400 15px/1.7 "Segoe UI","Microsoft YaHei",sans-serif;
 background:transparent;border:1px solid transparent;border-radius:5px;field-sizing:content}
@supports (field-sizing:content){textarea:not(:focus){resize:none}}
textarea:not(:read-only):hover{border-color:#ded8cd}textarea:focus:not(:read-only),input[type=number]:focus{outline:2px solid #b34f2aad;background:white}
textarea:read-only{color:#5e5548;resize:none}textarea::placeholder{color:#938779}
input{width:17px;height:17px;vertical-align:middle;accent-color:var(--accent)}
input[type=number]{width:82px;height:39px;border:1px solid #dcd6cd;background:white;padding:5px 8px;border-radius:5px}
input[type=number]:read-only{background:#f4f1ea;color:var(--muted)}
#rename{margin-bottom:16px}#rename textarea,.fields textarea{border-color:var(--line);background:white}
#rename textarea{font-size:18px}
.brief{display:grid;grid-template-columns:40% minmax(0,1fr);padding:28px;gap:32px}
.brief .grid{display:block;margin:0}.brief .field{padding:0 0 14px}.brief .field-concept textarea{font:600 21px/1.65 var(--serif)}
.brief .picture{position:sticky;top:20px}.brief>div:first-child{min-width:0}
.script{max-width:900px;margin:auto;padding:50px clamp(20px,5vw,90px);box-shadow:0 6px 30px #49311606}
.script h2{text-align:center;font:600 30px/1.3 var(--serif);text-decoration:underline;text-underline-offset:8px;margin-bottom:34px}
.script article,.brief .field,article .grid .field,.script .grid .field{background:transparent;border:0;border-radius:0}
.script .grid>.field,article .grid>.field{padding:0}.script article{border-top:1px solid var(--line);padding:24px 0 0}
.script .grid{margin-bottom:24px}.script textarea{font:400 17px/1.85 var(--serif);resize:none}
.script .field-scene textarea{font-size:19px}
@media screen{
 .lines .field:has(textarea:placeholder-shown):not(:focus-within){display:inline-flex;width:auto;cursor:text;margin-right:24px}
 .lines .field:has(textarea:placeholder-shown):not(:focus-within)>span:first-child{color:#806f60;font-weight:400}
 .lines .field:has(textarea:placeholder-shown):not(:focus-within)>span:first-child:before{content:'＋ ';color:var(--accent)}
 .lines textarea:placeholder-shown:not(:focus){position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
}.script .shotbar{margin-bottom:6px}
.lines{width:70%;margin:5px auto}.lines .field{display:flex;align-items:start;gap:10px}
.lines .field>span:first-child{margin-top:10px;flex:none}.lines textarea{font-size:16px}
.looks{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(350px,100%),1fr))}
.looks label{display:flex;gap:16px;padding:24px;align-items:center;cursor:pointer}.looks label:has(:checked){border-color:#bf8c6e}
.looks input{flex:none}.looks label>span{flex:1}.looks img{width:100px;height:86px;object-fit:contain}.looks .colors{margin:16px 0 4px}
.looks i{height:80px;flex:1}.looks small{white-space:normal}
.table{position:relative;overflow:auto;margin-top:10px}.table table{border-collapse:collapse;width:100%;text-align:left}
th,td{padding:13px 15px;border-bottom:1px solid var(--line);font-size:14px;white-space:nowrap}th{background:#f0ece4}
td:last-child{min-width:225px;white-space:normal}tbody tr:last-child td{border:0}
.treatment{display:grid;grid-template-columns:22% minmax(0,1fr);gap:24px;align-items:start}
.words{white-space:pre-wrap;padding:15px;background:#f5f2ed;border-radius:6px;line-height:1.75;margin:8px 0 15px}.treatment button{margin-top:6px}
.assets{grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))}.assets>div{padding:14px}
.assets img{display:block;width:100%;max-height:320px;object-fit:contain;background:#211e1a;border-radius:5px;margin-bottom:10px}
.transition{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:12px}.transition .picture{width:19%}.transition>div{flex:1}
.part-8 article>.mono,.part-8 article>.field{margin:12px 0}.flag{background:#f9ecdd;border-left:3px solid #c37a52;padding:12px 15px;margin:12px 0;color:#79411e;font-size:14px}
.print,#paper{display:none}

body:has(dialog[open]){overflow:hidden}dialog{color:var(--ink);background:var(--paper);border:none;padding:0;border-radius:14px;
 width:min(990px,93vw);max-height:92dvh;box-shadow:0 24px 100px #140a0361}
dialog::backdrop{background:#19130ec4;backdrop-filter:blur(5px)}dialog[open]{display:flex;flex-direction:column}
.dialog-head,.dialog-actions{padding:14px 22px;flex:none}.dialog-head{border-bottom:1px solid var(--line)}
.dialog-actions{border-top:1px solid var(--line)}.dialog-actions .primary{margin-left:auto}.notice{font-size:12px;color:var(--accent)}
.editor{display:grid;grid-template-columns:40% minmax(0,1fr);gap:26px;padding:22px;overflow:auto}
.editor>div:first-child{align-self:start;position:sticky;top:0;overflow:auto;max-height:calc(92dvh - 185px)}
.editor figure{border-radius:7px;margin-bottom:12px}.flags{margin:16px 0;gap:18px;flex-wrap:wrap}
.fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.fields :is(.field-purpose,.field-action,.field-camera,.field-sound,.field-bridge){grid-column:1/-1}
.fields textarea{min-height:4em;padding:8px;font-size:14px;line-height:1.55}.fields .field-purpose textarea{min-height:2.8em}
.viewer{width:min(1200px,94vw);background:#191715;color:#fffefa}.viewer figure{max-height:calc(92dvh - 148px);aspect-ratio:var(--ratio,16/9);min-height:0;background:#100e0a}
.viewer .dialog-head,.viewer .dialog-actions{border-color:#35302c}.viewer time,.viewer .ghost,.viewer h3 span{color:white}
.viewer .primary{background:#faf5ea;color:#211e19}.viewer .ghost:hover{background:#403b36;color:white}
@container (min-width:1200px){.gallery.count-4{grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}
.count-4 .description{padding:17px 16px}.count-4 .shotbar time{font-size:12px}.count-4 h3{font-size:17px}
.count-4 .panel-foot{padding-left:15px}.count-4 .meter{gap:5px}}
@container (width < 1200px){.gallery.count-4{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media screen and (min-width:791px) and (max-width:1080px){
 .bar,.workspace{width:96%}.workspace{grid-template-columns:148px minmax(0,1fr);column-gap:16px}
 .sidebar{padding-right:9px}.sidebar nav button{gap:8px;font-size:14px;padding:9px 8px}
 .side-head{padding-left:8px}.intro{padding:20px 0 16px}.name h1{font-size:30px}}
@media screen and (max-height:760px) and (min-width:791px){
 .sidebar{padding-top:12px}.side-head{margin-bottom:6px}.sidebar nav{gap:2px}.sidebar nav button{min-height:36px;padding-top:7px;padding-bottom:7px}}
@container (max-width:1090px){.gallery{gap:14px}
.description{padding:16px}.panel-foot{padding-left:15px}.fact{gap:5px}.meter{gap:4px}.shotbar{gap:6px}h3{font-size:17px}}
@container (max-width:950px){.gallery{grid-template-columns:repeat(2,minmax(0,1fr))}
.intro{padding:24px 0 15px}.tone{display:none}.chapter{align-items:flex-start;flex-wrap:wrap;gap:8px;margin:16px 0}
.concept{font-size:16px}.chapter .actions{margin-left:auto}.brief{grid-template-columns:1fr;padding:18px;gap:18px}}
@media screen and (max-width:950px){.editor{grid-template-columns:36% 1fr}}
@container (min-width:650px) and (max-width:950px){.count-3{grid-template-columns:repeat(3,minmax(0,1fr))}.count-3 .shotbar{display:block}.count-3 .shotbar time{display:block;margin-top:5px}
.count-3 .meter{font-size:11px}.count-3 .panel-foot{padding:7px 5px}.count-3 .panel-foot button{font-size:12px;gap:3px;padding:6px}}
@container (min-width:650px) and (max-width:720px){
 .count-3 .description{padding:13px}.count-3 .action{font-size:14px}.count-3 .panel-foot{flex-wrap:wrap}}
@media screen and (max-width:790px){
 header{position:sticky;top:0;z-index:2;background:var(--paper)}
 .workspace,.folded .workspace{display:block}.sidebar{display:none}
 .identity{gap:4px}.identity [data-do=menu]{display:inline-flex;margin-left:-6px;padding:8px}
 [data-do=menu] .icon{height:20px;width:20px}}
@media screen and (max-width:760px){.workspace,.bar{width:92%}.bar{padding:12px 0;gap:8px}.actions{gap:2px}.brand{font-size:18px;gap:4px}.brand span{font-size:15px}.brand svg{width:24px;margin-right:2px}
button{font-size:13px;padding:8px 10px}header .ghost span{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
.bar .ghost{padding:8px}h1{font-size:clamp(26px,5.5vw,34px)}.meta{font-size:12px;row-gap:9px;margin-top:10px}
.meta>span{gap:5px;padding:0 10px}#state{font-size:12px}
.gallery,.gallery.count-4,.gallery.count-2,.grid,.assets,.editor,.treatment{grid-template-columns:minmax(0,1fr)}
.treatment{gap:10px}.treatment .picture{width:min(350px,100%)}.editor{gap:12px;padding:16px}
.editor{display:block}.editor>div:first-child{position:static;overflow:visible;max-height:none;margin-bottom:12px}
.editor figure{max-height:32dvh}
.editor .flags{margin:10px 0}.dialog-head,.dialog-actions{padding:9px 13px;gap:6px}
.chapter h2{font-size:20px}
.chapter{margin-bottom:12px}.chapter .ghost{font-size:12px;padding:4px 6px}.lines{width:100%}.script{padding:24px 16px}
.script h2{font-size:23px}.transition{gap:8px}.transition .picture{width:42%}.transition>div{flex-basis:100%}
.table{border:0;background:none;overflow:visible}.table table,.table tbody{display:block}
.table thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
.table tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));border:1px solid var(--line);border-radius:9px;background:#fffefa;gap:12px;padding:15px;margin-bottom:12px}
.table td{min-width:0;white-space:normal;border:0;padding:0;font:500 14px/1.6 var(--mono)}
.table td:nth-child(n+5){grid-column:1/-1}.table td:before{content:attr(data-label);display:block;font:500 12px/1.5 "Segoe UI","Microsoft YaHei",sans-serif;color:var(--accent);margin-bottom:4px}
.table input[type=number]{width:100%;font-size:16px}.table textarea{padding:0;font-size:15px}
.colophon{font-size:12px;margin-top:20px}.colophon small{font-size:10px}output{font-size:12px;flex:1}footer .bar{flex-wrap:wrap}
footer .actions{margin-left:auto}.fields textarea,.field textarea{font-size:16px}main{padding-bottom:126px}
}
@media screen and (max-width:440px){.brand span{display:none}.meta>span{padding:0 7px}.meta .icon{width:14px}.meta>span:first-child{padding-left:0}.panel-foot{padding-left:15px}
.actions button{font-size:12px}.chapter .actions{gap:6px}dialog{width:96vw;max-height:94dvh}.fields{gap:10px}h1 .square{margin-left:0;padding:5px}}
@media screen and (max-width:355px){.panel-foot .meter{font-size:10px}.bar{flex-wrap:wrap}.panel-foot{flex-wrap:wrap}.fields{grid-template-columns:1fr}}
@media print{
 @page{size:A4 landscape;margin:12mm}
 *{print-color-adjust:exact}body,body:has(dialog[open]){background:white;font-size:12px;overflow:visible}
 #app,dialog[open],dialog::backdrop,textarea,.flags,button:not(.picture),input,.looks label:not(:has(:checked)),.panel-foot,.expand,.part-6 .field,.field:has(textarea:placeholder-shown):not(.field-scene){display:none}
 #paper,.print{display:block}.print{white-space:pre-wrap;font-weight:400;line-height:1.6}
 section+section{break-before:page}.imprint{margin-bottom:16px;padding-bottom:10px;border-bottom:1px solid var(--warm)}
 .imprint .brand,.imprint .brand span{font-size:14px}.imprint .brand svg{width:22px;height:21px}
 .imprint small{font-size:11px}h1{font-size:32px;margin-bottom:6px}h2{font:600 21px/1.2 var(--serif);margin:12px 0 16px;break-after:avoid}
 article,.field,.picture,tr,.assets>div{break-inside:avoid}article{padding:10px 14px;margin-bottom:8px}
 article,.grid>.field,.part-7 .field,.script,.brief,.looks label{background:white;box-shadow:none}
 .brief{padding:22px;grid-template-columns:49% minmax(0,1fr);gap:26px;align-items:center;margin-top:18px}
 .brief .grid{margin:0}.brief .field{padding:7px 0}.brief .print{font-size:14px}
 .brief .picture{position:static}.brief figure{max-height:395px}.brief .field-concept .print{font:600 18px/1.5 var(--serif)}
 .gallery{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.gallery.count-4{grid-template-columns:repeat(2,minmax(0,1fr))}
 .gallery .panel{box-shadow:none;border-radius:7px;overflow:visible}.panel h3{font-size:15px}.panel .shotbar{margin-bottom:7px}
 .description{padding:12px}.panel .action{margin:0 0 10px;font-size:13px}.notes{gap:6px;padding-top:9px}.fact{font-size:12px;gap:4px}
 .panel .picture{border-radius:6px 6px 0 0}.picture{display:block;align-self:start;cursor:default}
 figure{max-height:245px}.count-4 article{display:grid;grid-template-columns:43% 1fr;align-items:start}.count-4 .picture{margin:10px 0 0 10px;width:calc(100% - 10px)}
 .count-4 h3{font-size:14px}.count-4 .action,.count-4 .fact,.count-4 time{font-size:11px}
 .script{padding:0 48px;border:0}.script h2{font-size:24px;margin-bottom:15px}.script article{padding-top:12px}
 .script .grid{margin:12px 0}.script .print{font:400 15px/1.55 var(--serif)}.script .field-scene .print{font-size:16px}
 .lines{width:85%;margin:8px auto}.lines .field>span:first-child{margin:0}
 .table{overflow:visible}table{table-layout:fixed;font-size:12px}td,th{padding:7px;min-width:0;white-space:normal}td:last-child,th:last-child{width:40%}
 .grid{margin:8px 0}.grid>.field,.part-7 .field{padding:10px 14px}.field,.words,.shotbar time{font-size:12px}
 .shotbar{margin:0 0 6px}.shotbar h3{font-size:15px}.words{padding:6px;margin:3px 0;line-height:1.5}.treatment{grid-template-columns:14% 1fr;gap:12px}
 .assets{grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.assets>div{padding:8px}.assets img{max-height:135px}
 .cuts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
 .cuts:has(>article:nth-child(3):last-child){grid-template-columns:repeat(3,minmax(0,1fr))}
 .cuts article{margin:0;line-height:1.5}.cuts .shotbar{margin:0 0 8px}.cuts .shotbar h3{min-width:0}
 .cuts .mono{font-size:11px}.cuts .field{font-size:12px}.cuts .field>span:first-child{margin:0}
 .cuts .transition{gap:8px;margin-bottom:5px}.cuts .transition .picture{width:22%}
 .cuts:has(>article:nth-child(3):last-child) .transition .picture{width:42%}
 .cuts:has(>article:nth-child(3):last-child) .transition>div{flex-basis:100%}
 .part-8 article>.mono,.part-8 article>.field,.flag{margin:5px 0}.cuts .grid{margin:4px 0;gap:8px}
 .part-6>p{display:none}.part-7 .assets:has(>div:nth-child(4):last-child){grid-template-columns:repeat(4,minmax(0,1fr))}
}
`;

module.exports = { interact, css };
