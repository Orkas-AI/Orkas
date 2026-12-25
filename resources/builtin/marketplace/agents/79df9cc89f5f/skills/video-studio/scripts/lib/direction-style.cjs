'use strict';

// Both the draft and the importer run this before any shot reordering.
// The base revision protects pending unlocks; the draft protects new locks.
function applyStyle(board, original, style) {
  let count = 0;
  board.shots.forEach((shot, i) => {
    const before = original.shots[i];
    const editable = !before.locked && !shot.locked;
    if (editable) count++;
    const next = editable && style !== undefined ? style : before.style;
    if (next) shot.style = next;
    else delete shot.style;
  });
  return count;
}

// This function is embedded in the offline page. Reference bytes never enter
// the board, downloaded copy, change file or clipboard.
function styleEditor({ board, original, t, num, html, icon, colors, frame, hydrate, apply }) {
  const rgb = hex => [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16));
  const hex = row => '#' + row.map(n => Math.round(n).toString(16).padStart(2, '0')).join('');
  const mix = (a, b, amount) => a.map((n, i) => n * (1 - amount) + b[i] * amount);
  const luma = c => 0.213 * c[0] + 0.715 * c[1] + 0.072 * c[2];
  const black = [0, 0, 0], white = [255, 255, 255];

  async function sample(file) {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024) throw new Error();
    const bitmap = await createImageBitmap(file, { resizeWidth: 64, resizeHeight: 64, resizeQuality: 'high' });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    try { ctx.drawImage(bitmap, 0, 0); } finally { bitmap.close(); }
    const { data } = ctx.getImageData(0, 0, 64, 64);
    const pixels = [];
    for (let i = 0; i < data.length; i += 4) {
      if (data[i+3] >= 128) pixels.push([data[i], data[i+1], data[i+2]]);
    }
    if (!pixels.length) throw new Error();
    pixels.sort((a, b) => luma(a) - luma(b));
    // Trim outliers such as letterboxing and specular peaks. Keep the hue
    // while giving flat references usable shadows and highlights.
    const at = p => pixels[Math.floor((pixels.length - 1) * p)];
    const mid = at(.5);
    const level = luma(mid);
    const balanced = level < 86 ? mix(mid, white, (86-level)/(255-level))
      : level > 162 ? mix(mid, black, (level-162)/level) : mid;
    return [mix(at(.14), black, .75), balanced, mix(at(.86), white, .7)];
  }

  function options(ref) {
    if (!ref) return [
      { name: t('Warm film', '暖调胶片'), palette: ['#281a26', '#db8047', '#fff0bf'] },
      { name: t('Glacial blue', '冰川冷调'), palette: ['#081732', '#3985a5', '#dbfff8'] },
      { name: t('Silver print', '银盐黑白'), palette: ['#0b0b0b', '#797979', '#fafafa'] },
    ];
    const [lo, mid, hi] = ref;
    return [
      { name: t('Reference', '参考原色'), palette: ref.map(hex) },
      { name: t('Soft light', '柔光低反差'), palette: [mix(lo, white, .16), mix(mid, white, .33), mix(hi, white, .4)].map(hex) },
      { name: t('Deep contrast', '深色高反差'), palette: [mix(lo, black, .76), mix(mid, black, .25), mix(hi, white, .72)].map(hex) },
    ];
  }

  // Remap luminance to a three-stop gradient, retaining some source colour.
  // The filter applies to the picture alone, never to labels or source files.
  let serial = 0;
  function grade(content, style, caption) {
    if (!style) return content;
    const id = 'grade-' + ++serial;
    const stops = style.palette.map(rgb);
    const neutral = stops.every(([r, g, b]) => r === g && g === b);
    const channels = ['R', 'G', 'B'].map((channel, i) =>
      `<feFunc${channel} type="table" tableValues="${stops.map(c => (c[i] / 255).toFixed(4)).join(' ')}"/>`).join('');
    return `<figure class="graded" style="--grade:url(#${id})">
      <svg class="gradient-map" aria-hidden="true" width="0" height="0"><defs>
        <filter id="${id}" color-interpolation-filters="sRGB">
          <feColorMatrix type="saturate" values="0"/>
          <feComponentTransfer>${channels}</feComponentTransfer>
          ${neutral ? '' : '<feComposite in2="SourceGraphic" operator="arithmetic" k2="0.65" k3="0.35"/>'}
        </filter></defs></svg>${content}<figcaption>${html(caption)}</figcaption></figure>`;
  }

  const editable = (s, i) => !s.locked && !original.shots[i].locked;
  const available = () => board.shots.filter(editable);
  function open() {
    const shots = available();
    if (!shots.length) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'style-editor';
    dialog.setAttribute('aria-labelledby', 'style-title');
    let at = Math.max(0, shots.findIndex(s => s.framing || s.still));
    const current = shots.find(s => s.style)?.style;
    let choices = options();
    let selected = -1;
    if (current?.palette) {
      selected = choices.findIndex(c => c.name === current.name && c.palette.join() === current.palette.join());
      if (selected < 0) { selected = 0; choices[0] = current; }
    }
    const title = t('Edit overall style', '编辑整体风格');
    const locked = board.shots.length - shots.length;
    const scope = t(`${shots.length} editable · ${locked} locked`, `${shots.length} 个可编辑 · ${locked} 个已锁定`);
    const upload = t('Add reference image', '添加参考图');
    dialog.innerHTML = `<div class="dialog-head"><h2 id="style-title">${title}</h2>
      <span>${scope}</span></div>
      <div class="style-body"><div class="style-tools"><strong>${t('Colour previews', '配色预览')}</strong>
        <button type="button" class="ghost" data-original aria-pressed="false">${t('Show original', '对照原图')}</button>
        <button type="button" class="ghost" data-unpick hidden>${t('Clear selection', '取消选色')}</button>
        <div class="actions"><button class="square ghost" data-step="-1" aria-label="${t('Previous shot','上一镜')}">${icon('prev')}</button>
        <span aria-live="polite" data-position></span>
        <button class="square ghost" data-step="1" aria-label="${t('Next shot','下一镜')}">${icon('next')}</button></div></div>
      <div class="style-choices" role="radiogroup" aria-label="${t('Colour previews', '配色预览')}"></div>
      <div class="style-inputs"><label>${t('Style direction','风格要求')}
        <textarea maxlength="500" rows="3" placeholder="${t('For example, keep the gloss but soften the neon reflections.', '例如，保留果冻的通透感，减弱霓虹反光，做出清晨的柔光。')}"></textarea></label>
        <div class="style-reference"><input type="file" hidden accept="image/png,image/jpeg,image/webp" aria-label="${upload}">
          <button type="button" data-upload>${icon('art')}<span>${upload}</span></button>
          <button type="button" class="ghost" data-remove hidden>${t('Remove','移除')}</button>
          <p>${t('Local colour sampling only. The image stays on this device.', '仅在本机取色，原图不会随修改单发送。')}</p>
          <p role="alert"></p></div></div>
      <p class="style-note">${t('Pick a colour preview or enter directions only. Return the changes to update the style without changing the story, camera or timing.',
        '可选配色，也可只写风格要求。本地仅预览配色，回传后按文字调整，保留剧情、运镜和时长。')}</p></div>
      <div class="dialog-actions"><button type="button" class="ghost" data-clear ${current ? '' : 'hidden'}>${t('Reset style','还原风格')}</button>
        <button type="button" data-cancel>${t('Cancel','取消')}</button>
        <button type="button" class="primary" data-apply>${t(shots.length === 1 ? 'Apply to 1 shot' : `Apply to ${shots.length} shots`, `应用到 ${shots.length} 个镜头`)}</button></div>`;
    const find = selector => dialog.querySelector(selector);
    const list = find('.style-choices');
    const input = find('textarea');
    input.value = current?.brief || '';
    const file = find('input[type=file]');
    const add = find('[data-upload]'), remove = find('[data-remove]'), confirm = find('[data-apply]');
    const error = find('[role=alert]');
    const originalButton = find('[data-original]');
    const unpick = find('[data-unpick]');
    function update() {
      unpick.hidden = selected < 0;
      confirm.disabled = add.disabled || (selected < 0 && !input.value.trim());
    }
    input.oninput = update;
    unpick.onclick = () => {
      selected = -1;
      list.querySelector('input:checked').checked = false;
      update();
      input.focus();
    };
    function draw() {
      const s = shots[at];
      find('[data-position]').textContent = t('Shot ', '镜头 ') + num(board.shots.indexOf(s) + 1);
      const { content, sketch } = frame(s);
      list.innerHTML = choices.map((choice, i) => `<label>
        <span class="choice-name"><input type="radio" name="grade" value="${i}" ${i === selected ? 'checked' : ''}>${html(choice.name)}</span>
        ${grade(content, choice, sketch ? t('Sketch','构图示意') : '')}${colors(choice)}</label>`).join('');
      hydrate(list);
      update();
    }
    list.onchange = e => {
      selected = Number(e.target.value);
      if (list.classList.contains('original')) originalButton.click();
      update();
    };
    for (const b of dialog.querySelectorAll('[data-step]')) {
      b.disabled = shots.length < 2;
      b.onclick = () => { at = (at + Number(b.dataset.step) + shots.length) % shots.length; draw(); };
    }
    originalButton.onclick = () => {
      const on = list.classList.toggle('original');
      originalButton.setAttribute('aria-pressed', String(on));
      originalButton.textContent = on ? t('Back to colours','返回试色') : t('Show original','对照原图');
    };
    function replace(ref) {
      if (list.classList.contains('original')) originalButton.click();
      choices = options(ref);
      selected = ref ? 0 : -1;
      remove.hidden = !ref;
      add.querySelector('span').textContent = ref ? t('Replace image', '更换参考图') : upload;
      error.textContent = '';
      draw();
    }
    add.onclick = () => file.click();
    remove.onclick = () => replace(null);
    file.onchange = async () => {
      const source = file.files[0];
      if (!source) return;
      file.value = '';
      confirm.disabled = add.disabled = remove.disabled = true;
      add.setAttribute('aria-busy', 'true');
      try {
        const ref = await sample(source);
        if (dialog.open) replace(ref);
      } catch {
        error.textContent = t('Choose a readable JPG, PNG or WebP image up to 8 MB.', '请换一张可读取的 JPG、PNG 或 WebP 图片，最大 8 MB。');
      } finally {
        add.removeAttribute('aria-busy');
        add.disabled = remove.disabled = false;
        update();
      }
    };
    find('[data-cancel]').onclick = () => dialog.close();
    const commit = style => { dialog.close(); apply(style); };
    find('[data-clear]').onclick = () => commit(null);
    confirm.onclick = () => commit({ ...choices[selected], brief: input.value.trim() });
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    draw();
    dialog.showModal();
  }
  return { open, grade, available };
}

const styleCss = `
.chapter [data-do=style]{border-color:#debba9;background:#fffaf4;color:var(--accent)}
.chapter .actions{max-width:100%;flex-wrap:wrap}
.style-state:not(:empty){margin:-4px 0 18px;color:var(--accent);white-space:pre-line}
.style-summary{margin-bottom:16px}.style-summary p{margin:6px 0}
.style-summary .colors{display:inline-flex;vertical-align:middle;margin:0 6px}
.style-summary .colors i{height:14px;width:18px}
figure.graded>.gradient-map{position:absolute;width:0;height:0}
.graded>:is(img,svg:not(.gradient-map)){filter:var(--grade)}
.graded figcaption:empty{display:none}figure.graded figcaption{opacity:1;max-width:80%}
.style-editor h2{font-size:22px}.style-editor .dialog-head>span{font-size:13px;color:var(--muted)}
.style-body{padding:12px 24px 20px;overflow:auto;min-height:0}
.style-tools,.choice-name{display:flex;align-items:center;gap:10px}
.style-tools{margin-bottom:10px}.style-tools .actions{margin-left:auto}
.style-tools [aria-pressed=true]{background:#f2e7dc;color:var(--accent)}
.style-tools [data-position]{font:600 14px/1.5 var(--mono);white-space:nowrap}
.style-choices{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.style-choices label{padding:10px;background:#fffefa;border:1px solid var(--line);border-radius:10px;cursor:pointer}
.style-choices label:is(:hover,:focus-within){border-color:#cc9a81}
.style-choices label:has(:checked){border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent);color:var(--accent)}
.choice-name{font-weight:600;margin:2px 2px 10px}.choice-name input{width:16px;height:16px;margin:0;accent-color:var(--accent)}
.style-choices figure{border-radius:5px;max-height:30dvh}
.style-choices.original .graded>:is(img,svg){filter:none}
.style-choices .colors{margin-top:8px;border-radius:3px}.style-choices i{height:9px;flex:1}
.style-inputs{display:grid;grid-template-columns:minmax(0,1.75fr) minmax(0,1fr);gap:20px;margin-top:20px}
.style-inputs label{font-weight:600}.style-inputs textarea{display:block;font-size:15px;line-height:1.6;font-weight:400;
 padding:9px 12px;margin-top:6px;border:1px solid var(--line);border-radius:7px;background:white;width:100%;resize:vertical}
.style-reference{align-self:end;padding-bottom:4px}
.style-reference button[data-upload]{border-style:dashed}
.style-reference p,.style-note{font-size:13px;color:#655d55;margin-top:8px}
.style-reference [role=alert]{color:var(--accent)}.style-reference [role=alert]:empty{display:none}
.style-note{margin-top:16px}.style-editor .dialog-actions{justify-content:flex-end}
.style-editor [data-clear]{margin-right:auto}.style-editor .dialog-actions .primary{margin-left:0}
@media screen and (max-width:680px){
 .style-body{padding:8px 14px 14px}.style-editor h2{font-size:18px}
 .style-editor .dialog-head{flex-wrap:wrap}.style-tools{gap:4px;flex-wrap:wrap}.style-tools strong{font-size:14px}
 .style-tools button{padding:8px}.style-tools .actions{gap:0}.style-tools [data-position]{font-size:12px}
 .style-choices{gap:8px;grid-template-columns:1fr}.style-choices label{padding:7px;display:grid;gap:6px 12px;
 grid-template-columns:46% minmax(0,1fr);grid-template-rows:auto auto;align-items:center}
 .style-choices figure{grid-column:1;grid-row:1/3;max-height:16dvh}
 .choice-name{margin:0;font-size:14px;align-self:end;gap:6px}.style-choices .colors{margin:3px 0;align-self:start}
 .style-inputs{grid-template-columns:1fr;gap:12px;margin-top:14px}.style-inputs textarea{font-size:16px}
 .style-reference button,.style-editor .dialog-actions button{min-height:42px;padding:6px 8px}
 .style-editor .dialog-actions{flex-wrap:wrap}.style-note{margin-top:8px}
 .style-choices .graded figcaption{font-size:10px;padding:2px 4px;left:6px;bottom:6px}}
`;

module.exports = { applyStyle, styleEditor, styleCss };
